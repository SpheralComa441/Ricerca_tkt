// FAQ di HDA TOUCH (Faqs): filtri verificati (senza Categoria/Tags), ricerca combinata Domanda+Risposta, HTMLPreview e client.
import test from "node:test";
import assert from "node:assert/strict";
import {
  emptyFaqFilters,
  hasFaqFilter,
  faqRowId,
  isFaqId,
  faqLabel,
  faqStatusInfo,
  buildFaqConditions,
  makeFaqRowReader,
  buildFaqDoc,
  filterAndRankFaqs,
  makeFaq,
} from "../lib/faq.js";
import { formatTouchMsDate } from "../lib/kb.js";
import { parseHtmlPreviewResponse } from "../lib/hda.js";
import { sortByRelevance } from "../lib/relevance.js";

function rawFaqRow(over = {}) {
  return {
    c0: "Per riconoscere i dipendenti di prima assunzione e il recupero delle voci di Tesoreria su UniEmens con causale CF05 viene verificato il campo dedicato nella sezione Istituti TFR.",
    c1: "FAQ25574HR",
    c2: 1,
    c3: 2,
    c4: "Pubblicato",
    c5: "/Date(1791291870953)/",
    c6: 5779,
    c7: "Italiano",
    c8: "/Date(1791291870877)/",
    c9: "Riforma TFR/Previdenza Complementare ‘DIPENDENTI DI PRIMA ASSUNZIONE’: come vengono riconosciuti?",
    c10: null,
    c11: null,
    ...over,
  };
}

test("faq touch: ID, etichette e stati", () => {
  assert.equal(faqRowId(5757), "FAQ5757");
  assert.equal(isFaqId("FAQ5757"), true);
  assert.equal(isFaqId("KB5757"), false);
  assert.equal(isFaqId("11943797Z"), false);
  assert.equal(faqLabel({ id: "FAQ5779", faqId: "5779", code: "FAQ25574HR" }), "FAQ25574HR");
  assert.equal(faqLabel({ id: "FAQ5779", faqId: "5779", code: "" }), "FAQ#5779");
  assert.equal(faqStatusInfo(2, "Pubblicato").tone, "pub");
  assert.equal(faqStatusInfo(1, "Pubblicato internamente").tone, "int");
  assert.equal(faqStatusInfo(0, "Non Pubblicato").tone, "draft");
  assert.equal(faqStatusInfo("1", "", { byId: true }).tone, "pub");
  assert.equal(faqStatusInfo("2", "", { byId: true }).tone, "int");
  assert.equal(faqStatusInfo("3", "", { byId: true }).tone, "draft");
  assert.equal(faqStatusInfo("1", "Published", { byId: true }).tone, "pub");
  assert.equal(faqStatusInfo("2", "Published internally", { byId: true }).tone, "int");
  assert.equal(faqStatusInfo("3", "Not Published", { byId: true }).tone, "draft");
});

test("faq touch: buildFaqConditions rispetta esattamente gli HAR di HD Touch (senza Categoria/Tags)", () => {
  assert.equal(hasFaqFilter(emptyFaqFilters()), false);
  assert.deepEqual(buildFaqConditions(emptyFaqFilters()), []);

  const f = {
    ...emptyFaqFilters(),
    question: "riforma TFR",
    answer: "UniEmens",
    code: "FAQ25373HR",
    statuses: ["1", "2"],
    folders: [{ id: "2189", label: "HR › Paghe" }],
    catalogItems: [{ id: "6458", label: "Paghe Infinity" }],
    importance: "1",
    dateFrom: "2026-11-01",
    dateTo: "2026-11-27",
    statusDateFrom: "2026-11-18",
  };
  assert.equal(hasFaqFilter(f), true);
  const conds = buildFaqConditions(f);
  const qConds = conds.filter((c) => c.id === "filterQuestion");
  assert.deepEqual(qConds, [
    { property: "Question", value: "riforma", op: "in", id: "filterQuestion" },
    { property: "Question", value: "TFR", op: "in", id: "filterQuestion" },
  ]);
  const byId = Object.fromEntries(conds.map((c) => [c.id, c]));
  assert.deepEqual(byId.filterAnswer, { property: "Answer", value: "UniEmens", op: "in", id: "filterAnswer" });
  assert.deepEqual(byId.filterCode, { property: "Code", value: "FAQ25373HR", op: "in", id: "filterCode" });
  assert.deepEqual(byId.filterStatus, { property: "FaqStatusID", value: "1|2", op: "eq", id: "filterStatus" });
  assert.deepEqual(byId.filterCatalogFolderID, { property: "Relations.CatalogFolder.ID", value: "2189", op: "eq", id: "filterCatalogFolderID" });
  assert.deepEqual(byId.filterCatalogItemID, { property: "Relations.CatalogItem.ID", value: "6458", op: "eq", id: "filterCatalogItemID" });
  assert.deepEqual(byId.FAQImportance, { property: "FAQINDEX", value: 1, op: "ge", id: "FAQImportance" });
  assert.deepEqual(byId.DateFromFilter, { property: "FirstUpdate", value: formatTouchMsDate("2026-11-01", false), op: "gt", id: "DateFromFilter" });
  assert.deepEqual(byId.DateToFilter, { property: "FirstUpdate", value: formatTouchMsDate("2026-11-27", true), op: "le", id: "DateToFilter" });
  assert.deepEqual(byId.DateCambioStatoFilter, { property: "FAQDTST", value: formatTouchMsDate("2026-11-18", false), op: "gt", id: "DateCambioStatoFilter" });
});

