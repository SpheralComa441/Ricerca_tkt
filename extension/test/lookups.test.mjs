import test from "node:test";
import assert from "node:assert/strict";

import { makeLookups } from "../lib/lookups.js";
import { emptyFilters, buildConditions } from "../lib/filters.js";
import { AuthError, HdaError } from "../lib/transport.js";

function memKv() {
  const m = new Map();
  return {
    kvGet: async (k, fb) => (m.has(k) ? m.get(k) : fb),
    kvSet: async (k, v) => { m.set(k, v); },
    raw: m,
  };
}

function abortErr() {
  return Object.assign(new Error("Richiesta annullata"), { name: "AbortError" });
}

test("lookups.searchUsers: ricerca live senza loadFull, soglia 2 caratteri, ordine invertito Nome/Cognome e sanitizzazione wildcard", async () => {
  const calls = [];
  const hda = {
    currentUserId: "P1000X",
    async projection(ent, conds, cols, limit) {
      calls.push({ ent, conds, cols, limit });
      if (ent !== "User") return [];
      const rows = [
        { ID: "P7274X", FullName: "VARRIALE MARIANGELA", Active: true, DefaultUserGroupID: "G100", "DefaultUserGroup.Description": "Paghe Infinity" },
        { ID: "P2430X", FullName: "BIANCHI PAOLO", Active: true, DefaultUserGroupID: "G200", "DefaultUserGroup.Description": "Contabilità" },
      ];
      return rows.filter((r) => conds.every((c) => {
        if (c.property === "Active") return r.Active === c.value;
        if (c.property === "FullName") {
          const needle = String(c.value).replace(/%/g, "").toLowerCase();
          return r.FullName.toLowerCase().includes(needle);
        }
        return true;
      }));
    },
  };
  const lk = makeLookups(hda, memKv());

  // 0 o 1 carattere: nessuna chiamata di rete
  assert.deepEqual(await lk.search("users", ""), []);
  assert.deepEqual(await lk.search("users", "v"), []);
  assert.equal(calls.length, 0);

  // Query con caratteri speciali wildcard e ordine invertito Nome Cognome
  const res = await lk.search("users", "mariangela* %varriale[");
  assert.equal(res.length, 1);
  assert.equal(res[0].id, "P7274X");
  assert.equal(res[0].label, "VARRIALE MARIANGELA");
  assert.equal(res[0].group, "Paghe Infinity");
  assert.equal(lk.loaded.users, false, "non deve mai chiamare loadFull('users')");

  const nameConds = calls[0].conds.filter((c) => c.property === "FullName");
  assert.ok(nameConds.every((c) => !/[*[\]]/.test(c.value)), "wildcard/speciali rimossi dalla query");
  assert.deepEqual(nameConds.map((c) => c.value), ["%mariangela%", "%varriale%"]);
});

test("lookups.searchUsers: ricerca per ID operatore con fallback getObject e rifiuto codici gruppo G...", async () => {
  const calls = [];
  const hda = {
    async projection(ent, conds) {
      calls.push({ kind: "proj", ent, conds });
      return [];
    },
    async getObject(coll, id) {
      calls.push({ kind: "getObject", coll, id });
      if (coll === "Users" && id === "P2430X") {
        return { ID: "P2430X", FullName: "Neri Andrea", Active: true, DefaultUserGroupID: "G500" };
      }
      return null;
    },
  };
  const lk = makeLookups(hda, memKv());

  // Codici gruppo non sono operatori validi
  assert.deepEqual(await lk.search("users", "G10663HR"), []);
  assert.equal(calls.length, 0);

  const res = await lk.search("users", "p2430x");
  assert.equal(res.length, 1);
  assert.equal(res[0].id, "P2430X");
  assert.equal(res[0].label, "Neri Andrea");
  assert.equal(res[0].code, "P2430X");
  assert.ok(calls.some((c) => c.kind === "getObject" && c.coll === "Users" && c.id === "P2430X"));
});

