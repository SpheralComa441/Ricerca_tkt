// Ricerca TKT v5 — app principale (pagina dell'estensione).
//
// Gestisce le 4 fonti (HDA Touch, Ricerca avanzata, Knowledge Base Touch, FAQ Touch),
// la barra di navigazione sinistra, la colonna filtri richiudibile (Opzione B), i risultati,
// il pannello Attività recente e il lettore unificato.

import { h, clear, $, highlight, toast, icon } from "./dom.js";
import { renderSidebar, renderDateBar, flushSidebarInputs } from "./sidebar.js";
import { renderReader, renderReaderLoading, renderReaderError, exportTicketTxt } from "./reader.js";
import { openDiag, openUpdates, refreshOpenUpdates } from "./diag.js";
import { makeTransport, AuthError, PORTAL_BASE } from "../lib/transport.js";
import { makeHda } from "../lib/hda.js";
import { makeAr } from "../lib/ar.js";
import { sortByRelevance, matchesAllTerms, bestSnippet, searchTerms, highlightPatterns, listFilter, prepareHaystack } from "../lib/relevance.js";
import { makeStorico, emptyStoricoFilters, hasStoricoFilter } from "../lib/storico.js";
import { makeKb, emptyKbFilters, hasKbFilter, kbCodeFrom, kbLabel, isKbId, kbStatusInfo } from "../lib/kb.js";
import { makeFaq, emptyFaqFilters, hasFaqFilter, faqLabel, isFaqId, faqStatusInfo } from "../lib/faq.js";
import { makeRowReader } from "../lib/rows.js";
import { isMainIncidentsListParams, isValidIncidentsListConfig } from "../lib/listconfig.js";
import { emptyFilters, buildConditions, describeFilters, DOMAIN_CONDITION, openStatusIds, isUnconstrained, hasNarrowingFilter, primaryTerm, wildcardText } from "../lib/filters.js";
import { statusInfo, mergePortalStatuses } from "../lib/statuses.js";
import { loadTicket, findTicketVariant } from "../lib/ticket.js";
import { searchParticipatingGroups } from "../lib/participating.js";
import {
  saveTicket, getTicket, searchArchive, archivedMap, archiveInfo, kvGet, kvSet, onKvChange, reviveRow,
  emptyArchiveFilters, hasArchiveFilter, getAllAnnotations, saveAnnotation as dbSaveAnnotation, collectAnnotationTags, filterAnnotatedList, rowSourceOf,
} from "../lib/store.js";
import { buildSavedRecord, upsertSavedSearch, savedSourceOf } from "../lib/saved.js";
import { HISTORY_LIMIT, buildHistoryEntry, recordHistoryEntry, removeHistoryEntry, historySourceOf } from "../lib/history.js";
import { MAX_SEARCH_TABS, tabIsLoading, tabResultCount, tabTitle, nextActiveTabIndex } from "../lib/tabs.js";
import { SORTS, KB_SORTS, FAQ_SORTS, ARCHIVE_SORTS, normalizeSort, normalizeDefaultSorts, sameSort, formatSortLabel, serverSortSpec } from "../lib/sort.js";
import { isInstantCodePaste, canReuseInflight } from "../lib/searchguard.js";
import { makeLookups } from "../lib/lookups.js";
import { htmlToText, cleanText, isProbablyHtml, unescapeIfEscapedHtml } from "../lib/richtext.js";
import { ticketIdFrom, ticketIdVariants, ticketNumber, displayTicketNumber, isLegacyTicketNumber, isTouchNativeId, ticketMergeKey, fmtRelative, fmtDate, fmtDateTime, tokens, queryTerms, pool, sleep, csvCell, debounce } from "../lib/util.js";

const inExtension = typeof chrome !== "undefined" && !!(chrome.runtime && chrome.runtime.id);
const DAY = 86400000;
const DEFAULT_SETTINGS = {
  pageSize: 50,
  portalLang: "auto",
  archiveOnRead: true,
  archiveCap: 300,
  arCentro: "",
  autoWildcard: true,
  theme: "dark",
  fontSize: "normal",
  defaultSorts: normalizeDefaultSorts(),
};

function portalLang(settings, touchLang) {
  const chosen = settings && settings.portalLang;
  if (chosen && chosen !== "auto") return chosen;
  return touchLang || "it";
}

// ---------------------------------------------------------------- registro (per la Diagnostica)
const LOG = [];
function log(msg) {
  const t = new Date().toLocaleTimeString("it-IT");
  LOG.push(`${t}  ${msg}`);
  if (LOG.length > 400) LOG.shift();
}

// ---------------------------------------------------------------- stato multi-scheda
let tabSeq = 1;

function getDefaultSorts() {
  return normalizeDefaultSorts(S.settings && S.settings.defaultSorts);
}

function getDefaultSort(scope = "touch") {
  return getDefaultSorts()[scope] || normalizeSort(null, scope);
}

function createTabState(id, defaultSorts = normalizeDefaultSorts(), initialSource = "touch") {
  const defs = normalizeDefaultSorts(defaultSorts);
  return {
    id,
    source: initialSource, // touch | storico | kb | faq (barra sinistra)
    view: "results", // results | archive | favorites | recent (schede sottolineate)
    filters: emptyFilters(),
    activeEffectiveFilters: null,
    sort: { ...defs.touch },
    results: [],
    total: 0,
    page: 1,
    loading: false,
    pending: new Set(),
    error: null,
    notices: [],
    touchTotal: 0,
    touchScan: null,
    pgCursor: null, // continuazione opaca di «Mostra altri» per Gruppo partecipante (participating.js)
    fetchSize: 0, // ticket per pagina usati dalla ricerca corrente (per «Mostra altri»)
    storico: { filters: emptyStoricoFilters(), results: [], total: 0, loading: false, error: null, key: "", at: 0, inflight: null },
    kbS: { filters: emptyKbFilters(), results: [], total: 0, page: 1, browseAll: false, loading: false, error: null, key: "", at: 0, notices: [], sort: { ...defs.kb } },
    faqS: { filters: emptyFaqFilters(), results: [], total: 0, loadedOnce: false, loading: false, error: null, key: "", at: 0, notices: [], sort: { ...defs.faq } },
    archiveHits: [],
    archiveFilters: emptyArchiveFilters(),
    archiveSort: { ...defs.archive },
    favFilters: { query: "", tag: "", onlyNotes: false, source: "", includeAllAnnotated: false },
    listFilters: { touch: "", storico: "", kb: "", faq: "" },
    current: null,
    currentDoc: null,
    currentMeta: null,
    currentError: null,
    cursor: -1,
    scrollTop: 0,
    draftQ: null,
    draftFaqQ: null,
    searchAbort: null,
    kbAbort: null,
    kbDeferred: null,
    faqAbort: null,
    kbSeq: 0,
    faqSeq: 0,
    storicoSeq: 0,
    archiveSeq: 0,
    openSeq: 0,
    openAbort: null, // lettura in corso nel lettore (ticket/KB/FAQ): si annulla quando non serve più
    inflightKey: null, // chiave della ricerca Touch in corso (Invio sulla stessa ricerca la lascia finire)
    inflightRecorded: false, // la ricerca in corso è già nella cronologia
    inflightOpened: null, // elemento aperto da solo dalla ricerca in corso (id)
    pickPending: false,
    lastBoxText: null,
    resultsTextDirty: false,
  };
}

const TABS = [createTabState("tab-1")];
let activeTab = TABS[0];

const PER_TAB_KEYS = [
  "source", "view", "filters", "activeEffectiveFilters", "sort",
  "results", "total", "page", "loading", "pending", "error", "notices",
  "touchTotal", "touchScan", "storico", "kbS", "faqS",
  "archiveHits", "archiveFilters", "archiveSort", "favFilters",
  "current", "cursor",
];

// Stato condiviso tra tutte le schede + proprietà per-scheda delegate a activeTab
const S = {
  solo: false,
  stLookups: { groups: {}, operators: {}, clients: {} },
  archiveCount: 0,
  archived: new Map(),
  annotations: new Map(),
  saved: [],
  history: [],
  captures: [],
  calib: { learned: {}, config: [], overrides: {}, containsText: null },
  caps: {},
  sampleTicket: null,
  favorites: [],
  recent: [],
  typesSeen: {},
  connected: null,
  arConnected: null,
  job: null,
  updater: null,
  updateBarDismissed: false,
  settings: { ...DEFAULT_SETTINGS, defaultSorts: normalizeDefaultSorts() },
};
for (const k of PER_TAB_KEYS) {
  Object.defineProperty(S, k, {
    get() { return activeTab[k]; },
    set(v) { activeTab[k] = v; },
    enumerable: true,
    configurable: true,
  });
}

const ui = { openSections: {}, statusDetail: false, showInternal: true, newestFirst: false, readerSearch: "", showFilters: true, touchDateMode: "open" };
const listFilters = {};
for (const k of ["touch", "storico", "kb", "faq"]) {
  Object.defineProperty(listFilters, k, {
    get() { return activeTab.listFilters[k]; },
    set(v) { activeTab.listFilters[k] = v; },
    enumerable: true,
    configurable: true,
  });
}

const isLiveTab = (tab) => Boolean(tab && TABS.includes(tab));

// Disegno degli aggiornamenti asincroni (risposte del portale): al più uno per fotogramma, e solo la parte che
// cambia. Le azioni dell'utente chiamano renderAll(), che disegna subito tutto e annulla quanto era in coda.
let renderFrame = 0;
let renderLevel = 0; // 1 = solo le schede in alto, 2 = cornice (schede, fonti, intestazione), 3 = tutto
let listShown = null; // scheda, fonte e vista dell'ultimo elenco disegnato da renderResults

const listStale = () => !listShown || listShown.tab !== activeTab || listShown.source !== activeTab.source || listShown.view !== activeTab.view;

/**
 * Vero se un aggiornamento della fonte `scope` non cambia l'elenco mostrato ora nella scheda: per esempio la
 * Knowledge Base finita in background mentre si guardano i ticket di Touch. Basta allora ridisegnare la cornice
 * (conteggi nella barra delle fonti, schede, intestazione); l'elenco di Touch non legge lo stato delle altre fonti.
 */
function listIndependentOf(scope, tab) {
  if (!scope || tab !== activeTab || listStale()) return false;
  return scope === "archive" ? tab.view !== "archive" : tab.view === "results" && tab.source !== scope;
}

function renderChrome() {
  renderSearchTabs();
  renderNavRail();
  renderWorkspaceHeader();
  renderHistoryBtn();
}

function renderIfActive(tab, scope = null) {
  const lvl = tab !== activeTab ? 1 : listIndependentOf(scope, tab) ? 2 : 3;
  if (lvl > renderLevel) renderLevel = lvl;
  if (!renderFrame) renderFrame = requestAnimationFrame(() => { renderFrame = 0; flushRender(); });
}

/** Esegue subito il disegno in coda (per chi deve leggere l'elenco disegnato, es. le frecce della tastiera). */
function flushRender() {
  if (renderFrame) { cancelAnimationFrame(renderFrame); renderFrame = 0; }
  const l = renderLevel;
  renderLevel = 0;
  // l'elenco a video non è più quello della fonte/vista attuale (cambiata senza ridisegno): si ridisegna tutto
  if (l === 3 || (l === 2 && listStale())) renderAllNow();
  else if (l === 2) renderChrome();
  else if (l === 1) renderSearchTabs();
}

let transport, hda, ar, storico, kb, faq, lookups;
let rowReader = makeRowReader(null);

const ctx = {
  S,
  ui,
  get hda() { return hda; },
  get ar() { return ar; },
  get storico() { return storico; },
  get kb() { return kb; },
  get faq() { return faq; },
  get lookups() { return lookups; },
  log,
  LOG,
  setFilter,
  setFilters,
  refreshSidebar,
  resetFilters,
  applySaved,
  deleteSaved,
  openTicket,
  closeReader,
  openInTouch,
  openArHome,
  searchLegacyRefInTouch,
  isFavorite,
  toggleFavorite,
  saveUi,
  saveSettings,
  setDefaultSort,
  setTheme,
  toggleTheme,
  setFontSize,
  cycleFontSize,
  getUpdateStatus,
  checkUpdates,
  applyUpdate,
  saveUpdaterConfig,
  reloadExtension,
  reloadCalibration,
  refreshArchiveCount,
  archiveSetFilter,
  archiveReset,
  getAnnotation: (id) => S.annotations.get(id) || null,
  saveAnnotation: saveLocalAnnotation,
  allAnnotationTags: () => collectAnnotationTags(S.annotations),
  annotationNotesCount: () => [...S.annotations.values()].filter((a) => a && a.note).length,
  pickTag,
  pickOnlyNotes,
  storicoSetFilter,
  storicoReset,
  storicoLookup,
  kbSetFilter,
  kbReset,
  faqSetFilter,
  faqReset,
  setAutoWildcard,
  openInNewPage,
  arCentre: () => S.settings.arCentro || (ar && ar.state.idCenSer) || S.caps.arCentro || "",
};

// ---------------------------------------------------------------- metadati delle 4 fonti

const SOURCES = {
  touch: { label: "HDA Touch", short: "T", ico: "ticket", subtitle: "Ticket di HDA TOUCH", title: "Ticket di HDA TOUCH" },
  storico: { label: "Ricerca avanzata", short: "RA", ico: "bookshelf", subtitle: "Area Riservata · archivio completo (anche pre-2024)", title: "Ricerca avanzata dell'Area Riservata (senza ricerca per parole)" },
  kb: { label: "Knowledge Base", short: "KB", ico: "book", subtitle: "Articoli Knowledge Base di HDA Touch", title: "Articoli Knowledge Base di HDA Touch" },
  faq: { label: "FAQ", short: "FQ", ico: "help", subtitle: "FAQ di HDA Touch (ricerca dedicata)", title: "FAQ di HDA Touch — ricerca dedicata su Domanda e Risposta" },
};

const isResultsView = (tab = activeTab) => tab.view === "results";
const sourceOf = (r) => (r && (r.source === "storico" || r.source === "kb" || r.source === "faq") ? r.source : "touch");
const touchRows = (tab = activeTab) => tab.results;

const numberOf = (r) => {
  if (!r) return "";
  if (r.source === "kb" || isKbId(r.id)) return kbLabel(r);
  if (r.source === "faq" || isFaqId(r.id)) return faqLabel(r);
  return "#" + displayTicketNumber(r.id);
};

// ---------------------------------------------------------------- utilità

function slim(row) {
  if (!row) return null;
  const o = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === "raw") continue;
    o[k] = v instanceof Date ? v.getTime() : v;
  }
  return o;
}

function rankQueryFor(source = activeTab.source, tab = activeTab) {
  if (source === "faq") {
    const f = tab.faqS.filters;
    return [f.query, f.question, f.answer].filter(Boolean).join(" ").trim();
  }
  const text = String(tab.filters.text || "").trim();
  if (source === "kb") {
    return [kbCodeFrom(text) ? "" : text, tab.kbS.filters.title || ""].join(" ").trim();
  }
  return [ticketIdFrom(text) ? "" : text, source === "touch" ? tab.filters.subject || "" : ""].join(" ").trim();
}

const byRelevance = (source = activeTab.source, tab = activeTab) => {
  const sortObj = source === "kb" ? tab.kbS.sort : source === "faq" ? tab.faqS.sort : tab.sort;
  return sortObj.key === "relevance" && searchTerms(rankQueryFor(source, tab)).length > 0;
};

const SNIPPETS = new WeakMap();
function snippetOf(row, source = sourceOf(row)) {
  if (!row) return "";
  const q = rankQueryFor(source);
  const hit = SNIPPETS.get(row);
  if (hit && hit.q === q) return hit.s;
  const p = row.fullAnswer || row.problem ? String(row.fullAnswer || row.problem) : "";
  let t = p ? (isProbablyHtml(unescapeIfEscapedHtml(p)) ? htmlToText(p) : cleanText(p)).replace(/\s+/g, " ").trim() : "";
  if (q) {
    if (row.fullText && !matchesAllTerms(t, q)) t = cleanText(String(row.fullText).replace(/  +/g, " — "));
    else if (row.solution && !matchesAllTerms(t, q)) {
      const sol = String(row.solution);
      t = [t, (isProbablyHtml(unescapeIfEscapedHtml(sol)) ? htmlToText(sol) : cleanText(sol)).replace(/\s+/g, " ").trim()].filter(Boolean).join(" — ");
    }
    t = bestSnippet(t, q, 260);
  } else t = t.slice(0, 260);
  SNIPPETS.set(row, { q, s: t });
  return t;
}

function sortSpec(tab = activeTab) {
  return serverSortSpec(tab.sort, (field) => rowReader.sortAlias(field));
}

function fallbackSortSpec(tab = activeTab) {
  return serverSortSpec(tab.sort);
}

function isSortError(e) {
  return /ordinamento.*non.*disponibile|cambiare la colonna di ordinamento|sort.*not.*available|invalid.*sort/i.test(String((e && e.message) || ""));
}

let healingSortCfg = false;
/**
 * Interrogazione ListData/Incidents con autoriparazione dell'ordinamento: se il portale rifiuta
 * la colonna di sort (es. per cache colonne corrotta o cambiata), ripristina la mappa Default
 * verificata, ripulisce la cache errata e riprova subito con la colonna corretta (o senza sort).
 */
async function listIncidents(opts = {}, tab = activeTab) {
  const desiredSort = opts.sort !== undefined ? opts.sort : sortSpec(tab);
  try {
    return await hda.listData("Incidents", { ...opts, sort: desiredSort });
  } catch (e) {
    if (!isSortError(e)) throw e;
    log(`ordinamento non accettato dal portale (${JSON.stringify(desiredSort)}): ripristino mappa colonne Default e riprovo`);
    rowReader = makeRowReader(null);
    if (!healingSortCfg) {
      healingSortCfg = true;
      Promise.all([kvSet("listCfg_v3", null), kvSet("touchIncidentsListParams", null)])
        .catch(() => {})
        .finally(() => {
          reloadCalibration(true)
            .catch(() => {})
            .finally(() => { healingSortCfg = false; });
        });
    }
    const fbSort = fallbackSortSpec(tab);
    const sameSort = JSON.stringify(fbSort) === JSON.stringify(desiredSort);
    if (!sameSort) {
      try {
        return await hda.listData("Incidents", { ...opts, sort: fbSort });
      } catch (e2) {
        if (!isSortError(e2)) throw e2;
      }
    }
    return await hda.listData("Incidents", { ...opts, sort: [] });
  }
}

const conditionsForId = (id) => [{ ...DOMAIN_CONDITION }, { property: "ID", value: id, op: "eq", id: "ID" }];

function openTouchHome() {
  if (inExtension && chrome.tabs) chrome.tabs.create({ url: PORTAL_BASE + "/" });
  else window.open(PORTAL_BASE + "/", "_blank");
}

function openArHome(url) {
  if (ar) ar.openHome(url);
}

function searchLegacyRefInTouch(num) {
  const clean = ticketNumber(num);
  if (!clean) return;
  leaveSolo();
  closeReader();
  S.source = "touch";
  S.view = "results";
  activeTab.draftQ = null;
  activeTab.resultsTextDirty = false;
  S.filters.text = "";
  S.filters.subject = clean;
  filtersChanged(true);
}

// ---------------------------------------------------------------- connessione

function setConn(state, text) {
  S.connected = state;
  const el = $("#conn");
  if (!el) return;
  el.classList.toggle("ok", state === true);
  el.classList.toggle("err", state === false);
  $(".conn-text", el).textContent = text || (state ? "HDA Touch connesso" : state === false ? "Touch disconnesso — apri" : "Verifica Touch…");
  el.title = state === false ? "Apri HDA TOUCH ed esegui l'accesso, poi torna qui" : "Stato della connessione a HDA TOUCH";
}

function setArConn(state, text) {
  S.arConnected = state;
  const el = $("#arConn");
  if (!el) return;
  el.classList.toggle("ok", state === true);
  el.classList.toggle("err", false);
  $(".conn-text", el).textContent = text || (state === true ? "Area Riservata attiva" : "Collega Area Riservata");
  el.title =
    state === true
      ? "Area Riservata Zucchetti collegata (Ricerca avanzata)"
      : "Clicca per aprire l'Area Riservata Zucchetti ed eseguire l'accesso (per Ricerca avanzata)";
}

async function checkArConnection() {
  if (!ar) return false;
  try {
    const st = await ar.checkStatus();
    setArConn(st.connected === true);
    if (st.connected) {
      log(`area riservata collegata (${st.mode}${st.idCenSer ? ", centro " + st.idCenSer : ", centro non ancora noto"})`);
      ensureCentre().then((c) => (c ? warmNames() : log("centro servizi dell'Area Riservata non trovato: si può scrivere in Diagnostica → Impostazioni")));
    }
    return st.connected === true;
  } catch {
    setArConn(false);
    return false;
  }
}

let statusesLoaded = false;

async function checkConnection() {
  setConn(null);
  checkArConnection();
  try {
    const st = await hda.staticList("TicketStatuses");
    mergePortalStatuses(st);
    statusesLoaded = true;
    setConn(true, `HDA Touch${transport.mode === "proxy" ? " (scheda)" : ""}`);
    log(`connessione ok: utente ${hda.currentUserId || "?"}, ${st.length} stati`);
    if (hda.currentUserId && !S.caps.defaultGroupId) {
      hda.projection("User", [{ property: "ID", op: "eq", value: hda.currentUserId }], ["ID", "FullName", "DefaultUserGroupID"], 1)
        .then((rows) => {
          const u = rows && rows[0];
          if (u && (u.DefaultUserGroupID || u.FullName)) {
            if (u.DefaultUserGroupID) S.caps.defaultGroupId = u.DefaultUserGroupID;
            if (u.FullName) S.caps.userFullName = u.FullName;
            kvSet("caps", S.caps);
            if (u.DefaultUserGroupID && S.source === "touch") refreshSidebar();
          }
        })
        .catch(() => {});
    }
    // Metadati statici leggeri di KB e FAQ in background (non rallentano l'avvio)
    Promise.all([kb.loadMeta(), faq.loadMeta()]).then(() => {
      if (S.source === "kb" || S.source === "faq") refreshSidebar();
    }).catch(() => {});
    return true;
  } catch (e) {
    log("connessione: " + e.message);
    setConn(false, e instanceof AuthError ? null : "Touch non raggiungibile");
    S.error = e;
    renderAll();
    return false;
  }
}

// ---------------------------------------------------------------- calibrazione (colonne e filtri di Touch)

async function reloadCalibration(force = false, preloadedCfg = null) {
  const cached = await kvGet("listCfg_v3", null);
  const cachedValid = !!(cached && isValidIncidentsListConfig(cached));
  if (cached && !cachedValid) {
    log(`configurazione elenco in cache non valida (${Object.keys(cached.mapping || {}).length} colonne, vista ${cached.viewId || "?"}): la scarto`);
    await kvSet("listCfg_v3", null).catch(() => {});
  }
  if (preloadedCfg && isValidIncidentsListConfig(preloadedCfg)) {
    const keep = { at: Date.now(), mapping: preloadedCfg.mapping, filters: preloadedCfg.filters, viewId: preloadedCfg.viewId || "Default" };
    await kvSet("listCfg_v3", keep);
    applyListConfig(keep);
    log(`configurazione elenco: ${Object.keys(keep.mapping).length} colonne, ${keep.filters.length} filtri`);
  } else if (!force && cachedValid && Date.now() - cached.at < DAY) {
    applyListConfig(cached);
  } else {
    try {
      const rawParams = await kvGet("touchIncidentsListParams", null);
      let safeParams = {};
      if (rawParams && typeof rawParams === "object") {
        if (isMainIncidentsListParams(rawParams)) {
          safeParams = rawParams;
        } else {
          log("parametri elenco salvati appartengono a una sotto-vista di Touch: li ignoro e li ripulisco");
          await kvSet("touchIncidentsListParams", null).catch(() => {});
        }
      }
      let cfg = await hda.listConfig("Incidents", safeParams);
      if (!isValidIncidentsListConfig(cfg) && Object.keys(safeParams).length) {
        log(`configurazione elenco con parametri salvati non completa (${Object.keys(cfg.mapping || {}).length} colonne): riprovo vista Default pulita`);
        await kvSet("touchIncidentsListParams", null).catch(() => {});
        cfg = await hda.listConfig("Incidents");
      }
      if (isValidIncidentsListConfig(cfg)) {
        const keep = { at: Date.now(), mapping: cfg.mapping, filters: cfg.filters, viewId: cfg.viewId || "Default" };
        await kvSet("listCfg_v3", keep);
        applyListConfig(keep);
        log(`configurazione elenco: ${Object.keys(cfg.mapping).length} colonne, ${cfg.filters.length} filtri`);
      } else {
        rowReader = makeRowReader(null);
        log(`configurazione elenco non valida (${Object.keys(cfg.mapping || {}).length} colonne, vista ${cfg.viewId || "?"}): uso la mappa di riserva Default`);
      }
    } catch (e) {
      rowReader = makeRowReader(null);
      log("configurazione elenco: " + e.message + " (uso la mappa di riserva)");
    }
  }
  // Configurazione colonne KB e FAQ (con cache 24h)
  const kbFaqCfg = await kvGet("kbFaqCfg_v1", null);
  if (!force && kbFaqCfg && Date.now() - kbFaqCfg.at < DAY) {
    if (kbFaqCfg.kb) kb.setMapping(kbFaqCfg.kb);
    if (kbFaqCfg.faq) faq.setMapping(kbFaqCfg.faq);
  } else {
    Promise.all([kb.loadConfig(), faq.loadConfig()]).then(([kc, fc]) => {
      const save = {
        at: Date.now(),
        kb: kc && Object.keys(kc.mapping || {}).length ? kc.mapping : null,
        faq: fc && Object.keys(fc.mapping || {}).length ? fc.mapping : null,
      };
      if (save.kb || save.faq) kvSet("kbFaqCfg_v1", save);
    }).catch(() => {});
  }
  if (force || !statusesLoaded) {
    try {
      mergePortalStatuses(await hda.staticList("TicketStatuses"));
      statusesLoaded = true;
    } catch (e) {
      log("stati: " + e.message);
    }
  }
}

function applyListConfig(cfg) {
  rowReader = isValidIncidentsListConfig(cfg) ? makeRowReader(cfg.mapping) : makeRowReader(null);
  S.calib.config = (cfg && Array.isArray(cfg.filters) && isValidIncidentsListConfig(cfg)) ? cfg.filters : [];
}

function checkReader(rawRows) {
  if (!rawRows.length) return;
  const ok = (r) => /^\d{5,}[A-Z]?$/.test(String(r.id || ""));
  if (ok(rowReader.read(rawRows[0]))) return;
  const fb = makeRowReader(null);
  if (ok(fb.read(rawRows[0]))) {
    log("la mappa colonne della configurazione non corrisponde ai dati: uso quella di riserva");
    rowReader = fb;
    return;
  }
  const k = Object.keys(rawRows[0]).find((c) => /^\d{6,}Z$/.test(String(rawRows[0][c])));
  if (k) {
    log(`colonna ID trovata in ${k}`);
    const base = fb;
    rowReader = { ...base, read: (raw) => ({ ...base.read(raw), id: raw[k] }) };
  }
}

// ---------------------------------------------------------------- filtri Touch

let pendingSidebar = false;
function refreshSidebar() {
  const a = document.activeElement;
  const sb = $("#sidebar");
  if (a && sb.contains(a) && a.tagName === "INPUT" && /^(text|search|date|number)$/.test(a.type)) {
    pendingSidebar = true;
    return;
  }
  pendingSidebar = false;
  const top = sb.scrollTop;
  renderSidebar(ctx);
  sb.scrollTop = top;
}

