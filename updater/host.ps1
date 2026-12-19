# Native Messaging Host per l'aggiornamento automatico di Ricerca TKT (Windows PowerShell 5.1+ / 7+).
# Riceve messaggi JSON incorniciati da 4 byte little-endian su stdin e risponde su stdout.
# Sicurezza: scrive ESCLUSIVAMENTE nella cartella padre di questo script (mai percorsi arbitrari).
# Il file deve restare solo ASCII: Windows PowerShell 5.1 legge gli script UTF-8 senza BOM con la
# codifica ANSI del sistema. Le lettere accentate dei messaggi si scrivono con [char] (es. $eGrave).

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$WarningPreference = "SilentlyContinue"
$InformationPreference = "SilentlyContinue"

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$eGrave = [string][char]0x00E8
$stdin = [Console]::OpenStandardInput()
$stdout = [Console]::OpenStandardOutput()

function Read-ExactBytes([System.IO.Stream]$stream, [int]$count) {
  $buf = New-Object byte[] $count
  $offset = 0
  while ($offset -lt $count) {
    $n = $stream.Read($buf, $offset, $count - $offset)
    if ($n -le 0) { return $null }
    $offset += $n
  }
  return $buf
}

function Read-NativeMessage {
  $lenBytes = Read-ExactBytes $stdin 4
  if ($null -eq $lenBytes) { return $null }
  $len = [BitConverter]::ToUInt32($lenBytes, 0)
  if ($len -eq 0 -or $len -gt 67108864) { return $null }
  $payloadBytes = Read-ExactBytes $stdin ([int]$len)
  if ($null -eq $payloadBytes) { return $null }
  $json = $utf8NoBom.GetString($payloadBytes)
  try {
    Add-Type -AssemblyName System.Web.Extensions -ErrorAction SilentlyContinue
    $ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer
    $ser.MaxJsonLength = 67108864
    return $ser.DeserializeObject($json)
  } catch {
    return ($json | ConvertFrom-Json)
  }
}

function Write-NativeMessage($obj) {
  $json = $obj | ConvertTo-Json -Depth 6 -Compress
  $bytes = $utf8NoBom.GetBytes($json)
  $lenBytes = [BitConverter]::GetBytes([uint32]$bytes.Length)
  $stdout.Write($lenBytes, 0, 4)
  $stdout.Write($bytes, 0, $bytes.Length)
  $stdout.Flush()
}