test("lookups.searchUsers: elimina doppioni inattivi, sistema, stub ID, maiuscole/spazi, senza gruppo e preserva omonimi in reparti attivi diversi", async () => {
  const kv = memKv();
  await kv.kvSet("lookups", {
    at: Date.now(),
    groupsVer: 2,
    groups: [
      { id: "G100", label: "Paghe Infinity", inactive: false },
      { id: "G200", label: "Contabilità", inactive: false },
      { id: "G_OLD", label: "Gruppo Dismesso", inactive: true },
    ],
    users: [
      { id: "#HDAMAIL#", label: "Mario Rossi Mail", inactive: false },
      { id: "#BB#", label: "Mario Rossi BB", inactive: false },
      { id: "CP", label: "Mario Rossi CP", inactive: false },
      { id: "G100", label: "Mario Rossi Gruppo", inactive: false },
      { id: "P9999X", label: "P9999X", inactive: false }, // stub ID-only
      { id: "u1_old", label: "Mario Rossi", inactive: true, defaultGroupId: "G100" },
      { id: " U100 ", label: "Mario Rossi", defaultGroupId: "G100", fromTicket: true },
    ],
  });

  const hda = {
    async projection(ent, conds) {
      if (ent !== "User") return [];
      const activeOnly = conds.some((c) => c.property === "Active" && c.value === true);
      const all = [
        { ID: "U100", FullName: "ROSSI MARIO", Active: true, DefaultUserGroupID: "G100", "DefaultUserGroup.Description": "Paghe Infinity" },
        { ID: "u100", FullName: "Mario Rossi", Active: true, DefaultUserGroupID: "G100", "DefaultUserGroup.Description": "Paghe Infinity" },
        { ID: "U100_DUP", FullName: "ROSSI MARIO", Active: true, DefaultUserGroupID: "G100", "DefaultUserGroup.Description": "Paghe Infinity" },
        { ID: "U100_NOGRP", FullName: "Mario Rossi", Active: true, DefaultUserGroupID: "" },
        { ID: "U100_OLDGRP", FullName: "Mario Rossi", Active: true, DefaultUserGroupID: "G_OLD", "DefaultUserGroup.Description": "Gruppo Dismesso" },
        { ID: "U100_DEAD", FullName: "Mario Rossi", Active: false, DefaultUserGroupID: "G100" },
        { ID: "U200", FullName: "Mario Rossi", Active: true, DefaultUserGroupID: "G200", "DefaultUserGroup.Description": "Contabilità" },
        // Duplicati sullo stesso nome con un solo gruppo attivo vs senza gruppo
        { ID: "P500X", FullName: "Laura Verdi", Active: true, DefaultUserGroupID: "G100", "DefaultUserGroup.Description": "Paghe Infinity" },
        { ID: "TEMP500", FullName: "VERDI LAURA", Active: true, DefaultUserGroupID: "" },
        // Stub ID-only restituito dal server
        { ID: "P8888X", FullName: "P8888X", Active: true, DefaultUserGroupID: "G100" },
      ];
      return activeOnly ? all.filter((r) => r.Active) : all;
    },
  };

  const lk = makeLookups(hda, kv);
  await lk.restore();

  // Verifica che restore() abbia scartato ID sistema e gruppi
  assert.equal(lk.label("users", "#HDAMAIL#"), null);
  assert.equal(lk.label("users", "CP"), null);
  assert.equal(lk.label("users", "G100"), null);

  const rossi = await lk.search("users", "rossi");
  assert.equal(rossi.length, 2, "restano solo i due omonimi reali in reparti attivi distinti");
  assert.deepEqual(rossi.map((x) => x.id).sort(), ["U100", "U200"]);
  assert.ok(rossi.every((x) => x.code && x.group), "omonimi distinti includono sia reparto sia codice ID");
  assert.equal(rossi.find((x) => x.id === "U100").group, "Paghe Infinity");
  assert.equal(rossi.find((x) => x.id === "U200").group, "Contabilità");

  const verdi = await lk.search("users", "verdi");
  assert.equal(verdi.length, 1, "il duplicato invertito senza gruppo viene eliminato");
  assert.equal(verdi[0].id, "P500X");
  assert.equal(verdi[0].group, "Paghe Infinity");
  assert.equal(verdi[0].code, undefined, "operatore univoco non mostra codice ridondante");

  const stub = await lk.search("users", "p8888");
  assert.equal(stub.length, 1, "stub ID-only visibile solo quando si cerca per codice ID");
  assert.equal(stub[0].id, "P8888X");
});