test("faq touch: ricerca combinata Domanda+Risposta supporta più parole, singolare/plurale e attinenza", () => {
  const reader = makeFaqRowReader();
  const r1 = reader.read(rawFaqRow());
  const r2 = reader.read(rawFaqRow({
    c6: 5857,
    c1: "FAQ25598HR",
    c9: "File SEPA HVB Unicredit Group adeguamento pain",
    c0: "Il tracciato SEPA è stato aggiornato per il gruppo di addebito.",
    c5: "/Date(1794909415947)/",
  }));
  const r3 = reader.read(rawFaqRow({
    c6: 5856,
    c1: "FAQ25580HR",
    c9: "Previdenza complementare in periodo di prova",
    c0: "Per il dipendente in prova i contributi previdenziali non vengono versati, il TFR sì.",
    c5: "/Date(1794908953070)/",
  }));

  // Singolare/plurale: "dipendente" trova "dipendenti", e una parola in Domanda ("riforma") + una in Risposta ("causale")
  const hit = filterAndRankFaqs([r1, r2, r3], "riforma dipendente causale");
  assert.deepEqual(hit.map((r) => r.faqId), ["5779"]);

  // Attinenza: parole vicine nella risposta salgono sopra
  const tfr = filterAndRankFaqs([r1, r2, r3], "TFR previdenza");
  assert.equal(tfr.length, 2);
  assert.ok(!tfr.some((r) => r.faqId === "5857"));
});

test("faq touch: HTMLPreview con HTML escapato (&lt;p&gt;) e client makeFaq con Projection per risposte lunghe", async () => {
  const rawPreview = 'Ext.ComponentManager.onAvailable("x",function(){Portal.x.add({bin:[{"ConfigurationHolder":true,"HTMLPreviewConfig":"{\\"data\\":{\\"Question\\":\\"Domanda completa?\\",\\"Data\\":{\\"Attachments\\":null},\\"AnswerHTML\\":\\"&lt;p&gt;Risposta &lt;b&gt;Fonchim&lt;/b&gt; completa.&lt;/p&gt;\\"},\\"htmlContents\\":[\\"AnswerHTML\\"]}"}]});});';
  const parsed = parseHtmlPreviewResponse(rawPreview);
  const reader = makeFaqRowReader();
  const row = reader.read(rawFaqRow({ c3: 1, c4: "Pubblicato internamente" }));
  const doc = buildFaqDoc({ row, preview: parsed, attachments: [] });
  assert.equal(doc.complete, true);
  assert.equal(doc.timeline.length, 2);
  assert.equal(doc.timeline[0].kind, "question");
  assert.equal(doc.timeline[1].kind, "doc");
  assert.match(doc.timeline[1].html, /<b>Fonchim<\/b>/);
  assert.match(doc.notes[0], /visibilità interna/);

  // Test ricerca su risposta troncata a 500 caratteri: Projection recupera il resto del testo!
  const longStart = "A".repeat(495);
  const fakeHda = {
    async listData() {
      return { rows: [rawFaqRow({ c6: 7001, c0: longStart, c9: "Adeguamento fondi pensione" })], total: 1 };
    },
    async projection(entity) {
      assert.equal(entity, "Faq");
      return [{ ID: "7001", Answer: longStart + " parola chiave Cometa nascosta oltre i 500 caratteri" }];
    },
    async htmlPreview() { return parsed; },
    async listEntityAttachments() { return []; },
  };
  const faq = makeFaq({ hda: fakeHda });
  const res = await faq.search({ filters: { ...emptyFaqFilters(), query: "fondi Cometa" } });
  assert.equal(res.rows.length, 1);
  assert.equal(res.rows[0].faqId, "7001");
});

