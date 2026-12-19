// Scorciatoie di lib/relevance.js (radice solo sulle parole che iniziano con la radice, includes() prima delle parole,
// parole calcolate solo se servono, minuscole ASCII in bestSnippet, testo preparato per il filtro dell'elenco):
// i risultati devono restare identici a quelli dell'implementazione precedente, copiata qui sotto come riferimento.

import { test } from "node:test";
import assert from "node:assert/strict";
import { norm, tokens } from "../lib/util.js";
import * as R from "../lib/relevance.js";

// ---------------------------------------------------------------- riferimento: relevance.js v5.5.5 (prima delle scorciatoie)

const OLD = (() => {
  function stem(word) {
    const w = String(word || "");
    if (w.length < 4 || /[^a-z]/.test(w)) return w;
    let s = w;
    if (/io$/.test(s)) s = s.slice(0, -2);
    else if (/[aeio]$/.test(s)) s = s.slice(0, -1);
    if (/[cg]h$/.test(s)) s = s.slice(0, -1);
    return s.length >= 3 ? s : w;
  }

  const WORD_RE = /[a-z0-9]+/g;

  /** Testo → parole normalizzate con la loro posizione. */
  function wordsOf(text) {
    const out = [];
    for (const m of norm(text).matchAll(WORD_RE)) out.push(m[0]);
    return out;
  }

  /**
   * Parole cercate → termini: { text, phrase, stem }. Una "frase tra virgolette" resta intera.
   * Le parole che iniziano con "-" non sono termini da cercare (servono solo al filtro dell'elenco).
   */
  function searchTerms(q) {
    // «parola*» (asterisco scritto dall'operatore): vale per tutte le parole che iniziano così, senza togliere desinenze
    const raw = Array.isArray(q) ? q.map(String) : [...String(q || "").matchAll(/"([^"]+)"|(\S+)/g)].map((m) => (m[1] != null ? m[1] : m[2]));
    const out = [];
    for (const r of raw) {
      const t = norm(r.replace(/\*/g, ""));
      if (!t || t.startsWith("-")) continue;
      // "phrase": frasi tra virgolette e parole con segni (26.05.00, f24/ep): si cercano così come sono scritte
      const phrase = /[^a-z0-9]/.test(t);
      const prefix = !phrase && /\*\s*$/.test(r);
      out.push({ text: t, phrase, stem: phrase || prefix ? t : stem(t), prefix });
    }
    return out;
  }

  /**
   * Come un termine compare in un testo: 1 parola esatta, 0.8 variante (stessa radice), 0.5 dentro una parola più lunga,
   * 0 assente. `words` sono le parole del testo, `plain` il testo normalizzato.
   */
  function matchKind(term, words, plain) {
    if (term.phrase) return plain.includes(term.text) ? 1 : 0;
    let best = 0;
    for (const w of words) {
      if (w === term.text) return 1;
      if (term.prefix && best < 0.9 && w.startsWith(term.text)) best = 0.9;
      else if (best < 0.8 && term.stem.length >= 3 && stem(w) === term.stem) best = 0.8;
      // la parola comincia con la radice («centrale» per «centro»): è quello che trova la ricerca con l'asterisco
      else if (best < 0.6 && term.stem.length >= 4 && w.startsWith(term.stem)) best = 0.6;
      else if (best < 0.5 && w.includes(term.text)) best = 0.5;
    }
    return best;
  }

  /** Vero se la parola del testo `w` vale per il termine (esatta, variante o che la contiene). */
  function wordMatches(term, w) {
    return w === term.text || w.includes(term.text) || (term.stem.length >= 3 && stem(w) === term.stem) || (term.stem.length >= 4 && w.startsWith(term.stem));
  }

  /**
   * Vero se TUTTE le parole compaiono nel testo, contando anche le varianti della parola (plurale/singolare).
   * È più largo di un confronto lettera per lettera: "premio" trova anche "premi".
   */
  function matchesAllTerms(haystack, qOrWords) {
    const terms = searchTerms(qOrWords);
    if (!terms.length) return true;
    const plain = norm(haystack);
    let words = null;
    return terms.every((t) => {
      if (plain.includes(t.text)) return true;
      if (t.phrase) return false;
      words = words || wordsOf(plain);
      return matchKind(t, words, plain) > 0;
    });
  }

  /** Posizioni (indice di parola) in cui un termine compare. Una frase vale dove comincia, parola per parola. */
  function positionsOf(term, words) {
    const out = [];
    if (!term.phrase) {
      for (let i = 0; i < words.length; i++) if (wordMatches(term, words[i])) out.push(i);
      return out;
    }
    const pw = term.text.match(WORD_RE) || [];
    if (!pw.length) return out;
    for (let i = 0; i + pw.length <= words.length; i++) {
      let ok = true;
      for (let k = 0; k < pw.length; k++) if (words[i + k] !== pw[k]) { ok = false; break; }
      if (ok) out.push(i);
    }
    return out;
  }

  /** Il tratto di testo più corto (in parole) che contiene tutti i termini. `pos` = posizioni per termine, tutte non vuote. */
  function smallestWindow(pos) {
    if (pos.length === 1) return 1;
    const ev = [];
    pos.forEach((list, k) => list.forEach((at) => ev.push([at, k])));
    ev.sort((x, y) => x[0] - y[0]);
    const have = new Array(pos.length).fill(0);
    let missing = pos.length;
    let best = Infinity;
    let left = 0;
    for (let right = 0; right < ev.length; right++) {
      if (have[ev[right][1]]++ === 0) missing--;
      while (!missing) {
        best = Math.min(best, ev[right][0] - ev[left][0] + 1);
        if (--have[ev[left][1]] === 0) missing++;
        left++;
      }
    }
    return best;
  }

  /** Vero se i termini compaiono uno dopo l'altro, nell'ordine scritto. */
  function inOrder(pos) {
    if (pos.length < 2) return false;
    const sets = pos.map((l) => new Set(l));
    return pos[0].some((at) => sets.every((set, k) => set.has(at + k)));
  }

  /** Come le parole cercate compaiono in un pezzo di testo. */
  function analyse(text, terms) {
    // la richiesta di Touch può essere HTML: i tag non sono parole
    const plain = norm(/<\w/.test(text) ? String(text).replace(/<[^>]+>/g, " ") : text);
    const words = wordsOf(plain);
    const pos = terms.map((t) => positionsOf(t, words));
    const hits = pos.map((l) => l.length > 0);
    const found = hits.filter(Boolean).length;
    const all = found === terms.length;
    let kind = 0;
    terms.forEach((t, k) => { if (hits[k]) kind += matchKind(t, words, plain) || 0.5; });
    return {
      hits,
      found,
      window: all ? smallestWindow(pos) : Infinity,
      ordered: all && inOrder(pos),
      kind: found ? kind / found : 0, // 1 = parole esatte, meno = varianti
      count: pos.reduce((n, l) => n + l.length, 0),
    };
  }

  /** Più pezzi di testo (richiesta, messaggi) visti come uno solo: le parole sono «vicine» se lo sono dentro un pezzo. */
  function mergeParts(parts, n) {
    const out = { hits: new Array(n).fill(false), found: 0, window: Infinity, ordered: false, kind: 0, count: 0 };
    for (const p of parts) {
      p.hits.forEach((h, k) => { if (h) out.hits[k] = true; });
      out.window = Math.min(out.window, p.window);
      out.ordered = out.ordered || p.ordered;
      out.kind = Math.max(out.kind, p.kind);
      out.count += p.count;
    }
    out.found = out.hits.filter(Boolean).length;
    return out;
  }

  /** Quante parole di distanza valgono ancora come «vicine» per n parole cercate (2 parole: entro 6; 3: entro 8). */
  const nearSpan = (n) => (n <= 1 ? 1 : n * 2 + 2);

  /**
   * Fasce di attinenza, dalla più alta. L'ordine è quello scelto dagli operatori: il testo dei messaggi conta più
   * dell'oggetto, e avere tutte le parole vicine conta più di tutto.
   */
  const TIERS = {
    ALL_NEAR_TEXT: 8, // tutte le parole vicine nel testo
    ALL_NEAR_SUBJECT: 7, // tutte le parole vicine nell'oggetto
    ALL_TEXT: 6, // tutte nel testo, ma lontane tra loro
    ALL_SUBJECT: 5, // tutte nell'oggetto, ma lontane tra loro
    ALL_SPLIT: 4, // tutte, divise tra oggetto e testo
    SOME_TEXT: 3, // alcune parole, solo nel testo
    SOME_BOTH: 2, // alcune parole, nell'oggetto e nel testo
    SOME_SUBJECT: 1, // alcune parole, solo nell'oggetto
    NONE: 0,
  };

  /**
   * Attinenza di un ticket: { tier, score }. `score` = fascia × 1000 + dettaglio (0-999), così la fascia decide sempre
   * e il dettaglio ordina dentro la fascia (parole più strette, in ordine, esatte, più parole trovate).
   * Campi letti: subject (oggetto); il testo è problem (richiesta o estratto), solution (soluzione, in Touch) e
   * fullText (messaggi, nel Vecchio Cruscotto).
   */
  function relevance(row, termsOrQuery) {
    const terms = Array.isArray(termsOrQuery) && termsOrQuery.length && typeof termsOrQuery[0] === "object" ? termsOrQuery : searchTerms(termsOrQuery);
    if (!row || !terms.length) return { tier: 0, score: 0 };
    const n = terms.length;
    const subjNorm = norm(row.subject);
    // Il testo completo del Vecchio Cruscotto è fatto dei messaggi separati da due spazi: ogni messaggio è un pezzo
    // (le parole sono «vicine» solo dentro lo stesso messaggio). Il pezzo che ripete l'oggetto non è «testo».
    const messages = row.fullText ? String(row.fullText).split(/ {2,}/).filter((m) => m.trim() && norm(m) !== subjNorm) : [];
    const S = analyse(row.subject || "", terms);
    const T = mergeParts([row.problem, row.solution, ...messages].filter(Boolean).map((t) => analyse(t, terms)), n);
    const union = S.hits.filter((h, k) => h || T.hits[k]).length;
    if (!union) return { tier: 0, score: 0 };

    const span = nearSpan(n);
    const allT = T.found === n;
    const allS = S.found === n;
    let tier;
    if (allT && T.window <= span) tier = TIERS.ALL_NEAR_TEXT;
    else if (allS && S.window <= span) tier = TIERS.ALL_NEAR_SUBJECT;
    else if (allT) tier = TIERS.ALL_TEXT;
    else if (allS) tier = TIERS.ALL_SUBJECT;
    else if (union === n) tier = TIERS.ALL_SPLIT;
    else if (T.found && !S.found) tier = TIERS.SOME_TEXT;
    else if (T.found && S.found) tier = TIERS.SOME_BOTH;
    else tier = TIERS.SOME_SUBJECT;

    // dettaglio dentro la fascia
    const main = tier === TIERS.ALL_NEAR_SUBJECT || tier === TIERS.ALL_SUBJECT || tier === TIERS.SOME_SUBJECT ? S : T;
    const other = main === S ? T : S;
    let fine = 0;
    if (tier >= TIERS.ALL_SUBJECT) {
      fine += (n / main.window) * 400; // più strette sono le parole, meglio è
      if (main.ordered) fine += 150; // la frase così com'è scritta
      if (other.found === n) fine += other.window <= span ? 200 : 120; // tutte anche nell'altro campo
    } else {
      fine += (union / n) * 450; // più parole trovate, meglio è
      fine += (T.found / n) * 100;
    }
    fine += Math.max(main.kind, 0) * 150; // parole esatte più delle varianti
    fine += Math.min(T.count, 10) * 5; // qualche ripetizione nel testo conta poco
    return { tier, score: tier * 1000 + Math.min(Math.round(fine), 999) };
  }

  /** Punteggio di attinenza (0 = nessuna parola trovata). */
  function scoreRow(row, termsOrQuery) {
    return relevance(row, termsOrQuery).score;
  }

  /**
   * Ordina per attinenza (dal più attinente); a parità, dal più recente. I punteggi si tengono in memoria
   * per riga e ricerca: riordinare lo stesso elenco non ricalcola.
   */
  const SCORES = new WeakMap();
  function rowScore(row, query, parsedTerms = null) {
    const hit = SCORES.get(row);
    if (hit && hit.q === query) return hit.s;
    const s = scoreRow(row, parsedTerms || query);
    SCORES.set(row, { q: query, s });
    return s;
  }

  function sortByRelevance(rows, query) {
    const terms = searchTerms(query);
    if (!terms.length) return rows;
    const t = (r) => (r.date instanceof Date ? r.date.getTime() : 0);
    return [...rows]
      .map((r) => ({ r, s: rowScore(r, query, terms), t: t(r) }))
      .sort((a, b) => b.s - a.s || b.t - a.t)
      .map((x) => x.r);
  }

  /**
   * Estratto del testo attorno al punto dove compaiono più parole cercate (non l'inizio del messaggio).
   * `text` è testo semplice; ritorna al massimo `len` caratteri, con "…" dove è tagliato.
   */
  function bestSnippet(text, termsOrQuery, len = 300) {
    const src = String(text || "").replace(/\s+/g, " ").trim();
    if (src.length <= len) return src;
    const terms = Array.isArray(termsOrQuery) && termsOrQuery.length && typeof termsOrQuery[0] === "object" ? termsOrQuery : searchTerms(termsOrQuery);
    if (!terms.length) return src.slice(0, len);
    // posizioni (nel testo originale) delle parole che valgono per un termine
    const hits = [];
    for (const m of src.matchAll(/[\p{L}\p{N}]+/gu)) {
      const w = norm(m[0]);
      terms.forEach((t, k) => {
        if (t.phrase ? false : wordMatches(t, w)) hits.push({ at: m.index, k });
      });
    }
    const plain = src.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
    if (plain.length === src.length) {
      terms.forEach((t, k) => {
        if (!t.phrase) return;
        for (let i = plain.indexOf(t.text); i >= 0; i = plain.indexOf(t.text, i + 1)) hits.push({ at: i, k });
      });
    }
    if (!hits.length) return src.slice(0, len);
    hits.sort((a, b) => a.at - b.at);
    // la finestra di `len` caratteri con più termini diversi (e, a parità, più occorrenze)
    let best = { score: -1, at: 0 };
    for (let i = 0; i < hits.length; i++) {
      const seen = new Set();
      let n = 0;
      for (let j = i; j < hits.length && hits[j].at - hits[i].at < len - 60; j++) {
        seen.add(hits[j].k);
        n++;
      }
      const sc = seen.size * 100 + Math.min(n, 20);
      if (sc > best.score) best = { score: sc, at: hits[i].at };
    }
    let start = Math.max(0, best.at - 60);
    if (start > 0) {
      const sp = src.indexOf(" ", start);
      if (sp >= 0 && sp < best.at) start = sp + 1;
    }
    let end = Math.min(src.length, start + len);
    if (end < src.length) {
      const sp = src.lastIndexOf(" ", end);
      if (sp > start + len * 0.6) end = sp;
    }
    return (start > 0 ? "… " : "") + src.slice(start, end).trim() + (end < src.length ? " …" : "");
  }

  /**
   * Filtro dell'elenco scritto a mano: parole da avere (tutte) e "-parola" da escludere.
   * → funzione (testo del ticket) → vero se il ticket resta in elenco.
   */
  function listFilter(q) {
    const all = tokens(q);
    const must = searchTerms(all.filter((t) => !t.startsWith("-")));
    const not = searchTerms(all.filter((t) => t.startsWith("-") && t.length > 1).map((t) => t.slice(1)));
    if (!must.length && !not.length) return null;
    return (haystack) => {
      const plain = norm(haystack);
      const words = wordsOf(plain);
      const has = (t) => plain.includes(t.text) || (!t.phrase && matchKind(t, words, plain) > 0);
      return must.every(has) && !not.some(has);
    };
  }

  return { stem, searchTerms, matchesAllTerms, relevance, scoreRow, sortByRelevance, bestSnippet, listFilter };
})();

