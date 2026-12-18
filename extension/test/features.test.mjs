import test from "node:test";
import assert from "node:assert/strict";

import {
  filterAndRankArchive,
  rowSourceOf,
  rowStatusGroup,
  emptyArchiveFilters,
  hasArchiveFilter,
  normalizeTags,
  normalizeAnnotation,
  collectAnnotationTags,
  filterAnnotatedList,
} from "../lib/store.js";
import {
  buildSavedRecord,
  upsertSavedSearch,
  savedSourceOf,
  orderSavedForSource,
} from "../lib/saved.js";

const localDate = (y, m, d, hh = 10) => new Date(y, m - 1, d, hh, 0, 0).getTime();

const SAMPLE_ARCHIVE = [
  {
    id: "12044583Z",
    row: {
      id: "12044583Z",
      subject: "Calcolo cedolini mensili",
      statusId: "S2",
      statusText: "In lavorazione",
      date: localDate(2026, 3, 10),
      lastChange: localDate(2026, 3, 15),
    },
    text: "12044583z calcolo cedolini mensili errore calcolo cedolini febbraio paghe infinity",
    savedAt: localDate(2026, 3, 16),
    lastChange: localDate(2026, 3, 15),
  },
  {
    id: "9042633",
    row: {
      id: "9042633",
      source: "ar",
      subject: "Cedolino con contributo INPS",
      statusId: "AR",
      statusText: "In attesa cliente",
      date: localDate(2025, 11, 20),
      lastChange: localDate(2025, 11, 22),
    },
    text: "9042633 cedolino con contributo inps richiesta chiarimenti su trattenuta",
    savedAt: localDate(2026, 1, 5),
    lastChange: localDate(2025, 11, 22),
  },
  {
    id: "5123456",
    row: {
      id: "5123456",
      source: "storico",
      subject: "Storico 2022 premi produzione",
      statusId: "S5",
      statusText: "Chiuso",
      date: localDate(2022, 6, 1),
      lastChange: localDate(2022, 6, 10),
    },
    text: "5123456 storico 2022 premi produzione errore 500 durante stampa",
    savedAt: localDate(2026, 2, 1),
    lastChange: localDate(2022, 6, 10),
  },
  {
    id: "KB991",
    row: {
      id: "KB991",
      source: "kb",
      code: "KB25631HR",
      subject: "Guida cedolino e cu",
      statusId: "1",
      statusText: "Pubblicato",
      date: localDate(2026, 4, 1),
      lastChange: localDate(2026, 4, 2),
    },
    text: "kb991 guida cedolino e cu procedura completa per elaborazione",
    savedAt: localDate(2026, 4, 3),
    lastChange: localDate(2026, 4, 2),
  },
  {
    id: "FAQ42",
    row: {
      id: "FAQ42",
      source: "faq",
      code: "FAQ25598HR",
      subject: "Come rigenerare un cedolino?",
      statusId: "2",
      statusText: "Pubblicato internamente",
      date: localDate(2026, 5, 12),
      lastChange: localDate(2026, 5, 12),
    },
    text: "faq42 come rigenerare un cedolino andare in elaborazioni e cliccare rigenera",
    savedAt: localDate(2026, 5, 13),
    lastChange: localDate(2026, 5, 12),
  },
];

test("archivio avanzato: singolare/plurale, -esclusione, frasi tra virgolette e attinenza", () => {
  // Singolare "cedolino" trova anche "cedolini" (12044583Z) e esclude "-inps" (scarta 9042633)
  const hits = filterAndRankArchive(SAMPLE_ARCHIVE, "cedolino -inps");
  const ids = hits.map((h) => h.row.id);
  assert.ok(ids.includes("12044583Z"));
  assert.ok(ids.includes("KB991"));
  assert.ok(ids.includes("FAQ42"));
  assert.ok(!ids.includes("9042633"));
  assert.ok(!ids.includes("5123456"));

  // Frase tra virgolette
  const phraseHits = filterAndRankArchive(SAMPLE_ARCHIVE, '"errore 500"');
  assert.deepEqual(phraseHits.map((h) => h.row.id), ["5123456"]);

  // Plurale -> singolare: "premio" trova "premi"
  const stemHits = filterAndRankArchive(SAMPLE_ARCHIVE, "premio");
  assert.deepEqual(stemHits.map((h) => h.row.id), ["5123456"]);

  // Ordinamento per attinenza: "calcolo cedolino" premia chi ha entrambe le parole vicine
  const ranked = filterAndRankArchive(SAMPLE_ARCHIVE, "calcolo cedolino", { sort: "relevance" });
  assert.equal(ranked[0].row.id, "12044583Z");
  assert.ok(ranked[0].score > 0);
});

