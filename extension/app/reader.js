// Lettore: Ticket (HDA Touch / Ricerca avanzata), Knowledge Base (HD Touch) e FAQ (HD Touch).

import { h, clear, icon, highlight, toast } from "./dom.js";
import { fmtDateTime, fmtDate, ticketNumber, displayTicketNumber, isLegacyTicketNumber, debounce, pool } from "../lib/util.js";
import { statusInfo } from "../lib/statuses.js";
import { sanitizeHtml, textToFragment, splitQuoted, htmlToText } from "../lib/richtext.js";
import { timelineText, formatTicketTxt, ticketTxtFilename } from "../lib/ticket.js";
import { highlightPatterns } from "../lib/relevance.js";
import { guessMimeFromName, sniffImageMime, attachmentPreviewKind } from "../lib/hda.js";
import { buildZip, attachmentsZipFilename } from "../lib/zip.js";
import { kbLabel, isKbId, kbStatusInfo, kbNumericId } from "../lib/kb.js";
import { faqLabel, isFaqId, faqStatusInfo, faqNumericId } from "../lib/faq.js";

const isKbRow = (id, row, full) => ((full && full.source) || (row && row.source)) === "kb" || isKbId(id);
const isFaqRow = (id, row, full) => ((full && full.source) || (row && row.source)) === "faq" || isFaqId(id);
const shownNumber = (id, row, full) =>
  isKbRow(id, row, full)
    ? kbLabel(row && (row.code || row.kbId) ? row : { id })
    : isFaqRow(id, row, full)
      ? faqLabel(row && (row.code || row.faqId) ? row : { id })
      : displayTicketNumber(id);

const ROLE_LABEL = { customer: "Cliente", operator: "Operatore", system: "Sistema" };

// Cache in memoria degli allegati e delle immagini inline già scaricate nella sessione
const attCache = new Map();
const inlineImgCache = new Map(); // key → { blobUrl, bytes, contentType, fileName }
const inlineImgPending = new Map(); // key → Promise<{ blobUrl, bytes, contentType, fileName }>
let activePreviewUrl = null;
let activePreviewImgUrl = null; // blob image/svg+xml riservato all'<img> dell'anteprima di un SVG
let previewSeq = 0;
// URL di immagini inline tolte dalla cache ma ancora mostrate nel lettore: si revocano quando nessuna <img> li usa più
const retiredImgUrls = new Set();

const isWebUrl = (u) => /^https?:\/\//i.test(String(u || ""));

function blobUrlInUse(url) {
  for (const img of document.images) if (img.src === url) return true;
  return false;
}

function revokeRetiredImgUrls() {
  for (const url of retiredImgUrls) {
    if (blobUrlInUse(url)) continue;
    retiredImgUrls.delete(url);
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* */
    }
  }
}

function cacheInlineImage(key, entry) {
  if (inlineImgCache.has(key)) return inlineImgCache.get(key);
  if (inlineImgCache.size >= 40) {
    const oldestKey = inlineImgCache.keys().next().value;
    if (oldestKey) {
      const old = inlineImgCache.get(oldestKey);
      inlineImgCache.delete(oldestKey);
      if (old && old.blobUrl) retiredImgUrls.add(old.blobUrl);
    }
  }
  if (retiredImgUrls.size) revokeRetiredImgUrls();
  inlineImgCache.set(key, entry);
  return entry;
}

function loadInlineImageOnce(key, loader) {
  if (inlineImgCache.has(key)) return Promise.resolve(inlineImgCache.get(key));
  if (inlineImgPending.has(key)) return inlineImgPending.get(key);
  const p = Promise.resolve()
    .then(loader)
    .then((item) => cacheInlineImage(key, item))
    .finally(() => {
      if (inlineImgPending.get(key) === p) inlineImgPending.delete(key);
    });
  inlineImgPending.set(key, p);
  return p;
}

function revokePreviewUrl() {
  for (const url of [activePreviewUrl, activePreviewImgUrl]) {
    if (!url) continue;
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* */
    }
  }
  activePreviewUrl = null;
  activePreviewImgUrl = null;
}