// ---------------------------------------------------------------- dati casuali ma ripetibili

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

// parole con accenti, maiuscole, plurali, radici con -ch/-gh e -io, numeri, sigle con segni, caratteri speciali
const VOCAB_A = [
  "cedolino", "cedolini", "Cedolino", "CEDOLINI", "cedolinato", "paga", "paghe", "pagare", "pagamento", "Paghe",
  "premio", "premi", "premiato", "stipendio", "stipendi", "banca", "banche", "bancario", "luogo", "luoghi", "amica", "amiche",
  "centro", "centri", "centrale", "Centrali", "costo", "costi", "costante", "perché", "PERCHÉ", "città", "Città", "caffè",
  "İstanbul", "İ", "ı", "straße", "naïve", "ﬁle", "½", "①", "e\u0301", "Å", "ǅ", "zio", "mio", "io", "ci", "gh", "ch",
  "f24/ep", "26.05.00", "f24", "ep", "26", "05", "00", "2026", "12345", "500", "errore", "Errore", "uniemens", "inps", "INPS",
  "libro", "unico", "lavoro", "tfr", "detassazione", "calcolo", "aliquota", "aliquote", "addizionale", "regionale",
];
const VOCAB_B = [
  "cedolino", "cedolini", "presenze", "presenza", "giustificativo", "giustificativi", "ferie", "permesso", "permessi",
  "malattia", "malattie", "elaborazione", "elaborazioni", "mensile", "mensili", "dipendente", "dipendenti", "azienda",
  "aziende", "contratto", "contratti", "anagrafica", "anagrafiche", "voce", "voci", "chiusura", "chiusure", "più", "però",
  "ò", "à", "x", "y", "ok", "ko", "730", "2025", "10.2", "a/b", "c-d", "e_f",
];
const PUNCT = [" ", " ", " ", " ", "  ", ", ", ". ", "; ", ": ", " - ", "\n", "\n\n", "\t", "\u00a0", " (", ") ", " '", "' ", ' "', '" ', "/", "-", "_", "!", "?"];