const searchSoon = debounce((tab) => { if (isLiveTab(tab)) search({ tab }); }, 350);
let cancelInputDebounces = () => {};

function filtersChanged(immediate, tab = activeTab) {
  if (tab === activeTab) {
    refreshSidebar();
    syncSearchBoxes();
  }
  if (immediate) {
    searchSoon.cancel();
    search({ tab });
  } else {
    if (tab.searchAbort) {
      tab.searchAbort.abort();
      tab.searchAbort = null;
    }
    tab.kbDeferred = null;
    tab.loading = true;
    renderIfActive(tab);
    searchSoon(tab);
  }
}

function dropTicketNumberFor(keys) {
  const tid = ticketIdFrom(S.filters.text);
  if (!tid || !keys.some((k) => k !== "text" && !(S.filters[k] == null || S.filters[k] === "" || (Array.isArray(S.filters[k]) && !S.filters[k].length)))) return;
  S.filters.text = "";
  activeTab.draftQ = null;
  const q = $("#q");
  if (q) q.value = "";
  toast(`Tolto il numero ${ticketNumber(tid)} dalla barra di ricerca: ora vedi i ticket dei filtri scelti.`, "info", 4000);
}

function setFilter(key, val, immediate = false) {
  S.filters[key] = val;
  dropTicketNumberFor([key]);
  filtersChanged(immediate);
}

function setFilters(obj) {
  Object.assign(S.filters, obj);
  dropTicketNumberFor(Object.keys(obj));
  filtersChanged(true);
}

function resetFilters() {
  S.filters = emptyFilters();
  activeTab.draftQ = null;
  if (!S.solo && activeTab.current) closeReader(activeTab);
  filtersChanged(true);
}

function syncSearchBoxes(force = false) {
  const q = $("#q");
  if (q && (force || document.activeElement !== q)) q.value = activeTab.draftQ ?? S.filters.text ?? "";
  const fq = $("#faqQ");
  if (fq && (force || document.activeElement !== fq)) fq.value = activeTab.draftFaqQ ?? S.faqS.filters.query ?? "";
}

/**
 * Svuota la casella di ricerca principale o FAQ (es. clic sulla «x» nel campo) e chiude
 * anche l'eventuale ticket/articolo aperto nel lettore laterale.
 */
function clearSearchBox(kind = "main") {
  const tab = activeTab;
  cancelInputDebounces();
  if (kind === "faq") {
    tab.draftFaqQ = null;
    const fq = $("#faqQ");
    if (fq && fq.value) fq.value = "";
    if (!S.solo && tab.current) closeReader(tab);
    if (tab.faqS.filters.query) {
      tab.view = "results";
      faqSetFilter("query", "");
    } else {
      renderAll();
    }
    return;
  }
  tab.draftQ = null;
  const q = $("#q");
  if (q && q.value) q.value = "";
  const hadText = Boolean(String(tab.filters.text || "").trim());
  tab.filters.text = "";
  if (!S.solo && tab.current) closeReader(tab);
  if (tab.view === "archive") {
    tab.resultsTextDirty = true;
    runArchiveSearch("", tab);
    renderAll();
    return;
  }
  tab.resultsTextDirty = false;
  if (hadText) {
    filtersChanged(true, tab);
  } else {
    renderAll();
  }
}

function applySearchSnapshot(rec, { recordHistory = true } = {}) {
  if (!rec) return;
  const tab = activeTab;
  const src = savedSourceOf(rec);
  abortTabRequests(tab);
  tab.pickPending = false;
  tab.source = src;
  tab.view = "results";
  tab.cursor = -1;
  tab.resultsTextDirty = false;
  tab.draftQ = null;
  tab.draftFaqQ = null;
  if (!S.solo && tab.current) closeReader(tab);
  if (src === "touch") {
    tab.filters = { ...emptyFilters(), ...(rec.filters ? JSON.parse(JSON.stringify(rec.filters)) : {}) };
    if (rec.text != null && !tab.filters.text) tab.filters.text = String(rec.text || "");
    if (rec.sort && SORTS[rec.sort.key]) tab.sort = normalizeSort(rec.sort, "touch");
    syncSearchBoxes(true);
    refreshSidebar();
    search({ tab, recordHistory });
  } else if (src === "storico") {
    tab.filters = { ...emptyFilters(), text: String(rec.text || "") };
    tab.results = [];
    tab.total = 0;
    tab.touchTotal = 0;
    tab.notices = [];
    tab.error = null;
    tab.resultsTextDirty = !!tab.filters.text.trim();
    tab.storico.filters = { ...emptyStoricoFilters(), ...(rec.filters ? JSON.parse(JSON.stringify(rec.filters)) : {}) };
    syncSearchBoxes(true);
    refreshSidebar();
    runStorico({ tab, recordHistory });
    runArchiveSearch(tab.filters.text, tab);
    renderAll();
  } else if (src === "kb") {
    tab.filters = { ...emptyFilters(), text: String(rec.text || "") };
    tab.results = [];
    tab.total = 0;
    tab.touchTotal = 0;
    tab.notices = [];
    tab.error = null;
    tab.resultsTextDirty = !!tab.filters.text.trim();
    tab.kbS.filters = { ...emptyKbFilters(), ...(rec.filters ? JSON.parse(JSON.stringify(rec.filters)) : {}) };
    tab.kbS.browseAll = !!rec.browseAll;
    if (rec.sort && KB_SORTS[rec.sort.key]) tab.kbS.sort = normalizeSort(rec.sort, "kb");
    syncSearchBoxes(true);
    refreshSidebar();
    runKb({ fresh: false, tab, recordHistory });
    runArchiveSearch(tab.filters.text, tab);
    renderAll();
  } else if (src === "faq") {
    tab.faqS.filters = { ...emptyFaqFilters(), ...(rec.filters ? JSON.parse(JSON.stringify(rec.filters)) : {}) };
    if (rec.text != null && !tab.faqS.filters.query) tab.faqS.filters.query = String(rec.text || "");
    if (rec.sort && FAQ_SORTS[rec.sort.key]) tab.faqS.sort = normalizeSort(rec.sort, "faq");
    syncSearchBoxes(true);
    refreshSidebar();
    runFaq({ tab, recordHistory });
    renderAll();
  }
}

function applySaved(i) {
  const s = S.saved[i];
  if (!s) return;
  const src = savedSourceOf(s);
  applySearchSnapshot(s, { recordHistory: true });
  toast(`Ricerca «${s.name}» applicata (${(SOURCES[src] || SOURCES.touch).label})`, "ok", 1800);
}

function deleteSaved(i) {
  const s = S.saved[i];
  if (!s || !confirm(`Eliminare la ricerca salvata «${s.name}»?`)) return;
  S.saved.splice(i, 1);
  kvSet("saved", S.saved);
  refreshSidebar();
}

function saveSearchDialog() {
  const dlg = $("#saveDlg");
  clear(dlg);
  const src = S.source;
  const meta = SOURCES[src] || SOURCES.touch;
  const placeholders = {
    touch: "es. Aperti del mio gruppo",
    storico: "es. Ticket cliente 1234 su Storico",
    kb: "es. Articoli KB Paghe Infinity",
    faq: "es. FAQ CU e 770",
  };
  const chips =
    src === "storico"
      ? describeStorico()
      : src === "kb"
        ? describeKb()
        : src === "faq"
          ? describeFaq()
          : describeFilters(S.filters);
  const name = h("input", { class: "input", type: "text", placeholder: placeholders[src] || "Nome ricerca salvata", value: "" });
  const save = () => {
    const n = name.value.trim();
    if (!n) return name.focus();
    const rec =
      src === "storico"
        ? buildSavedRecord({ name: n, source: "storico", text: S.filters.text, filters: S.storico.filters })
        : src === "kb"
          ? buildSavedRecord({ name: n, source: "kb", text: S.filters.text, filters: S.kbS.filters, sort: S.kbS.sort, browseAll: S.kbS.browseAll })
          : src === "faq"
            ? buildSavedRecord({ name: n, source: "faq", filters: S.faqS.filters, sort: S.faqS.sort })
            : buildSavedRecord({ name: n, source: "touch", filters: S.filters, sort: S.sort });
    S.saved = upsertSavedSearch(S.saved, rec);
    kvSet("saved", S.saved);
    dlg.close();
    ui.openSections.saved = true;
    refreshSidebar();
    toast(`Ricerca salvata (${meta.label})`, "ok", 1800);
  };
  name.addEventListener("keydown", (e) => e.key === "Enter" && (e.preventDefault(), save()));
  dlg.append(
    h("div", { class: "dlg-h" },
      h("h2", null, "Salva la ricerca"),
      h("span", { class: `src-badge src-${src}`, style: { marginLeft: "10px" } }, meta.label),
      h("button", { class: "btn btn-icon", onclick: () => dlg.close() }, icon("close"))),
    h("div", { class: "dlg-b" },
      h("div", { class: "field" }, h("label", null, "Nome"), name),
      chips.length
        ? h("div", { class: "chips" }, chips.map((c) => h("span", { class: "chip" }, h("span", null, c.label))))
        : h("div", { class: "hint" }, "Nessun filtro attivo (verrà salvata la vista corrente di questa fonte)."),
      h("div", null, h("button", { class: "btn btn-primary", onclick: save }, "Salva"))),
  );
  dlg.showModal();
  name.focus();
}

// ---------------------------------------------------------------- Schede di ricerca (multi-ricerca)

function abortTabRequests(tab) {
  if (!tab) return;
  if (tab.searchAbort) { try { tab.searchAbort.abort(); } catch { /* */ } tab.searchAbort = null; }
  if (tab.kbAbort) { try { tab.kbAbort.abort(); } catch { /* */ } tab.kbAbort = null; }
  tab.kbDeferred = null;
  if (tab.faqAbort) { try { tab.faqAbort.abort(); } catch { /* */ } tab.faqAbort = null; }
  tab.kbSeq++;
  tab.faqSeq++;
  tab.storicoSeq++;
  tab.archiveSeq++;
  tab.openSeq++;
  if (tab.openAbort) { try { tab.openAbort.abort(); } catch { /* */ } tab.openAbort = null; }
  // Le richieste annullate non toccano più i loro indicatori: li spengo qui (chi chiama avvia le nuove
  // ricerche, che li riaccendono) e dimentico le chiavi delle ricerche rimaste a metà.
  tab.loading = false;
  tab.pending = new Set();
  if (tab.kbS.loading) Object.assign(tab.kbS, { loading: false, key: "", at: 0 });
  if (tab.faqS.loading) Object.assign(tab.faqS, { loading: false, key: "", at: 0 });
  if (tab.storico.loading) Object.assign(tab.storico, { loading: false, key: "", at: 0 });
  tab.storico.inflight = null;
}

function syncReaderForActiveTab() {
  if (S.solo) return;
  const r = $("#reader");
  const layout = $("#layout");
  if (!r || !layout) return;
  const tab = activeTab;
  if (tab.current && tab.currentDoc) {
    layout.classList.add("reading");
    renderReader(ctx, tab.currentDoc, tab.currentMeta || {});
  } else if (tab.current && tab.currentError) {
    layout.classList.add("reading");
    renderReaderError(ctx, tab.currentError.id, tab.currentError.row, tab.currentError.error);
  } else if (tab.current) {
    layout.classList.add("reading");
    renderReaderLoading(ctx, tab.current, null);
  } else {
    r.hidden = true;
    r.dataset.id = "";
    clear(r);
    layout.classList.remove("reading");
  }
}

function renderSearchTabs() {
  const bar = $("#searchTabsBar");
  if (!bar) return;
  clear(bar);
  const canClose = TABS.length > 1;
  const fmtN = (n) => Number(n || 0).toLocaleString("it-IT");

  for (const tab of TABS) {
    const isOn = tab === activeTab;
    const src = tab.source || "touch";
    const meta = SOURCES[src] || SOURCES.touch;
    const label = tabTitle(tab);
    const busy = tabIsLoading(tab);
    const count = tabResultCount(tab);

    const closeBtn = canClose
      ? h("button", {
          type: "button",
          class: "stab-close",
          title: "Chiudi scheda",
          "aria-label": `Chiudi scheda ${label}`,
          onclick: (e) => { e.stopPropagation(); closeSearchTab(tab.id); },
        }, icon("close"))
      : null;

    const el = h("div", {
      class: "stab" + (isOn ? " on" : ""),
      role: "tab",
      tabindex: isOn ? "0" : "-1",
      "aria-selected": isOn ? "true" : "false",
      title: `${meta.label} — ${label}`,
      dataset: { tabId: tab.id },
      onclick: () => switchTab(tab.id),
      onauxclick: (e) => {
        if (e.button === 1 && canClose) {
          e.preventDefault();
          closeSearchTab(tab.id);
        }
      },
      onkeydown: (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          switchTab(tab.id);
        }
      },
    },
      h("span", { class: `stab-src src-${src}` }, meta.short),
      h("span", { class: "stab-lbl" }, label),
      busy ? h("span", { class: "stab-spin", title: "Ricerca in corso…" }) : count > 0 ? h("span", { class: "stab-badge" }, fmtN(count)) : null,
      closeBtn);

    bar.appendChild(el);
  }

  bar.appendChild(
    h("button", {
      type: "button",
      class: "stab-add",
      title: `Nuova scheda di ricerca (${TABS.length}/${MAX_SEARCH_TABS})`,
      "aria-label": "Nuova scheda di ricerca",
      onclick: () => createSearchTab({ source: activeTab ? activeTab.source : "touch", activate: true, focusSearch: true }),
    }, icon("plus")),
  );
}

