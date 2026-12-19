// Pannello dei filtri (Opzione B: visibile di default accanto ai risultati, richiudibile dal tasto Filtri).

import { h, clear, icon } from "./dom.js";
import { STATUS_GROUPS, STATUSES, statusesOfGroup, PRIORITIES } from "../lib/statuses.js";
import { isoDay, debounce } from "../lib/util.js";
import { DEF, ruleFor } from "../lib/filters.js";
import { orderSavedForSource } from "../lib/saved.js";

const SAVED_SOURCE_META = {
  touch: { short: "T", label: "HDA Touch" },
  storico: { short: "RA", label: "Ricerca avanzata" },
  kb: { short: "KB", label: "Knowledge Base" },
  faq: { short: "FQ", label: "FAQ" },
};

function savedSection(ctx, activeSource) {
  const { S, ui } = ctx;
  if (!S.saved || !S.saved.length) return null;
  const ordered = orderSavedForSource(S.saved, activeSource);
  return section("saved", "Ricerche salvate", S.saved.length, ui.openSections.saved ?? true,
    h("div", { class: "presets" }, ordered.map(({ rec, index, source }) => {
      const meta = SAVED_SOURCE_META[source] || SAVED_SOURCE_META.touch;
      return h("span", { class: "chip saved-chip" + (source === activeSource ? " same-src" : "") },
        h("span", {
          class: "saved-chip-main",
          style: { cursor: "pointer" },
          title: `Applica ricerca salvata (${meta.label})`,
          onclick: () => ctx.applySaved(index),
        },
          h("span", { class: `saved-src src-${source}` }, meta.short),
          h("span", { class: "saved-name" }, rec.name)),
        h("button", { type: "button", title: "Elimina", onclick: () => ctx.deleteSaved(index) }, "×"));
    })), ctx);
}

function personalTagsSection(ctx) {
  if (!ctx || typeof ctx.allAnnotationTags !== "function") return null;
  const tags = ctx.allAnnotationTags();
  const notesCount = typeof ctx.annotationNotesCount === "function" ? ctx.annotationNotesCount() : 0;
  if (!tags.length && !notesCount) return null;
  const activeTag = ctx.S.view === "favorites" ? ctx.S.favFilters.tag : ctx.S.view === "archive" ? ctx.S.archiveFilters.tag : "";
  const activeNotes = (ctx.S.view === "favorites" && ctx.S.favFilters.onlyNotes) || (ctx.S.view === "archive" && ctx.S.archiveFilters.onlyNotes);
  const listWrap = h("div", { class: "presets" });
  const drawTags = (q = "") => {
    clear(listWrap);
    const low = String(q || "").trim().toLowerCase();
    const shown = low ? tags.filter((t) => t.tag.toLowerCase().includes(low)) : tags;
    for (const t of shown) {
      const on = activeTag && activeTag.toLowerCase() === t.tag.toLowerCase();
      listWrap.appendChild(
        h("button", {
          type: "button",
          class: "preset user-tag-pill" + (on ? " on" : ""),
          title: `Mostra tutti gli elementi con etichetta «${t.tag}»`,
          onclick: () => ctx.pickTag && ctx.pickTag(on ? "" : t.tag),
        }, icon("tag"), h("span", null, t.tag), h("span", { class: "tag-n" }, String(t.count))),
      );
    }
    if (notesCount && (!low || "note".includes(low))) {
      listWrap.appendChild(
        h("button", {
          type: "button",
          class: "preset user-tag-pill" + (activeNotes ? " on" : ""),
          title: "Mostra tutti gli elementi con una nota personale",
          onclick: () => ctx.pickOnlyNotes && ctx.pickOnlyNotes(!activeNotes),
        }, icon("note"), h("span", null, "Con note"), h("span", { class: "tag-n" }, String(notesCount))),
      );
    }
    if (!listWrap.childNodes.length) {
      listWrap.appendChild(h("span", { class: "hint" }, "Nessuna etichetta trovata."));
    }
  };
  drawTags();
  const body = [];
  if (tags.length > 8) {
    const inp = h("input", { class: "input", type: "search", placeholder: "Filtra etichette…" });
    inp.addEventListener("input", () => drawTags(inp.value));
    body.push(inp);
  }
  body.push(listWrap);
  return section("personalTags", "Etichette e note personali", tags.length || notesCount, ctx.ui.openSections.personalTags ?? false, body, ctx);
}