test("lookups.searchUsers: adattamento colonne, Active silenzioso 0 righe, fallback operatore like->ct->sw e multi-cond->singola", async () => {
  // 1. DefaultUserGroup.Description non supportata + Active eq true che torna 0 righe + like non supportato + multi-cond non supportata
  const seen = [];
  const hda1 = {
    async projection(ent, conds, cols) {
      seen.push({ ent, conds, cols });
      if (cols.includes("DefaultUserGroup.Description")) {
        throw new HdaError("Invalid column expression DefaultUserGroup.Description");
      }
      if (conds.some((c) => c.property === "Active")) {
        return []; // simula server che non accetta boolean true e restituisce 0 righe silenziosamente
      }
      const nameConds = conds.filter((c) => c.property === "FullName");
      if (nameConds.some((c) => c.op === "like")) {
        throw new HdaError("Unsupported operator like");
      }
      if (nameConds.length > 1) {
        throw new HdaError("Multiple conditions on same property not supported");
      }
      if (nameConds[0] && nameConds[0].op === "ct") {
        const w = nameConds[0].value.toLowerCase();
        return [{ ID: "U42", FullName: "Rossi Giulia", Active: true, DefaultUserGroupID: "G10" }].filter((r) => r.FullName.toLowerCase().includes(w));
      }
      return [];
    },
  };

  const lk1 = makeLookups(hda1, memKv());
  const r1 = await lk1.search("users", "giulia rossi");
  assert.equal(r1.length, 1);
  assert.equal(r1[0].id, "U42");

  // Seconda chiamata: deve usare subito colonne noDot, senza Active, op ct e condizione singola
  const before = seen.length;
  const r2 = await lk1.search("users", "rossi");
  assert.equal(r2.length, 1);
  const delta = seen.slice(before);
  assert.equal(delta.length, 1, "capacità memorizzate: 1 sola chiamata senza nuovi errori");
  assert.equal(delta[0].cols.includes("DefaultUserGroup.Description"), false);
  assert.equal(delta[0].conds.some((c) => c.property === "Active"), false);
  assert.equal(delta[0].conds[0].op, "ct");

  // 2. Fallback Active che lancia errore + op sw su server che accetta solo prefissi
  const hda2 = {
    async projection(_ent, conds) {
      if (conds.some((c) => c.property === "Active")) {
        throw new HdaError("Active filter invalid");
      }
      const nc = conds.filter((c) => c.property === "FullName");
      if (nc.some((c) => c.op !== "sw")) {
        throw new HdaError("Only sw supported");
      }
      const v = nc[0].value.toLowerCase();
      return [{ ID: "U7", FullName: "VERDI MARCO", Active: true, DefaultUserGroupID: "G20" }].filter((r) => r.FullName.toLowerCase().startsWith(v));
    },
  };
  const lk2 = makeLookups(hda2, memKv());
  const r3 = await lk2.search("users", "marco verdi");
  assert.equal(r3.length, 1);
  assert.equal(r3[0].id, "U7");
});

test("lookups.searchUsers: cache prefisso completa (0 chiamate extra), backoff su errore, AbortError e AuthError", async () => {
  let calls = 0;
  let mode = "ok";
  const hda = {
    async projection(_ent, _conds, _cols, _lim, signal) {
      calls++;
      if (signal && signal.aborted) throw abortErr();
      if (mode === "abort") throw abortErr();
      if (mode === "auth") throw new AuthError("Sessione scaduta");
      if (mode === "fail") throw new HdaError("Timeout");
      return [
        { ID: "U1", FullName: "ROSSI MARIO", Active: true, DefaultUserGroupID: "G1" },
        { ID: "U2", FullName: "ROSSELLI LUCA", Active: true, DefaultUserGroupID: "G1" },
      ];
    },
  };
  const lk = makeLookups(hda, memKv());

  // AbortError non deve sporcare cache o capacità
  mode = "abort";
  await assert.rejects(() => lk.search("users", "ros"), (e) => e.name === "AbortError");

  // AuthError senza cache locale si propaga
  mode = "auth";
  await assert.rejects(() => lk.search("users", "ros"), AuthError);

  // Prima query valida (< limit 60) popola la cache completa per "ros"
  mode = "ok";
  const first = await lk.search("users", "ros");
  assert.equal(first.length, 2);
  const callsAfterFirst = calls;

  // Raffinamenti successivi ("ross", "rossi", "rossi mario") usano la cache senza chiamare il server
  assert.equal((await lk.search("users", "ross")).length, 2);
  assert.equal((await lk.search("users", "rossi")).length, 1);
  assert.equal((await lk.search("users", "rossi mario")).length, 1);
  assert.equal(calls, callsAfterFirst, "nessuna chiamata extra su raffinamento da prefisso completo");

  // Errore transitorio su nuova query attiva il backoff e degrada sulla cache locale
  mode = "fail";
  const beforeFail = calls;
  const fallback1 = await lk.search("users", "bianchi");
  assert.deepEqual(fallback1, []);
  const afterFail = calls;
  assert.ok(afterFail > beforeFail);
  // Durante i 30s di backoff non ripete subito chiamate fallite
  await lk.search("users", "neri");
  assert.equal(calls, afterFail, "backoff evita chiamate ripetute durante il cooldown");
});