test("faq touch: cache del pool in memoria scaldata dal caricamento iniziale e aggiornata con force: true", async () => {
  let listCalls = 0;
  const rowsData = [
    rawFaqRow({ c6: 8001, c1: "FAQ8001", c9: "Calcolo TFR prima assunzione", c0: "Dettaglio istituti TFR" }),
    rawFaqRow({ c6: 8002, c1: "FAQ8002", c9: "Tracciato SEPA Unicredit", c0: "Adeguamento file pain SEPA" }),
  ];
  const fakeHda = {
    async listData() {
      listCalls++;
      return { rows: rowsData, total: rowsData.length };
    },
    async projection() { return []; },
  };
  const faq = makeFaq({ hda: fakeHda });

  // Caricamento iniziale completo (senza query): 1 richiesta che scalda la cache del pool
  const init = await faq.search({ filters: emptyFaqFilters(), limit: 200 });
  assert.equal(init.rows.length, 2);
  assert.equal(listCalls, 1);

  // Due ricerche combinate con parole diverse: 0 nuove chiamate ListData/Faqs
  const r1 = await faq.search({ filters: { ...emptyFaqFilters(), query: "TFR" } });
  assert.deepEqual(r1.rows.map((r) => r.faqId), ["8001"]);
  const r2 = await faq.search({ filters: { ...emptyFaqFilters(), query: "SEPA" } });
  assert.deepEqual(r2.rows.map((r) => r.faqId), ["8002"]);
  assert.equal(listCalls, 1, "le ricerche combinate riusano il pool in cache");

  // force: true (pulsante Aggiorna) rilegge sempre dal portale
  const r3 = await faq.search({ filters: { ...emptyFaqFilters(), query: "SEPA" }, force: true });
  assert.deepEqual(r3.rows.map((r) => r.faqId), ["8002"]);
  assert.equal(listCalls, 2, "force: true forza la rilettura dal portale");
});

// --- Portale finto per le FAQ: l'elenco taglia la risposta a 500 caratteri, il server filtra Answer/Question
// sul testo completo (LIKE), Projection restituisce la risposta intera. Le FAQ sono in ordine di data decrescente.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function faqDb(items) {
  const now = Date.UTC(2026, 10, 27);
  const rows = items.map((it, i) => ({
    full: it.answer,
    question: it.question,
    raw: rawFaqRow({ c6: it.id, c1: `FAQ${it.id}`, c9: it.question, c0: String(it.answer).slice(0, 500), c5: `/Date(${now - i * 864e5})/` }),
  }));
  const calls = { list: [], projection: 0 };
  const like = (txt, v) => String(txt).toLowerCase().includes(String(v).toLowerCase());
  return {
    calls,
    rows,
    async listData(col, { conditions = [], start = 0, limit = 50 } = {}) {
      assert.equal(col, "Faqs");
      calls.list.push({ conditions, start, limit });
      const hit = rows.filter((r) => conditions.every((c) => (c.property === "Answer" ? like(r.full, c.value) : c.property === "Question" ? like(r.question, c.value) : true)));
      return { rows: hit.slice(start, start + limit).map((r) => r.raw), total: hit.length };
    },
    projectionRows(conds) {
      const ids = String(conds[0].value).split("|");
      return rows.filter((r) => ids.includes(String(r.raw.c6))).map((r) => ({ ID: String(r.raw.c6), Answer: r.full }));
    },
  };
}

const LONG_HEAD = "Testo introduttivo della risposta. ".repeat(15); // 525 caratteri: la parola dopo si vede solo con il testo completo