/** Casella con suggerimenti e valori scelti come "gettoni" */
function tokenInput({ values, onChange, search, placeholder, minChars = 0 }) {
  const sameId = (a, b) => String(a || "").trim().toUpperCase() === String(b || "").trim().toUpperCase();
  let items = (values || []).slice();
  let opts = [];
  let optsQ = null; // testo per cui sono arrivati i suggerimenti in `opts`
  let active = -1;
  let seq = 0;
  let inflightAc = null;
  const input = h("input", { type: "text", placeholder: items.length ? "" : placeholder, "aria-autocomplete": "list" });
  const box = h("div", { class: "tokens" });
  const sug = h("div", { class: "suggest", hidden: true, role: "listbox" });

  function abortInflight() {
    if (inflightAc) {
      try { inflightAc.abort(); } catch { /* */ }
      inflightAc = null;
    }
  }
  function draw() {
    clear(box);
    for (const it of items) {
      box.appendChild(
        h("span", { class: "token", title: it.label + (it.id ? ` (${it.id})` : "") },
          h("span", null, it.label || it.id),
          h("button", { type: "button", "aria-label": "Togli " + (it.label || it.id), onclick: (e) => { e.stopPropagation(); items = items.filter((x) => !sameId(x.id, it.id)); draw(); onChange(items); } }, "×")),
      );
    }
    input.placeholder = items.length ? "" : placeholder;
    box.classList.toggle("has-val", items.length > 0);
    box.appendChild(input);
    box.appendChild(sug);
  }
  function drawSug(loading) {
    clear(sug);
    // risposta arrivata dopo che si è cliccato altrove: l'elenco non deve riaprirsi da solo
    if (document.activeElement !== input) {
      sug.hidden = true;
      return;
    }
    const q = input.value.trim();
    sug.hidden = false;
    if (loading && !opts.length) {
      sug.appendChild(h("div", { class: "empty" }, "Cerco…"));
      return;
    }
    if (!opts.length) {
      const msg = minChars >= 2 && q.length < minChars
        ? `Scrivi almeno ${minChars} caratteri per cercare`
        : q ? "Nessun risultato" : "Scrivi per cercare";
      sug.appendChild(h("div", { class: "empty" }, msg));
      return;
    }
    opts.forEach((o, i) => {
      const meta = [o.type, o.group, o.code, o.city].filter(Boolean).join(" · ");
      const tip = [o.label, o.group, o.code || o.id].filter(Boolean).join(" — ");
      sug.appendChild(
        h("div", { class: "opt" + (i === active ? " active" : ""), role: "option", title: tip, onmousedown: (e) => { e.preventDefault(); pick(o); } },
          h("span", null, o.label),
          meta ? h("small", null, meta) : null),
      );
    });
    if (loading && minChars >= 2 && q.length >= minChars) {
      sug.appendChild(h("div", { class: "empty" }, "Cerco sul portale…"));
    }
  }
  const run = debounce(async () => {
    abortInflight();
    const my = ++seq;
    const ac = new AbortController();
    inflightAc = ac;
    drawSug(true);
    try {
      const q = input.value.trim();
      const res = await search(q, ac.signal);
      if (my !== seq || ac.signal.aborted) return;
      inflightAc = null;
      opts = (res || []).filter((o) => o && !items.some((x) => sameId(x.id, o.id)));
      optsQ = q;
      active = opts.length ? 0 : -1;
      drawSug(false);
    } catch (e) {
      if ((e && e.name === "AbortError") || my !== seq || ac.signal.aborted) return;
      inflightAc = null;
      opts = [];
      optsQ = null;
      active = -1;
      clear(sug).appendChild(h("div", { class: "empty" }, "Errore: " + e.message));
    }
  }, 220);
  function cancelInflight() {
    run.cancel();
    seq++;
    abortInflight();
  }
  function pick(o) {
    cancelInflight();
    const id = String(o.id || "").trim();
    if (id && !items.some((x) => sameId(x.id, id))) items.push({ id, label: o.label });
    input.value = "";
    opts = [];
    optsQ = null;
    sug.hidden = true;
    draw();
    onChange(items);
    input.focus();
  }
  input.addEventListener("input", () => {
    abortInflight();
    run();
  });
  input.addEventListener("focus", run);
  input.addEventListener("blur", () => {
    cancelInflight();
    setTimeout(() => (sug.hidden = true), 120);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { active = Math.min(opts.length - 1, active + 1); drawSug(false); e.preventDefault(); }
    else if (e.key === "ArrowUp") { active = Math.max(0, active - 1); drawSug(false); e.preventDefault(); }
    // Invio sceglie solo un suggerimento visibile e arrivato per il testo scritto ora
    else if (e.key === "Enter") { if (!sug.hidden && opts[active] && optsQ === input.value.trim()) { pick(opts[active]); e.preventDefault(); } }
    else if (e.key === "Escape") {
      // Il primo Esc chiude solo i suggerimenti (non il ticket aperto nel lettore); il secondo arriva a main.js
      if (!sug.hidden) e.stopPropagation();
      cancelInflight();
      sug.hidden = true;
      opts = [];
      optsQ = null;
      active = -1;
    }
    else if (e.key === "Backspace" && !input.value && items.length) { items.pop(); draw(); onChange(items); }
  });
  box.addEventListener("click", () => input.focus());
  draw();
  return box;
}

function section(id, title, count, open, body, ctx) {
  const d = h("details", { class: "fsec", open: open ? true : null, dataset: { sec: id } },
    h("summary", null, icon("chevron"), title, count ? h("span", { class: "count" }, String(count)) : null),
    h("div", { class: "fbody" }, body));
  d.addEventListener("toggle", () => (ctx.ui.openSections[id] = d.open));
  return d;
}

function field(label, control, hint) {
  return h("div", { class: "field" }, h("div", { class: "flabel" }, label), control, hint ? h("div", { class: "hint" }, hint) : null);
}

// Campi di testo con una modifica ancora in attesa del debounce: main.js li applica prima di cambiare scheda
const pendingInputs = new Set();

/** Applica subito le modifiche in attesa nei campi di testo della barra laterale (alla scheda che li ha disegnati). */
export function flushSidebarInputs() {
  const list = [...pendingInputs];
  pendingInputs.clear();
  for (const flush of list) flush();
}