function b64ToBytes(b64) {
  const clean = String(b64 || "").replace(/\s+/g, "");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function fmtBytes(n) {
  const b = Number(n) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1).replace(".", ",")} KB`;
  return `${(b / (1024 * 1024)).toFixed(2).replace(".", ",")} MB`;
}

function fileExtLabel(att) {
  const name = String((att && att.fileName) || "").trim();
  const m = /\.([A-Za-z0-9]{1,6})$/.exec(name);
  if (m) return m[1].toUpperCase();
  const ct = String((att && att.contentType) || "").toLowerCase();
  if (ct.includes("pdf")) return "PDF";
  if (ct.includes("image/")) return "IMG";
  if (ct.includes("csv")) return "CSV";
  if (ct.includes("excel") || ct.includes("spreadsheet")) return "XLS";
  if (ct.includes("word")) return "DOC";
  if (ct.includes("text/")) return "TXT";
  return "FILE";
}

function fileExtClass(ext) {
  const e = String(ext || "").toLowerCase();
  if (e === "pdf") return "ext-pdf";
  if (["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "tif", "tiff", "img"].includes(e)) return "ext-img";
  if (["xls", "xlsx", "xlsm", "csv"].includes(e)) return "ext-xls";
  if (["zip", "rar", "7z", "tar", "gz", "tgz"].includes(e)) return "ext-zip";
  if (["doc", "docx", "odt", "rtf"].includes(e)) return "ext-doc";
  return "ext-gen";
}

async function fetchAttachmentData(ctx, att, parentId) {
  const cacheKey = `${parentId || ""}:${att.id}`;
  if (attCache.has(cacheKey)) return attCache.get(cacheKey);
  let bytes;
  let fileName;
  let contentType;
  if (att.arPath) {
    if (!ctx || !ctx.ar || typeof ctx.ar.requestBinary !== "function") {
      throw new Error("Connessione all'Area Riservata non disponibile per aprire l'allegato");
    }
    const res = await ctx.ar.requestBinary(att.arPath, { fileName: att.fileName || "" });
    bytes = res.bytes;
    fileName = res.fileName || att.fileName || `${att.id}.bin`;
    const ct = String(res.contentType || "").trim();
    contentType = ct && ct !== "application/octet-stream" ? ct : att.contentType || guessMimeFromName(fileName);
  } else {
    if (!ctx || !ctx.hda || typeof ctx.hda.previewAttachment !== "function") {
      throw new Error("Connessione a HDA TOUCH non disponibile per scaricare l'allegato");
    }
    const res = await ctx.hda.previewAttachment(att.id, {
      parentObject: att.parentObject || "Incident",
      parentObjectId: att.parentObjectId || parentId || "",
      contentType: att.contentType || "",
      fileName: att.fileName || "",
    });
    bytes = b64ToBytes(res.content);
    fileName = res.fileName || att.fileName || `${att.id}.bin`;
    contentType = res.contentType || att.contentType || guessMimeFromName(fileName);
  }
  const item = { bytes, fileName, contentType };
  if (attCache.size >= 12) {
    const oldest = attCache.keys().next().value;
    if (oldest) attCache.delete(oldest);
  }
  attCache.set(cacheKey, item);
  return item;
}

function triggerBlobDownload(bytes, fileName, contentType) {
  const blob = new Blob([bytes], { type: contentType || "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName || "allegato";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* */
    }
  }, 45000);
}

export function exportTicketTxt(full) {
  const txt = formatTicketTxt(full);
  const bytes = new TextEncoder().encode("\uFEFF" + txt.replace(/\r?\n/g, "\r\n"));
  const name = ticketTxtFilename(full);
  triggerBlobDownload(bytes, name, "text/plain;charset=utf-8");
  toast(`Esportato: ${name}`, "ok", 2200);
}

async function downloadAttachment(ctx, att, parentId, btn = null) {
  if (!att) return;
  if (att.url) {
    if (isWebUrl(att.url)) window.open(att.url, "_blank", "noopener");
    return;
  }
  const origDisabled = btn ? btn.disabled : false;
  if (btn) btn.disabled = true;
  try {
    const data = await fetchAttachmentData(ctx, att, parentId);
    triggerBlobDownload(data.bytes, data.fileName, data.contentType);
    toast(`Scaricato: ${data.fileName}`, "ok", 2200);
  } catch (e) {
    ctx.log && ctx.log(`allegato ${att.id}: ${e.message}`);
    toast(`Errore scaricamento allegato: ${e.message}`, "err", 4000);
  } finally {
    if (btn) btn.disabled = origDisabled;
  }
}

async function downloadAllAttachments(ctx, attachments, parentId, btn = null, zipName = "allegati.zip") {
  if (!attachments || !attachments.length) return;
  const downloadable = attachments.filter((a) => a && !a.url);
  if (!downloadable.length) {
    toast("Questi allegati si aprono solo direttamente dalla scheda del portale", "info", 3500);
    return;
  }
  const origChildren = btn ? [...btn.childNodes] : null;
  if (btn) btn.disabled = true;
  const setStatus = (label) => {
    if (!btn) return;
    clear(btn);
    btn.appendChild(icon("download"));
    btn.appendChild(document.createTextNode(label));
  };
  try {
    const files = [];
    const failed = [];
    // due download alla volta (risposte base64 pesanti sulla sessione condivisa); lo ZIP segue l'ordine dell'elenco
    const n = downloadable.length;
    const results = new Array(n);
    let done = 0;
    setStatus(`Scarico 1/${n}…`);
    await pool(downloadable, 2, async (att, i) => {
      try {
        results[i] = { ok: true, data: await fetchAttachmentData(ctx, att, parentId) };
      } catch (e) {
        results[i] = { ok: false, e };
        ctx.log && ctx.log(`allegato ZIP ${att.id}: ${e.message}`);
      }
      setStatus(`Scarico ${Math.min(++done + 1, n)}/${n}…`);
    });
    for (let i = 0; i < n; i++) {
      const att = downloadable[i];
      const r = results[i];
      if (r && r.ok) {
        files.push({
          name: r.data.fileName || att.fileName || `${att.id}.bin`,
          bytes: r.data.bytes,
          date: att.date || null,
        });
      } else {
        failed.push(att.fileName || att.id);
      }
    }
    if (!files.length) {
      toast("Impossibile scaricare gli allegati per creare lo ZIP", "err", 4000);
      return;
    }
    setStatus("Creo ZIP…");
    const zipBytes = await buildZip(files);
    triggerBlobDownload(zipBytes, zipName || "allegati.zip", "application/zip");
    if (failed.length) {
      toast(`Scaricato ${zipName}: ${files.length} file (${failed.length} non disponibili)`, "info", 4200);
    } else {
      toast(`Scaricato: ${zipName} (${files.length} file)`, "ok", 2600);
    }
  } catch (e) {
    ctx.log && ctx.log(`creazione ZIP: ${e.message}`);
    toast(`Errore creazione ZIP: ${e.message}`, "err", 4000);
  } finally {
    if (btn) {
      if (origChildren) {
        clear(btn);
        for (const c of origChildren) btn.appendChild(c);
      }
      btn.disabled = false;
    }
  }
}

function dataUriToItem(dataUri, alt = "") {
  const m = /^data:(image\/[^;]+);base64,([a-z0-9+/=\s]+)$/i.exec(String(dataUri || "").trim());
  if (!m) return null;
  const contentType = m[1].toLowerCase();
  const rawExt = contentType.split("/")[1] || "png";
  const ext = rawExt === "jpeg" ? "jpg" : rawExt.replace(/^x-/, "").split("+")[0];
  const bytes = b64ToBytes(m[2]);
  const cleanAlt = String(alt || "")
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return {
    bytes,
    contentType,
    fileName: `${cleanAlt || "immagine"}.${ext}`,
  };
}

function openInlineImagePreview(imgEl, item) {
  if (!item || !item.bytes) return;
  const dlg = document.getElementById("attDlg");
  if (!dlg) return;
  ++previewSeq;
  revokePreviewUrl();
  clear(dlg);
  const url = URL.createObjectURL(new Blob([item.bytes], { type: item.contentType || "image/png" }));
  activePreviewUrl = url;
  const title = item.fileName || (imgEl && imgEl.alt) || "Immagine";
  const ext = fileExtLabel({ fileName: title, contentType: item.contentType || "image/png" });
  const openTabBtn = h("button", { class: "btn btn-small", title: "Apri l'immagine in una nuova scheda", onclick: () => window.open(url, "_blank", "noopener") }, icon("external"), "Apri in scheda");
  const dlBtn = h("button", { class: "btn btn-small btn-primary", onclick: () => triggerBlobDownload(item.bytes, title, item.contentType || "image/png") }, icon("download"), "Scarica");
  const closeBtn = h("button", { class: "btn btn-icon", title: "Chiudi (Esc)", onclick: () => { revokePreviewUrl(); dlg.close(); } }, icon("close"));
  dlg.appendChild(
    h("div", { class: "dlg-h att-dlg-h" },
      h("span", { class: `att-ext ${fileExtClass(ext)}` }, ext),
      h("h2", { class: "att-dlg-title", title }, title),
      h("span", { class: "hint" }, fmtBytes(item.bytes.byteLength)),
      h("div", { class: "att-dlg-actions" }, openTabBtn, dlBtn, closeBtn)));
  dlg.appendChild(h("div", { class: "dlg-b att-viewer" }, h("div", { class: "att-img-wrap" }, h("img", { class: "att-img", src: activePreviewUrl, alt: title }))));
  dlg.onclose = () => revokePreviewUrl();
  if (!dlg.open) dlg.showModal();
}

function replaceImgWithFallback(img, label) {
  if (!img || !img.parentNode) return;
  const ph = document.createElement("span");
  ph.className = "rt-img";
  ph.textContent = label;
  img.replaceWith(ph);
}

function matchCidAttachment(cid, cidName, alt, entryAtts, allAtts, usedIds) {
  const cleanCid = String(cid || "").toLowerCase();
  const cleanName = String(cidName || "").toLowerCase();
  const cleanAlt = String(alt || "").trim().toLowerCase();
  const stem = cleanName.replace(/\.[a-z0-9]{1,5}$/, "");
  const ordered = [];
  const seen = new Set();
  for (const a of [...(entryAtts || []), ...(allAtts || [])]) {
    if (!a || !a.id || seen.has(a.id) || a.url) continue;
    seen.add(a.id);
    ordered.push(a);
  }
  const exact = ordered.find((a) => {
    const fn = String(a.fileName || "").trim().toLowerCase();
    return fn && (fn === cleanCid || fn === cleanName || (cleanAlt && fn === cleanAlt));
  });
  if (exact) return exact;
  if (stem.length >= 3) {
    const partial = ordered.find((a) => {
      const fn = String(a.fileName || "").trim().toLowerCase();
      return fn && (fn.includes(stem) || cleanName.includes(fn.replace(/\.[a-z0-9]{1,5}$/, "")));
    });
    if (partial) return partial;
  }
  const isImgAtt = (a) => fileExtClass(fileExtLabel(a)) === "ext-img" || /^image\//i.test(String(a.contentType || ""));
  const entryImgs = (entryAtts || []).filter((a) => a && !a.url && isImgAtt(a) && !usedIds.has(a.id));
  if (entryImgs.length) return entryImgs[0];
  const allImgs = ordered.filter((a) => isImgAtt(a) && !usedIds.has(a.id));
  if (allImgs.length) return allImgs[0];
  return null;
}

function bindHydratedImage(img, item, onOpen = null) {
  if (!img) return;
  delete img.dataset.rtLoading;
  img.onerror = () => replaceImgWithFallback(img, img.alt ? `[immagine: ${img.alt}]` : "[immagine non disponibile]");
  img.src = item.blobUrl;
  img.title = "Clicca per ingrandire l'immagine";
  img.onclick = (ev) => {
    ev.preventDefault();
    if (onOpen) onOpen();
    else openInlineImagePreview(img, item);
  };
}

function hydrateInlineImages(root, ctx, { entry = null, parentId = "", allAttachments = [], source = "touch" } = {}) {
  if (!root) return;
  const imgs = [...root.querySelectorAll("img.rt-inline-img")];
  if (!imgs.length) return;
  const usedCidAtts = new Set();
  const isKb = source === "kb" || isKbId(parentId);
  const isFaq = source === "faq" || isFaqId(parentId);
  const warmedEntities = new Map();

  for (const img of imgs) {
    const kind = img.dataset.rtKind;
    if (kind === "data") {
      const dataUrl = img.getAttribute("src") || "";
      img.title = "Clicca per ingrandire l'immagine";
      img.onclick = (ev) => {
        ev.preventDefault();
        const item = dataUriToItem(dataUrl, img.alt);
        if (item) openInlineImagePreview(img, item);
      };
      continue;
    }

    if (kind === "hda") {
      const path = img.dataset.rtPath || "";
      if (!path || !ctx || !ctx.hda || typeof ctx.hda.fetchBinary !== "function") {
        replaceImgWithFallback(img, img.alt ? `[immagine: ${img.alt}]` : "[immagine non disponibile]");
        continue;
      }
      const key = `hda:${path}`;
      if (inlineImgCache.has(key)) {
        bindHydratedImage(img, inlineImgCache.get(key));
        continue;
      }
      loadInlineImageOnce(key, async () => {
        let res;
        try {
          res = await ctx.hda.fetchBinary(path);
        } catch (err) {
          if (/^\/Image\/InlineImage\//i.test(path) && typeof ctx.hda.wscGet === "function") {
            const entName = entry && entry.id && entry.kind === "message"
              ? "TicketConversationItem"
              : parentId
                ? isKb ? "KBArticle" : isFaq ? "Faq" : "Incident"
                : "";
            const entId = entry && entry.id && entry.kind === "message"
              ? entry.id
              : parentId
                ? isKb ? kbNumericId(parentId) || parentId : isFaq ? faqNumericId(parentId) || parentId : parentId
                : "";
            if (entName && entId) {
              const warmKey = `${entName}:${entId}`;
              let warmP = warmedEntities.get(warmKey);
              if (!warmP) {
                warmP = ctx.hda.wscGet(entName, entId).catch(() => null);
                warmedEntities.set(warmKey, warmP);
              }
              await warmP;
              res = await ctx.hda.fetchBinary(path);
            } else {
              throw err;
            }
          } else {
            throw err;
          }
        }
        const rawLast = (path.split("/").pop() || "").split("?")[0];
        const isGuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawLast);
        const cleanAlt = (img.alt || "").trim().replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
        const fileName = (isGuid && cleanAlt ? cleanAlt : rawLast) || cleanAlt || "immagine";
        const contentType = sniffImageMime(res.bytes, res.contentType, fileName);
        const ext = contentType.split("/")[1] || "png";
        const cleanName = /\.[a-z0-9]{2,5}$/i.test(fileName) ? fileName : `${fileName}.${ext === "jpeg" ? "jpg" : ext}`;
        const blobUrl = URL.createObjectURL(new Blob([res.bytes], { type: contentType }));
        return { blobUrl, bytes: res.bytes, contentType, fileName: cleanName };
      })
        .then((cached) => bindHydratedImage(img, cached))
        .catch((e) => {
          const gm = /\/Image\/InlineImage\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(path);
          if (gm) {
            const entryAtts = (entry && entry.attachmentItems) || [];
            const matched = matchCidAttachment(gm[1], gm[1], img.alt, entryAtts, allAttachments, usedCidAtts);
            if (matched) {
              usedCidAtts.add(matched.id);
              const cidKey = `cid:${parentId || ""}:${matched.id}`;
              loadInlineImageOnce(cidKey, async () => {
                const data = await fetchAttachmentData(ctx, matched, parentId);
                const contentType = sniffImageMime(data.bytes, data.contentType, data.fileName);
                const blobUrl = URL.createObjectURL(new Blob([data.bytes], { type: contentType }));
                return { blobUrl, bytes: data.bytes, contentType, fileName: data.fileName };
              })
                .then((cached) => bindHydratedImage(img, cached, () => openAttachmentPreview(ctx, matched, parentId)))
                .catch((e2) => {
                  ctx.log && ctx.log(`immagine inline ${path}: ${e2.message}`);
                  replaceImgWithFallback(img, img.alt ? `[immagine: ${img.alt}]` : "[immagine non disponibile]");
                });
              return;
            }
          }
          ctx.log && ctx.log(`immagine inline ${path}: ${e.message}`);
          replaceImgWithFallback(img, img.alt ? `[immagine: ${img.alt}]` : "[immagine non disponibile]");
        });
      continue;
    }

    if (kind === "ar") {
      const path = img.dataset.rtPath || "";
      if (!path || !ctx || !ctx.ar || typeof ctx.ar.requestBinary !== "function") {
        replaceImgWithFallback(img, img.alt ? `[immagine: ${img.alt}]` : "[immagine non disponibile]");
        continue;
      }
      const key = `ar:${path}`;
      if (inlineImgCache.has(key)) {
        bindHydratedImage(img, inlineImgCache.get(key));
        continue;
      }
      loadInlineImageOnce(key, async () => {
        const res = await ctx.ar.requestBinary(path, { fileName: img.alt || "immagine.png" });
        const contentType = sniffImageMime(res.bytes, res.contentType, res.fileName || img.alt || "immagine.png");
        const fileName = res.fileName || img.alt || "immagine.png";
        const blobUrl = URL.createObjectURL(new Blob([res.bytes], { type: contentType }));
        return { blobUrl, bytes: res.bytes, contentType, fileName };
      })
        .then((cached) => bindHydratedImage(img, cached))
        .catch((e) => {
          ctx.log && ctx.log(`immagine AR ${path}: ${e.message}`);
          replaceImgWithFallback(img, img.alt ? `[immagine: ${img.alt}]` : "[immagine non disponibile]");
        });
      continue;
    }

    if (kind === "cid") {
      const cid = img.dataset.rtCid || "";
      const cidName = img.dataset.rtCidName || "";
      const entryAtts = (entry && entry.attachmentItems) || [];
      const matched = matchCidAttachment(cid, cidName, img.alt, entryAtts, allAttachments, usedCidAtts);
      if (!matched) {
        replaceImgWithFallback(img, img.alt || cidName ? `[immagine: ${img.alt || cidName}]` : "[immagine]");
        continue;
      }
      usedCidAtts.add(matched.id);
      const key = `cid:${parentId || ""}:${matched.id}`;
      if (inlineImgCache.has(key)) {
        bindHydratedImage(img, inlineImgCache.get(key), () => openAttachmentPreview(ctx, matched, parentId));
        continue;
      }
      loadInlineImageOnce(key, async () => {
        const data = await fetchAttachmentData(ctx, matched, parentId);
        const contentType = sniffImageMime(data.bytes, data.contentType, data.fileName);
        const blobUrl = URL.createObjectURL(new Blob([data.bytes], { type: contentType }));
        return { blobUrl, bytes: data.bytes, contentType, fileName: data.fileName };
      })
        .then((cached) => bindHydratedImage(img, cached, () => openAttachmentPreview(ctx, matched, parentId)))
        .catch((e) => {
          ctx.log && ctx.log(`immagine cid ${cid}: ${e.message}`);
          replaceImgWithFallback(img, img.alt || cidName ? `[immagine: ${img.alt || cidName}]` : "[immagine non disponibile]");
        });
    }
  }
}

function parseCsvPreview(text, maxRows = 250) {
  const lines = String(text || "").split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (!lines.length) return null;
  const first = lines[0];
  const sep = (first.match(/;/g) || []).length >= (first.match(/,/g) || []).length ? ";" : ",";
  const rows = [];
  for (let i = 0; i < Math.min(lines.length, maxRows); i++) {
    const line = lines[i];
    const cells = [];
    let cur = "";
    let inQ = false;
    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      if (ch === '"') {
        if (inQ && line[c + 1] === '"') {
          cur += '"';
          c++;
        } else {
          inQ = !inQ;
        }
      } else if (ch === sep && !inQ) {
        cells.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    cells.push(cur.trim());
    rows.push(cells);
  }
  return { rows, totalLines: lines.length };
}

async function openAttachmentPreview(ctx, att, parentId) {
  if (!att) return;
  if (att.url) {
    if (isWebUrl(att.url)) window.open(att.url, "_blank", "noopener");
    return;
  }
  const my = ++previewSeq;
  const dlg = document.getElementById("attDlg");
  if (!dlg) {
    await downloadAttachment(ctx, att, parentId);
    return;
  }
  revokePreviewUrl();
  clear(dlg);

  const ext = fileExtLabel(att);
  const sizeSpan = h("span", { class: "hint" });
  const openTabBtn = h("button", { class: "btn btn-small", hidden: true, title: "Apri il file in una nuova scheda" }, icon("external"), "Apri in scheda");
  const dlBtn = h("button", { class: "btn btn-small btn-primary", onclick: () => downloadAttachment(ctx, att, parentId, dlBtn) }, icon("download"), "Scarica");
  const closeBtn = h("button", { class: "btn btn-icon", title: "Chiudi (Esc)", onclick: () => { revokePreviewUrl(); dlg.close(); } }, icon("close"));
  const viewer = h("div", { class: "dlg-b att-viewer" }, h("div", { class: "loading" }, h("span", { class: "spinner" }), `Carico ${att.fileName || "allegato"}…`));

  dlg.appendChild(
    h("div", { class: "dlg-h att-dlg-h" },
      h("span", { class: `att-ext ${fileExtClass(ext)}` }, ext),
      h("h2", { class: "att-dlg-title", title: att.fileName || "" }, att.fileName || att.id),
      sizeSpan,
      h("div", { class: "att-dlg-actions" }, openTabBtn, dlBtn, closeBtn)));
  dlg.appendChild(viewer);
  dlg.onclose = () => revokePreviewUrl();
  if (!dlg.open) dlg.showModal();

  try {
    const data = await fetchAttachmentData(ctx, att, parentId);
    if (my !== previewSeq || !dlg.open) return;
    sizeSpan.textContent = fmtBytes(data.bytes.byteLength);
    clear(viewer);

    // tipo base senza parametri; HTML, XHTML, XML e SVG non si aprono mai come documenti vivi (blob text/plain)
    const { isPdf, isImage, isCsv, isHtml, isText, isVideo, blobType, svgImageType } = attachmentPreviewKind(data.contentType, data.fileName);
    const url = URL.createObjectURL(new Blob([data.bytes], { type: blobType }));
    activePreviewUrl = url;
    openTabBtn.hidden = false;
    openTabBtn.onclick = () => window.open(url, "_blank", "noopener");

    if (isPdf) {
      viewer.appendChild(h("iframe", { class: "att-frame", src: activePreviewUrl, title: data.fileName || "Anteprima PDF" }));
    } else if (isImage && svgImageType) {
      // l'SVG si vede solo come immagine (dentro <img> non esegue script); niente trascinamento o menu "Apri immagine"
      activePreviewImgUrl = URL.createObjectURL(new Blob([data.bytes], { type: svgImageType }));
      viewer.appendChild(h("div", { class: "att-img-wrap" }, h("img", { class: "att-img", src: activePreviewImgUrl, alt: data.fileName || "Immagine allegata", draggable: "false", oncontextmenu: (ev) => ev.preventDefault() })));
    } else if (isImage) {
      viewer.appendChild(h("div", { class: "att-img-wrap" }, h("img", { class: "att-img", src: activePreviewUrl, alt: data.fileName || "Immagine allegata" })));
    } else if (isCsv) {
      const text = new TextDecoder("utf-8", { fatal: false }).decode(data.bytes);
      const parsed = parseCsvPreview(text, 250);
      if (parsed && parsed.rows.length) {
        const [headRow, ...bodyRows] = parsed.rows;
        viewer.appendChild(
          h("div", { class: "att-table-wrap" },
            h("table", { class: "att-table" },
              h("thead", null, h("tr", null, headRow.map((c) => h("th", null, c)))),
              h("tbody", null, bodyRows.map((r) => h("tr", null, r.map((c) => h("td", null, c)))))),
            parsed.totalLines > parsed.rows.length
              ? h("div", { class: "hint", style: { padding: "8px 0" } }, `Mostrate le prime ${parsed.rows.length} righe su ${parsed.totalLines}. Scarica il file per aprirlo completo.`)
              : null));
      } else {
        viewer.appendChild(h("pre", { class: "att-pre" }, text));
      }
    } else if (isHtml) {
      const html = new TextDecoder("utf-8", { fatal: false }).decode(data.bytes);
      const src = att && att.arPath ? "storico" : att && att.parentObject === "KBArticle" ? "kb" : att && att.parentObject === "Faq" ? "faq" : "touch";
      const htmlBox = h("div", { class: "att-html" }, sanitizeHtml(html, document, { source: src }));
      hydrateInlineImages(htmlBox, ctx, { parentId, source: src });
      viewer.appendChild(htmlBox);
    } else if (isText) {
      const text = new TextDecoder("utf-8", { fatal: false }).decode(data.bytes);
      const copyBtn = h("button", { class: "btn btn-small", style: { justifySelf: "start" }, onclick: () => { navigator.clipboard.writeText(text); toast("Testo dell'allegato copiato", "ok", 1800); } }, icon("copy"), "Copia testo");
      viewer.appendChild(h("div", { class: "att-text-wrap" }, copyBtn, h("pre", { class: "att-pre" }, text)));
    } else if (isVideo) {
      viewer.appendChild(h("video", { class: "att-video", controls: true, preload: "metadata", src: activePreviewUrl }));
    } else {
      viewer.appendChild(
        h("div", { class: "att-binary" },
          h("span", { class: `att-ext ${fileExtClass(ext)}`, style: { fontSize: "15px", padding: "6px 12px" } }, ext),
          h("h3", null, data.fileName),
          h("div", { class: "hint" }, `Formato ${data.contentType || "binario"} · ${fmtBytes(data.bytes.byteLength)}`),
          h("button", { class: "btn btn-primary", style: { marginTop: "10px" }, onclick: () => triggerBlobDownload(data.bytes, data.fileName, data.contentType) }, icon("download"), "Scarica sul computer")));
    }
  } catch (e) {
    ctx.log && ctx.log(`anteprima allegato ${att.id}: ${e.message}`);
    if (my !== previewSeq) return;
    clear(viewer);
    viewer.appendChild(
      h("div", { class: "err-box" },
        "Impossibile caricare l'anteprima dell'allegato: " + e.message,
        h("div", { style: { display: "flex", gap: "8px", marginTop: "8px" } },
          h("button", { class: "btn", onclick: () => openAttachmentPreview(ctx, att, parentId) }, "Riprova"))));
  }
}

function ticketExportSection(full) {
  const entries = (full && full.timeline) || [];
  const nTotal = entries.length;
  const nInternal = entries.filter((e) => e && (e.internal || e.secondLevel)).length;
  const detail = nTotal
    ? `${nTotal} scamb${nTotal === 1 ? "io" : "i"} in ordine cronologico${
        nInternal
          ? ` · inclus${nInternal === 1 ? "a 1 nota interna / 2° livello" : `e ${nInternal} note interne / 2° livello`}`
          : " · incluse note interne e 2° livello"
      }`
    : "Storia completa del ticket in formato testo (.txt)";
  return h("section", { class: "export-bar", "aria-label": "Estrazione completa del ticket" },
    h("div", { class: "export-bar-info" },
      h("span", { class: "export-bar-title" }, icon("fileText"), "Storia completa (.txt)"),
      h("span", { class: "export-bar-meta" }, detail)),
    h("button", {
      type: "button",
      id: "exportTxtBtn",
      class: "btn btn-small btn-primary",
      title: "Scarica il file .txt con tutta la storia del ticket in ordine cronologico (incluse note interne e scambi con 2° livello)",
      onclick: () => exportTicketTxt(full),
    }, icon("download"), "Esporta storia (.txt)"));
}

function attachmentsSection(ctx, attachments, parentId, zipName) {
  if (!attachments || !attachments.length) return null;
  const downloadableCount = attachments.filter((a) => a && !a.url).length;
  const dlAllBtn =
    attachments.length > 1 && downloadableCount > 0
      ? h("button", { id: "downloadZipBtn", class: "btn btn-small", title: "Scarica tutti gli allegati in un unico file .zip", onclick: () => downloadAllAttachments(ctx, attachments, parentId, dlAllBtn, zipName) }, icon("download"), `Scarica ZIP (${downloadableCount})`)
      : null;

  return h("section", { class: "att-box", "aria-label": "Allegati" },
    h("div", { class: "att-head" },
      h("span", { class: "att-head-title" }, icon("clip"), `Allegati (${attachments.length})`),
      dlAllBtn),
    h("div", { class: "att-list" },
      attachments.map((att) => {
        const ext = fileExtLabel(att);
        const sizeLbl = att.sizeKb ? `${att.sizeKb.toFixed(1).replace(".", ",")} KB` : "";
        const meta = [sizeLbl, att.author, att.date ? fmtDateTime(att.date) : ""].filter(Boolean).join(" · ");
        const dlBtn = h("button", { class: "btn btn-small", title: "Scarica il file sul computer", onclick: (ev) => { ev.stopPropagation(); downloadAttachment(ctx, att, parentId, dlBtn); } }, icon("download"), "Scarica");
        return h("div", { class: "att-item" },
          h("span", { class: `att-ext ${fileExtClass(ext)}` }, ext),
          h("div", { class: "att-info", title: "Clicca per visualizzare l'anteprima", onclick: () => openAttachmentPreview(ctx, att, parentId) },
            h("div", { class: "att-name" }, att.fileName || att.id),
            meta || att.description ? h("div", { class: "att-meta" }, [att.description, meta].filter(Boolean).join(" — ")) : null),
          h("div", { class: "att-actions" },
            h("button", { class: "btn btn-small", title: "Visualizza l'allegato", onclick: () => openAttachmentPreview(ctx, att, parentId) }, icon("eye"), "Visualizza"),
            dlBtn));
      })));
}

function pill(statusId, text) {
  const s = statusInfo(statusId, text);
  return h("span", { class: `pill ${s.group}`, title: statusId || "" }, s.label);
}

export function renderReaderLoading(ctx, id, row) {
  const el = document.getElementById("reader");
  el.hidden = false;
  clear(el);
  el.appendChild(header(ctx, id, row, null));
  const kb = isKbRow(id, row, null);
  const faq = isFaqRow(id, row, null);
  const body = h("div", { class: "rd-body" },
    row ? (kb ? kbFacts(row) : faq ? faqFacts(row) : facts(row, null)) : null,
    h("div", { class: "loading" }, h("span", { class: "spinner" }), kb ? "Carico l'articolo Knowledge Base…" : faq ? "Carico la FAQ completa…" : "Carico la conversazione completa…"));
  el.appendChild(body);
  el.scrollTop = 0;
}

export function renderReaderError(ctx, id, row, err) {
  const el = document.getElementById("reader");
  const body = el.querySelector(".rd-body") || el.appendChild(h("div", { class: "rd-body" }));
  const ld = body.querySelector(".loading");
  if (ld) ld.remove();
  const kb = isKbRow(id, row, null);
  const faq = isFaqRow(id, row, null);
  const isLegacy = !kb && !faq && ((err && err.isLegacyTicket) || (row && row.source === "storico") || (isLegacyTicketNumber(id) && !(row && row.id)));
  const num = ticketNumber(id);
  body.appendChild(
    h("div", { class: "err-box" },
      (kb ? "Non riesco a leggere l'articolo KB: " : faq ? "Non riesco a leggere la FAQ: " : "Non riesco a leggere il ticket: ") + err.message,
      h("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap", marginTop: "10px" } },
        isLegacy && ctx.openArHome
          ? h("button", { class: "btn btn-primary", onclick: () => ctx.openArHome(row && row.arUrl) }, icon("external"), "Apri e collega Area Riservata")
          : null,
        isLegacy && ctx.searchLegacyRefInTouch
          ? h("button", { class: "btn", onclick: () => ctx.searchLegacyRefInTouch(num) }, `Cerca #${num} nei ticket Touch`)
          : null,
        h("button", { class: "btn", onclick: () => ctx.openTicket(id, row, { force: true }) }, "Riprova"))));
}