function switchTab(tabId) {
  const next = TABS.find((t) => t.id === tabId);
  if (!next) return;
  if (next === activeTab) {
    renderSearchTabs();
    return;
  }
  closeItemContextMenu();
  closeHistoryPop();
  // Il testo appena scritto in un campo della barra laterale va alla scheda che si lascia, non a quella che si apre
  flushSidebarInputs();
  // Un cambio filtro appena fatto (ricerca in attesa del debounce) non va perso: la eseguo per la scheda lasciata
  const prev = activeTab;
  const prevPending = prev.loading && !prev.searchAbort;
  searchSoon.cancel();
  openSoon.cancel();
  cancelInputDebounces();

  const resEl = $("#results");
  if (resEl) activeTab.scrollTop = resEl.scrollTop;
  const qEl = $("#q");
  if (qEl) activeTab.draftQ = qEl.value !== (activeTab.filters.text || "") ? qEl.value : null;
  const fqEl = $("#faqQ");
  if (fqEl) activeTab.draftFaqQ = fqEl.value !== (activeTab.faqS.filters.query || "") ? fqEl.value : null;

  activeTab = next;
  syncSearchBoxes(true);
  renderSidebar(ctx);
  renderAll();
  syncReaderForActiveTab();
  if (resEl) resEl.scrollTop = activeTab.scrollTop || 0;
  // Dopo il cambio: la ricerca in background usa prev.filters e non legge la casella #q della nuova scheda
  if (prevPending && isLiveTab(prev)) search({ tab: prev });
  const activeChip = $(`#searchTabsBar .stab[data-tab-id="${activeTab.id}"]`);
  if (activeChip && activeChip.scrollIntoView) activeChip.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function createSearchTab({ source = "touch", activate = true, focusSearch = true } = {}) {
  if (TABS.length >= MAX_SEARCH_TABS) {
    toast(`Puoi tenere aperte al massimo ${MAX_SEARCH_TABS} schede contemporaneamente.`, "info", 3000);
    return null;
  }
  const id = `tab-${++tabSeq}`;
  const tab = createTabState(id, getDefaultSorts(), SOURCES[source] ? source : "touch");
  TABS.push(tab);
  if (activate) {
    switchTab(tab.id);
    if (focusSearch) {
      const box = tab.source === "faq" ? $("#faqQ") : $("#q");
      if (box) box.focus();
    }
  } else {
    renderSearchTabs();
  }
  return tab;
}

function closeSearchTab(tabId) {
  if (TABS.length <= 1) return;
  const idx = TABS.findIndex((t) => t.id === tabId);
  if (idx < 0) return;
  const curIdx = TABS.indexOf(activeTab);
  const closing = TABS[idx];
  const wasActive = closing === activeTab;
  const nextIdx = nextActiveTabIndex(TABS.length, idx, curIdx);
  abortTabRequests(closing);
  TABS.splice(idx, 1);
  if (wasActive) {
    closeItemContextMenu();
    closeHistoryPop();
    searchSoon.cancel();
    openSoon.cancel();
    cancelInputDebounces();
    activeTab = TABS[nextIdx] || TABS[0];
    syncSearchBoxes(true);
    renderSidebar(ctx);
    renderAll();
    syncReaderForActiveTab();
    const resEl = $("#results");
    if (resEl) resEl.scrollTop = activeTab.scrollTop || 0;
  } else {
    renderSearchTabs();
  }
}

// ---------------------------------------------------------------- Cronologia ricerche (ultime 15)

let historyOpen = false;
let historyOutsideCleanup = null;

function describeSourceForTab(src, tab = activeTab) {
  const prev = activeTab;
  activeTab = tab;
  try {
    if (src === "touch") return describeFilters(tab.filters);
    if (src === "storico") return describeStorico();
    if (src === "kb") return describeKb();
    if (src === "faq") return describeFaq();
    return [];
  } finally {
    activeTab = prev;
  }
}

function recordSearchHistoryFor(source, tab = activeTab) {
  if (!tab) return;
  const src = historySourceOf({ source });
  const chips = describeSourceForTab(src, tab);
  const text = src === "faq" ? String(tab.faqS.filters.query || "").trim() : String(tab.filters.text || "").trim();
  const nonTextChips = chips.filter((c) => !["text", "query", "box"].includes(c.key));
  const summary = nonTextChips.map((c) => c.label).join(" · ");
  let label = text;
  if (label && src !== "faq") {
    const tid = ticketIdFrom(label);
    if (tid) label = `#${displayTicketNumber(tid)}`;
  }
  if (!label) label = summary || (src === "kb" && tab.kbS.browseAll ? "Tutti gli articoli KB" : "");

  const entry = buildHistoryEntry({
    source: src,
    text,
    filters: src === "touch"
      ? tab.filters
      : src === "storico"
        ? tab.storico.filters
        : src === "kb"
          ? tab.kbS.filters
          : tab.faqS.filters,
    sort: src === "kb" ? tab.kbS.sort : src === "faq" ? tab.faqS.sort : src === "storico" ? null : tab.sort,
    browseAll: src === "kb" ? tab.kbS.browseAll : false,
    label,
    summary,
    at: Date.now(),
  });
  if (!entry) return;
  S.history = recordHistoryEntry(S.history, entry, { limit: HISTORY_LIMIT });
  kvSet("searchHistory", S.history);
  renderHistoryBtn();
  if (historyOpen) renderHistoryPop();
}

function renderHistoryBtn() {
  const btn = $("#historyBtn");
  const badge = $("#historyBadge");
  if (!btn) return;
  const n = (S.history || []).length;
  btn.classList.toggle("on", historyOpen);
  btn.setAttribute("aria-expanded", historyOpen ? "true" : "false");
  btn.title = n ? `Cronologia ricerche (${n} di ${HISTORY_LIMIT})` : `Cronologia ricerche (fino a ${HISTORY_LIMIT} ricerche)`;
  if (badge) {
    badge.hidden = !n;
    badge.textContent = n ? String(n) : "";
  }
}

function closeHistoryPop() {
  if (!historyOpen) return;
  historyOpen = false;
  const pop = $("#historyPop");
  if (pop) {
    pop.hidden = true;
    pop.classList.remove("align-right");
  }
  if (historyOutsideCleanup) {
    historyOutsideCleanup();
    historyOutsideCleanup = null;
  }
  renderHistoryBtn();
}

function applyHistoryEntry(entry, { newTab = false } = {}) {
  if (!entry) return;
  closeHistoryPop();
  const src = historySourceOf(entry);
  if (newTab) {
    const created = createSearchTab({ source: src, activate: true, focusSearch: false });
    if (!created) return;
  }
  applySearchSnapshot(entry, { recordHistory: true });
}

function renderHistoryPop() {
  const pop = $("#historyPop");
  if (!pop) return;
  clear(pop);
  const items = S.history || [];

  const head = h("div", { class: "hist-head" },
    h("span", { class: "hist-title" },
      icon("history"),
      "Cronologia ricerche",
      h("small", null, `${items.length}/${HISTORY_LIMIT}`)),
    items.length
      ? h("button", {
          type: "button",
          class: "linkbtn",
          onclick: (e) => {
            e.stopPropagation();
            S.history = [];
            kvSet("searchHistory", []);
            renderHistoryBtn();
            renderHistoryPop();
            toast("Cronologia ricerche svuotata", "ok", 1600);
          },
        }, "Svuota")
      : null,
  );
  pop.appendChild(head);

  if (!items.length) {
    pop.appendChild(h("div", { class: "hist-empty" }, "Le tue ricerche compariranno qui (fino alle ultime 15) per rieseguirle con un clic."));
    return;
  }

  const list = h("div", { class: "hist-list" });
  for (const entry of items) {
    const src = historySourceOf(entry);
    const meta = SOURCES[src] || SOURCES.touch;
    const when = entry.at ? fmtRelative(new Date(entry.at)) : "";

    const mainBtn = h("button", {
      type: "button",
      class: "hist-main",
      role: "menuitem",
      title: `Riesegui in questa scheda (${meta.label}) — Ctrl+clic per nuova scheda`,
      onclick: (e) => applyHistoryEntry(entry, { newTab: e.ctrlKey || e.metaKey }),
      onauxclick: (e) => {
        if (e.button === 1) {
          e.preventDefault();
          applyHistoryEntry(entry, { newTab: true });
        }
      },
    },
      h("div", { class: "hist-row1" },
        src !== "touch" ? h("span", { class: `saved-src src-${src}`, title: meta.label }, meta.short) : null,
        h("span", { class: "hist-lbl" }, entry.label || entry.text || "Ricerca")),
      entry.summary || when
        ? h("div", { class: "hist-meta" },
            entry.summary ? h("span", { class: "hist-sum", title: entry.summary }, entry.summary) : null,
            when ? h("span", { class: "hist-at" }, when) : null)
        : null,
    );

    const newTabBtn = h("button", {
      type: "button",
      class: "hist-act",
      title: "Riesegui in una nuova scheda",
      "aria-label": "Riesegui in una nuova scheda",
      onclick: (e) => {
        e.stopPropagation();
        applyHistoryEntry(entry, { newTab: true });
      },
    }, icon("plus"));

    const delBtn = h("button", {
      type: "button",
      class: "hist-act",
      title: "Rimuovi dalla cronologia",
      "aria-label": "Rimuovi dalla cronologia",
      onclick: (e) => {
        e.stopPropagation();
        S.history = removeHistoryEntry(S.history, entry.id || entry.fingerprint);
        kvSet("searchHistory", S.history);
        renderHistoryBtn();
        renderHistoryPop();
      },
    }, icon("close"));

    list.appendChild(h("div", { class: "hist-item" }, mainBtn, h("div", { class: "hist-acts" }, newTabBtn, delBtn)));
  }
  pop.appendChild(list);
}

function openHistoryPop() {
  const pop = $("#historyPop");
  const wrap = $("#historyWrap");
  if (!pop || !wrap) return;
  closeItemContextMenu();
  historyOpen = true;
  renderHistoryPop();
  pop.classList.remove("align-right");
  pop.hidden = false;
  const r = pop.getBoundingClientRect();
  if (r.right > window.innerWidth - 12) pop.classList.add("align-right");
  renderHistoryBtn();

  const onDown = (e) => {
    if (!wrap.contains(e.target)) closeHistoryPop();
  };
  const onResize = () => closeHistoryPop();
  document.addEventListener("pointerdown", onDown, true);
  window.addEventListener("resize", onResize);
  historyOutsideCleanup = () => {
    document.removeEventListener("pointerdown", onDown, true);
    window.removeEventListener("resize", onResize);
  };
}

function toggleHistoryPop() {
  if (historyOpen) closeHistoryPop();
  else openHistoryPop();
}

// ---------------------------------------------------------------- ricerca HDA Touch (+ Storico + KB Touch + FAQ Touch)

function fallbackToSubject(f) {
  return { ...f, text: "", subject: [f.subject, String(f.text || "").replace(/\*/g, "")].filter(Boolean).join(" ").trim() };
}

function touchSentText(text) {
  const s = String(text || "").trim();
  if (!s || ticketIdFrom(s) || /"/.test(s)) return s;
  return S.settings.autoWildcard !== false ? wildcardText(s) : s;
}

async function setAutoWildcard(on) {
  if ((S.settings.autoWildcard !== false) === !!on) return;
  await saveSettings({ autoWildcard: !!on });
  refreshSidebar();
  if (String(S.filters.text || "").trim()) {
    search({ fresh: true });
  } else {
    renderAll();
  }
}

function isTimeoutError(e) {
  return /timeout|scaduto|tempo limite/i.test(String((e && e.message) || ""));
}

function twoYearsAgoDate() {
  const d = new Date();
  d.setFullYear(d.getFullYear() - 2);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * Stati per la ricerca ridotta ai ticket aperti dopo un timeout. Gli stati scelti dall'utente non si
 * sostituiscono mai: si tengono solo quelli aperti/in attesa tra i suoi. null = nessuna ricerca più stretta da provare.
 */
function openRetryStatuses(statuses) {
  const open = openStatusIds();
  const mine = Array.isArray(statuses) ? statuses : [];
  if (!mine.length) return open.length ? open : null;
  const narrowed = mine.filter((s) => open.includes(s));
  return narrowed.length && narrowed.length < mine.length ? narrowed : null;
}

function mergeRowLists(...lists) {
  const byKey = new Map();
  const out = [];
  for (const list of lists) {
    for (const r of list || []) {
      if (!r || !r.id) continue;
      const key = ticketMergeKey(r);
      if (byKey.has(key)) continue;
      byKey.set(key, out.length);
      out.push(r);
    }
  }
  return out;
}

function sortUnifiedRows(rows, exactNum = "", source = activeTab.source, tab = activeTab) {
  if (!rows || rows.length <= 1) return rows || [];
  if (byRelevance(source, tab) && !exactNum) return sortByRelevance(rows, rankQueryFor(source, tab));
  const sortObj = source === "kb" ? tab.kbS.sort : tab.sort;
  const key = sortObj && sortObj.key && sortObj.key !== "relevance" ? sortObj.key : "date";
  const desc = !sortObj || sortObj.dir !== "ASC" || sortObj.key === "relevance";
  const dir = desc ? -1 : 1;
  return [...rows].sort((a, b) => {
    if (exactNum) {
      const aEx = ticketNumber(a.id) === exactNum ? 1 : 0;
      const bEx = ticketNumber(b.id) === exactNum ? 1 : 0;
      if (aEx !== bEx) return bEx - aEx;
    }
    if (key === "id") {
      if (source === "kb") return String(a.code || a.kbId || "").localeCompare(String(b.code || b.kbId || "")) * dir;
      const na = Number(String(ticketNumber(a.id)).replace(/\D/g, "")) || 0;
      const nb = Number(String(ticketNumber(b.id)).replace(/\D/g, "")) || 0;
      if (na !== nb) return (na - nb) * dir;
    } else {
      const da = a[key] instanceof Date ? a[key].getTime() : a.date instanceof Date ? a.date.getTime() : 0;
      const db = b[key] instanceof Date ? b[key].getTime() : b.date instanceof Date ? b.date.getTime() : 0;
      if (da !== db) return (da - db) * dir;
    }
    return 0;
  });
}

async function verifyTouchRowsAllWords(rows, f, signal) {
  if (!rows || !rows.length) return [];
  const subjWords = queryTerms(f.subject || "");
  let candidates = rows;
  if (subjWords.length > 1) candidates = candidates.filter((r) => matchesAllTerms(r.subject || "", subjWords));
  const tid = ticketIdFrom(f.text);
  const textWords = tid ? [] : queryTerms(f.text || "");
  if (textWords.length <= 1) return candidates;

  const confirmedIds = new Set();
  const needConvCheck = [];
  for (const r of candidates) {
    const hay = `${r.subject || ""} ${r.problem || ""} ${r.solution || ""} ${r.catalog || ""} ${r.account || ""}`;
    if (matchesAllTerms(hay, textWords)) confirmedIds.add(r.id);
    else needConvCheck.push(r);
  }

  if (needConvCheck.length && hda) {
    const batches = [];
    for (let i = 0; i < needConvCheck.length; i += CONV_CHECK_BATCH) batches.push(needConvCheck.slice(i, i + CONV_CHECK_BATCH));
    await pool(batches, 2, async (batch) => {
      let convRows;
      try {
        convRows = await hda.projection("TicketConversationItem", [{ property: "TicketID", op: "in", value: batch.map((r) => r.id).join("|") }], ["TicketID", "Text"], CONV_CHECK_LIMIT, signal);
      } catch (e) {
        if (e && (e.name === "AbortError" || e.name === "AuthError")) throw e;
        log(`verifica parole conversazione: ${e.message}`);
        batch.forEach((r) => confirmedIds.add(r.id));
        return;
      }
      const truncated = (convRows || []).length >= CONV_CHECK_LIMIT;
      const byTicket = new Map();
      for (const c of convRows || []) {
        const k = c && c.TicketID;
        if (!k) continue;
        if (!byTicket.has(k)) byTicket.set(k, []);
        byTicket.get(k).push(String(c.Text || ""));
      }
      for (const r of batch) {
        const msgs = byTicket.get(r.id) || [];
        const fullHay = `${r.subject || ""} ${r.problem || ""} ${r.solution || ""} ${r.catalog || ""} ${r.account || ""} ${msgs.join(" ")}`;
        if (matchesAllTerms(fullHay, textWords)) {
          confirmedIds.add(r.id);
          if (!r.problem && msgs.length) {
            const hitMsg = msgs.find((m) => matchesAllTerms(m, textWords)) || msgs.find((m) => textWords.some((w) => matchesAllTerms(m, [w]))) || msgs[0];
            if (hitMsg) r.problem = hitMsg;
          }
        } else if (truncated) {
          confirmedIds.add(r.id);
        }
      }
    });
  }
  return candidates.filter((r) => confirmedIds.has(r.id));
}

const CONV_CHECK_BATCH = 40;
const CONV_CHECK_LIMIT = 1500;
const RESULT_CACHE = new Map();
const RESULT_CACHE_TTL = 2 * 60 * 1000;

/**
 * Chiave della memoria dei risultati: identifica le richieste davvero inviate al portale (filtri, ordinamento
 * del portale, quanti ticket si leggono). «Attinenza» e «Data decrescente» chiedono al portale le stesse righe:
 * passare dall'una all'altra riusa la memoria e riordina in locale come farebbe una ricerca nuova.
 */
function resultCacheKey(f, size, tab, limit) {
  return JSON.stringify([f, sortSpec(tab), limit, size, S.settings.autoWildcard !== false]);
}

/**
 * Parametri della ricerca Touch che dipendono solo dalla scheda (filtri, ordine, impostazioni). Li usano search()
 * e il controllo «stessa ricerca già in corso» dell'Invio, così i due non possono calcolare chiavi diverse.
 */
function searchPlanFor(tab, more = false) {
  const f = tab.filters;
  // «Mostra altri» continua con la dimensione di pagina della ricerca iniziale (tab.page è calcolato con quella)
  const size = more && tab.fetchSize ? tab.fetchSize : Number(S.settings.pageSize) || 50;
  const tid = ticketIdFrom(f.text);
  const kbRef = kbCodeFrom(f.text);
  const textWords = tid || kbRef ? [] : queryTerms(f.text || "");
  const subjWords = queryTerms(f.subject || "");
  const multiWord = textWords.length > 1 || subjWords.length > 1;
  const wide = !more && (multiWord || (tab.sort.key === "relevance" && textWords.length > 0));
  const fetchLimit = wide ? size * Math.ceil(150 / size) : size;
  const hasPartGroups = Array.isArray(f.participatingGroups) && f.participatingGroups.length > 0 && !tid;
  const pgFetchLimit = !more && multiWord ? Math.min(fetchLimit, size * 2) : size;
  // Gruppo partecipante legge pgFetchLimit ticket (non fetchLimit): conta solo quello
  const cacheKey = more ? null : resultCacheKey(f, size, tab, hasPartGroups ? pgFetchLimit : fetchLimit);
  return { size, tid, kbRef, textWords, subjWords, multiWord, fetchLimit, hasPartGroups, pgFetchLimit, cacheKey };
}

const searchKeyFor = (tab) => searchPlanFor(tab).cacheKey;

/** Fonte con cui una ricerca dalla barra principale entra nella cronologia. */
function historySourceForSearch(tab, kbRef) {
  return kbRef && tab.source === "touch"
    ? "kb"
    : tab.source === "kb" || tab.source === "storico"
      ? tab.source
      : "touch";
}
function cacheGet(key) {
  const hit = RESULT_CACHE.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > RESULT_CACHE_TTL) { RESULT_CACHE.delete(key); return null; }
  return hit;
}
function cachePut(key, entry) {
  RESULT_CACHE.delete(key);
  RESULT_CACHE.set(key, { ...entry, at: Date.now() });
  while (RESULT_CACHE.size > 25) RESULT_CACHE.delete(RESULT_CACHE.keys().next().value);
}

function pickExactTicket(rows, typed, { allowSingle = true } = {}) {
  const tid = ticketIdFrom(typed);
  if (!tid) return null;
  const num = ticketNumber(tid);
  const usable = rows || [];
  const exact = usable.filter((r) => ticketNumber(r.id) === num);
  if (!exact.length) return allowSingle && usable.length === 1 ? usable[0] : null;
  const same = (r) => String(r.id).toUpperCase() === tid.toUpperCase();
  return exact.find(same) || exact[0];
}

function sameNumberNotice(rows, tid) {
  const num = ticketNumber(tid);
  const exact = (rows || []).filter((r) => ticketNumber(r.id) === num);
  if (exact.length < 2) return null;
  const labels = exact.map((r) => `${r.id} di HDA TOUCH`);
  return `Il numero ${num} corrisponde a ${exact.length} ticket diversi (${labels.join(", ")}).`;
}

function textNarrowsNotice(f) {
  const what = describeFilters({ ...f, text: "" }).map((c) => c.label).join(", ");
  return {
    text: `Cerco «${f.text}» solo tra i ticket con ${what}. Per vedere tutti i ticket di questi filtri togli il testo dalla barra di ricerca.`,
    action: () => clearFilterKey("text"),
    actionLabel: "Togli il testo",
  };
}

async function search({ more = false, fresh = false, tab = activeTab, recordHistory = !more } = {}) {
  if (!hda || !isLiveTab(tab)) return;
  if (tab === activeTab) searchSoon.cancel();
  if (tab.searchAbort) tab.searchAbort.abort();
  const ac = new AbortController();
  tab.searchAbort = ac;
  tab.inflightKey = null;

  const qEl = tab === activeTab ? $("#q") : null;
  if (qEl && !more && qEl.value.trim() !== tab.filters.text) {
    tab.filters.text = qEl.value.trim();
    tab.draftQ = null;
    refreshSidebar();
  }

  const f = tab.filters;
  if (!more && f.text !== tab.lastBoxText) {
    tab.lastBoxText = f.text;
    tab.pickPending = !!String(f.text || "").trim();
    tab.listFilters.touch = tab.listFilters.storico = tab.listFilters.kb = "";
  }
  const { size, tid, kbRef, textWords, subjWords, multiWord, fetchLimit, hasPartGroups, pgFetchLimit, cacheKey } = searchPlanFor(tab, more);
  if (!more) tab.fetchSize = size;
  const typedZ = !!tid && /z$/i.test(String(f.text || "").trim());
  const isLegacyNum = !!tid && isLegacyTicketNumber(f.text);

  if (recordHistory && !more && (!isUnconstrained(f) || kbRef)) {
    recordSearchHistoryFor(historySourceForSearch(tab, kbRef), tab);
  }

  if (cacheKey && !fresh) {
    const hit = cacheGet(cacheKey);
    if (hit) {
      Object.assign(tab, { page: hit.page || 1, cursor: -1, error: null, loading: false, pending: new Set() });
      // Stesse righe del portale: si riordinano in locale con l'ordine scelto ora (la copia in memoria non si tocca)
      tab.results = sortUnifiedRows(hit.unsorted || hit.results, tid ? ticketNumber(tid) : "", "touch", tab);
      // «Ricerca estesa» non ancora avviata della ricerca in memoria (mai quella di un'altra ricerca)
      tab.touchScan = hit.touchScan ? { ...JSON.parse(JSON.stringify(hit.touchScan)), running: false } : null;
      tab.total = hit.total;
      tab.touchTotal = hit.touchTotal || 0;
      tab.pgCursor = hit.pgCursor ? JSON.parse(JSON.stringify(hit.pgCursor)) : null;
      const stCached = runStorico({ tab, recordHistory: false });
      const kbCached = runKb({ tab, recordHistory: false });
      stCached.then(() => { if (!isLiveTab(tab)) return; autoPickSource(tab); renderIfActive(tab); });
      tab.notices = [...hit.notices];
      tab.activeEffectiveFilters = hit.eff;
      runArchiveSearch(f.text, tab);
      autoPickSource(tab);
      renderIfActive(tab);
      // Codice KB senza altri filtri: come nella ricerca non in memoria, l'unico articolo trovato si apre da solo
      if (kbRef && !hasNarrowingFilter(f)) {
        kbCached.then((rows) => {
          if (isLiveTab(tab) && tab.searchAbort === ac && rows && rows.length === 1) openFound(rows[0], tab);
        });
      }
      if (tid) {
        // Per i numeri storici l'elenco contiene anche i ticket che citano il numero: si apre solo quello esatto
        const exact = pickExactTicket(tab.results, f.text, { allowSingle: !isLegacyNum });
        if (exact) {
          openFound(exact, tab);
        } else {
          stCached.then((rows) => {
            const st = (rows || []).find((r) => r.id === ticketNumber(tid));
            if (st && isLiveTab(tab) && tab.filters.text === f.text && tab.searchAbort === ac) openFound(st, tab);
          });
        }
      }
      return;
    }
  }

  // Ricerca nuova in corso: Invio sulla stessa ricerca (stessa chiave) la lascia finire invece di rifarla
  tab.inflightKey = cacheKey;
  tab.inflightRecorded = !!(recordHistory && !more && (!isUnconstrained(f) || kbRef));
  tab.inflightOpened = null;

  // Nota: la barra principale cerca in HDA Touch, Ricerca avanzata (per numeri storici) e Knowledge Base Touch.
  // NON cerca mai nelle FAQ (che hanno la propria ricerca dedicata nella scheda FAQ).
  const storicoPromise = more ? Promise.resolve(tab.storico.results) : runStorico({ fresh, tab, recordHistory: false });
  // Se l'utente è su HDA Touch e non ha scritto un codice KB, la ricerca KB parte subito dopo HDA Touch
  // così non occupa il portale/sessione di Touch prima dei ticket (risultati e auto-switch invariati).
  const willQueryTouch = !more && !isUnconstrained(f) && !(kbRef && !hasNarrowingFilter(f));
  const kbQ = !more ? kbQuery(tab) : null;
  const kbKey = kbQ ? JSON.stringify([kbQ, tab.kbS.sort, S.settings.autoWildcard !== false]) : "";
  const kbFreshCached = !fresh && !!kbKey && kbKey === tab.kbS.key && !tab.kbS.error && Date.now() - tab.kbS.at < KB_RESULT_TTL;
  const deferKb = willQueryTouch && !!kbQ && !kbFreshCached && tab.source !== "kb" && !kbRef;
  let kbPromise;
  if (more) {
    kbPromise = Promise.resolve(tab.kbS.results);
  } else if (deferKb) {
    if (tab.kbAbort) { try { tab.kbAbort.abort(); } catch { /* */ } tab.kbAbort = null; }
    tab.kbSeq++;
    Object.assign(tab.kbS, { results: [], total: 0, page: 1, loading: false, error: null, key: "", at: 0, notices: [] });
    tab.kbDeferred = { fresh, ac };
    kbPromise = Promise.resolve([]);
  } else {
    tab.kbDeferred = null;
    kbPromise = runKb({ fresh, tab, recordHistory: false });
  }

  if (!more) {
    tab.page = 1;
    tab.results = [];
    tab.total = 0;
    tab.touchTotal = 0;
    tab.touchScan = null;
    tab.pgCursor = null;
    tab.cursor = -1;
    tab.notices = [];
    runArchiveSearch(f.text, tab);
  } else {
    tab.page += 1;
  }
  const pend = new Set();
  tab.pending = pend;
  tab.loading = true;
  tab.error = null;
  renderIfActive(tab);
  const t0 = Date.now();

  const track = (label, p) => {
    pend.add(label);
    const done = () => {
      pend.delete(label);
      if (!ac.signal.aborted && isLiveTab(tab) && tab.loading) renderIfActive(tab);
    };
    return p.then((v) => (done(), v), (e) => { done(); throw e; });
  };

  const parts = new Map();
  const exactNum = tid ? ticketNumber(tid) : "";
  const show = (name, rows) => {
    parts.set(name, rows || []);
    if (ac.signal.aborted || more || !isLiveTab(tab)) return;
    tab.results = sortUnifiedRows(mergeRowLists(...parts.values()), exactNum, "touch", tab);
    tab.total = tab.results.length;
    renderIfActive(tab);
  };

  const calibForSearch = { ...S.calib, primaryTermOnly: true };
  const sentText = touchSentText(f.text);
  const wildSent = /\*/.test(sentText);
  const nativeText = !tid && !kbRef && textWords.length > 0 && !/"/.test(f.text) && (textWords.length > 1 || wildSent);
  const calibNative = { ...S.calib, singleFullText: true, autoWildcard: S.settings.autoWildcard !== false };
  const textCalib = nativeText ? calibNative : calibForSearch;
  const checkF = (x) => (nativeText ? { ...x, text: "" } : x);

  const run = (filters, customLimit = fetchLimit, signal = ac.signal, calib = calibForSearch) =>
    listIncidents({
      conditions: buildConditions(filters, calib),
      page: tab.page,
      start: (tab.page - 1) * size,
      limit: customLimit,
      signal,
    }, tab);

  const readRawRows = (rawRows) => {
    checkReader(rawRows);
    return rawRows.map((r) => rowReader.read(r));
  };

  let pgMode = false;
  let pgHasMore = false;
  let touchIdle = false;
  // elemento aperto da solo da questa ricerca (per il controllo dell'Invio sulla stessa ricerca)
  const openFoundHere = (row) => {
    if (tab.searchAbort === ac && row) tab.inflightOpened = String(row.id || "");
    openFound(row, tab);
  };
  try {
    let rows = [];
    let unsorted = []; // righe unite prima dell'ordinamento locale: in memoria si riordinano col nuovo ordine
    let total = 0;
    let touchTotal = 0;

    if (more && tab.activeEffectiveFilters && Array.isArray(tab.activeEffectiveFilters.participatingGroups) && tab.activeEffectiveFilters.participatingGroups.length > 0) {
      const pgRes = await track(
        "gruppi partecipanti in Touch",
        searchParticipatingGroups(hda, {
          filters: tab.activeEffectiveFilters,
          size,
          fetchLimit: size,
          page: tab.page,
          more: true,
          pgCursor: tab.pgCursor,
          sort: sortSpec(tab),
          signal: ac.signal,
          calibForSearch,
          textCalib,
          readRawRows,
          verifyRows: (r, cf) => verifyTouchRowsAllWords(r, checkF(cf), ac.signal),
          fallbackToSubject,
          lookups,
          caps: S.caps,
          onPart: (k, r) => show(k, r),
          onNotice: (msg) => { if (!tab.notices.includes(msg)) tab.notices.push(msg); },
          log,
        }),
      );
      if (ac.signal.aborted || !isLiveTab(tab)) return;
      pgMode = true;
      pgHasMore = !!pgRes.hasMore;
      tab.pgCursor = pgRes.pgCursor || null;
      unsorted = pgRes.rows;
      rows = sortUnifiedRows(unsorted, "", "touch", tab);
      total = pgRes.total;
      touchTotal = pgRes.total;
      kvSet("caps", S.caps);
    } else if (more && tab.activeEffectiveFilters) {
      const res = await run(tab.activeEffectiveFilters, size, ac.signal, textCalib);
      if (ac.signal.aborted || !isLiveTab(tab)) return;
      rows = await verifyTouchRowsAllWords(readRawRows(res.rows), checkF(f), ac.signal);
      total = res.total;
      touchTotal = res.total || 0;
    } else if (isUnconstrained(f) || (kbRef && !hasNarrowingFilter(f))) {
      touchIdle = true;
      tab.activeEffectiveFilters = null;
      if (kbRef) {
        const kbRows = await kbPromise.catch(() => []);
        if (!ac.signal.aborted && isLiveTab(tab) && kbRows && kbRows.length === 1) openFoundHere(kbRows[0]);
      }
    } else if (hasPartGroups) {
      const pgRes = await track(
        "gruppi partecipanti in Touch",
        searchParticipatingGroups(hda, {
          filters: f,
          size,
          fetchLimit: pgFetchLimit,
          page: tab.page,
          more: false,
          fresh: !!fresh,
          sort: sortSpec(tab),
          signal: ac.signal,
          calibForSearch,
          textCalib,
          readRawRows,
          verifyRows: (r, cf) => verifyTouchRowsAllWords(r, checkF(cf), ac.signal),
          fallbackToSubject,
          lookups,
          caps: S.caps,
          onPart: (k, r) => show(k, r),
          onNotice: (msg) => { if (!tab.notices.includes(msg)) tab.notices.push(msg); },
          log,
        }),
      );
      if (ac.signal.aborted || !isLiveTab(tab)) return;
      pgMode = true;
      pgHasMore = !!pgRes.hasMore;
      tab.pgCursor = pgRes.pgCursor || null;
      tab.activeEffectiveFilters = f;
      unsorted = pgRes.rows;
      rows = sortUnifiedRows(unsorted, "", "touch", tab);
      total = pgRes.total;
      touchTotal = pgRes.total;
      kvSet("caps", S.caps);
      if (f.text && hasNarrowingFilter(f) && rows.length < size) tab.notices.push(textNarrowsNotice(f));
    } else if (f.text && !tid) {
      parts.set("ft", []);
      parts.set("sub", []);
      const subF = fallbackToSubject(f);
      const subAc = new AbortController();
      ac.signal.addEventListener("abort", () => subAc.abort(), { once: true });
      let subErr = null;

      // FullText parte per prima così non finisce in coda dietro alla scansione LIKE sull'oggetto
      const ftPromise = track(
        "messaggi di Touch",
        (async () => {
          try {
            const r = await run(f, fetchLimit, ac.signal, textCalib);
            tab.activeEffectiveFilters = f;
            return { rows: await verifyTouchRowsAllWords(readRawRows(r.rows), checkF(f), ac.signal), total: r.total, read: r.rows.length, complete: true };
          } catch (e) {
            if (e instanceof AuthError || e.name === "AbortError") throw e;
            const openSt = f.dateFrom ? openRetryStatuses(f.statuses) : null;
            if (f.dateFrom && !openSt) {
              log(`FullText su tutto lo storico (${e.message}): nessuna ricerca ridotta possibile con gli stati scelti`);
              tab.activeEffectiveFilters = subF;
              return { rows: [], total: 0, error: e };
            }
            log(`FullText su tutto lo storico (${e.message}): riprovo sugli ultimi 24 mesi / aperti`);
            const recentF = !f.dateFrom ? { ...f, dateFrom: twoYearsAgoDate() } : { ...f, statuses: openSt };
            try {
              const r2 = await run(recentF, fetchLimit, ac.signal, textCalib);
              tab.activeEffectiveFilters = recentF;
              tab.notices.push(
                !f.dateFrom
                  ? "La ricerca nei messaggi su tutto lo storico ha superato i 25 secondi: i messaggi sono cercati negli ultimi 24 mesi."
                  : "La ricerca nei messaggi ha superato i 25 secondi: i messaggi sono cercati nei ticket aperti.",
              );
              return { rows: await verifyTouchRowsAllWords(readRawRows(r2.rows), checkF(f), ac.signal), total: r2.total, read: r2.rows.length };
            } catch (e2) {
              if (e2 instanceof AuthError || e2.name === "AbortError") throw e2;
              log(`FullText ridotto fallito: ${e2.message}`);
              tab.activeEffectiveFilters = subF;
              return { rows: [], total: 0, error: e2 };
            }
          }
        })(),
      );
      ftPromise.then((r) => show("ft", r.rows), () => {});

      const subPromise = track(
        "oggetti di Touch",
        run(subF, fetchLimit, subAc.signal)
          .then((r) => verifyTouchRowsAllWords(readRawRows(r.rows), subF, subAc.signal))
          .catch((e) => {
            if (e.name !== "AbortError") {
              subErr = e;
              log(`ricerca sull'oggetto: ${e.message}`);
            }
            return [];
          }),
      );
      subPromise.then((r) => show("sub", r));

      const ftRes = await ftPromise;
      if (ftRes.complete) subAc.abort();
      const subRows = await subPromise;
      if (ac.signal.aborted || !isLiveTab(tab)) return;
      if (ftRes.error && subErr && !subRows.length) {
        tab.notices.push(`HDA Touch ha restituito un errore nella ricerca: ${ftRes.error.message}`);
      }
      unsorted = mergeRowLists(ftRes.rows, subRows);
      rows = sortUnifiedRows(unsorted, "", "touch", tab);
      const portalTotal = nativeText && subjWords.length <= 1;
      total = multiWord && !portalTotal ? rows.length : Math.max(ftRes.total || 0, rows.length);
      touchTotal = multiWord && !portalTotal ? 0 : ftRes.total || 0;
      if (nativeText && !more) {
        tab.touchScan = !wildSent && (ftRes.complete || ftRes.total)
          ? { native: true, filters: JSON.parse(JSON.stringify(tab.activeEffectiveFilters || f)), word: primaryTerm(textWords), step: fetchLimit, examined: 0, total: null, running: false, stopped: false, error: "" }
          : null;
      } else if (multiWord && !more) noteTouchScan(ftRes.read || 0, ftRes.total || 0, fetchLimit, primaryTerm(textWords), ftRes.rows.length, tab);
      if (hasNarrowingFilter(f) && rows.length < size) tab.notices.push(textNarrowsNotice(f));
    } else if (tid) {
      parts.set("id", []);
      parts.set("ref", []);
      const variants = ticketIdVariants(f.text);
      let openedId = null;
      const foundIdRows = [];
      const tryOpenEarly = (row) => {
        if (openedId || !row || ac.signal.aborted || !isLiveTab(tab)) return;
        openedId = row.id;
        openFoundHere(row);
      };
      const onVariantFound = (list) => {
        if (!list || !list.length || ac.signal.aborted || !isLiveTab(tab)) return list || [];
        foundIdRows.push(...list);
        show("id", [...foundIdRows]);
        const exactPrimary = list.find((r) => r && String(r.id || "").toUpperCase() === tid.toUpperCase());
        if (exactPrimary) tryOpenEarly(exactPrimary);
        return list;
      };
      // ListData con dominio → senza dominio (fuori dominio 1 / OPTK) → lettura diretta dell'entità Incident:
      // le ultime due partono insieme, ma si usa sempre la prima fonte che trova il ticket (ticket.js)
      const findOneVariant = (v) =>
        findTicketVariant(v, {
          listIncidents: (o) => listIncidents(o, tab),
          readRawRows,
          conditionsForId,
          hda,
          lookups,
          log,
          signal: ac.signal,
        }).then(onVariantFound);
      const idPromise = track(
        "HDA TOUCH",
        Promise.all(variants.map(findOneVariant)).then((lists) => lists.flat()),
      );
      idPromise.then((r) => show("id", r), () => {});
      const refPromise = isLegacyNum
        ? track("riferimenti in Touch", run({ ...f, text: "", subject: ticketNumber(tid) }, 20).then((r) => readRawRows(r.rows)).catch(() => []))
        : Promise.resolve([]);
      refPromise.then((r) => show("ref", r));

      const idRows = await idPromise;
      if (ac.signal.aborted || !isLiveTab(tab)) return;
      if (!openedId && idRows.length) {
        const early = pickExactTicket(idRows, f.text);
        if (early && ticketNumber(early.id) === exactNum) tryOpenEarly(early);
      }

      const refRows = await refPromise;
      if (ac.signal.aborted || !isLiveTab(tab)) return;
      tab.activeEffectiveFilters = f;
      unsorted = mergeRowLists(idRows, refRows);
      rows = sortUnifiedRows(unsorted, exactNum, "touch", tab);
      total = rows.length;
      const note = sameNumberNotice(rows, tid);
      if (note) tab.notices.push(note);
      if (hasNarrowingFilter(f)) {
        tab.notices.push({
          text: `Con un numero ticket nella barra di ricerca i filtri non contano: cerco solo il ticket ${exactNum}.`,
          action: () => clearFilterKey("text"),
          actionLabel: "Togli il numero",
        });
      }
      let opened = !!openedId;
      if (!opened) {
        // Un ticket che cita soltanto il numero (refRows) non si apre da solo: il ripiego sull'unica riga resta per idRows
        const exact = pickExactTicket(rows, f.text, { allowSingle: false }) || pickExactTicket(idRows, f.text);
        if (exact) { opened = true; openFoundHere(exact); }
      }
      // Ticket già trovato e aperto su Touch: Ricerca avanzata non serve qui (arriva comunque nella sua fonte)
      const stRows = isLegacyNum && !opened ? await Promise.race([storicoPromise, sleep(8000).then(() => [])]) : [];
      if (ac.signal.aborted || !isLiveTab(tab)) return;
      const stExact = (stRows || []).find((r) => r.id === exactNum);
      if (stExact && !opened) openFoundHere(stExact);
      if (!rows.length && stExact) {
        tab.notices.push(`Il ticket ${exactNum} è stato trovato in Ricerca avanzata.`);
      } else if (!rows.length) {
        tab.notices.push(
          isLegacyNum && S.arConnected !== true
            ? `Il ticket ${exactNum} non è su HDA TOUCH. Clicca «Collega Area Riservata» nella barra sinistra per cercarlo in Ricerca avanzata (archivio pre-2024).`
            : typedZ
              ? `Il ticket ${tid} non risulta su HDA TOUCH.`
              : `Il ticket ${exactNum} non risulta in HDA TOUCH${isLegacyNum && !tab.storico.error ? " né in Ricerca avanzata" : ""}.`,
        );
      }
    } else {
      parts.set("touch", []);
      let res;
      try {
        res = await track("HDA TOUCH", run(f, fetchLimit));
        tab.activeEffectiveFilters = f;
      } catch (e) {
        const openSt = isTimeoutError(e) ? openRetryStatuses(f.statuses) : null;
        if (!openSt) throw e;
        const openF = { ...f, statuses: openSt };
        res = await track("HDA TOUCH (aperti)", run(openF, fetchLimit));
        tab.activeEffectiveFilters = openF;
        tab.notices.push("La ricerca su tutto lo storico ha superato i 25 secondi: mostro i ticket aperti. Aggiungi un filtro più specifico per includere i chiusi.");
      }
      if (ac.signal.aborted || !isLiveTab(tab)) return;
      const found = await verifyTouchRowsAllWords(readRawRows(res.rows), f, ac.signal);
      show("touch", found);
      if (ac.signal.aborted || !isLiveTab(tab)) return;
      unsorted = found;
      rows = sortUnifiedRows(found, "", "touch", tab);
      total = multiWord ? rows.length : Math.max(res.total || 0, rows.length);
      touchTotal = multiWord ? 0 : res.total || 0;
      if (multiWord && !more) noteTouchScan(res.rows.length, res.total || 0, fetchLimit, primaryTerm(subjWords.length > 1 ? subjWords : textWords), found.length, tab);
    }

    if (ac.signal.aborted || !isLiveTab(tab)) return;
    const usedFetchLimit = pgMode ? pgFetchLimit : fetchLimit;
    if (!more && usedFetchLimit > size) tab.page = usedFetchLimit / size;
    tab.results = more ? sortUnifiedRows(mergeRowLists(tab.results, rows), exactNum, "touch", tab) : rows;
    if (pgMode) {
      const nTouch = touchRows(tab).length;
      tab.total = pgHasMore ? Math.max(total, tab.results.length + 1) : tab.results.length;
      tab.touchTotal = pgHasMore ? Math.max(touchTotal, nTouch + 1) : nTouch;
    } else {
      tab.total = Math.max(total, tab.results.length);
      tab.touchTotal = Math.max(touchTotal, touchRows(tab).length);
    }
    log(touchIdle ? "HDA Touch: nessuna parola e nessun filtro" : `ricerca Touch completata: ${tab.results.length} ticket in ${Date.now() - t0} ms`);
    const firstTouch = rows.find((r) => r && r.id && r.subject);
    if (!S.sampleTicket && firstTouch) S.sampleTicket = { id: firstTouch.id, subject: firstTouch.subject };
    lookups.harvest(rows);
    harvestTypes(rows);
    if (S.connected !== true && !touchIdle) setConn(true);
    // In memoria anche le ricerche che offrono «Ricerca estesa»: la scansione (non ancora avviata) si salva a parte
    if (cacheKey) {
      cachePut(cacheKey, {
        results: tab.results,
        unsorted,
        total: tab.total,
        touchTotal: tab.touchTotal,
        page: tab.page,
        notices: [...tab.notices],
        eff: tab.activeEffectiveFilters && JSON.parse(JSON.stringify(tab.activeEffectiveFilters)),
        pgCursor: tab.pgCursor ? JSON.parse(JSON.stringify(tab.pgCursor)) : null,
        touchScan: tab.touchScan ? JSON.parse(JSON.stringify(tab.touchScan)) : null,
      });
    }
    archivedMap(rows.map((r) => r.id))
      .then((m) => { if (mergeArchived(m)) renderIfActive(tab); })
      .catch(() => {});
  } catch (e) {
    if (e.name === "AbortError" || ac.signal.aborted || !isLiveTab(tab)) return;
    log("ricerca: " + e.message);
    if (more) tab.page -= 1;
    tab.error = e;
    if (e instanceof AuthError) setConn(false);
  } finally {
    if (tab.searchAbort === ac) {
      tab.loading = false;
      tab.inflightKey = null;
      const defKb = tab.kbDeferred && tab.kbDeferred.ac === ac ? tab.kbDeferred : null;
      if (defKb) tab.kbDeferred = null;
      if (isLiveTab(tab)) {
        if (defKb && !ac.signal.aborted && !(tab.error instanceof AuthError)) {
          runKb({ fresh: defKb.fresh, tab, recordHistory: false });
        }
        autoPickSource(tab);
        renderIfActive(tab);
      }
    }
  }
}

function noteTouchScan(read, total, step, word, ok, tab = activeTab) {
  tab.touchScan = total > read && read > 0
    ? { filters: JSON.parse(JSON.stringify(tab.activeEffectiveFilters || tab.filters)), word, step, examined: read, total, running: false, stopped: false, error: "" }
    : null;
}

const TOUCH_SCAN_MAX = 1500;
async function scanTouchRest() {
  const tab = activeTab;
  const scan = tab.touchScan;
  const ac = tab.searchAbort;
  if (!scan || scan.running || !hda || !ac) return;
  Object.assign(scan, { running: true, stopped: false, error: "" });
  renderIfActive(tab);
  const startAt = scan.examined;
  const live = () => isLiveTab(tab) && tab.touchScan === scan && tab.searchAbort === ac && !ac.signal.aborted;
  try {
    while (scan.total == null || scan.examined < scan.total) {
      if (scan.examined - startAt >= TOUCH_SCAN_MAX) { scan.stopped = true; break; }
      const res = await listIncidents({
        conditions: buildConditions(scan.filters, { ...S.calib, primaryTermOnly: true }),
        page: Math.floor(scan.examined / scan.step) + 1,
        start: scan.examined,
        limit: scan.step,
        signal: ac.signal,
      }, tab);
      if (!live()) return;
      if (!res.rows.length) { scan.total = scan.examined; break; }
      checkReader(res.rows);
      const ok = await verifyTouchRowsAllWords(res.rows.map((r) => rowReader.read(r)), scan.filters, ac.signal);
      if (!live()) return;
      scan.examined += res.rows.length;
      scan.total = Math.max(res.total || 0, scan.examined);
      tab.results = sortUnifiedRows(mergeRowLists(tab.results, ok), "", "touch", tab);
      tab.total = tab.results.length;
      lookups.harvest(ok);
      renderIfActive(tab);
    }
  } catch (e) {
    if (e.name === "AbortError" || !live()) return;
    scan.error = e.message;
  } finally {
    scan.running = false;
    if (live()) renderIfActive(tab);
  }
}

function touchScanNotice(fmtN) {
  const scan = S.touchScan;
  if (!scan) return null;
  const inList = fmtN(S.results.length);
  if (scan.native) {
    if (scan.running) return { text: `Ricerca estesa… controllati ${fmtN(scan.examined)}${scan.total != null ? " di " + fmtN(scan.total) : ""} ticket con «${scan.word}» (${inList} in elenco).` };
    if (!scan.examined && !scan.error) {
      return { text: `Ricerca esatta del portale. Con la ricerca estesa includo anche singolare/plurale controllando i ticket con «${scan.word}».`, action: scanTouchRest, actionLabel: "Ricerca estesa" };
    }
    const leftN = scan.total != null ? scan.total - scan.examined : 1;
    if (leftN <= 0) return { text: `Ricerca estesa completata: controllati tutti i ${fmtN(scan.total)} ticket (${inList} in elenco).` };
    return { text: `Ricerca estesa: controllati ${fmtN(scan.examined)} di ${fmtN(scan.total)} (${inList} in elenco).`, action: scanTouchRest, actionLabel: "Continua" };
  }
  const left = scan.total - scan.examined;
  if (scan.running) return { text: `Controllo gli altri ticket… ${fmtN(scan.examined)} di ${fmtN(scan.total)} (${inList} validi finora).` };
  if (left <= 0) return { text: `Controllati tutti i ${fmtN(scan.total)} ticket con «${scan.word}»: ${inList} hanno tutte le parole.` };
  return { text: `Il portale trova ${fmtN(scan.total)} ticket con «${scan.word}». Controllati ${fmtN(scan.examined)}: ${inList} validi.`, action: scanTouchRest, actionLabel: `Controlla gli altri ${fmtN(left)}` };
}

function harvestTypes(rows) {
  let changed = false;
  for (const r of rows) {
    if (r.typeId && r.typeText && S.typesSeen[r.typeId] !== r.typeText) {
      S.typesSeen[r.typeId] = r.typeText;
      changed = true;
    }
  }
  if (changed) kvSet("typesSeen", S.typesSeen);
}

/**
 * Aggiunge a S.archived quanto letto dall'archivio locale; vero se è cambiato qualcosa da mostrare
 * (un elemento nuovo o con data di salvataggio / ultimo aggiornamento diversa). Se no, nessun ridisegno.
 */
function mergeArchived(m) {
  let changed = false;
  for (const [k, v] of m || []) {
    const old = S.archived.get(k);
    if (!old || !v || old.savedAt !== v.savedAt || old.lastChange !== v.lastChange) changed = true;
    S.archived.set(k, v);
  }
  return changed;
}

async function runArchiveSearch(text, tab = activeTab) {
  if (!isLiveTab(tab)) return;
  const my = ++tab.archiveSeq;
  const q = String(text ?? tab.filters.text ?? "").trim();
  const f = tab.archiveFilters;
  const inArchiveView = tab.view === "archive";
  if (!q && !hasArchiveFilter(f) && !inArchiveView) {
    tab.archiveHits = [];
    return;
  }
  try {
    const hits = await searchArchive(q, {
      source: f.source,
      statusGroup: f.statusGroup,
      dateFrom: f.dateFrom,
      dateTo: f.dateTo,
      tag: f.tag,
      onlyNotes: f.onlyNotes,
      sort: tab.archiveSort.key,
      dir: tab.archiveSort.dir,
      allowEmpty: inArchiveView,
      annotations: S.annotations,
      // ricerca superata da un'altra (o scheda chiusa): la scansione dell'archivio si ferma e non si usa
      shouldStop: () => my !== tab.archiveSeq || !isLiveTab(tab),
    });
    if (hits === null || my !== tab.archiveSeq || !isLiveTab(tab)) return;
    tab.archiveHits = hits;
    renderIfActive(tab, "archive");
  } catch (e) {
    log("archivio: " + e.message);
  }
}

function archiveSetFilter(key, val) {
  const prevSource = S.archiveFilters.source;
  if (key && typeof key === "object") Object.assign(S.archiveFilters, key);
  else S.archiveFilters[key] = val;
  const nextSource = S.archiveFilters.source;
  const wasDoc = prevSource === "kb" || prevSource === "faq";
  const isDoc = nextSource === "kb" || nextSource === "faq";
  if (wasDoc !== isDoc) S.archiveFilters.statusGroup = "";
  refreshSidebar();
  runArchiveSearch();
  renderAll();
}

function archiveReset() {
  S.archiveFilters = emptyArchiveFilters();
  refreshSidebar();
  runArchiveSearch();
  renderAll();
}

async function refreshArchiveCount() {
  try { S.archiveCount = await archiveInfo(); }
  catch { S.archiveCount = 0; }
}

async function loadAnnotations() {
  try {
    S.annotations = await getAllAnnotations();
  } catch (e) {
    log("note locali: " + e.message);
    S.annotations = new Map();
  }
}

async function saveLocalAnnotation(id, { note = "", tags = [], row = null } = {}) {
  const saved = await dbSaveAnnotation(id, { note, tags, row });
  if (saved) S.annotations.set(id, saved);
  else S.annotations.delete(id);
  kvSet("annotationsUpdatedAt", Date.now()).catch(() => {});
  refreshSidebar();
  if (S.view === "archive" || S.archiveHits.length) runArchiveSearch();
  else renderAll();
  toast(saved ? "Nota ed etichette salvate in locale" : "Nota ed etichette rimosse", "ok", 1800);
  return saved;
}

function pickTag(tag) {
  const clean = String(tag || "").trim();
  if (S.solo) leaveSolo();
  if (S.view === "archive") {
    archiveSetFilter("tag", clean);
    return;
  }
  S.view = "favorites";
  S.cursor = -1;
  S.favFilters.tag = clean;
  if (clean) S.favFilters.includeAllAnnotated = true;
  refreshSidebar();
  renderAll();
}

function pickOnlyNotes(on) {
  const flag = !!on;
  if (S.solo) leaveSolo();
  if (S.view === "archive") {
    archiveSetFilter("onlyNotes", flag);
    return;
  }
  S.view = "favorites";
  S.cursor = -1;
  S.favFilters.onlyNotes = flag;
  if (flag) S.favFilters.includeAllAnnotated = true;
  refreshSidebar();
  renderAll();
}

// ---------------------------------------------------------------- conteggi e auto-switch fonti

function sourceCounts(tab = activeTab) {
  const nTouch = touchRows(tab).length;
  return {
    touch: tab.loading ? nTouch : Math.max(nTouch, tab.touchTotal || 0),
    storico: Math.max(tab.storico.total || 0, tab.storico.results.length),
    kb: Math.max(tab.kbS.total || 0, tab.kbS.results.length),
    faq: Math.max(tab.faqS.total || 0, tab.faqS.results.length),
  };
}

function autoPickSource(tab = activeTab) {
  if (!tab || !tab.pickPending || !isResultsView(tab) || tab.source === "faq" || tab.loading || tab.storico.loading || tab.kbS.loading) return;
  tab.pickPending = false;
  const c = sourceCounts(tab);
  if (c[tab.source]) return;
  // Auto-switch solo tra le fonti interrogate dalla barra principale (MAI FAQ!)
  const next = ["touch", "kb", "storico"].find((k) => c[k]);
  if (next && next !== tab.source) {
    tab.source = next;
    tab.cursor = -1;
    if (tab === activeTab) refreshSidebar();
    renderSearchTabs();
  }
}

// ---------------------------------------------------------------- centro servizi Area Riservata

let centrePromise = null;
function ensureCentre() {
  if (!ar) return Promise.resolve("");
  if (S.settings.arCentro) ar.setCentre(S.settings.arCentro);
  if (ar.state.idCenSer) return Promise.resolve(ar.state.idCenSer);
  if (S.caps.arCentro) { ar.setCentre(S.caps.arCentro); return Promise.resolve(ar.state.idCenSer); }
  if (!centrePromise) {
    centrePromise = ar.findCentre()
      .catch((e) => (log(`centro servizi: ${e.message}`), ""))
      .then((c) => {
        centrePromise = null;
        if (c) { S.caps.arCentro = c; kvSet("caps", S.caps); warmNames(); }
        return c;
      });
  }
  return centrePromise;
}

let namesWarmed = false;
async function warmNames() {
  if (namesWarmed || !storico || Object.keys(S.stLookups.operators).length >= 15) return;
  namesWarmed = true;
  try {
    const d = new Date(Date.now() - 45 * DAY);
    const p2 = (n) => String(n).padStart(2, "0");
    const res = await storico.search({ ...emptyStoricoFilters(), dateFrom: `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`, dateTo: "" }, { rows: 100 });
    harvestStorico(res.rows);
    renderAll();
  } catch (e) {
    log(`nomi dallo Storico: ${e.message}`);
  }
}

// ---------------------------------------------------------------- Knowledge Base (HD Touch — KBArticles)

function kbQuery(tab = activeTab) {
  const text = String(tab.filters.text || "").trim();
  const ref = kbCodeFrom(text);
  if (ref) return { text, filters: null, browseAll: false };
  // Un numero ticket puro (es. 11943797 o 9876543Z) non è una ricerca KB
  const tid = ticketIdFrom(text);
  if (tid) return hasKbFilter(tab.kbS.filters) || tab.kbS.browseAll ? { text: "", filters: { ...tab.kbS.filters }, browseAll: tab.kbS.browseAll } : null;
  const filters = tab.kbS.filters;
  if (!text && !hasKbFilter(filters) && !tab.kbS.browseAll) return null;
  return { text, filters: { ...filters }, browseAll: tab.kbS.browseAll };
}

const KB_RESULT_TTL = 2 * 60 * 1000;

async function runKb({ more = false, fresh = false, tab = activeTab, recordHistory = false } = {}) {
  if (!isLiveTab(tab)) return [];
  tab.kbDeferred = null;
  const st = tab.kbS;
  if (!kb) return [];
  const q = kbQuery(tab);
  if (!q) {
    tab.kbSeq++;
    if (tab.kbAbort) { try { tab.kbAbort.abort(); } catch { /* */ } tab.kbAbort = null; }
    Object.assign(st, { results: [], total: 0, page: 1, loading: false, error: null, key: "", notices: [] });
    return [];
  }
  if (recordHistory && !more) recordSearchHistoryFor("kb", tab);
  const wild = S.settings.autoWildcard !== false;
  const key = JSON.stringify([q, st.sort, wild]);
  if (!more && !fresh && key === st.key && !st.error && Date.now() - st.at < KB_RESULT_TTL) {
    st.results = sortUnifiedRows(st.results, "", "kb", tab);
    return st.results;
  }
  if (tab.kbAbort) { try { tab.kbAbort.abort(); } catch { /* */ } }
  const ac = new AbortController();
  tab.kbAbort = ac;
  const my = ++tab.kbSeq;
  const nextPage = more ? st.page + 1 : 1;
  // key/at azzerati: tornare alla ricerca precedente mentre questa è in corso non deve sembrare «in memoria»
  if (!more) Object.assign(st, { results: [], total: 0, page: 1, notices: [], key: "", at: 0 });
  Object.assign(st, { loading: true, error: null });
  renderIfActive(tab, "kb");
  try {
    const res = await kb.search({
      text: q.text,
      filters: q.filters,
      autoWildcard: wild,
      browseAll: q.browseAll,
      page: nextPage,
      limit: 100,
      sort: st.sort,
      signal: ac.signal,
    });
    if (my !== tab.kbSeq || ac.signal.aborted || !isLiveTab(tab)) return [];
    st.page = nextPage;
    const byId = new Map((more ? st.results : []).map((r) => [r.id, r]));
    for (const r of res.rows || []) if (!byId.has(r.id)) byId.set(r.id, r);
    st.results = sortUnifiedRows([...byId.values()], "", "kb", tab);
    st.total = Math.max(res.total || 0, st.results.length);
    if (res.partial) {
      // Una delle due ricerche (testo completo / titolo) non ha risposto: risultato parziale, non va tenuto in memoria
      const msg = res.partial === "title"
        ? "La ricerca nei titoli della Knowledge Base non ha risposto: mostro solo i risultati del testo completo. Premi ↻ per riprovare."
        : "La ricerca nel testo completo della Knowledge Base non ha risposto: mostro solo gli articoli trovati nel titolo. Premi ↻ per riprovare.";
      if (!st.notices.includes(msg)) st.notices.push(msg);
      st.key = "";
      st.at = 0;
    } else if (!more || st.key === key) {
      // «Mostra altri» dopo una prima pagina parziale non rende l'elenco completo: resta fuori dalla memoria
      st.key = key;
      st.at = Date.now();
    }
    archivedMap(st.results.map((r) => r.id))
      .then((m) => { if (mergeArchived(m)) renderIfActive(tab, "kb"); })
      .catch(() => {});
    return st.results;
  } catch (e) {
    if (e.name === "AbortError" || my !== tab.kbSeq || !isLiveTab(tab)) return [];
    log(`KB Touch: ${e.message}`);
    st.error = e;
    if (e instanceof AuthError) setConn(false);
    return [];
  } finally {
    if (my === tab.kbSeq && isLiveTab(tab)) {
      st.loading = false;
      autoPickSource(tab);
      renderIfActive(tab, "kb");
    }
  }
}

function kbChanged() {
  S.kbS.browseAll = false;
  refreshSidebar();
  runKb({ tab: activeTab, recordHistory: true });
  renderAll();
}

function kbSetFilter(key, val) {
  if (key && typeof key === "object") Object.assign(S.kbS.filters, key);
  else S.kbS.filters[key] = val;
  kbChanged();
}

function kbReset() {
  S.kbS.filters = emptyKbFilters();
  S.kbS.browseAll = false;
  kbChanged();
}

function kbBrowseAll() {
  S.kbS.browseAll = true;
  runKb({ fresh: true, tab: activeTab, recordHistory: true });
}

function describeKb() {
  const f = S.kbS.filters;
  const text = String(S.filters.text || "").trim();
  const day = (d) => d.split("-").reverse().join("/");
  const chips = [];
  const ref = kbCodeFrom(text);
  if (text && !ticketIdFrom(text)) {
    const sent = ref ? null : touchSentText(text);
    chips.push({ key: "text", label: ref ? `Articolo ${ref.code || "KB#" + ref.kbId}` : sent && sent !== text ? `Cercato come: ${sent}` : `Testo: “${text}”` });
  }
  if (ref) return chips;
  if (f.statuses.length) {
    const map = Object.fromEntries((kb ? kb.statuses : []).map((s) => [s.id, s.label]));
    chips.push({ key: "statuses", label: `Stato: ${f.statuses.map((id) => map[id] || id).join(", ")}` });
  }
  if (f.types.length) {
    const map = Object.fromEntries((kb ? kb.types : []).map((t) => [t.id, t.label]));
    chips.push({ key: "types", label: `Tipo: ${f.types.map((id) => map[id] || id).join(", ")}` });
  }
  if (f.hasAttachments) chips.push({ key: "hasAttachments", label: f.hasAttachments === "true" ? "Con allegati" : "Senza allegati" });
  if (f.products.length) chips.push({ key: "products", label: `Prodotto: ${f.products.map((x) => x.label || x.id).join(", ")}` });
  if (f.version.trim()) chips.push({ key: "version", label: `Versione: “${f.version.trim()}”` });
  if (f.topics.length) chips.push({ key: "topics", label: `Argomento: ${f.topics.map((x) => x.label || x.id).join(", ")}` });
  if (f.folders.length) chips.push({ key: "folders", label: `Cartella: ${f.folders.map((x) => x.label || x.id).join(", ")}` });
  if (f.title.trim()) chips.push({ key: "title", label: `Titolo: “${f.title.trim()}”` });
  if (f.code.trim()) chips.push({ key: "code", label: `Codice: ${f.code.trim()}` });
  if (f.languages.length) {
    const map = Object.fromEntries((kb ? kb.languages : []).map((l) => [l.id, l.label]));
    chips.push({ key: "languages", label: `Lingua: ${f.languages.map((id) => map[id] || id).join(", ")}` });
  }
  if (f.dateFrom || f.dateTo) chips.push({ key: "period", label: `Creato${f.dateFrom ? " dal " + day(f.dateFrom) : ""}${f.dateTo ? " al " + day(f.dateTo) : ""}` });
  return chips;
}

function clearKbKey(key) {
  if (key === "text") return clearFilterKey("text");
  if (key === "period") return kbSetFilter({ dateFrom: "", dateTo: "" });
  kbSetFilter(key, emptyKbFilters()[key]);
}

// ---------------------------------------------------------------- FAQ (HD Touch — ricerca dedicata!)

const FAQ_RESULT_TTL = 2 * 60 * 1000;

async function runFaq({ fresh = false, tab = activeTab, recordHistory = false } = {}) {
  if (!isLiveTab(tab)) return [];
  const st = tab.faqS;
  if (!faq) return [];
  const f = { ...st.filters };
  if (recordHistory && hasFaqFilter(f)) recordSearchHistoryFor("faq", tab);
  const key = JSON.stringify([f, st.sort]);
  if (!fresh && key === st.key && !st.error && Date.now() - st.at < FAQ_RESULT_TTL) {
    return st.results;
  }
  if (tab.faqAbort) { try { tab.faqAbort.abort(); } catch { /* */ } }
  const ac = new AbortController();
  tab.faqAbort = ac;
  const my = ++tab.faqSeq;
  // key/at azzerati: tornare alla ricerca precedente mentre questa è in corso non deve sembrare «in memoria»
  Object.assign(st, { loading: true, error: null, notices: [], loadedOnce: true, key: "", at: 0 });
  renderIfActive(tab, "faq");
  try {
    const res = await faq.search({ filters: f, sort: st.sort, limit: 200, force: fresh, signal: ac.signal });
    if (my !== tab.faqSeq || ac.signal.aborted || !isLiveTab(tab)) return [];
    st.results = res.rows || [];
    st.total = Math.max(res.total || 0, st.results.length);
    // Senza parole nella barra FAQ si legge una sola pagina: se il portale ne ha di più lo dico
    if (!String(f.query || "").trim() && (Number(res.total) || 0) > st.results.length) {
      const fmtN = (n) => Number(n || 0).toLocaleString("it-IT");
      st.notices.push(`Mostro le prime ${fmtN(st.results.length)} FAQ su ${fmtN(res.total)}: restringi i filtri per vedere le altre.`);
    }
    st.key = key;
    st.at = Date.now();
    archivedMap(st.results.map((r) => r.id))
      .then((m) => { if (mergeArchived(m)) renderIfActive(tab, "faq"); })
      .catch(() => {});
    return st.results;
  } catch (e) {
    if (e.name === "AbortError" || my !== tab.faqSeq || !isLiveTab(tab)) return [];
    log(`FAQ Touch: ${e.message}`);
    st.error = e;
    if (e instanceof AuthError) setConn(false);
    return [];
  } finally {
    if (my === tab.faqSeq && isLiveTab(tab)) {
      st.loading = false;
      renderIfActive(tab, "faq");
    }
  }
}

function faqChanged({ recordHistory = true } = {}) {
  refreshSidebar();
  syncSearchBoxes();
  runFaq({ tab: activeTab, recordHistory });
  renderAll();
}

function faqSetFilter(key, val) {
  if (key && typeof key === "object") Object.assign(S.faqS.filters, key);
  else S.faqS.filters[key] = val;
  faqChanged({ recordHistory: true });
}

function faqReset() {
  S.faqS.filters = emptyFaqFilters();
  activeTab.draftFaqQ = null;
  listFilters.faq = "";
  faqChanged({ recordHistory: false });
}

function describeFaq() {
  const f = S.faqS.filters;
  const day = (d) => d.split("-").reverse().join("/");
  const chips = [];
  if (f.query.trim()) chips.push({ key: "query", label: `Domanda + Risposta: “${f.query.trim()}”` });
  if (f.question.trim()) chips.push({ key: "question", label: `Domanda: “${f.question.trim()}”` });
  if (f.answer.trim()) chips.push({ key: "answer", label: `Risposta: “${f.answer.trim()}”` });
  if (f.code.trim()) chips.push({ key: "code", label: `Codice: ${f.code.trim()}` });
  if (f.statuses.length) {
    const map = Object.fromEntries((faq ? faq.statuses : []).map((s) => [s.id, s.label]));
    chips.push({ key: "statuses", label: `Stato: ${f.statuses.map((id) => map[id] || id).join(", ")}` });
  }
  if (f.folders.length) chips.push({ key: "folders", label: `Cartella: ${f.folders.map((x) => x.label || x.id).join(", ")}` });
  if (f.catalogItems.length) chips.push({ key: "catalogItems", label: `Catalogo: ${f.catalogItems.map((x) => x.label || x.id).join(", ")}` });
  if (String(f.importance ?? "").trim() !== "") chips.push({ key: "importance", label: `Importanza ≥ ${f.importance}` });
  if (f.dateFrom || f.dateTo) chips.push({ key: "period", label: `Creata${f.dateFrom ? " dal " + day(f.dateFrom) : ""}${f.dateTo ? " al " + day(f.dateTo) : ""}` });
  if (f.statusDateFrom) chips.push({ key: "statusDateFrom", label: `Cambio stato dal ${day(f.statusDateFrom)}` });
  return chips;
}

function clearFaqKey(key) {
  if (key === "query") return clearSearchBox("faq");
  if (key === "period") return faqSetFilter({ dateFrom: "", dateTo: "" });
  faqSetFilter(key, emptyFaqFilters()[key]);
}

// ---------------------------------------------------------------- Storico (Area Riservata)

function storicoQuery(tab = activeTab) {
  const text = String(tab.filters.text || "").trim();
  if (ticketIdFrom(text) && isLegacyTicketNumber(text)) return { ...emptyStoricoFilters(), dateTo: "", number: ticketNumber(ticketIdFrom(text)), fromBox: true };
  if (hasStoricoFilter(tab.storico.filters)) return { ...tab.storico.filters };
  return null;
}

const STORICO_RESULT_TTL = 2 * 60 * 1000;

async function runStorico({ more = false, fresh = false, tab = activeTab, recordHistory = false } = {}) {
  if (!isLiveTab(tab)) return [];
  const st = tab.storico;
  if (!storico) return [];
  const q = storicoQuery(tab);
  // Il centro servizi decide p_CentroServizi: fa parte della chiave, così cambiarlo non riusa i risultati dell'altro centro
  const key = q ? JSON.stringify([q, ctx.arCentre()]) : "";
  if (!q) {
    tab.storicoSeq++;
    Object.assign(st, { results: [], total: 0, error: null, key: "", at: 0, inflight: null, loading: false });
    return [];
  }
  if (recordHistory && !more) recordSearchHistoryFor("storico", tab);
  if (!more && !fresh && key === st.key && !st.error) {
    // La stessa ricerca è ancora in corso: aspetto quella (prima restituiva subito l'elenco vuoto)
    if (st.inflight) return st.inflight;
    if (Date.now() - (st.at || 0) < STORICO_RESULT_TTL) return st.results;
  }
  const my = ++tab.storicoSeq;
  if (!more) Object.assign(st, { results: [], total: 0, at: 0 });
  Object.assign(st, { loading: true, error: null, key });
  renderIfActive(tab, "storico");
  const p = (async () => {
    try {
      await ensureCentre();
      const res = await storico.search(q, { start: more ? st.results.length : 0, rows: Number(S.settings.pageSize) || 50, force: fresh });
      if (my !== tab.storicoSeq || !isLiveTab(tab)) return [];
      setArConn(true);
      const seen = new Set(more ? st.results.map((r) => r.ttCodice) : []);
      const fresh_ = res.rows.filter((r) => !seen.has(r.ttCodice));
      st.results = more ? [...st.results, ...fresh_] : fresh_;
      if (res.total >= 0) st.total = res.total;
      st.total = Math.max(st.total, st.results.length);
      st.at = Date.now();
      harvestStorico(res.rows);
      // Si ricorda solo il centro trovato dall'app: quello scritto a mano in Diagnostica resta nelle impostazioni
      if (ar && ar.state.idCenSer && !S.settings.arCentro && S.caps.arCentro !== ar.state.idCenSer) {
        S.caps.arCentro = ar.state.idCenSer;
        kvSet("caps", S.caps);
      }
      return st.results;
    } catch (e) {
      if (my !== tab.storicoSeq || !isLiveTab(tab)) return [];
      if (ar && ar.state.connected === false) setArConn(false);
      st.error = e;
      st.key = "";
      log("storico: " + e.message);
      return [];
    } finally {
      if (my === tab.storicoSeq) st.inflight = null;
      if (my === tab.storicoSeq && isLiveTab(tab)) {
        st.loading = false;
        autoPickSource(tab);
        renderIfActive(tab, "storico");
      }
    }
  })();
  st.inflight = more ? null : p;
  return p;
}

const ST_CLIENTS_MAX = 8000;
let stLookupsTimer = null;
function saveStLookupsSoon() {
  if (stLookupsTimer) return;
  stLookupsTimer = setTimeout(() => { stLookupsTimer = null; kvSet("stLookups", S.stLookups); }, 1500);
}
function harvestStorico(rows) {
  let changed = false;
  const L = S.stLookups;
  for (const r of rows) {
    if (r.ownerGroupId && r.ownerGroup && L.groups[r.ownerGroupId] !== r.ownerGroup) { L.groups[r.ownerGroupId] = r.ownerGroup; changed = true; }
    if (r.assignedId && r.assigned && L.operators[r.assignedId] !== r.assigned) { L.operators[r.assignedId] = r.assigned; changed = true; }
    if (r.customerCode && r.account && L.clients[r.customerCode] !== r.account && (r.customerCode in L.clients || Object.keys(L.clients).length < ST_CLIENTS_MAX)) { L.clients[r.customerCode] = r.account; changed = true; }
  }
  if (changed) saveStLookupsSoon();
  return changed;
}

async function storicoLookup(kind, q) {
  const words = tokens(q);
  const match = (label, id) => words.every((w) => tokens(label + " " + id).some((t) => t.includes(w)));
  const out = new Map();
  for (const [id, label] of Object.entries(S.stLookups[kind === "groups" ? "groups" : "operators"])) if (match(label, id)) out.set(id, { id, label });
  if (kind === "groups" && lookups) {
    try {
      for (const g of await lookups.search("groups", q)) {
        const m = /^G(\d+)/i.exec(String(g.id || ""));
        if (m && !out.has(m[1])) out.set(m[1], { id: m[1], label: g.label });
      }
    } catch { /* */ }
  }
  return [...out.values()].slice(0, 20);
}

function storicoChanged() { refreshSidebar(); runStorico({ tab: activeTab, recordHistory: true }); renderAll(); }
function storicoSetFilter(key, val) {
  if (key && typeof key === "object") Object.assign(S.storico.filters, key);
  else S.storico.filters[key] = val;
  storicoChanged();
}
function storicoReset() { S.storico.filters = emptyStoricoFilters(); storicoChanged(); }

function describeStorico() {
  const f = S.storico.filters;
  const q = storicoQuery();
  if (q && q.fromBox) return [{ key: "box", label: `Numero ${q.number}` }];
  const day = (d) => d.split("-").reverse().join("/");
  const chips = [];
  if (f.number) chips.push({ key: "number", label: `Numero ${f.number}` });
  if (f.dateFrom || f.dateTo) chips.push({ key: "dates", label: `${f.dateRef === "2" ? "Apertura" : "Aggiornamento"} ${f.dateFrom ? "dal " + day(f.dateFrom) : ""} ${f.dateTo ? "al " + day(f.dateTo) : ""}`.trim() });
  if (f.statoBase) chips.push({ key: "statoBase", label: f.statoBase === "A" ? "Stato: aperti" : "Stato: chiusi" });
  if (f.clientCode) chips.push({ key: "clientCode", label: `Cliente cod. ${f.clientCode}` });
  if (f.group) chips.push({ key: "group", label: `Gruppo: ${S.stLookups.groups[f.group] || f.groupLabel || f.group}` });
  if (f.operator && f.operator.id) chips.push({ key: "operator", label: `Operatore: ${f.operator.label || f.operator.id}` });
  return chips;
}

function clearStoricoKey(key) {
  if (key === "box") return clearFilterKey("text");
  const empty = emptyStoricoFilters();
  if (key === "dates") Object.assign(S.storico.filters, { dateFrom: "", dateTo: empty.dateTo });
  else if (key === "group") Object.assign(S.storico.filters, { group: "", groupLabel: "" });
  else S.storico.filters[key] = empty[key];
  storicoChanged();
}

// ---------------------------------------------------------------- navigazione (Left Rail + Workspace Header)

function pickSource(src) {
  activeTab.pickPending = false;
  const changed = S.source !== src;
  S.source = src;
  S.view = "results";
  S.cursor = -1;
  if (changed) renderSidebar(ctx);
  syncSearchBoxes();
  if (activeTab.resultsTextDirty) {
    activeTab.resultsTextDirty = false;
    search({ tab: activeTab });
  } else if (src === "kb" && activeTab.kbDeferred) {
    const def = activeTab.kbDeferred;
    activeTab.kbDeferred = null;
    runKb({ fresh: def.fresh, tab: activeTab, recordHistory: false });
  }
  // Prima visita alla scheda FAQ: carica automaticamente le FAQ di Touch (1 richiesta rapida)
  if (src === "faq" && !S.faqS.loadedOnce && S.connected !== false) {
    runFaq({ tab: activeTab });
  }
  renderAll();
}

function pickView(view) {
  activeTab.pickPending = false;
  const prev = S.view;
  S.view = view;
  S.cursor = -1;
  if (view === "results" && activeTab.resultsTextDirty) {
    activeTab.resultsTextDirty = false;
    search({ tab: activeTab });
  }
  if (view === "archive") runArchiveSearch(undefined, activeTab);
  if (prev !== view) refreshSidebar();
  renderAll();
}

function openFound(row, tab = activeTab) {
  if (!isLiveTab(tab)) return;
  const src = sourceOf(row);
  if (isResultsView(tab) && tab.source !== src) {
    tab.source = src;
    if (tab === activeTab) refreshSidebar();
  }
  openTicket(row.id, row, { tab });
}

const DATE_CHIP_KEYS = new Set(["dateFrom", "dateTo", "updFrom", "updTo", "period", "dates", "statusDateFrom"]);

function activeFilterCountFor(source = S.source) {
  const notDate = (c) => !DATE_CHIP_KEYS.has(c.key);
  if (source === "touch") return describeFilters({ ...S.filters, text: "" }).filter(notDate).length;
  if (source === "storico") return describeStorico().filter((c) => c.key !== "box" && notDate(c)).length;
  if (source === "kb") return describeKb().filter((c) => c.key !== "text" && notDate(c)).length;
  if (source === "faq") return describeFaq().filter((c) => c.key !== "query" && notDate(c)).length;
  return 0;
}

function renderNavRail() {
  const el = $("#navList");
  if (!el) return;
  clear(el);
  const c = sourceCounts();
  const busy = { touch: S.loading, storico: S.storico.loading, kb: S.kbS.loading, faq: S.faqS.loading };
  const fmtN = (n) => Number(n || 0).toLocaleString("it-IT");

  el.appendChild(h("div", { class: "nav-section-lbl" }, "Fonti"));
  for (const [key, meta] of Object.entries(SOURCES)) {
    const count = c[key];
    const showBadge = busy[key] || count > 0;
    el.appendChild(
      h("button", {
        type: "button",
        class: "nav-item" + (S.source === key ? " on" : ""),
        role: "tab",
        "aria-selected": S.source === key ? "true" : "false",
        title: meta.title,
        dataset: { source: key },
        onclick: () => pickSource(key),
      },
        icon(meta.ico),
        h("span", { class: "nav-lbl" }, meta.label),
        showBadge ? h("span", { class: "nav-n" }, busy[key] && !count ? "…" : fmtN(count)) : null),
    );
  }
}

function renderWorkspaceHeader() {
  const meta = SOURCES[S.source] || SOURCES.touch;
  const titleEl = $("#wsTitle");
  const subEl = $("#wsSubtitle");
  const ctaEl = $("#wsCta");
  const tabsEl = $("#wsTabs");
  if (!titleEl || !tabsEl) return;

  titleEl.textContent = meta.label;
  if (subEl) subEl.textContent = meta.subtitle;

  // Pulsanti azione in alto a destra
  clear(ctaEl);
  const saveBtn = (primary = false) =>
    h("button", { type: "button", class: primary ? "btn btn-primary" : "btn btn-subtle", onclick: saveSearchDialog, title: `Salva la ricerca corrente (${meta.label})` }, icon("save"), "Salva ricerca");

  if (S.source === "touch") {
    ctaEl.append(
      h("button", { type: "button", class: "btn btn-subtle", onclick: exportCsv, disabled: !S.total || S.job ? true : null, title: "Scarica in Excel (max 1000)" }, icon("download"), "Excel"),
      h("button", { type: "button", class: "btn btn-subtle", onclick: archiveResults, disabled: !S.total || S.job ? true : null, title: "Archivia i risultati in locale" }, icon("archive"), "Archivia"),
      saveBtn(true),
    );
  } else if (S.source === "storico") {
    ctaEl.append(saveBtn(true));
  } else if (S.source === "kb") {
    ctaEl.append(
      h("button", { type: "button", class: "btn btn-subtle", onclick: exportCsv, disabled: !S.kbS.results.length || S.job ? true : null }, icon("download"), "Excel"),
      saveBtn(false),
      h("button", { type: "button", class: "btn btn-primary", onclick: kbBrowseAll, title: "Mostra tutti gli articoli KB di HD Touch" }, icon("book"), "Sfoglia tutti"),
    );
  } else if (S.source === "faq") {
    ctaEl.append(
      h("button", { type: "button", class: "btn btn-subtle", onclick: exportCsv, disabled: !S.faqS.results.length || S.job ? true : null }, icon("download"), "Excel"),
      saveBtn(false),
      h("button", { type: "button", class: "btn btn-primary", onclick: () => { if (hasFaqFilter(S.faqS.filters)) faqReset(); else runFaq({ fresh: true }); }, title: "Carica tutte le FAQ di HD Touch" }, icon("reload"), hasFaqFilter(S.faqS.filters) ? "Mostra tutte" : "Aggiorna FAQ"),
    );
  }

  // Schede sottolineate (Risultati | Archivio locale | Preferiti | Recenti)
  clear(tabsEl);
  const counts = sourceCounts();
  const fmtN = (n) => Number(n || 0).toLocaleString("it-IT");
  const resCount = counts[S.source];
  const archFiltered = Boolean(String(S.filters.text || "").trim() || hasArchiveFilter(S.archiveFilters));
  const viewDefs = [
    ["results", "Risultati", resCount > 0 ? fmtN(resCount) : null],
    ["archive", "Archivio locale", S.archiveCount ? fmtN(archFiltered ? S.archiveHits.length : S.archiveCount) : null],
    ["favorites", "Preferiti", S.favorites.length ? fmtN(S.favorites.length) : null],
    ["recent", "Recenti", S.recent.length ? fmtN(S.recent.length) : null],
  ];
  for (const [vKey, vLabel, badge] of viewDefs) {
    tabsEl.appendChild(
      h("button", {
        type: "button",
        class: "ws-tab" + (S.view === vKey ? " on" : ""),
        role: "tab",
        "aria-selected": S.view === vKey ? "true" : "false",
        onclick: () => pickView(vKey),
      }, vLabel, badge != null ? h("span", { class: "tab-badge" }, badge) : null),
    );
  }

  // Barra ricerca: dedicata FAQ solo quando si è su FAQ → Risultati; in Archivio locale si usa sempre #q
  const showFaqSearch = S.source === "faq" && S.view === "results";
  const sf = $("#searchForm");
  const fsf = $("#faqSearchForm");
  if (sf) sf.hidden = showFaqSearch;
  if (fsf) fsf.hidden = !showFaqSearch;
  const qInp = $("#q");
  if (qInp) {
    qInp.placeholder = S.view === "archive"
      ? "Cerca nell'archivio locale (parole, -escludi, \"frase\")…  ( / )"
      : "Cerca ticket, codice KB o parole…  ( / )";
  }

  // Tasto Filtri
  const ft = $("#filterToggle");
  if (ft) {
    ft.classList.toggle("on", !!ui.showFilters);
    const nF = activeFilterCountFor();
    clear(ft);
    ft.appendChild(h("span", null, "Filtri"));
    if (nF) ft.appendChild(h("span", { class: "fbadge" }, String(nF)));
    ft.appendChild(icon("filter"));
  }
}

function renderActivityPanel() {
  const el = $("#activityCol");
  if (!el) return;
  clear(el);
  const list = S.recent.length ? S.recent.slice(0, 7) : S.favorites.slice(0, 7);
  const heading = S.recent.length || !S.favorites.length ? "Attività recente" : "Preferiti";
  const card = h("div", { class: "act-card" }, h("h2", null, heading));
  if (!list.length) {
    card.appendChild(h("div", { class: "act-empty" }, "I ticket, gli articoli Knowledge Base e le FAQ che apri compariranno qui per un accesso rapido."));
  } else {
    const items = h("div", { class: "act-list" });
    for (const x of list) {
      const r = reviveRow(x.row) || { id: x.id };
      const src = sourceOf(r);
      const sm = SOURCES[src] || SOURCES.touch;
      items.appendChild(
        h("button", {
          type: "button",
          class: `act-item src-${src}`,
          onclick: () => openTicket(r.id, r),
          oncontextmenu: (e) => { if (!e.shiftKey) openItemContextMenu(e, r); },
        },
          h("span", { class: "act-av", title: sm.label }, sm.short),
          h("span", { class: "act-body" },
            h("b", null, r.subject || numberOf(r)),
            h("span", { class: "act-meta" }, `${numberOf(r)} · ${fmtRelative(x.at) || sm.label}`))),
      );
    }
    card.appendChild(items);
    if (S.recent.length > 7) {
      card.appendChild(h("button", { type: "button", class: "btn btn-subtle act-more", onclick: () => pickView("recent") }, "Mostra tutto"));
    }
  }
  el.appendChild(card);
}

// ---------------------------------------------------------------- elenco risultati

function visibleItems() {
  if (S.view === "archive") return S.archiveHits.map((x) => ({ row: x.row, snippet: x.snippet, savedAt: x.savedAt }));
  if (S.view === "favorites") {
    const f = S.favFilters;
    return filterAnnotatedList(S.favorites, {
      query: f.query,
      tag: f.tag,
      onlyNotes: f.onlyNotes,
      source: f.source,
      includeAllAnnotated: f.includeAllAnnotated,
      annotations: S.annotations,
    }).map((x) => ({ row: x.row }));
  }
  if (S.view === "recent") return S.recent.map((x) => ({ row: reviveRow(x.row) || { id: x.id } }));
  if (S.source === "touch") return touchRows().map((row) => ({ row }));
  if (S.source === "storico") return S.storico.results.map((row) => ({ row }));
  if (S.source === "kb") return S.kbS.results.map((row) => ({ row }));
  if (S.source === "faq") return S.faqS.results.map((row) => ({ row }));
  return S.results.map((row) => ({ row }));
}

function metaEl(r) {
  let meta = [];
  if (r.source === "kb") {
    meta = [r.catalog, r.version && `v. ${r.version}`, r.topic, r.assigned].filter(Boolean);
  } else if (r.source === "faq") {
    const vis = r.visibleFrom || r.visibleTo ? `Valida${r.visibleFrom ? " dal " + fmtDate(r.visibleFrom) : ""}${r.visibleTo ? " al " + fmtDate(r.visibleTo) : ""}` : "";
    meta = [r.lang && r.lang !== "Default" ? r.lang : "", r.importance ? `Importanza ${r.importance}` : "", vis].filter(Boolean);
  } else {
    meta = [r.account, r.ownerGroup, r.assigned && `→ ${r.assigned}`].filter(Boolean);
  }
  return meta.length ? h("div", { class: "meta" }, meta.flatMap((m, k) => {
    const isPrim = k === 0 && ((r.source === "kb" && m === r.catalog) || (r.source !== "kb" && r.source !== "faq" && m === r.account));
    return [k ? h("span", { class: "sep" }, "·") : null, h("span", isPrim ? { class: "meta-primary", title: m } : { title: m }, m)];
  })) : null;
}

function itemEl(it, i) {
  const r = it.row;
  const src = sourceOf(r);
  const isKb = src === "kb";
  const isFaq = src === "faq";
  const fav = isFavorite(r.id);
  const seen = S.recent.some((x) => x.id === r.id);
  const arch = S.archived.get(r.id);
  const ann = S.annotations.get(r.id);

  const sortObj = S.view === "archive" ? S.archiveSort : isKb ? S.kbS.sort : isFaq ? S.faqS.sort : S.sort;
  const when =
    sortObj.key === "savedAt" && it.savedAt
      ? new Date(it.savedAt)
      : sortObj.key === "lastChange"
        ? r.lastChange || r.date
        : sortObj.key === "publishDate"
          ? r.publishDate || r.date
          : r.date;
  const snip = it.snippet || snippetOf(r, src);

  let statusPill = null;
  if (isKb) {
    const st = kbStatusInfo(r.statusId, r.statusText);
    statusPill = h("span", { class: `pill ${st.tone}` }, st.label);
  } else if (isFaq) {
    const st = faqStatusInfo(r.statusId, r.statusText, { byId: true });
    statusPill = h("span", { class: `pill ${st.tone}` }, st.label);
  } else if (r.statusId || r.statusText) {
    const st = statusInfo(r.statusId, r.statusText);
    statusPill = h("span", { class: `pill ${st.group}`, title: r.statusId || "" }, st.label);
  }

  const kbTypePill = isKb && r.typeText
    ? h("span", { class: r.typeText.toLowerCase().includes("error") ? "pill err" : "tag-mini" }, r.typeText)
    : null;

  const userTagPills = ann && ann.tags && ann.tags.length
    ? [
        ...ann.tags.slice(0, 3).map((tag) =>
          h("button", {
            type: "button",
            class: "user-tag-mini",
            title: `Etichetta personale «${tag}» (clicca per filtrare)`,
            onclick: (e) => { e.stopPropagation(); pickTag(tag); },
          }, icon("tag"), tag)),
        ann.tags.length > 3 ? h("span", { class: "tag-mini", title: ann.tags.slice(3).join(", ") }, `+${ann.tags.length - 3}`) : null,
      ]
    : null;

  return h("article", {
    class: `item src-${src}` + (r.id === S.current ? " sel" : "") + (seen ? " seen" : ""),
    tabindex: "0",
    dataset: { id: r.id, i: String(i), source: src },
    onclick: (e) => { if (e.ctrlKey || e.metaKey) return openInNewPage(r.id, r, { background: true }); S.cursor = i; openTicket(r.id, r); },
    onmousedown: (e) => { if (e.button === 1) e.preventDefault(); },
    onauxclick: (e) => { if (e.button === 1) { e.preventDefault(); openInNewPage(r.id, r, { background: true }); } },
    oncontextmenu: (e) => { if (!e.shiftKey) openItemContextMenu(e, r); },
  },
    h("div", { class: "item-top" },
      h("div", { class: "subj", title: r.subject || "" }, r.subject || "(senza oggetto)"),
      h("div", { class: "item-right" },
        h("span", { class: "when", title: when ? fmtDateTime(when) : "" }, isKb || isFaq ? fmtDate(when) : fmtRelative(when)),
        h("button", { class: "item-open", type: "button", title: "Apri in una nuova pagina (o Ctrl+clic)", "aria-label": "Apri in una nuova pagina", onclick: (e) => { e.stopPropagation(); openInNewPage(r.id, r); } }, icon("external")))),
    snip ? h("div", { class: "snip" }, snip) : null,
    ann && ann.note ? h("div", { class: "item-note", title: ann.note }, icon("note"), h("span", null, ann.note)) : null,
    h("div", { class: "item-foot" },
      statusPill,
      kbTypePill,
      h("span", { class: "code-pill", title: `${(SOURCES[src] || SOURCES.touch).title}: ${numberOf(r)}` }, numberOf(r)),
      !isResultsView() ? h("span", { class: `src-badge src-${src}` }, (SOURCES[src] || SOURCES.touch).label) : null,
      arch ? h("span", { class: "tag-mini", title: `Nell'archivio locale (${fmtDateTime(arch.savedAt)})` }, icon("archive")) : null,
      r.hasAttachments ? h("span", { class: "tag-mini", title: "Contiene allegati" }, icon("clip")) : null,
      fav ? h("span", { class: "star-on", title: "Preferito" }, icon("star")) : null,
      userTagPills,
      metaEl(r)));
}

function filterTextOf(row) {
  const r = row;
  const ann = S.annotations.get(r.id);
  const annParts = ann ? [ann.note, ...(ann.tags || [])] : [];
  if (r.source === "kb") return [numberOf(r), r.code, r.kbId, r.subject, r.problem, r.catalog, r.version, r.topic, r.typeText, r.statusText, r.assigned, ...annParts].filter(Boolean).join(" ");
  if (r.source === "faq") return [numberOf(r), r.code, r.faqId, r.subject, r.fullAnswer || r.problem, r.statusText, r.lang, ...annParts].filter(Boolean).join(" ");
  return [displayTicketNumber(r.id), ticketNumber(r.id), r.subject, r.problem, r.solution, r.fullText, r.account, r.customerCode, r.contact, r.ownerGroup, r.assigned, r.catalog, r.topic, statusInfo(r.statusId, r.statusText).label, ...annParts].filter(Boolean).join(" ");
}

// Testo di ogni riga già normalizzato per «Filtra nell'elenco corrente»: si rifà solo se il testo cambia
// (note, etichette o stato fanno parte del testo, quindi cambiarli lo ricalcola)
const FILTER_HAY = new WeakMap();
function filterHayOf(row) {
  const hay = filterTextOf(row);
  const hit = FILTER_HAY.get(row);
  if (hit && hit.hay === hay) return hit.p;
  const p = prepareHaystack(hay);
  FILTER_HAY.set(row, { hay, p });
  return p;
}

function filteredRows(rows, src = S.source, tab = activeTab) {
  const test = listFilter(tab.listFilters[src] || "");
  return test ? rows.filter((r) => test(filterHayOf(r))) : rows;
}

function applyListFilter() {
  const box = document.querySelector("#results .list-filter");
  if (!box) return;
  const test = isResultsView() ? listFilter(listFilters[S.source] || "") : null;
  const items = visibleItems();
  let shown = 0;
  for (const n of document.querySelectorAll("#results .list > .item")) {
    const it = items[Number(n.dataset.i)];
    const ok = !test || !!(it && test(filterHayOf(it.row)));
    n.hidden = !ok;
    if (ok) shown++;
  }
  const count = box.querySelector(".lf-count");
  if (count) count.textContent = test ? `${shown.toLocaleString("it-IT")} di ${items.length.toLocaleString("it-IT")}` : "";
  box.classList.toggle("on", !!test);
  const none = document.querySelector("#results .lf-none");
  if (none) none.hidden = !(test && !shown && items.length);
}
const applyListFilterSoon = debounce(applyListFilter, 120);

function listFilterBox() {
  const inp = h("input", { type: "search", value: listFilters[S.source] || "", placeholder: "Filtra nell'elenco corrente (es. parola, -escludi)…", "aria-label": "Filtra in elenco" });
  inp.addEventListener("input", () => { listFilters[S.source] = inp.value; applyListFilterSoon(); });
  inp.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && inp.value) { e.stopPropagation(); inp.value = ""; listFilters[S.source] = ""; applyListFilter(); }
    if (e.key === "Enter") { e.preventDefault(); applyListFilter(); }
  });
  return h("div", { class: "list-filter" }, icon("filter"), inp, h("span", { class: "lf-count" }));
}

