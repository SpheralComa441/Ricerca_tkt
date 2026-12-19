import test from "node:test";
import assert from "node:assert/strict";

import { emptyFilters, isUnconstrained, hasNarrowingFilter, buildConditions, describeFilters, openStatusIds } from "../lib/filters.js";
import { formatTouchMsDate } from "../lib/kb.js";
import { makeLookups } from "../lib/lookups.js";
import { searchParticipatingGroups } from "../lib/participating.js";
import { makeRowReader } from "../lib/rows.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function memKv() {
  const m = new Map();
  return {
    kvGet: async (k, fb) => (m.has(k) ? m.get(k) : fb),
    kvSet: async (k, v) => { m.set(k, v); },
  };
}

test("filters: participatingGroups viene riconosciuto come filtro restrittivo, descritto nei chip e omesso da buildConditions", () => {
  const f = { ...emptyFilters(), participatingGroups: [{ id: "G100", label: "Paghe Infinity" }] };
  assert.equal(isUnconstrained(f), false);
  assert.equal(hasNarrowingFilter(f), true);
  assert.deepEqual(describeFilters(f), [{ key: "participatingGroups", label: "Gruppo partecipante: Paghe Infinity" }]);
  assert.deepEqual(buildConditions(f), [{ property: "id", value: "1", op: "eq", extKey: "TICKETDOMAIN", id: "Domain" }]);
});

test("lookups.usersOfGroups: risolve operatori via DefaultUserGroupID, gruppi secondari e utente corrente senza farsi inquinare da harvest()", async () => {
  const kv = memKv();
  await kv.kvSet("lookups", {
    at: Date.now(),
    users: [{ id: "U_STALE", label: "Stale v527", groups: ["G100", "G999"], defaultGroupId: "G999" }],
  });
  const hda = {
    async projection(ent, conds) {
      assert.equal(ent, "User");
      const p = conds[0] && conds[0].property;
      if (p === "DefaultUserGroupID") {
        return [
          { ID: "U1", FullName: "Laura Verdi", Active: true, DefaultUserGroupID: "G100" },
          { ID: "U_OLD", FullName: "Vecchio Operatore", Active: false, DefaultUserGroupID: "G100" },
        ];
      }
      if (p === "Relations.UserGroup.ID") {
        return [
          { ID: "U_SEC", FullName: "Marco Sec", Active: true, DefaultUserGroupID: "G999" },
        ];
      }
      return [];
    },
  };
  const lookups = makeLookups(hda, kv);
  await lookups.restore();
  // Ticket trasferito: harvest deve raccogliere il nome per l'autocompletamento senza inserire U_EXT tra i membri di G100
  lookups.harvest([
    { ownerGroupId: "G100", ownerGroup: "Paghe Infinity", ownerUserId: "U_EXT", ownerUser: "Operatore Altro Gruppo" },
  ]);
  assert.equal(lookups.label("users", "U_EXT"), "Operatore Altro Gruppo");

  const res = await lookups.usersOfGroups(["G100"], { currentUserId: "U_ME", defaultGroupId: "G100" });
  assert.equal(res.allIds[0], "U_ME", "utente corrente al primo posto");
  assert.ok(res.allIds.includes("U1") && res.allIds.includes("U_SEC") && res.allIds.includes("U_OLD"));
  assert.equal(res.allIds.includes("U_EXT"), false, "harvest() non deve inquinare i membri del gruppo G100");
  assert.equal(res.allIds.includes("U_STALE"), false, "restore() deve ripulire i gruppi non autorevoli senza groupsVer >= 2");
  assert.deepEqual(res.activeIds.includes("U_OLD"), false, "activeIds esclude utenti disattivati");
  assert.ok(res.activeIds.includes("U1") && res.activeIds.includes("U_ME") && res.activeIds.includes("U_SEC"));
});

test("searchParticipatingGroups: unisce Gruppo owner, Assegnato a, MODIFIEDTICKET (auto-calibrazione pipe → single) e conversazioni", async () => {
  const tickets = {
    "101Z": { c23: "101Z", c45: "Ticket owner G100", c37: "G100", c36: "Paghe", c8: "G100", c7: "Paghe", c9: "U1", c10: "Laura", c38: "U1", c35: "Laura" },
    "102Z": { c23: "102Z", c45: "Ticket assegnato a G100", c37: "G200", c36: "Contab", c8: "G100", c7: "Paghe", c9: "U2", c10: "Paolo", c38: "U3", c35: "Giulia" },
    "103Z": { c23: "103Z", c45: "Ticket modificato da U1 (ora su G300)", c37: "G300", c36: "HR", c8: "G300", c7: "HR", c9: "U4", c10: "Marco", c38: "U4", c35: "Marco" },
    "104Z": { c23: "104Z", c45: "Ticket commentato in nota interna da U2", c37: "G300", c36: "HR", c8: "G300", c7: "HR", c9: "U4", c10: "Marco", c38: "U4", c35: "Marco" },
    "199Z": { c23: "199Z", c45: "Altro ticket non coinvolto", c37: "G300", c36: "HR", c8: "G300", c7: "HR", c9: "U4", c10: "Marco", c38: "U4", c35: "Marco" },
  };
  const modCalls = [];
  const rowReader = makeRowReader(null);
  const kv = memKv();

  const hda = {
    currentUserId: "U1",
    async projection(ent, conds) {
      if (ent === "User") {
        return [
          { ID: "U1", FullName: "Laura", Active: true, DefaultUserGroupID: "G100" },
          { ID: "U2", FullName: "Paolo", Active: true, DefaultUserGroupID: "G100" },
        ];
      }
      if (ent === "TicketConversationItem") {
        return [{ TicketID: "104Z" }, { TicketID: "101Z" }];
      }
      return [];
    },
    async listData(_col, { conditions = [] }) {
      const findP = (p) => conditions.find((c) => c.property === p);
      const findK = (k) => conditions.find((c) => c.extKey === k);
      if (findP("OwnerUserGroupID")) {
        const g = findP("OwnerUserGroupID").value.split("|");
        const rows = Object.values(tickets).filter((t) => g.includes(t.c37));
        return { rows, total: rows.length };
      }
      if (findP("AssignedUserGroupID")) {
        const g = findP("AssignedUserGroupID").value.split("|");
        const rows = Object.values(tickets).filter((t) => g.includes(t.c8));
        return { rows, total: rows.length };
      }
      if (findK("MODIFIEDTICKET")) {
        const val = String(findK("MODIFIEDTICKET").value);
        modCalls.push(val);
        // Simula Touch reale che non accetta "|" in MODIFIEDTICKET e risponde solo sul singolo ID
        if (val.includes("|")) return { rows: [], total: 0 };
        if (val === "U1") return { rows: [tickets["101Z"], tickets["103Z"]], total: 2 };
        return { rows: [], total: 0 };
      }
      if (findP("ID")) {
        const ids = findP("ID").value.split("|");
        const rows = ids.map((id) => tickets[id]).filter(Boolean);
        return { rows, total: rows.length };
      }
      return { rows: [], total: 0 };
    },
  };

  const lookups = makeLookups(hda, kv);
  const caps = { defaultGroupId: "G100" };
  const filters = { ...emptyFilters(), participatingGroups: [{ id: "G100", label: "Paghe" }] };
  const res = await searchParticipatingGroups(hda, {
    filters,
    size: 50,
    fetchLimit: 50,
    readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
    verifyRows: async (rows) => rows,
    lookups,
    caps,
  });

  const ids = res.rows.map((r) => r.id).sort();
  assert.deepEqual(ids, ["101Z", "102Z", "103Z", "104Z"], "trovati e deduplicati tutti i 4 casi, escluso 199Z");
  assert.equal(caps.modifiedByMode, "single", "autocalibrato su single quando pipe restituisce 0 ma il singolo operatore trova righe");
  assert.ok(modCalls.includes("U1|U2") && modCalls.includes("U1"));
});

test("searchParticipatingGroups: rispetta Gruppo owner esplicito combinato con Gruppo partecipante e fallback parole in Oggetto", async () => {
  const tickets = {
    "201Z": { c23: "201Z", c45: "cedolino G100 owner", c37: "G100", c8: "G100", c9: "U1", c38: "U1", c40: "ciao" },
    "202Z": { c23: "202Z", c45: "cedolino G300 con intervento U1", c37: "G300", c8: "G300", c9: "U4", c38: "U4", c40: "nessuna parola qui" },
  };
  const rowReader = makeRowReader(null);
  const kv = memKv();

  const hda = {
    async projection(ent, conds) {
      if (ent === "User") return [{ ID: "U1", FullName: "Laura", Active: true, DefaultUserGroupID: "G100" }];
      if (ent === "TicketConversationItem") {
        const tidC = conds.find((c) => c.property === "TicketID");
        if (tidC && tidC.value.includes("202Z")) return [{ TicketID: "202Z", UserID: "U1" }];
        return [];
      }
      return [];
    },
    async listData(_col, { conditions = [] }) {
      const ownerC = conditions.find((c) => c.property === "OwnerUserGroupID");
      const subjC = conditions.find((c) => c.property === "Subject");
      let rows = Object.values(tickets);
      if (ownerC) rows = rows.filter((t) => ownerC.value.split("|").includes(t.c37));
      if (conditions.find((c) => c.property === "AssignedUserGroupID")) {
        const vals = conditions.find((c) => c.property === "AssignedUserGroupID").value.split("|");
        rows = rows.filter((t) => vals.includes(t.c8));
      }
      if (conditions.find((c) => c.extKey === "MODIFIEDTICKET")) {
        rows = rows.filter((t) => t.c23 === "201Z"); // solo 201Z
      }
      if (conditions.find((c) => c.property === "FullText")) {
        rows = rows.filter((t) => /cedolino/i.test(t.c40));
      }
      if (subjC) {
        const w = subjC.value.replace(/%/g, "").toLowerCase();
        rows = rows.filter((t) => t.c45.toLowerCase().includes(w));
      }
      return { rows, total: rows.length };
    },
  };

  const lookups = makeLookups(hda, kv);
  const filters = {
    ...emptyFilters(),
    text: "cedolino",
    ownerGroups: [{ id: "G300", label: "HR" }],
    participatingGroups: [{ id: "G100", label: "Paghe" }],
  };
  const res = await searchParticipatingGroups(hda, {
    filters,
    size: 50,
    fetchLimit: 50,
    readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
    verifyRows: async (rows) => rows,
    fallbackToSubject: (f) => ({ ...f, text: "", subject: [f.subject, f.text].filter(Boolean).join(" ") }),
    lookups,
    caps: {},
  });

  assert.deepEqual(res.rows.map((r) => r.id), ["202Z"], "deve mantenere il vincolo AND su ownerGroups=G300 e trovare 202Z dall'oggetto + conversazione");
});