test("lookups.search('people'): usa ricerca live operatori senza chiamare loadFull('users')", async () => {
  const calls = [];
  const hda = {
    async projection(ent, conds) {
      calls.push({ ent, conds });
      if (ent === "UserGroup") {
        return [{ ID: "G1", Description: "Paghe Rossi", Active: true }];
      }
      if (ent === "User") {
        return [{ ID: "U1", FullName: "Mario Rossi", Active: true, DefaultUserGroupID: "G1" }];
      }
      return [];
    },
  };
  const lk = makeLookups(hda, memKv());
  const res = await lk.search("people", "rossi");
  assert.equal(lk.loaded.users, false, "people non deve mai scaricare l'elenco completo degli utenti");
  assert.equal(res.filter((x) => x.type === "Operatore").length, 1);
  assert.equal(res.filter((x) => x.type === "Gruppo").length, 1);
  const userCall = calls.find((c) => c.ent === "User");
  assert.ok(userCall && userCall.conds.length > 0, "la chiamata User deve avere condizioni live");
});

test("filters.buildConditions: trim e deduplica ID in ownerUsers", () => {
  const f = {
    ...emptyFilters(),
    ownerUsers: [
      { id: " P2430X ", label: "Op Uno" },
      { id: "P2430X", label: "Op Uno" },
      { id: "  ", label: "Vuoto" },
      { id: "P7274X", label: "Op Due" },
    ],
  };
  const conds = buildConditions(f, {});
  const owner = conds.find((c) => c.id === "OwnerUserID");
  assert.deepEqual(owner, { property: "OwnerUserID", value: "P2430X|P7274X", op: "in", id: "OwnerUserID" });
});

// ---- errori passeggeri, grafie dell'ID e validità per elenco ----

const DAY = 86400000;
const http503 = () => new HdaError("Il portale ha risposto 503", { status: 503 });

/** Sposta Date.now in avanti di `ms` (per superare il backoff di 30 s o simulare i giorni) e restituisce il ripristino. */
function shiftNow() {
  const realNow = Date.now;
  const base = realNow();
  let off = 0;
  Date.now = () => base + off;
  return { set: (ms) => { off = ms; }, add: (ms) => { off += ms; }, base, restore: () => { Date.now = realNow; } };
}

function userRowsHda(failFn, rows) {
  const st = { calls: 0, log: [] };
  return {
    st,
    async projection(ent, conds, cols) {
      st.calls++;
      const fc = conds.find((c) => c.property === "FullName");
      st.log.push({ ent, conds, cols, op: fc && fc.op, nFull: conds.filter((c) => c.property === "FullName").length });
      const err = failFn(st, { ent, conds, cols, fc });
      if (err) throw err;
      if (ent !== "User") return [];
      const fcs = conds.filter((c) => c.property === "FullName");
      return rows.filter((r) => fcs.every((c) => {
        const v = String(c.value).replace(/%/g, "").toLowerCase();
        return c.op === "sw" ? r.FullName.toLowerCase().startsWith(v) : r.FullName.toLowerCase().includes(v);
      }));
    },
  };
}

/** Solo le richieste Projection("User") (la ricerca può caricare in parallelo anche l'elenco dei gruppi) */
const userCalls = (st) => st.log.filter((c) => c.ent === "User");

const ROWS_RB = [
  { ID: "U1", FullName: "ROSSI MARIO", Active: true, DefaultUserGroupID: "G1" },
  { ID: "U2", FullName: "BIANCHI LUCA", Active: true, DefaultUserGroupID: "G1" },
  { ID: "U3", FullName: "VERDI LAURA", Active: true, DefaultUserGroupID: "G1" },
  { ID: "U4", FullName: "NERI PAOLO", Active: true, DefaultUserGroupID: "G1" },
];

test("lookups.searchUsers: un'interruzione del portale (503) alla prima ricerca non spegne la ricerca live per la sessione", async () => {
  const now = shiftNow();
  try {
    let down = true;
    const hda = userRowsHda(() => (down ? http503() : null), ROWS_RB);
    const lk = makeLookups(hda, memKv());
    assert.deepEqual(await lk.search("users", "rossi"), []);
    assert.ok(hda.st.calls > 0);
    // il portale torna disponibile; passato il backoff di 30 s la ricerca live riprende
    down = false;
    now.add(60_000);
    hda.st.calls = 0;
    const rossi = await lk.search("users", "rossi");
    assert.deepEqual(rossi.map((x) => x.id), ["U1"]);
    const mario = await lk.search("users", "mario");
    assert.deepEqual(mario.map((x) => x.id), ["U1"], "ricerca 'contiene' ancora attiva");
    assert.ok(hda.st.calls > 0, "il portale viene di nuovo interrogato");
    assert.equal(userCalls(hda.st).at(-1).op, "like", "si torna al primo operatore di confronto (like %...%)");
  } finally {
    now.restore();
  }
});

