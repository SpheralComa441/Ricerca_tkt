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