test("searchParticipatingGroups: trova operatori secondari del gruppo in TicketConversationItem anche se DefaultUserGroupID è un altro gruppo", async () => {
  const tickets = {
    "305Z": { c23: "305Z", c45: "Ticket gestito da G300 con nota di operatore secondario", c37: "G300", c8: "G300", c9: "U4", c38: "U4" },
    "306Z": { c23: "306Z", c45: "Altro ticket solo G300", c37: "G300", c8: "G300", c9: "U4", c38: "U4" },
  };
  const convQueries = [];
  const rowReader = makeRowReader(null);
  const kv = memKv();

  const hda = {
    async projection(ent, conds) {
      if (ent === "User") {
        const p = conds[0] && conds[0].property;
        if (p === "Relations.UserGroup.ID") {
          return [{ ID: "U_SEC", FullName: "Operatore Secondario", Active: true, DefaultUserGroupID: "G999" }];
        }
        return [];
      }
      if (ent === "TicketConversationItem") {
        convQueries.push(conds);
        const userC = conds.find((c) => c.property === "UserID");
        if (userC && userC.value.split("|").includes("U_SEC")) {
          return [{ TicketID: "305Z" }];
        }
        return [];
      }
      return [];
    },
    async listData(_col, { conditions = [] }) {
      const idC = conditions.find((c) => c.property === "ID");
      if (idC) {
        const rows = idC.value.split("|").map((id) => tickets[id]).filter(Boolean);
        return { rows, total: rows.length };
      }
      return { rows: [], total: 0 };
    },
  };

  const lookups = makeLookups(hda, kv);
  const res = await searchParticipatingGroups(hda, {
    filters: { ...emptyFilters(), participatingGroups: [{ id: "G100", label: "Paghe" }] },
    size: 50,
    fetchLimit: 50,
    readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
    verifyRows: async (rows) => rows,
    lookups,
    caps: {},
  });

  assert.ok(convQueries.some((q) => q.some((c) => c.property === "UserID" && c.value.includes("U_SEC"))), "deve interrogare UserID includendo U_SEC");
  assert.deepEqual(res.rows.map((r) => r.id), ["305Z"]);
});

test("searchParticipatingGroups: interroga sia AssignedUserGroupID che AssignedUserOrGroupID (ASSIGNEDUSER_NORMAL_VISIBILITY) e rispetta assigned esplicito", async () => {
  const tickets = {
    "401Z": { c23: "401Z", c45: "Assegnato via gruppo", c37: "G300", c8: "G100", c9: "U2", c38: "U4" },
    "402Z": { c23: "402Z", c45: "In coda gruppo senza AssignedUserGroupID", c37: "G300", c8: "", c9: "G100", c38: "U4" },
    "403Z": { c23: "403Z", c45: "Non di U2", c37: "G300", c8: "G100", c9: "U9", c38: "U4" },
  };
  const rowReader = makeRowReader(null);
  const kv = memKv();

  const hda = {
    async projection() { return []; },
    async listData(_col, { conditions = [] }) {
      const ownerC = conditions.find((c) => c.property === "OwnerUserGroupID");
      const agC = conditions.find((c) => c.property === "AssignedUserGroupID");
      const orC = conditions.find((c) => c.property === "AssignedUserOrGroupID");
      let rows = Object.values(tickets);
      if (ownerC) rows = rows.filter((t) => ownerC.value.split("|").includes(t.c37));
      if (agC) rows = rows.filter((t) => agC.value.split("|").includes(t.c8));
      if (orC) rows = rows.filter((t) => orC.value.split("|").includes(t.c9));
      return { rows, total: rows.length };
    },
  };

  const lookups = makeLookups(hda, kv);
  const res1 = await searchParticipatingGroups(hda, {
    filters: { ...emptyFilters(), participatingGroups: [{ id: "G100", label: "Paghe" }] },
    size: 50,
    fetchLimit: 50,
    readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
    verifyRows: async (rows) => rows,
    lookups,
    caps: {},
  });
  assert.deepEqual(res1.rows.map((r) => r.id).sort(), ["401Z", "402Z", "403Z"], "deve unire AssignedUserGroupID e AssignedUserOrGroupID");

  const res2 = await searchParticipatingGroups(hda, {
    filters: {
      ...emptyFilters(),
      participatingGroups: [{ id: "G100", label: "Paghe" }],
      assigned: [{ id: "U2", label: "Paolo" }],
    },
    size: 50,
    fetchLimit: 50,
    readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
    verifyRows: async (rows) => rows,
    lookups,
    caps: {},
  });
  assert.deepEqual(res2.rows.map((r) => r.id), ["401Z"], "con Assegnato a esplicito (U2) non sovrascrive AssignedUserOrGroupFilter ed esclude 402Z/403Z");
});

test("searchParticipatingGroups: paginazione coerente su 3 pagine (hasMore vero finché restano righe)", async () => {
  const all = [1, 2, 3, 4, 5].map((n) => ({ c23: `50${n}Z`, c45: `T${n}`, c37: "G100", c8: "G100", c9: "U1", c38: "U1" }));
  const rowReader = makeRowReader(null);
  const kv = memKv();

  const hda = {
    async projection() { return []; },
    async listData(_col, { conditions = [], start = 0, limit = 50 }) {
      const ownerC = conditions.find((c) => c.property === "OwnerUserGroupID");
      if (!ownerC) return { rows: [], total: 0 };
      const slice = all.slice(start, start + limit);
      return { rows: slice, total: all.length };
    },
  };

  const lookups = makeLookups(hda, kv);
  const baseOpts = {
    filters: { ...emptyFilters(), participatingGroups: [{ id: "G100", label: "Paghe" }] },
    size: 2,
    fetchLimit: 2,
    readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
    verifyRows: async (rows) => rows,
    lookups,
    caps: {},
  };

  const p1 = await searchParticipatingGroups(hda, { ...baseOpts, page: 1, more: false });
  assert.deepEqual(p1.rows.map((r) => r.id), ["501Z", "502Z"]);
  assert.equal(p1.hasMore, true);

  const p2 = await searchParticipatingGroups(hda, { ...baseOpts, page: 2, more: true });
  assert.deepEqual(p2.rows.map((r) => r.id), ["503Z", "504Z"]);
  assert.equal(p2.hasMore, true);

  const p3 = await searchParticipatingGroups(hda, { ...baseOpts, page: 3, more: true });
  assert.deepEqual(p3.rows.map((r) => r.id), ["505Z"]);
  assert.equal(p3.hasMore, false);
});

test("lookups.resolveUserGroups: risolve reparto via Projection e fallback GetObjectAndDescription (Test/Analisi) con cache", async () => {
  const kv = memKv();
  const calls = [];
  const hda = {
    async projection(entity, conds, cols) {
      calls.push(`proj:${entity}:${cols.join(",")}`);
      if (entity === "User" && cols.includes("DefaultUserGroup.Description")) {
        throw new Error("Invalid column DefaultUserGroup.Description");
      }
      if (entity === "User") {
        // Projection restituisce solo P7274X (gruppo visibile), NON P7404X (Analisi) né P8153X (Test)
        return [{ ID: "P7274X", FullName: "VARRIALE MARIANGELA", Active: true, DefaultUserGroupID: "G10663HR" }];
      }
      if (entity === "UserGroup") {
        const want = String((conds[0] && conds[0].value) || "").split("|");
        if (want.includes("G10663HR")) return [{ ID: "G10663HR", Description: "Paghe Infinity - Paghe Web P", Active: true }];
        return [];
      }
      return [];
    },
    async getObject(entity, id) {
      calls.push(`getObj:${entity}:${id}`);
      if (entity === "Users" && id === "P7404X") return { ID: "P7404X", FullName: "CASAGRANDE CARLO", DefaultUserGroupID: "G_ANA", Active: true };
      if (entity === "Users" && id === "P8153X") return { ID: "P8153X", FullName: "SEGADELLI PAULO", DefaultUserGroupID: "G_TST", Active: true };
      if (entity === "UserGroups" && id === "G_ANA") return { ID: "G_ANA", Description: "Analisi Paghe", Active: true };
      if (entity === "UserGroups" && id === "G_TST") return { ID: "G_TST", Description: "Test Paghe", Active: true };
      return null;
    },
  };

  const lookups = makeLookups(hda, kv);
  const res = await lookups.resolveUserGroups(["P7274X", "P7404X", "P8153X", "#BB#", "CP"]);
  assert.deepEqual(res, {
    P7274X: "Paghe Infinity - Paghe Web P",
    P7404X: "Analisi Paghe",
    P8153X: "Test Paghe",
  });
  assert.equal(lookups.userGroupLabel("P7404X"), "Analisi Paghe");
  assert.equal(lookups.userGroupLabel("P8153X"), "Test Paghe");
  assert.equal(lookups.userGroupLabel("#BB#"), "");

  // Seconda chiamata sugli stessi operatori: 0 chiamate di rete (tutto in cache)
  const before = calls.length;
  const res2 = await lookups.resolveUserGroups(["P7274X", "P7404X", "P8153X"]);
  assert.equal(calls.length, before, "nessuna richiesta di rete per operatori già in cache");
  assert.deepEqual(res2, res);
});

test("searchParticipatingGroups: se il portale rifiuta la colonna di ordinamento, riprova senza sort e restituisce i risultati", async () => {
  const rowReader = makeRowReader(null);
  const kv = memKv();
  const sortsTried = [];
  const hda = {
    async projection() { return []; },
    async listData(_col, { conditions = [], sort = [] }) {
      sortsTried.push(sort);
      if (sort && sort.length && sort[0].property === "c2") {
        throw new Error("Il portale ha rifiutato la richiesta: L'ordinamento richiesto non è disponibile, cambiare la colonna di ordinamento oppure resettare la griglia.");
      }
      const ownerC = conditions.find((c) => c.property === "OwnerUserGroupID");
      if (!ownerC) return { rows: [], total: 0 };
      return { rows: [{ c23: "901Z", c45: "Ticket recuperato", c37: "G100" }], total: 1 };
    },
  };
  const lookups = makeLookups(hda, kv);
  const res = await searchParticipatingGroups(hda, {
    filters: { ...emptyFilters(), participatingGroups: [{ id: "G100", label: "Paghe" }] },
    size: 50,
    fetchLimit: 50,
    sort: [{ property: "c2", direction: "DESC" }],
    readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
    verifyRows: async (rows) => rows,
    lookups,
    caps: {},
  });
  assert.deepEqual(res.rows.map((r) => r.id), ["901Z"]);
  assert.ok(sortsTried.some((s) => s.length === 1 && s[0].property === "c2"));
  assert.ok(sortsTried.some((s) => s.length === 0));
});

