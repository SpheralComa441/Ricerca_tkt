// Archivio locale (IndexedDB) e impostazioni (chrome.storage.local, o localStorage fuori dall'estensione).
//
// Archivio: i ticket letti o scaricati con "Archivia" restano nel browser con tutto il testo
// della conversazione, così si può cercare anche dentro i messaggi (cosa che Touch non fa).

import { norm } from "./util.js";
import { timelineText } from "./ticket.js";
import { listFilter, searchTerms, relevance, bestSnippet } from "./relevance.js";
import { STATUSES, statusInfo } from "./statuses.js";
import { isKbId, kbStatusInfo } from "./kb.js";
import { isFaqId, faqStatusInfo } from "./faq.js";

const DB_NAME = "ricerca-tkt";
// v2: oltre ai ticket completi ("tickets") c'è un indice leggero ("index": id, riga, testo normalizzato, date)
//     usato per la ricerca nell'archivio e per sapere quali risultati sono già archiviati.
// v3: aggiunge "annotations" per note personali ed etichette locali (mai cancellate da clearArchive).
const DB_VER = 3;

const indexRec = (rec) => ({ id: rec.id, row: rec.row, text: rec.text || "", savedAt: rec.savedAt, lastChange: rec.lastChange || null });

let dbp = null;
function db() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = (ev) => {
      const d = req.result;
      if (!d.objectStoreNames.contains("tickets")) {
        const s = d.createObjectStore("tickets", { keyPath: "id" });
        s.createIndex("savedAt", "savedAt");
      }
      if (!d.objectStoreNames.contains("index")) {
        const ix = d.createObjectStore("index", { keyPath: "id" });
        if (ev.oldVersion >= 1) {
          // archivio della versione precedente: si costruisce l'indice una volta sola
          const cur = req.transaction.objectStore("tickets").openCursor();
          cur.onsuccess = () => {
            const c = cur.result;
            if (!c) return;
            ix.put(indexRec(c.value));
            c.continue();
          };
        }
      }
      if (!d.objectStoreNames.contains("annotations")) {
        const an = d.createObjectStore("annotations", { keyPath: "id" });
        an.createIndex("updatedAt", "updatedAt");
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("archivio locale non disponibile"));
  });
  dbp.catch(() => (dbp = null));
  return dbp;
}

/** Transazione su uno o più archivi: fn riceve l'archivio (o l'elenco degli archivi, nello stesso ordine). */
function tx(store, mode, fn) {
  return db().then(
    (d) =>
      new Promise((resolve, reject) => {
        const t = d.transaction(store, mode);
        const s = Array.isArray(store) ? store.map((n) => t.objectStore(n)) : t.objectStore(store);
        const p = Promise.resolve().then(() => fn(s));
        const fail = (ev) => reject((ev && ev.target && ev.target.error) || t.error || new Error("errore dell'archivio locale"));
        t.oncomplete = () => p.then(resolve, reject);
        t.onerror = fail;
        t.onabort = fail;
      }),
  );
}

const reqP = (r) => new Promise((res, rej) => ((r.onsuccess = () => res(r.result)), (r.onerror = () => rej(r.error || new Error("errore dell'archivio locale")))));

// Indice in memoria (si legge una volta, poi si aggiorna a ogni salvataggio). Oltre ~30 milioni di caratteri
// non si tiene in memoria e si rilegge dall'archivio a ogni ricerca.
const INDEX_MEM_LIMIT = 30e6;
const INDEX_TTL = 5 * 60 * 1000; // un'altra scheda dell'app può aver archiviato altri ticket
let memIndex = null;
let memIndexAt = 0;
// lettura dell'indice in corso: chi lo chiede nel frattempo aspetta la stessa lettura invece di rifarla
let indexLoading = null;
// ticket salvati mentre la lettura è in corso: la lettura può non vederli, si aggiungono prima di tenerla in memoria
let loadingSaves = null;
// cambia quando l'archivio viene svuotato: una lettura partita prima non va tenuta in memoria
let indexGen = 0;

const freshIndex = () => (memIndex && Date.now() - memIndexAt < INDEX_TTL ? memIndex : null);

