// Test per l'ordinamento predefinito personalizzabile dei risultati (lib/sort.js).

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  SORTS,
  KB_SORTS,
  FAQ_SORTS,
  ARCHIVE_SORTS,
  SORT_MAPS,
  SORT_SCOPE_LABELS,
  factoryDefaultSort,
  normalizeSort,
  normalizeDefaultSorts,
  sameSort,
  formatSortLabel,
  serverSortSpec,
} from "../lib/sort.js";

test("sort: mappe, etichette e ordine di fabbrica per tutte le viste ordinabili", () => {
  assert.deepEqual(Object.keys(SORT_MAPS), ["touch", "kb", "faq", "archive"]);
  assert.deepEqual(Object.keys(SORT_SCOPE_LABELS), ["touch", "kb", "faq", "archive"]);
  assert.equal(SORT_MAPS.touch, SORTS);
  assert.equal(SORT_MAPS.kb, KB_SORTS);
  assert.equal(SORT_MAPS.faq, FAQ_SORTS);
  assert.equal(SORT_MAPS.archive, ARCHIVE_SORTS);
  assert.deepEqual(factoryDefaultSort(), { key: "relevance", dir: "DESC" });
});

test("sort: normalizeSort valida chiave/direzione per ogni vista e forza DESC su Attinenza (tranne Archivio)", () => {
  assert.deepEqual(normalizeSort(null, "touch"), { key: "relevance", dir: "DESC" });
  assert.deepEqual(normalizeSort({ key: "relevance", dir: "ASC" }, "touch"), { key: "relevance", dir: "DESC" });
  assert.deepEqual(normalizeSort({ key: "lastChange", dir: "ASC" }, "touch"), { key: "lastChange", dir: "ASC" });
  assert.deepEqual(normalizeSort({ key: "nonexistent", dir: "ASC" }, "touch"), { key: "relevance", dir: "DESC" });

  // KB non ha lastChange né importance -> ricade su relevance
  assert.deepEqual(normalizeSort({ key: "lastChange", dir: "ASC" }, "kb"), { key: "relevance", dir: "DESC" });
  assert.deepEqual(normalizeSort({ key: "publishDate", dir: "ASC" }, "kb"), { key: "publishDate", dir: "ASC" });

  // FAQ supporta importance
  assert.deepEqual(normalizeSort({ key: "importance", dir: "DESC" }, "faq"), { key: "importance", dir: "DESC" });
  assert.deepEqual(normalizeSort({ key: "relevance", dir: "ASC" }, "faq"), { key: "relevance", dir: "DESC" });

  // Archivio locale supporta savedAt e direzione anche su relevance (quando senza testo)
  assert.deepEqual(normalizeSort({ key: "savedAt", dir: "ASC" }, "archive"), { key: "savedAt", dir: "ASC" });
  assert.deepEqual(normalizeSort({ key: "relevance", dir: "ASC" }, "archive"), { key: "relevance", dir: "ASC" });
});

test("sort: normalizeDefaultSorts supporta la migrazione dal vecchio kvGet('sort') e non muta l'input", () => {
  const fromLegacy = normalizeDefaultSorts(null, { key: "date", dir: "ASC" });
  assert.deepEqual(fromLegacy, {
    touch: { key: "date", dir: "ASC" },
    kb: { key: "relevance", dir: "DESC" },
    faq: { key: "relevance", dir: "DESC" },
    archive: { key: "relevance", dir: "DESC" },
  });

  // defaultSorts.touch esplicito ha priorità sul vecchio valore legacy
  const raw = {
    touch: { key: "lastChange", dir: "DESC" },
    kb: { key: "publishDate", dir: "ASC" },
    faq: { key: "importance", dir: "DESC" },
    archive: { key: "savedAt", dir: "ASC" },
  };
  const out = normalizeDefaultSorts(raw, { key: "id", dir: "ASC" });
  assert.deepEqual(out, raw);
  assert.notEqual(out.touch, raw.touch);
});

test("sort: sameSort e formatSortLabel coerenti tra toolbar e Impostazioni", () => {
  assert.equal(sameSort({ key: "relevance", dir: "ASC" }, { key: "relevance", dir: "DESC" }, "touch"), true);
  assert.equal(sameSort({ key: "date", dir: "DESC" }, { key: "date", dir: "ASC" }, "touch"), false);
  assert.equal(sameSort({ key: "date", dir: "DESC" }, { key: "date", dir: "DESC" }, "touch"), true);
  assert.equal(sameSort({ key: "relevance", dir: "ASC" }, { key: "relevance", dir: "DESC" }, "archive"), false);

  assert.equal(formatSortLabel({ key: "relevance", dir: "DESC" }, "touch"), "Attinenza");
  assert.equal(formatSortLabel({ key: "lastChange", dir: "DESC" }, "touch"), "Ultimo aggiornamento (Decrescente)");
  assert.equal(formatSortLabel({ key: "date", dir: "ASC" }, "kb"), "Data creazione (Crescente)");
  assert.equal(formatSortLabel({ key: "importance", dir: "DESC" }, "faq"), "Importanza (Decrescente)");
  assert.equal(formatSortLabel({ key: "relevance", dir: "ASC" }, "archive"), "Attinenza (Crescente)");
  assert.equal(formatSortLabel({ key: "savedAt", dir: "DESC" }, "archive"), "Salvato in archivio (Decrescente)");
});

test("sort: serverSortSpec — Attinenza e Data decrescente chiedono al portale lo stesso ordinamento", () => {
  const key = (o, alias) => JSON.stringify(serverSortSpec(o, alias));
  // senza mappa colonne: colonne di riserva della vista Default
  assert.deepEqual(serverSortSpec({ key: "relevance", dir: "DESC" }), [{ property: "c20", direction: "DESC" }]);
  assert.equal(key({ key: "relevance", dir: "DESC" }), key({ key: "date", dir: "DESC" }));
  assert.equal(key({ key: "relevance", dir: "ASC" }), key({ key: "date", dir: "DESC" }), "Attinenza è sempre decrescente");
  assert.notEqual(key({ key: "date", dir: "ASC" }), key({ key: "date", dir: "DESC" }));
  assert.notEqual(key({ key: "lastChange", dir: "DESC" }), key({ key: "date", dir: "DESC" }));
  assert.notEqual(key({ key: "id", dir: "DESC" }), key({ key: "date", dir: "DESC" }));
  assert.deepEqual(serverSortSpec({ key: "lastChange", dir: "ASC" }), [{ property: "c26", direction: "ASC" }]);
  assert.deepEqual(serverSortSpec({ key: "id", dir: "DESC" }), [{ property: "c23", direction: "DESC" }]);
  // chiave sconosciuta → data di apertura con la direzione scelta
  assert.deepEqual(serverSortSpec({ key: "boh", dir: "ASC" }), [{ property: "c20", direction: "ASC" }]);
  // con la mappa colonne calibrata si usa l'alias della vista (e la riserva se il campo non c'è)
  const alias = (field) => ({ date: "c3", lastChange: "c9" })[field] || null;
  assert.deepEqual(serverSortSpec({ key: "relevance", dir: "DESC" }, alias), [{ property: "c3", direction: "DESC" }]);
  assert.equal(key({ key: "relevance", dir: "DESC" }, alias), key({ key: "date", dir: "DESC" }, alias));
  assert.deepEqual(serverSortSpec({ key: "lastChange", dir: "DESC" }, alias), [{ property: "c9", direction: "DESC" }]);
  assert.deepEqual(serverSortSpec({ key: "id", dir: "ASC" }, alias), [{ property: "c23", direction: "ASC" }]);
});