test("lookups.usersOfGroups: riusa la cache in memoria per lo stesso gruppo e aggiorna con force: true", async () => {
  const kv = memKv();
  let calls = 0;
  const hda = {
    async projection(ent, conds) {
      assert.equal(ent, "User");
      calls++;
      const p = conds[0] && conds[0].property;
      if (p === "DefaultUserGroupID") return [{ ID: "U1", FullName: "Laura Verdi", Active: true, DefaultUserGroupID: "G100" }];
      if (p === "Relations.UserGroup.ID") return [{ ID: "U2", FullName: "Marco Sec", Active: true, DefaultUserGroupID: "G999" }];
      return [];
    },
  };
  const lookups = makeLookups(hda, kv);
  const r1 = await lookups.usersOfGroups(["G100"]);
  assert.deepEqual(r1.allIds, ["U1", "U2"]);
  assert.equal(calls, 2);

  // Seconda chiamata sullo stesso gruppo: 0 nuove chiamate di rete
  const r2 = await lookups.usersOfGroups(["G100"]);
  assert.deepEqual(r2.allIds, ["U1", "U2"]);
  assert.equal(calls, 2, "nessuna chiamata di rete entro il TTL della cache");

  // Con force: true aggiorna dal portale
  const r3 = await lookups.usersOfGroups(["G100"], { force: true });
  assert.deepEqual(r3.allIds, ["U1", "U2"]);
  assert.equal(calls, 4, "force: true ricarica gli operatori dal portale");
});

test("searchParticipatingGroups: recupera in parallelo più batch da 40 ID dalle conversazioni senza perdere risultati", async () => {
  const rowReader = makeRowReader(null);
  const kv = memKv();
  const tickets = {};
  const convRows = [];
  for (let i = 1; i <= 55; i++) {
    const id = `${7000 + i}Z`;
    tickets[id] = { c23: id, c45: `Ticket conv ${i}`, c37: "G300", c8: "G300", c9: "U9", c38: "U9" };
    convRows.push({ TicketID: id });
  }
  const idBatchSizes = [];
  const hda = {
    async projection(ent) {
      if (ent === "User") return [{ ID: "U1", FullName: "Laura", Active: true, DefaultUserGroupID: "G100" }];
      if (ent === "TicketConversationItem") return convRows;
      return [];
    },
    async listData(_col, { conditions = [] }) {
      const idC = conditions.find((c) => c.property === "ID");
      if (idC) {
        const ids = idC.value.split("|");
        idBatchSizes.push(ids.length);
        return { rows: ids.map((id) => tickets[id]).filter(Boolean), total: ids.length };
      }
      return { rows: [], total: 0 };
    },
  };
  const lookups = makeLookups(hda, kv);
  const res = await searchParticipatingGroups(hda, {
    filters: { ...emptyFilters(), participatingGroups: [{ id: "G100", label: "Paghe" }] },
    size: 50,
    fetchLimit: 50,
    readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
    verifyRows: async (rows) => rows,
    lookups,
    caps: {},
  });
  assert.equal(res.rows.length, 55);
  assert.deepEqual(idBatchSizes.sort((a, b) => b - a), [40, 15]);
});

test("lookups.usersOfGroups: persiste la cache operatori del gruppo su IndexedDB (restore → 0 chiamate di rete)", async () => {
  const kv = memKv();
  let calls = 0;
  const hda = {
    async projection(ent, conds) {
      assert.equal(ent, "User");
      calls++;
      const p = conds[0] && conds[0].property;
      if (p === "DefaultUserGroupID") {
        return [
          { ID: "U1", FullName: "Laura Verdi", Active: true, DefaultUserGroupID: "G100" },
          { ID: "U_OFF", FullName: "Ex Operatore", Active: false, DefaultUserGroupID: "G100" },
        ];
      }
      if (p === "Relations.UserGroup.ID") {
        return [{ ID: "U2", FullName: "Marco Sec", Active: true, DefaultUserGroupID: "G999" }];
      }
      return [];
    },
  };

  const lk1 = makeLookups(hda, kv);
  const r1 = await lk1.usersOfGroups(["G100"]);
  assert.deepEqual(r1.allIds, ["U1", "U2", "U_OFF"]);
  assert.deepEqual(r1.activeIds, ["U1", "U2"]);
  assert.equal(calls, 2);

  await new Promise((r) => setTimeout(r, 1700)); // attende scheduleSave() (1,5 s)
  const saved = await kv.kvGet("lookups", null);
  assert.ok(saved && Array.isArray(saved.groupUsers) && saved.groupUsers.length === 1, "groupUsers salvato in kv");

  // Nuova istanza dopo riavvio estensione: restore() ricarica groupUsersCache senza chiamare il portale
  const lk2 = makeLookups(hda, kv);
  await lk2.restore();
  const r2 = await lk2.usersOfGroups(["G100"]);
  assert.deepEqual(r2.allIds, ["U1", "U2", "U_OFF"]);
  assert.deepEqual(r2.activeIds, ["U1", "U2"]);
  assert.equal(calls, 2, "nessuna chiamata di rete dopo restore() entro il TTL");

  // force: true forza comunque l'aggiornamento dal portale
  const r3 = await lk2.usersOfGroups(["G100"], { force: true });
  assert.deepEqual(r3.allIds, ["U1", "U2", "U_OFF"]);
  assert.equal(calls, 4);
});

test("searchParticipatingGroups (solo filtro Gruppo partecipante, modalità single): non blocca conversazioni, finestra LastChange 180g, max 6 operatori prioritizzati e activeIds", async () => {
  const rowReader = makeRowReader(null);
  const kv = memKv();
  const events = [];
  const modQueries = [];
  let convCondsSeen = null;
  let convLimitSeen = 0;

  const users = [];
  for (let i = 1; i <= 10; i++) {
    users.push({ ID: `U${String(i).padStart(2, "0")}`, FullName: `Op ${i}`, Active: true, DefaultUserGroupID: "G100" });
  }
  users.push({ ID: "U_OFF", FullName: "Disattivo", Active: false, DefaultUserGroupID: "G100" });

  const tickets = {
    "601Z": { c23: "601Z", c45: "Owner G100", c37: "G100", c8: "G100", c9: "U01", c38: "U01" },
    "602Z": { c23: "602Z", c45: "Assegnato G100", c37: "G200", c8: "G100", c9: "U02", c38: "U02" },
    "603Z": { c23: "603Z", c45: "Nota recente U09", c37: "G300", c8: "G300", c9: "U99", c38: "U99" },
    "604Z": { c23: "604Z", c45: "Nota vecchia U08", c37: "G300", c8: "G300", c9: "U99", c38: "U99" },
    "605Z": { c23: "605Z", c45: "Modificato da U09", c37: "G300", c8: "G300", c9: "U99", c38: "U99" },
  };
  const now = Date.now();
  const ms = (daysAgo) => `/Date(${now - daysAgo * 86400000})/`;

  const hda = {
    currentUserId: "U01",
    async projection(ent, conds, _cols, limit) {
      if (ent === "User") {
        const p = conds[0] && conds[0].property;
        return p === "DefaultUserGroupID" ? users : [];
      }
      if (ent === "TicketConversationItem") {
        convCondsSeen = conds;
        convLimitSeen = limit;
        // 604Z è più vecchio ma compare prima: deve essere riordinato per FirstUpdate DESC (603Z prima di 604Z)
        return [
          { TicketID: "604Z", UserID: "U08", FirstUpdate: ms(20) },
          { TicketID: "603Z", UserID: "U09", FirstUpdate: ms(1) },
          { TicketID: "601Z", UserID: "U09", FirstUpdate: ms(2) },
        ];
      }
      return [];
    },
    async listData(_col, { conditions = [], limit = 50 }) {
      const findP = (p) => conditions.find((c) => c.property === p);
      const findK = (k) => conditions.find((c) => c.extKey === k);
      if (findP("OwnerUserGroupID")) return { rows: [tickets["601Z"]], total: 1 };
      if (findP("AssignedUserGroupID")) return { rows: [tickets["602Z"]], total: 1 };
      if (findP("AssignedUserOrGroupID")) return { rows: [], total: 0 };
      if (findP("ID")) {
        const ids = findP("ID").value.split("|");
        events.push(`conv_fetch:${ids.join(",")}`);
        return { rows: ids.map((id) => tickets[id]).filter(Boolean), total: ids.length };
      }
      if (findK("MODIFIEDTICKET")) {
        const uid = findK("MODIFIEDTICKET").value;
        events.push(`mod:${uid}`);
        modQueries.push({ uid, limit, hasLastChange: Boolean(findP("LastChange")) });
        if (uid === "U09") return { rows: [tickets["605Z"]], total: 1 };
        return { rows: [], total: 0 };
      }
      return { rows: [], total: 0 };
    },
  };

  const lookups = makeLookups(hda, kv);
  const caps = { defaultGroupId: "G100", modifiedByMode: "single" };
  const res = await searchParticipatingGroups(hda, {
    filters: { ...emptyFilters(), participatingGroups: [{ id: "G100", label: "Analisi Paghe" }] },
    size: 50,
    fetchLimit: 50,
    sort: [{ property: "c20", direction: "DESC" }],
    readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
    verifyRows: async (rows) => rows,
    lookups,
    caps,
    onPart: (k) => events.push(`part:${k}`),
  });

  assert.deepEqual(res.rows.map((r) => r.id).sort(), ["601Z", "602Z", "603Z", "604Z", "605Z"]);

  // TicketConversationItem usa solo activeIds (esclude U_OFF) e limit 500
  const userCond = convCondsSeen.find((c) => c.property === "UserID");
  assert.ok(userCond && !userCond.value.includes("U_OFF"), "convScanP esclude operatori disattivati quando non c'è filtro data");
  assert.equal(convLimitSeen, 500, "convScanP usa limit 500 quando Gruppo partecipante è l'unico filtro");

  // Ordine FirstUpdate DESC: 603Z (1g fa) prima di 604Z (20g fa), saltando 601Z già noto da leg1P
  assert.ok(events.includes("conv_fetch:603Z,604Z"), `atteso conv_fetch:603Z,604Z in ${JSON.stringify(events)}`);

  // Ramo 4 (pg_conv) viene emesso PRIMA che parta MODIFIEDTICKET
  const convPartIdx = events.indexOf("part:pg_conv");
  const firstModIdx = events.findIndex((e) => e.startsWith("mod:"));
  assert.ok(convPartIdx !== -1 && firstModIdx !== -1 && convPartIdx < firstModIdx, `pg_conv deve precedere MODIFIEDTICKET: ${JSON.stringify(events)}`);

  // MODIFIEDTICKET: max 6 operatori, finestra LastChange, limit compatto, priorità a U01 (me) + U09, U08 (attivi in conv)
  assert.equal(modQueries.length, 6, "single pool limitato a 6 operatori");
  assert.ok(modQueries.every((q) => q.hasLastChange), "ogni query MODIFIEDTICKET applica finestra LastChange");
  assert.ok(modQueries.every((q) => q.limit <= 20), "limit compatto per operatore");
  const queriedUids = modQueries.map((q) => q.uid);
  assert.equal(queriedUids[0], "U01", "currentUserId al primo posto");
  assert.ok(queriedUids.slice(1, 3).includes("U09") && queriedUids.slice(1, 3).includes("U08"), `operatori attivi in conv prioritizzati: ${JSON.stringify(queriedUids)}`);
});

