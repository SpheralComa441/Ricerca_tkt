// Cronologia delle ricerche recenti (fino a 15 ricerche multi-fonte, salvate in locale).
// Modulo puro senza dipendenze dal DOM: completamente testabile con node --test.

import { ST_DEFAULT_TO } from "./storico.js";

export const HISTORY_LIMIT = 15;
export const HISTORY_SOURCES = ["touch", "ar", "storico", "kb", "faq"];

function cloneJson(obj) {
  try {
    return JSON.parse(JSON.stringify(obj ?? {}));
  } catch {
    return {};
  }
}

function normStr(s) {
  return String(s ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Serializzazione canonica con chiavi ordinate per confrontare due set di filtri
 * indipendentemente dall'ordine delle proprietà.
 */
function canonical(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v.trim();
  if (typeof v !== "object") return v;
  if (Array.isArray(v)) {
    const cleaned = v.map(canonical).filter((x) => x !== "" && x !== null && x !== undefined);
    return cleaned;
  }
  const out = {};
  for (const k of Object.keys(v).sort()) {
    const val = canonical(v[k]);
    if (val === "" || val === false || val === null || val === undefined) continue;
    if (Array.isArray(val) && !val.length) continue;
    if (typeof val === "object" && !Array.isArray(val) && !Object.keys(val).length) continue;
    out[k] = val;
  }
  return out;
}

export function historySourceOf(rec) {
  const s = rec && rec.source;
  return HISTORY_SOURCES.includes(s) ? s : "touch";
}

/**
 * Calcola una chiave univoca per i soli filtri (escluso il testo principale),
 * utile per riconoscere quando l'utente sta raffinando la stessa digitazione.
 * Rimuove i soli valori di default neutri (es. dateRef="1", searchIn="2", dateTo predefinita dello Storico)
 * così una ricerca senza filtri reali non viene scambiata per filtrata.
 */
function filtersSignature(source, filters, browseAll) {
  const f = cloneJson(filters || {});
  if (source === "touch") delete f.text;
  if (source === "faq") delete f.query;
  if (source === "ar") {
    if (!f.dateFrom && !f.dateTo) delete f.dateRef;
    else if (f.dateRef === "1") delete f.dateRef;
    if (f.searchIn === "2") delete f.searchIn;
    delete f.groupLabel;
    delete f.groupInLabel;
  }
  if (source === "storico") {
    if (f.dateTo === ST_DEFAULT_TO) delete f.dateTo;
    if (!f.dateFrom && !f.dateTo) delete f.dateRef;
    else if (f.dateRef === "1") delete f.dateRef;
    delete f.groupLabel;
  }
  return JSON.stringify({ f: canonical(f), b: source === "kb" ? !!browseAll : false });
}

/**
 * Crea una voce di cronologia normalizzata per una delle 5 fonti.
 * Ritorna null se la ricerca è vuota (nessun testo né filtri attivi).
 */
export function buildHistoryEntry({
  source = "touch",
  text = "",
  filters = {},
  sort = null,
  browseAll = false,
  label = "",
  summary = "",
  at = Date.now(),
} = {}) {
  const src = HISTORY_SOURCES.includes(source) ? source : "touch";
  const cleanFilters = cloneJson(filters || {});
  const rawText = src === "touch"
    ? String(text || cleanFilters.text || "").trim()
    : src === "faq"
      ? String(text || cleanFilters.query || "").trim()
      : String(text || "").trim();

  if (src === "touch") cleanFilters.text = rawText;
  if (src === "faq") cleanFilters.query = rawText;

  const filtersKey = filtersSignature(src, cleanFilters, browseAll);
  const hasFilters = filtersKey !== JSON.stringify({ f: {}, b: false });
  if (!rawText && !hasFilters) return null;

  const cleanSummary = String(summary || "").trim();
  const cleanLabel = String(label || "").trim() || rawText || cleanSummary || "Ricerca filtrata";
  const fingerprint = `${src}|${normStr(rawText)}|${filtersKey}`;

  const entry = {
    id: `${src}_${at.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    fingerprint,
    filtersKey,
    source: src,
    text: rawText,
    filters: cleanFilters,
    label: cleanLabel.slice(0, 140),
    summary: cleanSummary && cleanSummary !== cleanLabel ? cleanSummary.slice(0, 220) : "",
    at: Number(at) || Date.now(),
  };
  if (sort && sort.key) entry.sort = { key: sort.key, dir: sort.dir === "ASC" ? "ASC" : "DESC" };
  if (src === "kb" && browseAll) entry.browseAll = true;
  return entry;
}

/**
 * Registra una voce in testa alla cronologia (non muta `list`).
 *  - Elimina eventuali duplicati identici (stesso fingerprint) spostando la voce in cima.
 *  - Se l'ultima voce risale a pochi secondi fa con gli stessi filtri e il testo è un prefisso/estensione
 *    (es. digitazione progressiva con debounce), sostituisce la voce parziale invece di duplicarla.
 *  - Limita sempre l'elenco a `limit` voci (default: 15).
 */
export function recordHistoryEntry(list, entry, { limit = HISTORY_LIMIT, refineWindowMs = 12000 } = {}) {
  const arr = Array.isArray(list) ? list.filter((x) => x && typeof x === "object") : [];
  if (!entry || !entry.fingerprint) return arr.slice(0, limit);

  let next = arr.filter((x) => x.fingerprint !== entry.fingerprint);

  if (next.length && refineWindowMs > 0) {
    const prev = next[0];
    const dt = Math.abs((entry.at || 0) - (prev.at || 0));
    const prevNorm = normStr(prev.text);
    const curNorm = normStr(entry.text);
    const sameContext =
      historySourceOf(prev) === historySourceOf(entry) &&
      prev.filtersKey === entry.filtersKey &&
      prevNorm &&
      curNorm &&
      prevNorm !== curNorm &&
      (curNorm.startsWith(prevNorm) || prevNorm.startsWith(curNorm));
    if (sameContext && dt <= refineWindowMs) {
      next = next.slice(1);
    }
  }

  return [entry, ...next].slice(0, Math.max(1, Number(limit) || HISTORY_LIMIT));
}

/** Rimuove una voce dalla cronologia per `id` o `fingerprint`. */
export function removeHistoryEntry(list, key) {
  if (!Array.isArray(list) || !key) return Array.isArray(list) ? list.slice() : [];
  return list.filter((x) => x && x.id !== key && x.fingerprint !== key);
}