function header(ctx, id, row, full) {
  const fav = ctx.isFavorite(id);
  const source = (full && full.source) || (row && row.source) || (isKbId(id) ? "kb" : isFaqId(id) ? "faq" : "touch");
  const isStorico = source === "storico";
  const isKb = source === "kb";
  const isFaq = source === "faq";
  const isAr = isStorico || source === "ar";
  const num = shownNumber(id, row, full);
  const t = (full && full.ticket) || {};
  const subject = (row && row.subject) || t.Subject || "";
  const statusId = (row && row.statusId) || t.TicketStatusID || "";

  const copyText = () => {
    const entries = (full.timeline || []).filter((e) => ctx.ui.showInternal || !e.internal);
    const kindLbl = isKb ? "Articolo KB" : isFaq ? "FAQ" : "Ticket";
    navigator.clipboard.writeText(timelineText(entries, `${kindLbl} ${num}${subject ? " — " + subject : ""}`));
    toast(isKb ? "Articolo copiato negli appunti" : isFaq ? "FAQ copiata negli appunti" : ctx.ui.showInternal ? "Ticket copiato negli appunti" : "Ticket copiato negli appunti (senza note interne)", "ok", 1800);
  };
  const printDoc = () => {
    const prevTitle = document.title;
    const kindLbl = isKb ? "KB" : isFaq ? "FAQ" : "Ticket";
    const safeSubj = String(subject || "").replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
    document.title = `${kindLbl} ${num}${safeSubj ? " - " + safeSubj : ""}`;
    let restored = false;
    const restore = () => {
      if (restored) return;
      restored = true;
      document.title = prevTitle;
    };
    window.addEventListener("afterprint", restore, { once: true });
    setTimeout(restore, 1500);
    window.print();
  };
  const arUrl = (full && full.arUrl) || (row && row.arUrl) || "";
  const favBtn = h("button", { class: "btn btn-icon" + (fav ? " star-on" : ""), dataset: { favBtn: "1" }, title: fav ? "Togli dai preferiti" : "Aggiungi ai preferiti", onclick: () => { ctx.toggleFavorite(id, row); } }, icon("star"));

  let statusPill = null;
  if (isKb) {
    const st = kbStatusInfo(row && row.statusId, row && row.statusText);
    statusPill = h("span", { class: `pill ${st.tone}` }, st.label);
  } else if (isFaq) {
    const st = faqStatusInfo(row && row.statusId, row && row.statusText, { byId: true });
    statusPill = h("span", { class: `pill ${st.tone}` }, st.label);
  } else if (statusId || (row && row.statusText)) {
    statusPill = pill(statusId, row && row.statusText);
  }

  const badgeText = isKb ? "Knowledge Base" : isFaq ? "FAQ" : isAr ? "Ricerca avanzata" : "HDA Touch";
  const badgeCls = isKb ? "kb" : isFaq ? "faq" : isAr ? "storico" : "touch";

  const openPortalBtn = isAr
    ? h("button", { class: "btn", title: "Apri questo ticket nell'Area Riservata", onclick: () => ctx.openArHome && ctx.openArHome(arUrl) }, icon("external"), "Apri nell'Area Riservata")
    : isKb
      ? h("button", { class: "btn", title: "Apri questo articolo in HDA TOUCH", onclick: () => ctx.openInTouch((row && row.kbId) || kbNumericId(id), "KBArticle", "CommKB") }, icon("external"), "Apri in Touch")
      : isFaq
        ? h("button", { class: "btn", title: "Apri questa FAQ in HDA TOUCH", onclick: () => ctx.openInTouch((row && row.faqId) || faqNumericId(id), "Faq") }, icon("external"), "Apri in Touch")
        : h("button", { class: "btn", title: "Apri questo ticket in HDA TOUCH", onclick: () => ctx.openInTouch(id, "Incident") }, icon("external"), "Apri in Touch");

  return h("div", { class: "rd-head" },
    h("div", { class: "rd-top" },
      h("span", { class: "rd-num", title: "Copia il codice/numero", onclick: () => { navigator.clipboard.writeText(num); toast("Copiato negli appunti", "ok", 1500); } }, (isKb || isFaq ? "" : "#") + num),
      statusPill,
      h("span", { class: `src-badge src-${badgeCls}` }, badgeText),
      row && row.typeText ? h("span", { class: "tag-mini" }, row.typeText) : null,
      h("div", { class: "rd-actions" },
        favBtn,
        full ? h("button", { class: "btn", title: "Copia come testo", onclick: copyText }, icon("copy"), "Copia") : null,
        full ? h("button", { class: "btn", title: "Stampa o salva in PDF (layout pulito)", onclick: printDoc }, icon("print"), "Stampa") : null,
        ctx.openInNewPage && !ctx.S.solo
          ? h("button", { class: "btn", title: "Apri in una nuova pagina del browser", onclick: () => ctx.openInNewPage(id, (full && full.row) || row) }, icon("external"), "Nuova pagina")
          : null,
        openPortalBtn,
        h("button", { class: "btn btn-icon", title: ctx.S.solo ? "Chiudi questa pagina" : "Chiudi (Esc)", onclick: () => ctx.closeReader() }, icon("close")))),
    h("h1", { class: "rd-title" }, subject || (isKb ? "Articolo " : isFaq ? "FAQ " : "Ticket ") + num));
}