test("searchParticipatingGroups: timeout su MODIFIEDTICKET condivide il fallback (aperti) tra gli operatori successivi", async () => {
  const rowReader = makeRowReader(null);
  const kv = memKv();
  const notices = [];
  const modAttempts = [];
  const users = ["U1", "U2", "U3", "U4", "U5"].map((id) => ({ ID: id, FullName: id, Active: true, DefaultUserGroupID: "G100" }));
  const tickets = {
    "801Z": { c23: "801Z", c45: "Aperto U1", c37: "G300", c8: "G300", c9: "U9", c38: "U9" },
    "804Z": { c23: "804Z", c45: "Aperto U4", c37: "G300", c8: "G300", c9: "U9", c38: "U9" },
  };

  const hda = {
    async projection(ent, conds) {
      if (ent === "User" && conds[0] && conds[0].property === "DefaultUserGroupID") return users;
      return [];
    },
    async listData(_col, { conditions = [] }) {
      const mod = conditions.find((c) => c.extKey === "MODIFIEDTICKET");
      if (!mod) return { rows: [], total: 0 };
      const uid = mod.value;
      const hasStatus = conditions.some((c) => c.property === "TicketStatusID");
      modAttempts.push({ uid, hasStatus });
      if (!hasStatus) throw new Error("Si è verificato un errore durante il caricamento dei dati (timeout)");
      if (uid === "U1") return { rows: [tickets["801Z"]], total: 1 };
      if (uid === "U4") return { rows: [tickets["804Z"]], total: 1 };
      return { rows: [], total: 0 };
    },
  };

  const lookups = makeLookups(hda, kv);
  const res = await searchParticipatingGroups(hda, {
    filters: { ...emptyFilters(), participatingGroups: [{ id: "G100", label: "Paghe" }] },
    size: 50,
    fetchLimit: 50,
    sort: [{ property: "c20", direction: "DESC" }],
    readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
    verifyRows: async (rows) => rows,
    lookups,
    caps: { modifiedByMode: "single" },
    onNotice: (m) => notices.push(m),
  });

  assert.deepEqual(res.rows.map((r) => r.id).sort(), ["801Z", "804Z"]);
  assert.equal(notices.length, 1, "avviso timeout mostrato una sola volta");
  // Gli operatori della seconda ondata (U4, U5) devono partire subito con il filtro aperti senza subire un nuovo timeout
  const u4Attempts = modAttempts.filter((a) => a.uid === "U4");
  const u5Attempts = modAttempts.filter((a) => a.uid === "U5");
  assert.deepEqual(u4Attempts, [{ uid: "U4", hasStatus: true }], "U4 riusa subito il fallback aperti senza timeout");
  assert.deepEqual(u5Attempts, [{ uid: "U5", hasStatus: true }], "U5 riusa subito il fallback aperti senza timeout");
});

test("searchParticipatingGroups: gruppo inattivo da oltre 180 giorni ripete MODIFIEDTICKET senza finestra temporale solo se trova 0 ticket", async () => {
  const rowReader = makeRowReader(null);
  const kv = memKv();
  const modCalls = [];
  const oldTicket = { c23: "999Z", c45: "Ticket storico 2024", c37: "G300", c8: "G300", c9: "U9", c38: "U9" };

  const hda = {
    async projection(ent, conds) {
      if (ent === "User" && conds[0] && conds[0].property === "DefaultUserGroupID") {
        return [{ ID: "U1", FullName: "Laura", Active: true, DefaultUserGroupID: "G100" }];
      }
      return [];
    },
    async listData(_col, { conditions = [] }) {
      const mod = conditions.find((c) => c.extKey === "MODIFIEDTICKET");
      if (!mod) return { rows: [], total: 0 };
      const hasLastChange = conditions.some((c) => c.property === "LastChange");
      modCalls.push({ uid: mod.value, hasLastChange });
      // Finestra 180g vuota, storico completo contiene 999Z
      if (hasLastChange) return { rows: [], total: 0 };
      return { rows: [oldTicket], total: 1 };
    },
  };

  const lookups = makeLookups(hda, kv);
  const res = await searchParticipatingGroups(hda, {
    filters: { ...emptyFilters(), participatingGroups: [{ id: "G100", label: "Gruppo Storico" }] },
    size: 50,
    fetchLimit: 50,
    sort: [{ property: "c20", direction: "DESC" }],
    readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
    verifyRows: async (rows) => rows,
    lookups,
    caps: { modifiedByMode: "single" },
  });

  assert.deepEqual(res.rows.map((r) => r.id), ["999Z"]);
  assert.deepEqual(modCalls, [
    { uid: "U1", hasLastChange: true },
    { uid: "U1", hasLastChange: false },
  ], "prima finestra veloce 180g, poi 1 solo fallback storico quando 0 risultati");
});

test("searchParticipatingGroups (parola + Gruppo partecipante senza date/stato, modalità single): salta Subject LIKE se FullText basta, finestra 365g, max 6 operatori e hasMore coerente", async () => {
  const rowReader = makeRowReader(null);
  const kv = memKv();
  const events = [];
  const modQueries = [];
  let subjectLikeCalls = 0;

  const users = [];
  for (let i = 1; i <= 10; i++) {
    users.push({ ID: `U${String(i).padStart(2, "0")}`, FullName: `Op ${i}`, Active: true, DefaultUserGroupID: "G200" });
  }
  const now = Date.now();
  const ms = (daysAgo) => `/Date(${now - daysAgo * 86400000})/`;

  // 18 ticket trovati via conversazioni/MODIFIEDTICKET (>= 15 → Subject LIKE saltato, >= 10 → nessun deepMod)
  const tickets = {};
  const convRows = [];
  for (let i = 1; i <= 16; i++) {
    const id = `${8100 + i}Z`;
    tickets[id] = { c23: id, c45: `Caso malattia ${i}`, c37: "G300", c8: "G300", c9: "U99", c38: "U99" };
    convRows.push({ TicketID: id, UserID: i <= 10 ? "U09" : "U08", FirstUpdate: ms(i) });
  }
  const modTickets = [];
  for (let i = 1; i <= 15; i++) {
    const id = `${8200 + i}Z`;
    tickets[id] = { c23: id, c45: `Modificato malattia ${i}`, c37: "G300", c8: "G300", c9: "U99", c38: "U99" };
    modTickets.push(tickets[id]);
  }

  const hda = {
    currentUserId: "U01",
    async projection(ent, conds) {
      if (ent === "User" && conds[0] && conds[0].property === "DefaultUserGroupID") return users;
      if (ent === "TicketConversationItem") return convRows;
      return [];
    },
    async listData(_col, { conditions = [], limit = 50 }) {
      const findP = (p) => conditions.find((c) => c.property === p);
      const findK = (k) => conditions.find((c) => c.extKey === k);
      if (findP("Subject")) {
        subjectLikeCalls++;
        return { rows: [], total: 0 };
      }
      if (findP("ID")) {
        const ids = findP("ID").value.split("|");
        events.push("conv_fetch");
        return { rows: ids.map((id) => tickets[id]).filter(Boolean), total: ids.length };
      }
      if (findK("MODIFIEDTICKET")) {
        const uid = findK("MODIFIEDTICKET").value;
        events.push(`mod:${uid}`);
        modQueries.push({ uid, limit, hasLastChange: Boolean(findP("LastChange")) });
        if (uid === "U09") return { rows: modTickets.slice(0, limit), total: 80 };
        return { rows: [], total: 0 };
      }
      return { rows: [], total: 0 };
    },
  };

  const lookups = makeLookups(hda, kv);
  const res = await searchParticipatingGroups(hda, {
    filters: { ...emptyFilters(), text: "malattia", participatingGroups: [{ id: "G200", label: "Centro studi" }] },
    size: 50,
    fetchLimit: 50,
    sort: [{ property: "c20", direction: "DESC" }],
    readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
    verifyRows: async (rows) => rows,
    fallbackToSubject: (f) => ({ ...f, text: "", subject: f.text }),
    lookups,
    caps: { modifiedByMode: "single" },
    onPart: (k) => events.push(`part:${k}`),
  });

  assert.equal(subjectLikeCalls, 0, "salta Subject LIKE globale quando FullText ha già trovato >= 15 ticket");
  assert.equal(modQueries.length, 6, "single pool limitato a 6 operatori");
  assert.ok(modQueries.every((q) => q.hasLastChange), "MODIFIEDTICKET applica finestra indicizzata LastChange (365g)");
  assert.ok(modQueries.every((q) => q.limit <= 20), "limit compatto per operatore");
  assert.equal(modQueries[0].uid, "U01", "utente corrente al primo posto");
  assert.ok(modQueries.slice(1, 3).map((q) => q.uid).includes("U09"), "operatore attivo nelle conversazioni prioritizzato");
  assert.ok(events.indexOf("part:pg_conv") < events.findIndex((e) => e.startsWith("mod:")), "pg_conv emesso prima di MODIFIEDTICKET");
  assert.equal(res.hasMore, true, "hasMore vero quando un operatore riempie perUserLim con total > perUserLim");
  assert.equal(res.rows.length, 31);
});

