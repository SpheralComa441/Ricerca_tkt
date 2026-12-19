import test from "node:test";
import assert from "node:assert/strict";
import {
  compareVersions,
  parseAtomLatestCommit,
  arrayBufferToBase64,
  isValidZipBytes,
  checkRemoteUpdate,
  downloadRemoteZipBase64,
} from "../lib/updater.js";

test("updater: compareVersions gestisce versioni a 2 e 3 cifre", () => {
  assert.equal(compareVersions("5.1.0", "5.0.0"), 1);
  assert.equal(compareVersions("5.0.0", "5.1.0"), -1);
  assert.equal(compareVersions("5.1.10", "5.1.2"), 1);
  assert.equal(compareVersions("v5.1.0", "5.1.0"), 0);
  assert.equal(compareVersions("5.1", "5.1.0"), 0);
});

test("updater: parseAtomLatestCommit estrae SHA, titolo e data dal feed GitHub", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <feed xmlns="http://www.w3.org/2005/Atom">
    <entry>
      <id>tag:github.com,2008:Grit::Commit/546f58fa1b2c3d4e5f678901234567890abcdef0</id>
      <updated>2026-11-27T10:30:54Z</updated>
      <title>Ricerca TKT 5.1.0: tema chiaro &amp; auto-aggiornamento</title>
    </entry>
  </feed>`;
  const c = parseAtomLatestCommit(xml);
  assert.equal(c.sha, "546f58fa1b2c3d4e5f678901234567890abcdef0");
  assert.equal(c.shortSha, "546f58f");
  assert.equal(c.message, "Ricerca TKT 5.1.0: tema chiaro & auto-aggiornamento");
  assert.equal(c.date, "2026-11-27T10:30:54Z");
});

test("updater: checkRemoteUpdate rileva nuova versione tramite sessione browser", async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    if (url.includes("manifest.json")) {
      return {
        ok: true,
        status: 200,
        url,
        text: async () => JSON.stringify({ name: "Ricerca TKT", version: "5.2.0" }),
      };
    }
    return {
      ok: true,
      status: 200,
      url,
      text: async () => `<feed><entry><id>tag:github.com,2008:Grit::Commit/abcdef1234567890</id><title>Novità 5.2.0</title><updated>2026-11-28T09:00:00Z</updated></entry></feed>`,
    };
  };
  const r = await checkRemoteUpdate({ currentVersion: "5.1.0", fetchImpl });
  assert.equal(r.status, "update_available");
  assert.equal(r.remoteVersion, "5.2.0");
  assert.equal(r.remoteShortSha, "abcdef1");
  assert.equal(r.commitMessage, "Novità 5.2.0");
  assert.equal(calls[0].opts.credentials, "include");
});

test("updater: checkRemoteUpdate segnala auth_required su repo privato non autenticato", async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    url: "https://github.com/login?return_to=...",
    text: async () => "<!DOCTYPE html><html>Sign in</html>",
  });
  const r = await checkRemoteUpdate({ currentVersion: "5.1.0", fetchImpl });
  assert.equal(r.status, "auth_required");
  assert.match(r.error, /privato/i);
});

test("updater: checkRemoteUpdate supporta token GitHub in sola lettura su API", async () => {
  let sawAuth = "";
  const fetchImpl = async (url, opts) => {
    sawAuth = opts.headers.Authorization;
    if (url.includes("/contents/")) {
      return { ok: true, status: 200, json: async () => ({ version: "5.1.0" }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ sha: "1234567890abcdef", commit: { message: "Fix rapido\nDettagli", committer: { date: "2026-11-27T11:00:00Z" } } }),
    };
  };
  const r1 = await checkRemoteUpdate({ currentVersion: "5.1.0", installedSha: "1234567890abcdef", token: "github_pat_test", fetchImpl });
  assert.equal(sawAuth, "Bearer github_pat_test");
  assert.equal(r1.status, "up_to_date");

  const r2 = await checkRemoteUpdate({ currentVersion: "5.1.0", installedSha: "0000000000000000", token: "github_pat_test", fetchImpl });
  assert.equal(r2.status, "update_available");
  assert.equal(r2.commitMessage, "Fix rapido");
});

test("updater: downloadRemoteZipBase64 valida intestazione ZIP PK e converte in base64", async () => {
  const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
  assert.equal(isValidZipBytes(zipBytes), true);
  assert.equal(isValidZipBytes(new Uint8Array([0x3c, 0x68, 0x74, 0x6d])), false);

  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    url: "https://codeload.github.com/SpheralComa441/Ricerca_tkt/zip/refs/heads/main",
    arrayBuffer: async () => zipBytes.buffer,
  });
  const out = await downloadRemoteZipBase64({ fetchImpl });
  assert.equal(out.bytes, 8);
  assert.equal(out.zipBase64, arrayBufferToBase64(zipBytes));

  await assert.rejects(
    () =>
      downloadRemoteZipBase64({
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          url: "https://github.com/SpheralComa441/Ricerca_tkt/archive/refs/heads/main.zip",
          arrayBuffer: async () => new TextEncoder().encode("<html>login</html>").buffer,
        }),
      }),
    /non è un archivio ZIP valido/,
  );
});

// ---------------------------------------------------------------- service worker (background.js) con chrome.* finto

const bgDelay = (ms) => new Promise((r) => setTimeout(r, ms));
const bgStore = { updaterConfig: { autoCheck: false, autoUpdate: false, githubToken: "" } };
const bgListeners = { message: [], beforeRequest: [] };
const bgNative = { log: [], handler: async () => ({ ok: false, error: "non previsto" }) };
const bgFetchLog = [];
const noopEvent = () => ({ addListener() {}, removeListener() {} });
let bgLoaded = null;

function loadBackground() {
  if (bgLoaded) return bgLoaded;
  globalThis.chrome = {
    runtime: {
      id: "testextid",
      lastError: undefined,
      getURL: (p) => "chrome-extension://testextid/" + p,
      getManifest: () => ({ version: "5.5.5", name: "Ricerca TKT" }),
      onMessage: { addListener: (fn) => bgListeners.message.push(fn) },
      onInstalled: noopEvent(),
      onStartup: noopEvent(),
      reload() {},
      sendNativeMessage(_name, payload, cb) {
        bgNative.log.push(payload.action);
        Promise.resolve(bgNative.handler(payload)).then((r) => cb(r));
      },
    },
    action: { onClicked: noopEvent(), setBadgeText() {}, setBadgeBackgroundColor() {}, setTitle() {} },
    tabs: { onRemoved: noopEvent(), onUpdated: noopEvent(), query: async () => [], sendMessage: async () => ({}), update: async () => ({}), create: async () => ({}) },
    windows: { update: async () => ({}) },
    scripting: { executeScript: async () => [] },
    declarativeNetRequest: { updateDynamicRules: async () => {} },
    alarms: { onAlarm: noopEvent(), get: async () => undefined, create() {}, clear: async () => true },
    webRequest: { onBeforeRequest: { addListener: (fn) => bgListeners.beforeRequest.push(fn) } },
    storage: {
      local: {
        // asincrono come il vero chrome.storage: get e set non sono una transazione unica
        async get(keys) {
          await bgDelay(3);
          const ks = keys == null ? Object.keys(bgStore) : Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(ks.filter((k) => k in bgStore).map((k) => [k, structuredClone(bgStore[k])]));
        },
        async set(obj) {
          await bgDelay(3);
          Object.assign(bgStore, structuredClone(obj));
        },
        async remove(keys) {
          for (const k of Array.isArray(keys) ? keys : [keys]) delete bgStore[k];
        },
      },
      onChanged: noopEvent(),
    },
  };
  globalThis.fetch = async (url) => {
    bgFetchLog.push(String(url));
    if (/\/archive\/|\/zipball\//.test(url)) {
      const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
      return { ok: true, status: 200, url: String(url), arrayBuffer: async () => zip.buffer };
    }
    return { ok: false, status: 404, url: String(url), text: async () => "", json: async () => ({}) };
  };
  bgLoaded = import("../background.js").then(() => bgDelay(50));
  return bgLoaded;
}

function bgSend(msg) {
  return new Promise((resolve) => {
    for (const fn of bgListeners.message) fn(msg, {}, resolve);
  });
}

async function waitFor(cond, ms = 2000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) return false;
    await bgDelay(5);
  }
  return true;
}

test("background: due ListData di Touch nello stesso istante non si cancellano catture e filtri appresi", async () => {
  await loadBackground();
  delete bgStore.captures;
  delete bgStore.learned;
  const ev = (conds) => ({
    tabId: 5,
    initiator: "https://zucchetti.support",
    method: "POST",
    url: "https://zucchetti.support/HDAPortal/WSCView/ListData/Incidents?_pl=it",
    requestBody: { formData: { filter: [JSON.stringify({ type: "AND", conditions: conds, subfilters: [] })], ViewID: ["Default"] } },
  });
  const a = ev([{ property: "LastChange", op: "gt", value: "2026-01-01T00:00:00", id: "LastUpdateDateFromFilter" }]);
  const b = ev([{ property: "TicketStatusID", op: "in", value: "S1|S2", id: "StatusFilter" }]);
  for (const fn of bgListeners.beforeRequest) {
    fn(a);
    fn(b);
  }
  assert.ok(await waitFor(() => (bgStore.captures || []).length === 2), "attese 2 catture");
  await bgDelay(30);
  assert.equal(bgStore.captures.length, 2);
  const learnedText = JSON.stringify(bgStore.learned || {});
  assert.match(learnedText, /LastUpdateDateFromFilter/);
  assert.match(learnedText, /StatusFilter/);
});

test("background: con la cartella clone Git si prova prima git pull e, se riesce, niente ZIP", async () => {
  await loadBackground();
  bgNative.log.length = 0;
  bgFetchLog.length = 0;
  bgNative.handler = async (p) => {
    if (p.action === "ping") return { ok: true, helperVersion: "1.1", installDir: "C:\\RicercaTKT", hasGit: true };
    if (p.action === "gitPull") return { ok: true, version: "5.6.0", filesUpdated: 0 };
    return { ok: true, version: "5.6.0", filesUpdated: 12 };
  };
  const r = await bgSend({ type: "updater:apply", reopenApp: false });
  assert.equal(r.ok, true);
  assert.equal(r.version, "5.6.0");
  assert.deepEqual(bgNative.log, ["ping", "gitPull"]);
  assert.equal(bgFetchLog.filter((u) => /\/archive\/|\/zipball\//.test(u)).length, 0, "nessun download dello ZIP");
});

test("background: clone Git già aggiornato con lo ZIP (git pull rifiutato) → si applica lo ZIP come prima", async () => {
  // Le versioni fino alla 5.5.5 applicavano lo ZIP anche sui cloni: i file risultano «modificati» e git pull si
  // rifiuta di proseguire. Senza il ripiego l'aggiornamento automatico si fermerebbe per sempre.
  await loadBackground();
  bgNative.log.length = 0;
  bgFetchLog.length = 0;
  bgNative.handler = async (p) => {
    if (p.action === "ping") return { ok: true, helperVersion: "1.1", installDir: "C:\\RicercaTKT", hasGit: true };
    if (p.action === "gitPull") return { ok: false, error: "git pull fallito: error: Your local changes would be overwritten" };
    if (p.action === "applyZip") return { ok: true, version: "5.6.0", filesUpdated: 12 };
    return { ok: false, error: "non previsto" };
  };
  const r = await bgSend({ type: "updater:apply", reopenApp: false });
  assert.equal(r.ok, true);
  assert.equal(r.version, "5.6.0");
  assert.equal(r.filesUpdated, 12);
  assert.deepEqual(bgNative.log, ["ping", "gitPull", "applyZip"]);
});

test("background: clone Git, git pull e ZIP non riescono → l'errore riporta entrambi", async () => {
  await loadBackground();
  bgNative.log.length = 0;
  bgFetchLog.length = 0;
  bgNative.handler = async (p) => {
    if (p.action === "ping") return { ok: true, helperVersion: "1.1", installDir: "C:\\RicercaTKT", hasGit: true };
    if (p.action === "gitPull") return { ok: false, error: "git pull fallito: fatal: could not read Username" };
    if (p.action === "applyZip") return { ok: false, error: "Aggiornamento non applicato, ripristinata la versione precedente: file bloccato" };
    return { ok: false, error: "non previsto" };
  };
  const r = await bgSend({ type: "updater:apply", reopenApp: false });
  assert.equal(r.ok, false);
  assert.match(r.error, /git pull fallito/);
  assert.match(r.error, /ripristinata la versione precedente/);
  assert.deepEqual(bgNative.log, ["ping", "gitPull", "applyZip"]);
});

test("background: clone Git, l'helper non risponde a gitPull → si applica lo ZIP", async () => {
  await loadBackground();
  bgNative.log.length = 0;
  bgNative.handler = async (p) => {
    if (p.action === "ping") return { ok: true, helperVersion: "1.1", installDir: "C:\\RicercaTKT", hasGit: true };
    if (p.action === "gitPull") return undefined; // nessuna risposta: sendNative rifiuta
    if (p.action === "applyZip") return { ok: true, version: "5.6.0", filesUpdated: 3 };
    return { ok: false, error: "non previsto" };
  };
  const r = await bgSend({ type: "updater:apply", reopenApp: false });
  assert.equal(r.ok, true);
  assert.deepEqual(bgNative.log, ["ping", "gitPull", "applyZip"]);
});

test("background: senza Git l'aggiornamento scarica lo ZIP e lo passa all'helper", async () => {
  await loadBackground();
  bgNative.log.length = 0;
  bgFetchLog.length = 0;
  let zipSent = "";
  bgNative.handler = async (p) => {
    if (p.action === "ping") return { ok: true, helperVersion: "1.1", installDir: "C:\\RicercaTKT", hasGit: false };
    if (p.action === "applyZip") {
      zipSent = p.zipBase64;
      return { ok: true, version: "5.6.0", filesUpdated: 12 };
    }
    return { ok: false, error: "non previsto" };
  };
  const r = await bgSend({ type: "updater:apply", reopenApp: false });
  assert.equal(r.ok, true);
  assert.equal(r.filesUpdated, 12);
  assert.deepEqual(bgNative.log, ["ping", "applyZip"]);
  assert.equal(zipSent, arrayBufferToBase64(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00])));
});

// ---------------------------------------------------------------- helper PowerShell (updater/*.ps1)

test("updater: gli script PowerShell restano solo ASCII (Windows PowerShell 5.1 li legge come ANSI senza BOM)", async () => {
  const { readFileSync } = await import("node:fs");
  for (const name of ["host.ps1", "setup.ps1"]) {
    const bytes = readFileSync(new URL(`../../updater/${name}`, import.meta.url));
    const bad = [...bytes].findIndex((b) => b > 0x7f);
    assert.equal(bad, -1, `${name}: carattere non ASCII al byte ${bad}`);
  }
});

test("updater: host.ps1 applica lo ZIP anche su un clone Git (ripiego) e protegge git pull dall'errore su stderr", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../../updater/host.ps1", import.meta.url), "utf8");
  const zipBranch = src.slice(src.indexOf('"applyZip" {'), src.indexOf('"gitPull" {'));
  // nessun rifiuto sui cloni: l'estensione manda lo ZIP solo dopo un git pull non riuscito
  assert.ok(!zipBranch.includes("$hasGit"), "applyZip non rifiuta i cloni Git");
  assert.match(zipBranch, /Apply-ZipBase64 -zipBase64 \$zipB64 -installDir \$installDir/);
  const gitBranch = src.slice(src.indexOf('"gitPull" {'), src.indexOf("default {"));
  assert.match(gitBranch, /\$ErrorActionPreference = "Continue"/);
  assert.match(gitBranch, /GIT_TERMINAL_PROMPT = "0"/);
  assert.match(gitBranch, /ForEach-Object \{ "\$_" \}/);
  assert.ok(gitBranch.indexOf('"Continue"') < gitBranch.indexOf("& git"), "la preferenza cambia prima di git");
  // copia di sicurezza prima di sovrascrivere la cartella e ripristino se la copia fallisce
  const apply = src.slice(src.indexOf("function Apply-ZipBase64"), src.indexOf("$scriptDir ="));
  const backupAt = apply.indexOf('Copy-TreeClean -srcDir $dstExtDir -dstDir (Join-Path $bkDir "extension")');
  assert.ok(backupAt > 0 && backupAt < apply.indexOf("Copy-TreeClean -srcDir $srcExtDir"), "copia di sicurezza prima della sovrascrittura");
  assert.ok(apply.indexOf("Restore-InstallBackup -bkDir $bkDir") > apply.indexOf("Copy-TreeClean -srcDir $srcExtDir"), "ripristino nel catch");
  const restore = src.slice(src.indexOf("function Restore-InstallBackup"), src.indexOf("function Apply-ZipBase64"));
  assert.match(restore, /Copy-TreeClean -srcDir \$bkExtDir -dstDir \(Join-Path \$installDir "extension"\)/);
  assert.match(apply, /if \(-not \$keepTmp\)/);
  assert.match(apply, /\$extractFull = \[System\.IO\.Path\]::GetFullPath\(\$extractDir\)/);
});

// ---------------------------------------------------------------- listconfig: niente ciclo infinito

test("listconfig: parseFilters termina anche se il testo inizia con {id: (nessun blocco infinito)", async () => {
  const { spawnSync } = await import("node:child_process");
  const modUrl = new URL("../lib/listconfig.js", import.meta.url).href;
  const code = `import { parseFilters } from ${JSON.stringify(modUrl)};
const src = '{id:"a",x:1},{itemId:"filterText","isFilter":true,"filterOperator":"sw",name:"Text"}';
const ok = '{id:"p",items:[{id:"f1",itemId:"filterText","isFilter":true,"filterOperator":"sw",name:"Text"}]}';
process.stdout.write(JSON.stringify({ a: parseFilters(src).length, b: parseFilters(ok).map((f) => f.itemId) }));`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { timeout: 5000, encoding: "utf8" });
  assert.equal(r.signal, null, "parseFilters non deve bloccarsi");
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.a, 0);
  assert.deepEqual(out.b, ["filterText"]);
});

// ---------------------------------------------------------------- ponte nella scheda di Touch (content/bridge.js)

async function loadBridge() {
  const { readFileSync } = await import("node:fs");
  const vm = await import("node:vm");
  const src = readFileSync(new URL("../content/bridge.js", import.meta.url), "utf8");
  const listeners = [];
  const fetched = [];
  const ctx = {
    window: {},
    location: { origin: "https://zucchetti.support" },
    chrome: { runtime: { onMessage: { addListener: (fn) => listeners.push(fn), removeListener() {} } } },
    fetch: async (url, opts) => {
      fetched.push({ url, method: opts && opts.method });
      return { status: 200, url, redirected: false, headers: { get: () => "application/json" }, text: async () => "{}", arrayBuffer: async () => new ArrayBuffer(0) };
    },
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    setTimeout,
    AbortController,
    Uint8Array,
    String,
  };
  vm.runInNewContext(src, ctx);
  const ask = (req) =>
    new Promise((resolve) => {
      const ret = listeners[0]({ type: "hda-fetch", req }, {}, resolve);
      if (ret !== true) setTimeout(() => resolve(undefined), 0);
    });
  return { ask, fetched };
}

test("bridge: tutti i percorsi che l'app manda a Touch passano ancora dal ponte", async () => {
  const { makeHda } = await import("../lib/hda.js");
  const { classifyInlineImageSrc } = await import("../lib/richtext.js");
  const paths = [];
  const transport = {
    async request(req) {
      paths.push({ path: req.path, method: req.method || "GET" });
      if (req.expect === "text") return "";
      return { data: { contentType: "text/plain" } };
    },
    async requestBinary(req) {
      paths.push({ path: req.path, method: "GET", binary: true });
      return { bytes: new Uint8Array(0), contentType: "" };
    },
  };
  const hda = makeHda(transport, { lang: "it" });
  const tryCall = async (fn) => {
    try {
      await fn();
    } catch {
      /* conta solo il percorso richiesto */
    }
  };
  await tryCall(() => hda.listData("Incidents", { conditions: [{ property: "Subject", op: "like", value: "a.b/../c" }] }));
  await tryCall(() => hda.listConfig("Incidents", { ViewID: "Default" }));
  await tryCall(() => hda.listConfig("KBArticles"));
  await tryCall(() => hda.projection("Incident", [{ property: "ID", op: "eq", value: "1" }], ["ID", "User.FullName"]));
  await tryCall(() => hda.getObject("Accounts", "A.001"));
  await tryCall(() => hda.staticList("TicketStatuses"));
  await tryCall(() => hda.staticSimpleList("Languages"));
  await tryCall(() => hda.treeData("CatalogFolders"));
  await tryCall(() => hda.hierarchyTree("Service"));
  await tryCall(() => hda.htmlPreview("KBArticle", "KB4335Z"));
  await tryCall(() => hda.wscGet("Incident", "11943797Z"));
  await tryCall(() => hda.objectSearch("Users", { text: "rossi ../%2e", filter: [] }));
  await tryCall(() => hda.runAnalysis("A1", {}));
  await tryCall(() => hda.listAttachments("11943797Z"));
  await tryCall(() => hda.listEntityAttachments("KBArticle", "KB4335Z"));
  await tryCall(() => hda.getAttachmentContentType("ATT1", { parentObjectId: "11943797Z" }));
  await tryCall(() => hda.previewAttachment("ATT1", { contentType: "application/pdf", fileName: "x.pdf" }));
  const imgSrcs = [
    "Image/InlineImage/0f8fad5b-d9cb-469f-a165-70867728950e",
    "../Image/InlineImage/0f8fad5b-d9cb-469f-a165-70867728950e",
    "https://zucchetti.support/HDAPortal/Image/GetInlineImage?ID=12&name=a%2Epng",
    "/HDAPortal/EntityImage/GetEntityImage?entity=User&id=1",
    "https://zucchetti.support/HDAPortal/Attachment/GetBlob?id=1",
    "https://zucchetti.support/HDAPortal/Attachment/GetThumbnailBlob/1",
  ];
  for (const s of imgSrcs) {
    const c = classifyInlineImageSrc(s);
    assert.equal(c.kind, "hda", s);
    await tryCall(() => hda.fetchBinary(c.path));
  }
  // anche eventuali metodi nuovi di hda.js (chiamati con argomenti generici)
  const known = new Set(["setLang", "fetchBinary"]);
  for (const k of Object.keys(hda)) {
    const d = Object.getOwnPropertyDescriptor(hda, k);
    if (!d || typeof d.value !== "function" || known.has(k)) continue;
    await tryCall(() => d.value.call(hda, "Incidents", "123"));
  }
  assert.ok(paths.length >= 20, `percorsi raccolti: ${paths.length}`);

  const { ask, fetched } = await loadBridge();
  for (const p of paths) {
    const r = await ask({ path: p.path, method: p.method, binary: !!p.binary, body: p.method === "POST" ? "a=1" : undefined });
    assert.ok(!(r && r.error), `${p.method} ${p.path}: ${r && r.error}`);
  }
  assert.equal(fetched.length, paths.length);
  assert.ok(fetched.every((f) => f.url.startsWith("https://zucchetti.support/HDAPortal/")));
});

test("bridge: rifiuta servizi non in elenco, nomi solo simili e percorsi con . .. %2e o \\", async () => {
  const { ask, fetched } = await loadBridge();
  const bad = [
    "/WSCView/ListX/Incidents",
    "/WSCView/ListDataSave/Incidents",
    "/WSC/GetAndLock/Incident/1",
    "/WSC/Save?x=1",
    "/WSC/Projection.aspx",
    "/WSCView/ListData/../Save",
    "/WSCView/ListData/Incidents/..",
    "/WSCView/ListData/./Incidents",
    "/WSCView/ListData/%2e%2e/Save",
    "/WSCView/ListData/.%2E/Save",
    "/WSCView/ListData\\..\\Save",
    "/Image/InlineImage/../../WSC/Save",
    "/Attachment/GetBlob/%2e%2e/%2e%2e/WSC/Save",
    "/Account/Logout",
    "WSCView/ListData/Incidents",
  ];
  for (const path of bad) {
    const r = await ask({ path, method: "POST", body: "a=1" });
    assert.equal(r && r.error, "percorso non consentito", path);
  }
  assert.equal(fetched.length, 0);
  // la parte dopo "?" non viene normalizzata da fetch: lì punti e %2e restano permessi
  const ok = await ask({ path: "/WSCView/ObjectSearch?_pl=it&query=a%2Eb/../c", method: "GET" });
  assert.ok(ok && !ok.error);
  assert.equal(fetched.length, 1);
  assert.match(fetched[0].url, /_rtkt=1$/);
});
