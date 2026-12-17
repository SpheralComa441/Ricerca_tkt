import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  HISTORY_LIMIT,
  HISTORY_SOURCES,
  historySourceOf,
  buildHistoryEntry,
  recordHistoryEntry,
  removeHistoryEntry,
} from "../lib/history.js";
import {
  MAX_SEARCH_TABS,
  tabIsLoading,
  tabResultCount,
  tabTitle,
  nextActiveTabIndex,
} from "../lib/tabs.js";
import { emptyFilters } from "../lib/filters.js";
import { emptyArFilters } from "../lib/ar.js";
import { emptyStoricoFilters } from "../lib/storico.js";
import { emptyKbFilters } from "../lib/kb.js";
import { emptyFaqFilters } from "../lib/faq.js";

describe("cronologia ricerche (history.js)", () => {
  it("esporta limite 15 e tutte le 5 fonti supportate", () => {
    assert.equal(HISTORY_LIMIT, 15);
    assert.deepEqual(HISTORY_SOURCES, ["touch", "ar", "storico", "kb", "faq"]);
    assert.equal(historySourceOf({ source: "kb" }), "kb");
    assert.equal(historySourceOf({ source: "invalid" }), "touch");
    assert.equal(historySourceOf(null), "touch");
  });

  it("rifiuta (ritorna null) ricerche vuote in tutte e 5 le fonti inclusi i filtri predefiniti", () => {
    assert.equal(buildHistoryEntry({ source: "touch", text: "   ", filters: emptyFilters() }), null);
    assert.equal(buildHistoryEntry({ source: "ar", text: "", filters: emptyArFilters() }), null);
    assert.equal(buildHistoryEntry({ source: "storico", text: "", filters: emptyStoricoFilters() }), null);
    assert.equal(buildHistoryEntry({ source: "kb", text: "", filters: emptyKbFilters(), browseAll: false }), null);
    assert.equal(buildHistoryEntry({ source: "faq", text: "", filters: emptyFaqFilters() }), null);
  });

  it("costruisce voci normalizzate per Touch, Vecchio Cruscotto, Storico, KB e FAQ", () => {
    const t = buildHistoryEntry({
      source: "touch",
      text: "aspettativa ricalcolo",
      filters: { ...emptyFilters(), text: "aspettativa ricalcolo", statuses: ["10"] },
      sort: { key: "relevance", dir: "DESC" },
      summary: "Stato: Aperto",
      at: 1000,
    });
    assert.ok(t);
    assert.equal(t.source, "touch");
    assert.equal(t.text, "aspettativa ricalcolo");
    assert.equal(t.label, "aspettativa ricalcolo");
    assert.equal(t.summary, "Stato: Aperto");
    assert.deepEqual(t.sort, { key: "relevance", dir: "DESC" });

    const arDefault = buildHistoryEntry({ source: "ar", text: "cedolino", filters: emptyArFilters(), at: 2000 });
    const arBare = buildHistoryEntry({ source: "ar", text: "  CEDOLINO  ", filters: {}, at: 2001 });
    assert.ok(arDefault && arBare);
    assert.equal(arDefault.fingerprint, arBare.fingerprint);

    const st = buildHistoryEntry({
      source: "storico",
      filters: { ...emptyStoricoFilters(), clientCode: "12345" },
      summary: "Cliente cod. 12345",
      at: 3000,
    });
    assert.ok(st);
    assert.equal(st.label, "Cliente cod. 12345");
    assert.equal(st.summary, "");

    const kbAll = buildHistoryEntry({
      source: "kb",
      filters: emptyKbFilters(),
      browseAll: true,
      label: "Tutti gli articoli KB",
      at: 4000,
    });
    assert.ok(kbAll);
    assert.equal(kbAll.browseAll, true);

    const fq = buildHistoryEntry({
      source: "faq",
      filters: { ...emptyFaqFilters(), query: "certificazione unica" },
      at: 5000,
    });
    assert.ok(fq);
    assert.equal(fq.text, "certificazione unica");
    assert.equal(fq.filters.query, "certificazione unica");
  });

  it("deduplica ricerche identiche (anche con ordine diverso delle chiavi) spostandole in cima", () => {
    const a = buildHistoryEntry({ source: "touch", text: "ferie", filters: { statuses: ["1"], subject: "abc" }, at: 1000 });
    const b = buildHistoryEntry({ source: "touch", text: "malattia", filters: {}, at: 20000 });
    const aAgain = buildHistoryEntry({ source: "touch", text: "  FERIE ", filters: { subject: "abc", statuses: ["1"] }, at: 40000 });
    let list = recordHistoryEntry([], a);
    list = recordHistoryEntry(list, b);
    list = recordHistoryEntry(list, aAgain);
    assert.equal(list.length, 2);
    assert.equal(list[0].at, 40000);
    assert.equal(list[1].text, "malattia");
  });

  it("unisce raffinamenti ravvicinati di digitazione (<=12s) ma separa ricerche con filtri o fonti diverse", () => {
    const e1 = buildHistoryEntry({ source: "touch", text: "aspett", filters: emptyFilters(), at: 1000 });
    const e2 = buildHistoryEntry({ source: "touch", text: "aspettativa", filters: emptyFilters(), at: 4500 });
    const e3 = buildHistoryEntry({ source: "touch", text: "aspettativa ricalcolo", filters: emptyFilters(), at: 9000 });
    let list = recordHistoryEntry([], e1);
    list = recordHistoryEntry(list, e2);
    list = recordHistoryEntry(list, e3);
    assert.equal(list.length, 1);
    assert.equal(list[0].text, "aspettativa ricalcolo");

    // Dopo la finestra temporale (>12s) non si fonde
    const e4 = buildHistoryEntry({ source: "touch", text: "aspettativa ricalcolo contributivo", filters: emptyFilters(), at: 30000 });
    list = recordHistoryEntry(list, e4);
    assert.equal(list.length, 2);

    // Con filtri diversi entro 12s non si fonde
    const e5 = buildHistoryEntry({
      source: "touch",
      text: "aspettativa ricalcolo contributivo",
      filters: { ...emptyFilters(), statuses: ["10"] },
      at: 32000,
    });
    list = recordHistoryEntry(list, e5);
    assert.equal(list.length, 3);

    // Con fonte diversa entro 12s non si fonde
    const e6 = buildHistoryEntry({
      source: "ar",
      text: "aspettativa ricalcolo contributivo",
      filters: emptyArFilters(),
      at: 33000,
    });
    list = recordHistoryEntry(list, e6);
    assert.equal(list.length, 4);
  });

  it("limita la cronologia a massimo 15 voci mantenendo le più recenti", () => {
    let list = [];
    for (let i = 1; i <= 22; i++) {
      const entry = buildHistoryEntry({
        source: "touch",
        text: `ricerca_${i}`,
        filters: emptyFilters(),
        at: i * 20000,
      });
      list = recordHistoryEntry(list, entry);
    }
    assert.equal(list.length, 15);
    assert.equal(list[0].text, "ricerca_22");
    assert.equal(list[14].text, "ricerca_8");
  });

  it("removeHistoryEntry rimuove per id o fingerprint senza mutare l'array originale", () => {
    const a = buildHistoryEntry({ source: "touch", text: "alfa", at: 1000 });
    const b = buildHistoryEntry({ source: "touch", text: "beta", at: 25000 });
    const list = [b, a];
    const withoutA = removeHistoryEntry(list, a.id);
    assert.equal(list.length, 2);
    assert.deepEqual(withoutA.map((x) => x.text), ["beta"]);
    const withoutB = removeHistoryEntry(list, b.fingerprint);
    assert.deepEqual(withoutB.map((x) => x.text), ["alfa"]);
  });
});

