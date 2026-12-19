// Test delle regole della barra di ricerca principale (lib/searchguard.js).

import { test } from "node:test";
import assert from "node:assert/strict";

import { isCompleteCode, isInstantCodePaste, canReuseInflight } from "../lib/searchguard.js";

test("searchguard: un numero ticket o un codice KB incollato si cerca subito", () => {
  assert.equal(isInstantCodePaste("insertFromPaste", "12345678"), true);
  assert.equal(isInstantCodePaste("insertFromPaste", "KB25631HR"), true);
  assert.equal(isInstantCodePaste("insertFromPaste", " 9876543z "), true);
  assert.equal(isInstantCodePaste("insertFromDrop", "10500123Z"), true);
  assert.equal(isInstantCodePaste("insertFromPaste", "tkt 10500123"), true);
  assert.equal(isInstantCodePaste("insertFromPaste", "KB#4243"), true);
});

test("searchguard: testo scritto, parole incollate e vista Archivio locale restano con l'attesa", () => {
  // scritto a mano (anche se alla fine è un numero completo)
  assert.equal(isInstantCodePaste("insertText", "12345678"), false);
  assert.equal(isInstantCodePaste("deleteContentBackward", "12345678"), false);
  assert.equal(isInstantCodePaste(undefined, "12345678"), false);
  // parole incollate (anche con un numero dentro)
  assert.equal(isInstantCodePaste("insertFromPaste", "cedolino"), false);
  assert.equal(isInstantCodePaste("insertFromPaste", "errore 12345678 cedolino"), false);
  assert.equal(isInstantCodePaste("insertFromPaste", "1234"), false);
  assert.equal(isInstantCodePaste("insertFromPaste", ""), false);
  assert.equal(isInstantCodePaste("insertFromPaste", "   "), false);
  // nella vista Archivio locale la casella cerca nell'archivio: nessuna scorciatoia
  assert.equal(isInstantCodePaste("insertFromPaste", "12345678", { archiveView: true }), false);
  assert.equal(isCompleteCode(null), false);
  assert.equal(isCompleteCode(" KB4356Z "), true);
});

const liveAbort = () => new AbortController();
const base = (over = {}) => ({
  view: "results",
  value: "cedolino straordinari",
  filterText: "cedolino straordinari",
  loading: true,
  searchAbort: liveAbort(),
  inflightKey: "K1",
  currentKey: "K1",
  current: null,
  inflightOpened: null,
  ...over,
});

test("searchguard: Invio sulla stessa ricerca in corso la lascia finire", () => {
  assert.equal(canReuseInflight(base()), true);
  // ticket aperto da solo e ancora mostrato nel lettore: rifare la ricerca non cambierebbe nulla
  assert.equal(canReuseInflight(base({ value: "10500123", filterText: "10500123", inflightOpened: "10500123Z", current: "10500123z" })), true);
  // la ricerca non ha ancora aperto nulla: lo farà lei, come la ricerca rifatta
  assert.equal(canReuseInflight(base({ value: "10500123", filterText: "10500123", inflightOpened: null, current: null })), true);
});

test("searchguard: Invio rifà la ricerca se è diversa, finita, annullata o se il ticket aperto è stato chiuso", () => {
  assert.equal(canReuseInflight(base({ currentKey: "K2" })), false, "chiave diversa (filtri, ordine, pagina)");
  assert.equal(canReuseInflight(base({ inflightKey: null })), false, "nessuna ricerca registrata in corso");
  assert.equal(canReuseInflight(base({ loading: false })), false, "ricerca già finita");
  const ac = liveAbort();
  ac.abort();
  assert.equal(canReuseInflight(base({ searchAbort: ac })), false, "ricerca annullata");
  assert.equal(canReuseInflight(base({ searchAbort: null })), false, "nessun AbortController");
  assert.equal(canReuseInflight(base({ value: "cedolino" })), false, "testo diverso dalla ricerca della scheda");
  assert.equal(canReuseInflight(base({ value: "" , filterText: "" })), false, "casella vuota");
  assert.equal(canReuseInflight(base({ view: "favorites" })), false, "non nella vista Risultati");
  // ticket già aperto dalla ricerca in corso e poi chiuso (o sostituito da un altro): Invio lo riapre
  assert.equal(canReuseInflight(base({ value: "10500123", filterText: "10500123", inflightOpened: "10500123Z", current: null })), false);
  assert.equal(canReuseInflight(base({ value: "10500123", filterText: "10500123", inflightOpened: "10500123Z", current: "10500086Z" })), false);
  assert.equal(canReuseInflight(base({ value: "KB4356Z", filterText: "KB4356Z", inflightOpened: "KB4356", current: null })), false);
  assert.equal(canReuseInflight(), false);
});