test("searchParticipatingGroups (parola rara + Gruppo partecipante senza date/stato): con pochi risultati esegue Subject LIKE e fallback storico MODIFIEDTICKET", async () => {
  const rowReader = makeRowReader(null);
  const kv = memKv();
  const modCalls = [];
  const partsSeen = [];
  const tickets = {
    "8301Z": { c23: "8301Z", c45: "Parola rara solo in oggetto", c37: "G300", c8: "G300", c9: "U9", c38: "U9" },
    "8302Z": { c23: "8302Z", c45: "Ticket storico 2023", c37: "G300", c8: "G300", c9: "U9", c38: "U9" },
  };

  const hda = {
    async projection(ent, conds) {
      if (ent === "User" && conds[0] && conds[0].property === "DefaultUserGroupID") {
        return [{ ID: "U1", FullName: "Laura", Active: true, DefaultUserGroupID: "G200" }];
      }
      if (ent === "TicketConversationItem") {
        const tidC = conds.find((c) => c.property === "TicketID");
        if (tidC && tidC.value.includes("8301Z")) return [{ TicketID: "8301Z", UserID: "U1" }];
      }
      return [];
    },
    async listData(_col, { conditions = [] }) {
      const findP = (p) => conditions.find((c) => c.property === p);
      const findK = (k) => conditions.find((c) => c.extKey === k);
      if (findP("Subject")) return { rows: [tickets["8301Z"]], total: 1 };
      if (findK("MODIFIEDTICKET")) {
        const hasLastChange = Boolean(findP("LastChange"));
        modCalls.push({ uid: findK("MODIFIEDTICKET").value, hasLastChange });
        if (hasLastChange) return { rows: [], total: 0 };
        return { rows: [tickets["8302Z"]], total: 1 };
      }
      return { rows: [], total: 0 };
    },
  };

  const lookups = makeLookups(hda, kv);
  const res = await searchParticipatingGroups(hda, {
    filters: { ...emptyFilters(), text: "codice_raro_xyz", participatingGroups: [{ id: "G200", label: "Centro studi" }] },
    size: 50,
    fetchLimit: 50,
    sort: [{ property: "c20", direction: "DESC" }],
    readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
    verifyRows: async (rows) => rows,
    fallbackToSubject: (f) => ({ ...f, text: "", subject: f.text }),
    lookups,
    caps: { modifiedByMode: "single" },
    onPart: (k) => partsSeen.push(k),
  });

  assert.deepEqual(res.rows.map((r) => r.id).sort(), ["8301Z", "8302Z"]);
  assert.ok(partsSeen.includes("pg_sub"), "eseguito fallback Subject LIKE quando FullText ha < 15 risultati");
  assert.ok(partsSeen.includes("pg_mod_deep"), "eseguito fallback storico MODIFIEDTICKET con partKey dedicato quando < 10 risultati");
  assert.deepEqual(modCalls, [
    { uid: "U1", hasLastChange: true },
    { uid: "U1", hasLastChange: false },
  ]);
});

// ---------------------------------------------------------------------------------------------------------------
// Paginazione "Mostra altri" (cursore pgCursor), errori per operatore, caps, fallback aperti, attese del Ramo 4a
// ---------------------------------------------------------------------------------------------------------------

const groupUsers = (ids, groupId = "G100") => ids.map((id) => ({ ID: id, FullName: `Op ${id}`, Active: true, DefaultUserGroupID: groupId }));
const plainTicket = (id) => ({ c23: id, c45: `Ticket ${id}`, c37: "G300", c8: "G300", c9: "U99", c38: "U99" });

/** Legge tutte le pagine come main.js / fetchAllRows: il cursore passa da una pagina all'altra (anche via JSON, come in cache). */
async function readAllPages(hda, baseOpts, maxPages = 6) {
  const pages = [];
  let pgCursor = null;
  for (let page = 1; page <= maxPages; page++) {
    const res = await searchParticipatingGroups(hda, { ...baseOpts, page, more: page > 1, pgCursor });
    pages.push(res);
    pgCursor = JSON.parse(JSON.stringify(res.pgCursor));
    if (!res.hasMore) break;
  }
  return pages;
}

function countSeen(pages) {
  const seen = new Set();
  let dup = 0;
  for (const p of pages) {
    for (const r of p.rows) {
      if (seen.has(r.id)) dup++;
      seen.add(r.id);
    }
  }
  return { seen, dup };
}

test("searchParticipatingGroups (modalità single): 'Mostra altri' prosegue ogni operatore da dove si era fermato (240 ticket tutti raggiungibili, nessun doppione)", async () => {
  const rowReader = makeRowReader(null);
  const kv = memKv();
  const users = groupUsers(["U1", "U2", "U3", "U4", "U5", "U6"]);
  const byUser = {};
  for (const u of users) byUser[u.ID] = Array.from({ length: 40 }, (_, i) => plainTicket(`${u.ID}-${String(i).padStart(2, "0")}Z`));
  const modCalls = [];
  const hda = {
    async projection(ent, conds) {
      if (ent === "User" && conds[0] && conds[0].property === "DefaultUserGroupID") return users;
      return [];
    },
    async listData(_col, { conditions = [], start = 0, limit = 50 }) {
      const mod = conditions.find((c) => c.extKey === "MODIFIEDTICKET");
      if (!mod) return { rows: [], total: 0 };
      modCalls.push(`${mod.value} start=${start} limit=${limit}`);
      const all = byUser[mod.value] || [];
      return { rows: all.slice(start, start + limit), total: all.length };
    },
  };
  const lookups = makeLookups(hda, kv);
  const caps = { modifiedByMode: "single" };
  const pages = await readAllPages(hda, {
    filters: { ...emptyFilters(), statuses: ["S5"], participatingGroups: [{ id: "G100", label: "Paghe" }] },
    size: 50,
    fetchLimit: 50,
    sort: [{ property: "c20", direction: "DESC" }],
    readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
    verifyRows: async (rows) => rows,
    lookups,
    caps,
  });

  assert.equal(pages[0].rows.length, 90, "pagina 1: 15 ticket per ognuno dei 6 operatori");
  assert.equal(pages[0].hasMore, true);
  assert.deepEqual(pages[0].pgCursor.mod.map((m) => m.next), [15, 15, 15, 15, 15, 15]);
  const { seen, dup } = countSeen(pages);
  assert.equal(seen.size, 240, "tutti i ticket modificati dagli operatori sono raggiungibili con 'Mostra altri'");
  assert.equal(dup, 0, "nessun ticket ripetuto tra le pagine");
  assert.equal(pages.length, 2);
  assert.equal(pages[1].hasMore, false);
  assert.equal(pages[1].pgCursor, null, "nessun cursore quando non c'è altro da leggere");
  assert.deepEqual(modCalls.filter((c) => c.startsWith("U1 ")), ["U1 start=0 limit=15", "U1 start=15 limit=50"]);
  assert.equal(caps.modifiedByMode, "single");
});

test("searchParticipatingGroups (solo Gruppo partecipante, modalità single): 'Mostra altri' interroga gli stessi operatori della pagina 1, nella stessa finestra LastChange", async () => {
  const rowReader = makeRowReader(null);
  const kv = memKv();
  const ids = ["U01", "U02", "U03", "U04", "U05", "U06", "U07", "U08"];
  const users = groupUsers(ids);
  const byUser = {};
  for (const id of ids) byUser[id] = Array.from({ length: 30 }, (_, i) => plainTicket(`${id}-${String(i).padStart(2, "0")}Z`));
  const now = Date.now();
  const ms = (daysAgo) => `/Date(${now - daysAgo * 86400000})/`;
  const modCalls = [];
  const hda = {
    currentUserId: "U01",
    async projection(ent, conds) {
      if (ent === "User") return conds[0] && conds[0].property === "DefaultUserGroupID" ? users : [];
      if (ent === "TicketConversationItem") {
        return [
          { TicketID: "X1Z", UserID: "U07", FirstUpdate: ms(1) },
          { TicketID: "X2Z", UserID: "U08", FirstUpdate: ms(2) },
        ];
      }
      return [];
    },
    async listData(_col, { conditions = [], start = 0, limit = 50 }) {
      const mod = conditions.find((c) => c.extKey === "MODIFIEDTICKET");
      if (!mod) return { rows: [], total: 0 };
      const lc = conditions.find((c) => c.property === "LastChange");
      modCalls.push({ uid: mod.value, start, limit, lastChange: lc ? lc.value : null });
      const all = byUser[mod.value] || [];
      return { rows: all.slice(start, start + limit), total: all.length };
    },
  };
  const lookups = makeLookups(hda, kv);
  const pages = await readAllPages(hda, {
    filters: { ...emptyFilters(), participatingGroups: [{ id: "G100", label: "Paghe" }] },
    size: 50,
    fetchLimit: 50,
    sort: [{ property: "c20", direction: "DESC" }],
    readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
    verifyRows: async (rows) => rows,
    lookups,
    caps: { modifiedByMode: "single" },
  });

  assert.equal(pages.length, 2);
  assert.match(pages[0].pgCursor.updFrom, /^\d{4}-\d{2}-\d{2}$/, "il cursore porta la data esatta della finestra della pagina 1");
  const page1 = modCalls.filter((c) => c.start === 0);
  const page2 = modCalls.filter((c) => c.start > 0);
  const expectedUids = ["U01", "U02", "U03", "U04", "U07", "U08"];
  assert.deepEqual(page1.map((c) => c.uid).sort(), expectedUids, "pagina 1: utente corrente + attivi nelle conversazioni (max 6)");
  assert.equal(page1[0].uid, "U01");
  assert.deepEqual(page2.map((c) => c.uid).sort(), expectedUids, "pagina 2: gli stessi operatori, non i primi 6 dell'elenco");
  assert.ok(page2.every((c) => c.start === 15 && c.limit === 50), JSON.stringify(page2));
  const windows = new Set(modCalls.map((c) => c.lastChange));
  assert.equal(windows.size, 1, "stessa finestra LastChange su tutte le pagine");
  assert.ok([...windows][0], "finestra LastChange presente anche con 'Mostra altri'");
  const { seen, dup } = countSeen(pages);
  assert.equal(seen.size, 6 * 30);
  assert.equal(dup, 0);
});

