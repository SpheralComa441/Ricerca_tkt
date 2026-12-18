// Elenchi per i suggerimenti (gruppi, operatori, clienti, prodotti).
//
// Si caricano dal portale quando possibile (Projection) e in ogni caso si arricchiscono con
// quello che compare nei risultati delle ricerche ("raccolti"), così i suggerimenti funzionano
// anche se un elenco completo non è disponibile.

import { norm, tokens, pool } from "./util.js";

const DAY = 86400000;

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
  const loaded = { groups: false, users: false, userGroups: false, catalog: false, services: false, catalogItems: false, catalogFolders: false };
  const groupMembers = new Map(); // groupId → Set<userId>
  const GROUP_USERS_TTL = 2 * 60 * 60 * 1000; // 2 ore, persistito in IndexedDB
  const groupUsersCache = new Map(); // cacheKey → { at, ids }
  const checkedUsers = new Set(); // userId già interrogati senza gruppo disponibile nella sessione
  const checkedGroups = new Set(); // groupId già interrogati senza descrizione nella sessione
  let relUserGroupOk = null;
  let userGroupDotOk = null; // User.DefaultUserGroup.Description in Projection("User")
  let relGroupUserOk = null; // Relations.User.ID in Projection("UserGroup")
  let fullAt = 0; // quando sono stati caricati gli elenchi completi (resta valido 7 giorni)
  const inflight = {}; // un solo caricamento alla volta per elenco (si scrive mentre carica)
  const failed = {}; // elenchi non disponibili: non si riprova a ogni tasto
  let dirty = false;
  let saveTimer = null;

  function addUserGroup(userId, groupId) {
    const uid = String(userId || "").trim();
    const gid = String(groupId || "").trim();
    if (!uid || !gid || uid === gid || /^G\d/i.test(uid)) return;
    let set = groupMembers.get(gid);
    if (!set) {
      set = new Set();
      groupMembers.set(gid, set);
    }
    set.add(uid);
    const prev = lists.users.get(uid);
    if (prev) {
      const groups = Array.isArray(prev.groups) ? prev.groups.slice() : [];
      if (!groups.includes(gid)) {
        groups.push(gid);
        lists.users.set(uid, { ...prev, groups });
        dirty = true;
      }
    }
  }

  function add(kind, id, label, extra = {}) {
    if (!id || !label || !lists[kind]) return;
    const sid = String(id).trim();
    const lbl = String(label).trim();
    if (!sid || !lbl) return;
    const m = lists[kind];
    const prev = m.get(sid);
    if (kind === "users") {
      const gSet = new Set([
        ...(prev && Array.isArray(prev.groups) ? prev.groups : []),
        ...(Array.isArray(extra.groups) ? extra.groups : []),
      ]);
      const defG = String(extra.defaultGroupId || (prev && prev.defaultGroupId) || "").trim();
      const defGName = String(extra.defaultGroupName || (prev && prev.defaultGroupName) || "").trim();
      if (defG) gSet.add(defG);
      const mergedGroups = [...gSet];
      const changed =
        !prev ||
        prev.label !== lbl ||
        (defG && defG !== (prev.defaultGroupId || "")) ||
        (defGName && defGName !== (prev.defaultGroupName || "")) ||
        mergedGroups.length !== ((prev.groups && prev.groups.length) || 0);
      if (changed) {
        m.set(sid, {
          id: sid,
          ...prev,
          ...extra,
          label: lbl,
          ...(defG ? { defaultGroupId: defG } : {}),
          ...(defGName ? { defaultGroupName: defGName } : {}),
          ...(mergedGroups.length ? { groups: mergedGroups } : {}),
        });
        dirty = true;
      }
      for (const gid of mergedGroups) addUserGroup(sid, gid);
      return;
    }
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
      const o = {};
      for (const [k, m] of Object.entries(lists)) o[k] = [...m.values()].slice(0, 30000);
      // il segno "elenco completo" va salvato insieme, altrimenti al riavvio si riscaricherebbe tutto
      const full = fullAt ? { at: fullAt, loaded: { ...loaded } } : undefined;
      const now = Date.now();
      const groupUsers = [];
      for (const [k, v] of groupUsersCache.entries()) {
        if (v && now - v.at < GROUP_USERS_TTL) groupUsers.push([k, v]);
      }
      await kvSet("lookups", { at: now, groupsVer: 2, ...o, full, ...(groupUsers.length ? { groupUsers } : {}) });
    }, 1500);
  }

  async function restore() {
    const saved = await kvGet("lookups", null);
    if (!saved) return;
    const trustedGroups = Number(saved.groupsVer) >= 2;
    for (const k of Object.keys(lists)) {
      for (const raw of saved[k] || []) {
        let x = raw;
        if (k === "users" && !trustedGroups && Array.isArray(raw.groups)) {
          const { groups: _polluted, ...clean } = raw;
          x = raw.defaultGroupId ? { ...clean, groups: [raw.defaultGroupId] } : clean;
        }
        lists[k].set(String(x.id), x);
        if (k === "users") {
          if (x.defaultGroupId) addUserGroup(x.id, x.defaultGroupId);
          if (trustedGroups && Array.isArray(x.groups)) {
            for (const gid of x.groups) addUserGroup(x.id, gid);
          }
        }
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
    if (saved.full && Date.now() - (saved.full.at || 0) < 7 * DAY) {
      Object.assign(loaded, saved.full.loaded || {});
      fullAt = saved.full.at;
    }
  }

  /** Raccoglie etichette di gruppi, persone e clienti dalle righe dei risultati (senza dedurre l'appartenenza ai gruppi) */
  function harvest(rows) {
    for (const r of rows) {
      add("groups", r.ownerGroupId, r.ownerGroup);
      add("groups", r.assignedGroupId, r.assignedGroup);
      add("users", r.ownerUserId, r.ownerUser);
      if (r.assignedId && r.assigned) {
        add(/^G\d/i.test(r.assignedId) ? "groups" : "users", r.assignedId, r.assigned);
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
        rows.forEach((r) => add("groups", r.ID, r.Description, { inactive: r.Active === false }));
        ok = true;
      }
    } else if (kind === "users") {
      let rows = await tryProjection(["User", "Users"], ["ID", "FullName", "Active", "DefaultUserGroupID"], 30000);
      if (rows && rows.length) {
        rows.forEach((r) => {
          const defG = String(r.DefaultUserGroupID || "").trim();
          add("users", r.ID, r.FullName || r.ID, { inactive: r.Active === false, defaultGroupId: defG });
        });
        loaded.userGroups = true;
        ok = true;
      } else {
        rows = await tryProjection(["User", "Users"], ["ID", "FullName", "Active"], 30000);
        if (rows && rows.length) {
          rows.forEach((r) => add("users", r.ID, r.FullName, { inactive: r.Active === false }));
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
      fullAt = Date.now();
      dirty = true;
      scheduleSave();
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
  async function searchAccounts(q) {
    const t = String(q || "").trim();
    const local = match(lists.accounts.values(), t, 15);
    if (t.length < 2) return local;
    const cols = ["ID", "CompanyName", "AccountCode", "City"];
    const found = [];
    try {
      if (/^\d{3,}$/.test(t)) {
        found.push(...(await hda.projection("Account", [{ property: "AccountCode", op: "eq", value: t }], cols, 10)));
      } else {
        for (const op of accountOp ? [accountOp] : ["sw", "like"]) {
          try {
            const rows = await hda.projection("Account", [{ property: "CompanyName", op, value: t }], cols, 25);
            accountOp = op;
            found.push(...rows);
            break;
          } catch (e) {
            log(`clienti (${op}): ${e.message}`);
          }
        }
      }
    } catch (e) {
      log("ricerca clienti: " + e.message);
    }
    for (const r of found) add("accounts", r.ID, r.CompanyName, { code: r.AccountCode || "", city: r.City || "" });
    scheduleSave();
    const ids = new Set();
    return [...found.map((r) => lists.accounts.get(String(r.ID))), ...local].filter((x) => x && !ids.has(x.id) && ids.add(x.id)).slice(0, 30);
  }

  async function usersOfGroups(groupIds, { currentUserId = "", defaultGroupId = "", signal, force = false } = {}) {
    const want = [...new Set((groupIds || []).map((g) => String((g && typeof g === "object" ? g.id : g) || "").trim()).filter(Boolean))];
    if (!want.length) return { allIds: [], activeIds: [] };
    const cacheKey = [...want].sort().join("|");
    const cached = !force ? groupUsersCache.get(cacheKey) : null;
    const directHits = new Set();

    if (cached && Date.now() - cached.at < GROUP_USERS_TTL) {
      for (const uid of cached.ids) directHits.add(uid);
    } else if (typeof hda.projection === "function") {
      let fetchedOk = false;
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
                      return [];
                    }),
                ),
              );
              defRows = per.flat();
            }
          }
          if (Array.isArray(defRows)) {
            for (const r of defRows) {
              const uid = String((r && r.ID) || "").trim();
              if (uid && !/^G\d/i.test(uid)) directHits.add(uid);
              const defG = String(r.DefaultUserGroupID || "").trim();
              add("users", r.ID, r.FullName || r.ID, { inactive: r.Active === false, defaultGroupId: defG });
              if (defG) addUserGroup(r.ID, defG);
            }
          }
        } catch (e) {
          if (e && (e.name === "AbortError" || e.name === "AuthError")) throw e;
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
                  if (uid && !/^G\d/i.test(uid)) directHits.add(uid);
                  const defG = String(r.DefaultUserGroupID || "").trim();
                  add("users", r.ID, r.FullName || r.ID, {
                    inactive: r.Active === false,
                    defaultGroupId: defG,
                    groups: want.length === 1 ? [want[0]] : [],
                  });
                  if (want.length === 1) addUserGroup(r.ID, want[0]);
                }
              }
            } catch (e) {
              if (e && (e.name === "AbortError" || e.name === "AuthError")) throw e;
              relUserGroupOk = false;
              log(`relazione gruppi utente: ${e.message}`);
            }
          })()
        : Promise.resolve();

      await Promise.all([defTask, relTask]);
      if (fetchedOk) {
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
      return [...ids];
    };

    let matched = collect();
    if (!matched.length && !loaded.userGroups) {
      await loadFull("users");
      matched = collect();
    }

    const curId = String(currentUserId || "").trim();
    matched.sort((a, b) => {
      const aMe = curId && a === curId ? 0 : 1;
      const bMe = curId && b === curId ? 0 : 1;
      if (aMe !== bMe) return aMe - bMe;
      const ua = lists.users.get(a);
      const ub = lists.users.get(b);
      const ia = ua && ua.inactive ? 1 : 0;
      const ib = ub && ub.inactive ? 1 : 0;
      if (ia !== ib) return ia - ib;
      return a.localeCompare(b);
    });

    const activeIds = matched.filter((id) => {
      const u = lists.users.get(id);
      return !(u && u.inactive);
    });
    scheduleSave();
    return { allIds: matched, activeIds: activeIds.length ? activeIds : matched };
  }

  function userGroupLabel(userId) {
    const uid = String(userId || "").trim();
    if (!uid || /^#|^CP$|^G\d/i.test(uid)) return "";
    const u = lists.users.get(uid);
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
            if (/column|property|field|expression|invalid|unknown|defaultusergroup/i.test(String(e.message || ""))) {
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
              inactive: r.Active === false,
              ...(defG ? { defaultGroupId: defG } : {}),
              ...(defGName ? { defaultGroupName: defGName } : {}),
            });
          }
        }
      }

      // 2. Per gli operatori non restituiti da Projection (es. altri reparti / 2° livello),
      // legge la scheda diretta GetObjectAndDescription/<uid>?entity=Users (stesso endpoint usato da Touch).
      const stillNoGroupId = missingUids.filter((uid) => {
        const u = lists.users.get(uid);
        return !(u && (u.defaultGroupName || u.defaultGroupId));
      });
      if (stillNoGroupId.length && typeof hda.getObject === "function") {
        await pool(stillNoGroupId, 4, async (uid) => {
          try {
            const obj = await hda.getObject("Users", uid, signal);
            if (obj && (obj.ID || obj.FullName || obj.ObjectDescription)) {
              const defG = String(obj.DefaultUserGroupID || "").trim();
              add("users", obj.ID || uid, obj.FullName || obj.ObjectDescription || uid, {
                inactive: obj.Active === false,
                ...(defG ? { defaultGroupId: defG } : {}),
              });
            }
          } catch (e) {
            if (e && (e.name === "AbortError" || e.name === "AuthError")) throw e;
            log(`scheda operatore ${uid}: ${e.message}`);
          }
        });
      }

      // 3. Se un operatore non ha DefaultUserGroupID valorizzato, prova la relazione inversa UserGroup(Relations.User.ID)
      const stillEmpty = missingUids.filter((uid) => {
        const u = lists.users.get(uid);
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
              add("groups", pick.ID, pick.Description, { inactive: pick.Active === false });
              const prev = lists.users.get(uid);
              add("users", uid, (prev && prev.label) || uid, {
                defaultGroupId: String(pick.ID).trim(),
                defaultGroupName: String(pick.Description).trim(),
              });
            }
          } catch (e) {
            if (e && (e.name === "AbortError" || e.name === "AuthError")) throw e;
            relGroupUserOk = false;
            log(`relazione UserGroup per operatore: ${e.message}`);
          }
        }
      }
    }

    // 4. Risolve le descrizioni dei DefaultUserGroupID non ancora presenti in cache
    const missingGids = [];
    const seenG = new Set();
    for (const uid of uids) {
      const u = lists.users.get(uid);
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
            if (g && g.ID && g.Description) add("groups", g.ID, g.Description, { inactive: g.Active === false });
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
            if (desc) add("groups", gid, desc, { inactive: gObj.Active === false });
            else checkedGroups.add(gid);
          } catch (e) {
            if (e && (e.name === "AbortError" || e.name === "AuthError")) throw e;
            checkedGroups.add(gid);
            log(`scheda reparto ${gid}: ${e.message}`);
          }
        });
      }
    }

    const out = {};
    for (const uid of uids) {
      const lbl = userGroupLabel(uid);
      if (lbl) {
        const u = lists.users.get(uid);
        if (u && u.defaultGroupName !== lbl) add("users", uid, u.label || uid, { defaultGroupName: lbl });
        out[uid] = lbl;
      } else if (missingUids.includes(uid)) {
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
    all(kind) {
      return lists[kind] ? [...lists[kind].values()] : [];
    },
    label(kind, id) {
      return (lists[kind] && lists[kind].get(String(id)) || {}).label || null;
    },
    /** kind: groups | users | people (gruppi+operatori) | catalog | services | catalogItems | catalogFolders */
    async search(kind, q) {
      if (kind === "accounts") return searchAccounts(q);
      if (kind === "people") {
        await Promise.all([loadFull("groups"), loadFull("users")]);
        const g = match(lists.groups.values(), q, 12).map((x) => ({ ...x, type: "Gruppo" }));
        const u = match(lists.users.values(), q, 18).map((x) => ({ ...x, type: "Operatore" }));
        return [...u, ...g];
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