async function loadIndex() {
  const warm = freshIndex();
  if (warm) return warm;
  if (indexLoading) return indexLoading;
  const saves = (loadingSaves = new Map());
  const gen = indexGen;
  const loading = (async () => {
    const all = await tx("index", "readonly", (s) => reqP(s.getAll()));
    const m = new Map();
    let size = 0;
    for (const r of all || []) {
      m.set(r.id, r);
      size += (r.text || "").length;
    }
    for (const [id, r] of saves) {
      const prev = m.get(id);
      size += (r.text || "").length - ((prev && prev.text) || "").length;
      m.set(id, r);
    }
    if (gen !== indexGen) return m;
    if (size <= INDEX_MEM_LIMIT) {
      memIndex = m;
      memIndexAt = Date.now();
    } else {
      memIndex = null;
    }
    return m;
  })().finally(() => {
    if (indexLoading === loading) indexLoading = null;
    if (loadingSaves === saves) loadingSaves = null;
  });
  indexLoading = loading;
  return loading;
}

/** Riga dell'elenco senza i dati grezzi, con le date in millisecondi */
function slimRow(row) {
  if (!row) return null;
  const o = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === "raw") continue;
    o[k] = v instanceof Date ? v.getTime() : v;
  }
  return o;
}

export function reviveRow(o) {
  if (!o) return o;
  const r = { ...o };
  for (const k of ["date", "lastChange", "closureDate", "nextExpiration", "publishDate", "visibleFrom", "visibleTo"]) if (typeof r[k] === "number") r[k] = new Date(r[k]);
  return r;
}

export async function saveTicket(full) {
  const row = slimRow(full.row) || { id: full.id };
  const attachments = (full.attachments || []).map((a) => ({
    ...a,
    date: a.date instanceof Date ? a.date.getTime() : a.date || null,
  }));
  const attNames = attachments.map((a) => `${a.fileName || ""} ${a.description || ""}`).join(" ");
  const text = timelineText(
    full.timeline,
    `${full.id} ${row.subject || ""} ${row.account || ""} ${row.contact || ""} ${row.ownerGroup || ""} ${row.assigned || ""} ${row.catalog || ""} ${attNames}`,
  );
  const rec = {
    id: full.id,
    row,
    attachments,
    timeline: full.timeline.map((e) => ({
      ...e,
      date: e.date instanceof Date ? e.date.getTime() : typeof e.date === "number" ? e.date : null,
      attachmentItems: (e.attachmentItems || []).map((a) => ({
        ...a,
        date: a.date instanceof Date ? a.date.getTime() : a.date || null,
      })),
    })),
    text: norm(text),
    savedAt: Date.now(),
    lastChange: row.lastChange || null,
  };
  const ix = indexRec(rec);
  await tx(["tickets", "index"], "readwrite", ([s, i]) => {
    s.put(rec);
    i.put(ix);
  });
  if (memIndex) memIndex.set(ix.id, ix);
  if (loadingSaves) loadingSaves.set(ix.id, ix);
  return rec;
}

export async function getTicket(id) {
  const rec = await tx("tickets", "readonly", (s) => reqP(s.get(id)));
  if (!rec) return null;
  const reviveAtt = (a) => ({ ...a, date: typeof a.date === "number" ? new Date(a.date) : a.date || null });
  return {
    ...rec,
    row: reviveRow(rec.row),
    attachments: (rec.attachments || []).map(reviveAtt),
    timeline: rec.timeline.map((e) => ({
      ...e,
      date: e.date ? new Date(e.date) : null,
      attachmentItems: (e.attachmentItems || []).map(reviveAtt),
    })),
  };
}

export async function archiveInfo() {
  return tx("index", "readonly", (s) => reqP(s.count()));
}

