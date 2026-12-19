// Elenchi per i suggerimenti (gruppi, operatori, clienti, prodotti).
//
// Si caricano dal portale quando possibile (Projection) e in ogni caso si arricchiscono con
// quello che compare nei risultati delle ricerche ("raccolti"), così i suggerimenti funzionano
// anche se un elenco completo non è disponibile.

import { norm, tokens, pool } from "./util.js";

const DAY = 86400000;
const NON_OPERATOR_ID = /^#|^CP$|^G\d/i;
const USER_SEARCH_TTL = 2 * 60 * 1000;
const USER_SEARCH_BACKOFF_MS = 30 * 1000;
// volte in cui un operatore di confronto, una colonna o un filtro fallisce per un errore passeggero mentre il
// ripiego subito dopo risponde: alla terza si considera rifiutato dal portale (un rifiuto esplicito vale subito)
const USER_SEARCH_TRANSIENT_STRIKES = 3;
const USER_SEARCH_OPS = [
  { key: "like:1", op: "like", wrap: true, mode: "contains" },
  { key: "ct:0", op: "ct", wrap: false, mode: "contains" },
  { key: "like:0", op: "like", wrap: false, mode: "contains" },
  { key: "sw:0", op: "sw", wrap: false, mode: "prefix" },
];

function isValidOperatorId(id) {
  const s = String(id || "").trim();
  return Boolean(s && !NON_OPERATOR_ID.test(s) && !/[|\r\n\t]/.test(s));
}

function cleanLabel(s) {
  return String(s || "").replace(/\s+/g, " ").trim();
}