test("faq touch: risposta troncata in HTML o con tanti a capo → si rilegge comunque con Projection (lunghezza grezza)", async () => {
  // HTML: 500 caratteri grezzi, ma il testo pulito è molto più corto di 480
  const html = "<p><b>Vedi</b> sotto</p>".repeat(40).slice(0, 500);
  // righe brevi con CRLF: dopo cleanText restano meno di 480 caratteri
  let crlf = "";
  while (crlf.length < 500) crlf += "- voce\r\n\r\n\r\n";
  crlf = crlf.slice(0, 500);
  const reader = makeFaqRowReader();
  for (const raw of [html, crlf]) {
    const row = reader.read(rawFaqRow({ c6: 7001, c0: raw, c9: "Adeguamento fondi pensione" }));
    assert.equal(row.answerRawLen, 500);
    assert.ok(row.problem.length < 480, "il testo pulito è più corto della soglia");
    let projCalls = 0;
    const fakeHda = {
      async listData() { return { rows: [rawFaqRow({ c6: 7001, c0: raw, c9: "Adeguamento fondi pensione" })], total: 1 }; },
      async projection(entity, conds) {
        projCalls++;
        assert.equal(conds[0].value, "7001");
        return [{ ID: "7001", Answer: raw + " e poi il fondo Cometa oltre i 500 caratteri" }];
      },
    };
    const res = await makeFaq({ hda: fakeHda }).search({ filters: { ...emptyFaqFilters(), query: "fondi Cometa" } });
    assert.equal(projCalls, 1);
    assert.deepEqual(res.rows.map((r) => r.faqId), ["7001"]);
  }
});

test("faq touch: Domanda/Risposta separate con «Attinenza» sono ordinate per attinenza, senza togliere righe", async () => {
  const now = Date.UTC(2026, 10, 27);
  const mk = (id, q, a, ageDays) => rawFaqRow({ c0: a, c1: "FAQ" + id, c5: `/Date(${now - ageDays * 864e5})/`, c6: id, c9: q });
  const rows = [
    mk(1, "Note varie sul cedolino", "riforma citata di passaggio ... tfr", 1),
    mk(2, "Altro argomento", "testo riforma e poi TFR", 2),
    mk(3, "Riforma TFR: dipendenti di prima assunzione", "dettagli", 30),
    mk(4, "Nessuna delle parole", "trovata dal server oltre i 500 caratteri", 3),
  ];
  const fakeHda = { async listData() { return { rows, total: rows.length }; } };
  const faq = makeFaq({ hda: fakeHda });
  const rel = await faq.search({ filters: { ...emptyFaqFilters(), question: "riforma TFR" }, sort: { key: "relevance", dir: "DESC" } });
  const byDate = await faq.search({ filters: { ...emptyFaqFilters(), question: "riforma TFR" }, sort: { key: "date", dir: "DESC" } });
  assert.deepEqual(byDate.rows.map((r) => r.faqId), ["1", "2", "3", "4"], "con «Data» resta l'ordine di Touch");
  assert.equal(rel.rows.length, 4, "nessuna riga tolta: il filtro lo ha già fatto Touch");
  assert.deepEqual(rel.rows.map((r) => r.faqId), sortByRelevance(byDate.rows, "riforma TFR").map((r) => r.faqId));
  assert.notDeepEqual(rel.rows.map((r) => r.faqId), byDate.rows.map((r) => r.faqId));
  assert.equal(rel.rows[0].faqId, "2");
});

test("faq touch: elenco senza parole oltre la prima pagina piena (fino a 600), nessuna richiesta in più con meno FAQ", async () => {
  const items = (n) => Array.from({ length: n }, (_, i) => ({ id: 9000 + i, question: `Domanda ${i}`, answer: `Risposta ${i}` }));

  // 168 FAQ: una sola richiesta, come prima
  const small = faqDb(items(168));
  const r168 = await makeFaq({ hda: small }).search({ filters: emptyFaqFilters(), limit: 200 });
  assert.equal(r168.rows.length, 168);
  assert.equal(small.calls.list.length, 1);

  // 230 FAQ: la prima pagina (200) è piena e Touch ne conta 230 → si legge la seconda, nello stesso ordine
  const big = faqDb(items(230));
  const r230 = await makeFaq({ hda: big }).search({ filters: emptyFaqFilters(), limit: 200 });
  assert.equal(r230.total, 230);
  assert.deepEqual(r230.rows.map((r) => r.faqId), big.rows.map((r) => String(r.raw.c6)));
  assert.deepEqual(big.calls.list.map((c) => [c.start, c.limit]), [[0, 200], [200, 200]]);

  // Oltre 600: ci si ferma a 600
  const huge = faqDb(items(700));
  const r700 = await makeFaq({ hda: huge }).search({ filters: emptyFaqFilters(), limit: 200 });
  assert.equal(r700.rows.length, 600);
  assert.equal(r700.total, 700);
  assert.equal(huge.calls.list.length, 3);

  // La seconda pagina non risponde: restano le prime 200 (come prima), senza errore
  const flaky = faqDb(items(230));
  const listData = flaky.listData;
  flaky.listData = async (col, opts) => {
    if (opts.start > 0) throw Object.assign(new Error("Il portale ha risposto 500"), { name: "HdaError" });
    return listData(col, opts);
  };
  const rFlaky = await makeFaq({ hda: flaky }).search({ filters: emptyFaqFilters(), limit: 200 });
  assert.equal(rFlaky.rows.length, 200);
  assert.equal(rFlaky.total, 230);

  // Pagina 2 richiesta esplicitamente: una sola pagina, come prima
  const paged = faqDb(items(230));
  const p2 = await makeFaq({ hda: paged }).search({ filters: emptyFaqFilters(), page: 2, limit: 200 });
  assert.equal(p2.rows.length, 30);
  assert.equal(paged.calls.list.length, 1);
});