function archiveFilterBar() {
  const f = S.archiveFilters;
  const isDoc = f.source === "kb" || f.source === "faq";
  const srcOpts = [
    ["", "Tutte le fonti"],
    ["touch", "HDA Touch"],
    ["storico", "Ricerca avanzata"],
    ["kb", "Knowledge Base"],
    ["faq", "FAQ"],
  ];
  const stOpts = isDoc
    ? [["", "Tutti gli stati"], ["pub", "Pubblicati"], ["int", "Interni"], ["draft", "Non pubbl."]]
    : [["", "Tutti gli stati"], ["open", "Aperti"], ["waiting", "In attesa"], ["closed", "Chiusi"]];
  const tags = collectAnnotationTags(S.annotations);
  const notesCount = [...S.annotations.values()].filter((a) => a && a.note).length;

  const row1 = h("div", { class: "lfb-row" },
    h("span", { class: "lfb-lbl" }, "Fonte"),
    h("div", { class: "seg" }, srcOpts.map(([k, lbl]) =>
      h("button", { type: "button", class: "preset" + (f.source === k ? " on" : ""), onclick: () => f.source !== k && archiveSetFilter("source", k) }, lbl))));

  const row2 = h("div", { class: "lfb-row" },
    h("span", { class: "lfb-lbl" }, "Stato"),
    h("div", { class: "seg" }, stOpts.map(([k, lbl]) =>
      h("button", { type: "button", class: "preset" + (f.statusGroup === k ? " on" : ""), onclick: () => f.statusGroup !== k && archiveSetFilter("statusGroup", k) }, lbl))),
    hasArchiveFilter(f)
      ? h("button", { type: "button", class: "linkbtn lfb-reset", onclick: archiveReset }, "Azzera filtri archivio")
      : null);

  let row3 = null;
  if (tags.length || notesCount || f.tag || f.onlyNotes) {
    row3 = h("div", { class: "lfb-row" },
      h("span", { class: "lfb-lbl" }, "Etichette"),
      h("div", { class: "seg" },
        h("button", { type: "button", class: "preset" + (!f.tag && !f.onlyNotes ? " on" : ""), onclick: () => archiveSetFilter({ tag: "", onlyNotes: false }) }, "Tutte"),
        tags.slice(0, 10).map((t) => {
          const on = f.tag && f.tag.toLowerCase() === t.tag.toLowerCase();
          return h("button", { type: "button", class: "preset user-tag-pill" + (on ? " on" : ""), onclick: () => archiveSetFilter("tag", on ? "" : t.tag) }, icon("tag"), t.tag);
        }),
        notesCount || f.onlyNotes
          ? h("button", { type: "button", class: "preset user-tag-pill" + (f.onlyNotes ? " on" : ""), onclick: () => archiveSetFilter("onlyNotes", !f.onlyNotes) }, icon("note"), "Solo con note")
          : null));
  }

  return h("div", { class: "local-filter-bar" }, row1, row2, row3);
}