function facts(row, ticket, extraFacts = []) {
  const t = ticket || {};
  const F = [
    ["Cliente", [row.account, row.customerCode && !String(row.account || "").includes(row.customerCode) ? `(cod. ${row.customerCode})` : ""].filter(Boolean).join(" ")],
    ["Cliente originale", row.originalClient && row.originalClient !== row.account ? row.originalClient : ""],
    ["Contatto", [row.contact, t.TKMAILTO ? `‹${t.TKMAILTO}›` : ""].filter(Boolean).join(" ")],
    ["Gruppo owner", row.ownerGroup],
    ["Gruppo assegnato", row.assignedGroup && row.assignedGroup !== row.ownerGroup ? row.assignedGroup : ""],
    ["Assegnato a", row.assigned],
    ["Owner del ticket", row.ownerUser],
    ["Fornitore", row.supplier],
    ["Prodotto", t.CTITMDESC || row.catalog],
    ["Classificazione", row.classCli],
    ["Priorità", row.priorityText || (row.source === "storico" ? row.priority : "")],
    ["Aperto il", fmtDateTime(row.date || t.Date)],
    ["Ultimo aggiornamento", fmtDateTime(row.lastChange || t.LastChange)],
    ["Chiuso il", fmtDateTime(t.ClosureDate || row.closureDate)],
    ["Scadenza SLA", row.nextExpiration && statusInfo(row.statusId).group !== "closed" ? `${fmtDateTime(row.nextExpiration)}${row.sla ? " · " + row.sla : ""}` : ""],
    ...(extraFacts || []),
  ].filter(([, v]) => v && String(v).trim());
  return F.length ? h("dl", { class: "facts" }, F.map(([k, v]) => h("div", { class: "fact" }, h("dt", null, k), h("dd", null, v)))) : null;
}