test("searchParticipatingGroups (solo Gruppo partecipante, MODIFIEDTICKET pipe): 'Mostra altri' resta nella finestra LastChange della pagina 1", async () => {
  const rowReader = makeRowReader(null);
  const kv = memKv();
  const users = groupUsers(["U1", "U2"]);
  const owned = Array.from({ length: 200 }, (_, i) => ({ ...plainTicket(`O${String(i).padStart(3, "0")}Z`), c37: "G100" }));
  const windowed = Array.from({ length: 30 }, (_, i) => plainTicket(`W${String(i).padStart(2, "0")}Z`));
  const fullHistory = Array.from({ length: 300 }, (_, i) => plainTicket(`F${String(i).padStart(3, "0")}Z`));
  const modCalls = [];
  const hda = {
    async projection(ent, conds) {
      if (ent === "User" && conds[0] && conds[0].property === "DefaultUserGroupID") return users;
      return [];
    },
    async listData(_col, { conditions = [], start = 0, limit = 50 }) {
      if (conditions.find((c) => c.property === "OwnerUserGroupID")) return { rows: owned.slice(start, start + limit), total: owned.length };
      const mod = conditions.find((c) => c.extKey === "MODIFIEDTICKET");
      if (!mod) return { rows: [], total: 0 };
      const lc = conditions.find((c) => c.property === "LastChange");
      modCalls.push({ value: mod.value, start, limit, lastChange: lc ? lc.value : null });
      const src = lc ? windowed : fullHistory;
      return { rows: src.slice(start, start + limit), total: src.length };
    },
  };
  const lookups = makeLookups(hda, kv);
  const caps = { modifiedByMode: "pipe" };
  const baseOpts = {
    filters: { ...emptyFilters(), participatingGroups: [{ id: "G100", label: "Paghe" }] },
    size: 50,
    fetchLimit: 50,
    readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
    verifyRows: async (rows) => rows,
    lookups,
    caps,
  };
  const p1 = await searchParticipatingGroups(hda, { ...baseOpts, page: 1, more: false });
  assert.equal(p1.hasMore, true);
  assert.match(p1.pgCursor.updFrom, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(p1.pgCursor.mod, null, "Ramo 3 in modalità pipe: paginazione normale");
  const p2 = await searchParticipatingGroups(hda, { ...baseOpts, page: 2, more: true, pgCursor: JSON.parse(JSON.stringify(p1.pgCursor)) });

  assert.equal(modCalls.length, 2);
  assert.ok(modCalls[0].lastChange && modCalls[0].lastChange === modCalls[1].lastChange, `stessa finestra: ${JSON.stringify(modCalls)}`);
  assert.deepEqual(modCalls.map((c) => c.start), [0, 50]);
  const ids1 = new Set(p1.rows.map((r) => r.id));
  assert.ok(p2.rows.every((r) => !ids1.has(r.id)), "nessun doppione tra pagina 1 e 2");
  assert.ok(!p2.rows.some((r) => r.id.startsWith("F")), "la pagina 2 non salta allo storico completo");
  assert.equal(p2.rows.length, 50);
  assert.equal(p2.pgCursor.updFrom, p1.pgCursor.updFrom, "la finestra resta la stessa anche per la pagina 3");
});

test("searchParticipatingGroups: dopo il fallback sullo storico completo 'Mostra altri' prosegue sullo storico (cursore senza finestra)", async () => {
  const rowReader = makeRowReader(null);
  const kv = memKv();
  const fullHistory = Array.from({ length: 120 }, (_, i) => plainTicket(`H${String(i).padStart(3, "0")}Z`));
  const modCalls = [];
  const hda = {
    async projection(ent, conds) {
      if (ent === "User" && conds[0] && conds[0].property === "DefaultUserGroupID") return groupUsers(["U1"]);
      return [];
    },
    async listData(_col, { conditions = [], start = 0, limit = 50 }) {
      const mod = conditions.find((c) => c.extKey === "MODIFIEDTICKET");
      if (!mod) return { rows: [], total: 0 };
      const hasLastChange = conditions.some((c) => c.property === "LastChange");
      modCalls.push({ start, hasLastChange });
      if (hasLastChange) return { rows: [], total: 0 };
      return { rows: fullHistory.slice(start, start + limit), total: fullHistory.length };
    },
  };
  const lookups = makeLookups(hda, kv);
  const pages = await readAllPages(hda, {
    filters: { ...emptyFilters(), participatingGroups: [{ id: "G100", label: "Gruppo storico" }] },
    size: 50,
    fetchLimit: 50,
    readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
    verifyRows: async (rows) => rows,
    lookups,
    caps: {},
  });
  assert.deepEqual(pages[0].pgCursor, { updFrom: "", mod: null });
  assert.deepEqual(modCalls, [
    { start: 0, hasLastChange: true },
    { start: 0, hasLastChange: false },
    { start: 50, hasLastChange: false },
    { start: 100, hasLastChange: false },
  ]);
  const { seen, dup } = countSeen(pages);
  assert.equal(seen.size, 120);
  assert.equal(dup, 0);
});

test("searchParticipatingGroups (modalità single): un operatore in errore non fa sparire i ticket degli altri, avvisa una volta e viene riprovato con 'Mostra altri'", async () => {
  const rowReader = makeRowReader(null);
  const kv = memKv();
  const users = groupUsers(["U1", "U2", "U3", "U4"]);
  const owned = Array.from({ length: 200 }, (_, i) => ({ ...plainTicket(`O${String(i).padStart(3, "0")}Z`), c37: "G100" }));
  const byUser = {};
  for (const u of users) byUser[u.ID] = Array.from({ length: 5 }, (_, i) => plainTicket(`${u.ID}-M${i}Z`));
  let u2Fails = true;
  const modCalls = [];
  const parts = [];
  const notices = [];
  const hda = {
    async projection(ent, conds) {
      if (ent === "User" && conds[0] && conds[0].property === "DefaultUserGroupID") return users;
      return [];
    },
    async listData(_col, { conditions = [], start = 0, limit = 50 }) {
      if (conditions.find((c) => c.property === "OwnerUserGroupID")) return { rows: owned.slice(start, start + limit), total: owned.length };
      const mod = conditions.find((c) => c.extKey === "MODIFIEDTICKET");
      if (!mod) return { rows: [], total: 0 };
      modCalls.push(`${mod.value}@${start}`);
      if (mod.value === "U2" && u2Fails) {
        u2Fails = false;
        throw new Error("Il portale ha rifiutato la richiesta: Timeout expired. The timeout period elapsed prior to completion of the operation.");
      }
      const all = byUser[mod.value] || [];
      return { rows: all.slice(start, start + limit), total: all.length };
    },
  };
  const lookups = makeLookups(hda, kv);
  const baseOpts = {
    filters: { ...emptyFilters(), statuses: ["S5"], participatingGroups: [{ id: "G100", label: "Paghe" }] },
    size: 50,
    fetchLimit: 50,
    readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
    verifyRows: async (rows) => rows,
    lookups,
    caps: { modifiedByMode: "single" },
    onPart: (k, rows) => parts.push({ k, n: rows.length }),
    onNotice: (m) => notices.push(m),
  };
  const p1 = await searchParticipatingGroups(hda, { ...baseOpts, page: 1, more: false });
  const modIds1 = p1.rows.map((r) => r.id).filter((id) => /-M\dZ$/.test(id)).sort();
  assert.deepEqual(modIds1, [...byUser.U1, ...byUser.U3, ...byUser.U4].map((t) => t.c23).sort(), "restano i ticket di U1, U3, U4");
  assert.equal(notices.length, 1, "un solo avviso");
  assert.match(notices[0], /1 operatore del gruppo su 4/);
  assert.equal(parts.filter((p) => p.k === "pg_mod").pop().n, 15, "l'ultimo parziale pg_mod non azzera le righe già mostrate");
  assert.deepEqual(p1.pgCursor.mod, [{ uid: "U2", next: 0 }], "l'operatore in errore resta nel cursore per riprovarlo");

  const p2 = await searchParticipatingGroups(hda, { ...baseOpts, page: 2, more: true, pgCursor: p1.pgCursor });
  const modIds2 = p2.rows.map((r) => r.id).filter((id) => /-M\dZ$/.test(id)).sort();
  assert.deepEqual(modIds2, byUser.U2.map((t) => t.c23).sort(), "'Mostra altri' recupera i ticket di U2");
  assert.deepEqual(modCalls.filter((c) => c.startsWith("U2")), ["U2@0", "U2@0"]);
  assert.equal(modCalls.filter((c) => c.startsWith("U1")).length, 1, "U1 esaurito alla pagina 1: non viene richiesto di nuovo");
});

test("searchParticipatingGroups: se tutti gli operatori del pool single falliscono restano gli altri rami, con un avviso e senza ripetere il pool", async () => {
  const rowReader = makeRowReader(null);
  const kv = memKv();
  const users = groupUsers(["U1", "U2", "U3"]);
  const owner = [{ ...plainTicket("O1Z"), c37: "G100" }, { ...plainTicket("O2Z"), c37: "G100" }];
  const singleCalls = [];
  const notices = [];
  const hda = {
    async projection(ent, conds) {
      if (ent === "User" && conds[0] && conds[0].property === "DefaultUserGroupID") return users;
      return [];
    },
    async listData(_col, { conditions = [], limit = 50 }) {
      if (conditions.find((c) => c.property === "OwnerUserGroupID")) return { rows: owner, total: owner.length };
      const mod = conditions.find((c) => c.extKey === "MODIFIEDTICKET");
      if (!mod) return { rows: [], total: 0 };
      const v = String(mod.value);
      if (v.includes("|")) return { rows: [], total: 0 }; // la lista u1|u2 non trova niente (sonda compresa)
      if (limit === 1) return { rows: [], total: 3 }; // sonda sul singolo operatore: ha ticket
      singleCalls.push(v);
      throw new Error("Il portale ha risposto 500");
    },
  };
  const lookups = makeLookups(hda, kv);
  const caps = {};
  const res = await searchParticipatingGroups(hda, {
    filters: { ...emptyFilters(), statuses: ["S5"], participatingGroups: [{ id: "G100", label: "Paghe" }] },
    size: 50,
    fetchLimit: 50,
    readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
    verifyRows: async (rows) => rows,
    lookups,
    caps,
    onNotice: (m) => notices.push(m),
  });
  assert.deepEqual(res.rows.map((r) => r.id), ["O1Z", "O2Z"]);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /3 operatori del gruppo su 3/);
  assert.deepEqual(singleCalls.sort(), ["U1", "U2", "U3"], "ogni operatore interrogato una sola volta (il pool non viene ripetuto)");
  assert.equal(caps.modifiedByMode, "single", "autocalibrazione riuscita (sonde senza errori): single salvato");
});