test("archivio avanzato: filtri fonte, stato (ticket + KB/FAQ), periodo timezone-safe e ordinamento", () => {
  assert.equal(rowSourceOf(SAMPLE_ARCHIVE[0].row), "touch");
  assert.equal(rowSourceOf(SAMPLE_ARCHIVE[3].row), "kb");
  assert.equal(rowSourceOf({}, "FAQ10"), "faq");
  assert.equal(rowSourceOf({}, "KB123"), "kb");

  assert.equal(rowStatusGroup(SAMPLE_ARCHIVE[0].row), "open");
  assert.equal(rowStatusGroup(SAMPLE_ARCHIVE[1].row), "waiting"); // statusId="AR" + statusText="In attesa cliente"
  assert.equal(rowStatusGroup(SAMPLE_ARCHIVE[2].row), "closed");
  assert.equal(rowStatusGroup(SAMPLE_ARCHIVE[3].row), "pub");
  assert.equal(rowStatusGroup(SAMPLE_ARCHIVE[4].row), "int");

  // Fonte
  assert.deepEqual(
    filterAndRankArchive(SAMPLE_ARCHIVE, "", { source: "ar" }).map((h) => h.row.id),
    ["9042633"],
  );
  // Stato waiting su ticket
  assert.deepEqual(
    filterAndRankArchive(SAMPLE_ARCHIVE, "", { statusGroup: "waiting" }).map((h) => h.row.id),
    ["9042633"],
  );
  // Stato int su FAQ
  assert.deepEqual(
    filterAndRankArchive(SAMPLE_ARCHIVE, "", { source: "faq", statusGroup: "int" }).map((h) => h.row.id),
    ["FAQ42"],
  );

  // Periodo (confini di giornata locali, indipendenti dal fuso orario)
  const in2026 = filterAndRankArchive(SAMPLE_ARCHIVE, "", { dateFrom: "2026-03-10", dateTo: "2026-04-01", sort: "date", dir: "ASC" });
  assert.deepEqual(in2026.map((h) => h.row.id), ["12044583Z", "KB991"]);

  // allowEmpty default = false vs true
  assert.equal(filterAndRankArchive(SAMPLE_ARCHIVE, "").length, 0);
  const allBySaved = filterAndRankArchive(SAMPLE_ARCHIVE, "", { allowEmpty: true, sort: "savedAt", dir: "DESC" });
  assert.equal(allBySaved.length, 5);
  assert.equal(allBySaved[0].row.id, "FAQ42");

  const f = emptyArchiveFilters();
  assert.equal(hasArchiveFilter(f), false);
  assert.equal(hasArchiveFilter({ ...f, source: "touch" }), true);
});