function kbFacts(row, extraFacts = []) {
  const F = [
    ["Codice", row.code],
    ["Prodotto", row.catalog],
    ["Versione Prodotto", row.version],
    ["Argomento", row.topic],
    ["Tipo", row.typeText],
    ["Stato", row.statusText],
    ["Lingua", row.lang],
    ["Creato il", fmtDateTime(row.date)],
    ["Pubblicato il", fmtDate(row.publishDate)],
    ["Ultimo operatore", row.assigned],
    ...(extraFacts || []),
  ].filter(([, v]) => v && String(v).trim());
  return F.length ? h("dl", { class: "facts" }, F.map(([k, v]) => h("div", { class: "fact" }, h("dt", null, k), h("dd", null, v)))) : null;
}

function faqFacts(row, extraFacts = []) {
  const F = [
    ["Codice", row.code],
    ["Stato", row.statusText],
    ["Data creazione", fmtDateTime(row.date)],
    ["Data pubblicazione", fmtDateTime(row.publishDate)],
    ["Visibile dal", fmtDateTime(row.visibleFrom)],
    ["Visibile al", fmtDateTime(row.visibleTo)],
    ["Lingua", row.lang],
    ["Importanza", row.importance != null ? String(row.importance) : ""],
    ...(extraFacts || []),
  ].filter(([, v]) => v && String(v).trim());
  return F.length ? h("dl", { class: "facts" }, F.map(([k, v]) => h("div", { class: "fact" }, h("dt", null, k), h("dd", null, v)))) : null;
}