test("searchParticipatingGroups: dopo un errore fatale le richieste MODIFIEDTICKET ancora in volo non aggiornano più i risultati parziali", async () => {
  const rowReader = makeRowReader(null);
  const kv = memKv();
  const users = groupUsers(["U1", "U2", "U3", "U4", "U5"]);
  const hda = {
    async projection(ent, conds) {
      if (ent === "User" && conds[0] && conds[0].property === "DefaultUserGroupID") return users;
      return [];
    },
    async listData(_col, { conditions = [] }) {
      const mod = conditions.find((c) => c.extKey === "MODIFIEDTICKET");
      if (!mod) return { rows: [], total: 0 };
      if (mod.value === "U1") {
        const e = new Error("Sessione di HDA TOUCH scaduta");
        e.name = "AuthError";
        throw e;
      }
      await sleep(50);
      return { rows: [plainTicket(`${mod.value}-1Z`), plainTicket(`${mod.value}-2Z`)], total: 2 };
    },
  };
  const lookups = makeLookups(hda, kv);
  let done = false;
  const late = [];
  await assert.rejects(
    searchParticipatingGroups(hda, {
      filters: { ...emptyFilters(), statuses: ["S5"], participatingGroups: [{ id: "G100", label: "Paghe" }] },
      size: 50,
      fetchLimit: 50,
      readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
      verifyRows: async (rows) => rows,
      lookups,
      caps: { modifiedByMode: "single" },
      onPart: (k) => {
        if (done) late.push(k);
      },
      onNotice: (m) => {
        if (done) late.push(m);
      },
    }),
    (e) => e.name === "AuthError",
  );
  done = true;
  await sleep(120);
  assert.deepEqual(late, [], "nessun onPart/onNotice dopo la fine della ricerca");
});

test("searchParticipatingGroups: un timeout su AssignedUserGroupID / AssignedUserOrGroupID non spegne per sempre le proprietà in caps (un errore di proprietà sì)", async () => {
  const rowReader = makeRowReader(null);
  const kv = memKv();
  const tickets = {
    "401Z": { c23: "401Z", c45: "Assegnato via gruppo", c37: "G300", c8: "G100", c9: "U2", c38: "U4" },
    "402Z": { c23: "402Z", c45: "In coda gruppo", c37: "G300", c8: "", c9: "G100", c38: "U4" },
  };
  const fail = { group: "", orGroup: "" };
  const errFor = (kind) =>
    kind === "timeout"
      ? new Error("Il portale ha rifiutato la richiesta: Timeout expired. The timeout period elapsed prior to completion of the operation.")
      : new Error("Il portale ha rifiutato la richiesta: Invalid column name 'AssignedUserGroupID'.");
  const hda = {
    async projection() { return []; },
    async listData(_col, { conditions = [] }) {
      const agC = conditions.find((c) => c.property === "AssignedUserGroupID");
      const orC = conditions.find((c) => c.property === "AssignedUserOrGroupID" && c.id === "AssignedUserOrGroupFilter" && c.value === "G100");
      let rows = Object.values(tickets);
      if (agC) {
        if (fail.group) throw errFor(fail.group);
        rows = rows.filter((t) => agC.value.split("|").includes(t.c8));
      } else if (orC) {
        if (fail.orGroup) throw errFor(fail.orGroup);
        rows = rows.filter((t) => t.c9 === "G100");
      } else {
        return { rows: [], total: 0 };
      }
      return { rows, total: rows.length };
    },
  };
  const lookups = makeLookups(hda, kv);
  const opts = (caps, extra = {}) => ({
    filters: { ...emptyFilters(), statuses: ["S5"], participatingGroups: [{ id: "G100", label: "Paghe" }], ...extra },
    size: 50,
    fetchLimit: 50,
    readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
    verifyRows: async (rows) => rows,
    lookups,
    caps,
  });

  const caps = {};
  fail.group = "timeout";
  const r1 = await searchParticipatingGroups(hda, opts(caps));
  assert.deepEqual(r1.rows.map((r) => r.id), ["402Z"]);
  assert.equal(caps.assignedGroupProp, undefined, "timeout: AssignedUserGroupID non viene spento");
  fail.group = "";
  const r2 = await searchParticipatingGroups(hda, opts(caps));
  assert.deepEqual(r2.rows.map((r) => r.id).sort(), ["401Z", "402Z"], "con il portale di nuovo veloce 401Z torna a essere trovato");
  assert.equal(caps.assignedGroupProp, "group");

  const capsOr = {};
  fail.orGroup = "timeout";
  const r3 = await searchParticipatingGroups(hda, opts(capsOr));
  assert.deepEqual(r3.rows.map((r) => r.id), ["401Z"]);
  assert.equal(capsOr.assignedOrGroupOk, undefined, "timeout: AssignedUserOrGroupID non viene spento");
  fail.orGroup = "";

  const capsAssigned = {};
  fail.group = "timeout";
  await searchParticipatingGroups(hda, opts(capsAssigned, { assigned: [{ id: "U2", label: "Paolo" }] }));
  assert.equal(capsAssigned.assignedGroupProp, undefined, "timeout con 'Assegnato a': nessuna modifica a caps");

  const capsBad = {};
  fail.group = "invalid";
  fail.orGroup = "invalid";
  await searchParticipatingGroups(hda, opts(capsBad)).catch(() => null);
  assert.equal(capsBad.assignedGroupProp, "orGroup", "proprietà rifiutata dal portale: si passa ad AssignedUserOrGroupID");
  assert.equal(capsBad.assignedOrGroupOk, false);
});

test("searchParticipatingGroups: un timeout su MODIFIEDTICKET multi-utente usa i singoli operatori solo per quella ricerca, senza salvare 'single' in caps", async () => {
  const rowReader = makeRowReader(null);
  const kv = memKv();
  const users = groupUsers(["U1", "U2"]);
  let pipeError = "timeout";
  let probeError = false;
  const hda = {
    async projection(ent, conds) {
      if (ent === "User" && conds[0] && conds[0].property === "DefaultUserGroupID") return users;
      return [];
    },
    async listData(_col, { conditions = [], limit = 50 }) {
      const mod = conditions.find((c) => c.extKey === "MODIFIEDTICKET");
      if (!mod) return { rows: [], total: 0 };
      const v = String(mod.value);
      if (v.includes("|")) {
        if (limit === 1) {
          if (probeError) throw new Error("Il portale ha rifiutato la richiesta: Timeout expired.");
          return { rows: [], total: 0 };
        }
        if (pipeError === "timeout") throw new Error("Il portale ha rifiutato la richiesta: Timeout expired.");
        if (pipeError === "invalid") throw new Error("Il portale ha rifiutato la richiesta: valore non valido per MODIFIEDTICKET");
        return { rows: [], total: 0 };
      }
      if (limit === 1) return { rows: [], total: 1 };
      return { rows: [plainTicket(`${v}-1Z`)], total: 1 };
    },
  };
  const lookups = makeLookups(hda, kv);
  const opts = (caps) => ({
    filters: { ...emptyFilters(), statuses: ["S5"], participatingGroups: [{ id: "G100", label: "Paghe" }] },
    size: 50,
    fetchLimit: 50,
    readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
    verifyRows: async (rows) => rows,
    lookups,
    caps,
  });

  const capsPipe = { modifiedByMode: "pipe" };
  const r1 = await searchParticipatingGroups(hda, opts(capsPipe));
  assert.deepEqual(r1.rows.map((r) => r.id).sort(), ["U1-1Z", "U2-1Z"], "i ticket arrivano dai singoli operatori");
  assert.equal(capsPipe.modifiedByMode, "pipe", "timeout: la calibrazione pipe resta");

  pipeError = "invalid";
  const capsNew = {};
  await searchParticipatingGroups(hda, opts(capsNew));
  assert.equal(capsNew.modifiedByMode, "single", "lista rifiutata dal portale: single salvato");

  pipeError = "";
  probeError = true;
  const capsProbe = {};
  const r3 = await searchParticipatingGroups(hda, opts(capsProbe));
  assert.deepEqual(r3.rows.map((r) => r.id).sort(), ["U1-1Z", "U2-1Z"]);
  assert.equal(capsProbe.modifiedByMode, undefined, "sonda u1|u2 in timeout: single solo per questa ricerca");
});

test("searchParticipatingGroups: un timeout sulle conversazioni per gruppo (User.DefaultUserGroupID) non spegne caps.convUserGroupRel", async () => {
  const rowReader = makeRowReader(null);
  const kv = memKv();
  let convError = "timeout";
  const hda = {
    async projection(ent, conds) {
      if (ent === "TicketConversationItem" && conds.some((c) => c.property === "User.DefaultUserGroupID")) {
        throw new Error(convError === "timeout" ? "Il portale ha rifiutato la richiesta: Timeout expired." : "Il portale ha rifiutato la richiesta: Invalid column User.DefaultUserGroupID");
      }
      return [];
    },
    async listData() {
      return { rows: [], total: 0 };
    },
  };
  const lookups = makeLookups(hda, kv);
  const opts = (caps) => ({
    filters: { ...emptyFilters(), participatingGroups: [{ id: "G100", label: "Paghe" }] },
    size: 50,
    fetchLimit: 50,
    readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
    verifyRows: async (rows) => rows,
    lookups,
    caps,
  });
  const caps = {};
  await searchParticipatingGroups(hda, opts(caps));
  assert.equal(caps.convUserGroupRel, undefined);
  convError = "invalid";
  await searchParticipatingGroups(hda, opts(caps));
  assert.equal(caps.convUserGroupRel, false);
});

test("searchParticipatingGroups: il ripiego per timeout 'ticket aperti' usa gli stati aperti/in attesa (niente Chiuso, Risolto, Scartato)", async () => {
  const rowReader = makeRowReader(null);
  const kv = memKv();
  const statusValues = [];
  const hda = {
    async projection(ent, conds) {
      if (ent === "User" && conds[0] && conds[0].property === "DefaultUserGroupID") return groupUsers(["U1"]);
      return [];
    },
    async listData(_col, { conditions = [] }) {
      const mod = conditions.find((c) => c.extKey === "MODIFIEDTICKET");
      if (!mod) return { rows: [], total: 0 };
      const st = conditions.find((c) => c.property === "TicketStatusID");
      if (!st) throw new Error("Si è verificato un errore durante il caricamento dei dati (timeout)");
      statusValues.push(st.value);
      return { rows: [plainTicket("A1Z")], total: 1 };
    },
  };
  const lookups = makeLookups(hda, kv);
  const notices = [];
  const res = await searchParticipatingGroups(hda, {
    filters: { ...emptyFilters(), participatingGroups: [{ id: "G100", label: "Paghe" }] },
    size: 50,
    fetchLimit: 50,
    sort: [{ property: "c20", direction: "ASC" }],
    readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
    verifyRows: async (rows) => rows,
    lookups,
    caps: {},
    onNotice: (m) => notices.push(m),
  });
  assert.deepEqual(res.rows.map((r) => r.id), ["A1Z"]);
  assert.equal(statusValues.length, 1);
  const sent = statusValues[0].split("|");
  assert.deepEqual(sent, openStatusIds());
  for (const closed of ["S4", "S5", "S6"]) assert.ok(!sent.includes(closed), `${closed} non è uno stato aperto`);
  assert.ok(sent.includes("Z4C") && sent.includes("Z5C"), "Riaperto e Assegnato sono tra gli aperti");
  assert.match(notices[0], /ticket aperti/);
});