test("lookups.searchUsers: errori passeggeri sugli operatori 'contiene' non fissano la sessione sul solo prefisso (sw)", async () => {
  const now = shiftNow();
  try {
    // le prime 12 richieste falliscono (like:1, ct:0, like:0 = 4 richieste ciascuno), poi tutto funziona
    const hda = userRowsHda((st) => (st.calls <= 12 ? http503() : null), ROWS_RB);
    const lk = makeLookups(hda, memKv());
    const first = await lk.search("users", "rossi");
    assert.deepEqual(first.map((x) => x.id), ["U1"], "risponde l'operatore sw");
    assert.equal(userCalls(hda.st).at(-1).op, "sw");
    now.add(60_000);
    const luca = await lk.search("users", "luca");
    assert.deepEqual(luca.map((x) => x.id), ["U2"], "'luca' trova 'BIANCHI LUCA' (serve 'contiene', non il prefisso)");
    assert.equal(userCalls(hda.st).at(-1).op, "like");
  } finally {
    now.restore();
  }
});

test("lookups.searchUsers: un operatore che fallisce sempre con 5xx mentre un altro risponde si scarta dopo 3 ricerche; un rifiuto del portale subito", async () => {
  // like (con o senza %) risponde sempre 500, ct funziona
  const hda = userRowsHda((_st, { fc }) => (fc && fc.op === "like" ? new HdaError("Il portale ha risposto 500", { status: 500 }) : null), ROWS_RB);
  const lk = makeLookups(hda, memKv());
  for (const q of ["rossi", "bianchi", "verdi"]) {
    const res = await lk.search("users", q);
    assert.equal(res.length, 1, q);
    assert.ok(hda.st.log.some((c) => c.op === "like"), "like riprovato finché non è scartato");
    assert.equal(userCalls(hda.st).at(-1).op, "ct");
    hda.st.log.length = 0;
  }
  const neri = await lk.search("users", "neri");
  assert.deepEqual(neri.map((x) => x.id), ["U4"]);
  assert.deepEqual(userCalls(hda.st).map((c) => c.op), ["ct"], "dopo 3 ricerche like:1 è scartato: solo ct");
  hda.st.log.length = 0;
  await lk.search("users", "paolo");
  assert.deepEqual(userCalls(hda.st).map((c) => c.op), ["ct"], "ct ora è fissato");

  // rifiuto esplicito del portale (non passeggero): scartato alla prima ricerca
  const hda2 = userRowsHda((_st, { fc }) => (fc && fc.op === "like" ? new HdaError("Il portale ha rifiutato la richiesta: operatore like non supportato") : null), ROWS_RB);
  const lk2 = makeLookups(hda2, memKv());
  await lk2.search("users", "rossi");
  hda2.st.log.length = 0;
  await lk2.search("users", "bianchi");
  assert.deepEqual(userCalls(hda2.st).map((c) => c.op), ["ct"]);
});

test("lookups.searchUsers: errori passeggeri non fanno rinunciare a colonne, filtro Active e condizioni multiple", async () => {
  // 1. la prima richiesta (colonne complete) risponde 503, quella senza DefaultUserGroup.Description funziona
  const hda1 = userRowsHda((st) => (st.calls === 1 ? http503() : null), ROWS_RB);
  const lk1 = makeLookups(hda1, memKv());
  assert.equal((await lk1.search("users", "rossi")).length, 1);
  hda1.st.log.length = 0;
  await lk1.search("users", "bianchi");
  assert.ok(userCalls(hda1.st)[0].cols.includes("DefaultUserGroup.Description"), "la colonna del reparto si richiede ancora");

  // 2. il filtro Active fallisce per 503 (2 richieste), senza filtro funziona: il filtro non viene abbandonato
  const hda2 = userRowsHda((st) => (st.calls <= 2 ? http503() : null), ROWS_RB);
  const lk2 = makeLookups(hda2, memKv());
  assert.equal((await lk2.search("users", "rossi")).length, 1);
  assert.equal(userCalls(hda2.st)[2].conds.some((c) => c.property === "Active"), false, "ripiego senza Active nella stessa ricerca");
  hda2.st.log.length = 0;
  await lk2.search("users", "bianchi");
  assert.ok(userCalls(hda2.st)[0].conds.some((c) => c.property === "Active"), "il filtro Active si riprova");

  // 3. le condizioni multiple falliscono per 503 (4 richieste), la condizione singola funziona: si riprovano
  const hda3 = userRowsHda((st) => (st.calls <= 4 ? http503() : null), ROWS_RB);
  const lk3 = makeLookups(hda3, memKv());
  assert.equal((await lk3.search("users", "mario rossi")).length, 1);
  assert.equal(userCalls(hda3.st).at(-1).nFull, 1, "ripiego sulla condizione singola");
  hda3.st.log.length = 0;
  await lk3.search("users", "laura verdi");
  assert.equal(userCalls(hda3.st)[0].nFull, 2, "le condizioni multiple si riprovano");

  // controllo: un rifiuto vero delle condizioni multiple resta memorizzato
  const hda4 = userRowsHda((_st, { conds }) => (conds.filter((c) => c.property === "FullName").length > 1 ? new HdaError("Il portale ha rifiutato la richiesta: condizioni multiple non supportate") : null), ROWS_RB);
  const lk4 = makeLookups(hda4, memKv());
  await lk4.search("users", "mario rossi");
  hda4.st.log.length = 0;
  await lk4.search("users", "laura verdi");
  assert.equal(userCalls(hda4.st)[0].nFull, 1);
});

