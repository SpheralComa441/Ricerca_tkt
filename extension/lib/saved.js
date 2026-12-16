// Ricerche salvate / preset multi-fonte (HDA Touch, Vecchio Cruscotto, Ricerca avanzata, KB, FAQ).
// Compatibile con i preset salvati nelle versioni precedenti (che non avevano il campo `source` → "touch").

export const SAVED_SOURCES = ["touch", "ar", "storico", "kb", "faq"];

export function savedSourceOf(rec) {
  const s = rec && rec.source;
  return SAVED_SOURCES.includes(s) ? s : "touch";
}

/**
 * Crea un record di ricerca salvata per una qualunque delle 5 fonti.
 */
export function buildSavedRecord({ name, source = "touch", text = "", filters = {}, sort = null, browseAll = false } = {}) {
  const cleanName = String(name || "").trim();
  const src = SAVED_SOURCES.includes(source) ? source : "touch";
  const rec = {
    name: cleanName,
    source: src,
    filters: JSON.parse(JSON.stringify(filters || {})),
  };
  if (src !== "touch" && src !== "faq") rec.text = String(text || "").trim();
  if (sort && sort.key) rec.sort = { key: sort.key, dir: sort.dir === "ASC" ? "ASC" : "DESC" };
  if (src === "kb" && browseAll) rec.browseAll = true;
  return rec;
}

/**
 * Inserisce o aggiorna una ricerca salvata (sostituendo quella con lo stesso nome e la stessa fonte).
 * Ritorna un nuovo array senza mutare l'originale.
 */
export function upsertSavedSearch(list, record) {
  const arr = Array.isArray(list) ? list.slice() : [];
  if (!record || !record.name) return arr;
  const src = savedSourceOf(record);
  const low = record.name.toLowerCase();
  const idx = arr.findIndex((s) => s && String(s.name || "").toLowerCase() === low && savedSourceOf(s) === src);
  if (idx >= 0) arr[idx] = record;
  else arr.push(record);
  return arr;
}

/**
 * Ritorna gli elementi di `list` con il loro indice reale, mettendo prima i preset della fonte attiva.
 */
export function orderSavedForSource(list, activeSource = "touch") {
  const items = (list || []).map((rec, index) => ({
    rec,
    index,
    source: savedSourceOf(rec),
  }));
  items.sort((a, b) => {
    const am = a.source === activeSource ? 0 : 1;
    const bm = b.source === activeSource ? 0 : 1;
    return am - bm || a.index - b.index;
  });
  return items;
}
