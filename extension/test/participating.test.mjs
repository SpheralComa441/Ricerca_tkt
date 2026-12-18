import test from "node:test";
import assert from "node:assert/strict";

import { emptyFilters, isUnconstrained, hasNarrowingFilter, buildConditions, describeFilters } from "../lib/filters.js";
import { makeLookups } from "../lib/lookups.js";
import { searchParticipatingGroups } from "../lib/participating.js";
import { makeRowReader } from "../lib/rows.js";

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