function genText(r, vocab, nWords) {
  let s = "";
  for (let i = 0; i < nWords; i++) {
    s += vocab[Math.floor(r() * vocab.length)];
    s += PUNCT[Math.floor(r() * PUNCT.length)];
  }
  return s;
}

function genQuery(r, vocab) {
  const n = 1 + Math.floor(r() * 3);
  const parts = [];
  for (let i = 0; i < n; i++) {
    const w = vocab[Math.floor(r() * vocab.length)];
    const x = r();
    if (x < 0.12) parts.push(`"${w} ${vocab[Math.floor(r() * vocab.length)]}"`);
    else if (x < 0.24) parts.push(w.slice(0, Math.max(2, Math.ceil(w.length * 0.7))) + "*");
    else if (x < 0.34) parts.push("-" + w);
    else if (x < 0.4) parts.push(w.slice(0, Math.max(3, w.length - 2)));
    else parts.push(w);
  }
  return parts.join(" ");
}

const FIXED_QUERIES = [
  "cedolino", "cedolini", "paga", "paghe", "premio premi", "banca", "luoghi", "amiche", "stipendio", "centr*", "centr* cost*",
  '"libro unico"', '"errore 500"', "26.05.00", "f24/ep", "perché", "PERCHE", "citta", "İ", "i", "istanbul", "2026", "500",
  "cedolino -inps", "-uniemens", "-cedolino -paga", "calcolo cedolino", "detassazione premio", "aliquote regionali",
  "presenze ferie permessi", "più", "x", "ok -ko", "10.2", "a/b", "e_f", "-", "--", "*", "\"\"", "",
];

