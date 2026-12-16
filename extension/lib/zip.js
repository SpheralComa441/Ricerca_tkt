// Costruttore ZIP standard (PKZIP) senza librerie esterne.
// Usa CompressionStream("deflate-raw") quando conviene (con STORE automatico su file già compressi o piccoli)
// e flag UTF-8 (0x0800) così accenti e spazi nei nomi file restano intatti su Windows e macOS.

import { displayTicketNumber } from "./util.js";

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

const ALREADY_COMPRESSED =
  /\.(zip|7z|rar|gz|tgz|bz2|xz|png|jpe?g|gif|webp|avif|mp4|webm|mp3|ogg|pdf|docx|xlsx|xlsm|pptx|odt|ods|p7m)$/i;

/** CRC-32 standard IEEE 802.3 su Uint8Array. */
export function crc32(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Pulisce il nome di un file destinato a uno ZIP (niente percorsi, caratteri vietati o punti finali). */
export function sanitizeZipEntryName(rawName, fallback = "allegato") {
  let s = String(rawName || "").replace(/\\/g, "/");
  s = s.split("/").pop() || "";
  s = s
    .replace(/[\x00-\x1f]/g, "")
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, "");
  return s || fallback;
}

/** Rende univoci i nomi nello ZIP senza distinzione tra maiuscole e minuscole (`File.txt`, `File (2).txt`). */
export function dedupeZipNames(names) {
  const seen = new Set();
  const out = [];
  for (let idx = 0; idx < (names || []).length; idx++) {
    const clean = sanitizeZipEntryName(names[idx], `allegato_${idx + 1}`);
    const dot = clean.lastIndexOf(".");
    const hasExt = dot > 0 && dot < clean.length - 1;
    const stem = hasExt ? clean.slice(0, dot) : clean;
    const ext = hasExt ? clean.slice(dot) : "";
    let cand = clean;
    let n = 2;
    while (seen.has(cand.toLowerCase())) {
      cand = `${stem} (${n})${ext}`;
      n++;
    }
    seen.add(cand.toLowerCase());
    out.push(cand);
  }
  return out;
}

/** Nome file pulito per lo ZIP di tutti gli allegati di un ticket, KB o FAQ. */
export function attachmentsZipFilename({ id = "", source = "touch", label = "" } = {}) {
  const safe = (v) =>
    String(v || "")
      .trim()
      .replace(/[^A-Za-z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "");
  if (source === "kb") return `allegati_${safe(label || id || "KB") || "KB"}.zip`;
  if (source === "faq") return `allegati_${safe(label || id || "FAQ") || "FAQ"}.zip`;
  const num = displayTicketNumber(id || label || "");
  return `allegati_ticket_${safe(num || id || "ticket") || "ticket"}.zip`;
}

function dosDateTime(input) {
  let d = input instanceof Date ? input : input != null ? new Date(input) : new Date();
  if (isNaN(d)) d = new Date();
  const year = Math.min(2107, Math.max(1980, d.getFullYear()));
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const mins = d.getMinutes();
  const secs = Math.floor(d.getSeconds() / 2);
  const dosTime = (hours << 11) | (mins << 5) | secs;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

async function deflateRaw(bytes) {
  const cs = new CompressionStream("deflate-raw");
  const writer = cs.writable.getWriter();
  const reader = cs.readable.getReader();
  const chunks = [];
  let total = 0;

  const pump = (async () => {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
  })();

  await writer.write(bytes);
  await writer.close();
  await pump;

  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/**
 * Impacchetta `files` (`[{ name, bytes, date }]`) in un archivio ZIP standard (`Uint8Array`).
 */
export async function buildZip(files, { compress = true } = {}) {
  const list = Array.isArray(files) ? files.filter((f) => f && f.bytes != null) : [];
  const names = dedupeZipNames(list.map((f, i) => f.name || `allegato_${i + 1}`));
  const enc = new TextEncoder();

  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  let centralSize = 0;

  for (let i = 0; i < list.length; i++) {
    const f = list[i];
    const entryName = names[i];
    const nameBytes = enc.encode(entryName);
    const raw = f.bytes instanceof Uint8Array ? f.bytes : new Uint8Array(f.bytes);
    const crc = crc32(raw);
    const { dosTime, dosDate } = dosDateTime(f.date);

    let method = 0; // STORE
    let payload = raw;
    const canDeflate =
      compress &&
      raw.byteLength >= 128 &&
      typeof CompressionStream === "function" &&
      !ALREADY_COMPRESSED.test(entryName);
    if (canDeflate) {
      try {
        const deflated = await deflateRaw(raw);
        if (deflated.byteLength < raw.byteLength) {
          method = 8; // DEFLATE
          payload = deflated;
        }
      } catch {
        method = 0;
        payload = raw;
      }
    }

    // Local File Header (30 bytes + filename)
    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // version needed: 2.0
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, method, true);
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, payload.byteLength, true);
    lv.setUint32(22, raw.byteLength, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true); // extra field length
    lh.set(nameBytes, 30);

    // Central Directory Header (46 bytes + filename)
    const ch = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true); // version made by
    cv.setUint16(6, 20, true); // version needed
    cv.setUint16(8, 0x0800, true); // UTF-8 filename flag
    cv.setUint16(10, method, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, payload.byteLength, true);
    cv.setUint32(24, raw.byteLength, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true); // extra len
    cv.setUint16(32, 0, true); // comment len
    cv.setUint16(34, 0, true); // disk number
    cv.setUint16(36, 0, true); // internal attrs
    cv.setUint32(38, 0, true); // external attrs
    cv.setUint32(42, localOffset, true);
    ch.set(nameBytes, 46);

    localParts.push(lh, payload);
    localOffset += lh.byteLength + payload.byteLength;
    centralParts.push(ch);
    centralSize += ch.byteLength;
  }

  // End of Central Directory Record (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, list.length, true);
  ev.setUint16(10, list.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, localOffset, true);
  ev.setUint16(20, 0, true);

  const out = new Uint8Array(localOffset + centralSize + eocd.byteLength);
  let pos = 0;
  for (const p of localParts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  for (const p of centralParts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  out.set(eocd, pos);
  return out;
}