const applyFavSearchSoon = debounce(() => renderAll(), 150);

function favoritesFilterBar() {
  const f = S.favFilters;
  const favIds = new Set(S.favorites.map((x) => x.id));
  const extraAnnotated = [...S.annotations.values()].filter((a) => a && !favIds.has(a.id)).length;
  const totalScope = S.favorites.length + (f.includeAllAnnotated ? extraAnnotated : 0);
  if (!totalScope && !extraAnnotated && !f.query && !f.tag && !f.onlyNotes && !f.source) return null;

  const scopePool = filterAnnotatedList(S.favorites, { includeAllAnnotated: f.includeAllAnnotated, annotations: S.annotations });
  const scopeAnns = scopePool.map((x) => S.annotations.get(x.id)).filter(Boolean);
  const tags = collectAnnotationTags(scopeAnns);
  const notesInScope = scopeAnns.filter((a) => a.note).length;
  const sourcesInScope = [...new Set(scopePool.map((x) => rowSourceOf(x.row, x.id)))];

  const inp = h("input", {
    type: "search",
    class: "fav-search-inp",
    value: f.query || "",
    placeholder: "Cerca per titolo, cliente, nota personale o etichetta (-escludi)…",
    "aria-label": "Cerca nei preferiti e nelle note personali",
  });
  inp.addEventListener("input", () => { f.query = inp.value; applyFavSearchSoon(); });
  inp.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && inp.value) { e.stopPropagation(); inp.value = ""; f.query = ""; applyFavSearchSoon.cancel(); renderAll(); }
    if (e.key === "Enter") { e.preventDefault(); applyFavSearchSoon.cancel(); renderAll(); }
  });

  const hasAnyFavFilter = Boolean(f.query || f.tag || f.onlyNotes || f.source);
  const resetFav = () => {
    Object.assign(S.favFilters, { query: "", tag: "", onlyNotes: false, source: "" });
    refreshSidebar();
    renderAll();
  };

  const rows = [
    h("div", { class: "list-filter fav-filter-input" + (f.query ? " on" : "") }, icon("search"), inp),
  ];

  if (extraAnnotated > 0) {
    rows.push(
      h("div", { class: "lfb-row" },
        h("span", { class: "lfb-lbl" }, "Mostra"),
        h("div", { class: "seg" },
          h("button", { type: "button", class: "preset" + (!f.includeAllAnnotated ? " on" : ""), onclick: () => { f.includeAllAnnotated = false; refreshSidebar(); renderAll(); } }, `Solo preferiti (${S.favorites.length})`),
          h("button", { type: "button", class: "preset" + (f.includeAllAnnotated ? " on" : ""), onclick: () => { f.includeAllAnnotated = true; refreshSidebar(); renderAll(); } }, `Preferiti + note/etichette (${S.favorites.length + extraAnnotated})`))),
    );
  }

  if (tags.length || notesInScope || f.tag || f.onlyNotes) {
    rows.push(
      h("div", { class: "lfb-row" },
        h("span", { class: "lfb-lbl" }, "Etichette"),
        h("div", { class: "seg" },
          h("button", { type: "button", class: "preset" + (!f.tag && !f.onlyNotes ? " on" : ""), onclick: () => { f.tag = ""; f.onlyNotes = false; refreshSidebar(); renderAll(); } }, "Tutte"),
          tags.map((t) => {
            const on = f.tag && f.tag.toLowerCase() === t.tag.toLowerCase();
            return h("button", { type: "button", class: "preset user-tag-pill" + (on ? " on" : ""), onclick: () => { f.tag = on ? "" : t.tag; refreshSidebar(); renderAll(); } }, icon("tag"), h("span", null, t.tag), h("span", { class: "tag-n" }, String(t.count)));
          }),
          notesInScope || f.onlyNotes
            ? h("button", { type: "button", class: "preset user-tag-pill" + (f.onlyNotes ? " on" : ""), onclick: () => { f.onlyNotes = !f.onlyNotes; refreshSidebar(); renderAll(); } }, icon("note"), h("span", null, "Con note"), h("span", { class: "tag-n" }, String(notesInScope)))
            : null)),
    );
  }

  if (sourcesInScope.length > 1 || f.source) {
    rows.push(
      h("div", { class: "lfb-row" },
        h("span", { class: "lfb-lbl" }, "Fonte"),
        h("div", { class: "seg" },
          h("button", { type: "button", class: "preset" + (!f.source ? " on" : ""), onclick: () => { f.source = ""; renderAll(); } }, "Tutte"),
          Object.entries(SOURCES)
            .filter(([k]) => sourcesInScope.includes(k) || f.source === k)
            .map(([k, meta]) => h("button", { type: "button", class: "preset" + (f.source === k ? " on" : ""), onclick: () => { f.source = f.source === k ? "" : k; renderAll(); } }, meta.label))),
        hasAnyFavFilter ? h("button", { type: "button", class: "linkbtn lfb-reset", onclick: resetFav }, "Azzera filtri") : null),
    );
  } else if (hasAnyFavFilter) {
    rows.push(h("div", { class: "lfb-row" }, h("button", { type: "button", class: "linkbtn", onclick: resetFav }, "Azzera filtri")));
  }

  return h("div", { class: "local-filter-bar" }, rows);
}