function bodyOf(ctx, entry, parentId, allAttachments, source = "touch") {
  const box = h("div", { class: "msg-b" });
  if (entry.html) {
    box.appendChild(sanitizeHtml(entry.html, document, { source }));
    hydrateInlineImages(box, ctx, { entry, parentId, allAttachments, source });
    return box;
  }
  const { main, quoted } = splitQuoted(entry.text);
  box.appendChild(textToFragment(main));
  if (quoted) {
    const q = h("div", { class: "quoted", hidden: true }, textToFragment(quoted));
    const btn = h("button", { class: "linkbtn quoted-toggle", onclick: () => { q.hidden = !q.hidden; btn.textContent = q.hidden ? "Mostra il testo citato" : "Nascondi il testo citato"; } }, "Mostra il testo citato");
    box.appendChild(btn);
    box.appendChild(q);
  }
  return box;
}

function messageAttachmentsEl(ctx, e, parentId, allAttachments) {
  const items =
    (e.attachmentItems && e.attachmentItems.length ? e.attachmentItems : null) ||
    (e.attachments && allAttachments && allAttachments.length === e.attachments ? allAttachments : null);
  if (items && items.length) {
    return h("div", { class: "msg-f msg-atts" },
      items.map((att) => {
        const dlBtn = h("button", { class: "att-chip-btn", title: `Scarica ${att.fileName || "allegato"}`, onclick: (ev) => { ev.stopPropagation(); downloadAttachment(ctx, att, parentId, dlBtn); } }, icon("download"));
        return h("div", { class: "att-chip" },
          h("button", { class: "att-chip-main", title: `Visualizza ${att.fileName || "allegato"}`, onclick: () => openAttachmentPreview(ctx, att, parentId) },
            icon("clip"),
            h("span", { class: "att-chip-name" }, att.fileName || att.id)),
          dlBtn);
      }));
  }
  if (e.attachments) {
    return h("div", { class: "msg-f" }, icon("clip"), `${e.attachments} allegat${e.attachments === 1 ? "o" : "i"} (vedi riquadro Allegati in alto)`);
  }
  return null;
}

function entryEl(ctx, e, parentId, allAttachments, source = "touch") {
  let cls = "msg " + (e.role || "operator");
  let role = ROLE_LABEL[e.role] || "Operatore";
  if (e.kind === "request") { cls += " request customer"; role = "Richiesta iniziale"; }
  if (e.kind === "question") { cls = "msg question"; role = e.author || "Domanda"; }
  if (e.kind === "solution") { cls = "msg solution"; role = "Soluzione"; }
  if (e.kind === "doc") { cls = "msg doc"; role = e.author || "Contenuto"; }
  if (e.internal) { cls += " internal"; role = e.secondLevel ? "Nota interna · 2° livello" : "Nota interna"; }
  if (e.secondLevel) cls += " second-level";
  let who = e.kind === "doc" || e.kind === "question" ? "" : e.author || (e.kind === "request" ? "Cliente" : "");
  const deptName = e.role === "operator" ? String(e.group || "").trim() : "";
  if (who && deptName && who.endsWith(`(${deptName})`)) {
    who = who.slice(0, -(`(${deptName})`.length)).trim();
  }
  const secondLvlTag = e.secondLevel
    ? typeof e.otherDept === "string" && e.otherDept.trim()
      ? e.otherDept.trim()
      : typeof e.remoteTicket === "string" && e.remoteTicket.trim()
        ? `2° livello · ${e.remoteTicket.trim()}`
        : "2° livello"
    : "";
  const showSecondLvl = secondLvlTag && secondLvlTag.toLowerCase() !== deptName.toLowerCase();
  return h("article", { class: cls, dataset: { internal: e.internal ? "1" : "0" } },
    h("div", { class: "msg-card" },
      h("div", { class: "msg-h" },
        h("span", { class: "role" }, role),
        who ? h("span", { class: "who" }, who) : null,
        deptName && deptName.toLowerCase() !== who.toLowerCase() ? h("span", { class: "tag-mini dept-tag", title: "Reparto / gruppo dell'operatore" }, deptName) : null,
        e.to ? h("span", { class: "hint" }, "→ " + e.to) : null,
        e.label ? h("span", { class: "tag-mini", title: "Causale del movimento" }, e.label) : null,
        e.account && e.account !== who ? h("span", { class: "hint" }, e.account) : null,
        showSecondLvl ? h("span", { class: "tag-mini second-lvl", title: "Scambio con secondo livello / altro reparto" }, secondLvlTag) : null,
        e.internal ? h("span", { class: "tag-mini internal-tag", title: "Non visibile al cliente" }, icon("lock"), " interna") : null,
        e.date ? h("span", { class: "at", title: e.date.toLocaleString("it-IT") }, fmtDateTime(e.date)) : null),
      bodyOf(ctx, e, parentId, allAttachments, source),
      e.truncated ? h("div", { class: "trunc" }, "Testo troncato dal portale: aprilo in Touch per leggerlo tutto.") : null,
      messageAttachmentsEl(ctx, e, parentId, allAttachments)));
}

const DEFAULT_SUGGESTED_TAGS = ["Caso guida", "Bug noto", "Da monitorare"];