function operatorNameKey(label) {
  const cleaned = norm(label).replace(/['’.\-_]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  const parts = cleaned.split(" ").filter(Boolean);
  return parts.length >= 2 ? [...parts].sort().join(" ") : cleaned;
}

function sanitizeQueryText(q) {
  return String(q || "").replace(/[*%[\]]+/g, " ").replace(/\s+/g, " ").trim();
}

function parseActiveFlag(v) {
  if (typeof v === "boolean") return v;
  if (v === 1 || v === "1" || (typeof v === "string" && v.toLowerCase() === "true")) return true;
  if (v === 0 || v === "0" || (typeof v === "string" && v.toLowerCase() === "false")) return false;
  return undefined;
}

/** { inactive } solo se il portale ha restituito un valore Active riconoscibile: un valore mancante non cancella quello noto. */
function activeExtra(v) {
  const flag = parseActiveFlag(v);
  return flag === undefined ? {} : { inactive: !flag };
}

/**
 * Errore passeggero (portale o rete non disponibili, timeout, HTTP 5xx/408/429, collegamento del portale):
 * non dice nulla su colonne, filtri o operatori accettati, quindi non va memorizzato come "non supportato".
 */
function isTransientError(e) {
  const info = (e && e.info) || {};
  const status = Number(info.status) || 0;
  return Boolean(
    info.infra ||
      status >= 500 ||
      status === 408 ||
      status === 429 ||
      /raggiungibile|timeout|tempo limite|scaduto|failed to fetch|networkerror|could not establish connection|message port closed/i.test(String((e && e.message) || "")),
  );
}

export function makeLookups(hda, { kvGet, kvSet, log = () => {} }) {
  const lists = {
    groups: new Map(),
    users: new Map(),
    accounts: new Map(),
    catalog: new Map(),
    services: new Map(),
    catalogItems: new Map(),
    catalogFolders: new Map(),
  };
  const userKeyByUpper = new Map(); // UPPERCASE ID → chiave canonica in lists.users
  const loaded = { groups: false, users: false, userGroups: false, catalog: false, services: false, catalogItems: false, catalogFolders: false };
  const groupMembers = new Map(); // groupId → Set<userId>
  const GROUP_USERS_TTL = 2 * 60 * 60 * 1000; // 2 ore, persistito in IndexedDB
  const groupUsersCache = new Map(); // cacheKey → { at, ids }
  const checkedUsers = new Set(); // userId già interrogati senza gruppo disponibile nella sessione
  const checkedGroups = new Set(); // groupId già interrogati senza descrizione nella sessione
  let relUserGroupOk = null;
  let userGroupDotOk = null; // User.DefaultUserGroup.Description in Projection("User")
  let userDefGroupColOk = null; // DefaultUserGroupID in Projection("User")
  let userActiveColOk = null; // Active in Projection("User")
  let userActiveFilter = null; // null | true | "true" | false
  let userSearchOp = null; // null | { key, op, wrap, mode }
  const userSearchOpBad = new Set(); // operatori di confronto rifiutati dal portale
  const transientStrikes = new Map(); // capacità → errori passeggeri seguiti da un ripiego riuscito
  let userMultiCondOk = null; // più condizioni FullName in AND in Projection("User")
  const userSearchCache = new Map(); // normQ → { at, ids, complete, mode, q }
  let userSearchBackoffUntil = 0;
  let relGroupUserOk = null; // Relations.User.ID in Projection("UserGroup")
  const loadedAt = {}; // elenco → quando è stato caricato completo (ciascuno resta valido 7 giorni)
  const inflight = {}; // un solo caricamento alla volta per elenco (si scrive mentre carica)
  const failed = {}; // elenchi non disponibili: non si riprova a ogni tasto
  let dirty = false;
  let saveTimer = null;

  /**
   * Una capacità (operatore, colonna, filtro) è fallita per un errore passeggero mentre il ripiego ha risposto:
   * vero alla USER_SEARCH_TRANSIENT_STRIKES-esima volta (allora la si tratta come rifiutata dal portale).
   */
  function transientStrike(key) {
    const n = (transientStrikes.get(key) || 0) + 1;
    if (n < USER_SEARCH_TRANSIENT_STRIKES) {
      transientStrikes.set(key, n);
      return false;
    }
    transientStrikes.delete(key);
    return true;
  }

  /** Chiave con cui l'operatore è in lists.users (grafia canonica), anche se l'ID arriva con maiuscole/minuscole diverse. */
  function userKey(id) {
    const s = String(id == null ? "" : id).trim();
    return lists.users.has(s) ? s : userKeyByUpper.get(s.toUpperCase()) || s;
  }

  function addUserGroup(userId, groupId) {
    const uid = String(userId || "").trim();
    const gid = String(groupId || "").trim();
    if (!uid || !gid || uid === gid || !isValidOperatorId(uid)) return;
    let set = groupMembers.get(gid);
    if (!set) {
      set = new Set();
      groupMembers.set(gid, set);
    }
    set.add(uid);
    const key = lists.users.has(uid) ? uid : userKeyByUpper.get(uid.toUpperCase());
    const prev = key ? lists.users.get(key) : null;
    if (prev) {
      const groups = Array.isArray(prev.groups) ? prev.groups.slice() : [];
      if (!groups.includes(gid)) {
        groups.push(gid);
        lists.users.set(key, { ...prev, groups });
        dirty = true;
      }
    }
  }

  function replaceGroupMemberKey(oldKey, newKey) {
    if (!oldKey || oldKey === newKey) return;
    for (const set of groupMembers.values()) {
      if (set.has(oldKey)) {
        set.delete(oldKey);
        set.add(newKey);
      }
    }
  }

  function add(kind, id, label, extra = {}) {
    if (!id || !label || !lists[kind]) return;
    const sid = String(id).trim();
    const lbl = cleanLabel(label);
    if (!sid || !lbl) return;
    const m = lists[kind];
    if (kind === "users") {
      if (!isValidOperatorId(sid)) return;
      const up = sid.toUpperCase();
      const existingKey = m.has(sid) ? sid : userKeyByUpper.get(up) || null;
      const prev = existingKey ? m.get(existingKey) : undefined;
      // Preferisce la grafia del server (o quella maiuscola) se una riga ha solo maiuscole/minuscole diverse
      const sidIsUpper = sid === sid.toUpperCase();
      const exIsUpper = existingKey ? existingKey === existingKey.toUpperCase() : false;
      const targetId = prev && existingKey && (
        (prev.fromServer && !extra.fromServer) ||
        (exIsUpper && !sidIsUpper) ||
        (prev.fromServer && extra.fromServer && !(sidIsUpper && !exIsUpper))
      ) ? existingKey : sid;
      const nextLbl = prev && prev.label && norm(prev.label) !== norm(targetId) && norm(lbl) === norm(targetId) ? prev.label : lbl;
      const gSet = new Set([
        ...(prev && Array.isArray(prev.groups) ? prev.groups : []),
        ...(Array.isArray(extra.groups) ? extra.groups : []),
      ]);
      const defG = String(extra.defaultGroupId || (prev && prev.defaultGroupId) || "").trim();
      const defGName = cleanLabel(extra.defaultGroupName || (prev && prev.defaultGroupName) || "");
      if (defG) gSet.add(defG);
      const mergedGroups = [...gSet];
      const nextInactive = typeof extra.inactive === "boolean"
        ? extra.inactive
        : (prev && typeof prev.inactive === "boolean" ? prev.inactive : undefined);
      const nextFromTicket = Boolean(extra.fromTicket || (prev && prev.fromTicket));
      const nextFromServer = Boolean(extra.fromServer || (prev && prev.fromServer));
      const changed =
        !prev ||
        existingKey !== targetId ||
        prev.label !== nextLbl ||
        nextInactive !== prev.inactive ||
        nextFromTicket !== Boolean(prev.fromTicket) ||
        nextFromServer !== Boolean(prev.fromServer) ||
        (defG && defG !== (prev.defaultGroupId || "")) ||
        (defGName && defGName !== (prev.defaultGroupName || "")) ||
        mergedGroups.length !== ((prev.groups && prev.groups.length) || 0);
      if (changed) {
        if (existingKey && existingKey !== targetId) {
          m.delete(existingKey);
          replaceGroupMemberKey(existingKey, targetId);
        }
        const merged = {
          ...prev,
          ...extra,
          id: targetId,
          label: nextLbl,
          ...(defG ? { defaultGroupId: defG } : {}),
          ...(defGName ? { defaultGroupName: defGName } : {}),
          ...(mergedGroups.length ? { groups: mergedGroups } : {}),
        };
        if (nextInactive !== undefined) merged.inactive = nextInactive;
        else delete merged.inactive;
        if (nextFromTicket) merged.fromTicket = true;
        else delete merged.fromTicket;
        if (nextFromServer) merged.fromServer = true;
        else delete merged.fromServer;
        m.set(targetId, merged);
        userKeyByUpper.set(up, targetId);
        dirty = true;
      }
      for (const gid of mergedGroups) addUserGroup(targetId, gid);
      return;
    }
    const prev = m.get(sid);
    if (!prev || prev.label !== lbl) {
      m.set(sid, { id: sid, ...prev, ...extra, label: lbl });
      dirty = true;
    }
  }

  function scheduleSave() {
    if (!dirty || saveTimer) return;
    saveTimer = setTimeout(async () => {
      saveTimer = null;
      dirty = false;
      try {
        const o = {};
        for (const [k, m] of Object.entries(lists)) o[k] = [...m.values()].slice(0, 30000);
        // il segno "elenco completo" va salvato insieme (con l'istante di ciascun elenco), altrimenti al riavvio si riscaricherebbe tutto;
        // at/loaded restano nel formato precedente (con l'istante più vecchio) per le versioni che leggono solo quelli
        const times = Object.values(loadedAt);
        const full = times.length ? { loadedAt: { ...loadedAt }, at: Math.min(...times), loaded: { ...loaded } } : undefined;
        const now = Date.now();
        const groupUsers = [];
        for (const [k, v] of groupUsersCache.entries()) {
          if (v && now - v.at < GROUP_USERS_TTL) groupUsers.push([k, v]);
        }
        await kvSet("lookups", { at: now, groupsVer: 2, ...o, full, ...(groupUsers.length ? { groupUsers } : {}) });
      } catch (e) {
        dirty = true; // si riprova al prossimo salvataggio
        log(`salvataggio elenchi: ${(e && e.message) || e}`);
      }
    }, 1500);
  }

  function restoreUserScore(u) {
    return (
      (u.inactive === false ? 8 : u.inactive === true ? -8 : 0) +
      (u.defaultGroupId ? 4 : 0) +
      (u.fromServer ? 2 : 0) +
      (u.label && norm(u.label) !== norm(u.id) ? 1 : 0)
    );
  }

  async function restore() {
    const saved = await kvGet("lookups", null);
    if (!saved) return;
    const trustedGroups = Number(saved.groupsVer) >= 2;
    for (const k of Object.keys(lists)) {
      if (k === "users") {
        for (const raw of saved[k] || []) {
          if (!raw || !isValidOperatorId(raw.id)) continue;
          const sid = String(raw.id).trim();
          const lbl = cleanLabel(raw.label);
          if (!lbl) continue;
          let x = { ...raw, id: sid, label: lbl };
          if (!trustedGroups && Array.isArray(raw.groups)) {
            const { groups: _polluted, ...clean } = x;
            x = raw.defaultGroupId ? { ...clean, groups: [raw.defaultGroupId] } : clean;
          }
          const up = sid.toUpperCase();
          const prevKey = userKeyByUpper.get(up);
          if (prevKey) {
            const ex = lists.users.get(prevKey);
            if (ex && restoreUserScore(x) <= restoreUserScore(ex)) continue;
            lists.users.delete(prevKey);
            for (const set of groupMembers.values()) set.delete(prevKey);
          }
          lists.users.set(sid, x);
          userKeyByUpper.set(up, sid);
        }
        for (const x of lists.users.values()) {
          if (x.defaultGroupId) addUserGroup(x.id, x.defaultGroupId);
          if (trustedGroups && Array.isArray(x.groups)) {
            for (const gid of x.groups) addUserGroup(x.id, gid);
          }
        }
        continue;
      }
      for (const raw of saved[k] || []) {
        if (!raw || raw.id == null) continue;
        lists[k].set(String(raw.id), raw);
      }
    }
    if (trustedGroups && Array.isArray(saved.groupUsers)) {
      const now = Date.now();
      for (const entry of saved.groupUsers) {
        if (!Array.isArray(entry) || entry.length < 2) continue;
        const [k, v] = entry;
        if (k && v && Array.isArray(v.ids) && now - (v.at || 0) < GROUP_USERS_TTL) {
          groupUsersCache.set(String(k), { at: v.at, ids: v.ids.map(String) });
        }
      }
    }
    if (saved.full) {
      const now = Date.now();
      const fresh = (t) => Number.isFinite(t) && t > 0 && now - t < 7 * DAY;
      if (saved.full.loadedAt && typeof saved.full.loadedAt === "object") {
        for (const [k, t] of Object.entries(saved.full.loadedAt)) {
          if (k in loaded && fresh(t)) {
            loaded[k] = true;
            loadedAt[k] = t;
          }
        }
      } else if (fresh(saved.full.at)) {
        // formato precedente: un solo istante per tutti gli elenchi
        for (const [k, v] of Object.entries(saved.full.loaded || {})) {
          if (k in loaded && v === true) {
            loaded[k] = true;
            loadedAt[k] = saved.full.at;
          }
        }
      }
    }
  }

  /** Raccoglie etichette di gruppi, persone e clienti dalle righe dei risultati (senza dedurre l'appartenenza ai gruppi) */
  function harvest(rows) {
    for (const r of rows) {
      add("groups", r.ownerGroupId, r.ownerGroup);
      add("groups", r.assignedGroupId, r.assignedGroup);
      add("users", r.ownerUserId, r.ownerUser, { fromTicket: true });
      if (r.assignedId && r.assigned) {
        if (/^G\d/i.test(String(r.assignedId).trim())) add("groups", r.assignedId, r.assigned);
        else add("users", r.assignedId, r.assigned, { fromTicket: true });
      }
      if (r.accountId) add("accounts", r.accountId, r.account, { code: r.customerCode || "" });
    }
    scheduleSave();
  }

  async function tryProjection(entities, columns, limit, signal) {
    for (const e of entities) {
      try {
        return await hda.projection(e, [], columns, limit, signal);
      } catch (err) {
        if (err && (err.name === "AbortError" || err.name === "AuthError")) throw err;
        log(`elenco ${e}: ${err.message}`);
      }
    }
    return null;
  }

  function flattenTree(nodes, prefix = "", out = []) {
    for (const n of nodes || []) {
      if (!n || n.id == null) continue;
      const txt = String(n.text || n.ObjectDescription || n.Name || "").trim();
      if (!txt) continue;
      const path = prefix ? `${prefix} › ${txt}` : txt;
      out.push({ id: String(n.id), label: path, short: txt, parent: prefix });
      if (Array.isArray(n.children) && n.children.length) flattenTree(n.children, path, out);
    }
    return out;
  }

  function loadFull(kind) {
    if (loaded[kind]) return Promise.resolve(true);
    if (failed[kind] && Date.now() - failed[kind] < 10 * 60 * 1000) return Promise.resolve(false);
    if (!inflight[kind]) {
      inflight[kind] = loadFullNow(kind)
        .catch(() => false)
        .then((ok) => {
          if (!ok) failed[kind] = Date.now();
          delete inflight[kind];
          return ok;
        });
    }
    return inflight[kind];
  }

  async function loadFullNow(kind) {
    let ok = false;
    if (kind === "groups") {
      const rows = await tryProjection(["UserGroup", "UserGroups"], ["ID", "Description", "Active"], 5000);
      if (rows && rows.length) {
        rows.forEach((r) => add("groups", r.ID, r.Description, activeExtra(r.Active)));
        ok = true;
      }
    } else if (kind === "users") {
      let rows = await tryProjection(["User", "Users"], ["ID", "FullName", "Active", "DefaultUserGroupID"], 30000);
      if (rows && rows.length) {
        rows.forEach((r) => {
          const defG = String(r.DefaultUserGroupID || "").trim();
          add("users", r.ID, r.FullName || r.ID, { ...activeExtra(r.Active), defaultGroupId: defG, fromServer: true });
        });
        loaded.userGroups = true;
        loadedAt.userGroups = Date.now();
        ok = true;
      } else {
        rows = await tryProjection(["User", "Users"], ["ID", "FullName", "Active"], 30000);
        if (rows && rows.length) {
          rows.forEach((r) => add("users", r.ID, r.FullName, { ...activeExtra(r.Active), fromServer: true }));
          ok = true;
        }
      }
    } else if (kind === "catalog") {
      const rows = await tryProjection(["CatalogItem", "CatalogItems"], ["ID", "Description", "Code"], 10000);
      if (rows && rows.length) {
        rows.forEach((r) => add("catalog", r.ID, r.Description, { code: r.Code || "" }));
        ok = true;
      }
    } else if (kind === "services") {
      // Prodotti KB (Services con ServiceTypeID = "3C" = Prodotto, verificato in Touch)
      try {
        const res = await hda.listData("Services", {
          conditions: [{ property: "ServiceTypeID", value: "3C", op: "eq", id: "TypeFilter" }],
          limit: 500,
          sort: [{ property: "c6", direction: "ASC" }],
        });
        if (res && res.rows && res.rows.length) {
          for (const r of res.rows) {
            const id = String(r.c1 || r.ID || "").trim();
            const label = String(r.c6 || r.c0 || r.TranslatedName || r.Description || "").trim();
            const code = String(r.c3 || r.ServiceCode || "").trim();
            const parent = String(r.c2 || "").trim();
            if (id && label) add("services", id, label, { code, type: parent });
          }
          ok = true;
        }
      } catch (e) {
        log(`elenco prodotti (Services): ${e.message}`);
      }
      if (!ok && typeof hda.hierarchyTree === "function") {
        try {
          const tree = await hda.hierarchyTree("Service");
          const flat = flattenTree(tree);
          if (flat.length) {
            flat.forEach((x) => add("services", x.id, x.short || x.label, { type: x.parent }));
            ok = true;
          }
        } catch (e) {
          log(`albero prodotti (Service): ${e.message}`);
        }
      }
    } else if (kind === "catalogItems") {
      // Argomento KB (KB04) ed Elemento di catalogo FAQ (Relations.CatalogItem.ID)
      try {
        const res = await hda.listData("CatalogItems", {
          conditions: [{ property: "CatalogItemStatusID", value: "1|2", op: "eq", id: "StatusFilter" }],
          limit: 500,
        });
        if (res && res.rows && res.rows.length) {
          for (const r of res.rows) {
            const id = String(r.c4 != null ? r.c4 : r.ID || "").trim();
            const label = String(r.c8 || r.TranslatedDescription || r.c0 || "").trim();
            const folder = String(r.c0 || "").trim();
            if (id && label) add("catalogItems", id, label, { type: folder });
          }
          ok = true;
        }
      } catch (e) {
        log(`elenco argomenti (CatalogItems): ${e.message}`);
      }
      if (!ok) {
        const rows = await tryProjection(["CatalogItem", "CatalogItems"], ["ID", "TranslatedDescription", "Description"], 5000);
        if (rows && rows.length) {
          rows.forEach((r) => add("catalogItems", r.ID, r.TranslatedDescription || r.Description));
          ok = true;
        }
      }
    } else if (kind === "catalogFolders") {
      // Cartelle KB e FAQ (TreeData?entity=CatalogFolders)
      if (typeof hda.treeData === "function") {
        try {
          const tree = await hda.treeData("CatalogFolders");
          const flat = flattenTree(tree);
          if (flat.length) {
            flat.forEach((x) => add("catalogFolders", x.id, x.label, { type: x.parent ? "" : "Cartella" }));
            ok = true;
          }
        } catch (e) {
          log(`albero cartelle (CatalogFolders): ${e.message}`);
        }
      }
    }
    loaded[kind] = ok;
    if (ok) {
      loadedAt[kind] = Date.now();
      dirty = true;
      scheduleSave();
    } else {
      delete loadedAt[kind];
    }
    return ok;
  }

  function match(items, q, limit = 30) {
    const ws = tokens(q);
    const out = [];
    for (const it of items) {
      const l = norm(it.label + " " + (it.code || "") + " " + (it.type || "") + " " + it.id);
      if (ws.every((w) => l.includes(w))) out.push(it);
    }
    const q0 = norm(q);
    out.sort((a, b) => (norm(b.label).startsWith(q0) - norm(a.label).startsWith(q0)) || (!!a.inactive - !!b.inactive) || a.label.localeCompare(b.label));
    return out.slice(0, limit);
  }

  let accountOp = null;
  async function searchAccounts(q, { signal } = {}) {
    const t = String(q || "").trim();
    const local = match(lists.accounts.values(), t, 15);
    if (t.length < 2) return local;
    const cols = ["ID", "CompanyName", "AccountCode", "City"];
    const found = [];
    try {
      if (/^\d{3,}$/.test(t)) {
        found.push(...(await hda.projection("Account", [{ property: "AccountCode", op: "eq", value: t }], cols, 10, signal)));
      } else {
        for (const op of accountOp ? [accountOp] : ["sw", "like"]) {
          try {
            const rows = await hda.projection("Account", [{ property: "CompanyName", op, value: t }], cols, 25, signal);
            accountOp = op;
            found.push(...rows);
            break;
          } catch (e) {
            if (e && e.name === "AbortError") throw e;
            log(`clienti (${op}): ${e.message}`);
          }
        }
      }
    } catch (e) {
      if (e && e.name === "AbortError") throw e;
      log("ricerca clienti: " + e.message);
    }
    for (const r of found) add("accounts", r.ID, r.CompanyName, { code: r.AccountCode || "", city: r.City || "" });
    scheduleSave();
    const ids = new Set();
    return [...found.map((r) => lists.accounts.get(String(r.ID))), ...local].filter((x) => x && !ids.has(x.id) && ids.add(x.id)).slice(0, 30);
  }

  const isUserColError = (e) => /column|property|field|expression|invalid|unknown|defaultusergroup|active/i.test(String((e && e.message) || ""));

  async function projectionUsers(conds, lim, signal) {
    const levels = [];
    if (userGroupDotOk !== false && userDefGroupColOk !== false && userActiveColOk !== false) {
      levels.push({ id: "full", cols: ["ID", "FullName", "Active", "DefaultUserGroupID", "DefaultUserGroup.Description"] });
    }
    if (userDefGroupColOk !== false && userActiveColOk !== false) {
      levels.push({ id: "noDot", cols: ["ID", "FullName", "Active", "DefaultUserGroupID"] });
    }
    if (userActiveColOk !== false) {
      levels.push({ id: "noDefG", cols: ["ID", "FullName", "Active"] });
    }
    levels.push({ id: "min", cols: ["ID", "FullName"] });

    let lastErr = null;
    const levelErrs = [];
    for (let i = 0; i < levels.length; i++) {
      const lv = levels[i];
      try {
        const rows = await hda.projection("User", conds, lv.cols, lim, signal);
        transientStrikes.delete(`col:${lv.id}`);
        if (i > 0) {
          for (let j = 0; j < i; j++) {
            // si rinuncia a una colonna solo se il portale l'ha rifiutata (un errore passeggero conta solo se si ripete)
            const err = levelErrs[j];
            const refused = isTransientError(err) ? transientStrike(`col:${levels[j].id}`) : isUserColError(err);
            if (!refused) continue;
            const prevId = levels[j].id;
            if (prevId === "full") userGroupDotOk = false;
            else if (prevId === "noDot") userDefGroupColOk = false;
            else if (prevId === "noDefG") userActiveColOk = false;
          }
        } else if (lv.id === "full") {
          userGroupDotOk = true;
          userDefGroupColOk = true;
          userActiveColOk = true;
        }
        return Array.isArray(rows) ? rows : [];
      } catch (e) {
        if (e && (e.name === "AbortError" || e.name === "AuthError")) throw e;
        lastErr = e;
        levelErrs[i] = e;
        log(`ricerca operatori (colonne ${lv.id}): ${e.message}`);
        if (lv.id !== "full" && !isUserColError(e)) break;
      }
    }
    throw lastErr;
  }

  function ingestServerUsers(rows) {
    const activeIds = [];
    for (const r of rows || []) {
      if (!r || !isValidOperatorId(r.ID)) continue;
      const defG = String(r.DefaultUserGroupID || "").trim();
      const defGName = cleanLabel(r["DefaultUserGroup.Description"]);
      if (defG && defGName) add("groups", defG, defGName);
      const fullName = cleanLabel(r.FullName);
      const activeFlag = parseActiveFlag(r.Active);
      const extra = {
        fromServer: true,
        ...(activeFlag !== undefined ? { inactive: !activeFlag } : {}),
        ...(defG ? { defaultGroupId: defG } : {}),
        ...(defGName ? { defaultGroupName: defGName } : {}),
      };
      add("users", r.ID, fullName || r.ID, extra);
      if (activeFlag !== false) {
        const up = String(r.ID).trim().toUpperCase();
        const key = userKeyByUpper.get(up) || String(r.ID).trim();
        activeIds.push(key);
      }
    }
    return [...new Set(activeIds)];
  }

  function dedupeAndRankUsers(items, { clean, words, isIdQuery, liveIds, limit = 30 }) {
    const normQ = norm(clean);
    const curId = String(hda.currentUserId || "").trim().toUpperCase();
    const byUpper = new Map();

    const makeEntry = (u) => {
      if (!u || !isValidOperatorId(u.id) || u.inactive === true) return null;
      const id = String(u.id).trim();
      const label = cleanLabel(u.label);
      if (!label || /^#/.test(label)) return null;
      const hasRealLabel = norm(label) !== norm(id);
      if (!hasRealLabel && !(isIdQuery && norm(id).includes(normQ))) return null;
      const hay = norm(label + " " + id);
      if (!words.every((w) => hay.includes(w))) return null;

      const upper = id.toUpperCase();
      const groupId = String(u.defaultGroupId || (Array.isArray(u.groups) && u.groups[0]) || "").trim();
      const groupLabel = userGroupLabel(id) || cleanLabel(u.defaultGroupName || "");
      const groupObj = groupId ? lists.groups.get(groupId) : null;
      const hasGroup = Boolean(groupId || groupLabel);
      const groupActive = hasGroup && !(groupObj && groupObj.inactive === true);
      const fromLive = liveIds.has(upper);
      const verifiedActive = u.inactive === false;
      const fromTicket = Boolean(u.fromTicket);
      const isOpIdShape = /^[PU]\d/i.test(id);
      const isCurrentUser = Boolean(curId && upper === curId);
      const quality =
        (hasRealLabel ? 1000 : 0) +
        (groupActive ? 500 : hasGroup ? 250 : 0) +
        (verifiedActive ? 200 : 0) +
        (fromLive ? 100 : 0) +
        (fromTicket ? 80 : 0) +
        (groupLabel ? 30 : 0) +
        (isOpIdShape ? 20 : 0) +
        (isCurrentUser ? 10 : 0);
      return {
        id,
        upper,
        label,
        nameKey: operatorNameKey(label) || upper.toLowerCase(),
        groupId,
        groupLabel,
        groupKey: (groupId || norm(groupLabel) || "").toUpperCase(),
        hasGroup,
        groupActive,
        fromLive,
        fromTicket,
        isCurrentUser,
        quality,
      };
    };

    const pickBetter = (a, b) => {
      if (b.quality !== a.quality) return b.quality > a.quality ? b : a;
      if (b.id.length !== a.id.length) return b.id.length < a.id.length ? b : a;
      return b.id.localeCompare(a.id) < 0 ? b : a;
    };

    for (const u of items || []) {
      const e = makeEntry(u);
      if (!e) continue;
      const prev = byUpper.get(e.upper);
      byUpper.set(e.upper, prev ? pickBetter(prev, e) : e);
    }

    const buckets = new Map();
    for (const e of byUpper.values()) {
      let arr = buckets.get(e.nameKey);
      if (!arr) {
        arr = [];
        buckets.set(e.nameKey, arr);
      }
      arr.push(e);
    }

    const survivors = [];
    for (const arr of buckets.values()) {
      const anyActiveGroup = arr.some((x) => x.groupActive);
      const anyGroup = arr.some((x) => x.hasGroup);
      const filtered = anyActiveGroup
        ? arr.filter((x) => x.groupActive)
        : anyGroup
          ? arr.filter((x) => x.hasGroup)
          : arr;
      const byGroup = new Map();
      for (const e of filtered) {
        const prev = byGroup.get(e.groupKey);
        byGroup.set(e.groupKey, prev ? pickBetter(prev, e) : e);
      }
      survivors.push(...byGroup.values());
    }

    const nameCounts = new Map();
    for (const e of survivors) nameCounts.set(e.nameKey, (nameCounts.get(e.nameKey) || 0) + 1);

    const firstWord = words[0] || "";
    survivors.sort((a, b) => {
      if (isIdQuery) {
        const aExact = norm(a.id) === normQ ? 1 : 0;
        const bExact = norm(b.id) === normQ ? 1 : 0;
        if (bExact !== aExact) return bExact - aExact;
      }
      if (normQ) {
        const aStart = norm(a.label).startsWith(normQ) ? 1 : 0;
        const bStart = norm(b.label).startsWith(normQ) ? 1 : 0;
        if (bStart !== aStart) return bStart - aStart;
      }
      if (firstWord) {
        const aWord = norm(a.label).split(" ").some((w) => w.startsWith(firstWord)) ? 1 : 0;
        const bWord = norm(b.label).split(" ").some((w) => w.startsWith(firstWord)) ? 1 : 0;
        if (bWord !== aWord) return bWord - aWord;
      }
      if (b.fromLive !== a.fromLive) return Number(b.fromLive) - Number(a.fromLive);
      if (b.groupActive !== a.groupActive) return Number(b.groupActive) - Number(a.groupActive);
      if (b.fromTicket !== a.fromTicket) return Number(b.fromTicket) - Number(a.fromTicket);
      if (b.isCurrentUser !== a.isCurrentUser) return Number(b.isCurrentUser) - Number(a.isCurrentUser);
      return a.label.localeCompare(b.label, "it");
    });

    return survivors.slice(0, limit).map((c) => ({
      id: c.id,
      label: c.label,
      ...(c.groupLabel ? { group: c.groupLabel } : {}),
      ...(nameCounts.get(c.nameKey) > 1 || isIdQuery ? { code: c.id } : {}),
    }));
  }

  async function searchUsers(q, { signal, limit = 30 } = {}) {
    const clean = sanitizeQueryText(q);
    const normQ = norm(clean);
    const words = tokens(clean);
    const isGroupId = /^G\d/i.test(clean);
    if (isGroupId) return [];

    const isIdQuery = /^(?=.*\d)[A-Za-z0-9_.-]{2,20}$/.test(clean) && !isGroupId;
    const localCandidates = [...lists.users.values()].filter((u) => {
      if (!u || !isValidOperatorId(u.id) || u.inactive === true) return false;
      if (!words.length) return true;
      const hay = norm(cleanLabel(u.label) + " " + u.id);
      return words.every((w) => hay.includes(w));
    });

    const rawWords = clean.split(/\s+/).filter((w) => w.length >= 2);
    if (clean.length < 2 || (!isIdQuery && !rawWords.length)) {
      return dedupeAndRankUsers(localCandidates, { clean, words, isIdQuery, liveIds: new Set(), limit });
    }

    const now = Date.now();
    let cacheHit = null;
    const exact = userSearchCache.get(normQ);
    if (exact && now - exact.at < USER_SEARCH_TTL) {
      cacheHit = exact;
    } else if (!isIdQuery) {
      for (const entry of userSearchCache.values()) {
        if (!entry.complete || now - entry.at >= USER_SEARCH_TTL) continue;
        if (entry.mode === "contains" && !entry.q.includes(" ") && words.some((w) => w.includes(entry.q))) {
          cacheHit = entry;
          break;
        }
        if (entry.mode === "prefix" && normQ.startsWith(entry.q)) {
          cacheHit = entry;
          break;
        }
      }
    }
    if (cacheHit) {
      const liveIds = new Set(cacheHit.ids.map((id) => String(id).trim().toUpperCase()));
      const cachedUsers = cacheHit.ids
        .map((id) => lists.users.get(id) || lists.users.get(userKeyByUpper.get(String(id).toUpperCase())))
        .filter(Boolean);
      return dedupeAndRankUsers([...cachedUsers, ...localCandidates], { clean, words, isIdQuery, liveIds, limit });
    }

    if (typeof hda.projection !== "function" || now < userSearchBackoffUntil) {
      return dedupeAndRankUsers(localCandidates, { clean, words, isIdQuery, liveIds: new Set(), limit });
    }

    async function runWithActive(nameConds, lim) {
      if (userActiveFilter === true) {
        return projectionUsers([...nameConds, { property: "Active", op: "eq", value: true }], lim, signal);
      }
      if (userActiveFilter === "true") {
        return projectionUsers([...nameConds, { property: "Active", op: "eq", value: "true" }], lim, signal);
      }
      if (userActiveFilter === false) {
        return projectionUsers(nameConds, lim, signal);
      }
      let rows;
      try {
        rows = await projectionUsers([...nameConds, { property: "Active", op: "eq", value: true }], lim, signal);
      } catch (e) {
        if (e && (e.name === "AbortError" || e.name === "AuthError")) throw e;
        const withoutActive = await projectionUsers(nameConds, lim, signal);
        if (!isTransientError(e) || transientStrike("activeFilter")) userActiveFilter = false;
        return withoutActive;
      }
      if (rows.length > 0) {
        userActiveFilter = true;
        return rows;
      }
      const allRows = await projectionUsers(nameConds, lim, signal);
      if (allRows.length > 0) {
        const allExplicitInactive = allRows.every((r) => parseActiveFlag(r && r.Active) === false);
        if (allExplicitInactive) {
          userActiveFilter = true;
          return [];
        }
        userActiveFilter = false;
        return allRows;
      }
      return [];
    }

    let serverRows = [];
    let serverOk = false;
    let usedMode = isIdQuery ? "id" : "contains";
    let usedLim = 60;
    let lastErr = null;
    let isSingleWordQuery = false;

    try {
      if (isIdQuery) {
        const upId = clean.toUpperCase();
        usedLim = 20;
        try {
          serverRows = await projectionUsers([{ property: "ID", op: "eq", value: upId }], 10, signal);
          serverOk = true;
        } catch (e) {
          if (e && (e.name === "AbortError" || e.name === "AuthError")) throw e;
          lastErr = e;
          log(`ricerca operatore per ID (${upId}): ${e.message}`);
        }
        if (!serverRows.length && clean.length >= 3 && typeof hda.getObject === "function") {
          try {
            const obj = await hda.getObject("Users", upId, signal);
            serverOk = true;
            if (obj && (obj.ID || obj.FullName || obj.ObjectDescription) && parseActiveFlag(obj.Active) !== false) {
              serverRows = [{
                ID: obj.ID || upId,
                FullName: obj.FullName || obj.ObjectDescription || upId,
                Active: parseActiveFlag(obj.Active),
                DefaultUserGroupID: obj.DefaultUserGroupID || "",
              }];
            }
          } catch (e) {
            if (e && (e.name === "AbortError" || e.name === "AuthError")) throw e;
            lastErr = lastErr || e;
            log(`scheda operatore ${upId}: ${e.message}`);
          }
        }
        if (!serverRows.length) {
          for (const [op, val] of [["sw", upId], ["like", `%${upId}%`]]) {
            try {
              serverRows = await projectionUsers([{ property: "ID", op, value: val }], 20, signal);
              serverOk = true;
              break;
            } catch (e) {
              if (e && (e.name === "AbortError" || e.name === "AuthError")) throw e;
              lastErr = e;
              log(`ricerca parziale ID operatore (${op}): ${e.message}`);
            }
          }
        }
      } else {
        const queryWords = rawWords.length > 3
          ? [...new Set(rawWords)].sort((a, b) => b.length - a.length).slice(0, 3)
          : rawWords;
        isSingleWordQuery = queryWords.length === 1;
        const primaryWord = [...rawWords].sort((a, b) => b.length - a.length)[0];
        let candidates = userSearchOp
          ? [userSearchOp]
          : USER_SEARCH_OPS.filter((c) => !userSearchOpBad.has(c.key));
        if (!candidates.length) {
          // tutti scartati: si riprova da capo (il backoff di 30 s limita già i tentativi)
          userSearchOpBad.clear();
          candidates = USER_SEARCH_OPS.slice();
        }
        const rejectedNow = []; // rifiutati dal portale in questa ricerca: scartati solo se un altro operatore risponde
        const transientNow = []; // falliti per un errore passeggero: la scelta dell'operatore non si fissa
        let jumpedToSw = false;

        for (let i = 0; i < candidates.length; i++) {
          const cand = candidates[i];
          let lim = 60;
          let rows = null;
          try {
            if (cand.op === "sw") {
              lim = rawWords.length > 1 ? 80 : 60;
              rows = await runWithActive([{ property: "FullName", op: "sw", value: rawWords[0] }], lim);
              if (!rows.length && rawWords.length > 1 && norm(rawWords[1]) !== norm(rawWords[0])) {
                rows = await runWithActive([{ property: "FullName", op: "sw", value: rawWords[1] }], lim);
              }
            } else if (queryWords.length === 1 || userMultiCondOk === false) {
              lim = queryWords.length > 1 ? 80 : 60;
              const val = cand.wrap ? `%${primaryWord}%` : primaryWord;
              rows = await runWithActive([{ property: "FullName", op: cand.op, value: val }], lim);
            } else {
              const multiConds = queryWords.map((w) => ({
                property: "FullName",
                op: cand.op,
                value: cand.wrap ? `%${w}%` : w,
              }));
              try {
                rows = await runWithActive(multiConds, lim);
                if (rows.length > 0) userMultiCondOk = true;
              } catch (multiErr) {
                if (multiErr && (multiErr.name === "AbortError" || multiErr.name === "AuthError")) throw multiErr;
                lim = 80;
                const val = cand.wrap ? `%${primaryWord}%` : primaryWord;
                rows = await runWithActive([{ property: "FullName", op: cand.op, value: val }], lim);
                if (!isTransientError(multiErr) || transientStrike("multiCond")) userMultiCondOk = false;
              }
            }
            serverOk = true;
            usedMode = cand.mode;
            transientStrikes.delete(`op:${cand.key}`);
            if (rows.length > 0) {
              // se un operatore preferito è fallito solo per un errore passeggero, alla prossima ricerca si riprova
              if (!transientNow.length) userSearchOp = cand;
              serverRows = rows;
              usedLim = lim;
              break;
            }
            if (!userSearchOp && localCandidates.length === 0) {
              if (cand.key === "sw:0" || jumpedToSw) break;
              const swIdx = candidates.findIndex((c) => c.key === "sw:0");
              if (swIdx > i) {
                jumpedToSw = true;
                i = swIdx - 1;
                continue;
              }
              break;
            }
          } catch (e) {
            if (e && (e.name === "AbortError" || e.name === "AuthError")) throw e;
            lastErr = e;
            if (!userSearchOp) (isTransientError(e) ? transientNow : rejectedNow).push(cand.key);
            log(`ricerca operatori (${cand.key}): ${e.message}`);
          }
        }
        if (serverOk) {
          // il portale ha risposto: gli errori degli altri operatori riguardano l'operatore, non la rete
          for (const k of rejectedNow) userSearchOpBad.add(k);
          for (const k of transientNow) {
            if (transientStrike(`op:${k}`)) userSearchOpBad.add(k);
          }
        }
      }
    } catch (e) {
      if (e && e.name === "AbortError") throw e;
      if (e && e.name === "AuthError") {
        if (!localCandidates.length) throw e;
        log("ricerca operatori (sessione non attiva): uso cache locale");
      } else {
        lastErr = e;
        log("ricerca operatori: " + e.message);
      }
    }

    if (serverOk) {
      userSearchBackoffUntil = 0;
      const liveActiveIds = ingestServerUsers(serverRows);
      scheduleSave();
      const needsGroupLabels = serverRows.some((r) => r && r.DefaultUserGroupID && !r["DefaultUserGroup.Description"]);
      if (needsGroupLabels && lists.groups.size === 0 && !loaded.groups) {
        loadFull("groups").catch(() => {});
      }
      const complete = !isIdQuery && isSingleWordQuery && serverRows.length > 0 && serverRows.length < usedLim;
      userSearchCache.delete(normQ);
      userSearchCache.set(normQ, { at: Date.now(), ids: liveActiveIds, complete, mode: usedMode, q: normQ });
      while (userSearchCache.size > 50) userSearchCache.delete(userSearchCache.keys().next().value);

      const liveIds = new Set(liveActiveIds.map((id) => String(id).trim().toUpperCase()));
      const liveResolved = liveActiveIds
        .map((id) => lists.users.get(id) || lists.users.get(userKeyByUpper.get(String(id).toUpperCase())))
        .filter(Boolean);
      return dedupeAndRankUsers([...liveResolved, ...localCandidates], { clean, words, isIdQuery, liveIds, limit });
    }

    if (lastErr) {
      userSearchBackoffUntil = Date.now() + USER_SEARCH_BACKOFF_MS;
    }
    return dedupeAndRankUsers(localCandidates, { clean, words, isIdQuery, liveIds: new Set(), limit });
  }

  async function usersOfGroups(groupIds, { currentUserId = "", defaultGroupId = "", signal, force = false } = {}) {
    const want = [...new Set((groupIds || []).map((g) => String((g && typeof g === "object" ? g.id : g) || "").trim()).filter(Boolean))];
    if (!want.length) return { allIds: [], activeIds: [] };
    const cacheKey = [...want].sort().join("|");
    const cached = !force ? groupUsersCache.get(cacheKey) : null;
    const directHits = new Set();

    if (cached && Date.now() - cached.at < GROUP_USERS_TTL) {
      for (const uid of cached.ids) directHits.add(userKey(uid));
    } else if (typeof hda.projection === "function") {
      let fetchedOk = false;
      let partial = false; // un'interrogazione non ha risposto: il risultato parziale non va in cache
      const defTask = (async () => {
        try {
          const cond = want.length > 1
            ? [{ property: "DefaultUserGroupID", op: "in", value: want.join("|") }]
            : [{ property: "DefaultUserGroupID", op: "eq", value: want[0] }];
          let defRows = null;
          try {
            defRows = await hda.projection("User", cond, ["ID", "FullName", "Active", "DefaultUserGroupID"], 2000, signal);
            fetchedOk = true;
          } catch (e) {
            if (e && (e.name === "AbortError" || e.name === "AuthError")) throw e;
            if (want.length > 1) {
              const per = await Promise.all(
                want.map((gid) =>
                  hda
                    .projection("User", [{ property: "DefaultUserGroupID", op: "eq", value: gid }], ["ID", "FullName", "Active", "DefaultUserGroupID"], 1000, signal)
                    .then((rows) => {
                      fetchedOk = true;
                      return rows;
                    })
                    .catch((err) => {
                      if (err && (err.name === "AbortError" || err.name === "AuthError")) throw err;
                      partial = true;
                      return [];
                    }),
                ),
              );
              defRows = per.flat();
            } else {
              partial = true;
            }
          }
          if (Array.isArray(defRows)) {
            for (const r of defRows) {
              const uid = String((r && r.ID) || "").trim();
              const defG = String(r.DefaultUserGroupID || "").trim();
              add("users", r.ID, r.FullName || r.ID, { ...activeExtra(r.Active), defaultGroupId: defG });
              // dopo add(): si usa la grafia canonica dell'ID (non due voci per lo stesso operatore)
              if (uid && !/^G\d/i.test(uid)) directHits.add(userKey(uid));
              if (defG) addUserGroup(userKey(uid), defG);
            }
          }
        } catch (e) {
          if (e && (e.name === "AbortError" || e.name === "AuthError")) throw e;
          partial = true;
          log(`operatori del gruppo (DefaultUserGroupID): ${e.message}`);
        }
      })();

      const relTask = relUserGroupOk !== false
        ? (async () => {
            try {
              const relCond = want.length === 1
                ? [{ property: "Relations.UserGroup.ID", op: "eq", value: want[0] }]
                : [{ property: "Relations.UserGroup.ID", op: "in", value: want.join("|") }];
              const relRows = await hda.projection("User", relCond, ["ID", "FullName", "Active", "DefaultUserGroupID"], 2000, signal);
              relUserGroupOk = true;
              fetchedOk = true;
              if (Array.isArray(relRows)) {
                for (const r of relRows) {
                  const uid = String((r && r.ID) || "").trim();
                  const defG = String(r.DefaultUserGroupID || "").trim();
                  add("users", r.ID, r.FullName || r.ID, {
                    ...activeExtra(r.Active),
                    defaultGroupId: defG,
                    groups: want.length === 1 ? [want[0]] : [],
                  });
                  if (uid && !/^G\d/i.test(uid)) directHits.add(userKey(uid));
                  if (want.length === 1) addUserGroup(userKey(uid), want[0]);
                }
              }
            } catch (e) {
              if (e && (e.name === "AbortError" || e.name === "AuthError")) throw e;
              // errore passeggero: si riproverà (risultato parziale, non in cache); altrimenti il portale non la supporta
              if (isTransientError(e)) partial = true;
              else relUserGroupOk = false;
              log(`relazione gruppi utente: ${e.message}`);
            }
          })()
        : Promise.resolve();

      await Promise.all([defTask, relTask]);
      if (fetchedOk && !partial) {
        groupUsersCache.delete(cacheKey);
        groupUsersCache.set(cacheKey, { at: Date.now(), ids: [...directHits] });
        while (groupUsersCache.size > 60) groupUsersCache.delete(groupUsersCache.keys().next().value);
        dirty = true;
      }
    }

    const collect = () => {
      const ids = new Set(directHits);
      for (const gid of want) {
        const mem = groupMembers.get(gid);
        if (mem) for (const uid of mem) ids.add(uid);
      }
      for (const u of lists.users.values()) {
        if (!u || !u.id || /^G\d/i.test(u.id)) continue;
        if (u.defaultGroupId && want.includes(u.defaultGroupId)) ids.add(u.id);
        if (Array.isArray(u.groups) && u.groups.some((g) => want.includes(g))) ids.add(u.id);
      }
      const cur = String(currentUserId || "").trim();
      const curG = String(defaultGroupId || "").trim();
      if (cur && curG && want.includes(curG) && !/^G\d/i.test(cur)) ids.add(cur);
      // una sola voce per operatore, nella grafia canonica (gli ID possono arrivare con maiuscole/minuscole diverse)
      const byUpper = new Map();
      for (const id of ids) {
        const k = userKey(id);
        if (!byUpper.has(k.toUpperCase())) byUpper.set(k.toUpperCase(), k);
      }
      return [...byUpper.values()];
    };

    let matched = collect();
    if (!matched.length && !loaded.userGroups) {
      await loadFull("users");
      matched = collect();
    }

    const curUp = String(currentUserId || "").trim().toUpperCase();
    matched.sort((a, b) => {
      const aMe = curUp && a.toUpperCase() === curUp ? 0 : 1;
      const bMe = curUp && b.toUpperCase() === curUp ? 0 : 1;
      if (aMe !== bMe) return aMe - bMe;
      const ua = lists.users.get(userKey(a));
      const ub = lists.users.get(userKey(b));
      const ia = ua && ua.inactive ? 1 : 0;
      const ib = ub && ub.inactive ? 1 : 0;
      if (ia !== ib) return ia - ib;
      return a.localeCompare(b);
    });

    const activeIds = matched.filter((id) => {
      const u = lists.users.get(userKey(id));
      return !(u && u.inactive);
    });
    scheduleSave();
    return { allIds: matched, activeIds: activeIds.length ? activeIds : matched };
  }

  function userGroupLabel(userId) {
    const uid = String(userId || "").trim();
    if (!uid || /^#|^CP$|^G\d/i.test(uid)) return "";
    const u = lists.users.get(userKey(uid));
    if (!u) return "";
    if (u.defaultGroupName) return String(u.defaultGroupName).trim();
    if (u.defaultGroupId) {
      const g = lists.groups.get(String(u.defaultGroupId));
      if (g && g.label) return g.label;
    }
    if (Array.isArray(u.groups)) {
      for (const gid of u.groups) {
        const g = lists.groups.get(String(gid));
        if (g && g.label) return g.label;
      }
    }
    return "";
  }

  /**
   * Risolve il reparto/gruppo di appartenenza di un elenco di operatori (es. colleghi di 1°/2° livello,
   * Test, Analisi) usando in ordine: cache locale → Projection("User") → GetObjectAndDescription/Users
   * → Projection("UserGroup") → GetObjectAndDescription/UserGroups.
   */
  async function resolveUserGroups(userIds, { signal } = {}) {
    const uids = [...new Set((userIds || []).map((x) => String(x || "").trim()).filter((id) => id && !/^#|^CP$|^G\d/i.test(id)))];
    if (!uids.length) return {};

    const missingUids = uids.filter((uid) => !userGroupLabel(uid) && !checkedUsers.has(uid));
    let hadTransient = false; // una richiesta è fallita per un errore passeggero (rete, timeout, 5xx)

    if (missingUids.length) {
      // 1. Tentativo veloce in blocco via Projection("User", ID in ...)
      if (typeof hda.projection === "function") {
        const cond = missingUids.length > 1
          ? [{ property: "ID", op: "in", value: missingUids.join("|") }]
          : [{ property: "ID", op: "eq", value: missingUids[0] }];
        let rows = null;
        if (userGroupDotOk !== false) {
          try {
            rows = await hda.projection("User", cond, ["ID", "FullName", "Active", "DefaultUserGroupID", "DefaultUserGroup.Description"], 200, signal);
            userGroupDotOk = true;
          } catch (e) {
            if (e && (e.name === "AbortError" || e.name === "AuthError")) throw e;
            // si rinuncia alla colonna solo se il portale l'ha rifiutata (si ripiega comunque sotto senza)
            if (!isTransientError(e) && /column|property|field|expression|invalid|unknown|defaultusergroup/i.test(String(e.message || ""))) {
              userGroupDotOk = false;
            }
            log(`reparto operatori (User.DefaultUserGroup.Description): ${e.message}`);
          }
        }
        if (!rows) {
          try {
            rows = await hda.projection("User", cond, ["ID", "FullName", "Active", "DefaultUserGroupID"], 200, signal);
          } catch (e) {
            if (e && (e.name === "AbortError" || e.name === "AuthError")) throw e;
            if (isTransientError(e)) hadTransient = true;
            log(`reparto operatori (Projection User): ${e.message}`);
          }
        }
        if (Array.isArray(rows)) {
          for (const r of rows) {
            if (!r || !r.ID) continue;
            const defG = String(r.DefaultUserGroupID || "").trim();
            const defGName = String(r["DefaultUserGroup.Description"] || "").trim();
            if (defG && defGName) add("groups", defG, defGName);
            add("users", r.ID, r.FullName || r.ID, {
              ...activeExtra(r.Active),
              ...(defG ? { defaultGroupId: defG } : {}),
              ...(defGName ? { defaultGroupName: defGName } : {}),
            });
          }
        }
      }

      // 2. Per gli operatori non restituiti da Projection (es. altri reparti / 2° livello),
      // legge la scheda diretta GetObjectAndDescription/<uid>?entity=Users (stesso endpoint usato da Touch).
      const stillNoGroupId = missingUids.filter((uid) => {
        const u = lists.users.get(userKey(uid));
        return !(u && (u.defaultGroupName || u.defaultGroupId));
      });
      if (stillNoGroupId.length && typeof hda.getObject === "function") {
        await pool(stillNoGroupId, 4, async (uid) => {
          try {
            const obj = await hda.getObject("Users", uid, signal);
            if (obj && (obj.ID || obj.FullName || obj.ObjectDescription)) {
              const defG = String(obj.DefaultUserGroupID || "").trim();
              add("users", obj.ID || uid, obj.FullName || obj.ObjectDescription || uid, {
                ...activeExtra(obj.Active),
                ...(defG ? { defaultGroupId: defG } : {}),
              });
            }
          } catch (e) {
            if (e && (e.name === "AbortError" || e.name === "AuthError")) throw e;
            if (isTransientError(e)) hadTransient = true;
            log(`scheda operatore ${uid}: ${e.message}`);
          }
        });
      }

      // 3. Se un operatore non ha DefaultUserGroupID valorizzato, prova la relazione inversa UserGroup(Relations.User.ID)
      const stillEmpty = missingUids.filter((uid) => {
        const u = lists.users.get(userKey(uid));
        return !(u && (u.defaultGroupName || u.defaultGroupId || (Array.isArray(u.groups) && u.groups.length)));
      });
      if (stillEmpty.length && relGroupUserOk !== false && typeof hda.projection === "function") {
        for (const uid of stillEmpty) {
          if (relGroupUserOk === false) break;
          try {
            const gRows = await hda.projection("UserGroup", [{ property: "Relations.User.ID", op: "eq", value: uid }], ["ID", "Description", "Active"], 5, signal);
            relGroupUserOk = true;
            const pick = (gRows || []).find((g) => g && g.ID && g.Description && g.Active !== false) || (gRows || []).find((g) => g && g.ID && g.Description);
            if (pick) {
              add("groups", pick.ID, pick.Description, activeExtra(pick.Active));
              const prev = lists.users.get(userKey(uid));
              add("users", uid, (prev && prev.label) || uid, {
                defaultGroupId: String(pick.ID).trim(),
                defaultGroupName: String(pick.Description).trim(),
              });
            }
          } catch (e) {
            if (e && (e.name === "AbortError" || e.name === "AuthError")) throw e;
            log(`relazione UserGroup per operatore: ${e.message}`);
            if (isTransientError(e)) {
              hadTransient = true;
              break; // portale non disponibile ora: si riproverà alla prossima richiesta
            }
            relGroupUserOk = false;
          }
        }
      }
    }

    // 4. Risolve le descrizioni dei DefaultUserGroupID non ancora presenti in cache
    const missingGids = [];
    const seenG = new Set();
    for (const uid of uids) {
      const u = lists.users.get(userKey(uid));
      if (!u || u.defaultGroupName) continue;
      const cand = [u.defaultGroupId, ...(Array.isArray(u.groups) ? u.groups : [])].filter(Boolean);
      for (const gid of cand) {
        const s = String(gid).trim();
        if (!s || seenG.has(s) || lists.groups.has(s) || checkedGroups.has(s)) continue;
        seenG.add(s);
        missingGids.push(s);
      }
    }

    if (missingGids.length) {
      if (typeof hda.projection === "function") {
        try {
          const gCond = missingGids.length > 1
            ? [{ property: "ID", op: "in", value: missingGids.join("|") }]
            : [{ property: "ID", op: "eq", value: missingGids[0] }];
          const gRows = await hda.projection("UserGroup", gCond, ["ID", "Description", "Active"], 200, signal);
          for (const g of gRows || []) {
            if (g && g.ID && g.Description) add("groups", g.ID, g.Description, activeExtra(g.Active));
          }
        } catch (e) {
          if (e && (e.name === "AbortError" || e.name === "AuthError")) throw e;
          log(`descrizione reparti (Projection UserGroup): ${e.message}`);
        }
      }
      const stillMissingGids = missingGids.filter((gid) => !lists.groups.has(gid) && !checkedGroups.has(gid));
      if (stillMissingGids.length && typeof hda.getObject === "function") {
        await pool(stillMissingGids, 4, async (gid) => {
          try {
            const gObj = await hda.getObject("UserGroups", gid, signal);
            const desc = gObj && (gObj.Description || gObj.ObjectDescription);
            if (desc) add("groups", gid, desc, activeExtra(gObj.Active));
            else checkedGroups.add(gid);
          } catch (e) {
            if (e && (e.name === "AbortError" || e.name === "AuthError")) throw e;
            if (!isTransientError(e)) checkedGroups.add(gid);
            log(`scheda reparto ${gid}: ${e.message}`);
          }
        });
      }
    }

    const out = {};
    for (const uid of uids) {
      const lbl = userGroupLabel(uid);
      if (lbl) {
        const u = lists.users.get(userKey(uid));
        if (u && u.defaultGroupName !== lbl) add("users", uid, u.label || uid, { defaultGroupName: lbl });
        out[uid] = lbl;
      } else if (missingUids.includes(uid) && !hadTransient) {
        // dopo un errore passeggero non si segna "senza reparto": si riproverà
        checkedUsers.add(uid);
      }
    }
    scheduleSave();
    return out;
  }

  return {
    restore,
    harvest,
    loadFull,
    usersOfGroups,
    userGroupLabel,
    resolveUserGroups,
    searchAccounts,
    searchUsers,
    all(kind) {
      return lists[kind] ? [...lists[kind].values()] : [];
    },
    label(kind, id) {
      const k = kind === "users" ? userKey(id) : String(id);
      return (lists[kind] && lists[kind].get(k) || {}).label || null;
    },
    /** kind: groups | users | people (gruppi+operatori) | accounts | catalog | services | catalogItems | catalogFolders */
    async search(kind, q, opts = {}) {
      if (kind === "accounts") return searchAccounts(q, opts);
      if (kind === "users") return searchUsers(q, opts);
      if (kind === "people") {
        const [, u] = await Promise.all([loadFull("groups"), searchUsers(q, { ...opts, limit: 18 })]);
        const g = match(lists.groups.values(), q, 12).map((x) => ({ ...x, type: "Gruppo" }));
        return [...u.map((x) => ({ ...x, type: "Operatore" })), ...g];
      }
      await loadFull(kind);
      return match(lists[kind] ? lists[kind].values() : [], q);
    },
    sizes() {
      return Object.fromEntries(Object.entries(lists).map(([k, m]) => [k, m.size]));
    },
    loaded,
  };
}