function renderAll() {
  // disegno immediato e completo (azioni dell'utente): annulla quello in coda, che sarebbe un doppione
  if (renderFrame) { cancelAnimationFrame(renderFrame); renderFrame = 0; }
  renderLevel = 0;
  renderAllNow();
}

function renderAllNow() {
  renderSearchTabs();
  renderNavRail();
  renderWorkspaceHeader();
  renderHistoryBtn();
  renderDateBar(ctx);
  renderResults();
  renderActivityPanel();
}

function renderResults() {
  const el = $("#results");
  if (!el) return;
  listShown = { tab: activeTab, source: S.source, view: S.view };
  const top = el.scrollTop;
  const ae = document.activeElement;
  const typingFilter = ae && ae.closest && ae.closest("#results .list-filter:not(.fav-filter-input)") ? [ae.selectionStart, ae.selectionEnd] : null;
  const typingFavFilter = ae && ae.classList && ae.classList.contains("fav-search-inp") ? [ae.selectionStart, ae.selectionEnd] : null;
  // scheda dell'elenco col fuoco (navigazione da tastiera): dopo la ricostruzione lo riceve di nuovo,
  // altrimenti l'aggiornamento dopo l'apertura (es. icona «in archivio») lo sposterebbe sul body
  const focusedItem = ae && ae.classList && ae.classList.contains("item") && el.contains(ae) ? { id: ae.dataset.id, source: ae.dataset.source } : null;
  clear(el);

  const fmtN = (n) => Number(n || 0).toLocaleString("it-IT");
  const onRes = isResultsView();
  const src = S.source;
  const items = visibleItems();
  const counts = sourceCounts();
  const st = S.storico;
  const kbS = S.kbS;
  const faqS = S.faqS;

  const unitOf = (n) => {
    const one = Number(n) === 1;
    if (src === "kb") return one ? "articolo" : "articoli";
    if (src === "faq") return "FAQ";
    return "ticket";
  };
  const busy = onRes && (src === "storico" ? st.loading : src === "kb" ? kbS.loading : src === "faq" ? faqS.loading : S.loading);
  const total = onRes ? counts[src] : items.length;
  const what = {
    archive: "nell'archivio",
    favorites: S.favFilters.includeAllAnnotated ? "preferiti / annotati" : "preferiti",
    recent: "recenti",
  }[S.view];
  const asked = src === "touch" ? !isUnconstrained(S.filters) : src === "storico" ? !!storicoQuery() : src === "kb" ? !!kbQuery() : true;

  const countText = onRes
    ? (busy && !items.length ? "Ricerca in corso…" : busy ? `${fmtN(items.length)} ${unitOf(items.length)} finora…` : !asked && !items.length ? "Nessuna ricerca attiva" : `${fmtN(total)} ${unitOf(total)}`)
    : `${fmtN(items.length)} ${what}`;

  // Selettore ordinamento + pulsante "Imposta predefinito"
  let sortControls = null;
  const makeDefaultBtn = (scope, curSort) => {
    const defSort = getDefaultSort(scope);
    const isDef = sameSort(curSort, defSort, scope);
    return h("button", {
      type: "button",
      class: "btn btn-small btn-subtle sort-def-btn " + (isDef ? "is-def" : "is-dirty"),
      title: isDef
        ? `Ordine predefinito attivo (${formatSortLabel(defSort, scope)}). Cambia l'ordine dal menu per sceglierne un altro.`
        : `Salva «${formatSortLabel(curSort, scope)}» come ordine predefinito all'avvio e nelle nuove schede`,
      onclick: async () => {
        if (isDef) {
          toast(`Ordine predefinito già attivo: ${formatSortLabel(defSort, scope)}`, "info", 2400);
          return;
        }
        const saved = await setDefaultSort(scope, curSort, { applyToActive: false });
        toast(`Ordine predefinito salvato: ${formatSortLabel(saved, scope)}`, "ok", 2200);
      },
    }, icon(isDef ? "check" : "pin"), isDef ? "Predefinito" : "Imposta predefinito");
  };
  if (onRes && src !== "storico") {
    const map = src === "kb" ? KB_SORTS : src === "faq" ? FAQ_SORTS : SORTS;
    const curSort = src === "kb" ? kbS.sort : src === "faq" ? faqS.sort : S.sort;
    const onSortChange = () => {
      if (src === "kb") runKb({ fresh: false, recordHistory: false });
      else if (src === "faq") runFaq({ fresh: false, recordHistory: false });
      else search({ recordHistory: false });
    };
    const sortSel = h("select", { class: "input", title: "Ordina per", onchange: (e) => {
      curSort.key = e.target.value;
      if (curSort.key === "relevance") curSort.dir = "DESC";
      onSortChange();
    } },
      Object.entries(map).map(([k, s]) => h("option", { value: k, selected: curSort.key === k ? true : null }, s.label)));
    const dirBtn = curSort.key === "relevance"
      ? null
      : h("button", { class: "btn btn-small btn-subtle", title: "Inverti ordine", onclick: () => { curSort.dir = curSort.dir === "DESC" ? "ASC" : "DESC"; onSortChange(); } },
          icon("sort"), curSort.dir === "DESC" ? "Decrescente" : "Crescente");
    sortControls = [sortSel, dirBtn, makeDefaultBtn(src, curSort)];
  } else if (S.view === "archive") {
    const curSort = S.archiveSort;
    const hasQuery = searchTerms(S.filters.text).length > 0;
    const sortSel = h("select", { class: "input", title: "Ordina archivio per", onchange: (e) => { curSort.key = e.target.value; runArchiveSearch(); } },
      Object.entries(ARCHIVE_SORTS).map(([k, s]) => h("option", { value: k, selected: curSort.key === k ? true : null }, s.label)));
    const dirBtn = curSort.key === "relevance" && hasQuery
      ? null
      : h("button", { class: "btn btn-small btn-subtle", title: "Inverti ordine", onclick: () => { curSort.dir = curSort.dir === "DESC" ? "ASC" : "DESC"; runArchiveSearch(); } },
          icon("sort"), curSort.dir === "DESC" ? "Decrescente" : "Crescente");
    sortControls = [sortSel, dirBtn, makeDefaultBtn("archive", curSort)];
  }

  const refreshBtn = onRes
    ? h("button", {
        class: "btn btn-small btn-icon btn-subtle",
        title: "Aggiorna (rifà la ricerca sul portale)",
        onclick: () => (src === "storico" ? runStorico({ fresh: true }) : src === "kb" ? runKb({ fresh: true }) : src === "faq" ? runFaq({ fresh: true }) : search({ fresh: true, recordHistory: false })),
      }, icon("reload"))
    : null;

  el.appendChild(
    h("div", { class: "res-toolbar" },
      h("div", { class: "res-count" }, countText, onRes && !busy && items.length && total > items.length ? h("small", null, ` · mostrati ${fmtN(items.length)}`) : null),
      sortControls,
      onRes && src === "storico" ? h("span", { class: "hint" }, "dal più recente") : null,
      refreshBtn),
  );

  if (onRes && (items.length > 5 || listFilters[src])) el.appendChild(listFilterBox());
  if (S.view === "archive" && S.archiveCount > 0) el.appendChild(archiveFilterBar());
  if (S.view === "favorites") {
    const favBar = favoritesFilterBar();
    if (favBar) el.appendChild(favBar);
  }

  // Chip dei filtri attivi
  if (onRes) {
    const chips = src === "storico" ? describeStorico() : src === "kb" ? describeKb() : src === "faq" ? describeFaq() : describeFilters(S.filters);
    if (src === "touch") {
      const sent = touchSentText(S.filters.text);
      const chip = chips.find((c) => c.key === "text");
      if (chip && sent && sent !== String(S.filters.text || "").trim()) chip.label = `Cercato come: ${sent}`;
    }
    if (chips.length) {
      const drop = src === "storico" ? clearStoricoKey : src === "kb" ? clearKbKey : src === "faq" ? clearFaqKey : clearFilterKey;
      const clearAll = src === "storico"
        ? storicoReset
        : src === "kb"
          ? () => { kbReset(); if (S.filters.text) clearFilterKey("text"); }
          : src === "faq"
            ? faqReset
            : resetFilters;
      el.appendChild(
        h("div", { class: "chips" },
          chips.map((c) => h("span", { class: "chip", title: c.label }, h("span", null, c.label), h("button", { title: "Rimuovi filtro", onclick: () => drop(c.key) }, "×"))),
          chips.length > 1 ? h("button", { class: "linkbtn", onclick: clearAll }, "Azzera tutto") : null),
      );
    }
  }

  // Avvisi, lavori, errori
  if (S.job) el.appendChild(jobBox());
  const noticeEl = (n) =>
    n && typeof n === "object" && n.text
      ? h("div", { class: "notice with-action" }, h("span", null, n.text), n.action ? h("button", { class: "btn btn-small", onclick: n.action }, n.actionLabel || "Riprova") : null)
      : h("div", { class: "notice" }, n);

  if (onRes && src === "kb") {
    for (const n of kbS.notices) el.appendChild(noticeEl(n));
    if (kbS.error) {
      const auth = kbS.error instanceof AuthError;
      el.appendChild(h("div", { class: "err-box" }, "Ricerca Knowledge Base non riuscita: " + kbS.error.message,
        h("div", { style: { display: "flex", gap: "8px" } },
          auth ? h("button", { class: "btn", onclick: openTouchHome }, icon("external"), "Apri HDA TOUCH") : null,
          h("button", { class: "btn", onclick: () => runKb({ fresh: true }) }, "Riprova"))));
    }
  }
  if (onRes && src === "faq") {
    for (const n of faqS.notices) el.appendChild(noticeEl(n));
    if (faqS.error) {
      const auth = faqS.error instanceof AuthError;
      el.appendChild(h("div", { class: "err-box" }, "Caricamento FAQ non riuscito: " + faqS.error.message,
        h("div", { style: { display: "flex", gap: "8px" } },
          auth ? h("button", { class: "btn", onclick: openTouchHome }, icon("external"), "Apri HDA TOUCH") : null,
          h("button", { class: "btn", onclick: () => runFaq({ fresh: true }) }, "Riprova"))));
    }
  }
  if (onRes && src === "touch") {
    const scanNote = touchScanNotice(fmtN);
    if (scanNote) el.appendChild(noticeEl(scanNote));
    for (const n of S.notices) el.appendChild(noticeEl(n));
    if (S.error) {
      const auth = S.error instanceof AuthError;
      el.appendChild(h("div", { class: "err-box" },
        auth ? (S.error.message || "Sessione HDA TOUCH non attiva. Apri Touch, accedi e riprova.") : "La ricerca non è riuscita: " + S.error.message,
        h("div", { style: { display: "flex", gap: "8px" } },
          auth ? h("button", { class: "btn", onclick: openTouchHome }, icon("external"), "Apri HDA TOUCH") : null,
          h("button", { class: "btn", onclick: () => search({ fresh: true }) }, "Riprova"))));
    }
  }
  if (onRes && src === "storico") {
    const text = String(S.filters.text || "").trim();
    if (text && !ticketIdFrom(text) && !storicoQuery()) {
      el.appendChild(noticeEl(`In Ricerca avanzata non si può cercare per parole («${text}»): scrivi un numero ticket, scegli un periodo qui sopra oppure usa i filtri a sinistra.`));
    }
    if (st.error) {
      el.appendChild(h("div", { class: "err-box" }, st.error.message,
        h("div", { style: { display: "flex", gap: "8px" } },
          h("button", { class: "btn", onclick: () => openArHome() }, icon("external"), "Apri Area Riservata"),
          h("button", { class: "btn", onclick: () => runStorico({ fresh: true }) }, "Riprova"))));
    }
  }
  if (S.view === "archive") {
    el.appendChild(h("div", { class: "notice" },
      S.archiveCount
        ? `Archivio locale: ${fmtN(S.archiveCount)} elementi salvati sul browser. Supporta singolare/plurale, "frasi", -esclusione, filtri per fonte/stato/periodo ed etichette personali.`
        : "L'archivio locale è vuoto. Ogni ticket, articolo KB o FAQ che apri viene salvato qui automaticamente."));
  }

  // Lista card
  const list = h("div", { class: "list" });
  items.forEach((it, i) => list.appendChild(itemEl(it, i)));

  const hasError = onRes && ((src === "touch" && S.error) || (src === "storico" && st.error) || (src === "kb" && kbS.error) || (src === "faq" && faqS.error));
  if (!items.length && !busy && !hasError) {
    let heading = "";
    let desc = "";
    let cta = null;
    if (!onRes) {
      if (S.view === "archive") {
        const filtered = Boolean(String(S.filters.text || "").trim() || hasArchiveFilter(S.archiveFilters));
        heading = !S.archiveCount ? "Archivio locale vuoto" : filtered ? "Nessun elemento nell'archivio corrisponde ai filtri" : "Nessun elemento trovato";
        desc = !S.archiveCount
          ? "Apri un ticket, un articolo KB o una FAQ (oppure usa «Archivia») per salvarlo sul browser."
          : "Prova a rimuovere qualche filtro o a modificare le parole cercate.";
        if (hasArchiveFilter(S.archiveFilters)) cta = h("button", { type: "button", class: "btn", onclick: archiveReset }, "Azzera filtri archivio");
      } else if (S.view === "favorites") {
        const filtered = Boolean(S.favFilters.query || S.favFilters.tag || S.favFilters.onlyNotes || S.favFilters.source);
        heading = filtered ? "Nessun elemento corrisponde ai filtri" : "Nessun preferito";
        desc = filtered
          ? "Prova a togliere un'etichetta o a modificare la ricerca."
          : "Apri un ticket, un articolo KB o una FAQ e clicca la stella (o aggiungi un'etichetta locale) per ritrovarlo qui.";
        if (filtered) cta = h("button", { type: "button", class: "btn", onclick: () => { Object.assign(S.favFilters, { query: "", tag: "", onlyNotes: false, source: "" }); refreshSidebar(); renderAll(); } }, "Azzera filtri");
      } else {
        heading = "Nessun elemento aperto di recente";
      }
    } else if (src === "touch") {
      heading = isUnconstrained(S.filters) ? "Cerca in HDA Touch" : "Nessun ticket trovato";
      desc = isUnconstrained(S.filters)
        ? "Scrivi parole o un numero ticket nella barra in alto, scegli un periodo qui sopra oppure un filtro a sinistra."
        : "Prova a rimuovere qualche filtro o a modificare le parole cercate.";
    } else if (src === "storico") {
      heading = storicoQuery() ? "Nessun ticket trovato in Ricerca avanzata" : "Ricerca avanzata (Area Riservata)";
      desc = storicoQuery() ? "Prova ad allargare il periodo qui sopra o a cambiare i filtri." : "Scrivi un numero ticket in alto, scegli un periodo qui sopra oppure un cliente o un gruppo a sinistra.";
    } else if (src === "kb") {
      heading = kbQuery() ? "Nessun articolo Knowledge Base trovato" : "Knowledge Base di HDA Touch";
      desc = kbQuery()
        ? "Prova con altre parole oppure togli un filtro (periodo qui sopra, stato, prodotto o argomento a sinistra)."
        : "Scrivi parole o un codice (es. KB25631HR) nella barra in alto, usa i filtri di HD Touch, oppure sfoglia tutti gli articoli.";
      if (!kbQuery()) cta = h("button", { type: "button", class: "btn btn-primary", onclick: kbBrowseAll }, icon("book"), "Sfoglia tutti gli articoli KB");
    } else if (src === "faq") {
      heading = hasFaqFilter(faqS.filters) ? "Nessuna FAQ trovata" : "FAQ di HDA Touch";
      desc = hasFaqFilter(faqS.filters)
        ? "Prova a cambiare le parole nella barra FAQ o a rimuovere uno dei filtri."
        : "Usa la barra in alto per cercare insieme in Domanda e Risposta (con varianti e attinenza), oppure usa i filtri.";
      if (hasFaqFilter(faqS.filters)) cta = h("button", { type: "button", class: "btn", onclick: faqReset }, "Azzera filtri FAQ");
      else if (!faqS.loadedOnce) cta = h("button", { type: "button", class: "btn btn-primary", onclick: () => runFaq({ fresh: true }) }, "Carica le FAQ");
    }
    list.appendChild(h("div", { class: "empty-state" }, h("h3", null, heading), desc ? h("p", null, desc) : null, cta));
  }

  if (onRes && items.length) {
    list.appendChild(h("div", { class: "empty-state lf-none", hidden: true }, h("h3", null, "Nessun risultato corrisponde al filtro in elenco"), h("p", null, "Modifica o svuota la casella «Filtra nell'elenco corrente».")));
  }

  if (busy) {
    const still = src === "touch" && S.pending && S.pending.size ? [...S.pending].join(", ") : "";
    const msg = src === "storico"
      ? (items.length ? "Carico altri…" : "Cerco in Ricerca avanzata…")
      : src === "kb"
        ? "Cerco negli articoli Knowledge Base di HDA Touch…"
        : src === "faq"
          ? "Cerco nelle FAQ di HDA Touch…"
          : still
            ? (S.results.length ? `Sto ancora cercando in: ${still}…` : `Cerco in: ${still}…`)
            : S.results.length ? "Carico altri…" : "Cerco i ticket…";
    list.appendChild(h("div", { class: "loading" }, h("span", { class: "spinner" }), msg));
  }

  if (onRes && src === "touch" && !S.loading && items.length < counts.touch)
    list.appendChild(h("button", { class: "btn more", onclick: () => search({ more: true }) }, `Mostra altri (${fmtN(counts.touch - items.length)} rimanenti)`));
  if (onRes && src === "storico" && !st.loading && items.length && items.length < counts.storico)
    list.appendChild(h("button", { class: "btn more", onclick: () => runStorico({ more: true }) }, `Mostra altri (${fmtN(counts.storico - items.length)} rimanenti)`));
  if (onRes && src === "kb" && !kbS.loading && items.length && items.length < counts.kb)
    list.appendChild(h("button", { class: "btn more", onclick: () => runKb({ more: true }) }, `Mostra altri (${fmtN(counts.kb - items.length)} rimanenti)`));

  el.appendChild(list);

  // Evidenziazione parole cercate
  const qStr = onRes ? rankQueryFor(src) : S.view === "favorites" ? S.favFilters.query : S.filters.text;
  const words = tokens(qStr);
  if (onRes && src !== "storico" && words.length && !(src !== "faq" && ticketIdFrom(S.filters.text))) {
    highlight(list, highlightPatterns(qStr));
  } else if ((S.view === "archive" || S.view === "favorites") && words.length) {
    highlight(list, highlightPatterns(qStr));
  }
  applyListFilter();
  if (typingFilter) {
    const inp = el.querySelector(".list-filter:not(.fav-filter-input) input");
    if (inp) {
      inp.focus();
      try { inp.setSelectionRange(typingFilter[0], typingFilter[1]); } catch { /* */ }
    }
  } else if (typingFavFilter) {
    const inp = el.querySelector(".fav-search-inp");
    if (inp) {
      inp.focus();
      try { inp.setSelectionRange(typingFavFilter[0], typingFavFilter[1]); } catch { /* */ }
    }
  } else if (focusedItem) {
    const it = [...el.querySelectorAll(".item")].find((n) => n.dataset.id === focusedItem.id && n.dataset.source === focusedItem.source && !n.hidden);
    if (it) it.focus({ preventScroll: true });
  }
  el.scrollTop = top;
}

function clearFilterKey(key) {
  if (key === "text") return clearSearchBox("main");
  const empty = emptyFilters();
  if (key in empty) S.filters[key] = empty[key];
  filtersChanged(true);
}

function toggleFilters() {
  ui.showFilters = !ui.showFilters;
  $("#layout").classList.toggle("nofilters", !ui.showFilters);
  saveUi();
  renderWorkspaceHeader();
}

// ---------------------------------------------------------------- lettura (Ticket / KB / FAQ)

function applyCachedOperatorGroups(full) {
  if (!full || !Array.isArray(full.timeline) || !lookups || typeof lookups.userGroupLabel !== "function") return [];
  const missing = [];
  const seen = new Set();
  for (const e of full.timeline) {
    if (!e || e.role !== "operator" || e.group || !e.userId) continue;
    const lbl = lookups.userGroupLabel(e.userId);
    if (lbl) {
      e.group = lbl;
    } else if (!seen.has(e.userId) && !/^#|^CP$|^G\d/i.test(e.userId)) {
      seen.add(e.userId);
      missing.push(e.userId);
    }
  }
  return missing;
}

/**
 * Lettura completa di un elemento per il lettore (ticket di Touch, Ricerca avanzata, articolo KB, FAQ): la stessa
 * per openTicket e per la lettura anticipata di «Nuova pagina». Ricerca avanzata non ha `signal`.
 */
function loadDocFor(id, row, signal) {
  // Eventuali righe salvate in precedenza con source "ar" vengono lette da HDA Touch (con fallback sull'archivio locale)
  const loadRow = row && row.source === "ar" ? null : row;
  const isKb = (row && row.source === "kb") || (!row && isKbId(id));
  const isFaq = (row && row.source === "faq") || (!row && isFaqId(id));
  return row && row.source === "storico"
    ? storico.loadTicket(id, { row })
    : isKb
      ? kb.loadDoc(id, { row, signal })
      : isFaq
        ? faq.loadDoc(id, { row, signal })
        : loadTicket(hda, id, { row: loadRow, rowReader, conditionsFor: conditionsForId, caps: S.caps, log, signal });
}

// «Nuova pagina»: lettura del documento partita all'avvio, prima di connessione e calibrazione (vedi init)
let soloPrefetch = null;