function revealQuotedAncestor(node) {
  let cur = node && node.closest ? node.closest("[hidden]") : null;
  while (cur) {
    cur.hidden = false;
    if (cur.classList && cur.classList.contains("quoted") && cur.parentElement) {
      const btn = cur.parentElement.querySelector(".quoted-toggle");
      if (btn) btn.textContent = "Nascondi il testo citato";
    }
    cur = cur.parentElement ? cur.parentElement.closest("[hidden]") : null;
  }
}

function localAnnotationSection(ctx, id, row) {
  if (!ctx || typeof ctx.getAnnotation !== "function" || typeof ctx.saveAnnotation !== "function") return null;
  const host = h("section", { class: "local-note-box", "aria-label": "Nota personale ed etichette locali" });
  let editing = false;

  const paint = () => {
    clear(host);
    const ann = ctx.getAnnotation(id);
    const hasData = !!(ann && ((ann.note && ann.note.trim()) || (ann.tags && ann.tags.length)));
    host.classList.toggle("local-note-empty", !hasData && !editing);
    host.classList.toggle("editing", editing);

    if (!editing && !hasData) {
      host.appendChild(
        h("button", {
          type: "button",
          class: "local-note-trigger",
          title: "Aggiungi una nota personale o un'etichetta (salvata solo su questo browser)",
          onclick: () => { editing = true; paint(); const f = host.querySelector("textarea, input"); if (f) f.focus(); },
        },
          icon("note"),
          h("span", null, "Aggiungi nota personale o etichetta locale…"),
          h("span", { class: "local-note-badge" }, "Solo locale")),
      );
      return;
    }

    if (!editing && hasData) {
      host.appendChild(
        h("div", { class: "local-note-head" },
          h("span", { class: "local-note-title" }, icon("note"), "Nota personale ed etichette"),
          h("span", { class: "local-note-badge" }, "Solo locale"),
          h("button", {
            type: "button",
            class: "btn btn-small btn-subtle local-note-actions",
            onclick: () => { editing = true; paint(); const f = host.querySelector("textarea"); if (f) f.focus(); },
          }, "Modifica")),
      );
      if (ann.tags && ann.tags.length) {
        host.appendChild(
          h("div", { class: "user-tags" },
            ann.tags.map((tag) =>
              h("button", {
                type: "button",
                class: "user-tag",
                title: ctx.pickTag ? `Mostra tutti gli elementi con etichetta «${tag}»` : tag,
                onclick: () => ctx.pickTag && ctx.pickTag(tag),
              }, icon("tag"), h("span", null, tag)))),
        );
      }
      if (ann.note && ann.note.trim()) {
        host.appendChild(h("div", { class: "local-note-text" }, ann.note));
      }
      return;
    }

    // Modalità modifica
    let draftTags = ann && Array.isArray(ann.tags) ? ann.tags.slice() : [];
    const tagList = h("div", { class: "user-tags" });
    const tagInp = h("input", { class: "input local-tag-input", type: "text", placeholder: "Nuova etichetta (es. Caso guida) + Invio…", maxlength: "40" });
    const sugWrap = h("div", { class: "local-tag-sugs" });
    const noteArea = h("textarea", {
      class: "input local-note-area",
      rows: "3",
      maxlength: "4000",
      placeholder: "Scrivi una nota personale utile per ricordare questo caso (salvata solo su questo browser)…",
    }, (ann && ann.note) || "");

    const hasTag = (t) => draftTags.some((x) => x.toLowerCase() === t.toLowerCase());
    const addTag = (raw) => {
      for (const part of String(raw || "").split(/[,;\n]/)) {
        const clean = part.replace(/\s+/g, " ").trim().slice(0, 40);
        if (clean && !hasTag(clean) && draftTags.length < 20) draftTags.push(clean);
      }
      tagInp.value = "";
      drawTags();
    };
    const drawTags = () => {
      clear(tagList);
      for (const t of draftTags) {
        tagList.appendChild(
          h("span", { class: "user-tag editable" },
            icon("tag"),
            h("span", null, t),
            h("button", { type: "button", "aria-label": `Rimuovi ${t}`, onclick: () => { draftTags = draftTags.filter((x) => x !== t); drawTags(); } }, "×")),
        );
      }
      clear(sugWrap);
      const existing = typeof ctx.allAnnotationTags === "function" ? ctx.allAnnotationTags().map((x) => x.tag) : [];
      const pool = [...existing, ...DEFAULT_SUGGESTED_TAGS].filter((t, i, arr) => !hasTag(t) && arr.findIndex((y) => y.toLowerCase() === t.toLowerCase()) === i).slice(0, 8);
      if (pool.length) {
        sugWrap.appendChild(h("span", { class: "hint" }, "Rapide:"));
        for (const t of pool) {
          sugWrap.appendChild(h("button", { type: "button", class: "preset", onclick: () => addTag(t) }, "+ " + t));
        }
      }
    };

    tagInp.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === ",") {
        e.preventDefault();
        if (tagInp.value.trim()) addTag(tagInp.value);
      } else if (e.key === "Backspace" && !tagInp.value && draftTags.length) {
        draftTags.pop();
        drawTags();
      }
    });

    const commit = async () => {
      if (tagInp.value.trim()) addTag(tagInp.value);
      try {
        await ctx.saveAnnotation(id, { note: noteArea.value, tags: draftTags, row });
        editing = false;
        paint();
      } catch (e) {
        toast("Errore salvataggio nota: " + (e && e.message ? e.message : e), "err", 4000);
      }
    };

    noteArea.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        commit();
      } else if (e.key === "Escape") {
        e.stopPropagation();
        editing = false;
        paint();
      }
    });

    drawTags();
    host.append(
      h("div", { class: "local-note-head" },
        h("span", { class: "local-note-title" }, icon("note"), "Nota personale ed etichette"),
        h("span", { class: "local-note-badge" }, "Solo locale")),
      h("div", { class: "local-note-editor" },
        tagList,
        h("div", { class: "local-tag-row" },
          tagInp,
          h("button", { type: "button", class: "btn btn-small", onclick: () => tagInp.value.trim() && addTag(tagInp.value) }, "Aggiungi")),
        sugWrap,
        noteArea,
        h("div", { class: "local-note-foot" },
          h("button", { type: "button", class: "btn btn-small btn-primary", onclick: commit }, "Salva"),
          h("button", { type: "button", class: "btn btn-small btn-subtle", onclick: () => { editing = false; paint(); } }, "Annulla"),
          hasData
            ? h("button", {
                type: "button",
                class: "linkbtn local-note-del",
                onclick: async () => {
                  try {
                    await ctx.saveAnnotation(id, { note: "", tags: [], row });
                    editing = false;
                    paint();
                  } catch (e) {
                    toast("Errore rimozione nota: " + (e && e.message ? e.message : e), "err", 4000);
                  }
                },
              }, "Rimuovi tutto")
            : null,
          h("span", { class: "hint" }, "Salvata solo nel browser (Ctrl+Invio per salvare) · mai inviata al portale."))),
    );
  };

  paint();
  return host;
}

