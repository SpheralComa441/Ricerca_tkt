// Filtro "Gruppo partecipante" per HDA Touch:
// unisce in parallelo (in sola lettura) i ticket in cui il gruppo scelto:
//  1) è il Gruppo owner (`OwnerUserGroupID`);
//  2) ha attualmente il ticket in carico (`AssignedUserGroupID` o `AssignedUserOrGroupID`);
//  3) ha operatori che hanno modificato/lavorato il ticket (`ModifiedBy` / `MODIFIEDTICKET`);
//  4) ha operatori presenti nei messaggi/note (`TicketConversationItem`).

import { DOMAIN_CONDITION, openStatusIds, buildConditions, isUnconstrained } from "./filters.js";
import { formatTouchMsDate } from "./kb.js";
import { pool, parseMsDate, queryTerms } from "./util.js";

const isTimeout = (e) => /timeout|scaduto|tempo limite|caricamento dei dati|loading (?:the )?data/i.test(String((e && e.message) || ""));
const isSortError = (e) => /ordinamento.*non.*disponibile|cambiare la colonna di ordinamento|sort.*not.*available|invalid.*sort/i.test(String((e && e.message) || ""));
const isFatal = (e) => e && (e.name === "AuthError" || e.name === "AbortError");
// Errori passeggeri (timeout, rete, collegamento del portale, HTTP 5xx/429): non dicono se il portale supporta
// una proprietà, quindi non devono spegnere per sempre le capacità salvate in caps (che main.js persiste)
const isTransient = (e) => {
  if (isTimeout(e)) return true;
  const info = (e && e.info) || {};
  const status = Number(info.status) || 0;
  if (info.infra || status >= 500 || status === 429) return true;
  return /non raggiungibile|risposto (?:5\d\d|429)|underlying connection|failed to fetch|network ?error/i.test(String((e && e.message) || ""));
};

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

/** Giorno ISO (AAAA-MM-GG) `days` giorni prima di `iso`; "" se `iso` non è una data ISO. */
function daysBeforeIso(iso, days) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || "").trim());
  if (!m) return "";
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) - days);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * Cursore di paginazione (opaco per main.js, serializzabile in JSON) restituito con hasMore e ripassato con "Mostra altri":
 *  - updFrom: finestra LastChange usata dal Ramo 3 alla pagina 1 ("" = nessuna finestra o storico completo già usato);
 *  - mod: in modalità single-user, gli operatori del Ramo 3 da continuare con il proprio punto di arrivo
 *    ([{ uid, next }]; [] = Ramo 3 esaurito; null = Ramo 3 non in modalità single, paginazione normale).
 */
function readPgCursor(c) {
  if (!c || typeof c !== "object") return null;
  const updFrom = typeof c.updFrom === "string" && /^\d{4}-\d{2}-\d{2}$/.test(c.updFrom) ? c.updFrom : "";
  const mod = Array.isArray(c.mod)
    ? c.mod
        .map((x) => ({ uid: String((x && x.uid) || "").trim(), next: Number(x && x.next) }))
        .filter((x) => x.uid && Number.isInteger(x.next) && x.next >= 0)
    : null;
  return { updFrom, mod };
}

export async function searchParticipatingGroups(hda, opts = {}) {
  // Dopo la fine della ricerca le richieste ancora in volo (es. operatori del pool MODIFIEDTICKET) non devono
  // più aggiornare i risultati parziali né aggiungere avvisi: main.js ha già mostrato e salvato il risultato finale
  const run = { finished: false };
  try {
    return await runParticipatingSearch(hda, opts, run);
  } finally {
    run.finished = true;
  }
}