/** Quali ID sono in archivio (e quando sono stati salvati) */
export async function archivedMap(ids) {
  const out = new Map();
  const index = freshIndex();
  if (index) {
    for (const id of ids) {
      const r = index.get(id);
      if (r) out.set(id, { savedAt: r.savedAt, lastChange: r.lastChange });
    }
    return out;
  }
  // indice non in memoria: si leggono solo gli ID chiesti, non tutto l'indice (che può essere di decine di MB)
  const list = [...ids].filter((id) => typeof id === "string" || (typeof id === "number" && !Number.isNaN(id)));
  if (!list.length) return out;
  const recs = await tx("index", "readonly", (s) => Promise.all(list.map((id) => reqP(s.get(id)))));
  list.forEach((id, k) => {
    const r = recs[k];
    if (r) out.set(id, { savedAt: r.savedAt, lastChange: r.lastChange });
  });
  return out;
}

// ---------------------------------------------------------------- note personali ed etichette locali (IndexedDB)

const MAX_TAGS = 20;
const MAX_TAG_LEN = 40;
const MAX_NOTE_LEN = 4000;

/** Normalizza un elenco di etichette personali (array o stringa separata da virgole/punto e virgola). */
export function normalizeTags(input) {
  const raw = Array.isArray(input) ? input : String(input || "").split(/[,;\n]/);
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const clean = String(item || "").replace(/\s+/g, " ").trim().slice(0, MAX_TAG_LEN);
    if (!clean) continue;
    const key = norm(clean);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

/** Normalizza una nota/etichetta locale; ritorna null se sia nota che etichette sono vuote. */
export function normalizeAnnotation(id, { note = "", tags = [], row = null, updatedAt = null } = {}) {
  const cleanId = String(id || "").trim();
  if (!cleanId) return null;
  const cleanNote = String(note || "").trim().slice(0, MAX_NOTE_LEN);
  const cleanTags = normalizeTags(tags);
  if (!cleanNote && !cleanTags.length) return null;
  return {
    id: cleanId,
    note: cleanNote,
    tags: cleanTags,
    row: row ? slimRow(row) : null,
    updatedAt: typeof updatedAt === "number" && updatedAt > 0 ? updatedAt : Date.now(),
  };
}

/** Raccoglie tutte le etichette personali usate, ordinate per frequenza (e poi alfabeticamente). */
export function collectAnnotationTags(annotations) {
  const counts = new Map();
  const labels = new Map();
  const iter = annotations instanceof Map ? annotations.values() : Array.isArray(annotations) ? annotations : Object.values(annotations || {});
  for (const a of iter) {
    if (!a || !Array.isArray(a.tags)) continue;
    for (const t of a.tags) {
      const k = norm(t);
      if (!k) continue;
      counts.set(k, (counts.get(k) || 0) + 1);
      if (!labels.has(k)) labels.set(k, t);
    }
  }
  return [...counts.entries()]
    .map(([key, count]) => ({ key, tag: labels.get(key), count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, "it", { sensitivity: "base" }));
}

export async function getAllAnnotations() {
  const list = await tx("annotations", "readonly", (s) => reqP(s.getAll()));
  const out = new Map();
  for (const rec of list || []) {
    if (!rec || !rec.id) continue;
    const clean = normalizeAnnotation(rec.id, rec);
    if (clean) out.set(clean.id, clean);
  }
  return out;
}

export async function saveAnnotation(id, { note = "", tags = [], row = null } = {}) {
  const cleanId = String(id || "").trim();
  if (!cleanId) return null;
  const clean = normalizeAnnotation(cleanId, { note, tags, row, updatedAt: Date.now() });
  if (!clean) {
    await tx("annotations", "readwrite", (s) => s.delete(cleanId));
    return null;
  }
  return tx("annotations", "readwrite", (s) => new Promise((resolve, reject) => {
    const getReq = s.get(cleanId);
    getReq.onsuccess = () => {
      const prev = getReq.result;
      const merged = { ...clean, row: clean.row || (prev && prev.row) || null };
      const putReq = s.put(merged);
      putReq.onsuccess = () => resolve(merged);
      putReq.onerror = () => reject(putReq.error || new Error("errore salvataggio nota locale"));
    };
    getReq.onerror = () => reject(getReq.error || new Error("errore lettura nota locale"));
  }));
}

export async function deleteAnnotation(id) {
  const cleanId = String(id || "").trim();
  if (!cleanId) return;
  await tx("annotations", "readwrite", (s) => s.delete(cleanId));
}

// ---------------------------------------------------------------- ricerca avanzata nell'archivio locale

/** Fonte canonica di una riga archiviata o salvata. */
export function rowSourceOf(row, id = "") {
  const src = row && row.source;
  if (src === "ar" || src === "storico" || src === "kb" || src === "faq" || src === "touch") return src;
  const rid = String((row && row.id) || id || "");
  if (isKbId(rid)) return "kb";
  if (isFaqId(rid)) return "faq";
  return "touch";
}

/** Gruppo di stato normalizzato di una riga (ticket: open/waiting/closed; KB/FAQ: pub/int/draft/arch). */
export function rowStatusGroup(row, id = "") {
  const r = row || {};
  const src = rowSourceOf(r, id);
  if (src === "kb") return kbStatusInfo(r.statusId, r.statusText).tone;
  if (src === "faq") return faqStatusInfo(r.statusId, r.statusText, { byId: true }).tone;
  if (r.statusId && STATUSES[r.statusId]) return statusInfo(r.statusId, r.statusText).group;
  const txt = String(r.statusText || "").trim();
  if (txt) {
    if (/await|attesa|sospes|pending|draft|bozza|waiting/i.test(txt)) return "waiting";
    if (/clos|chius|solv|risolt|discard|scart/i.test(txt)) return "closed";
  }
  return statusInfo(r.statusId, r.statusText).group;
}

/** Data ISO YYYY-MM-DD → millisecondi locali (inizio o fine giornata), senza shift di fuso orario. */
function localDayBoundMs(iso, endOfDay = false) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || "").trim());
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0, endOfDay ? 999 : 0);
  return isNaN(d) ? null : d.getTime();
}

