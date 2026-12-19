// Archivio locale: ricerca con gli estratti solo per i risultati tenuti, versione a tratti (filterAndRankArchiveAsync)
// con interruzione, lettura dell'indice condivisa tra chi la chiede insieme, ticket salvati durante la lettura,
// archivedMap che legge solo gli ID chiesti. Il motore precedente è copiato qui sotto come riferimento.

import { test } from "node:test";
import assert from "node:assert/strict";
import { norm } from "../lib/util.js";
import { listFilter, searchTerms, relevance, bestSnippet } from "../lib/relevance.js";
import {
  filterAndRankArchive,
  filterAndRankArchiveAsync,
  searchArchive,
  saveTicket,
  archivedMap,
  clearArchive,
  rowSourceOf,
  rowStatusGroup,
  reviveRow,
} from "../lib/store.js";

// ---------------------------------------------------------------- riferimento: filterAndRankArchive v5.5.5

const OLD = (() => {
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

  function filterAndRankArchive(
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

    const hits = [];
    for (const rec of records || []) {
      if (!rec) continue;
      const rawRow = rec.row || { id: rec.id };
      const src = rowSourceOf(rawRow, rec.id);
      if (source && src !== source) continue;

      if (statusGroup && rowStatusGroup(rawRow, rec.id) !== statusGroup) continue;

      const refDateMs = toMs(rawRow.date) || toMs(rec.savedAt);
      if (fromMs != null && (!refDateMs || refDateMs < fromMs)) continue;
      if (toMsBound != null && (!refDateMs || refDateMs > toMsBound)) continue;

      const ann = getAnn(annotations, rec.id);
      if (onlyNotes && !(ann && ann.note)) continue;
      if (tagNorm && !(ann && Array.isArray(ann.tags) && ann.tags.some((t) => norm(t) === tagNorm))) continue;

      const annText = ann ? `${ann.note || ""} ${(ann.tags || []).join(" ")}`.trim() : "";
      const baseText = rec.text || "";
      const haystack = annText ? `${baseText} ${annText}` : baseText;
      if (matcher && !matcher(haystack)) continue;

      const row = reviveRow(rawRow) || { id: rec.id };
      let score = 0;
      if (terms.length) {
        score = relevance({ subject: row.subject || "", problem: row.problem || "", solution: row.solution || "", fullText: haystack }, terms).score;
      }

      let snippet = "";
      if (terms.length) {
        const baseScore = baseText ? relevance({ fullText: baseText }, terms).score : 0;
        snippet = bestSnippet(baseScore > 0 ? baseText : annText || baseText, terms, 240);
      } else if (baseText) {
        snippet = baseText.slice(0, 220);
      }

      hits.push({
        row,
        snippet,
        savedAt: rec.savedAt || 0,
        lastChange: toMs(rawRow.lastChange) || toMs(rec.lastChange) || 0,
        dateMs: toMs(rawRow.date) || 0,
        score,
      });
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

    return hits.slice(0, limit).map(({ row, snippet, savedAt, score }) => ({ row, snippet, savedAt, score }));
  }

  return { filterAndRankArchive };
})();

// ---------------------------------------------------------------- archivio finto ma ripetibile

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = [
  "cedolino", "cedolini", "paga", "paghe", "premio", "premi", "inps", "errore", "500", "calcolo", "mensile", "banca", "banche",
  "detassazione", "trattenuta", "contributo", "perché", "città", "26.05.00", "f24/ep", "ferie", "permessi", "elaborazione",
];
const SOURCES = ["touch", "ar", "storico", "kb", "faq", ""];
const STATUS_IDS = ["S1", "S2", "S3", "S5", "S6", "Z4C", "", "XX"];

function genRecords(seed, n) {
  const r = rng(seed);
  const pick = (list) => list[Math.floor(r() * list.length)];
  const day = (k) => new Date(2025, 0, 1 + k, 10).getTime();
  const out = [];
  for (let i = 0; i < n; i++) {
    const src = pick(SOURCES);
    const id = src === "kb" ? "KB" + (100 + i) : src === "faq" ? "FAQ" + (100 + i) : i % 2 ? `${12000000 + i}Z` : String(9000000 + i);
    // date ripetute (pareggi di data) e a volte assenti; testo con "cedolino" quasi sempre (molti più di 500 risultati)
    const date = i % 11 === 0 ? null : day(Math.floor(r() * 40));
    const words = [];
    const nw = 3 + Math.floor(r() * (i % 25 === 0 ? 200 : 25));
    for (let k = 0; k < nw; k++) words.push(pick(WORDS));
    if (i % 8 !== 7) words.push("cedolino");
    const text = norm(`${id} ${words.join(i % 5 ? " " : "  ")}`);
    out.push({
      id,
      row: {
        id,
        ...(src && src !== "kb" && src !== "faq" ? { source: src } : {}),
        subject: i % 3 ? `${pick(WORDS)} ${pick(WORDS)}` : "Calcolo cedolini mensili",
        statusId: src === "kb" ? pick(["1", "3", "4"]) : src === "faq" ? pick(["1", "2", "3"]) : pick(STATUS_IDS),
        statusText: i % 7 === 0 ? "In attesa cliente" : "",
        ...(date != null ? { date } : {}),
        ...(i % 6 ? { lastChange: (date || day(5)) + (i % 3) * 3600e3 } : {}),
        ...(i % 10 === 0 ? { problem: "errore nel calcolo del premio" } : {}),
      },
      text,
      savedAt: day(40 + (i % 13)),
      lastChange: i % 6 ? (date || day(5)) + (i % 3) * 3600e3 : null,
    });
  }
  return out;
}

function genAnnotations(records) {
  const m = new Map();
  records.forEach((rec, i) => {
    if (i % 17 === 0) m.set(rec.id, { id: rec.id, note: "verificare la patch di dicembre", tags: ["bug noto"], updatedAt: 1 });
    else if (i % 23 === 0) m.set(rec.id, { id: rec.id, note: "", tags: ["urgente", "Cedolino"], updatedAt: 1 });
    else if (i % 29 === 0) m.set(rec.id, { id: rec.id, note: "zebra quarzo", tags: [], updatedAt: 1 });
  });
  return m;
}

const QUERIES = ["", "cedolino", "cedolini paghe", "cedolino -inps", '"errore 500"', "premio", "pag*", "calcolo cedolino", "patch dicembre", "zebra", "urgente", "inesistente"];
const OPTION_SETS = [
  {},
  { sort: "relevance" },
  { sort: "date", dir: "ASC" },
  { sort: "date", dir: "DESC" },
  { sort: "savedAt", dir: "DESC" },
  { sort: "lastChange", dir: "ASC" },
  { limit: 7 },
  { allowEmpty: true, sort: "savedAt" },
  { source: "touch" },
  { source: "kb", statusGroup: "pub" },
  { statusGroup: "waiting", sort: "date" },
  { dateFrom: "2025-01-10", dateTo: "2025-01-25" },
  { tag: "bug noto" },
  { onlyNotes: true },
];

// ogni ricerca con alcune combinazioni di opzioni (a rotazione), e ogni combinazione con "cedolino" (oltre 500 risultati)
function combos(annotations) {
  const out = [];
  QUERIES.forEach((q, k) => {
    for (let j = 0; j < 3; j++) out.push([q, { ...OPTION_SETS[(k * 3 + j) % OPTION_SETS.length], annotations }]);
  });
  for (const o of OPTION_SETS) out.push(["cedolino", { ...o, annotations }]);
  return out;
}

// ---------------------------------------------------------------- motore puro: uguale al riferimento

test("archivio: filterAndRankArchive uguale al riferimento (più di 500 risultati, pareggi, solo note, nessuna parola)", () => {
  const records = genRecords(3, 640);
  const annotations = genAnnotations(records);
  const many = OLD.filterAndRankArchive(records, "cedolino", { annotations, limit: 5000 });
  assert.ok(many.length > 500, "servono più di 500 risultati per provare il limite");
  for (const [q, o] of combos(annotations)) {
    assert.deepStrictEqual(filterAndRankArchive(records, q, o), OLD.filterAndRankArchive(records, q, o), `${JSON.stringify(q)} ${JSON.stringify({ ...o, annotations: undefined })}`);
  }
  // le note da sole: trovate solo grazie alla nota, l'estratto è la nota
  const zebra = filterAndRankArchive(records, "zebra", { annotations });
  assert.ok(zebra.length > 0 && zebra.every((h) => h.snippet.includes("zebra")));
  // elenco come iteratore (come Map.values() nell'app)
  const asMap = new Map(records.map((r) => [r.id, r]));
  assert.deepStrictEqual(filterAndRankArchive(asMap.values(), "cedolino", { annotations }), OLD.filterAndRankArchive(records, "cedolino", { annotations }));
});

test("archivio: filterAndRankArchiveAsync dà lo stesso risultato, anche a tratti minimi", async () => {
  const records = genRecords(5, 600);
  const annotations = genAnnotations(records);
  for (const [q, o] of combos(annotations)) {
    assert.deepStrictEqual(await filterAndRankArchiveAsync(records, q, o), OLD.filterAndRankArchive(records, q, o), `${JSON.stringify(q)}`);
  }
  for (const q of ["cedolino", "premio -inps", ""]) {
    const o = { annotations, allowEmpty: true };
    assert.deepStrictEqual(await filterAndRankArchiveAsync(records.slice(0, 120), q, o, { sliceMs: 0 }), OLD.filterAndRankArchive(records.slice(0, 120), q, o));
  }
});

test("archivio: shouldStop vero a metà → null; l'elenco è copiato all'inizio (salvataggi durante la ricerca)", async () => {
  const records = genRecords(9, 120);
  let checks = 0;
  const stopped = await filterAndRankArchiveAsync(records, "cedolino", {}, { sliceMs: 0, shouldStop: () => ++checks > 5 });
  assert.equal(stopped, null);
  assert.equal(checks, 6, "si ferma al primo controllo che dice di smettere");
  assert.equal(await filterAndRankArchiveAsync(records, "cedolino", {}, { shouldStop: () => true }), null, "già superata prima di iniziare");
  // nessuna interruzione: risultato completo
  assert.deepStrictEqual(await filterAndRankArchiveAsync(records, "cedolino", {}, { sliceMs: 0, shouldStop: () => false }), OLD.filterAndRankArchive(records, "cedolino", {}));

  // un ticket salvato mentre la ricerca è in corso non cambia i record in esame
  const map = new Map(records.map((r) => [r.id, r]));
  const expected = OLD.filterAndRankArchive([...map.values()], "cedolino", {});
  const p = filterAndRankArchiveAsync(map.values(), "cedolino", {}, { sliceMs: 0 });
  await new Promise((r) => setTimeout(r, 0));
  map.set("NUOVO1", { id: "NUOVO1", row: { id: "NUOVO1", subject: "cedolino" }, text: "cedolino cedolino", savedAt: 1 });
  map.set(records[records.length - 1].id, { ...records[records.length - 1], text: "cedolino sostituito" });
  assert.deepStrictEqual(await p, expected);
});

// ---------------------------------------------------------------- IndexedDB finto (solo quello che usa store.js)
// Le letture vedono i dati già confermati quando la richiesta parte; le scritture si confermano alla fine della
// loro transazione. Così si può riprodurre un salvataggio che finisce mentre una lettura lenta è ancora in corso.

function makeFakeIdb() {
  const stores = new Map();
  const stats = { getAll: 0, get: 0, put: 0 };
  const opts = { getAllDelay: 0 };
  const later = (fn, ms = 0) => setTimeout(fn, ms);
  const validKey = (k) => typeof k === "string" || (typeof k === "number" && !Number.isNaN(k));
  function transaction() {
    const t = { oncomplete: null, onerror: null, onabort: null, error: null };
    const writes = [];
    let pending = 0;
    let done = false;
    const finish = () => {
      if (done || pending) return;
      done = true;
      later(() => {
        for (const w of writes) w();
        if (t.oncomplete) t.oncomplete();
      });
    };
    const request = (read, delay = 0) => {
      const r = { onsuccess: null, onerror: null, result: undefined, error: null };
      pending++;
      const value = read();
      later(() => {
        r.result = value;
        if (r.onsuccess) r.onsuccess({ target: r });
        pending--;
        finish();
      }, delay);
      return r;
    };
    t.objectStore = (name) => {
      const st = stores.get(name);
      return {
        getAll: () => (stats.getAll++, request(() => [...st.data.values()].map((v) => structuredClone(v)), opts.getAllDelay)),
        get: (k) => {
          if (!validKey(k)) throw new Error("DataError: The parameter is not a valid key.");
          stats.get++;
          return request(() => (st.data.has(k) ? structuredClone(st.data.get(k)) : undefined));
        },
        put: (v) => {
          stats.put++;
          const c = structuredClone(v);
          writes.push(() => st.data.set(c[st.keyPath], c));
          return request(() => c[st.keyPath]);
        },
        delete: (k) => (writes.push(() => st.data.delete(k)), request(() => undefined)),
        clear: () => (writes.push(() => st.data.clear()), request(() => undefined)),
        count: () => request(() => st.data.size),
      };
    };
    later(finish);
    return t;
  }
  const db = {
    objectStoreNames: { contains: (n) => stores.has(n) },
    createObjectStore: (n, { keyPath }) => (stores.set(n, { keyPath, data: new Map() }), { createIndex() {} }),
    transaction,
  };
  const indexedDB = {
    open() {
      const req = { result: null, transaction: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      later(() => {
        req.result = db;
        if (!stores.size && req.onupgradeneeded) req.onupgradeneeded({ oldVersion: 0 });
        if (req.onsuccess) req.onsuccess();
      });
      return req;
    },
  };
  return { indexedDB, stores, stats, opts };
}

const fake = makeFakeIdb();
globalThis.indexedDB = fake.indexedDB;
const indexRecords = () => [...fake.stores.get("index").data.values()];
const resetStats = () => Object.assign(fake.stats, { getAll: 0, get: 0, put: 0 });

let seq = 0;
function fullTicket(subject, body) {
  const id = String(9100000 + ++seq);
  return {
    id,
    row: { id, subject, statusId: "S2", date: new Date(2026, 2, seq % 28 + 1), lastChange: new Date(2026, 3, seq % 28 + 1) },
    attachments: [],
    timeline: [{ kind: "request", text: body, date: new Date(2026, 2, 1) }],
  };
}

test("archivio (IndexedDB finto): letture dell'indice insieme → una sola getAll; poi l'indice resta in memoria", async () => {
  await clearArchive();
  for (let i = 0; i < 6; i++) await saveTicket(fullTicket(`Cedolino ${i}`, i % 2 ? "errore calcolo cedolino inps" : "paghe di marzo"));
  resetStats();
  const [a, b] = await Promise.all([searchArchive("cedolino"), searchArchive("cedolino -inps", { sort: "date" })]);
  assert.equal(fake.stats.getAll, 1, "chi chiede insieme aspetta la stessa lettura");
  assert.deepStrictEqual(a, OLD.filterAndRankArchive(indexRecords(), "cedolino", {}));
  assert.deepStrictEqual(b, OLD.filterAndRankArchive(indexRecords(), "cedolino -inps", { sort: "date" }));
  assert.ok(a.length === 6 && b.length === 3);
  await searchArchive("paghe");
  assert.equal(fake.stats.getAll, 1, "indice in memoria");
  assert.equal(await searchArchive("cedolino", { shouldStop: () => true }), null);
  assert.deepStrictEqual(await searchArchive("cedolino", { shouldStop: () => false }), a);
});

test("archivio (IndexedDB finto): un ticket salvato mentre l'indice si sta leggendo non manca dall'indice in memoria", async () => {
  await clearArchive();
  await saveTicket(fullTicket("Cedolino vecchio", "cedolino di gennaio"));
  fake.opts.getAllDelay = 40;
  const pending = searchArchive("cedolino");
  const fresh = await saveTicket(fullTicket("Cedolino nuovo", "cedolino appena letto"));
  const first = await pending;
  fake.opts.getAllDelay = 0;
  resetStats();
  const second = await searchArchive("cedolino");
  assert.equal(fake.stats.getAll, 0, "indice ancora in memoria");
  assert.ok(second.some((h) => h.row.id === fresh.id), "il ticket salvato durante la lettura c'è");
  assert.ok(first.some((h) => h.row.id === fresh.id));
  assert.deepStrictEqual(second, OLD.filterAndRankArchive(indexRecords(), "cedolino", {}));
});

test("archivio (IndexedDB finto): archivio svuotato durante la lettura → la lettura vecchia non resta in memoria", async () => {
  await clearArchive();
  await saveTicket(fullTicket("Cedolino da cancellare", "cedolino"));
  fake.opts.getAllDelay = 40;
  const pending = searchArchive("cedolino");
  await clearArchive();
  fake.opts.getAllDelay = 0;
  const right = searchArchive("cedolino"); // chiesta subito dopo, con la lettura vecchia ancora in corso
  assert.equal((await pending).length, 1, "chi aveva chiesto prima riceve la lettura fatta");
  assert.deepStrictEqual(await right, [], "chi chiede dopo lo svuotamento non riceve la lettura vecchia");
  assert.deepStrictEqual(await searchArchive("cedolino"), [], "e la lettura vecchia non resta in memoria");
});

test("archivio (IndexedDB finto): archivedMap senza indice in memoria legge solo gli ID chiesti", async () => {
  await clearArchive();
  const t1 = await saveTicket(fullTicket("Primo", "uno"));
  await saveTicket(fullTicket("Secondo", "due"));
  const t3 = await saveTicket(fullTicket("Terzo", "tre"));
  resetStats();
  const m = await archivedMap([t1.id, t3.id, "assente", undefined, null, 5, t1.id]);
  assert.equal(fake.stats.getAll, 0, "niente lettura di tutto l'indice");
  assert.equal(fake.stats.get, 5, "una get per ogni ID valido (anche ripetuto)");
  assert.deepStrictEqual([...m.keys()], [t1.id, t3.id]);
  assert.deepStrictEqual(m.get(t1.id), { savedAt: t1.savedAt, lastChange: t1.lastChange });
  assert.deepStrictEqual(m.get(t3.id), { savedAt: t3.savedAt, lastChange: t3.lastChange });
  assert.deepStrictEqual(await archivedMap([]), new Map());
  // con l'indice in memoria si usa quello (stesso risultato)
  await searchArchive("uno");
  resetStats();
  assert.deepStrictEqual(await archivedMap([t1.id, t3.id, "assente", undefined]), m);
  assert.equal(fake.stats.get + fake.stats.getAll, 0);
});