async function runParticipatingSearch(hda, opts, run) {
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
    pgCursor = null,
    onPart: onPartCb = () => {},
    onNotice: onNoticeCb = () => {},
    log = () => {},
  } = opts;
  // Ignorati dopo la fine della ricerca (vedi searchParticipatingGroups)
  const onPart = (key, rows) => {
    if (!run.finished) onPartCb(key, rows);
  };
  const onNotice = (msg) => {
    if (!run.finished) onNoticeCb(msg);
  };

  const groupObjs = (filters.participatingGroups || []).filter(Boolean);
  const groupIds = [...new Set(groupObjs.map((g) => String((typeof g === "object" ? g.id : g) || "").trim()).filter(Boolean))];
  if (!groupIds.length) return { rows: [], total: 0, hasMore: false, pgCursor: null };

  const baseF = { ...filters, participatingGroups: [] };
  const hasText = Boolean(String(baseF.text || "").trim());
  const isPgOnly = isUnconstrained(baseF);
  const isBroadTextPg = hasText && isUnconstrained({ ...baseF, text: "" });
  const isSortDesc = !sort || !sort.length || sort[0].direction !== "ASC";
  const recentModDays = !more && isSortDesc ? (isPgOnly ? 180 : isBroadTextPg ? 365 : 0) : 0;
  const useRecentModWindow = recentModDays > 0;
  const legLimit = more ? size : fetchLimit;
  const start = (page - 1) * size;
  // "Mostra altri": prosegue il Ramo 3 come alla pagina 1 (stessa finestra LastChange, stessi operatori)
  const cursorIn = more ? readPgCursor(pgCursor) : null;
  const cursorMod = cursorIn && Array.isArray(cursorIn.mod) ? cursorIn.mod : null;
  let timeoutNotified = false;
  let modErrNotified = false;
  let activeSort = sort;

  // Stato condiviso tra i rami della stessa ricerca (evita timeout a cascata e deduplica subito gli ID)
  const knownIds = new Set();
  const noteRows = (rows) => {
    for (const r of rows || []) if (r && r.id) knownIds.add(r.id);
  };
  const sharedTimeoutFallback = { mode: null }; // "date" | "open"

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

  async function queryIncidents(extraConds = [], customF = baseF, calib = textCalib, { pg = page, st = start, lim = legLimit, useSharedFallback = false } = {}) {
    const extraIds = new Set((extraConds || []).map((c) => c && c.id).filter(Boolean));
    const userHasStatuses = Boolean(customF.statuses && customF.statuses.length);
    const userHasDate = Boolean(baseF.dateFrom || baseF.updFrom);
    const canNarrowOnTimeout = !userHasStatuses && !userHasDate;
    let initialF = customF;
    if (useSharedFallback && sharedTimeoutFallback.mode && canNarrowOnTimeout) {
      initialF = sharedTimeoutFallback.mode === "date" && !customF.updFrom
        ? { ...customF, dateFrom: twoYearsAgoIso() }
        : { ...customF, statuses: openStatusIds() };
    }
    const baseConds = buildConditions(initialF, calib).filter((c) => !(c.id && extraIds.has(c.id)));
    let usedF = initialF;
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
      if (isFatal(e) || !isTimeout(e) || !canNarrowOnTimeout || initialF !== customF) throw e;
      const mode = customF.text && !customF.updFrom ? "date" : "open";
      if (useSharedFallback) sharedTimeoutFallback.mode = mode;
      usedF = mode === "date" ? { ...customF, dateFrom: twoYearsAgoIso() } : { ...customF, statuses: openStatusIds() };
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

  // Ramo 1: Gruppo owner del ticket (veloce, indicizzato)
  const leg1P = (async () => {
    const baseOwnerIds = (baseF.ownerGroups || []).map((g) => String((typeof g === "object" ? g.id : g) || "").trim()).filter(Boolean);
    const targetGroups = !baseOwnerIds.length
      ? groupObjs
      : groupObjs.filter((g) => baseOwnerIds.includes(String((typeof g === "object" ? g.id : g) || "").trim()));
    if (!targetGroups.length) return { rows: [], rawCount: 0, total: 0, skipped: true };
    const r = await queryIncidents([], { ...baseF, ownerGroups: targetGroups });
    noteRows(r.rows);
    onPart("pg_owner", r.rows);
    return r;
  })();

  // Ramo 2: Gruppo attualmente assegnato / in carico (`AssignedUserGroupID` + `AssignedUserOrGroupID`, veloce)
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
        noteRows(r.rows);
        onPart("pg_assigned", r.rows);
        return r;
      } catch (e) {
        if (isFatal(e)) throw e;
        if (isTransient(e)) {
          log(`AssignedUserGroupID non disponibile ora (${e.message})`);
        } else {
          log(`AssignedUserGroupID non supportato (${e.message})`);
          caps.assignedGroupProp = "orGroup";
        }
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
            if (isTransient(e)) {
              log(`AssignedUserGroupID non disponibile ora (${e.message}): uso AssignedUserOrGroupID`);
            } else {
              log(`AssignedUserGroupID non supportato (${e.message}): uso AssignedUserOrGroupID`);
              caps.assignedGroupProp = "orGroup";
            }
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
            if (isTransient(e)) {
              log(`AssignedUserOrGroupID non disponibile ora (${e.message})`);
            } else {
              log(`AssignedUserOrGroupID non supportato (${e.message})`);
              caps.assignedOrGroupOk = false;
            }
            return null;
          },
        ),
      );
    }

    const results = (await Promise.all(subTasks)).filter(Boolean);
    if (!results.length) {
      // Se entrambe erano disattivate in caps da una sessione precedente anomala, riprova orGroupCond
      const r = await queryIncidents([orGroupCond]);
      noteRows(r.rows);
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
    noteRows(mergedAssigned);
    onPart("pg_assigned", mergedAssigned);
    return { rows: mergedAssigned, rawCount: maxRaw, total: maxTotal };
  })();

  // Query inversa conversazioni/note (1 sola Projection per tutti gli operatori del gruppo, subito in parallelo con Ramo 1 e 2)
  const convScanP = (async () => {
    if (more) return { candidateTids: [], activeByConv: new Map() };
    const { allIds = [], activeIds = [] } = await usersPromise;
    const hasExplicitDates = Boolean(baseF.dateFrom || baseF.dateTo || baseF.updFrom || baseF.updTo);
    const convUserIds = !hasExplicitDates && activeIds.length ? activeIds : allIds;
    const windowDays = isPgOnly ? 90 : 120;
    // Con il solo "Aperto fino al" la finestra finisce a quella data (e non oggi), altrimenti con una data
    // più vecchia della finestra le due condizioni su FirstUpdate non lasciano passare niente
    const toOnlyIso = !baseF.dateFrom && !baseF.updFrom && baseF.dateTo && !baseF.updTo ? daysBeforeIso(baseF.dateTo, windowDays) : "";
    const sinceIso = baseF.dateFrom || baseF.updFrom || toOnlyIso || daysAgoIso(windowDays);
    const sinceMs = sinceIso ? formatTouchMsDate(sinceIso, false) : "";
    const dateConds = [];
    if (sinceMs) dateConds.push({ property: "FirstUpdate", op: "gt", value: sinceMs });
    if (baseF.dateTo && !baseF.updTo) {
      const toMs = formatTouchMsDate(baseF.dateTo, true);
      if (toMs) dateConds.push({ property: "FirstUpdate", op: "le", value: toMs });
    }
    const convLimit = !hasExplicitDates ? 500 : 800;
    let convRows = [];
    let userQueryOk = false;
    if (convUserIds.length) {
      try {
        convRows = await hda.projection(
          "TicketConversationItem",
          [{ property: "UserID", op: convUserIds.length > 1 ? "in" : "eq", value: convUserIds.join("|") }, ...dateConds],
          ["TicketID", "UserID", "FirstUpdate"],
          convLimit,
          signal,
        );
        userQueryOk = true;
      } catch (e) {
        if (isFatal(e)) throw e;
      }
    }
    if ((!userQueryOk || !convUserIds.length) && caps.convUserGroupRel !== false) {
      try {
        const byGroup = await hda.projection(
          "TicketConversationItem",
          [{ property: "User.DefaultUserGroupID", op: groupIds.length > 1 ? "in" : "eq", value: groupIds.join("|") }, ...dateConds],
          ["TicketID", "UserID", "FirstUpdate"],
          convLimit,
          signal,
        );
        if (Array.isArray(byGroup) && byGroup.length) convRows = [...(convRows || []), ...byGroup];
      } catch (e) {
        if (isFatal(e)) throw e;
        if (!isTransient(e)) caps.convUserGroupRel = false;
      }
    }

    // Deduplica i TicketID conservando la data più recente (FirstUpdate DESC) e traccia gli operatori più attivi
    const tidOrder = new Map(); // tid → { ms, idx }
    const activeByConv = new Map(); // uid → { count, latestMs }
    let hasAnyDate = false;
    (convRows || []).forEach((c, idx) => {
      if (!c) return;
      const tid = String(c.TicketID || "").trim();
      const dt = c.FirstUpdate ? parseMsDate(c.FirstUpdate) : null;
      const ms = dt ? dt.getTime() : 0;
      if (ms > 0) hasAnyDate = true;
      if (tid) {
        const prev = tidOrder.get(tid);
        if (!prev || ms > prev.ms) tidOrder.set(tid, { ms, idx: prev ? prev.idx : idx });
      }
      const uid = String(c.UserID || "").trim();
      if (uid) {
        const prevU = activeByConv.get(uid);
        if (prevU) {
          prevU.count++;
          if (ms > prevU.latestMs) prevU.latestMs = ms;
        } else {
          activeByConv.set(uid, { count: 1, latestMs: ms });
        }
      }
    });
    const candidateTids = [...tidOrder.entries()]
      .sort((a, b) => (hasAnyDate && b[1].ms !== a[1].ms ? b[1].ms - a[1].ms : a[1].idx - b[1].idx))
      .map(([tid]) => tid);
    return { candidateTids, activeByConv };
  })();

  // Coordinamento senza attese circolari:
  // Livello 0: leg1P (Owner), leg2P (Assigned), convScanP (+ leg3P se pipe/1 utente e può cambiare il Livello 1)
  // Livello 1: convFetchP (batch PK sui TicketID di convScanP — non attende mai subTaskP)
  // Livello 2: leg3P in modalità single-user (attende solo Livello 0+1 per non saturare la sessione ASP.NET di Touch)
  // Livello 3: subTaskP (fallback Subject LIKE solo se i rami FullText hanno trovato pochi ticket)
  const deferModForFastLegs = !more && caps.modifiedByMode === "single";
  let leg3P = null;
  let convFetchP = null;

  // Helper riutilizzabile per Ramo 3 (`MODIFIEDTICKET`)
  // sink.mod riceve lo stato della modalità single-user per la pagina successiva (vedi readPgCursor)
  const runModifiedLeg = async ({ customBaseF, deferForFastLegs = false, partKey = "pg_mod", sink = {} } = {}) => {
    const { allIds = [], activeIds = [] } = await usersPromise;
    if (Array.isArray(baseF.modifiedBy) && baseF.modifiedBy.length > 0) {
      return { rows: [], rawCount: 0, total: 0, skipped: true };
    }
    if (cursorMod && !cursorMod.length) {
      // Pagina 1 in modalità single-user con tutti gli operatori già esauriti
      sink.mod = [];
      return { rows: [], rawCount: 0, total: 0, skipped: true };
    }
    if (!cursorMod && !allIds.length) {
      return { rows: [], rawCount: 0, total: 0, skipped: true };
    }

    const pickSingleCandidates = async () => {
      const basePool = activeIds.length ? activeIds : allIds;
      const maxUsers = isPgOnly || isBroadTextPg ? 6 : 10;
      if (basePool.length <= 1) return basePool.slice();
      const convInfo = !more ? await convScanP.catch(() => ({ activeByConv: new Map() })) : null;
      const actMap = convInfo && convInfo.activeByConv ? convInfo.activeByConv : null;
      if (!actMap || !actMap.size) return basePool.slice(0, maxUsers);
      const curId = String(hda.currentUserId || "").trim();
      return [...basePool]
        .sort((a, b) => {
          const aMe = curId && a === curId ? 0 : 1;
          const bMe = curId && b === curId ? 0 : 1;
          if (aMe !== bMe) return aMe - bMe;
          const ua = actMap.get(a);
          const ub = actMap.get(b);
          const ha = ua ? 1 : 0;
          const hb = ub ? 1 : 0;
          if (ha !== hb) return hb - ha;
          if (ua && ub) {
            if (ub.latestMs !== ua.latestMs) return ub.latestMs - ua.latestMs;
            if (ub.count !== ua.count) return ub.count - ua.count;
          }
          return 0;
        })
        .slice(0, maxUsers);
    };

    const runSinglePool = async () => {
      if (deferForFastLegs) {
        // In modalità single-user lascia completare prima i rami veloci (Owner, Assegnato, Conversazioni)
        // così i risultati compaiono subito e la sessione ASP.NET di Touch non resta bloccata dietro MODIFIEDTICKET
        await Promise.all([
          leg1P.catch(() => null),
          leg2P.catch(() => null),
          (convFetchP || convScanP).catch(() => null),
        ]);
      }
      // "Mostra altri" con cursore: gli stessi operatori della pagina 1, ognuno dal proprio punto di arrivo
      // (la pagina 1 ne legge solo perUserLim righe ciascuno e in un ordine che dipende dalle conversazioni)
      const slots = cursorMod
        ? cursorMod.map((c) => ({ uid: c.uid, st: c.next }))
        : (await pickSingleCandidates()).map((uid) => ({ uid, st: start }));
      const perUserLim = !more && slots.length > 3
        ? Math.min(legLimit, Math.max(15, Math.ceil((legLimit * 1.5) / slots.length)))
        : legLimit;
      const map = new Map();
      let maxRaw = 0;
      let maxTotal = 0;
      const errs = [];
      const nextSlots = slots.map(() => null); // da dove riprendere ogni operatore alla pagina successiva (null = esaurito)
      await pool(slots, 3, async ({ uid, st }, k) => {
        let u;
        try {
          u = await queryIncidents(
            [{ property: "id", op: "eq", extKey: "MODIFIEDTICKET", value: uid, id: "ModifiedBy" }],
            customBaseF,
            textCalib,
            { pg: Math.floor(st / perUserLim) + 1, st, lim: perUserLim, useSharedFallback: true },
          );
        } catch (e) {
          // Un operatore che non risponde non deve far sparire i ticket già trovati per gli altri:
          // si continua senza di lui e lo si riprova con "Mostra altri" dallo stesso punto
          if (isFatal(e)) throw e;
          log(`MODIFIEDTICKET ${uid}: ${e.message}`);
          errs.push(e);
          nextSlots[k] = { uid, next: st, retry: true };
          return null;
        }
        if (u.rawCount > maxRaw) maxRaw = u.rawCount;
        if (u.total > maxTotal) maxTotal = u.total;
        if (u.rawCount >= perUserLim && u.total > st + perUserLim) nextSlots[k] = { uid, next: st + perUserLim };
        let added = 0;
        for (const row of u.rows) {
          if (row && row.id && !map.has(row.id)) {
            map.set(row.id, row);
            added++;
          }
        }
        if (added > 0) {
          const curRows = [...map.values()];
          noteRows(curRows);
          onPart(partKey, curRows);
        }
        return u;
      });
      sink.mod = nextSlots.filter(Boolean).map(({ uid, next }) => ({ uid, next }));
      if (errs.length && !modErrNotified) {
        modErrNotified = true;
        const n = errs.length;
        onNotice(
          `Gruppo partecipante: non è stato possibile leggere i ticket modificati da ${n} ${n === 1 ? "operatore" : "operatori"} del gruppo su ${slots.length}. Premi ↻ per riprovare.`,
        );
      }
      if (errs.length && errs.length === slots.length) throw errs[0];
      return { rows: [...map.values()], rawCount: maxRaw, total: maxTotal, hasMore: nextSlots.some((s) => s && !s.retry) };
    };

    const runPipe = async () => {
      const joined = allIds.join("|");
      try {
        return await queryIncidents(
          [{ property: "id", op: "eq", extKey: "MODIFIEDTICKET", value: joined, id: "ModifiedBy" }],
          customBaseF,
          textCalib,
          { useSharedFallback: true },
        );
      } catch (e) {
        if (isFatal(e)) throw e;
        return await queryIncidents(
          [{ property: "id", op: "in", extKey: "MODIFIEDTICKET", value: joined, id: "ModifiedBy" }],
          customBaseF,
          textCalib,
          { useSharedFallback: true },
        );
      }
    };

    let out;
    if (cursorMod) {
      out = await runSinglePool();
    } else if (allIds.length === 1) {
      out = await queryIncidents(
        [{ property: "id", op: "eq", extKey: "MODIFIEDTICKET", value: allIds[0], id: "ModifiedBy" }],
        customBaseF,
        textCalib,
        { useSharedFallback: true },
      );
    } else if (caps.modifiedByMode === "single") {
      out = await runSinglePool();
    } else {
      let useSingle = false;
      try {
        out = await runPipe();
        if (out.total > 0 || out.rawCount > 0) {
          caps.modifiedByMode = "pipe";
        } else if (caps.modifiedByMode !== "pipe") {
          // Autocalibrazione su Touch: verifica una volta se `MODIFIEDTICKET` accetta liste `u1|u2` oppure solo un utente alla volta
          let probeTransient = false;
          const probePipe = await hda.listData("Incidents", {
            conditions: [DOMAIN_CONDITION, { property: "id", op: "eq", extKey: "MODIFIEDTICKET", value: `${allIds[0]}|${allIds[1]}`, id: "ModifiedBy" }],
            limit: 1,
            signal,
          }).catch((e) => {
            if (isTransient(e)) probeTransient = true;
            return { total: 0 };
          });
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
              // Se la prova con la lista non ha risposto per un errore passeggero, non si può dire che la lista
              // non sia accettata: modalità single solo per questa ricerca
              if (!probeTransient) caps.modifiedByMode = "single";
              useSingle = true;
            }
          }
        }
      } catch (e) {
        if (isFatal(e)) throw e;
        log(`MODIFIEDTICKET multi-utente (${e.message}): eseguo richieste per singolo operatore`);
        // Timeout/errori passeggeri: single solo per questa ricerca, senza salvarlo in caps
        if (!isTransient(e)) caps.modifiedByMode = "single";
        useSingle = true;
      }
      // Fuori dal try: se anche il pool single fallisce non va rilanciato una seconda volta dal catch
      if (useSingle) out = await runSinglePool();
    }
    noteRows(out.rows);
    onPart(partKey, out.rows);
    return out;
  };

  // Ramo 3: Ticket lavorati/modificati dagli operatori del gruppo (`MODIFIEDTICKET`)
  // Senza filtri data/stato (solo Gruppo partecipante o parola + Gruppo partecipante) con ordinamento dal più recente,
  // limita la prima scansione a una finestra indicizzata su LastChange (180g / 365g) con fallback automatico sullo storico.
  // Con "Mostra altri" si prosegue nella stessa finestra della pagina 1 (data ISO esatta dal cursore), altrimenti
  // la pagina 2 non sarebbe il seguito della pagina 1 (ticket saltati e doppioni).
  const modUpdFrom = more ? (cursorIn ? cursorIn.updFrom : "") : useRecentModWindow ? daysAgoIso(recentModDays) : "";
  const modInitialBaseF = modUpdFrom ? { ...baseF, updFrom: modUpdFrom } : baseF;
  const mainModSink = {};
  leg3P = runModifiedLeg({
    customBaseF: modInitialBaseF,
    deferForFastLegs: deferModForFastLegs,
    sink: mainModSink,
  });

  // Ramo 4a: Recupero veloce dei ticket emersi dalle conversazioni/note (indipendente dal fallback Oggetto)
  convFetchP = (async () => {
    if (more) return [];
    const [{ allIds = [] }, convInfo] = await Promise.all([usersPromise, convScanP]);
    const candidateTids = (convInfo && convInfo.candidateTids) || [];
    if (!candidateTids.length) return [];
    // Non blocca dietro a Ramo 3 quando Ramo 3 è in modalità single-user (multi-richiesta lenta):
    // attende solo i rami veloci (Owner, Assegnato). Ramo 3 (singola richiesta pipe/1-utente) si attende solo se
    // può cambiare quali ID si recuperano (oltre 80 ID da recuperare, tagliati sotto) o come si verificano
    // (più parole: la verifica legge le conversazioni a blocchi). Gli ID che anche Ramo 3 restituisce vengono
    // scartati nell'unione finale (vince la riga di Ramo 3), quindi il risultato non cambia.
    await Promise.all([leg1P.catch(() => null), leg2P.catch(() => null)]);
    if (!deferModForFastLegs && (allIds.length <= 1 || caps.modifiedByMode === "pipe")) {
      const localVerify = queryTerms(baseF.text || "").length <= 1 && queryTerms(baseF.subject || "").length <= 1;
      const pending = candidateTids.filter((id) => !knownIds.has(id)).length;
      if (!localVerify || pending > 80) await leg3P.catch(() => null);
    }
    const missing = candidateTids.filter((id) => !knownIds.has(id)).slice(0, 80);
    if (!missing.length) return [];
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
      noteRows(fetched);
      onPart("pg_conv", fetched);
    }
    return fetched;
  })();

  // Ramo 4b: Fallback parole nel solo Oggetto (Subject LIKE non indicizzato: parte solo dopo i rami FullText
  // e viene saltato se i rami FullText hanno già prodotto risultati sufficienti)
  const subTaskP = (async () => {
    if (more || !hasText || typeof fallbackToSubject !== "function") return [];
    await Promise.all([
      leg1P.catch(() => null),
      leg2P.catch(() => null),
      convFetchP.catch(() => null),
      leg3P.catch(() => null),
    ]);
    if (signal && signal.aborted) return [];
    const skipThreshold = Math.min(size, 15);
    if (knownIds.size >= skipThreshold) return [];

    const { allIds = [] } = await usersPromise;
    const allIdsSet = new Set(allIds);
    const groupIdsSet = new Set(groupIds);
    const subF = fallbackToSubject(baseF);
    const subRes = await queryIncidents([], subF, calibForSearch, { pg: 1, st: 0, lim: Math.min(legLimit, size) });
    const directKeep = [];
    const needCheck = [];
    for (const r of subRes.rows) {
      if (!r || !r.id || knownIds.has(r.id)) continue;
      if (
        groupIdsSet.has(r.ownerGroupId) ||
        groupIdsSet.has(r.assignedGroupId) ||
        groupIdsSet.has(r.assignedId) ||
        allIdsSet.has(r.ownerUserId) ||
        allIdsSet.has(r.assignedId)
      ) {
        directKeep.push(r);
      } else if (allIdsSet.size > 0 && needCheck.length < 40) {
        needCheck.push(r);
      }
    }
    if (needCheck.length) {
      const hitIds = new Set();
      const conv = await hda.projection(
        "TicketConversationItem",
        [{ property: "TicketID", op: needCheck.length > 1 ? "in" : "eq", value: needCheck.map((r) => r.id).join("|") }],
        ["TicketID", "UserID"],
        1500,
        signal,
      ).catch((e) => {
        if (isFatal(e)) throw e;
        return [];
      });
      for (const c of conv || []) {
        const tid = String((c && c.TicketID) || "").trim();
        if (tid && allIdsSet.has(String(c.UserID || "").trim())) hitIds.add(tid);
      }
      for (const r of needCheck) if (hitIds.has(String(r.id).trim())) directKeep.push(r);
    }
    if (directKeep.length) {
      noteRows(directKeep);
      onPart("pg_sub", directKeep);
    }
    return directKeep;
  })();

  const leg4P = (async () => {
    if (more) return { rows: [], rawCount: 0, total: 0, skipped: true };
    const [convRows, subRows] = await Promise.all([
      convFetchP,
      subTaskP.catch((e) => {
        if (isFatal(e)) throw e;
        return [];
      }),
    ]);
    const outRows = [...(convRows || []), ...(subRows || [])];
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

  // Fallback automatico sullo storico completo se la finestra veloce LastChange ha prodotto pochi/zero ticket:
  // - solo Gruppo partecipante: solo se 0 risultati (gruppo inattivo da >180g)
  // - parola + Gruppo partecipante senza date/stato: se < 10 risultati (parole rare o ticket datati)
  const deepFallbackThreshold = isPgOnly ? 1 : Math.min(size, 10);
  const deepModSink = {};
  let deepUsed = false;
  if (useRecentModWindow && byId.size < deepFallbackThreshold && !(signal && signal.aborted)) {
    try {
      const deepMod = await runModifiedLeg({ customBaseF: baseF, deferForFastLegs: false, partKey: "pg_mod_deep", sink: deepModSink });
      if (deepMod && !deepMod.skipped) {
        anySuccess = true;
        deepUsed = true;
        for (const r of deepMod.rows || []) {
          if (r && r.id && !byId.has(r.id)) byId.set(r.id, r);
        }
        paginatedLegs.push(deepMod);
      }
    } catch (e) {
      if (isFatal(e)) throw e;
      log(`gruppo partecipante storico esteso: ${e && e.message}`);
    }
  }

  if (!anySuccess && firstErr) throw firstErr;

  const merged = [...byId.values()];
  // Ramo 3 in modalità single-user decide da sé (per operatore) se ha altre righe: vedi runSinglePool
  const anyLegHasMore = paginatedLegs.some((l) =>
    typeof l.hasMore === "boolean" ? l.hasMore : l.rawCount >= legLimit && l.total > start + legLimit,
  );
  const maxLegTotal = Math.max(0, ...paginatedLegs.map((l) => l.total || 0));
  // Stato del Ramo 3 per "Mostra altri": dopo il fallback sullo storico si prosegue sullo storico (senza finestra)
  const modSink = deepUsed ? deepModSink : mainModSink;
  return {
    rows: merged,
    total: anyLegHasMore ? Math.max(maxLegTotal, merged.length + 1) : merged.length,
    hasMore: anyLegHasMore,
    pgCursor: anyLegHasMore
      ? { updFrom: deepUsed ? "" : modUpdFrom, mod: Array.isArray(modSink.mod) ? modSink.mod : null }
      : null,
  };
}