function toMs(v) {
  if (v instanceof Date) return v.getTime();
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim()) {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : 0;
  }
  return 0;
}

function getAnn(annotations, id) {
  if (!annotations || !id) return null;
  if (annotations instanceof Map) return annotations.get(id) || null;
  return annotations[id] || null;
}

export function emptyArchiveFilters() {
  return { source: "", statusGroup: "", dateFrom: "", dateTo: "", tag: "", onlyNotes: false };
}

export function hasArchiveFilter(f) {
  if (!f) return false;
  return !!(f.source || f.statusGroup || f.dateFrom || f.dateTo || f.tag || f.onlyNotes);
}

/** Filtri e attinenza di un record dell'archivio → risultato (ancora senza estratto), o null se il record non vale. */
function matchArchiveRecord(rec, ctx) {
  if (!rec) return null;
  const { source, statusGroup, fromMs, toMsBound, tagNorm, onlyNotes, annotations, matcher, terms } = ctx;
  const rawRow = rec.row || { id: rec.id };
  const src = rowSourceOf(rawRow, rec.id);
  if (source && src !== source) return null;

  if (statusGroup && rowStatusGroup(rawRow, rec.id) !== statusGroup) return null;

  const refDateMs = toMs(rawRow.date) || toMs(rec.savedAt);
  if (fromMs != null && (!refDateMs || refDateMs < fromMs)) return null;
  if (toMsBound != null && (!refDateMs || refDateMs > toMsBound)) return null;

  const ann = getAnn(annotations, rec.id);
  if (onlyNotes && !(ann && ann.note)) return null;
  if (tagNorm && !(ann && Array.isArray(ann.tags) && ann.tags.some((t) => norm(t) === tagNorm))) return null;

  const annText = ann ? `${ann.note || ""} ${(ann.tags || []).join(" ")}`.trim() : "";
  const baseText = rec.text || "";
  const haystack = annText ? `${baseText} ${annText}` : baseText;
  if (matcher && !matcher(haystack)) return null;

  const row = reviveRow(rawRow) || { id: rec.id };
  let score = 0;
  if (terms.length) {
    score = relevance({ subject: row.subject || "", problem: row.problem || "", solution: row.solution || "", fullText: haystack }, terms).score;
  }

  return {
    row,
    baseText,
    annText,
    savedAt: rec.savedAt || 0,
    lastChange: toMs(rawRow.lastChange) || toMs(rec.lastChange) || 0,
    dateMs: toMs(rawRow.date) || 0,
    score,
  };
}