test("faq touch: la Projection in corso è condivisa tra la ricerca annullata e quella successiva", async () => {
  const items = [
    { id: 7001, question: "Adeguamento fondi pensione", answer: LONG_HEAD + "Il fondo Cometa si aggiorna." },
    { id: 7002, question: "Calcolo TFR", answer: "Breve risposta sui fondi" },
  ];
  const db = faqDb(items);
  const signals = [];
  const fakeHda = {
    listData: db.listData,
    async projection(entity, conds, cols, limit, signal) {
      db.calls.projection++;
      signals.push(signal);
      await sleep(40);
      return db.projectionRows(conds);
    },
  };
  const faq = makeFaq({ hda: fakeHda });
  const ac1 = new AbortController();
  const p1 = faq.search({ filters: { ...emptyFaqFilters(), query: "fondi" }, signal: ac1.signal });
  setTimeout(() => ac1.abort(), 10);
  await assert.rejects(p1, { name: "AbortError" });
  const r2 = await faq.search({ filters: { ...emptyFaqFilters(), query: "fondi Cometa" }, signal: new AbortController().signal });
  assert.equal(db.calls.projection, 1, "una sola Projection: la seconda ricerca riusa quella già partita");
  assert.equal(signals[0], undefined, "la Projection condivisa non segue l'annullamento della singola ricerca");

  // Stesso risultato di una sola ricerca non annullata
  const db2 = faqDb(items);
  const ref = await makeFaq({ hda: { listData: db2.listData, async projection(e, conds) { return db2.projectionRows(conds); } } })
    .search({ filters: { ...emptyFaqFilters(), query: "fondi Cometa" } });
  assert.deepStrictEqual(r2.rows, ref.rows);
  assert.deepEqual(r2.rows.map((r) => r.faqId), ["7001"]);
});

test("faq touch: Aggiorna durante una Projection in corso → i dati vecchi non entrano nella mappa e si rifà la richiesta", async () => {
  let answer = LONG_HEAD + "Il fondo Cometa si aggiorna.";
  const items = [{ id: 7001, question: "Adeguamento fondi pensione", answer }];
  const db = faqDb(items);
  const fakeHda = {
    listData: db.listData,
    async projection(entity, conds) {
      const n = ++db.calls.projection;
      const rows = db.projectionRows(conds);
      await sleep(n === 1 ? 50 : 5);
      return rows;
    },
  };
  const faq = makeFaq({ hda: fakeHda });
  const ac1 = new AbortController();
  const p1 = faq.search({ filters: { ...emptyFaqFilters(), query: "fondi Cometa" }, signal: ac1.signal });
  await sleep(10);
  ac1.abort();
  await assert.rejects(p1, { name: "AbortError" });

  // Nel frattempo la FAQ è stata modificata su Touch e l'operatore preme Aggiorna
  db.rows[0].full = LONG_HEAD + "Il fondo Fonchim si aggiorna.";
  const r2 = await faq.search({ filters: { ...emptyFaqFilters(), query: "fondi Fonchim" }, force: true });
  assert.equal(db.calls.projection, 2, "dopo Aggiorna parte una Projection nuova");
  assert.deepEqual(r2.rows.map((r) => r.faqId), ["7001"]);

  await sleep(60); // la Projection vecchia arriva dopo: non deve sovrascrivere il testo nuovo
  const r3 = await faq.search({ filters: { ...emptyFaqFilters(), query: "fondi Cometa" } });
  assert.deepEqual(r3.rows.map((r) => r.faqId), [], "il testo vecchio («Cometa») non è entrato nella mappa");
  const r4 = await faq.search({ filters: { ...emptyFaqFilters(), query: "fondi Fonchim" } });
  assert.deepEqual(r4.rows.map((r) => r.faqId), ["7001"]);
  assert.equal(db.calls.projection, 2, "le risposte complete restano in memoria");
});