function buildCases(seed) {
  const r = rng(seed);
  const hays = [];
  for (let i = 0; i < 100; i++) {
    const vocab = i % 2 ? VOCAB_A : VOCAB_B;
    const mixed = i % 5 === 0 ? [...VOCAB_A, ...VOCAB_B] : vocab;
    hays.push(genText(r, mixed, 2 + Math.floor(r() * (i % 7 === 0 ? 400 : 60))));
  }
  const queries = [...FIXED_QUERIES];
  for (let i = 0; i < 40; i++) queries.push(genQuery(r, i % 2 ? VOCAB_A : [...VOCAB_A, ...VOCAB_B]));
  return { hays, queries, r };
}

// ---------------------------------------------------------------- confronti

test("relevance: stem resta un prefisso della parola (base delle scorciatoie)", () => {
  const { hays } = buildCases(7);
  for (const h of hays) {
    for (const m of norm(h).matchAll(/[a-z0-9]+/g)) {
      const s = R.stem(m[0]);
      assert.ok(m[0].startsWith(s), `${m[0]} → ${s}`);
      assert.equal(s, OLD.stem(m[0]));
    }
  }
});

test("relevance: matchesAllTerms e listFilter uguali al riferimento (testo con accenti, frasi, prefissi*, -esclusioni, numeri)", () => {
  for (const seed of [1, 2]) {
    const { hays, queries } = buildCases(seed);
    for (const q of queries) {
      const a = OLD.listFilter(q);
      const b = R.listFilter(q);
      assert.equal(b === null, a === null, `listFilter(${JSON.stringify(q)}) null`);
      for (const h of hays) {
        assert.equal(R.matchesAllTerms(h, q), OLD.matchesAllTerms(h, q), `matchesAllTerms ${JSON.stringify(q)} / ${JSON.stringify(h.slice(0, 80))}`);
        if (a) assert.equal(b(h), a(h), `listFilter ${JSON.stringify(q)} / ${JSON.stringify(h.slice(0, 80))}`);
      }
    }
  }
});