test("lookups.searchUsers: filtro Active e colonna del reparto che rispondono sempre 500 (mentre il ripiego funziona) si abbandonano alla terza ricerca", async () => {
  const err500 = () => new HdaError("Il portale ha risposto 500", { status: 500 });
  const hdaA = userRowsHda((_st, { conds }) => (conds.some((c) => c.property === "Active") ? err500() : null), ROWS_RB);
  const lkA = makeLookups(hdaA, memKv());
  for (const q of ["rossi", "bianchi", "verdi"]) {
    assert.equal((await lkA.search("users", q)).length, 1, q);
    assert.ok(userCalls(hdaA.st)[0].conds.some((c) => c.property === "Active"), `${q}: filtro Active ancora provato`);
    hdaA.st.log.length = 0;
  }
  assert.equal((await lkA.search("users", "neri")).length, 1);
  assert.equal(userCalls(hdaA.st).length, 1, "una sola richiesta, senza filtro Active");
  assert.equal(userCalls(hdaA.st)[0].conds.some((c) => c.property === "Active"), false);

  const hdaC = userRowsHda((_st, { cols }) => (cols.includes("DefaultUserGroup.Description") ? err500() : null), ROWS_RB);
  const lkC = makeLookups(hdaC, memKv());
  for (const q of ["rossi", "bianchi", "verdi"]) {
    assert.equal((await lkC.search("users", q)).length, 1, q);
    assert.ok(userCalls(hdaC.st)[0].cols.includes("DefaultUserGroup.Description"), `${q}: colonna ancora provata`);
    hdaC.st.log.length = 0;
  }
  await lkC.search("users", "neri");
  assert.equal(userCalls(hdaC.st).length, 1);
  assert.equal(userCalls(hdaC.st)[0].cols.includes("DefaultUserGroup.Description"), false);
});

test("lookups.usersOfGroups: una sola voce per operatore con grafie diverse e inattivi esclusi", async () => {
  const hda = {
    async projection(ent, conds) {
      if (ent !== "User") return [];
      if (conds[0].property === "Relations.UserGroup.ID") return [];
      return [
        { ID: "u100", FullName: "Mario Rossi", Active: false, DefaultUserGroupID: "G1" },
        { ID: "U200", FullName: "Luca Bianchi", Active: true, DefaultUserGroupID: "G1" },
        { ID: "p300x", FullName: "Laura Verdi", Active: true, DefaultUserGroupID: "G1" },
      ];
    },
  };
  const lk = makeLookups(hda, memKv());
  // U100 raccolto da un ticket (maiuscolo), il server lo restituisce come "u100"
  lk.harvest([{ ownerUserId: "U100", ownerUser: "Mario Rossi" }, { ownerUserId: "P300X", ownerUser: "Laura Verdi" }]);
  const r = await lk.usersOfGroups(["G1"], { currentUserId: "P300X", defaultGroupId: "G1" });
  assert.deepEqual(r.allIds, ["P300X", "U200", "U100"], "nessun doppione; prima l'utente corrente (anche con grafia diversa), inattivi in fondo");
  assert.deepEqual(r.activeIds, ["P300X", "U200"], "l'operatore inattivo resta escluso anche se il server usa un'altra grafia");
  assert.deepEqual(lk.all("users").map((u) => u.id).sort(), ["P300X", "U100", "U200"]);
  // anche dalla cache (2 ore) si ottiene la grafia canonica
  const again = await lk.usersOfGroups(["G1"]);
  assert.deepEqual(again.activeIds.slice().sort(), ["P300X", "U200"]);
});