/**
 * Debounce di un campo della barra laterale. `ownerNow` dà i filtri della scheda attiva: il valore si applica solo se
 * sono ancora quelli che c'erano quando il campo è stato disegnato (dopo un cambio scheda, «Azzera tutto» o una
 * ricerca ripresa dalla cronologia non finisce nei filtri di un'altra scheda).
 */
function fieldDebounce(ownerNow, fn, ms) {
  const owner = ownerNow();
  const run = () => {
    pendingInputs.delete(flush);
    if (ownerNow() === owner) fn();
  };
  const d = debounce(run, ms);
  const flush = () => { d.cancel(); run(); };
  const apply = () => { pendingInputs.add(flush); d(); };
  apply.cancel = () => { pendingInputs.delete(flush); d.cancel(); };
  return apply;
}

function textField(ctx, key, placeholder) {
  const inp = h("input", { class: "input", type: "text", value: ctx.S.filters[key] || "", placeholder });
  const apply = fieldDebounce(() => ctx.S.filters, () => ctx.setFilter(key, inp.value), 600);
  inp.addEventListener("input", apply);
  inp.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    apply.cancel();
    ctx.setFilter(key, inp.value, true);
  });
  return inp;
}

function liveTextInput(value, placeholder, onApply, { delay = 500, inputmode = null, owner = () => null } = {}) {
  const inp = h("input", { class: "input", type: "text", inputmode, value: value || "", placeholder });
  const apply = fieldDebounce(owner, () => onApply(inp.value), delay);
  inp.addEventListener("input", apply);
  inp.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    apply.cancel();
    onApply(inp.value, true);
  });
  return inp;
}

const okDay = (v) => !v || /^(19[89]\d|20\d\d)-\d\d-\d\d$/.test(v);

function standardDatePresets() {
  const now = new Date();
  const y = now.getFullYear();
  return [
    ["7 giorni", isoDay(new Date(now.getTime() - 7 * 864e5)), ""],
    ["30 giorni", isoDay(new Date(now.getTime() - 30 * 864e5)), ""],
    ["12 mesi", isoDay(new Date(y - 1, now.getMonth(), now.getDate())), ""],
    ["Quest'anno", `${y}-01-01`, ""],
    ["Anno scorso", `${y - 1}-01-01`, `${y - 1}-12-31`],
  ];
}

function multiPills(selected, options, onChange) {
  const sel = new Set((selected || []).map(String));
  return h("div", { class: "seg" },
    options.map((o) => {
      const id = String(o.id);
      const on = sel.has(id);
      return h("button", {
        type: "button",
        class: "preset" + (on ? " on" : ""),
        "aria-pressed": on ? "true" : "false",
        onclick: () => {
          const next = new Set(sel);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          onChange([...next]);
        },
      }, o.label);
    }));
}

function statusBlock(ctx) {
  const sel = new Set(ctx.S.filters.statuses);
  const groups = h("div", { class: "status-groups" });
  for (const g of STATUS_GROUPS) {
    const ids = statusesOfGroup(g.key);
    const n = ids.filter((i) => sel.has(i)).length;
    const btn = h("button", {
      type: "button",
      class: `sg ${g.key}` + (n === ids.length ? " on" : n ? " on partial" : ""),
      "aria-pressed": n === ids.length ? "true" : "false",
      title: n === ids.length ? "Togli " + g.label : "Mostra solo/aggiungi " + g.label,
      onclick: () => {
        const s = new Set(ctx.S.filters.statuses);
        if (n === ids.length) ids.forEach((i) => s.delete(i));
        else ids.forEach((i) => s.add(i));
        ctx.setFilter("statuses", [...s]);
      },
    }, g.label);
    groups.appendChild(btn);
  }
  const list = h("div", { class: "status-list", hidden: !ctx.ui.statusDetail });
  for (const g of STATUS_GROUPS) {
    list.appendChild(h("h4", null, g.label));
    for (const id of statusesOfGroup(g.key)) {
      const cb = h("input", { type: "checkbox", checked: sel.has(id) ? true : null });
      cb.addEventListener("change", () => {
        const s = new Set(ctx.S.filters.statuses);
        cb.checked ? s.add(id) : s.delete(id);
        ctx.setFilter("statuses", [...s]);
      });
      list.appendChild(h("label", { class: "check" }, cb, STATUSES[id].it));
    }
  }
  const toggle = h("button", { type: "button", class: "linkbtn", onclick: () => { ctx.ui.statusDetail = !ctx.ui.statusDetail; list.hidden = !ctx.ui.statusDetail; toggle.textContent = ctx.ui.statusDetail ? "Nascondi i singoli stati" : "Scegli i singoli stati"; } }, ctx.ui.statusDetail ? "Nascondi i singoli stati" : "Scegli i singoli stati");
  return h("div", null, groups, h("div", { class: "hint", style: { marginTop: "6px" } }, sel.size ? "" : "Nessuno scelto = tutti gli stati, anche i ticket chiusi."), toggle, list);
}

function checks(ctx, key, entries) {
  const sel = new Set(ctx.S.filters[key]);
  return h("div", null, entries.map(([id, label]) => {
    const cb = h("input", { type: "checkbox", checked: sel.has(id) ? true : null });
    cb.addEventListener("change", () => {
      const s = new Set(ctx.S.filters[key]);
      cb.checked ? s.add(id) : s.delete(id);
      ctx.setFilter(key, [...s]);
    });
    return h("label", { class: "check" }, cb, label);
  }));
}