test("relevance: listFilter accetta anche il testo preparato (prepareHaystack), riusabile tra più ricerche", () => {
  const { hays, queries } = buildCases(11);
  const prepared = hays.map((h) => R.prepareHaystack(h));
  assert.deepEqual(R.prepareHaystack("Città  di\tCASTELLO "), { plain: "citta di castello", words: null });
  for (const q of queries) {
    const f = R.listFilter(q);
    if (!f) continue;
    hays.forEach((h, k) => {
      const expected = f(h);
      assert.equal(f(R.prepareHaystack(h)), expected, `nuovo oggetto ${JSON.stringify(q)}`);
      assert.equal(f(prepared[k]), expected, `oggetto riusato ${JSON.stringify(q)}`);
    });
  }
  // valori non testuali come prima: null/undefined/numeri sono testo vuoto o il numero scritto
  const f = R.listFilter("12");
  assert.equal(f(null), false);
  assert.equal(f(undefined), false);
  assert.equal(f(12), true);
  assert.equal(R.listFilter("-x")(null), true);
});

test("relevance: punteggi, ordinamento per attinenza ed estratti uguali al riferimento", () => {
  for (const seed of [4]) {
    const { hays, queries, r } = buildCases(seed);
    const rows = hays.slice(0, 90).map((h, i) => ({
      id: "T" + i,
      subject: hays[(i * 7 + 3) % hays.length].slice(0, 70),
      problem: i % 3 ? `<p>${h.slice(0, 200)}</p><br><b>${hays[(i + 1) % hays.length].slice(0, 40)}</b>` : h.slice(0, 300),
      solution: i % 4 === 0 ? hays[(i + 2) % hays.length].slice(0, 120) : "",
      fullText: i % 2 ? h.replace(/\n/g, "  ") : "",
      date: i % 9 === 0 ? null : new Date(2026, 0, 1 + Math.floor(r() * 30)),
    }));
    for (const q of queries) {
      const oldRows = rows.map((x) => ({ ...x }));
      const newRows = rows.map((x) => ({ ...x }));
      assert.deepEqual(R.sortByRelevance(newRows, q).map((x) => x.id), OLD.sortByRelevance(oldRows, q).map((x) => x.id), `ordine ${JSON.stringify(q)}`);
      for (let i = 0; i < rows.length; i += 3) {
        assert.deepEqual(R.relevance(rows[i], q), OLD.relevance(rows[i], q), `relevance ${JSON.stringify(q)} ${rows[i].id}`);
        assert.equal(R.scoreRow(rows[i], R.searchTerms(q)), OLD.scoreRow(rows[i], OLD.searchTerms(q)));
      }
      for (let i = 0; i < hays.length; i += 3) {
        for (const len of [40, 300]) {
          assert.equal(R.bestSnippet(hays[i], q, len), OLD.bestSnippet(hays[i], q, len), `bestSnippet ${JSON.stringify(q)} len ${len}`);
        }
      }
    }
  }
});