describe("schede di ricerca (tabs.js)", () => {
  const makeTab = (over = {}) => ({
    source: "touch",
    view: "results",
    loading: false,
    filters: emptyFilters(),
    results: [],
    touchTotal: 0,
    arS: { filters: emptyArFilters(), results: [], loading: false },
    storico: { filters: emptyStoricoFilters(), results: [], total: 0, loading: false },
    kbS: { filters: emptyKbFilters(), results: [], total: 0, loading: false, browseAll: false },
    faqS: { filters: emptyFaqFilters(), results: [], total: 0, loading: false },
    archiveHits: [],
    current: null,
    currentDoc: null,
    ...over,
  });

  it("esporta limite massimo schede", () => {
    assert.equal(MAX_SEARCH_TABS, 12);
  });

  it("tabTitle calcola titoli chiari per testo, ticket, KB, FAQ, filtri, viste e documento aperto", () => {
    assert.equal(tabTitle(makeTab()), "Nuova ricerca");
    assert.equal(tabTitle(makeTab({ filters: { ...emptyFilters(), text: "aspettativa ricalcolo" } })), "aspettativa ricalcolo");
    assert.equal(tabTitle(makeTab({ filters: { ...emptyFilters(), text: "12027823Z" } })), "#12027823Z");
    assert.equal(tabTitle(makeTab({ filters: { ...emptyFilters(), text: "8897955" } })), "#8897955");
    assert.equal(tabTitle(makeTab({ filters: { ...emptyFilters(), text: "KB25631HR" } })), "KB25631HR");
    assert.equal(tabTitle(makeTab({ filters: { ...emptyFilters(), text: "KB-00123" } })), "KB#123");
    assert.equal(tabTitle(makeTab({ filters: { ...emptyFilters(), ownerGroups: [{ id: "G1", label: "Paghe" }] } })), "Paghe");
    assert.equal(tabTitle(makeTab({ filters: { ...emptyFilters(), statuses: ["1"] } })), "Stati filtrati");

    assert.equal(tabTitle(makeTab({ source: "ar", arS: { filters: { ...emptyArFilters(), clientCode: "0042" }, results: [], loading: false } })), "Cliente 0042");
    assert.equal(tabTitle(makeTab({ source: "storico", storico: { filters: { ...emptyStoricoFilters(), number: "8897955" }, results: [], total: 0, loading: false } })), "#8897955");
    assert.equal(tabTitle(makeTab({ source: "kb", kbS: { filters: emptyKbFilters(), results: [], total: 0, loading: false, browseAll: true } })), "KB · Tutti");
    assert.equal(tabTitle(makeTab({ source: "faq", faqS: { filters: { ...emptyFaqFilters(), query: "cedolino" }, results: [], total: 0, loading: false } })), "cedolino");
    assert.equal(tabTitle(makeTab({ source: "faq" })), "FAQ");

    assert.equal(tabTitle(makeTab({ view: "archive" })), "Archivio locale");
    assert.equal(tabTitle(makeTab({ view: "archive", filters: { ...emptyFilters(), text: "tfr" } })), "Archivio: tfr");
    assert.equal(tabTitle(makeTab({ view: "favorites" })), "Preferiti");
    assert.equal(tabTitle(makeTab({ view: "recent" })), "Recenti");

    assert.equal(tabTitle(makeTab({ current: "8897955" })), "#8897955");
    assert.equal(tabTitle(makeTab({ current: "KB4243" })), "KB4243");
    assert.equal(tabTitle(makeTab({ current: "8897955", currentDoc: { row: { subject: "Ricalcolo TFR" } } })), "Ricalcolo TFR");
  });

  it("tabIsLoading e tabResultCount riflettono la fonte e lo stato della singola scheda", () => {
    assert.equal(tabIsLoading(makeTab()), false);
    assert.equal(tabIsLoading(makeTab({ loading: true })), true);
    assert.equal(tabIsLoading(makeTab({ arS: { filters: emptyArFilters(), results: [], loading: true } })), true);
    assert.equal(tabIsLoading(makeTab({ storico: { filters: emptyStoricoFilters(), results: [], total: 0, loading: true } })), true);
    assert.equal(tabIsLoading(makeTab({ kbS: { filters: emptyKbFilters(), results: [], total: 0, loading: true } })), true);
    assert.equal(tabIsLoading(makeTab({ faqS: { filters: emptyFaqFilters(), results: [], total: 0, loading: true } })), true);

    assert.equal(tabResultCount(makeTab({ results: [{ id: "1" }, { id: "2" }], touchTotal: 24 })), 24);
    assert.equal(tabResultCount(makeTab({ loading: true, results: [{ id: "1" }], touchTotal: 24 })), 1);
    assert.equal(tabResultCount(makeTab({ source: "ar", arS: { filters: emptyArFilters(), results: [{ id: "1" }, { id: "2" }], loading: false } })), 2);
    assert.equal(tabResultCount(makeTab({ source: "storico", storico: { filters: emptyStoricoFilters(), results: [{ id: "1" }], total: 15, loading: false } })), 15);
    assert.equal(tabResultCount(makeTab({ source: "kb", kbS: { filters: emptyKbFilters(), results: [], total: 8, loading: false } })), 8);
    assert.equal(tabResultCount(makeTab({ source: "faq", faqS: { filters: emptyFaqFilters(), results: [{ id: "FAQ1" }], total: 3, loading: false } })), 3);
    assert.equal(tabResultCount(makeTab({ view: "archive", archiveHits: [{ id: "1" }, { id: "2" }, { id: "3" }] })), 3);
    assert.equal(tabResultCount(makeTab({ view: "favorites", results: [{ id: "1" }], touchTotal: 10 })), 0);
  });

  it("nextActiveTabIndex sceglie correttamente la scheda successiva alla chiusura", () => {
    assert.equal(nextActiveTabIndex(1, 0, 0), 0);
    // Chiudo una scheda a sinistra della scheda attiva -> l'indice scala di 1
    assert.equal(nextActiveTabIndex(4, 1, 3), 2);
    // Chiudo una scheda a destra della scheda attiva -> l'indice resta invariato
    assert.equal(nextActiveTabIndex(4, 3, 1), 1);
    // Chiudo la scheda attiva in mezzo -> resta sullo stesso slot (la successiva)
    assert.equal(nextActiveTabIndex(4, 1, 1), 1);
    // Chiudo l'ultima scheda mentre è attiva -> passa alla precedente
    assert.equal(nextActiveTabIndex(4, 3, 3), 2);
  });
});