test("note personali ed etichette locali: normalizzazione, conteggio, ricerca in archivio e preferiti", () => {
  assert.deepEqual(normalizeTags("Caso guida, bug noto; caso guida,  Da   monitorare "), ["Caso guida", "bug noto", "Da monitorare"]);
  assert.equal(normalizeAnnotation("12044583Z", { note: "   ", tags: [] }), null);

  const ann1 = normalizeAnnotation("12044583Z", {
    note: "Verificare patch dicembre con cliente Rossi",
    tags: ["Caso guida", "Bug noto"],
    row: SAMPLE_ARCHIVE[0].row,
  });
  const ann2 = normalizeAnnotation("9042633", {
    note: "",
    tags: ["bug noto"],
    row: SAMPLE_ARCHIVE[1].row,
  });
  const annMap = new Map([[ann1.id, ann1], [ann2.id, ann2]]);

  const tagCounts = collectAnnotationTags(annMap);
  assert.equal(tagCounts[0].tag, "Bug noto");
  assert.equal(tagCounts[0].count, 2);
  assert.equal(tagCounts[1].tag, "Caso guida");
  assert.equal(tagCounts[1].count, 1);

  // Ricerca nell'archivio trova anche parole presenti solo nella nota personale
  const noteHit = filterAndRankArchive(SAMPLE_ARCHIVE, "patch dicembre", { annotations: annMap });
  assert.deepEqual(noteHit.map((h) => h.row.id), ["12044583Z"]);
  assert.match(noteHit[0].snippet, /patch dicembre/i);

  // Filtro per tag e solo con note nell'archivio
  assert.deepEqual(
    filterAndRankArchive(SAMPLE_ARCHIVE, "", { tag: "bug noto", annotations: annMap }).map((h) => h.row.id).sort(),
    ["12044583Z", "9042633"],
  );
  assert.deepEqual(
    filterAndRankArchive(SAMPLE_ARCHIVE, "", { onlyNotes: true, annotations: annMap }).map((h) => h.row.id),
    ["12044583Z"],
  );

  // Filtro Preferiti + elementi annotati non preferiti
  const favs = [{ id: "12044583Z", row: SAMPLE_ARCHIVE[0].row, at: 100 }];
  const onlyFav = filterAnnotatedList(favs, { tag: "Bug noto", includeAllAnnotated: false, annotations: annMap });
  assert.deepEqual(onlyFav.map((x) => x.id), ["12044583Z"]);

  const favAndTagged = filterAnnotatedList(favs, { tag: "Bug noto", includeAllAnnotated: true, annotations: annMap });
  assert.deepEqual(favAndTagged.map((x) => x.id).sort(), ["12044583Z", "9042633"]);

  const favByNote = filterAnnotatedList(favs, { query: "patch -inps", annotations: annMap });
  assert.deepEqual(favByNote.map((x) => x.id), ["12044583Z"]);
});

test("ricerche salvate multi-fonte: retrocompatibilità, upsert per fonte e ordinamento", () => {
  const legacy = [{ name: "Miei aperti", filters: { statuses: ["S1"] }, sort: { key: "date", dir: "DESC" } }];
  assert.equal(savedSourceOf(legacy[0]), "touch");
  assert.equal(savedSourceOf({ name: "Vecchia ricerca", source: "ar" }), "touch");

  const recSt = buildSavedRecord({ name: "Miei aperti", source: "storico", text: "", filters: { statoBase: "A" } });
  assert.equal(recSt.source, "storico");
  assert.equal(recSt.text, "");

  // Stesso nome su fonte diversa NON sovrascrive Touch
  let list = upsertSavedSearch(legacy, recSt);
  assert.equal(list.length, 2);

  // Stesso nome sulla stessa fonte aggiorna in place
  const recSt2 = buildSavedRecord({ name: "miei aperti", source: "storico", text: "5123456", filters: { statoBase: "C" } });
  list = upsertSavedSearch(list, recSt2);
  assert.equal(list.length, 2);
  assert.equal(list[1].text, "5123456");

  const recKb = buildSavedRecord({ name: "Tutte KB", source: "kb", text: "", filters: { statuses: ["1"] }, browseAll: true });
  assert.equal(recKb.browseAll, true);
  list = upsertSavedSearch(list, recKb);

  const recFaq = buildSavedRecord({ name: "FAQ Paghe", source: "faq", filters: { query: "ferie" }, sort: { key: "importance", dir: "DESC" } });
  assert.equal("text" in recFaq, false);
  list = upsertSavedSearch(list, recFaq);

  // orderSavedForSource mette prima i preset della fonte attiva conservando l'indice originale
  const orderedForKb = orderSavedForSource(list, "kb");
  assert.equal(orderedForKb[0].source, "kb");
  assert.equal(orderedForKb[0].index, 2);
  assert.equal(orderedForKb.length, 4);
});