function Copy-TreeClean([string]$srcDir, [string]$dstDir, [string[]]$preserveNames = @()) {
  if (-not (Test-Path -LiteralPath $dstDir)) {
    $null = New-Item -ItemType Directory -Path $dstDir -Force
  }
  $srcFull = (Resolve-Path -LiteralPath $srcDir).Path.TrimEnd('\')
  $dstFull = (Resolve-Path -LiteralPath $dstDir).Path.TrimEnd('\')
  $copied = 0
  $expectedRel = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)

  Get-ChildItem -LiteralPath $srcFull -Recurse -Force | ForEach-Object {
    $rel = $_.FullName.Substring($srcFull.Length + 1)
    $null = $expectedRel.Add($rel)
    $target = Join-Path $dstFull $rel
    if ($_.PSIsContainer) {
      if (-not (Test-Path -LiteralPath $target)) {
        $null = New-Item -ItemType Directory -Path $target -Force
      }
    } else {
      $parent = Split-Path -Path $target -Parent
      if (-not (Test-Path -LiteralPath $parent)) {
        $null = New-Item -ItemType Directory -Path $parent -Force
      }
      Copy-Item -LiteralPath $_.FullName -Destination $target -Force
      $copied++
    }
  }

  # Rimuove file obsoleti non piu' presenti nella nuova versione (preservando i file protetti)
  $preserveSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  foreach ($p in $preserveNames) { $null = $preserveSet.Add($p) }

  Get-ChildItem -LiteralPath $dstFull -Recurse -File -Force | ForEach-Object {
    $rel = $_.FullName.Substring($dstFull.Length + 1)
    if (-not $expectedRel.Contains($rel) -and -not $preserveSet.Contains($rel) -and -not $preserveSet.Contains($_.Name)) {
      Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue
    }
  }
  return $copied
}

# Rimette nella cartella di installazione la copia di sicurezza fatta da Apply-ZipBase64
function Restore-InstallBackup([string]$bkDir, [string]$installDir) {
  $bkExtDir = Join-Path $bkDir "extension"
  $bkUpdaterDir = Join-Path $bkDir "updater"
  $bkBat = Join-Path $bkDir "aggiorna.bat"
  if (Test-Path -LiteralPath $bkExtDir) {
    $null = Copy-TreeClean -srcDir $bkExtDir -dstDir (Join-Path $installDir "extension")
  }
  if (Test-Path -LiteralPath $bkUpdaterDir) {
    $null = Copy-TreeClean -srcDir $bkUpdaterDir -dstDir (Join-Path $installDir "updater") -preserveNames @("it.ricercatkt.updater.json")
  }
  if (Test-Path -LiteralPath $bkBat) {
    Copy-Item -LiteralPath $bkBat -Destination (Join-Path $installDir "aggiorna.bat") -Force
  }
}

function Apply-ZipBase64([string]$zipBase64, [string]$installDir) {
  if ([string]::IsNullOrWhiteSpace($zipBase64)) {
    throw "Archivio ZIP vuoto."
  }
  $zipBytes = [Convert]::FromBase64String($zipBase64)
  if ($zipBytes.Length -lt 4 -or $zipBytes[0] -ne 0x50 -or $zipBytes[1] -ne 0x4B) {
    throw "File ricevuto non valido (intestazione ZIP mancante)."
  }

  $tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("ricerca_tkt_upd_" + [Guid]::NewGuid().ToString("N"))
  $zipPath = Join-Path $tmpRoot "update.zip"
  $extractDir = Join-Path $tmpRoot "extract"
  $null = New-Item -ItemType Directory -Path $extractDir -Force
  $keepTmp = $false

  try {
    [System.IO.File]::WriteAllBytes($zipPath, $zipBytes)
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
    try {
      # Stessa normalizzazione (GetFullPath) usata qui sotto per ogni voce dell'archivio
      $extractFull = [System.IO.Path]::GetFullPath($extractDir).TrimEnd('\') + '\'
      foreach ($entry in $archive.Entries) {
        $destPath = [System.IO.Path]::GetFullPath((Join-Path $extractDir $entry.FullName))
        if (-not $destPath.StartsWith($extractFull, [System.StringComparison]::OrdinalIgnoreCase)) {
          throw "Percorso non sicuro nell'archivio ZIP: $($entry.FullName)"
        }
        if ([string]::IsNullOrEmpty($entry.Name)) {
          $null = New-Item -ItemType Directory -Path $destPath -Force
        } else {
          $dir = Split-Path -Path $destPath -Parent
          if (-not (Test-Path -LiteralPath $dir)) {
            $null = New-Item -ItemType Directory -Path $dir -Force
          }
          [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $destPath, $true)
        }
      }
    } finally {
      $archive.Dispose()
    }

    $manifestHit = Get-ChildItem -LiteralPath $extractDir -Recurse -Filter "manifest.json" -File |
      Where-Object { (Split-Path (Split-Path $_.FullName -Parent) -Leaf) -ieq "extension" } |
      Select-Object -First 1

    if (-not $manifestHit) {
      throw "Cartella extension\manifest.json non trovata nell'archivio scaricato."
    }

    $manifestData = (Get-Content -LiteralPath $manifestHit.FullName -Raw -Encoding UTF8) | ConvertFrom-Json
    if ($manifestData.name -ne "Ricerca TKT") {
      throw "Archivio non riconosciuto (nome estensione: $($manifestData.name))."
    }

    $srcExtDir = Split-Path -Path $manifestHit.FullName -Parent
    $srcRepoRoot = Split-Path -Path $srcExtDir -Parent
    $dstExtDir = Join-Path $installDir "extension"
    $srcUpdaterDir = Join-Path $srcRepoRoot "updater"
    $dstUpdaterDir = Join-Path $installDir "updater"
    $srcBat = Join-Path $srcRepoRoot "aggiorna.bat"
    $dstBat = Join-Path $installDir "aggiorna.bat"

    # Copia di sicurezza della versione installata: se la copia si interrompe a meta' (file bloccato
    # dall'antivirus, disco pieno, percorso troppo lungo) si rimette la versione precedente, invece di
    # lasciare una cartella mista vecchio/nuovo che il browser non riesce piu' a caricare.
    $bkDir = Join-Path $tmpRoot "backup"
    $null = New-Item -ItemType Directory -Path $bkDir -Force
    if (Test-Path -LiteralPath $dstExtDir) {
      $null = Copy-TreeClean -srcDir $dstExtDir -dstDir (Join-Path $bkDir "extension")
    }
    if (Test-Path -LiteralPath $dstUpdaterDir) {
      $null = Copy-TreeClean -srcDir $dstUpdaterDir -dstDir (Join-Path $bkDir "updater")
    }
    if (Test-Path -LiteralPath $dstBat) {
      Copy-Item -LiteralPath $dstBat -Destination (Join-Path $bkDir "aggiorna.bat") -Force
    }

    try {
      $count = Copy-TreeClean -srcDir $srcExtDir -dstDir $dstExtDir
      if (Test-Path -LiteralPath $srcUpdaterDir) {
        $count += Copy-TreeClean -srcDir $srcUpdaterDir -dstDir $dstUpdaterDir -preserveNames @("it.ricercatkt.updater.json")
      }
      if (Test-Path -LiteralPath $srcBat) {
        Copy-Item -LiteralPath $srcBat -Destination $dstBat -Force
      }
    } catch {
      $copyMsg = $_.Exception.Message
      # Un blocco breve (antivirus, indicizzazione) di solito passa: si riprova una volta dopo una pausa
      $restoreMsg = ""
      foreach ($attempt in 1..2) {
        try {
          Restore-InstallBackup -bkDir $bkDir -installDir $installDir
          $restoreMsg = ""
          break
        } catch {
          $restoreMsg = $_.Exception.Message
          if ($attempt -lt 2) { Start-Sleep -Seconds 2 }
        }
      }
      if ($restoreMsg) {
        # Ripristino non riuscito: la copia di sicurezza resta nella cartella temporanea per il recupero a mano
        $keepTmp = $true
        throw "Aggiornamento interrotto ($copyMsg) e ripristino non riuscito ($restoreMsg). La versione precedente $eGrave in: $bkDir"
      }
      throw "Aggiornamento non applicato, ripristinata la versione precedente: $copyMsg"
    }

    return @{
      ok = $true
      version = [string]$manifestData.version
      filesUpdated = $count
    }
  } finally {
    if (-not $keepTmp) {
      Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$installDir = Split-Path -Parent $scriptDir
$hasGit = Test-Path -LiteralPath (Join-Path $installDir ".git")

try {
  $msg = Read-NativeMessage
  if ($null -eq $msg) { exit 0 }
  $action = if ($msg -is [System.Collections.IDictionary]) { [string]$msg["action"] } else { [string]$msg.action }

  switch ($action) {
    "ping" {
      Write-NativeMessage @{
        ok = $true
        helperVersion = "1.1"
        installDir = $installDir
        hasGit = $hasGit
      }
    }
    "applyZip" {
      if ($hasGit) {
        # In un clone Git lo ZIP sovrascriverebbe le modifiche locali e cancellerebbe i file non tracciati
        Write-NativeMessage @{ ok = $false; error = "La cartella $eGrave un clone Git: aggiornamento ZIP non applicato (usa aggiorna.bat / git pull)." }
      } else {
        $zipB64 = if ($msg -is [System.Collections.IDictionary]) { [string]$msg["zipBase64"] } else { [string]$msg.zipBase64 }
        $res = Apply-ZipBase64 -zipBase64 $zipB64 -installDir $installDir
        Write-NativeMessage $res
      }
    }
    "gitPull" {
      if (-not $hasGit) {
        Write-NativeMessage @{ ok = $false; error = "La cartella non $eGrave un repository Git." }
      } elseif (-not (Get-Command git -CommandType Application -ErrorAction SilentlyContinue)) {
        Write-NativeMessage @{ ok = $false; error = "Git non trovato: installa Git (nel PATH) oppure aggiorna la cartella con il tuo programma Git." }
      } else {
        # Windows PowerShell 5.1 trasforma ogni riga stderr di un comando rediretto (2>&1) in un errore e, con
        # "Stop", la prima riga di git ("From https://github.com/...") interromperebbe tutto anche quando il pull
        # riesce: durante git vale "Continue" e conta solo $LASTEXITCODE. Senza console git non deve mai restare
        # in attesa di credenziali: GIT_TERMINAL_PROMPT=0 e GCM_INTERACTIVE=never lo fanno fallire subito.
        $env:GIT_TERMINAL_PROMPT = "0"
        $env:GCM_INTERACTIVE = "never"
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
          $out = @(& git -C $installDir pull --ff-only origin main 2>&1 | ForEach-Object { "$_" })
        } finally {
          $ErrorActionPreference = $prevEap
        }
        if ($LASTEXITCODE -ne 0) {
          Write-NativeMessage @{ ok = $false; error = "git pull fallito: $($out -join ' ')" }
        } else {
          $mPath = Join-Path $installDir "extension\manifest.json"
          $ver = ""
          if (Test-Path -LiteralPath $mPath) {
            $ver = ((Get-Content -LiteralPath $mPath -Raw -Encoding UTF8) | ConvertFrom-Json).version
          }
          Write-NativeMessage @{ ok = $true; version = [string]$ver; filesUpdated = 0; output = ($out -join "`n") }
        }
      }
    }
    default {
      Write-NativeMessage @{ ok = $false; error = "Azione non supportata: $action" }
    }
  }
} catch {
  Write-NativeMessage @{ ok = $false; error = $_.Exception.Message }
}