function uncertain(ctx, key) {
  const r = ruleFor(DEF[key], ctx.S.calib);
  if (r.source === "predefinito") return "Formato da confermare: usalo una volta in Touch e l'estensione lo imparerà.";
  return null;
}

/** Filtri della scheda Ricerca avanzata (Area Riservata — archivio completo, non cerca per parole). */
function renderStoricoSidebar(ctx) {
  const f = ctx.S.storico.filters;
  const el = clear(document.getElementById("sidebar"));
  el.dataset.source = "storico";
  el.appendChild(h("div", { class: "side-head" }, h("h2", null, "Filtri Ricerca avanzata"), h("button", { class: "linkbtn", onclick: () => ctx.storicoReset() }, "Azzera tutto")));
  const savedEl = savedSection(ctx, "storico");
  if (savedEl) el.appendChild(savedEl);
  el.appendChild(h("div", { class: "side-note src-storico" },
    "Ricerca avanzata dell'Area Riservata: contiene tutti i ticket storici, anche prima del 2024. Non cerca per parole; scegli il periodo nella barra sopra i risultati."));

  const text = (key, placeholder, clean = (v) => v.trim()) => {
    const inp = h("input", { class: "input", type: "text", inputmode: key === "number" || key === "clientCode" ? "numeric" : null, value: f[key] || "", placeholder });
    const apply = () => clean(inp.value) !== (f[key] || "") && ctx.storicoSetFilter(key, clean(inp.value));
    inp.addEventListener("change", apply);
    inp.addEventListener("keydown", (e) => e.key === "Enter" && (e.preventDefault(), apply()));
    return inp;
  };
  const one = (v) => (v ? [v] : []);

  el.appendChild(h("div", { class: "fbody plain" },
    field("Numero ticket", text("number", "es. 5123456", (v) => v.replace(/\D/g, ""))),
    field("Stato", h("div", { class: "seg" },
      [["", "Tutti"], ["A", "Aperti"], ["C", "Chiusi"]].map(([v, name]) =>
        h("button", { type: "button", class: "preset" + ((f.statoBase || "") === v ? " on" : ""), onclick: () => (f.statoBase || "") !== v && ctx.storicoSetFilter("statoBase", v) }, name)))),
    field("Cliente (codice)", text("clientCode", "es. 1234", (v) => v.replace(/\D/g, "")), "Il codice del cliente, come nella Ricerca avanzata del portale."),
    field("Gruppo", tokenInput({
      values: one(f.group ? { id: f.group, label: ctx.S.stLookups.groups[f.group] || f.groupLabel || f.group } : null),
      placeholder: "es. Paghe Web P…",
      onChange: (v) => { const g = v[v.length - 1]; ctx.storicoSetFilter({ group: g ? g.id : "", groupLabel: g ? g.label : "" }); },
      search: (q) => ctx.storicoLookup("groups", q),
    })),
    field("Operatore", tokenInput({
      values: one(f.operator),
      placeholder: "Nome operatore…",
      onChange: (v) => ctx.storicoSetFilter("operator", v[v.length - 1] || null),
      search: (q) => ctx.storicoLookup("operators", q),
    }), "Operatori già comparsi nei risultati di Ricerca avanzata.")));
  const tagsEl = personalTagsSection(ctx);
  if (tagsEl) el.appendChild(tagsEl);
}