test("lookups: Active mancante non cancella lo stato 'inattivo' già noto", async () => {
  const kv = memKv();
  await kv.kvSet("lookups", { at: Date.now(), groupsVer: 2, users: [{ id: "U300", label: "Carlo Neri", inactive: true, fromServer: true }] });
  const hda = {
    async projection(ent, conds) {
      if (ent !== "User" || conds[0].property !== "DefaultUserGroupID") return [];
      return [
        { ID: "U300", FullName: "Carlo Neri", DefaultUserGroupID: "G1" }, // colonna Active assente
        { ID: "U400", FullName: "Anna Gialli", Active: "true", DefaultUserGroupID: "G1" },
      ];
    },
  };
  const lk = makeLookups(hda, kv);
  await lk.restore();
  const r = await lk.usersOfGroups(["G1"]);
  assert.deepEqual(r.activeIds, ["U400"]);
  const byId = Object.fromEntries(lk.all("users").map((u) => [u.id, u]));
  assert.equal(byId.U300.inactive, true);
  assert.equal(byId.U400.inactive, false, "Active 'true' (testo) riconosciuto");
});

test("lookups.usersOfGroups: un risultato parziale (interrogazione per gruppo fallita) non va in cache", async () => {
  let failG2 = true;
  let relFail = true;
  let calls = 0;
  const hda = {
    async projection(ent, conds) {
      calls++;
      const c = conds[0];
      if (c.property === "Relations.UserGroup.ID") {
        if (relFail) throw http503();
        return [];
      }
      if (c.op === "in") throw new HdaError("Il portale ha rifiutato la richiesta: operatore in non supportato");
      if (c.value === "G2" && failG2) throw http503();
      return c.value === "G1"
        ? [{ ID: "U1", FullName: "Mario Rossi", Active: true, DefaultUserGroupID: "G1" }]
        : [{ ID: "U2", FullName: "Luca Bianchi", Active: true, DefaultUserGroupID: "G2" }];
    },
  };
  const lk = makeLookups(hda, memKv());
  const r1 = await lk.usersOfGroups(["G1", "G2"]);
  assert.deepEqual(r1.activeIds, ["U1"]);
  // G2 e la relazione tornano disponibili: si interroga di nuovo (niente cache del risultato parziale)
  failG2 = false;
  relFail = false;
  calls = 0;
  const r2 = await lk.usersOfGroups(["G1", "G2"]);
  assert.deepEqual(r2.activeIds, ["U1", "U2"]);
  assert.ok(calls > 0);
  assert.ok(calls >= 4, "anche la relazione Relations.UserGroup.ID viene riprovata dopo il 503");
  // risultato completo: ora la cache vale
  calls = 0;
  const r3 = await lk.usersOfGroups(["G1", "G2"]);
  assert.deepEqual(r3.activeIds, ["U1", "U2"]);
  assert.equal(calls, 0);
});

test("lookups: label/userGroupLabel/resolveUserGroups trovano l'operatore anche con la grafia del ticket", async () => {
  const calls = [];
  const hda = {
    async projection(ent, conds) {
      calls.push(ent);
      if (ent === "User") return [{ ID: "P2430X", FullName: "BIANCHI PAOLO", Active: true, DefaultUserGroupID: "G1", "DefaultUserGroup.Description": "Paghe" }];
      if (ent === "UserGroup") return [{ ID: "G1", Description: "Paghe", Active: true }];
      return [];
    },
    async getObject(coll) {
      calls.push("get " + coll);
      return null;
    },
  };
  const lk = makeLookups(hda, memKv());
  lk.harvest([{ ownerUserId: "p2430x", ownerUser: "Bianchi Paolo" }]);
  assert.equal(lk.label("users", "p2430x"), "Bianchi Paolo");
  await lk.search("users", "bianchi");
  assert.deepEqual(lk.all("users").map((u) => u.id), ["P2430X"], "una sola voce, con la grafia del server");
  assert.equal(lk.label("users", "p2430x"), "BIANCHI PAOLO");
  assert.equal(lk.label("users", " P2430X "), "BIANCHI PAOLO");
  assert.equal(lk.userGroupLabel("p2430x"), "Paghe");
  calls.length = 0;
  assert.deepEqual(await lk.resolveUserGroups(["p2430x"]), { p2430x: "Paghe" }, "chiave del risultato = grafia richiesta");
  assert.equal(calls.length, 0, "nessuna richiesta: il reparto è già noto");
  assert.equal(lk.label("groups", "G1"), "Paghe");
});