test("faq touch: Projection non disponibile → controllo server su Answer una parola alla volta; errore temporaneo → si riprova", async () => {
  const { HdaError } = await import("../lib/transport.js");
  const items = [
    // «fondi» solo nella Domanda, «Cometa» solo oltre i 500 caratteri della Risposta
    { id: 7001, question: "Adeguamento fondi pensione", answer: LONG_HEAD + "Il fondo Cometa si aggiorna." },
    // troncata ma senza «Cometa»: non deve entrare
    { id: 7003, question: "Fondi integrativi", answer: LONG_HEAD + "Nessun altro dettaglio." },
    // corta, con entrambe le parole nel testo visibile
    { id: 7002, question: "Fondi e Cometa", answer: "Breve risposta" },
  ];
  const run = async (errFor) => {
    const db = faqDb(items);
    let mode = errFor;
    const logs = [];
    const fakeHda = {
      listData: db.listData,
      async projection(entity, conds) {
        db.calls.projection++;
        const err = typeof mode === "function" ? mode() : mode;
        if (err) throw err;
        return db.projectionRows(conds);
      },
    };
    return { db, faq: makeFaq({ hda: fakeHda, log: (m) => logs.push(m) }), logs, setMode: (m) => (mode = m) };
  };
  const q = { ...emptyFaqFilters(), query: "fondi Cometa" };
  const answerReqs = (db) => db.calls.list.filter((c) => c.conditions.some((x) => x.property === "Answer"));

  // Rifiuto definitivo (il portale rifiuta la richiesta): controllo server, e non si riprova fino ad Aggiorna
  const refused = new HdaError("Il portale ha rifiutato la richiesta: Projection non consentita", { result: { code: "X" } });
  const a = await run(refused);
  const r1 = await a.faq.search({ filters: q });
  assert.deepEqual(r1.rows.map((r) => r.faqId).sort(), ["7001", "7002"]);
  const deep = answerReqs(a.db);
  assert.equal(deep.length, 2, "una richiesta per parola");
  assert.deepEqual(deep.map((c) => c.conditions.filter((x) => x.property === "Answer").map((x) => x.value)), [["fond"], ["comet"]]);
  const r1b = await a.faq.search({ filters: q });
  assert.deepEqual(r1b.rows.map((r) => r.faqId).sort(), ["7001", "7002"]);
  assert.equal(a.db.calls.projection, 1, "rifiutata: non si riprova a ogni ricerca");
  a.setMode(null);
  const r1c = await a.faq.search({ filters: q, force: true });
  assert.equal(a.db.calls.projection, 2, "Aggiorna riprova la Projection");
  assert.deepEqual(r1c.rows.map((r) => r.faqId).sort(), ["7001", "7002"]);
  assert.equal(r1c.rows.find((r) => r.faqId === "7001").fullAnswer.includes("Cometa"), true);

  // Errore temporaneo (collegamento del portale): controllo server per questa ricerca, Projection riprovata alla successiva
  const transient = new HdaError("HDA TOUCH ha risposto «timeout» anche dalla sua scheda", { infra: true });
  const b = await run(transient);
  const r2 = await b.faq.search({ filters: q });
  assert.deepEqual(r2.rows.map((r) => r.faqId).sort(), ["7001", "7002"]);
  assert.equal(answerReqs(b.db).length, 2);
  assert.ok(b.logs.some((m) => /riprovo alla prossima ricerca/.test(m)));
  b.setMode(null);
  const r2b = await b.faq.search({ filters: q });
  assert.equal(b.db.calls.projection, 2, "dopo un errore temporaneo la Projection si riprova");
  assert.deepEqual(r2b.rows.map((r) => r.faqId).sort(), ["7001", "7002"]);
  assert.equal(answerReqs(b.db).length, 2, "con la Projection riuscita non serve il controllo server");

  // Accesso scaduto: si propaga
  const { AuthError } = await import("../lib/transport.js");
  const c = await run(new AuthError());
  await assert.rejects(c.faq.search({ filters: q }), { name: "AuthError" });
});
