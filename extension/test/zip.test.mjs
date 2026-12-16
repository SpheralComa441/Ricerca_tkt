import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { crc32, sanitizeZipEntryName, dedupeZipNames, attachmentsZipFilename, buildZip } from "../lib/zip.js";

function parseZipEntries(zipBytes) {
  const buf = Buffer.from(zipBytes);
  // Verifica End of Central Directory negli ultimi 22 byte
  const eocdOff = buf.length - 22;
  assert.equal(buf.readUInt32LE(eocdOff), 0x06054b50, "firma EOCD valida");
  const entryCount = buf.readUInt16LE(eocdOff + 10);
  const cdSize = buf.readUInt32LE(eocdOff + 12);
  const cdOffset = buf.readUInt32LE(eocdOff + 16);
  assert.equal(cdOffset + cdSize, eocdOff, "Central Directory contigua all'EOCD");

  const entries = [];
  let pos = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    assert.equal(buf.readUInt32LE(pos), 0x02014b50, "firma Central Directory Header");
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const crc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const cmtLen = buf.readUInt16LE(pos + 32);
    const localOff = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + cmtLen;

    // Legge il Local File Header corrispondente e decomprime il payload
    assert.equal(buf.readUInt32LE(localOff), 0x04034b50, "firma Local File Header");
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const rawPayload = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? zlib.inflateRawSync(rawPayload) : rawPayload;
    assert.equal(data.length, uncompSize, `lunghezza decompressa di ${name}`);
    assert.equal(crc32(data), crc, `CRC-32 corrispondente per ${name}`);
    entries.push({ name, flags, method, crc, compSize, uncompSize, data: new Uint8Array(data) });
  }
  return entries;
}

test("zip: sanitizeZipEntryName, dedupeZipNames e attachmentsZipFilename", () => {
  assert.equal(sanitizeZipEntryName("../../cartella/Prova:1?.txt"), "Prova_1_.txt");
  assert.equal(sanitizeZipEntryName("  ...  ", "fallback.bin"), "fallback.bin");
  assert.deepEqual(
    dedupeZipNames(["Cattura.PNG", "cattura.png", "Cattura.PNG", "README"]),
    ["Cattura.PNG", "cattura (2).png", "Cattura (3).PNG", "README"],
  );
  assert.equal(attachmentsZipFilename({ id: "11973804Z", source: "touch" }), "allegati_ticket_11973804Z.zip");
  assert.equal(attachmentsZipFilename({ id: "9018200", source: "ar" }), "allegati_ticket_9018200.zip");
  assert.equal(attachmentsZipFilename({ id: "KB4335", source: "kb", label: "KB4335Z" }), "allegati_KB4335Z.zip");
  assert.equal(attachmentsZipFilename({ id: "FAQ5857", source: "faq", label: "FAQ25598HR" }), "allegati_FAQ25598HR.zip");
});

test("zip: buildZip crea archivio PKZIP valido con DEFLATE, STORE, nomi UTF-8 e deduplicazione", async () => {
  const bigText = new TextEncoder().encode("Riga ripetuta per compressione cedolino 123456\n".repeat(40));
  const smallBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  const pngDup = new Uint8Array(200).fill(0xab);

  const zip = await buildZip([
    { name: "Relazione attività è così.txt", bytes: bigText, date: new Date(2026, 10, 27, 15, 30, 10) },
    { name: "Cattura.PNG", bytes: smallBytes },
    { name: "cattura.png", bytes: pngDup },
  ]);

  const entries = parseZipEntries(zip);
  assert.equal(entries.length, 3);
  assert.equal(entries[0].name, "Relazione attività è così.txt");
  assert.equal(entries[0].flags & 0x0800, 0x0800, "flag UTF-8 impostato");
  assert.equal(entries[0].method, 8, "file testuale >128 byte compresso con DEFLATE");
  assert.ok(entries[0].compSize < entries[0].uncompSize, "dimensione compressa inferiore all'originale");
  assert.deepEqual(entries[0].data, bigText);

  assert.equal(entries[1].name, "Cattura.PNG");
  assert.equal(entries[1].method, 0, "file piccolo salvato in STORE");
  assert.deepEqual(entries[1].data, smallBytes);

  assert.equal(entries[2].name, "cattura (2).png", "duplicato case-insensitive rinominato");
  assert.equal(entries[2].method, 0, "file PNG già compresso salvato in STORE");
  assert.deepEqual(entries[2].data, pngDup);
});