async function openTicket(id, row, { force = false, tab = activeTab } = {}) {
  if (!isLiveTab(tab)) return;
  if (!row && id) {
    const want = String(id).trim();
    row =
      tab.results.find((r) => r.id === want) ||
      tab.kbS.results.find((r) => r.id === want) ||
      tab.faqS.results.find((r) => r.id === want) ||
      (ticketIdFrom(want) ? pickExactTicket(tab.results, want, { allowSingle: false }) : null) ||
      tab.storico.results.find((r) => r.id === want) ||
      reviveRow((S.favorites.find((x) => x.id === want) || {}).row) ||
      reviveRow((S.annotations.get(want) || {}).row) ||
      null;
  }
  id = row && row.id ? String(row.id) : isKbId(id) || isFaqId(id) ? String(id).toUpperCase() : ticketIdFrom(id) || String(id || "").trim();
  if (!id) return;
  if (!force && tab.current === id && (tab !== activeTab || !$("#reader").hidden)) return;
  // La lettura anticipata di «Nuova pagina» è proprio questa: la uso (una volta sola) invece di rifare le richieste
  const pre = soloPrefetch && soloPrefetch.id === id && soloPrefetch.row === row ? soloPrefetch : null;
  if (pre) soloPrefetch = null;
  // La lettura precedente di questa scheda non serve più (il suo risultato verrebbe scartato): la annullo
  if (tab.openAbort && (!pre || tab.openAbort !== pre.ac)) tab.openAbort.abort();
  const oac = pre ? pre.ac : new AbortController();
  tab.openAbort = oac;
  const my = ++tab.openSeq;
  tab.current = id;
  tab.currentDoc = null;
  tab.currentMeta = null;
  tab.currentError = null;
  if (tab === activeTab) {
    $("#layout").classList.add("reading");
    for (const n of document.querySelectorAll("#results .item")) n.classList.toggle("sel", n.dataset.id === id);
    ui.readerSearch = "";
    renderReaderLoading(ctx, id, row);
  }
  renderSearchTabs();
  try {
    const full = pre ? await pre.promise : await loadDocFor(id, row, oac.signal);

    if (full.source === "storico") {
      setArConn(true);
    }
    kvSet("caps", S.caps);
    if (my !== tab.openSeq || !isLiveTab(tab)) return;
    if (!full.row && !full.ticket && !full.items.length && !(full.timeline && full.timeline.length)) {
      throw new Error("elemento non trovato o non visibile con il tuo utente");
    }
    tab.current = full.id || id;
    tab.currentDoc = full;
    tab.currentMeta = {};
    tab.currentError = null;
    const isTouchTicket = full.source !== "storico" && full.source !== "kb" && full.source !== "faq";
    const missingOpIds = isTouchTicket ? applyCachedOperatorGroups(full) : [];
    addRecent(full.id, full.row);
    if (S.settings.archiveOnRead) {
      saveTicket(full)
        .then(async () => {
          S.archived.set(full.id, { savedAt: Date.now(), lastChange: full.row && full.row.lastChange ? +full.row.lastChange : null });
          await refreshArchiveCount();
          // icona «in archivio» sulla scheda del ticket e conteggio «Archivio locale» subito aggiornati
          if (tab === activeTab) renderIfActive(tab);
        })
        .catch((e) => log("archivio: " + e.message));
    }
    if (tab === activeTab) {
      for (const n of document.querySelectorAll("#results .item")) {
        if (n.dataset.id === id || n.dataset.id === full.id) n.classList.add("seen");
      }
      renderReader(ctx, full);
      renderActivityPanel();
      soloTitle(full.row);
    }
    renderSearchTabs();
    if (missingOpIds.length && lookups && typeof lookups.resolveUserGroups === "function") {
      lookups.resolveUserGroups(missingOpIds)
        .then((resolved) => {
          if (!resolved) return;
          let changed = 0;
          for (const e of full.timeline || []) {
            if (e && e.role === "operator" && !e.group && e.userId && resolved[e.userId]) {
              e.group = resolved[e.userId];
              changed++;
            }
          }
          for (const it of full.items || []) {
            if (it && it.role === "operator" && !it.group && it.userId && resolved[it.userId]) {
              it.group = resolved[it.userId];
            }
          }
          if (!changed) return;
          if (S.settings.archiveOnRead) saveTicket(full).catch(() => {});
          if (tab === activeTab && my === tab.openSeq && tab.current === full.id && !$("#reader").hidden && !$("#reader .local-note-box.editing")) {
            renderReader(ctx, full, tab.currentMeta || {});
          }
        })
        .catch((err) => log("reparto operatori: " + (err && err.message ? err.message : err)));
    }
  } catch (e) {
    // lettura annullata perché superata (altro ticket aperto, lettore chiuso, scheda chiusa): nulla da mostrare
    if (e && e.name === "AbortError" && (oac.signal.aborted || my !== tab.openSeq)) return;
    log(`lettura ${id}: ${e.message}`);
    if (e instanceof AuthError) setConn(false);
    if (my !== tab.openSeq || !isLiveTab(tab)) return;
    let rec = null;
    try {
      rec = (await getTicket(id)) || (!isTouchNativeId(id) && !isKbId(id) && !isFaqId(id) ? await getTicket(ticketNumber(id) + "Z") : null);
    } catch { /* */ }
    if (my !== tab.openSeq || !isLiveTab(tab)) return;
    if (rec) {
      const doc = { id: rec.id, source: rec.row && rec.row.source, row: rec.row, ticket: null, items: [], attachments: rec.attachments || [], timeline: rec.timeline, notes: [] };
      tab.currentDoc = doc;
      tab.currentMeta = { fromArchive: rec.savedAt };
      tab.currentError = null;
      if (tab === activeTab) renderReader(ctx, doc, tab.currentMeta);
    } else {
      tab.currentDoc = null;
      tab.currentMeta = null;
      tab.currentError = { id, row, error: e };
      if (tab === activeTab) renderReaderError(ctx, id, row, e);
    }
    renderSearchTabs();
  } finally {
    if (tab.openAbort === oac) tab.openAbort = null;
  }
}

// ---------------------------------------------------------------- Nuova pagina (Solo mode)

const OPEN_PREFIX = "rtkt-open:";
function openInNewPage(id, row, { background = false } = {}) {
  id = String((row && row.id) || id || "").trim();
  if (!id) return;
  const token = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  try {
    localStorage.setItem(OPEN_PREFIX + token, JSON.stringify({ id, row: slim(row), at: Date.now() }));
  } catch (e) {
    log("nuova pagina: " + e.message);
  }
  const url = `${location.href.split("#")[0]}#open=${token}&id=${encodeURIComponent(id)}`;
  if (inExtension && chrome.tabs && chrome.tabs.create) {
    const create = (cur) =>
      chrome.tabs.create({ url, active: !background, ...(cur && cur.id != null ? { index: cur.index + 1, openerTabId: cur.id } : {}) })
        .catch((e) => toast("Non sono riuscito ad aprire la nuova pagina: " + e.message, "err", 5000));
    if (chrome.tabs.getCurrent) chrome.tabs.getCurrent((cur) => create(cur));
    else create(null);
    if (background) toast(`${numberOf(row || { id })} aperto in una nuova pagina`, "ok", 1600);
    return;
  }
  const w = window.open(url, "_blank");
  if (!w) toast("Il browser ha bloccato la nuova pagina: consenti i popup per questa pagina.", "err", 5000);
}

function closeSoloPage() {
  if (inExtension && chrome.tabs && chrome.tabs.getCurrent && chrome.tabs.remove) {
    chrome.tabs.getCurrent((cur) => {
      if (cur && cur.id != null) chrome.tabs.remove(cur.id);
      else window.close();
    });
  } else window.close();
}

function readOpenRequest() {
  const m = /[#&]open=([a-z0-9]{6,40})/i.exec(location.hash);
  const idm = /[#&]id=([A-Za-z0-9]{3,16})/.exec(location.hash);
  try {
    for (const k of Object.keys(localStorage)) {
      if (!k.startsWith(OPEN_PREFIX) || (m && k === OPEN_PREFIX + m[1])) continue;
      let at = 0;
      try { at = JSON.parse(localStorage.getItem(k)).at || 0; } catch { /* */ }
      if (Date.now() - at > DAY) localStorage.removeItem(k);
    }
  } catch { /* */ }
  if (!m) return null;
  let saved = null;
  try {
    const key = OPEN_PREFIX + m[1];
    const raw = sessionStorage.getItem(key) || localStorage.getItem(key);
    if (raw) {
      sessionStorage.setItem(key, raw);
      localStorage.removeItem(key);
      saved = JSON.parse(raw);
    }
  } catch { /* */ }
  const id = String((saved && saved.id) || (idm && idm[1]) || "").trim();
  return id ? { id, row: saved && saved.row ? reviveRow(saved.row) : null } : null;
}

function enterSolo() {
  S.solo = true;
  document.body.classList.add("solo");
}

function leaveSolo() {
  if (!S.solo) return;
  S.solo = false;
  document.body.classList.remove("solo");
  document.title = "Ricerca Ticket";
  try { history.replaceState(null, "", location.pathname + location.search); } catch { /* */ }
  renderSidebar(ctx);
  renderAll();
}

function soloTitle(row) {
  if (!S.solo || !row) return;
  document.title = `${numberOf(row)}${row.subject ? " · " + row.subject : ""}`.slice(0, 120);
}

function closeReader(tab = activeTab) {
  if (S.solo) {
    closeSoloPage();
    setTimeout(() => { if (S.solo) { leaveSolo(); closeReader(); } }, 600);
    return;
  }
  const target = tab && typeof tab === "object" && "openSeq" in tab ? tab : activeTab;
  if (!target) return;
  target.openSeq++;
  if (target.openAbort) { target.openAbort.abort(); target.openAbort = null; }
  target.current = null;
  target.currentDoc = null;
  target.currentMeta = null;
  target.currentError = null;
  if (target === activeTab) {
    const r = $("#reader");
    if (r) {
      r.hidden = true;
      r.dataset.id = "";
      clear(r);
    }
    $("#layout").classList.remove("reading");
    for (const n of document.querySelectorAll("#results .item.sel")) n.classList.remove("sel");
  }
  renderSearchTabs();
}

async function openInTouch(id, entity = "Incident", recordView = "") {
  if (!inExtension) return toast("«Apri in Touch» funziona solo nell'estensione installata", "err");
  const what = entity === "KBArticle" ? "l'articolo KB" : entity === "Faq" ? "la FAQ" : "il ticket";
  toast(`Apro ${what} in HDA TOUCH…`, "info", 1800);
  try {
    const res = await chrome.runtime.sendMessage({ type: "open-in-touch", id, entity, recordView });
    const r = res && res.result;
    if (r === "ok") return;
    if (r === "timeout") toast("Touch non è pronto: esegui l'accesso nella scheda aperta e riprova.", "err", 5000);
    else toast("Non sono riuscito ad aprirlo in Touch (" + r + ").", "err", 5000);
  } catch (e) {
    toast("Errore: " + e.message, "err");
  }
}

function isFavorite(id) { return S.favorites.some((x) => x.id === id); }

function toggleFavorite(id, row) {
  const adding = !isFavorite(id);
  if (adding) S.favorites.unshift({ id, row: slim(row) || { id }, at: Date.now() });
  else S.favorites = S.favorites.filter((x) => x.id !== id);
  kvSet("favorites", S.favorites);
  if (S.current === id) {
    const rb = $("#reader [data-fav-btn]");
    if (rb) {
      rb.classList.toggle("star-on", adding);
      rb.title = adding ? "Togli dai preferiti" : "Aggiungi ai preferiti";
    }
  }
  renderAll();
  return adding;
}

const txtExportInFlight = new Set();
async function quickExportTicketTxt(id, row) {
  const r = row || { id };
  const cleanId = String((r && r.id) || id || "").trim();
  if (!cleanId) return;
  const label = numberOf(r);
  if (txtExportInFlight.has(cleanId)) {
    toast(`Estrazione ${label} già in corso…`, "info", 1800);
    return;
  }
  txtExportInFlight.add(cleanId);
  toast(`Estrazione storia ${label} in corso…`, "info", 2200);
  try {
    const loadRow = r && r.source === "ar" ? null : r;
    const full = r && r.source === "storico"
      ? await storico.loadTicket(cleanId, { row: r })
      : await loadTicket(hda, cleanId, { row: loadRow, rowReader, conditionsFor: conditionsForId, caps: S.caps, log });
    if (full.source === "storico") {
      setArConn(true);
    } else {
      const missingOpIds = applyCachedOperatorGroups(full);
      if (missingOpIds.length && lookups && typeof lookups.resolveUserGroups === "function") {
        const resolved = await lookups.resolveUserGroups(missingOpIds).catch(() => null);
        if (resolved) {
          for (const e of full.timeline || []) {
            if (e && e.role === "operator" && !e.group && e.userId && resolved[e.userId]) e.group = resolved[e.userId];
          }
          for (const it of full.items || []) {
            if (it && it.role === "operator" && !it.group && it.userId && resolved[it.userId]) it.group = resolved[it.userId];
          }
        }
      }
    }
    kvSet("caps", S.caps);
    if (!full.row && !full.ticket && !(full.items && full.items.length) && !(full.timeline && full.timeline.length)) {
      throw new Error("ticket non trovato o non visibile con il tuo utente");
    }
    if (S.settings.archiveOnRead) {
      saveTicket(full)
        .then(() => { S.archived.set(full.id, { savedAt: Date.now(), lastChange: full.row && full.row.lastChange ? +full.row.lastChange : null }); refreshArchiveCount(); })
        .catch((err) => log("archivio: " + err.message));
    }
    exportTicketTxt(full);
  } catch (e) {
    log(`estrazione txt ${cleanId}: ${e.message}`);
    if (e instanceof AuthError) setConn(false);
    let rec = null;
    try {
      rec = (await getTicket(cleanId)) || (!isTouchNativeId(cleanId) ? await getTicket(ticketNumber(cleanId) + "Z") : null);
    } catch { /* */ }
    if (rec) {
      exportTicketTxt({ id: rec.id, source: rec.row && rec.row.source, row: rec.row, ticket: null, items: [], attachments: rec.attachments || [], timeline: rec.timeline, notes: [] });
    } else {
      toast(`Estrazione TXT non riuscita: ${e.message}`, "err", 4500);
    }
  } finally {
    txtExportInFlight.delete(cleanId);
  }
}

let activeCtxMenu = null;
let activeCtxTarget = null;
let activeCtxCleanup = null;

function closeItemContextMenu() {
  if (activeCtxCleanup) {
    activeCtxCleanup();
    activeCtxCleanup = null;
  }
  if (activeCtxTarget) {
    activeCtxTarget.classList.remove("ctx-open");
    activeCtxTarget = null;
  }
  if (activeCtxMenu) {
    activeCtxMenu.remove();
    activeCtxMenu = null;
  }
}

function openItemContextMenu(ev, row) {
  ev.preventDefault();
  ev.stopPropagation();
  closeItemContextMenu();
  const r = row;
  if (!r || !r.id) return;
  const src = sourceOf(r);
  const isDoc = src === "kb" || src === "faq";
  const fav = isFavorite(r.id);
  const code = numberOf(r);

  const buttons = [];
  const addAction = (label, ico, onSelect, { cls = "" } = {}) => {
    const btn = h("button", {
      type: "button",
      class: "ctx-item" + (cls ? " " + cls : ""),
      role: "menuitem",
      onclick: (e) => {
        e.stopPropagation();
        closeItemContextMenu();
        onSelect();
      },
    }, icon(ico), h("span", null, label));
    buttons.push(btn);
    return btn;
  };

  addAction("Apri in nuova scheda", "external", () => openInNewPage(r.id, r));
  addAction(fav ? "Rimuovi dai preferiti" : "Aggiungi ai preferiti", "star", () => {
    const nowFav = toggleFavorite(r.id, r);
    toast(nowFav ? `${code} aggiunto ai preferiti` : `${code} rimosso dai preferiti`, "ok", 1800);
  }, { cls: fav ? "star-on" : "" });
  if (!isDoc) {
    addAction("Estrai storia (.txt)", "fileText", () => quickExportTicketTxt(r.id, r));
  }

  const menu = h("div", {
    id: "itemCtxMenu",
    class: "ctx-menu",
    role: "menu",
    tabindex: "-1",
    "aria-label": `Azioni rapide per ${code}`,
    oncontextmenu: (e) => e.preventDefault(),
    onkeydown: (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeItemContextMenu();
        return;
      }
      if (!buttons.length) return;
      const idx = buttons.indexOf(document.activeElement);
      if (e.key === "ArrowDown") {
        e.preventDefault();
        buttons[(idx + 1) % buttons.length].focus();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        buttons[idx <= 0 ? buttons.length - 1 : idx - 1].focus();
      } else if (e.key === "Home") {
        e.preventDefault();
        buttons[0].focus();
      } else if (e.key === "End") {
        e.preventDefault();
        buttons[buttons.length - 1].focus();
      }
    },
  },
    h("div", { class: "ctx-head" },
      h("span", { class: "ctx-head-code" }, code),
      r.subject ? h("span", { class: "ctx-head-subj", title: r.subject }, r.subject) : null),
    ...buttons);

  menu.style.left = `${ev.clientX}px`;
  menu.style.top = `${ev.clientY}px`;
  document.body.appendChild(menu);

  const rect = menu.getBoundingClientRect();
  const pad = 8;
  const left = Math.max(pad, Math.min(ev.clientX, window.innerWidth - rect.width - pad));
  const top = Math.max(pad, Math.min(ev.clientY, window.innerHeight - rect.height - pad));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;

  const targetEl = ev.currentTarget || (ev.target && ev.target.closest && ev.target.closest(".item, .act-item")) || null;
  if (targetEl) {
    targetEl.classList.add("ctx-open");
    activeCtxTarget = targetEl;
  }
  activeCtxMenu = menu;

  const onOutside = (e) => { if (!menu.contains(e.target)) closeItemContextMenu(); };
  const onDismiss = () => closeItemContextMenu();
  document.addEventListener("pointerdown", onOutside, true);
  document.addEventListener("contextmenu", onOutside, true);
  window.addEventListener("scroll", onDismiss, true);
  window.addEventListener("resize", onDismiss);
  window.addEventListener("blur", onDismiss);
  activeCtxCleanup = () => {
    document.removeEventListener("pointerdown", onOutside, true);
    document.removeEventListener("contextmenu", onOutside, true);
    window.removeEventListener("scroll", onDismiss, true);
    window.removeEventListener("resize", onDismiss);
    window.removeEventListener("blur", onDismiss);
  };
  menu.focus({ preventScroll: true });
}

function addRecent(id, row) {
  S.recent = [{ id, row: slim(row) || { id }, at: Date.now() }, ...S.recent.filter((x) => x.id !== id)].slice(0, 60);
  kvSet("recent", S.recent);
}

function saveUi() {
  const { readerSearch, ...keep } = ui;
  kvSet("ui", keep);
}

let settingsSaveChain = Promise.resolve();
function saveSettings(patch) {
  // Un salvataggio alla volta: la lettura-modifica-scrittura non deve mescolare due salvataggi della stessa pagina
  const run = settingsSaveChain.then(() => saveSettingsNow(patch));
  settingsSaveChain = run.catch(() => {});
  return run;
}

async function saveSettingsNow(patch) {
  // Riparto dalle impostazioni in archivio: un'altra pagina aperta (es. «Nuova pagina») può averne cambiate altre
  const stored = await kvGet("settings", null).catch(() => null);
  if (stored && typeof stored === "object") Object.assign(S.settings, stored);
  const prevManual = S.settings.arCentro;
  if (patch) Object.assign(S.settings, patch);
  S.settings.defaultSorts = normalizeDefaultSorts(S.settings.defaultSorts);
  await kvSet("settings", S.settings);
  if (ar && patch && "arCentro" in patch) {
    // Campo svuotato: dimentico anche la copia del centro scritto a mano, così l'app torna a cercarlo da sola
    if (!S.settings.arCentro && prevManual && S.caps.arCentro === prevManual) {
      S.caps.arCentro = "";
      kvSet("caps", S.caps);
    }
    ar.setCentre(S.settings.arCentro || S.caps.arCentro || "");
  } else if (ar && S.settings.arCentro) ar.setCentre(S.settings.arCentro);
}

async function setDefaultSort(scope, sortObj, { applyToActive = false } = {}) {
  const sc = ["touch", "kb", "faq", "archive"].includes(scope) ? scope : "touch";
  const next = normalizeSort(sortObj, sc);
  const defs = getDefaultSorts();
  defs[sc] = next;
  await saveSettings({ defaultSorts: defs });
  if (sc === "touch") kvSet("sort", next).catch(() => {});
  if (applyToActive) {
    if (sc === "touch") {
      if (!sameSort(S.sort, next, "touch")) {
        S.sort = { ...next };
        if (S.view === "results" && S.source === "touch" && !isUnconstrained(S.filters)) {
          search({ recordHistory: false });
          return next;
        }
      }
    } else if (sc === "kb") {
      if (!sameSort(S.kbS.sort, next, "kb")) {
        S.kbS.sort = { ...next };
        if (S.view === "results" && S.source === "kb" && kbQuery()) {
          runKb({ fresh: false, recordHistory: false });
          return next;
        }
      }
    } else if (sc === "faq") {
      if (!sameSort(S.faqS.sort, next, "faq")) {
        S.faqS.sort = { ...next };
        if (S.view === "results" && S.source === "faq" && S.faqS.loadedOnce) {
          runFaq({ fresh: false, recordHistory: false });
          return next;
        }
      }
    } else if (sc === "archive") {
      if (!sameSort(S.archiveSort, next, "archive")) {
        S.archiveSort = { ...next };
        if (S.view === "archive") {
          runArchiveSearch();
          return next;
        }
      }
    }
  }
  renderAll();
  return next;
}

// ---------------------------------------------------------------- CSV e archiviazione

function jobBox() {
  const j = S.job;
  const pct = j.total ? Math.round((j.done / j.total) * 100) : 0;
  return h("div", { class: "notice", id: "jobBox" },
    h("div", { style: { display: "flex", gap: "8px", alignItems: "center" } },
      h("span", { style: { flex: "1" } }, `${j.label}: ${j.done} di ${j.total || "?"}${j.skipped ? ` (${j.skipped} già aggiornati)` : ""}${j.errors ? ` · ${j.errors} errori` : ""}`),
      h("button", { class: "btn btn-small", onclick: () => (j.cancelled = true) }, "Annulla")),
    h("div", { class: "progress" }, h("div", { style: { width: pct + "%" } })));
}

function updateJob() {
  const old = document.getElementById("jobBox");
  if (old && S.job) old.replaceWith(jobBox());
  else renderResults();
}

async function fetchAllRows(max, job, tab = activeTab) {
  const out = [];
  // Filtri e ordinamento fissati all'avvio: cambiare scheda, ordine o filtri durante il lavoro non cambia le pagine
  const f = JSON.parse(JSON.stringify(tab.activeEffectiveFilters || tab.filters));
  const sort = sortSpec(tab);
  const size = 200;
  if (Array.isArray(f.participatingGroups) && f.participatingGroups.length > 0 && !ticketIdFrom(f.text)) {
    const byId = new Map();
    const textWords = kbCodeFrom(f.text) ? [] : queryTerms(f.text || "");
    const sentText = touchSentText(f.text);
    const wildSent = /\*/.test(sentText);
    const nativeText = textWords.length > 0 && !/"/.test(f.text) && (textWords.length > 1 || wildSent);
    const calibForSearch = { ...S.calib, primaryTermOnly: true };
    const calibNative = { ...S.calib, singleFullText: true, autoWildcard: S.settings.autoWildcard !== false };
    const textCalib = nativeText ? calibNative : calibForSearch;
    const checkF = (x) => (nativeText ? { ...x, text: "" } : x);
    const readRawRows = (rawRows) => {
      checkReader(rawRows);
      return rawRows.map((r) => rowReader.read(r));
    };
    let pgCursor = null; // le pagine successive continuano dalla prima (stessa finestra di date)
    for (let page = 1; byId.size < max; page++) {
      if (job && job.cancelled) break;
      const pgRes = await searchParticipatingGroups(hda, {
        filters: f,
        size,
        fetchLimit: size,
        page,
        more: page > 1,
        pgCursor: page > 1 ? pgCursor : null,
        sort,
        calibForSearch,
        textCalib,
        readRawRows,
        verifyRows: (r, cf) => verifyTouchRowsAllWords(r, checkF(cf)),
        fallbackToSubject,
        lookups,
        caps: S.caps,
        log,
      });
      pgCursor = pgRes.pgCursor || null;
      for (const r of pgRes.rows || []) {
        if (r && r.id && !byId.has(r.id)) byId.set(r.id, r);
      }
      if (job) {
        job.total = Math.min(Math.max(pgRes.total || 0, byId.size), max);
        job.done = Math.min(byId.size, max);
        updateJob();
      }
      if (!pgRes.hasMore || !(pgRes.rows && pgRes.rows.length) || byId.size >= max) break;
      await sleep(150);
    }
    kvSet("caps", S.caps);
    return sortUnifiedRows([...byId.values()], "", "touch", tab).slice(0, max);
  }
  const conditions = buildConditions(f, { ...S.calib, singleFullText: true, autoWildcard: S.settings.autoWildcard !== false });
  for (let page = 1; out.length < max; page++) {
    if (job && job.cancelled) break;
    const { rows, total } = await listIncidents({ conditions, page, start: (page - 1) * size, limit: size, sort }, tab);
    checkReader(rows);
    out.push(...rows.map((r) => rowReader.read(r)));
    if (job) { job.total = Math.min(total, max); job.done = Math.min(out.length, max); updateJob(); }
    if (!rows.length || out.length >= total) break;
    await sleep(150);
  }
  return out.slice(0, max);
}

async function exportCsv() {
  if (S.job) return;
  const tab = activeTab;
  const src = S.source;
  const job = (S.job = { label: "Preparo il file Excel", done: 0, total: src === "touch" ? Math.min(S.total, 1000) : 1 });
  renderAll();
  try {
    let rows;
    let cols;
    let filePrefix = "ticket";
    if (src === "kb") {
      rows = filteredRows(S.kbS.results, "kb");
      filePrefix = "knowledge_base";
      cols = [
        ["Codice", (r) => r.code || r.kbId], ["Titolo", (r) => r.subject], ["Stato", (r) => r.statusText],
        ["Tipo", (r) => r.typeText], ["Prodotto", (r) => r.catalog], ["Versione", (r) => r.version],
        ["Argomento", (r) => r.topic], ["Lingua", (r) => r.lang], ["Creato il", (r) => fmtDateTime(r.date)],
        ["Pubblicato il", (r) => fmtDate(r.publishDate)], ["Ultimo operatore", (r) => r.assigned],
      ];
    } else if (src === "faq") {
      rows = filteredRows(S.faqS.results, "faq");
      filePrefix = "faq";
      cols = [
        ["Codice", (r) => r.code || r.faqId], ["Domanda", (r) => r.subject], ["Risposta (estratto)", (r) => r.fullAnswer || r.problem],
        ["Stato", (r) => r.statusText], ["Importanza", (r) => r.importance ?? ""], ["Lingua", (r) => r.lang],
        ["Creata il", (r) => fmtDateTime(r.date)], ["Pubblicata il", (r) => fmtDateTime(r.publishDate)],
        ["Visibile dal", (r) => fmtDateTime(r.visibleFrom)], ["Visibile al", (r) => fmtDateTime(r.visibleTo)],
      ];
    } else {
      rows = filteredRows(await fetchAllRows(1000, job, tab), "touch", tab);
      cols = [
        ["Numero", (r) => displayTicketNumber(r.id)], ["Oggetto", (r) => r.subject], ["Stato", (r) => statusInfo(r.statusId, r.statusText).label],
        ["Tipo", (r) => r.typeText], ["Priorità", (r) => r.priorityText || r.priority], ["Cliente", (r) => r.account], ["Codice cliente", (r) => r.customerCode],
        ["Contatto", (r) => r.contact], ["Gruppo owner", (r) => r.ownerGroup], ["Assegnato a", (r) => r.assigned], ["Owner del ticket", (r) => r.ownerUser],
        ["Prodotto", (r) => r.catalog], ["Classificazione", (r) => r.classCli], ["Aperto il", (r) => fmtDateTime(r.date)], ["Ultimo aggiornamento", (r) => fmtDateTime(r.lastChange)],
      ];
    }
    if (job.cancelled) return;
    const lines = [cols.map((c) => csvCell(c[0])).join(";"), ...rows.map((r) => cols.map((c) => csvCell(c[1](r))).join(";"))];
    const blob = new Blob(["\ufeff" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const a = h("a", { href: URL.createObjectURL(blob), download: `${filePrefix}_${new Date().toISOString().slice(0, 10)}.csv` });
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
    toast(`Esportati ${rows.length} elementi`, "ok");
  } catch (e) {
    toast("Esportazione non riuscita: " + e.message, "err", 5000);
  } finally {
    S.job = null;
    renderAll();
  }
}

async function archiveResults() {
  if (S.job) return;
  const cap = Number(S.settings.archiveCap) || 300;
  if (S.total > cap && !confirm(`La ricerca ha ${S.total} ticket: ne archivio i primi ${cap}. Continuo?`)) return;
  const tab = activeTab;
  const job = (S.job = { label: "Elenco i ticket", done: 0, total: Math.min(S.total, cap), skipped: 0, errors: 0 });
  renderAll();
  try {
    const rows = await fetchAllRows(cap, job, tab);
    if (job.cancelled) return;
    const known = await archivedMap(rows.map((r) => r.id));
    const todo = rows.filter((r) => {
      const k = known.get(r.id);
      const lc = r.lastChange ? r.lastChange.getTime() : null;
      if (k && lc && k.lastChange && k.lastChange >= lc) { job.skipped++; return false; }
      return true;
    });
    Object.assign(job, { label: "Archivio i ticket", done: job.skipped, total: rows.length });
    updateJob();
    await pool(todo, 2, async (row) => {
      if (job.cancelled) return;
      try {
        const full = await loadTicket(hda, row.id, { row, rowReader, conditionsFor: conditionsForId, caps: S.caps, log });
        await saveTicket(full);
        S.archived.set(row.id, { savedAt: Date.now(), lastChange: row.lastChange ? row.lastChange.getTime() : null });
      } catch (e) {
        job.errors++;
        if (e instanceof AuthError) job.cancelled = true;
      }
      job.done++;
      updateJob();
      await sleep(250);
    });
    kvSet("caps", S.caps);
    await refreshArchiveCount();
    toast(job.cancelled ? "Archiviazione interrotta" : `Archiviati ${job.done - job.skipped - job.errors} ticket`, job.errors ? "err" : "ok", 4000);
  } catch (e) {
    toast("Archiviazione non riuscita: " + e.message, "err", 5000);
  } finally {
    S.job = null;
    runArchiveSearch(S.filters.text);
    renderAll();
  }
}

// ---------------------------------------------------------------- tastiera

function moveCursor(delta) {
  // l'elenco deve essere quello attuale (un aggiornamento può essere in coda per il prossimo fotogramma)
  if (renderFrame) flushRender();
  const items = [...document.querySelectorAll("#results .item:not([hidden])")];
  if (!items.length) return;
  const at = items.findIndex((n) => Number(n.dataset.i) === S.cursor);
  const el = items[Math.max(0, Math.min(items.length - 1, (at < 0 ? (delta > 0 ? -1 : items.length) : at) + delta))];
  S.cursor = Number(el.dataset.i);
  el.focus();
  el.scrollIntoView({ block: "nearest" });
  openSoon(S.cursor);
}

const openSoon = debounce((i) => {
  const it = visibleItems()[i];
  if (it) openTicket(it.row.id, it.row);
}, 250);

function onKey(e) {
  const t = e.target;
  const typing = t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
  if (document.querySelector("dialog[open]")) return;
  if (e.key === "Escape") {
    if (activeCtxMenu) return closeItemContextMenu();
    if (historyOpen) return closeHistoryPop();
    if (typing && (t.id === "q" || t.id === "faqQ")) return t.blur();
    if (!$("#reader").hidden && !S.solo) closeReader();
    return;
  }
  if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === "/") {
    e.preventDefault();
    const box = S.source === "faq" && S.view === "results" ? $("#faqQ") : $("#q");
    if (box) { box.focus(); box.select(); }
  }
  else if (e.key === "ArrowDown" || e.key === "j") { e.preventDefault(); moveCursor(1); }
  else if (e.key === "ArrowUp" || e.key === "k") { e.preventDefault(); moveCursor(-1); }
  else if (e.key === "Enter" && t.classList && t.classList.contains("item")) t.click();
}

// ---------------------------------------------------------------- tema scuro / chiaro (blu)

function applyTheme(theme) {
  const mode = theme === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = mode;
  try { localStorage.setItem("ricerca_tkt_theme", mode); } catch { /* */ }
  const isLight = mode === "light";
  const nextLabel = isLight ? "Tema scuro" : "Tema chiaro";
  const icoName = isLight ? "moon" : "sun";
  for (const id of ["#themeBtn", "#soloThemeBtn"]) {
    const btn = $(id);
    if (!btn) continue;
    clear(btn);
    btn.appendChild(icon(icoName));
    btn.appendChild(h("span", null, nextLabel));
    btn.title = isLight ? "Passa al tema scuro (nero e blu)" : "Passa al tema chiaro (bianco e blu)";
  }
}

async function setTheme(theme) {
  const mode = theme === "light" ? "light" : "dark";
  applyTheme(mode);
  await saveSettings({ theme: mode });
}

async function toggleTheme() {
  const next = (S.settings.theme || document.documentElement.dataset.theme || "dark") === "light" ? "dark" : "light";
  await setTheme(next);
}

const FONT_SIZE_ORDER = ["normal", "large", "xlarge"];
const FONT_SIZE_LABELS = { normal: "Normale", large: "Grande", xlarge: "Molto grande" };
const FONT_SIZE_SHORT = { normal: "Testo: A", large: "Testo: A+", xlarge: "Testo: A++" };

function applyFontSize(size) {
  const norm = FONT_SIZE_ORDER.includes(size) ? size : "normal";
  document.documentElement.dataset.fontSize = norm;
  try { localStorage.setItem("ricerca_tkt_fontsize", norm); } catch { /* */ }
  const label = FONT_SIZE_SHORT[norm];
  const nextTitle = `Dimensione testo: ${FONT_SIZE_LABELS[norm]} (clicca per ingrandire/ripristinare)`;
  for (const id of ["#fontSizeBtn", "#soloFontSizeBtn"]) {
    const btn = $(id);
    if (!btn) continue;
    clear(btn);
    btn.appendChild(icon("textSize"));
    btn.appendChild(h("span", null, label));
    btn.title = nextTitle;
  }
  for (const b of document.querySelectorAll(".font-seg button")) {
    const on = b.dataset.size === norm;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", on ? "true" : "false");
  }
}

async function setFontSize(size) {
  const norm = FONT_SIZE_ORDER.includes(size) ? size : "normal";
  applyFontSize(norm);
  await saveSettings({ fontSize: norm });
}

async function cycleFontSize() {
  const cur = S.settings.fontSize || document.documentElement.dataset.fontSize || "normal";
  const idx = FONT_SIZE_ORDER.indexOf(cur);
  const next = FONT_SIZE_ORDER[(idx + 1) % FONT_SIZE_ORDER.length];
  await setFontSize(next);
}

// ---------------------------------------------------------------- aggiornamenti automatici

function bgMsg(msg) {
  if (!inExtension) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve(resp);
    });
  });
}

