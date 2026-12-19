// Regole della barra di ricerca principale (app/main.js), separate dal DOM per poterle provare con node --test.
//  - un numero ticket o un codice KB incollato si cerca subito, senza l'attesa di 650 ms;
//  - Invio sulla stessa ricerca già in corso la lascia finire invece di annullarla e rifarla da capo.

import { ticketIdFrom } from "./util.js";
import { kbCodeFrom } from "./kb.js";

/** Vero se il testo (senza spazi ai lati) è per intero un numero ticket o un codice KB. */
export function isCompleteCode(value) {
  const v = String(value ?? "").trim();
  return !!v && !!(ticketIdFrom(v) || kbCodeFrom(v));
}

/**
 * Vero se l'input della casella è un «incolla» o un «trascina» di un codice completo (numero ticket o codice KB):
 * si cerca subito. Tutto il resto (testo scritto, parole incollate, vista Archivio locale) resta con l'attesa.
 */
export function isInstantCodePaste(inputType, value, { archiveView = false } = {}) {
  if (archiveView) return false;
  if (inputType !== "insertFromPaste" && inputType !== "insertFromDrop") return false;
  return isCompleteCode(value);
}

const sameDocId = (a, b) => !!a && !!b && String(a).trim().toUpperCase() === String(b).trim().toUpperCase();

/**
 * Invio nella casella di ricerca: vero se la ricerca già in corso è esattamente quella che si farebbe ora
 * (stessa chiave = stesse richieste al portale e stessi risultati), quindi basta lasciarla finire.
 *  - view: vista della scheda (solo «results»);
 *  - value / filterText: testo della casella e testo della ricerca della scheda;
 *  - loading, searchAbort: ricerca in corso e il suo AbortController (non annullato);
 *  - inflightKey / currentKey: chiave della ricerca in corso e chiave che avrebbe la nuova;
 *  - current: elemento aperto nel lettore; inflightOpened: elemento già aperto da sola dalla ricerca in corso.
 * Se la ricerca in corso ha già aperto il ticket (o l'articolo) e il lettore poi è stato chiuso o mostra altro,
 * Invio lo deve riaprire come oggi: in quel caso no.
 */
export function canReuseInflight({ view, value, filterText, loading, searchAbort, inflightKey, currentKey, current = null, inflightOpened = null } = {}) {
  if (view !== "results") return false;
  if (!value || value !== filterText) return false;
  if (!loading || !searchAbort || !searchAbort.signal || searchAbort.signal.aborted) return false;
  if (!inflightKey || inflightKey !== currentKey) return false;
  if (isCompleteCode(value) && inflightOpened && !sameDocId(current, inflightOpened)) return false;
  return true;
}