/** Filtri della scheda Knowledge Base (HD Touch — Articoli Knowledge Base). */
function renderKbSidebar(ctx) {
  const f = ctx.S.kbS.filters;
  const kbOwner = () => ctx.S.kbS.filters;
  const el = clear(document.getElementById("sidebar"));
  el.dataset.source = "kb";
  const ui = ctx.ui;
  const n = (...keys) => keys.reduce((a, k) => a + (Array.isArray(f[k]) ? f[k].length : f[k] ? 1 : 0), 0);

  el.appendChild(h("div", { class: "side-head" }, h("h2", null, "Filtri Knowledge Base"), h("button", { class: "linkbtn", onclick: () => ctx.kbReset() }, "Azzera tutto")));
  const savedEl = savedSection(ctx, "kb");
  if (savedEl) el.appendChild(savedEl);
  el.appendChild(h("div", { class: "side-note src-kb" },
    "Articoli Knowledge Base aggiornati di HDA Touch. Scrivi parole o un codice (es. KB25631HR) nella barra in alto, oppure filtra qui sotto."));

  const wild = ctx.S.settings.autoWildcard !== false;
  el.appendChild(h("div", { class: "fbody plain", style: { marginBottom: "10px" } },
    field("Parole della casella in alto",
      h("div", { class: "seg" },
        h("button", { type: "button", class: "preset" + (wild ? " on" : ""), onclick: () => ctx.setAutoWildcard(true) }, "Con varianti (*)"),
        h("button", { type: "button", class: "preset" + (!wild ? " on" : ""), onclick: () => ctx.setAutoWildcard(false) }, "Esatte")))));

  const kbStatuses = ctx.kb ? ctx.kb.statuses : [];
  const kbTypes = ctx.kb ? ctx.kb.types : [];
  const kbLanguages = ctx.kb ? ctx.kb.languages : [];

  el.appendChild(section("kbStatus", "Stato, tipo e allegati", n("statuses", "types", "hasAttachments"), ui.openSections.kbStatus ?? true, [
    field("Stato", multiPills(f.statuses, kbStatuses, (v) => ctx.kbSetFilter("statuses", v)),
      f.statuses.length ? null : "Nessuno scelto = tutti gli stati."),
    field("Tipo", multiPills(f.types, kbTypes, (v) => ctx.kbSetFilter("types", v))),
    field("Allegati", h("div", { class: "seg" },
      [["", "Tutti"], ["true", "Con allegati"], ["false", "Senza allegati"]].map(([v, label]) =>
        h("button", { type: "button", class: "preset" + ((f.hasAttachments || "") === v ? " on" : ""), onclick: () => (f.hasAttachments || "") !== v && ctx.kbSetFilter("hasAttachments", v) }, label)))),
  ], ctx));

  el.appendChild(section("kbClass", "Prodotto e classificazione", n("products", "version", "topics", "folders"), ui.openSections.kbClass ?? true, [
    field("Prodotto", tokenInput({
      values: f.products,
      placeholder: "es. Paghe Infinity…",
      onChange: (v) => ctx.kbSetFilter("products", v),
      search: (q) => ctx.lookups.search("services", q),
    })),
    field("Versione Prodotto", liveTextInput(f.version, "es. 26.12.00", (v) => ctx.kbSetFilter("version", v), { owner: kbOwner })),
    field("Argomento", tokenInput({
      values: f.topics,
      placeholder: "Cerca argomento…",
      onChange: (v) => ctx.kbSetFilter("topics", v),
      search: (q) => ctx.lookups.search("catalogItems", q),
    })),
    field("Cartella", tokenInput({
      values: f.folders,
      placeholder: "es. HR › Paghe…",
      onChange: (v) => ctx.kbSetFilter("folders", v),
      search: (q) => ctx.lookups.search("catalogFolders", q),
    })),
  ], ctx));

  el.appendChild(section("kbText", "Titolo, codice e lingua", n("title", "code", "languages"), ui.openSections.kbText ?? false, [
    field("Titolo contiene", liveTextInput(f.title, "parole del titolo…", (v) => ctx.kbSetFilter("title", v), { owner: kbOwner })),
    field("Codice articolo", liveTextInput(f.code, "es. KB25631HR", (v) => ctx.kbSetFilter("code", v), { owner: kbOwner })),
    field("Lingua", multiPills(f.languages, kbLanguages.slice(0, 8), (v) => ctx.kbSetFilter("languages", v))),
  ], ctx));
  const tagsEl = personalTagsSection(ctx);
  if (tagsEl) el.appendChild(tagsEl);
}

/** Filtri della scheda FAQ (HD Touch — Faqs; Categoria e Tags omessi perché non funzionanti in Touch). */
function renderFaqSidebar(ctx) {
  const f = ctx.S.faqS.filters;
  const faqOwner = () => ctx.S.faqS.filters;
  const el = clear(document.getElementById("sidebar"));
  el.dataset.source = "faq";
  const ui = ctx.ui;
  const n = (...keys) => keys.reduce((a, k) => a + (Array.isArray(f[k]) ? f[k].length : String(f[k] ?? "").trim() !== "" ? 1 : 0), 0);

  el.appendChild(h("div", { class: "side-head" }, h("h2", null, "Filtri FAQ"), h("button", { class: "linkbtn", onclick: () => ctx.faqReset() }, "Azzera tutto")));
  const savedEl = savedSection(ctx, "faq");
  if (savedEl) el.appendChild(savedEl);
  el.appendChild(h("div", { class: "side-note src-faq" },
    "La barra in alto cerca in Domanda e Risposta insieme (con più parole, singolare/plurale e attinenza). Qui sotto trovi anche i campi separati di HD Touch."));

  const faqStatuses = ctx.faq ? ctx.faq.statuses : [];

  el.appendChild(section("faqText", "Domanda, Risposta e Codice", n("question", "answer", "code"), ui.openSections.faqText ?? true, [
    field("Domanda", liveTextInput(f.question, "Parole nella domanda…", (v) => ctx.faqSetFilter("question", v), { owner: faqOwner }),
      "Filtro separato di HD Touch sul campo Domanda."),
    field("Risposta", liveTextInput(f.answer, "Parole nella risposta…", (v) => ctx.faqSetFilter("answer", v), { owner: faqOwner }),
      "Filtro separato di HD Touch sul campo Risposta."),
    field("Codice", liveTextInput(f.code, "es. FAQ25598HR", (v) => ctx.faqSetFilter("code", v), { owner: faqOwner })),
  ], ctx));

  el.appendChild(section("faqClass", "Stato, cartella e catalogo", n("statuses", "folders", "catalogItems", "importance"), ui.openSections.faqClass ?? true, [
    field("Stato", multiPills(f.statuses, faqStatuses, (v) => ctx.faqSetFilter("statuses", v)),
      f.statuses.length ? null : "Nessuno scelto = tutti gli stati."),
    field("Cartella", tokenInput({
      values: f.folders,
      placeholder: "es. HR › Paghe…",
      onChange: (v) => ctx.faqSetFilter("folders", v),
      search: (q) => ctx.lookups.search("catalogFolders", q),
    })),
    field("Elemento di catalogo", tokenInput({
      values: f.catalogItems,
      placeholder: "Cerca elemento…",
      onChange: (v) => ctx.faqSetFilter("catalogItems", v),
      search: (q) => ctx.lookups.search("catalogItems", q),
    })),
    field("Importanza (minima)", (() => {
      const inp = h("input", { class: "input", type: "number", min: "0", step: "1", value: f.importance ?? "", placeholder: "es. 1" });
      const apply = fieldDebounce(faqOwner, () => ctx.faqSetFilter("importance", inp.value.trim()), 450);
      inp.addEventListener("input", apply);
      inp.addEventListener("change", () => { apply.cancel(); ctx.faqSetFilter("importance", inp.value.trim()); });
      return inp;
    })()),
  ], ctx));
  const tagsEl = personalTagsSection(ctx);
  if (tagsEl) el.appendChild(tagsEl);
}

