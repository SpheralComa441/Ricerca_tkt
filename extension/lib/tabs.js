// Helper puri per il sistema a schede di ricerca dell'app (titoli, stati di caricamento, conteggi, chiusura).
// Nessuna dipendenza dal DOM: testabili con node --test.

import { ticketIdFrom, displayTicketNumber } from "./util.js";
import { kbCodeFrom } from "./kb.js";

export const MAX_SEARCH_TABS = 12;

/** Vero se almeno una delle fonti della scheda ha una ricerca in corso. */
export function tabIsLoading(tab) {
  if (!tab) return false;
  return Boolean(
    tab.loading ||
    (tab.arS && tab.arS.loading) ||
    (tab.storico && tab.storico.loading) ||
    (tab.kbS && tab.kbS.loading) ||
    (tab.faqS && tab.faqS.loading),
  );
}

/** Conteggio dei risultati visibili nella vista/fonte attiva della scheda. */
export function tabResultCount(tab) {
  if (!tab) return 0;
  if (tab.view === "archive") return Array.isArray(tab.archiveHits) ? tab.archiveHits.length : 0;
  if (tab.view !== "results") return 0;
  const src = tab.source || "touch";
  if (src === "touch") {
    const nTouch = (tab.results || []).filter((r) => r && r.source !== "ar").length;
    return tab.loading ? nTouch : Math.max(nTouch, tab.touchTotal || 0);
  }
  if (src === "ar") return (tab.arS && tab.arS.results ? tab.arS.results.length : 0);
  if (src === "storico") return Math.max((tab.storico && tab.storico.total) || 0, tab.storico && tab.storico.results ? tab.storico.results.length : 0);
  if (src === "kb") return Math.max((tab.kbS && tab.kbS.total) || 0, tab.kbS && tab.kbS.results ? tab.kbS.results.length : 0);
  if (src === "faq") return Math.max((tab.faqS && tab.faqS.total) || 0, tab.faqS && tab.faqS.results ? tab.faqS.results.length : 0);
  return 0;
}

function firstFilterLabel(tab) {
  const src = tab.source || "touch";
  if (src === "touch") {
    const f = tab.filters || {};
    if (f.subject && f.subject.trim()) return f.subject.trim();
    if (Array.isArray(f.accounts) && f.accounts.length) return f.accounts[0].label || f.accounts[0].id || "Cliente";
    if (Array.isArray(f.ownerGroups) && f.ownerGroups.length) return f.ownerGroups[0].label || f.ownerGroups[0].id || "Gruppo";
    if (Array.isArray(f.participatingGroups) && f.participatingGroups.length) return f.participatingGroups[0].label || f.participatingGroups[0].id || "Gruppo";
    if (Array.isArray(f.assigned) && f.assigned.length) return f.assigned[0].label || f.assigned[0].id || "Assegnato";
    if (Array.isArray(f.ownerUsers) && f.ownerUsers.length) return f.ownerUsers[0].label || f.ownerUsers[0].id || "Owner";
    if (Array.isArray(f.catalog) && f.catalog.length) return f.catalog[0].label || f.catalog[0].id || "Prodotto";
    if (Array.isArray(f.statuses) && f.statuses.length) return "Stati filtrati";
    if (f.dateFrom || f.dateTo || f.updFrom || f.updTo) return "Periodo filtrato";
  } else if (src === "ar") {
    const f = (tab.arS && tab.arS.filters) || {};
    if (f.groupLabel || f.group) return f.groupLabel || `Gruppo ${f.group}`;
    if (f.operator && (f.operator.label || f.operator.id)) return f.operator.label || f.operator.id;
    if (f.clientCode && f.clientCode.trim()) return `Cliente ${f.clientCode.trim()}`;
    if (f.dateFrom || f.dateTo) return "Vecchio Cruscotto";
  } else if (src === "storico") {
    const f = (tab.storico && tab.storico.filters) || {};
    if (f.number && String(f.number).trim()) return `#${String(f.number).trim()}`;
    if (f.clientCode && String(f.clientCode).trim()) return `Cliente ${String(f.clientCode).trim()}`;
    if (f.groupLabel || f.group) return f.groupLabel || `Gruppo ${f.group}`;
    if (f.operator && (f.operator.label || f.operator.id)) return f.operator.label || f.operator.id;
  } else if (src === "kb") {
    const f = (tab.kbS && tab.kbS.filters) || {};
    if (f.title && f.title.trim()) return f.title.trim();
    if (f.code && f.code.trim()) return f.code.trim();
    if (tab.kbS && tab.kbS.browseAll) return "KB · Tutti";
  } else if (src === "faq") {
    const f = (tab.faqS && tab.faqS.filters) || {};
    if (f.query && f.query.trim()) return f.query.trim();
    if (f.question && f.question.trim()) return f.question.trim();
    if (f.answer && f.answer.trim()) return f.answer.trim();
    if (f.code && f.code.trim()) return f.code.trim();
    return "FAQ";
  }
  return "";
}

/** Titolo leggibile e conciso per la linguetta di una scheda di ricerca. */
export function tabTitle(tab) {
  if (!tab) return "Nuova ricerca";
  const src = tab.source || "touch";
  if (tab.view === "archive") {
    const q = String((tab.filters && tab.filters.text) || "").trim();
    return q ? `Archivio: ${q}` : "Archivio locale";
  }
  if (tab.view === "favorites") return "Preferiti";
  if (tab.view === "recent") return "Recenti";

  if (src === "faq") {
    const fq = firstFilterLabel(tab);
    return fq || "FAQ";
  }

  const text = String((tab.filters && tab.filters.text) || "").trim();
  if (text) {
    const tid = ticketIdFrom(text);
    if (tid) return `#${displayTicketNumber(tid)}`;
    const kbRef = kbCodeFrom(text);
    if (kbRef) return kbRef.code || `KB#${kbRef.kbId}`;
    return text;
  }

  const fl = firstFilterLabel(tab);
  if (fl) return fl;

  if (tab.current) {
    const row = tab.currentDoc && tab.currentDoc.row;
    if (row && row.subject) return row.subject;
    const cur = String(tab.current).trim();
    return /^(KB|FAQ)\d+$/i.test(cur) ? cur.toUpperCase() : `#${displayTicketNumber(cur)}`;
  }
  return "Nuova ricerca";
}

/**
 * Calcola il nuovo indice della scheda attiva dopo la chiusura della scheda a `closedIndex`.
 */
export function nextActiveTabIndex(lengthBeforeClose, closedIndex, activeIndex) {
  if (lengthBeforeClose <= 1) return 0;
  if (closedIndex < activeIndex) return activeIndex - 1;
  if (closedIndex === activeIndex) return Math.min(closedIndex, lengthBeforeClose - 2);
  return activeIndex;
}