const AUTO_CHECK_MS = 4 * 60 * 60 * 1000;

function renderUpdateChrome() {
  const st = S.updater;
  const verEl = $("#navVer");
  const updBtn = $("#updatesBtn");
  const bar = $("#updateBar");
  const lc = st && st.lastCheck;
  const hasUpd = !!(lc && lc.status === "update_available");

  if (verEl) {
    const curVer = (st && st.currentVersion) || (inExtension ? chrome.runtime.getManifest().version : "5.5.4");
    verEl.textContent = hasUpd ? `↑ ${lc.remoteVersion}` : `v${curVer}`;
  }
  if (updBtn) updBtn.classList.toggle("has-update", hasUpd);

  if (!bar) return;
  if (!hasUpd || S.updateBarDismissed || S.solo) {
    bar.hidden = true;
    clear(bar);
    return;
  }
  clear(bar);
  const helperReady = !!(st.helper && st.helper.available);
  const msg = h("div", { class: "upd-msg" },
    h("b", null, `Nuova versione disponibile: v${lc.remoteVersion}`),
    lc.commitMessage ? ` — ${lc.commitMessage}` : "");
  const actions = h("div", { class: "upd-actions" });
  if (helperReady) {
    const btn = h("button", {
      type: "button",
      class: "btn btn-small btn-primary",
      onclick: async () => {
        btn.disabled = true;
        btn.textContent = "Aggiornamento…";
        try {
          const r = await applyUpdate();
          if (r && r.ok) toast(`Aggiornata alla v${r.version}! Riavvio automatico…`, "ok", 5000);
          else {
            toast((r && r.error) || "Aggiornamento non riuscito", "err", 6000);
            btn.disabled = false;
            btn.textContent = "Aggiorna ora";
          }
        } catch (e) {
          toast("Errore aggiornamento: " + e.message, "err", 5000);
          btn.disabled = false;
          btn.textContent = "Aggiorna ora";
        }
      },
    }, icon("download"), "Aggiorna ora");
    actions.appendChild(btn);
  } else {
    actions.appendChild(
      h("button", { type: "button", class: "btn btn-small btn-primary", onclick: () => openUpdates(ctx) },
        icon("update"), "Attiva aggiornamento automatico"),
    );
  }
  actions.appendChild(
    h("button", { type: "button", class: "btn btn-small btn-icon btn-subtle", title: "Nascondi avviso", onclick: () => { S.updateBarDismissed = true; renderUpdateChrome(); } }, icon("close")),
  );
  bar.appendChild(msg);
  bar.appendChild(actions);
  bar.hidden = false;
}

async function getUpdateStatus(pingHelper = false) {
  if (!inExtension) return null;
  const st = await bgMsg({ type: "updater:status", pingHelper });
  if (st && !st.error) {
    S.updater = st;
    renderUpdateChrome();
    refreshOpenUpdates(st);
  }
  return st;
}

async function checkUpdates(autoApply = false) {
  if (!inExtension) return null;
  const st = await bgMsg({ type: "updater:check", autoApply });
  if (st && !st.error) {
    S.updater = st;
    S.updateBarDismissed = false;
    renderUpdateChrome();
    refreshOpenUpdates(st);
  }
  return st;
}

async function applyUpdate() {
  if (!inExtension) return { ok: false, error: "Disponibile solo nell'estensione." };
  return bgMsg({ type: "updater:apply", reopenApp: true });
}

async function saveUpdaterConfig(config) {
  if (!inExtension) return null;
  const st = await bgMsg({ type: "updater:set-config", config });
  if (st && !st.error) {
    S.updater = st;
    renderUpdateChrome();
    refreshOpenUpdates(st);
  }
  return st;
}

async function reloadExtension() {
  if (!inExtension) return;
  toast("Ricarico l'estensione…", "info", 2000);
  await bgMsg({ type: "updater:reload" });
}

async function maybeAutoCheckUpdates() {
  if (!inExtension) return;
  try {
    const st = await getUpdateStatus(false);
    const autoCheck = !st || !st.config || st.config.autoCheck !== false;
    const lastAt = (st && st.lastCheck && st.lastCheck.checkedAt) || 0;
    if (autoCheck && (!lastAt || Date.now() - lastAt >= AUTO_CHECK_MS)) {
      await checkUpdates(true);
    }
  } catch (e) {
    log("updater: " + e.message);
  }
}

async function initUpdates() {
  renderUpdateChrome();
  if (!inExtension) return;
  try {
    const just = await bgMsg({ type: "updater:consume-just-updated" });
    if (just && just.to) {
      toast(`Ricerca TKT aggiornata automaticamente alla v${just.to}!`, "ok", 5500);
      log(`aggiornamento completato: v${just.from} → v${just.to}`);
    }
    await maybeAutoCheckUpdates();
    // Sincronizza subito la UI quando il controllo automatico ogni 4 ore in background completa
    if (chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "local") return;
        if (changes.updaterLastCheck || changes.updaterConfig || changes.updaterLastApplied) {
          getUpdateStatus(false).catch(() => {});
        }
      });
    }
    // Verifica di riserva mentre la scheda resta aperta (anche dopo sospensione PC)
    setInterval(() => {
      if (document.visibilityState === "visible") maybeAutoCheckUpdates();
    }, 15 * 60_000);
  } catch (e) {
    log("updater: " + e.message);
  }
}

// ---------------------------------------------------------------- avvio

async function init() {
  const [settings, savedUi, sort, saved, favorites, recent, learned, captures, caps, typesSeen, touchLang, transportMode, stLookups, searchHistory] = await Promise.all([
    kvGet("settings", null), kvGet("ui", null), kvGet("sort", null), kvGet("saved", []),
    kvGet("favorites", []), kvGet("recent", []), kvGet("learned", {}), kvGet("captures", []), kvGet("caps", {}), kvGet("typesSeen", {}),
    kvGet("touchLang", null), kvGet("transportMode", null), kvGet("stLookups", null), kvGet("searchHistory", []),
  ]);
  if (stLookups) S.stLookups = { groups: stLookups.groups || {}, operators: stLookups.operators || {}, clients: stLookups.clients || {} };
  Object.assign(S.settings, settings || {});
  S.settings.defaultSorts = normalizeDefaultSorts(settings && settings.defaultSorts, sort);
  applyTheme(S.settings.theme);
  applyFontSize(S.settings.fontSize);
  Object.assign(ui, savedUi || {});
  ui.openSections = ui.openSections || {};
  S.sort = { ...S.settings.defaultSorts.touch };
  S.kbS.sort = { ...S.settings.defaultSorts.kb };
  S.faqS.sort = { ...S.settings.defaultSorts.faq };
  S.archiveSort = { ...S.settings.defaultSorts.archive };
  Object.assign(S, {
    saved: saved || [],
    favorites: favorites || [],
    recent: recent || [],
    history: Array.isArray(searchHistory) ? searchHistory.slice(0, HISTORY_LIMIT) : [],
    captures: captures || [],
    caps: caps || {},
    typesSeen: typesSeen || {},
  });
  S.calib.learned = learned || {};
  if (S.caps.containsText && S.caps.containsText.wildcard) S.calib.containsText = S.caps.containsText;
  if (S.caps.fullTextRule) S.calib.overrides.text = { ...S.caps.fullTextRule, source: "calibrato" };

  transport = makeTransport({
    log,
    mode: transportMode === "proxy" ? "proxy" : "direct",
    onModeChange: (m) => {
      kvSet("transportMode", m);
      if (S.connected === true) setConn(true, `HDA Touch${m === "proxy" ? " (scheda)" : ""}`);
    },
  });
  hda = makeHda(transport, { lang: portalLang(S.settings, touchLang) });
  ar = makeAr({
    log,
    origin: S.caps.arOrigin || "",
    onOriginChange: (origin) => {
      if (origin && S.caps.arOrigin !== origin) {
        S.caps.arOrigin = origin;
        kvSet("caps", S.caps);
      }
    },
  });
  if (S.settings.arCentro || S.caps.arCentro) ar.setCentre(S.settings.arCentro || S.caps.arCentro);
  storico = makeStorico({
    log,
    request: (path, o) => ar.request(path, o),
    centro: () => S.settings.arCentro || ar.state.idCenSer || S.caps.arCentro || "",
    origin: () => ar.state.origin,
  });
  kb = makeKb({ hda, log });
  faq = makeFaq({ hda, log });

  const openReq = readOpenRequest();
  if (openReq) enterSolo();
  // «Nuova pagina» con la riga già nota: le richieste del documento partono subito, insieme a connessione e
  // calibrazione (che a questo documento non servono). Il lettore si disegna comunque più avanti, in openTicket,
  // nello stesso punto di sempre. Le righe "ar" (servono le colonne calibrate) e Ricerca avanzata no.
  if (S.solo && openReq && openReq.row && openReq.row.id && !["ar", "storico"].includes(openReq.row.source)) {
    const id = String(openReq.row.id);
    const ac = new AbortController();
    soloPrefetch = { id, row: openReq.row, ac, promise: loadDocFor(id, openReq.row, ac.signal) };
    soloPrefetch.promise.catch(() => {});
  }
  lookups = makeLookups(hda, { kvGet, kvSet, log });
  await Promise.all([lookups.restore(), loadAnnotations()]);
  refreshArchiveCount();

  onKvChange((ch) => {
    if (ch.settings && ch.settings.newValue) {
      const nv = ch.settings.newValue;
      const ov = ch.settings.oldValue || {};
      const prevCentre = S.settings.arCentro;
      const prevWild = S.settings.autoWildcard !== false;
      // Le altre impostazioni cambiate in archivio (anche da un'altra pagina aperta): senza questo il prossimo
      // salvataggio di questa pagina rimetterebbe i suoi valori vecchi (parole esatte, centro servizi, …)
      for (const k of Object.keys(nv)) {
        if (k === "theme" || k === "fontSize" || k === "defaultSorts") continue;
        if (JSON.stringify(nv[k]) !== JSON.stringify(ov[k])) S.settings[k] = nv[k];
      }
      if (ar && S.settings.arCentro !== prevCentre) ar.setCentre(S.settings.arCentro || S.caps.arCentro || "");
      if ((S.settings.autoWildcard !== false) !== prevWild) refreshSidebar();
      if (ch.settings.newValue.theme) {
        S.settings.theme = ch.settings.newValue.theme;
        applyTheme(S.settings.theme);
      }
      if (ch.settings.newValue.fontSize) {
        S.settings.fontSize = ch.settings.newValue.fontSize;
        applyFontSize(S.settings.fontSize);
      }
      if (ch.settings.newValue.defaultSorts) {
        S.settings.defaultSorts = normalizeDefaultSorts(ch.settings.newValue.defaultSorts);
        renderResults();
      }
    }
    if (ch.touchLang && ch.touchLang.newValue) {
      const l = portalLang(S.settings, ch.touchLang.newValue);
      if (l !== hda.lang) hda.setLang(l);
    }
    if (ch.learned) S.calib.learned = ch.learned.newValue || {};
    if (ch.captures) S.captures = ch.captures.newValue || [];
    if (ch.saved) S.saved = ch.saved.newValue || [];
    if (ch.learned || ch.captures || ch.saved) refreshSidebar();
    if (ch.searchHistory) {
      S.history = Array.isArray(ch.searchHistory.newValue) ? ch.searchHistory.newValue.slice(0, HISTORY_LIMIT) : [];
      renderHistoryBtn();
      if (historyOpen) renderHistoryPop();
    }
    if (ch.recent) S.recent = ch.recent.newValue || [];
    if (ch.favorites) S.favorites = ch.favorites.newValue || [];
    if (ch.recent || ch.favorites) renderAll();
    if (ch.annotationsUpdatedAt) {
      loadAnnotations().then(() => {
        refreshSidebar();
        if (S.view === "archive" || S.archiveHits.length) runArchiveSearch();
        else renderAll();
      });
    }
  });

  $("#layout").classList.toggle("nofilters", !ui.showFilters);
  syncSearchBoxes(true);
  renderSidebar(ctx);
  renderAll();
  initUpdates();

  // Barra ricerca principale (NON cerca mai nelle FAQ)
  const onArchiveInput = debounce(() => {
    const v = $("#q").value.trim();
    activeTab.draftQ = null;
    if (!v && S.filters.text) {
      clearSearchBox("main");
      return;
    }
    if (v !== S.filters.text) {
      S.filters.text = v;
      activeTab.resultsTextDirty = true;
      runArchiveSearch(v, activeTab);
      renderAll();
    }
  }, 180);
  const applySearchInput = () => {
    const v = $("#q").value.trim();
    if (v && v.length < 3 && !ticketIdFrom(v) && !kbCodeFrom(v)) return;
    activeTab.draftQ = null;
    if (!v && S.filters.text) {
      clearSearchBox("main");
      return;
    }
    if (v !== S.filters.text) {
      S.filters.text = v;
      activeTab.resultsTextDirty = false;
      S.view = "results";
      if (S.source === "storico") { S.source = "touch"; renderSidebar(ctx); }
      filtersChanged(true);
    }
  };
  const onSearchInput = debounce(applySearchInput, 650);
  $("#q").addEventListener("input", (e) => {
    const raw = $("#q").value;
    activeTab.draftQ = raw !== (activeTab.filters.text || "") ? raw : null;
    if (S.view === "archive") { onSearchInput.cancel(); onArchiveInput(); }
    else {
      onArchiveInput.cancel();
      // Numero ticket o codice KB incollato per intero: si cerca subito (è ciò che il timer farebbe tra 650 ms)
      if (isInstantCodePaste(e && e.inputType, raw)) { onSearchInput.cancel(); applySearchInput(); }
      else onSearchInput();
    }
  });
  $("#q").addEventListener("search", () => {
    if (!$("#q").value.trim()) clearSearchBox("main");
  });
  $("#searchForm").addEventListener("submit", (e) => {
    e.preventDefault();
    onSearchInput.cancel();
    onArchiveInput.cancel();
    const v = $("#q").value.trim();
    activeTab.draftQ = null;
    if (!v) {
      clearSearchBox("main");
      return;
    }
    const tab = activeTab;
    // Invio sulla stessa ricerca già partita (es. dopo l'attesa di 650 ms): la lascio finire invece di annullarla
    // e rimandare al portale le stesse richieste pesanti. Risultati, avvisi e apertura automatica arrivano da quella.
    if (canReuseInflight({
      view: S.view,
      value: v,
      filterText: tab.filters.text,
      loading: tab.loading,
      searchAbort: tab.searchAbort,
      inflightKey: tab.inflightKey,
      currentKey: tab.inflightKey ? searchKeyFor(tab) : null,
      current: tab.current,
      inflightOpened: tab.inflightOpened,
    })) {
      tab.resultsTextDirty = false;
      if (S.source === "storico") { S.source = "touch"; renderSidebar(ctx); }
      const kbRef = kbCodeFrom(tab.filters.text);
      if (!tab.inflightRecorded && (!isUnconstrained(tab.filters) || kbRef)) {
        recordSearchHistoryFor(historySourceForSearch(tab, kbRef), tab);
        tab.inflightRecorded = true;
      }
      renderAll();
      return;
    }
    S.filters.text = v;
    if (S.view === "archive") {
      activeTab.resultsTextDirty = true;
      runArchiveSearch(S.filters.text, activeTab);
      renderAll();
      return;
    }
    activeTab.resultsTextDirty = false;
    S.view = "results";
    if (S.source === "storico") { S.source = "touch"; renderSidebar(ctx); }
    filtersChanged(true);
  });

  // Barra ricerca dedicata FAQ (cerca insieme in Domanda e Risposta con varianti e attinenza)
  const onFaqInput = debounce(() => {
    const v = $("#faqQ").value.trim();
    activeTab.draftFaqQ = null;
    if (!v && S.faqS.filters.query) {
      clearSearchBox("faq");
      return;
    }
    if (v !== S.faqS.filters.query) {
      S.view = "results";
      faqSetFilter("query", v);
    }
  }, 320);
  $("#faqQ").addEventListener("input", () => {
    const raw = $("#faqQ").value;
    activeTab.draftFaqQ = raw !== (activeTab.faqS.filters.query || "") ? raw : null;
    onFaqInput();
  });
  $("#faqQ").addEventListener("search", () => {
    if (!$("#faqQ").value.trim()) clearSearchBox("faq");
  });
  $("#faqSearchForm").addEventListener("submit", (e) => {
    e.preventDefault();
    onFaqInput.cancel();
    const v = $("#faqQ").value.trim();
    activeTab.draftFaqQ = null;
    if (!v) {
      clearSearchBox("faq");
      return;
    }
    S.view = "results";
    S.faqS.filters.query = v;
    runFaq({ fresh: true, tab: activeTab, recordHistory: true });
    renderAll();
  });

  cancelInputDebounces = () => {
    onSearchInput.cancel();
    onArchiveInput.cancel();
    onFaqInput.cancel();
  };

  const historyBtn = $("#historyBtn");
  if (historyBtn) historyBtn.addEventListener("click", toggleHistoryPop);
  const tabsBar = $("#searchTabsBar");
  if (tabsBar) {
    tabsBar.addEventListener("dblclick", (e) => {
      if (e.target === tabsBar) createSearchTab({ source: activeTab ? activeTab.source : "touch", activate: true, focusSearch: true });
    });
  }

  $("#filterToggle").addEventListener("click", toggleFilters);
  $("#conn").addEventListener("click", () => { if (S.connected === false) openTouchHome(); });
  $("#arConn").addEventListener("click", () => openArHome());
  $("#themeBtn").addEventListener("click", toggleTheme);
  const soloThemeBtn = $("#soloThemeBtn");
  if (soloThemeBtn) soloThemeBtn.addEventListener("click", toggleTheme);
  const fontSizeBtn = $("#fontSizeBtn");
  if (fontSizeBtn) fontSizeBtn.addEventListener("click", cycleFontSize);
  const soloFontSizeBtn = $("#soloFontSizeBtn");
  if (soloFontSizeBtn) soloFontSizeBtn.addEventListener("click", cycleFontSize);
  const updatesBtn = $("#updatesBtn");
  if (updatesBtn) updatesBtn.addEventListener("click", () => openUpdates(ctx));
  const soloUpdatesBtn = $("#soloUpdatesBtn");
  if (soloUpdatesBtn) soloUpdatesBtn.addEventListener("click", () => openUpdates(ctx));
  $("#diagBtn").addEventListener("click", () => openDiag(ctx));
  const soloDiagBtn = $("#soloDiagBtn");
  if (soloDiagBtn) soloDiagBtn.addEventListener("click", () => openDiag(ctx));
  const soloBack = $("#soloBack");
  if (soloBack) soloBack.addEventListener("click", () => { leaveSolo(); const b = $("#q"); if (b) b.focus(); });

  $("#sidebar").addEventListener("focusout", (e) => {
    if (pendingSidebar && !(e.relatedTarget && $("#sidebar").contains(e.relatedTarget))) setTimeout(refreshSidebar, 0);
  });
  document.addEventListener("keydown", onKey);

  let calibrated = false;
  const start = async () => {
    if (!calibrated) {
      calibrated = true;
      await reloadCalibration();
      refreshSidebar();
    }
    const p = search({ tab: activeTab, recordHistory: false });
    const m = /[#&]t=(\d{5,10}[A-Za-z]?)/.exec(location.hash);
    if (S.solo && openReq) await openTicket(openReq.id, openReq.row, { force: true, tab: activeTab });
    else if (m) await openTicket(m[1], null, { tab: activeTab });
    await p;
  };

  window.addEventListener("focus", async () => {
    maybeAutoCheckUpdates();
    if (S.connected === false && (await checkConnection())) start();
    else if ((S.arConnected !== true || S.storico.error) && (await checkArConnection())) {
      if (S.current && activeTab.currentError && activeTab.currentError.row && activeTab.currentError.row.source === "storico") {
        openTicket(S.current, activeTab.currentError.row, { force: true, tab: activeTab });
      }
      if (S.storico.error) runStorico({ fresh: true, tab: activeTab });
    }
  });

  if (await checkConnection()) {
    await start();
  } else {
    if (!S.error) S.error = new AuthError();
    renderAll();
    if (S.solo && openReq) openTicket(openReq.id, openReq.row, { force: true, tab: activeTab });
  }
}

await init().catch((e) => {
  log("avvio: " + e.message);
  document.getElementById("results").appendChild(h("div", { class: "err-box" }, "Errore all'avvio: " + e.message));
});