export function renderSidebar(ctx) {
  const { S, ui } = ctx;
  if (S.source === "storico") return renderStoricoSidebar(ctx);
  if (S.source === "kb") return renderKbSidebar(ctx);
  if (S.source === "faq") return renderFaqSidebar(ctx);

  const f = S.filters;
  const el = clear(document.getElementById("sidebar"));
  el.dataset.source = "touch";
  const n = (...keys) => keys.reduce((a, k) => a + (Array.isArray(f[k]) ? f[k].length : f[k] ? 1 : 0), 0);

  el.appendChild(h("div", { class: "side-head" }, h("h2", null, "Filtri HDA Touch"), h("button", { class: "linkbtn", onclick: () => ctx.resetFilters() }, "Azzera tutto")));
  const savedEl = savedSection(ctx, "touch");
  if (savedEl) el.appendChild(savedEl);

  const wild = S.settings.autoWildcard !== false;
  el.appendChild(h("div", { class: "fbody plain", style: { marginBottom: "10px" } },
    field("Parole della casella in alto",
      h("div", { class: "seg" },
        h("button", { type: "button", class: "preset" + (wild ? " on" : ""), title: "Ogni parola vale anche al plurale e per le parole che iniziano allo stesso modo: «centro di costo» si cerca come «centr* di cost*»", onclick: () => ctx.setAutoWildcard(true) }, "Con varianti (*)"),
        h("button", { type: "button", class: "preset" + (!wild ? " on" : ""), title: "Le parole si cercano scritte esattamente così. Puoi sempre mettere l'asterisco a mano dove serve.", onclick: () => ctx.setAutoWildcard(false) }, "Esatte")),
      wild ? "L'asterisco lo mette l'app: «centro di costo» → centr* di cost*." : "Si cercano le parole esatte. Puoi mettere l'asterisco a mano.")));

  el.appendChild(section("status", "Stato", n("statuses"), ui.openSections.status ?? true, statusBlock(ctx), ctx));

  const me = ctx.hda.currentUserId;
  const myGroupId = S.caps && S.caps.defaultGroupId;
  el.appendChild(section("people", "Gruppi e persone", n("ownerGroups", "participatingGroups", "assigned", "ownerUsers", "modifiedBy"), ui.openSections.people ?? true, [
    field("Gruppo di lavoro (Gruppo owner)", tokenInput({ values: f.ownerGroups, placeholder: "es. Paghe Infinity…", onChange: (v) => ctx.setFilter("ownerGroups", v), search: (q) => ctx.lookups.search("groups", q) }),
      "Il «Gruppo owner» del ticket in Touch."),
    field("Gruppo partecipante", tokenInput({ values: f.participatingGroups, placeholder: "es. Paghe Infinity…", onChange: (v) => ctx.setFilter("participatingGroups", v), search: (q) => ctx.lookups.search("groups", q) }),
      h("div", { class: "hint-row" },
        h("span", null, "Ticket a cui il gruppo ha partecipato (owner, in carico o lavorati dai suoi operatori)."),
        myGroupId
          ? h("button", {
              type: "button",
              class: "linkbtn",
              onclick: () => {
                const knownLabel = ctx.lookups.label("groups", myGroupId);
                ctx.setFilter("participatingGroups", [{ id: myGroupId, label: knownLabel || myGroupId }], true);
                if (!knownLabel) {
                  ctx.lookups.loadFull("groups").then(() => {
                    const resolved = ctx.lookups.label("groups", myGroupId);
                    const cur = ctx.S.filters.participatingGroups || [];
                    if (resolved && cur.some((g) => g.id === myGroupId && g.label === myGroupId)) {
                      ctx.S.filters.participatingGroups = cur.map((g) => (g.id === myGroupId ? { id: myGroupId, label: resolved } : g));
                      // Passa da refreshSidebar: non ridisegna mentre si scrive in un altro campo (lo fa all'uscita)
                      if (typeof ctx.refreshSidebar === "function") ctx.refreshSidebar();
                      else renderSidebar(ctx);
                      for (const sp of document.querySelectorAll("#results .chips .chip > span")) {
                        if (sp.textContent.includes(myGroupId)) {
                          sp.textContent = sp.textContent.replaceAll(myGroupId, resolved);
                          if (sp.parentElement) sp.parentElement.title = sp.textContent;
                        }
                      }
                    }
                  }).catch(() => {});
                }
              },
            }, "Il mio gruppo")
          : null)),
    field("Assegnato a (in carico ora)", tokenInput({ values: f.assigned, placeholder: "Operatore o gruppo…", onChange: (v) => ctx.setFilter("assigned", v), search: (q, signal) => ctx.lookups.search("people", q, { signal }) }),
      h("div", { class: "hint-row" },
        h("span", null, "Chi ha in lavorazione il ticket adesso (operatore o gruppo)."),
        me ? h("button", { type: "button", class: "linkbtn", onclick: () => ctx.setFilter("assigned", [{ id: me, label: ctx.lookups.label("users", me) || "Io" }]) }, "Solo i miei") : null)),
    field("Owner del ticket (titolare)", tokenInput({ values: f.ownerUsers, placeholder: "Nome, cognome o codice operatore…", minChars: 2, onChange: (v) => ctx.setFilter("ownerUsers", v), search: (q, signal) => ctx.lookups.search("users", q, { signal }) }),
      "Ricerca live degli operatori disponibili su Touch (titolare del ticket; può differire da Assegnato a se girato)."),
    field("Modificato da", tokenInput({ values: f.modifiedBy, placeholder: "Nome operatore…", minChars: 2, onChange: (v) => ctx.setFilter("modifiedBy", v), search: (q, signal) => ctx.lookups.search("users", q, { signal }) }),
      uncertain(ctx, "modifiedBy") || "Operatore che ha modificato o lavorato il ticket."),
  ], ctx));

  el.appendChild(section("customer", "Cliente e prodotto", n("accounts", "catalog", "classCli"), ui.openSections.customer ?? true, [
    field("Cliente", tokenInput({ values: f.accounts, placeholder: "Ragione sociale o codice…", minChars: 2, onChange: (v) => ctx.setFilter("accounts", v), search: (q, signal) => ctx.lookups.search("accounts", q, { signal }) })),
    field("Prodotto", tokenInput({ values: f.catalog, placeholder: "es. Paghe Infinity…", onChange: (v) => ctx.setFilter("catalog", v), search: (q) => ctx.lookups.search("catalog", q) })),
    field("Classificazione cliente", textField(ctx, "classCli", "es. Pro, Infinity Business Partner"), uncertain(ctx, "classCli")),
  ], ctx));

  const types = { ...(S.typesSeen || {}) };
  for (const id of f.types) if (!types[id]) types[id] = id;
  const typeEntries = Object.entries(types).sort((a, b) => a[1].localeCompare(b[1]));

  el.appendChild(section("text", "Testo, tipo e priorità", n("subject", "tag", "priorities", "types"), ui.openSections.text ?? false, [
    field("L'oggetto contiene", textField(ctx, "subject", "parole dell'oggetto"), uncertain(ctx, "subject")),
    field("Tag", textField(ctx, "tag", "tag del ticket"), uncertain(ctx, "tag")),
    field("Tipo di ticket", typeEntries.length ? checks(ctx, "types", typeEntries) : h("div", { class: "hint" }, "I tipi compaiono qui dopo la prima ricerca.")),
    field("Priorità", checks(ctx, "priorities", Object.entries(PRIORITIES)), uncertain(ctx, "priorities")),
  ], ctx));

  const caps = (S.captures || []).filter((c) => c.collection === "Incidents" && c.conditions && c.conditions.some((x) => !x.lock && x.id !== "Domain"));
  if (caps.length) {
    el.appendChild(section("touch", "Filtri usati in Touch", n("touch"), ui.openSections.touch ?? false, [
      h("div", { class: "hint" }, "Le ultime ricerche fatte nel portale."),
      h("div", { class: "learned" }, caps.slice(0, 6).map((c) => {
        const conds = c.conditions.filter((x) => !x.lock && x.id !== "Domain");
        return h("div", { class: "lrow" },
          h("code", null, conds.map((x) => `${x.id || x.property} ${x.op} ${String(x.value).slice(0, 40)}`).join(" · ")),
          h("div", null, h("button", { class: "btn btn-small", onclick: () => ctx.setFilter("touch", conds) }, "Applica"), " ",
            h("span", { class: "hint" }, new Date(c.at).toLocaleString("it-IT"))));
      })),
      f.touch.length ? h("button", { class: "linkbtn", onclick: () => ctx.setFilter("touch", []) }, "Togli i filtri di Touch") : null,
    ], ctx));
  }

  const tagsEl = personalTagsSection(ctx);
  if (tagsEl) el.appendChild(tagsEl);
}