/** Estratto di un risultato dell'archivio: attorno alle parole cercate, nel testo del ticket o (se solo lì) nella nota. */
function archiveSnippet(hit, terms) {
  if (terms.length) {
    const baseScore = hit.baseText ? relevance({ fullText: hit.baseText }, terms).score : 0;
    return bestSnippet(baseScore > 0 ? hit.baseText : hit.annText || hit.baseText, terms, 240);
  }
  return hit.baseText ? hit.baseText.slice(0, 220) : "";
}

/**
 * Ricerca nell'archivio a passi: un `yield` dopo ogni record e ogni estratto (così la versione asincrona può
 * lasciare spazio alla pagina); il risultato è il valore di ritorno. Gli estratti, il calcolo più pesante,
 * si fanno solo per i risultati che restano dopo l'ordinamento e il limite.
 */
function* rankArchiveSteps(
  records,
  q = "",
  {
    limit = 500,
    source = "",
    statusGroup = "",
    dateFrom = "",
    dateTo = "",
    tag = "",
    onlyNotes = false,
    sort = "relevance",
    dir = "DESC",
    allowEmpty = false,
    annotations = null,
  } = {},
) {
  const query = String(q || "").trim();
  const matcher = listFilter(query);
  const terms = searchTerms(query);
  const fromMs = localDayBoundMs(dateFrom, false);
  const toMsBound = localDayBoundMs(dateTo, true);
  const tagNorm = norm(tag);
  const hasFilter = !!(source || statusGroup || fromMs != null || toMsBound != null || tagNorm || onlyNotes);

  if (!matcher && !hasFilter && !allowEmpty) return [];

  const ctx = { source, statusGroup, fromMs, toMsBound, tagNorm, onlyNotes, annotations, matcher, terms };
  const hits = [];
  for (const rec of records || []) {
    const hit = matchArchiveRecord(rec, ctx);
    if (hit) hits.push(hit);
    yield;
  }

  const mul = dir === "ASC" ? 1 : -1;
  hits.sort((a, b) => {
    if (sort === "relevance" && terms.length) {
      return (b.score - a.score) || ((b.dateMs || b.savedAt) - (a.dateMs || a.savedAt));
    }
    if (sort === "savedAt") return ((a.savedAt || 0) - (b.savedAt || 0)) * mul;
    if (sort === "lastChange") return ((a.lastChange || a.dateMs || a.savedAt) - (b.lastChange || b.dateMs || b.savedAt)) * mul;
    return ((a.dateMs || a.savedAt) - (b.dateMs || b.savedAt)) * mul;
  });

  const out = [];
  for (const hit of hits.slice(0, limit)) {
    out.push({ row: hit.row, snippet: archiveSnippet(hit, terms), savedAt: hit.savedAt, score: hit.score });
    yield;
  }
  return out;
}

/**
 * Motore puro di filtro e ordinamento dell'archivio locale (testabile senza DOM/IndexedDB).
 * Supporta: singolare/plurale, frasi tra virgolette, -esclusione, fonte, stato, periodo (dal/al),
 * etichette/note personali e ordinamento per attinenza / data / ultimo aggiornamento / salvataggio.
 */
