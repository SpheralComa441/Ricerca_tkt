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

test("lookups.usersOfGroups: risolve operatori via DefaultUserGroupID, gruppi secondari e utente corrente", async () => {
  const kv = memKv();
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
        throw new Error("Relations.UserGroup.ID non supportato");
      }
      return [];
    },
  };
  const lookups = makeLookups(hda, kv);
  // Appartenenza secondaria appresa dalle righe dei risultati
  lookups.harvest([
    { ownerGroupId: "G100", ownerGroup: "Paghe Infinity", ownerUserId: "U_SEC", ownerUser: "Marco Sec" },
  ]);

  const res = await lookups.usersOfGroups(["G100"], { currentUserId: "U_ME", defaultGroupId: "G100" });
  assert.equal(res.allIds[0], "U_ME", "utente corrente al primo posto");
  assert.ok(res.allIds.includes("U1") && res.allIds.includes("U_SEC") && res.allIds.includes("U_OLD"));
  assert.deepEqual(res.activeIds.includes("U_OLD"), false, "activeIds esclude utenti disattivati");
  assert.ok(res.activeIds.includes("U1") && res.activeIds.includes("U_ME"));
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