/** Barra compatta dei filtri Date posizionata subito sopra l'elenco dei risultati per ogni fonte (e Archivio locale). */
export function renderDateBar(ctx) {
  const el = document.getElementById("dateBar");
  if (!el) return;
  const { S, ui } = ctx;
  if (S.solo || (S.view !== "results" && S.view !== "archive")) {
    el.hidden = true;
    clear(el);
    return;
  }

  clear(el);
  el.hidden = false;
  el.dataset.source = S.view === "archive" ? "archive" : S.source;

  const makeDayInput = (val, label, onVal) => {
    const inp = h("input", { class: "input db-date" + (val ? " has-val" : ""), type: "date", value: val || "", "aria-label": label, title: label });
    const sync = () => inp.classList.toggle("has-val", Boolean(inp.value));
    inp.addEventListener("input", sync);
    inp.addEventListener("change", () => { sync(); okDay(inp.value) && inp.value !== (val || "") && onVal(inp.value); });
    return inp;
  };

  const makeRangeControls = (fromVal, toVal, onSet, presets, { showClear = true, clearLabel = "Qualsiasi" } = {}) => {
    const inputs = h("div", { class: "db-range" },
      makeDayInput(fromVal, "Dal", (v) => onSet(v, toVal)),
      h("span", { class: "db-dash", "aria-hidden": "true" }, "–"),
      makeDayInput(toVal, "Al", (v) => onSet(fromVal, v)));
    const pills = h("div", { class: "db-presets" },
      presets.map(([name, a, b]) => {
        const active = (fromVal || "") === (a || "") && (toVal || "") === (b || "");
        return h("button", { type: "button", class: "preset" + (active ? " on" : ""), onclick: () => onSet(a, b) }, name);
      }),
      showClear && (fromVal || toVal)
        ? h("button", { type: "button", class: "preset db-clear", title: "Rimuovi filtro data", onclick: () => onSet("", "") }, clearLabel)
        : null);
    return [inputs, pills];
  };

  if (S.view === "archive") {
    const f = S.archiveFilters || {};
    const [inputs, pills] = makeRangeControls(
      f.dateFrom,
      f.dateTo,
      (a, b) => ctx.archiveSetFilter && ctx.archiveSetFilter({ dateFrom: a, dateTo: b }),
      standardDatePresets(),
    );
    el.append(h("span", { class: "db-lbl" }, icon("calendar"), h("span", null, "Periodo archivio")), inputs, pills);
    return;
  }

  if (S.source === "touch") {
    const f = S.filters;
    const mode = ui.touchDateMode === "updated" ? "updated" : "open";
    const hasOpen = !!(f.dateFrom || f.dateTo);
    const hasUpd = !!(f.updFrom || f.updTo);
    const kFrom = mode === "updated" ? "updFrom" : "dateFrom";
    const kTo = mode === "updated" ? "updTo" : "dateTo";
    const seg = h("div", { class: "db-seg", role: "group", "aria-label": "Campo data HDA Touch" },
      h("button", {
        type: "button",
        class: "db-seg-btn" + (mode === "open" ? " on" : ""),
        onclick: () => { ui.touchDateMode = "open"; renderDateBar(ctx); },
      }, "Aperto", hasOpen ? h("span", { class: "db-dot", title: "Filtro attivo su Aperto" }) : null),
      h("button", {
        type: "button",
        class: "db-seg-btn" + (mode === "updated" ? " on" : ""),
        onclick: () => { ui.touchDateMode = "updated"; renderDateBar(ctx); },
      }, "Aggiornato", hasUpd ? h("span", { class: "db-dot", title: "Filtro attivo su Ultimo aggiornamento" }) : null));
    const [inputs, pills] = makeRangeControls(
      f[kFrom],
      f[kTo],
      (a, b) => ctx.setFilters({ [kFrom]: a, [kTo]: b }),
      standardDatePresets(),
    );
    el.append(h("span", { class: "db-lbl" }, icon("calendar")), seg, inputs, pills);
    return;
  }

  if (S.source === "storico") {
    const f = S.storico.filters;
    const year = new Date().getFullYear();
    const presets = [
      ["Fino al 2023", "", "2023-12-31"],
      ...[2023, 2022, 2021, 2020].map((y) => [String(y), `${y}-01-01`, `${y}-12-31`]),
      ["Tutti gli anni", "", `${year}-12-31`],
    ];
    const ref = f.dateRef || "1";
    const seg = h("div", { class: "db-seg", role: "group", "aria-label": "Riferimento periodo" },
      [["1", "Ultimo aggiornamento"], ["2", "Apertura"]].map(([v, name]) =>
        h("button", { type: "button", class: "db-seg-btn" + (ref === v ? " on" : ""), onclick: () => ref !== v && ctx.storicoSetFilter("dateRef", v) }, name)));
    const [inputs, pills] = makeRangeControls(
      f.dateFrom,
      f.dateTo,
      (a, b) => ctx.storicoSetFilter({ dateFrom: a, dateTo: b }),
      presets,
      { showClear: false },
    );
    el.append(h("span", { class: "db-lbl" }, icon("calendar")), seg, inputs, pills);
    return;
  }

  if (S.source === "kb") {
    const f = S.kbS.filters;
    const [inputs, pills] = makeRangeControls(
      f.dateFrom,
      f.dateTo,
      (a, b) => ctx.kbSetFilter({ dateFrom: a, dateTo: b }),
      standardDatePresets(),
    );
    el.append(h("span", { class: "db-lbl" }, icon("calendar"), h("span", null, "Creato")), inputs, pills);
    return;
  }

  if (S.source === "faq") {
    const f = S.faqS.filters;
    const [inputs, pills] = makeRangeControls(
      f.dateFrom,
      f.dateTo,
      (a, b) => ctx.faqSetFilter({ dateFrom: a, dateTo: b }),
      standardDatePresets(),
    );
    const statusDate = makeDayInput(f.statusDateFrom, "Data cambio stato da", (v) => ctx.faqSetFilter("statusDateFrom", v));
    const statusGroup = h("div", { class: "db-extra" },
      h("span", { class: "db-lbl" }, icon("calendar"), h("span", null, "Cambio stato da")),
      statusDate,
      f.statusDateFrom ? h("button", { type: "button", class: "preset db-clear", title: "Togli data cambio stato", onclick: () => ctx.faqSetFilter("statusDateFrom", "") }, "×") : null);
    el.append(h("span", { class: "db-lbl" }, icon("calendar"), h("span", null, "Creata")), inputs, pills, statusGroup);
  }
}