test("searchParticipatingGroups: con il solo 'Aperto fino al' le conversazioni sono cercate nella finestra che finisce a quella data", async () => {
  const rowReader = makeRowReader(null);
  const kv = memKv();
  let convConds = null;
  const inWindow = `/Date(${new Date(2023, 2, 10).getTime()})/`;
  const parseMs = (v) => Number(/\d+/.exec(v)[0]);
  const hda = {
    async projection(ent, conds) {
      if (ent === "User" && conds[0] && conds[0].property === "DefaultUserGroupID") return groupUsers(["U1"]);
      if (ent === "TicketConversationItem") {
        convConds = conds;
        const gt = conds.find((c) => c.property === "FirstUpdate" && c.op === "gt");
        const le = conds.find((c) => c.property === "FirstUpdate" && c.op === "le");
        const t = parseMs(inWindow);
        if ((!gt || t > parseMs(gt.value)) && (!le || t <= parseMs(le.value))) return [{ TicketID: "C1Z", UserID: "U1", FirstUpdate: inWindow }];
        return [];
      }
      return [];
    },
    async listData(_col, { conditions = [] }) {
      const idC = conditions.find((c) => c.property === "ID");
      if (idC && idC.value === "C1Z") return { rows: [plainTicket("C1Z")], total: 1 };
      return { rows: [], total: 0 };
    },
  };
  const lookups = makeLookups(hda, kv);
  const res = await searchParticipatingGroups(hda, {
    filters: { ...emptyFilters(), dateTo: "2023-03-31", participatingGroups: [{ id: "G100", label: "Paghe" }] },
    size: 50,
    fetchLimit: 50,
    readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
    verifyRows: async (rows) => rows,
    lookups,
    caps: {},
  });
  const gt = convConds.find((c) => c.property === "FirstUpdate" && c.op === "gt");
  const le = convConds.find((c) => c.property === "FirstUpdate" && c.op === "le");
  assert.equal(gt.value, formatTouchMsDate("2022-12-01", false), "inizio finestra: 120 giorni prima di 'Aperto fino al'");
  assert.equal(le.value, formatTouchMsDate("2023-03-31", true));
  assert.deepEqual(res.rows.map((r) => r.id), ["C1Z"]);
});

test("searchParticipatingGroups: il controllo conversazioni del fallback Oggetto riconosce anche i TicketID con spazi", async () => {
  const rowReader = makeRowReader(null);
  const kv = memKv();
  const hda = {
    async projection(ent, conds) {
      if (ent === "User" && conds[0] && conds[0].property === "DefaultUserGroupID") return groupUsers(["U1"], "G200");
      if (ent === "TicketConversationItem") {
        const tidC = conds.find((c) => c.property === "TicketID");
        if (tidC && tidC.value.includes("8401Z")) return [{ TicketID: "8401Z  ", UserID: "U1" }];
      }
      return [];
    },
    async listData(_col, { conditions = [] }) {
      if (conditions.find((c) => c.property === "Subject")) return { rows: [plainTicket("8401Z")], total: 1 };
      return { rows: [], total: 0 };
    },
  };
  const lookups = makeLookups(hda, kv);
  const res = await searchParticipatingGroups(hda, {
    filters: { ...emptyFilters(), text: "codice_raro_abc", participatingGroups: [{ id: "G200", label: "Centro studi" }] },
    size: 50,
    fetchLimit: 50,
    readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
    verifyRows: async (rows) => rows,
    fallbackToSubject: (f) => ({ ...f, text: "", subject: f.text }),
    lookups,
    caps: { modifiedByMode: "single" },
  });
  assert.deepEqual(res.rows.map((r) => r.id), ["8401Z"]);
});

// Ramo 4a (ticket dalle conversazioni): non attende MODIFIEDTICKET quando non può cambiare il risultato
function convFetchScenario({ text = "", users = ["U1", "U2"], modDelay = 0, modFail = false, extraConv = 0 } = {}) {
  const events = [];
  const now = Date.now();
  const ms = (daysAgo) => `/Date(${now - daysAgo * 86400000})/`;
  const owned = Array.from({ length: 50 }, (_, i) => ({ ...plainTicket(`O${String(i).padStart(2, "0")}Z`), c37: "G100" }));
  const tickets = Object.fromEntries(owned.map((t) => [t.c23, t]));
  for (const id of ["A1Z", "M1Z", "C1Z", "C2Z", "C3Z"]) tickets[id] = tickets[id] || plainTicket(id);
  tickets["A1Z"] = { ...tickets["A1Z"], c8: "G100" };
  const conv = [
    { TicketID: "C1Z", UserID: users[0], FirstUpdate: ms(1) },
    { TicketID: "C2Z", UserID: users[0], FirstUpdate: ms(2) },
    { TicketID: "O01Z", UserID: users[0], FirstUpdate: ms(3) },
    { TicketID: "C3Z", UserID: users[0], FirstUpdate: ms(4) },
  ];
  for (let i = 0; i < extraConv; i++) {
    const id = `E${String(i).padStart(3, "0")}Z`;
    tickets[id] = plainTicket(id);
    conv.push({ TicketID: id, UserID: users[0], FirstUpdate: ms(5 + i) });
  }
  const hda = {
    async projection(ent, conds) {
      if (ent === "User") return conds[0] && conds[0].property === "DefaultUserGroupID" ? groupUsers(users) : [];
      if (ent === "TicketConversationItem") return conv;
      return [];
    },
    async listData(_col, { conditions = [], start = 0, limit = 50 }) {
      const findP = (p) => conditions.find((c) => c.property === p);
      if (findP("OwnerUserGroupID")) return { rows: owned.slice(start, start + limit), total: 120 };
      if (findP("AssignedUserGroupID")) return { rows: [tickets["A1Z"]], total: 1 };
      if (findP("AssignedUserOrGroupID")) return { rows: [], total: 0 };
      if (conditions.find((c) => c.extKey === "MODIFIEDTICKET")) {
        events.push("mod_start");
        if (modDelay) await sleep(modDelay);
        events.push("mod_end");
        if (modFail) throw new Error("Il portale ha rifiutato la richiesta: errore interno");
        return { rows: [tickets["M1Z"], tickets["C2Z"]], total: 2 };
      }
      if (findP("ID")) {
        events.push("id_batch");
        const ids = findP("ID").value.split("|");
        return { rows: ids.map((id) => tickets[id]).filter(Boolean), total: ids.length };
      }
      return { rows: [], total: 0 };
    },
  };
  const rowReader = makeRowReader(null);
  const run = () =>
    searchParticipatingGroups(hda, {
      filters: { ...emptyFilters(), text, participatingGroups: [{ id: "G100", label: "Paghe" }] },
      size: 50,
      fetchLimit: 50,
      readRawRows: (rows) => rows.map((r) => rowReader.read(r)),
      verifyRows: async (rows) => rows,
      lookups: makeLookups(hda, memKv()),
      caps: { modifiedByMode: "pipe" },
    });
  return { events, run };
}

const summary = (res) => ({ ids: res.rows.map((r) => r.id), total: res.total, hasMore: res.hasMore });
const ownedIds = Array.from({ length: 50 }, (_, i) => `O${String(i).padStart(2, "0")}Z`);

for (const text of ["", "cedolino"]) {
  test(`searchParticipatingGroups (${text ? "parola + " : "solo "}Gruppo partecipante, pipe): i ticket delle conversazioni non aspettano MODIFIEDTICKET e il risultato non cambia`, async () => {
    const slow = convFetchScenario({ text, modDelay: 120 });
    const slowRes = await slow.run();
    assert.ok(slow.events.indexOf("id_batch") !== -1 && slow.events.indexOf("id_batch") < slow.events.indexOf("mod_end"), `batch ID prima della fine di MODIFIEDTICKET: ${JSON.stringify(slow.events)}`);
    const fast = convFetchScenario({ text, modDelay: 0 });
    const fastRes = await fast.run();
    const expected = { ids: [...ownedIds, "A1Z", "M1Z", "C2Z", "C1Z", "C3Z"], total: 120, hasMore: true };
    assert.deepStrictEqual(summary(slowRes), expected);
    assert.deepStrictEqual(summary(fastRes), expected);
  });
}

test("searchParticipatingGroups (pipe): con più parole o più di 80 ID da recuperare i ticket delle conversazioni aspettano ancora MODIFIEDTICKET", async () => {
  const twoWords = convFetchScenario({ text: "cedolino paghe", modDelay: 40 });
  const twoRes = await twoWords.run();
  assert.ok(twoWords.events.indexOf("id_batch") > twoWords.events.indexOf("mod_end"), `più parole: ${JSON.stringify(twoWords.events)}`);
  assert.deepStrictEqual(summary(twoRes), { ids: [...ownedIds, "A1Z", "M1Z", "C2Z", "C1Z", "C3Z"], total: 120, hasMore: true });

  const many = convFetchScenario({ modDelay: 40, extraConv: 100 });
  const manyRes = await many.run();
  const firstBatch = many.events.indexOf("id_batch");
  assert.ok(firstBatch > many.events.indexOf("mod_end"), `oltre 80 ID: ${JSON.stringify(many.events)}`);
  assert.equal(many.events.filter((e) => e === "id_batch").length, 2, "80 ID in 2 blocchi da 40");
  // C2Z (già da MODIFIEDTICKET) non occupa uno degli 80 posti: arrivano C1Z, C3Z e i primi 78 extra
  assert.deepStrictEqual(manyRes.rows.slice(51).map((r) => r.id), ["M1Z", "C2Z", "C1Z", "C3Z", ...Array.from({ length: 78 }, (_, i) => `E${String(i).padStart(3, "0")}Z`)]);
});

test("searchParticipatingGroups: se MODIFIEDTICKET fallisce (errore non fatale) i ticket delle conversazioni arrivano comunque, come prima", async () => {
  const sc = convFetchScenario({ users: ["U1"], modDelay: 40, modFail: true });
  const res = await sc.run();
  assert.deepStrictEqual(summary(res), { ids: [...ownedIds, "A1Z", "C1Z", "C2Z", "C3Z"], total: 120, hasMore: true });
});