export function renderReader(ctx, full, { fromArchive = null } = {}) {
  const el = document.getElementById("reader");
  el.hidden = false;
  const keepScroll = el.dataset.id === full.id ? el.scrollTop : 0;
  el.dataset.id = full.id;
  clear(el);
  const row = full.row || { id: full.id };
  const attachments = full.attachments || [];
  const isKb = isKbRow(full.id, row, full);
  const isFaq = isFaqRow(full.id, row, full);
  const source = full.source || (row && row.source) || (isKb ? "kb" : isFaq ? "faq" : "touch");
  const parentId = isKb ? full.kbId || kbNumericId(full.id) : isFaq ? full.faqId || faqNumericId(full.id) : full.id;
  const zipName = attachmentsZipFilename({
    id: isKb ? row.code || parentId : isFaq ? row.code || parentId : full.id,
    source,
    label: row && row.code,
  });

  el.appendChild(header(ctx, full.id, row, full));

  const body = h("div", { class: "rd-body" });
  el.appendChild(body);
  const factsEl = isKb ? kbFacts(row, full.extraFacts) : isFaq ? faqFacts(row, full.extraFacts) : facts(row, full.ticket, full.extraFacts);
  if (factsEl) body.appendChild(factsEl);
  const noteEl = localAnnotationSection(ctx, full.id, row);
  if (noteEl) body.appendChild(noteEl);
  if (!isKb && !isFaq) body.appendChild(ticketExportSection(full));
  const attBox = attachmentsSection(ctx, attachments, parentId, zipName);
  if (attBox) body.appendChild(attBox);

  if (isKb && full.related && full.related.length) {
    body.appendChild(
      h("section", { class: "related-box" },
        h("h4", null, "Articoli KB correlati"),
        h("div", { class: "related-list" },
          full.related.map((rel) =>
            h("button", { class: "btn btn-small", onclick: () => ctx.openTicket(rel.id, { id: rel.id, kbId: rel.kbId, code: rel.code, subject: rel.title, source: "kb" }) },
              rel.code ? `${rel.code} · ${rel.title}` : rel.title)))));
  }

  if (fromArchive) body.appendChild(h("div", { class: "rd-note" }, `Copia salvata nell'archivio locale il ${fmtDate(fromArchive)}: il portale non ha risposto.`));
  for (const n of full.notes || []) body.appendChild(h("div", { class: "rd-note" }, n));

  const ui = ctx.ui;
  const entries = (full.timeline || []).slice();
  const nInternal = entries.filter((e) => e.internal).length;
  const nMsg = entries.filter((e) => e.kind === "message").length;
  const tl = h("div", { class: "timeline" });
  const search = h("input", { class: "input", type: "search", placeholder: isKb ? "Cerca nell'articolo…" : isFaq ? "Cerca nella FAQ…" : "Cerca nel ticket…", value: ui.readerSearch || "" });
  const countEl = h("span", { class: "rd-search-count", hidden: true });
  const prevBtn = h("button", { type: "button", class: "btn btn-small btn-icon btn-subtle", title: "Occorrenza precedente (Shift+Invio)", "aria-label": "Occorrenza precedente", disabled: true }, icon("arrowUp"));
  const nextBtn = h("button", { type: "button", class: "btn btn-small btn-icon btn-subtle", title: "Occorrenza successiva (Invio)", "aria-label": "Occorrenza successiva", disabled: true }, icon("arrowDown"));
  const searchNav = h("div", { class: "rd-search-nav" }, search, countEl, prevBtn, nextBtn);

  const activeQuery = isFaq
    ? [ctx.S.faqS.filters.query, ctx.S.faqS.filters.question, ctx.S.faqS.filters.answer].filter(Boolean).join(" ")
    : ctx.S.filters.text;

  let marks = [];
  let curMarkIdx = -1;

  function updateSearchNav() {
    const hasSearch = Boolean(search.value.trim());
    const n = marks.length;
    const showNav = hasSearch || n > 0;
    countEl.hidden = !showNav;
    prevBtn.hidden = !showNav;
    nextBtn.hidden = !showNav;
    prevBtn.disabled = n === 0;
    nextBtn.disabled = n === 0;
    countEl.classList.toggle("none", hasSearch && n === 0);
    if (!showNav) {
      countEl.textContent = "";
    } else if (!n) {
      countEl.textContent = "0 / 0";
    } else if (curMarkIdx < 0) {
      countEl.textContent = String(n);
    } else {
      countEl.textContent = `${curMarkIdx + 1} / ${n}`;
    }
    search.title = hasSearch ? (n ? `${n} occorrenze (Invio / Shift+Invio per scorrere)` : "Nessuna occorrenza") : "";
  }

  function focusMark(idx, { scroll = true } = {}) {
    if (!marks.length) {
      curMarkIdx = -1;
      updateSearchNav();
      return;
    }
    if (curMarkIdx >= 0 && marks[curMarkIdx]) marks[curMarkIdx].classList.remove("cur");
    curMarkIdx = ((idx % marks.length) + marks.length) % marks.length;
    const m = marks[curMarkIdx];
    revealQuotedAncestor(m);
    m.classList.add("cur");
    updateSearchNav();
    if (scroll) m.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  function draw({ jumpToFirst = false } = {}) {
    clear(tl);
    let list = entries.filter((e) => ui.showInternal || !e.internal);
    if (!isKb && !isFaq && ui.newestFirst) list = list.slice().reverse();
    if (!list.length) tl.appendChild(h("div", { class: "empty-state" }, "Nessun contenuto."));
    for (const e of list) tl.appendChild(entryEl(ctx, e, parentId, attachments, source));
    const qVal = search.value.trim();
    const patterns = highlightPatterns(qVal || activeQuery);
    highlight(tl, patterns);
    marks = [...tl.querySelectorAll("mark")];
    curMarkIdx = -1;
    // Quando l'operatore cerca esplicitamente dentro il ticket, espande subito i blocchi citati che contengono risultati
    if (qVal && marks.length) {
      for (const m of marks) {
        if (m.closest(".quoted[hidden]")) revealQuotedAncestor(m);
      }
    }
    if (jumpToFirst && marks.length) {
      const firstVisible = marks.findIndex((x) => !x.closest("[hidden]"));
      focusMark(firstVisible >= 0 ? firstVisible : 0, { scroll: true });
    } else {
      updateSearchNav();
    }
  }

  const searchNow = debounce(() => {
    ui.readerSearch = search.value;
    draw({ jumpToFirst: Boolean(search.value.trim()) });
  }, 200);
  search.addEventListener("input", searchNow);
  search.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (search.value !== ui.readerSearch) {
        searchNow.cancel();
        ui.readerSearch = search.value;
        draw({ jumpToFirst: Boolean(search.value.trim()) });
      } else if (marks.length) {
        focusMark(curMarkIdx < 0 ? (e.shiftKey ? marks.length - 1 : 0) : curMarkIdx + (e.shiftKey ? -1 : 1));
      }
    } else if (e.key === "Escape" && search.value) {
      e.stopPropagation();
      searchNow.cancel();
      search.value = "";
      ui.readerSearch = "";
      draw();
    }
  });
  prevBtn.addEventListener("click", () => {
    if (!marks.length) return;
    focusMark(curMarkIdx <= 0 ? marks.length - 1 : curMarkIdx - 1);
  });
  nextBtn.addEventListener("click", () => {
    if (!marks.length) return;
    focusMark(curMarkIdx < 0 ? 0 : curMarkIdx + 1);
  });

  const btnInternal = h("button", { class: "btn btn-small" + (ui.showInternal ? " on" : ""), title: "Note visibili solo agli operatori", onclick: () => { ui.showInternal = !ui.showInternal; btnInternal.classList.toggle("on", ui.showInternal); ctx.saveUi(); draw({ jumpToFirst: Boolean(search.value.trim()) }); } }, `Note interne (${nInternal})`);
  const btnOrder = h("button", { class: "btn btn-small", title: "Cambia l'ordine", onclick: () => { ui.newestFirst = !ui.newestFirst; btnOrder.textContent = ui.newestFirst ? "Dal più recente" : "Dal più vecchio"; ctx.saveUi(); draw({ jumpToFirst: Boolean(search.value.trim()) }); } }, ui.newestFirst ? "Dal più recente" : "Dal più vecchio");
  const curFs = document.documentElement.dataset.fontSize || "normal";
  const fontSeg = ctx.setFontSize ? h("div", { class: "font-seg", role: "group", "aria-label": "Dimensione testo" },
    [["normal", "A", "Testo normale"], ["large", "A+", "Testo grande"], ["xlarge", "A++", "Testo molto grande"]].map(([sz, lbl, ttl]) =>
      h("button", {
        type: "button",
        class: curFs === sz ? "on" : "",
        "data-size": sz,
        title: ttl,
        "aria-pressed": curFs === sz ? "true" : "false",
        onclick: () => ctx.setFontSize(sz),
      }, lbl))) : null;

  body.appendChild(h("div", { class: "rd-tools" },
    h("h3", null, isKb ? "Contenuto articolo" : isFaq ? "Domanda e Risposta" : `Conversazione · ${nMsg} messaggi${entries.some((e) => e.kind === "solution") ? " + soluzione" : ""}`),
    nInternal ? btnInternal : null,
    isKb || isFaq ? null : btnOrder,
    fontSeg,
    searchNav));
  body.appendChild(tl);
  draw();

  // numeri di ticket citati nel testo → si aprono qui
  tl.addEventListener("click", (ev) => {
    const a = ev.target.closest("a.rt-ticket");
    if (!a) return;
    ev.preventDefault();
    ctx.openTicket(a.dataset.ticket, null);
  });
  el.scrollTop = keepScroll;
}

export { htmlToText };