export function filterAndRankArchive(records, q = "", opts = {}) {
  const steps = rankArchiveSteps(records, q, opts);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

// la ricerca asincrona lavora a tratti di circa 8 ms, poi lascia passare il resto della pagina
// (risposte di Touch, clic, disegno dei risultati)
const ARCHIVE_SLICE_MS = 8;
const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Come filterAndRankArchive (stesso risultato), ma a tratti brevi senza bloccare la pagina.
 * `shouldStop()` vero (per esempio: è partita un'altra ricerca) → si ferma e ritorna null.
 */
export async function filterAndRankArchiveAsync(records, q = "", opts = {}, { shouldStop = null, sliceMs = ARCHIVE_SLICE_MS } = {}) {
  const stopped = () => typeof shouldStop === "function" && !!shouldStop();
  // copia dell'elenco: un ticket archiviato mentre la ricerca è in corso non cambia i record in esame
  const list = [...(records || [])];
  if (stopped()) return null;
  const steps = rankArchiveSteps(list, q, opts);
  let t0 = performance.now();
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    if (performance.now() - t0 >= sliceMs) {
      await nextTask();
      if (stopped()) return null;
      t0 = performance.now();
    }
  }
}

/**
 * Ricerca nell'archivio locale: supporta singolare/plurale, "-esclusione", "frasi",
 * filtri per fonte, stato, periodo, etichetta/nota personale e ordinamento per attinenza.
 * `opts.shouldStop()` vero durante la ricerca (è partita un'altra ricerca) → ritorna null.
 */
export async function searchArchive(q, opts = {}) {
  const { shouldStop = null, ...rest } = opts || {};
  const index = await loadIndex();
  return filterAndRankArchiveAsync(index.values(), q, rest, { shouldStop });
}

/**
 * Filtra l'elenco Preferiti (ed eventualmente tutti gli elementi con note/etichette locali).
 */
export function filterAnnotatedList(
  favorites,
  {
    query = "",
    tag = "",
    onlyNotes = false,
    source = "",
    includeAllAnnotated = false,
    annotations = null,
  } = {},
) {
  const byId = new Map();
  for (const fav of favorites || []) {
    if (!fav || !fav.id) continue;
    byId.set(fav.id, { id: fav.id, row: reviveRow(fav.row) || { id: fav.id }, at: fav.at || 0, isFav: true });
  }
  if (includeAllAnnotated && annotations) {
    const iter = annotations instanceof Map ? annotations.values() : Object.values(annotations);
    for (const ann of iter) {
      if (!ann || !ann.id || byId.has(ann.id)) continue;
      byId.set(ann.id, { id: ann.id, row: reviveRow(ann.row) || { id: ann.id }, at: ann.updatedAt || 0, isFav: false });
    }
  }

  const matcher = listFilter(String(query || "").trim());
  const tagNorm = norm(tag);
  const out = [];
  for (const item of byId.values()) {
    const r = item.row;
    const src = rowSourceOf(r, item.id);
    if (source && src !== source) continue;
    const ann = getAnn(annotations, item.id);
    if (onlyNotes && !(ann && ann.note)) continue;
    if (tagNorm && !(ann && Array.isArray(ann.tags) && ann.tags.some((t) => norm(t) === tagNorm))) continue;
    if (matcher) {
      const hay = [
        item.id,
        r.code,
        r.subject,
        r.account,
        r.customerCode,
        r.contact,
        r.ownerGroup,
        r.assigned,
        r.catalog,
        r.topic,
        r.problem,
        ann && ann.note,
        ann && Array.isArray(ann.tags) ? ann.tags.join(" ") : "",
      ].filter(Boolean).join(" ");
      if (!matcher(hay)) continue;
    }
    out.push(item);
  }
  return out;
}

export async function clearArchive() {
  await tx(["tickets", "index"], "readwrite", ([s, i]) => {
    s.clear();
    i.clear();
  });
  memIndex = null;
  // una lettura dell'indice ancora in corso è di prima dello svuotamento: chi chiede da ora rilegge
  indexGen++;
  indexLoading = null;
  loadingSaves = null;
}

// ---------------------------------------------------------------- impostazioni

const hasChrome = () => typeof chrome !== "undefined" && chrome.storage && chrome.storage.local;

export async function kvGet(key, dflt = null) {
  if (hasChrome()) {
    const o = await chrome.storage.local.get(key);
    return o[key] ?? dflt;
  }
  try {
    const v = localStorage.getItem("rtkt:" + key);
    return v == null ? dflt : JSON.parse(v);
  } catch {
    return dflt;
  }
}

export async function kvSet(key, value) {
  if (hasChrome()) return chrome.storage.local.set({ [key]: value });
  localStorage.setItem("rtkt:" + key, JSON.stringify(value));
}

export function onKvChange(fn) {
  if (hasChrome()) chrome.storage.onChanged.addListener((ch, area) => area === "local" && fn(ch));
}