test("lookups.resolveUserGroups: dopo un errore passeggero l'operatore non viene segnato 'senza reparto'", async () => {
  let down = true;
  let calls = 0;
  const hda = {
    async projection(ent, conds) {
      calls++;
      if (down) throw http503();
      if (ent === "User") return [{ ID: "P5555X", FullName: "ROSSI ANNA", Active: true }];
      if (ent === "UserGroup" && conds[0].property === "Relations.User.ID") return [{ ID: "G9", Description: "Analisi Paghe", Active: true }];
      return [];
    },
    async getObject() {
      calls++;
      if (down) throw http503();
      return { ID: "P5555X", FullName: "ROSSI ANNA", Active: true };
    },
  };
  const lk = makeLookups(hda, memKv());
  assert.deepEqual(await lk.resolveUserGroups(["P5555X"]), {});
  down = false;
  calls = 0;
  assert.deepEqual(await lk.resolveUserGroups(["P5555X"]), { P5555X: "Analisi Paghe" }, "si riprova e si usa anche la relazione UserGroup");
  assert.ok(calls > 0);
});

test("lookups: ogni elenco completo resta valido 7 giorni dal proprio caricamento (anche col formato salvato precedente)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const now = shiftNow();
  try {
    const kv = memKv();
    let groupCalls = 0;
    const hda = {
      async projection(ent) {
        if (ent === "UserGroup") {
          groupCalls++;
          return [{ ID: "G1", Description: "Paghe", Active: true }];
        }
        return [];
      },
      async treeData() {
        return [{ id: "F1", text: "Cartella" }];
      },
    };
    // giorno 0: gruppi
    const lk0 = makeLookups(hda, kv);
    await lk0.restore();
    assert.equal(await lk0.loadFull("groups"), true);
    t.mock.timers.tick(1500);
    const full0 = kv.raw.get("lookups").full;
    assert.deepEqual(full0.loadedAt, { groups: now.base });
    assert.equal(full0.at, now.base, "formato precedente ancora scritto (istante più vecchio)");
    assert.equal(full0.loaded.groups, true);
    // giorno 6: cartelle KB (non allunga la validità dei gruppi)
    now.set(6 * DAY);
    const lk6 = makeLookups(hda, kv);
    await lk6.restore();
    assert.equal(lk6.loaded.groups, true);
    assert.equal(await lk6.loadFull("catalogFolders"), true);
    t.mock.timers.tick(1500);
    assert.deepEqual(kv.raw.get("lookups").full.loadedAt, { groups: now.base, catalogFolders: now.base + 6 * DAY });
    assert.equal(kv.raw.get("lookups").full.at, now.base, "per chi legge solo 'at' vale l'istante più vecchio");
    // giorno 12: i gruppi (giorno 0) sono scaduti, le cartelle (giorno 6) no
    now.set(12 * DAY);
    const lk12 = makeLookups(hda, kv);
    await lk12.restore();
    assert.equal(lk12.loaded.groups, false);
    assert.equal(lk12.loaded.catalogFolders, true);
    groupCalls = 0;
    assert.equal(await lk12.loadFull("groups"), true);
    assert.equal(groupCalls, 1, "i gruppi si riscaricano");

    // formato precedente { at, loaded }: si legge ancora (solo i valori true di elenchi noti)
    const old = memKv();
    await old.kvSet("lookups", { at: Date.now(), groupsVer: 2, full: { at: Date.now() - 2 * DAY, loaded: { groups: true, users: false, sconosciuto: true } } });
    const lkOld = makeLookups(hda, old);
    await lkOld.restore();
    assert.equal(lkOld.loaded.groups, true);
    assert.equal(lkOld.loaded.users, false);
    assert.equal("sconosciuto" in lkOld.loaded, false);
    const expired = memKv();
    await expired.kvSet("lookups", { at: Date.now(), groupsVer: 2, full: { at: Date.now() - 8 * DAY, loaded: { groups: true } } });
    const lkExp = makeLookups(hda, expired);
    await lkExp.restore();
    assert.equal(lkExp.loaded.groups, false);
  } finally {
    now.restore();
  }
});

test("lookups: un salvataggio fallito non lascia promesse rifiutate e si ripete al salvataggio successivo", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    const saved = [];
    let fail = true;
    const logs = [];
    const lk = makeLookups({}, {
      kvGet: async (_k, fb) => fb,
      kvSet: async (k, v) => {
        if (fail) throw new Error("QuotaExceededError");
        saved.push([k, v]);
      },
      log: (m) => logs.push(m),
    });
    lk.harvest([{ ownerGroupId: "G1", ownerGroup: "Paghe" }]);
    t.mock.timers.tick(1500);
    await new Promise((r) => setImmediate(r));
    assert.ok(logs.some((m) => /salvataggio elenchi/.test(m)));
    fail = false;
    lk.harvest([]); // nessun dato nuovo: si salva perché il salvataggio precedente non è riuscito
    t.mock.timers.tick(1500);
    await new Promise((r) => setImmediate(r));
    assert.equal(saved.length, 1);
    assert.equal(saved[0][1].groups[0].label, "Paghe");
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
