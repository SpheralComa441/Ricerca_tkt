// Configurazione e normalizzazione dell'ordinamento predefinito dei risultati
// per le viste che supportano l'ordinamento (HDA Touch, Knowledge Base, FAQ, Archivio locale).

export const SORTS = {
  relevance: { label: "Attinenza", field: "date", fb: "c20" },
  date: { label: "Data di apertura / creazione", field: "date", fb: "c20" },
  lastChange: { label: "Ultimo aggiornamento", field: "lastChange", fb: "c26" },
  id: { label: "Numero / Codice", field: "id", fb: "c23" },
};

export const KB_SORTS = {
  relevance: { label: "Attinenza" },
  date: { label: "Data creazione" },
  publishDate: { label: "Data pubblicazione" },
  id: { label: "Codice" },
};

export const FAQ_SORTS = {
  relevance: { label: "Attinenza" },
  date: { label: "Data creazione" },
  publishDate: { label: "Data pubblicazione" },
  importance: { label: "Importanza" },
  id: { label: "Codice" },
};

export const ARCHIVE_SORTS = {
  relevance: { label: "Attinenza" },
  date: { label: "Data apertura / creazione" },
  lastChange: { label: "Ultimo aggiornamento" },
  savedAt: { label: "Salvato in archivio" },
};

export const SORT_MAPS = {
  touch: SORTS,
  kb: KB_SORTS,
  faq: FAQ_SORTS,
  archive: ARCHIVE_SORTS,
};

export const SORT_SCOPE_LABELS = {
  touch: "HDA Touch",
  kb: "Knowledge Base",
  faq: "FAQ",
  archive: "Archivio locale",
};

/** Ordine di fabbrica di una sezione. */
export function factoryDefaultSort() {
  return { key: "relevance", dir: "DESC" };
}

/**
 * Normalizza un oggetto `{ key, dir }` per la sezione indicata.
 * Per `relevance` (tranne archivio senza testo) la direzione è sempre `DESC`.
 */
export function normalizeSort(sort, scope = "touch") {
  const map = SORT_MAPS[scope] || SORTS;
  const key = sort && typeof sort.key === "string" && map[sort.key] ? sort.key : "relevance";
  const dir = key === "relevance" && scope !== "archive"
    ? "DESC"
    : sort && sort.dir === "ASC"
      ? "ASC"
      : "DESC";
  return { key, dir };
}

/**
 * Normalizza la mappa completa `defaultSorts` delle impostazioni.
 * Supporta la retrocompatibilità con il vecchio valore `kvGet("sort")` per HDA Touch.
 */
export function normalizeDefaultSorts(raw, legacyTouchSort = null) {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    touch: normalizeSort(src.touch || legacyTouchSort, "touch"),
    kb: normalizeSort(src.kb, "kb"),
    faq: normalizeSort(src.faq, "faq"),
    archive: normalizeSort(src.archive, "archive"),
  };
}

/** Vero se due ordinamenti della stessa sezione coincidono. */
export function sameSort(a, b, scope = "touch") {
  const na = normalizeSort(a, scope);
  const nb = normalizeSort(b, scope);
  if (na.key !== nb.key) return false;
  if (na.key === "relevance" && scope !== "archive") return true;
  return na.dir === nb.dir;
}

/**
 * Ordinamento che arriva davvero al portale per i ticket di HDA Touch (parametro sort di ListData/Incidents).
 * «Attinenza» si chiede al portale come «Data di apertura» decrescente: l'attinenza si calcola poi in locale.
 * `alias(campo)` → colonna della vista elenco calibrata (se manca, la colonna di riserva della vista Default).
 */
export function serverSortSpec(sortObj, alias = null) {
  const key = sortObj && sortObj.key;
  const s = SORTS[key] || SORTS.date;
  return [{ property: (typeof alias === "function" && alias(s.field)) || s.fb, direction: key === "relevance" ? "DESC" : sortObj && sortObj.dir }];
}

/** Descrizione leggibile dell'ordinamento (es. "Ultimo aggiornamento (Decrescente)"). */
export function formatSortLabel(sort, scope = "touch") {
  const map = SORT_MAPS[scope] || SORTS;
  const n = normalizeSort(sort, scope);
  const base = (map[n.key] && map[n.key].label) || n.key;
  if (n.key === "relevance" && scope !== "archive") return base;
  return `${base} (${n.dir === "ASC" ? "Crescente" : "Decrescente"})`;
}
