// Filtro "Gruppo partecipante" per HDA Touch:
// unisce in parallelo (in sola lettura) i ticket in cui il gruppo scelto:
//  1) è il Gruppo owner (`OwnerUserGroupID`);
//  2) ha attualmente il ticket in carico (`AssignedUserGroupID` o `AssignedUserOrGroupID`);
//  3) ha operatori che hanno modificato/lavorato il ticket (`ModifiedBy` / `MODIFIEDTICKET`);
//  4) ha operatori presenti nei messaggi/note (`TicketConversationItem`).

import { DOMAIN_CONDITION, OPEN_STATUS_IDS, buildConditions } from "./filters.js";
import { formatTouchMsDate } from "./kb.js";
import { pool } from "./util.js";

const isTimeout = (e) => /timeout|scaduto|tempo limite|caricamento dei dati|loading (?:the )?data/i.test(String((e && e.message) || ""));
const isSortError = (e) => /ordinamento.*non.*disponibile|cambiare la colonna di ordinamento|sort.*not.*available|invalid.*sort/i.test(String((e && e.message) || ""));
const isFatal = (e) => e && (e.name === "AuthError" || e.name === "AbortError");

function twoYearsAgoIso() {
  const d = new Date();
  d.setFullYear(d.getFullYear() - 2);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function daysAgoIso(days) {
  const d = new Date(Date.now() - days * 86400000);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export async function searchParticipatingGroups(hda, opts = {}) {
  const {
    filters = {},
    size = 50,
    fetchLimit = 50,
    page = 1,
    more = false,
    fresh = false,
    sort = [],
    signal,
    calibForSearch = {},
    textCalib = {},
    readRawRows = (rows) => rows || [],
    verifyRows = async (rows) => rows || [],
    fallbackToSubject = null,
    lookups = null,
    caps = {},
    onPart = () => {},
    onNotice = () => {},
    log = () => {},
  } = opts;

  const groupObjs = (filters.participatingGroups || []).filter(Boolean);
  const groupIds = [...new Set(groupObjs.map((g) => String((typeof g === "object" ? g.id : g) || "").trim()).filter(Boolean))];
  if (!groupIds.length) return { rows: [], total: 0, hasMore: false };

  const baseF = { ...filters, participatingGroups: [] };
  const legLimit = more ? size : fetchLimit;
  const start = (page - 1) * size;
  let timeoutNotified = false;
  let activeSort = sort;

  async function listWithSortFallback(listOpts) {
    try {
      return await hda.listData("Incidents", { ...listOpts, sort: activeSort });
    } catch (e) {
      if (!isSortError(e) || !activeSort || !activeSort.length) throw e;
      log(`gruppo partecipante: ordinamento non accettato (${e.message}), riprovo senza ordinamento`);
      activeSort = [];
      return await hda.listData("Incidents", { ...listOpts, sort: [] });
    }
  }

  async function queryIncidents(extraConds = [], customF = baseF, calib = textCalib, { pg = page, st = start, lim = legLimit } = {}) {
    const extraIds = new Set((extraConds || []).map((c) => c && c.id).filter(Boolean));
    const baseConds = buildConditions(customF, calib).filter((c) => !(c.id && extraIds.has(c.id)));
    let usedF = customF;
    let res;
    try {
      res = await listWithSortFallback({
        conditions: [...baseConds, ...(extraConds || [])],
        page: pg,
        start: st,
        limit: lim,
        signal,
      });
    } catch (e) {
      if (isFatal(e) || !isTimeout(e) || (customF.statuses && customF.statuses.length) || customF.dateFrom) throw e;
      usedF = customF.text ? { ...customF, dateFrom: twoYearsAgoIso() } : { ...customF, statuses: OPEN_STATUS_IDS };
      const retryConds = buildConditions(usedF, calib).filter((c) => !(c.id && extraIds.has(c.id)));
      res = await listWithSortFallback({
        conditions: [...retryConds, ...(extraConds || [])],
        page: pg,
        start: st,
        limit: lim,
        signal,
      });
      if (!timeoutNotified) {
        timeoutNotified = true;
        onNotice(
          usedF.dateFrom
            ? "La ricerca su tutto lo storico per gruppo partecipante ha superato i 25 secondi: limitata agli ultimi 24 mesi."
            : "La ricerca su tutto lo storico per gruppo partecipante ha superato i 25 secondi: limitata ai ticket aperti.",
        );
      }
    }
    const rawRead = readRawRows(res.rows || []);
    const verified = await verifyRows(rawRead, usedF);
    return {
      rows: verified || [],
      rawCount: (res.rows || []).length,
      total: Number(res.total) || 0,
    };
  }

  const usersPromise = lookups && typeof lookups.usersOfGroups === "function"
    ? lookups.usersOfGroups(groupIds, { currentUserId: hda.currentUserId || "", defaultGroupId: caps.defaultGroupId || "", signal, force: !!fresh }).catch((e) => {
        if (isFatal(e)) throw e;
        return { allIds: [], activeIds: [] };
      })
    : Promise.resolve({ allIds: [], activeIds: [] });

  // Ramo 1: Gruppo owner del ticket
  const leg1P = (async () => {
    const baseOwnerIds = (baseF.ownerGroups || []).map((g) => String((typeof g === "object" ? g.id : g) || "").trim()).filter(Boolean);
    const targetGroups = !baseOwnerIds.length
      ? groupObjs
      : groupObjs.filter((g) => baseOwnerIds.includes(String((typeof g === "object" ? g.id : g) || "").trim()));
    if (!targetGroups.length) return { rows: [], rawCount: 0, total: 0, skipped: true };
    const r = await queryIncidents([], { ...baseF, ownerGroups: targetGroups });
    onPart("pg_owner", r.rows);
    return r;
  })();

  // Ramo 2: Gruppo attualmente assegnato / in carico (`AssignedUserGroupID` + `AssignedUserOrGroupID`)
  const leg2P = (async () => {
    const hasExplicitAssigned = Array.isArray(baseF.assigned) && baseF.assigned.length > 0;
    const groupCond = {
      property: "AssignedUserGroupID",
      op: groupIds.length > 1 ? "in" : "eq",
      value: groupIds.join("|"),
      id: "AssignedUserGroupID",
    };
    const orGroupCond = {
      property: "AssignedUserOrGroupID",
      op: "eq",
      extKey: "ASSIGNEDUSER_NORMAL_VISIBILITY",
      value: groupIds.join("|"),
      id: "AssignedUserOrGroupFilter",
    };

    if (hasExplicitAssigned) {
      if (caps.assignedGroupProp === "orGroup") {
        return { rows: [], rawCount: 0, total: 0, skipped: true };
      }
      try {
        const r = await queryIncidents([groupCond]);
        caps.assignedGroupProp = "group";
        onPart("pg_assigned", r.rows);
        return r;
      } catch (e) {
        if (isFatal(e)) throw e;
        log(`AssignedUserGroupID non supportato (${e.message})`);
        caps.assignedGroupProp = "orGroup";
        return { rows: [], rawCount: 0, total: 0, skipped: true };
      }
    }

    const subTasks = [];
    if (caps.assignedGroupProp !== "orGroup") {
      subTasks.push(
        queryIncidents([groupCond]).then(
          (r) => {
            caps.assignedGroupProp = "group";
            return r;
          },
          (e) => {
            if (isFatal(e)) throw e;
            log(`AssignedUserGroupID non supportato (${e.message}): uso AssignedUserOrGroupID`);
            caps.assignedGroupProp = "orGroup";
            return null;
          },
        ),
      );
    }
    if (caps.assignedOrGroupOk !== false) {
      subTasks.push(
        queryIncidents([orGroupCond]).then(
          (r) => {
            caps.assignedOrGroupOk = true;
            return r;
          },
          (e) => {
            if (isFatal(e)) throw e;
            log(`AssignedUserOrGroupID non supportato (${e.message})`);
            caps.assignedOrGroupOk = false;
            return null;
          },
        ),
      );
    }

    const results = (await Promise.all(subTasks)).filter(Boolean);
    if (!results.length) {
      // Se entrambe erano disattivate in caps da una sessione precedente anomala, riprova orGroupCond
      const r = await queryIncidents([orGroupCond]);
      onPart("pg_assigned", r.rows);
      return r;
    }
    const map = new Map();
    let maxRaw = 0;
    let maxTotal = 0;
    for (const r of results) {
      if (r.rawCount > maxRaw) maxRaw = r.rawCount;
      if (r.total > maxTotal) maxTotal = r.total;
      for (const row of r.rows) if (row && row.id && !map.has(row.id)) map.set(row.id, row);
    }
    const mergedAssigned = [...map.values()];
    onPart("pg_assigned", mergedAssigned);
    return { rows: mergedAssigned, rawCount: maxRaw, total: maxTotal };
  })();

  // Ramo 3: Ticket lavorati/modificati dagli operatori del gruppo (`MODIFIEDTICKET`)
  const leg3P = (async () => {
    const { allIds = [], activeIds = [] } = await usersPromise;
    if (!allIds.length || (Array.isArray(baseF.modifiedBy) && baseF.modifiedBy.length > 0)) {
      return { rows: [], rawCount: 0, total: 0, skipped: true };
    }

    const runSinglePool = async () => {
      const candidates = (activeIds.length ? activeIds : allIds).slice(0, 12);
      const perUser = await pool(candidates, 3, (uid) =>
        queryIncidents([{ property: "id", op: "eq", extKey: "MODIFIEDTICKET", value: uid, id: "ModifiedBy" }]),
      );
      const map = new Map();
      let maxRaw = 0;
      let maxTotal = 0;
      for (const u of perUser) {
        if (u.rawCount > maxRaw) maxRaw = u.rawCount;
        if (u.total > maxTotal) maxTotal = u.total;
        for (const row of u.rows) if (row && row.id && !map.has(row.id)) map.set(row.id, row);
      }
      return { rows: [...map.values()], rawCount: maxRaw, total: maxTotal };
    };

    const runPipe = async () => {
      const joined = allIds.join("|");
      try {
        return await queryIncidents([{ property: "id", op: "eq", extKey: "MODIFIEDTICKET", value: joined, id: "ModifiedBy" }]);
      } catch (e) {
        if (isFatal(e)) throw e;
        return await queryIncidents([{ property: "id", op: "in", extKey: "MODIFIEDTICKET", value: joined, id: "ModifiedBy" }]);
      }
    };

    let out;
    if (allIds.length === 1) {
      out = await queryIncidents([{ property: "id", op: "eq", extKey: "MODIFIEDTICKET", value: allIds[0], id: "ModifiedBy" }]);
    } else if (caps.modifiedByMode === "single") {
      out = await runSinglePool();
    } else {
      try {
        out = await runPipe();
        if (out.total > 0 || out.rawCount > 0) {
          caps.modifiedByMode = "pipe";
        } else if (caps.modifiedByMode !== "pipe") {
          // Autocalibrazione su Touch: verifica una volta se `MODIFIEDTICKET` accetta liste `u1|u2` oppure solo un utente alla volta
          const probePipe = await hda.listData("Incidents", {
            conditions: [DOMAIN_CONDITION, { property: "id", op: "eq", extKey: "MODIFIEDTICKET", value: `${allIds[0]}|${allIds[1]}`, id: "ModifiedBy" }],
            limit: 1,
            signal,
          }).catch(() => ({ total: 0 }));
          if (Number(probePipe.total) > 0) {
            caps.modifiedByMode = "pipe";
          } else {
            const sample = (activeIds.length ? activeIds : allIds).slice(0, 2);
            let singleHasHits = false;
            for (const uid of sample) {
              const pOne = await hda.listData("Incidents", {
                conditions: [DOMAIN_CONDITION, { property: "id", op: "eq", extKey: "MODIFIEDTICKET", value: uid, id: "ModifiedBy" }],
                limit: 1,
                signal,
              }).catch(() => ({ total: 0 }));
              if (Number(pOne.total) > 0) {
                singleHasHits = true;
                break;
              }
            }
            if (singleHasHits) {
              caps.modifiedByMode = "single";
              out = await runSinglePool();
            }
          }
        }
      } catch (e) {
        if (isFatal(e)) throw e;
        log(`MODIFIEDTICKET multi-utente (${e.message}): eseguo richieste per singolo operatore`);
        caps.modifiedByMode = "single";
        out = await runSinglePool();
      }
    }
    onPart("pg_mod", out.rows);
    return out;
  })();

  // Ramo 4: Partecipazione via conversazioni / note interne e parole nel solo Oggetto (solo prima pagina)
  const leg4P = (async () => {
    if (more) return { rows: [], rawCount: 0, total: 0, skipped: true };
    const { allIds = [] } = await usersPromise;
    const allIdsSet = new Set(allIds);
    const groupIdsSet = new Set(groupIds);
    const outRows = [];

    // 4a) Parole cercate nel solo Oggetto + controllo appartenenza/conversazione
    const subTask = (async () => {
      if (!String(baseF.text || "").trim() || typeof fallbackToSubject !== "function") return [];
      const subF = fallbackToSubject(baseF);
      const subRes = await queryIncidents([], subF, calibForSearch, { pg: 1, st: 0, lim: fetchLimit });
      const directKeep = [];
      const needCheck = [];
      for (const r of subRes.rows) {
        if (!r || !r.id) continue;
        if (
          groupIdsSet.has(r.ownerGroupId) ||
          groupIdsSet.has(r.assignedGroupId) ||
          groupIdsSet.has(r.assignedId) ||
          allIdsSet.has(r.ownerUserId) ||
          allIdsSet.has(r.assignedId)
        ) {
          directKeep.push(r);
        } else if (allIdsSet.size > 0 && needCheck.length < 80) {
          needCheck.push(r);
        }
      }
      if (needCheck.length) {
        const hitIds = new Set();
        const batches = [];
        for (let i = 0; i < needCheck.length; i += 40) batches.push(needCheck.slice(i, i + 40).map((r) => r.id));
        const convBatches = await pool(batches, 2, (batchIds) =>
          hda.projection(
            "TicketConversationItem",
            [{ property: "TicketID", op: batchIds.length > 1 ? "in" : "eq", value: batchIds.join("|") }],
            ["TicketID", "UserID"],
            1500,
            signal,
          ).catch((e) => {
            if (isFatal(e)) throw e;
            return [];
          }),
        );
        for (const conv of convBatches) {
          for (const c of conv || []) {
            if (c && c.TicketID && allIdsSet.has(String(c.UserID || "").trim())) hitIds.add(c.TicketID);
          }
        }
        for (const r of needCheck) if (hitIds.has(r.id)) directKeep.push(r);
      }
      onPart("pg_sub", directKeep);
      return directKeep;
    })();

    // 4b) Ricerca inversa su TicketConversationItem (operatori del gruppo nelle conversazioni/note recenti o nel periodo scelto)
    const convTask = (async () => {
      const sinceIso = baseF.dateFrom || baseF.updFrom || daysAgoIso(120);
      const sinceMs = sinceIso ? formatTouchMsDate(sinceIso, false) : "";
      const dateConds = [];
      if (sinceMs) dateConds.push({ property: "FirstUpdate", op: "gt", value: sinceMs });
      if (baseF.dateTo && !baseF.updTo) {
        const toMs = formatTouchMsDate(baseF.dateTo, true);
        if (toMs) dateConds.push({ property: "FirstUpdate", op: "le", value: toMs });
      }
      let convRows = [];
      let userQueryOk = false;
      if (allIds.length) {
        try {
          convRows = await hda.projection(
            "TicketConversationItem",
            [{ property: "UserID", op: allIds.length > 1 ? "in" : "eq", value: allIds.join("|") }, ...dateConds],
            ["TicketID"],
            800,
            signal,
          );
          userQueryOk = true;
        } catch (e) {
          if (isFatal(e)) throw e;
        }
      }
      if ((!userQueryOk || !allIds.length) && caps.convUserGroupRel !== false) {
        try {
          const byGroup = await hda.projection(
            "TicketConversationItem",
            [{ property: "User.DefaultUserGroupID", op: groupIds.length > 1 ? "in" : "eq", value: groupIds.join("|") }, ...dateConds],
            ["TicketID"],
            800,
            signal,
          );
          if (Array.isArray(byGroup) && byGroup.length) convRows = [...(convRows || []), ...byGroup];
        } catch (e) {
          if (isFatal(e)) throw e;
          caps.convUserGroupRel = false;
        }
      }
      return convRows || [];
    })();

    const [subKeep, convRows] = await Promise.all([
      subTask.catch((e) => {
        if (isFatal(e)) throw e;
        return [];
      }),
      convTask,
    ]);
    outRows.push(...subKeep);

    const candidateTids = [...new Set((convRows || []).map((c) => c && String(c.TicketID || "").trim()).filter(Boolean))];
    if (candidateTids.length) {
      const settledPre = await Promise.all([
        leg1P.catch(() => null),
        leg2P.catch(() => null),
        leg3P.catch(() => null),
      ]);
      const known = new Set(outRows.map((r) => r.id));
      for (const lr of settledPre) {
        if (lr && Array.isArray(lr.rows)) for (const r of lr.rows) if (r && r.id) known.add(r.id);
      }
      const missing = candidateTids.filter((id) => !known.has(id)).slice(0, 80);
      if (missing.length) {
        const batches = [];
        for (let i = 0; i < missing.length; i += 40) batches.push(missing.slice(i, i + 40));
        const resBatches = await pool(batches, 2, (batch) =>
          queryIncidents(
            [{ property: "ID", op: batch.length > 1 ? "in" : "eq", value: batch.join("|"), id: "ID" }],
            baseF,
            textCalib,
            { pg: 1, st: 0, lim: batch.length },
          ).catch((e) => {
            if (isFatal(e)) throw e;
            return { rows: [] };
          }),
        );
        const fetched = resBatches.flatMap((res) => (res && res.rows) || []);
        if (fetched.length) {
          onPart("pg_conv", fetched);
          outRows.push(...fetched);
        }
      }
    }
    return { rows: outRows, rawCount: outRows.length, total: outRows.length };
  })();

  const settled = await Promise.allSettled([leg1P, leg2P, leg3P, leg4P]);
  let anySuccess = false;
  let firstErr = null;
  const byId = new Map();
  const paginatedLegs = [];

  for (let idx = 0; idx < settled.length; idx++) {
    const s = settled[idx];
    if (s.status === "rejected") {
      if (isFatal(s.reason)) throw s.reason;
      if (!firstErr) firstErr = s.reason;
      log(`gruppo partecipante ramo ${idx + 1}: ${s.reason && s.reason.message}`);
      continue;
    }
    const v = s.value || {};
    if (!v.skipped) anySuccess = true;
    for (const r of v.rows || []) {
      if (r && r.id && !byId.has(r.id)) byId.set(r.id, r);
    }
    if (idx < 3 && !v.skipped) paginatedLegs.push(v);
  }

  if (!anySuccess && firstErr) throw firstErr;

  const merged = [...byId.values()];
  const anyLegHasMore = paginatedLegs.some((l) => l.rawCount >= legLimit && l.total > start + legLimit);
  const maxLegTotal = Math.max(0, ...paginatedLegs.map((l) => l.total || 0));
  return {
    rows: merged,
    total: anyLegHasMore ? Math.max(maxLegTotal, merged.length + 1) : merged.length,
    hasMore: anyLegHasMore,
  };
}
