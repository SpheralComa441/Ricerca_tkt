// Finestra "Diagnostica e impostazioni".
//  - Diagnostica: prova sul portale ogni funzione usata e prepara un rapporto senza dati personali;
//  - Filtri appresi: cosa l'estensione ha imparato osservando le ricerche fatte in Touch;
//  - Impostazioni, Archivio locale, Registro.

import { h, clear, icon, toast } from "./dom.js";
import { runProbe } from "../lib/probe.js";
import { FILTER_DEFS, ruleFor } from "../lib/filters.js";
import { clearArchive, kvSet } from "../lib/store.js";
import { isLegacyTicketNumber } from "../lib/util.js";
import { isKbId } from "../lib/kb.js";
import { isFaqId } from "../lib/faq.js";
import { SORT_MAPS, SORT_SCOPE_LABELS, normalizeDefaultSorts, normalizeSort, formatSortLabel } from "../lib/sort.js";

let liveUpdatesRender = null;

export function openUpdates(ctx) {
  const dlg = document.getElementById("updatesDlg") || document.getElementById("diag");
  clear(dlg);
  const body = h("div", { class: "dlg-b" });
  const { sec, setStatus } = updatesSection(ctx);
  liveUpdatesRender = (st) => {
    if (dlg.open) setStatus(st);
  };
  dlg.onclose = () => { liveUpdatesRender = null; };
  dlg.append(
    h("div", { class: "dlg-h" }, h("h2", null, "Aggiornamenti"), h("button", { class: "btn btn-icon", title: "Chiudi", onclick: () => dlg.close() }, icon("close"))),
    body,
  );
  body.append(sec);
  dlg.showModal();
}

export function refreshOpenUpdates(st) {
  if (typeof liveUpdatesRender === "function" && st) liveUpdatesRender(st);
}

export function openDiag(ctx) {
  const dlg = document.getElementById("diag");
  clear(dlg);
  const body = h("div", { class: "dlg-b" });
  dlg.append(
    h("div", { class: "dlg-h" }, h("h2", null, "Diagnostica e impostazioni"), h("button", { class: "btn btn-icon", title: "Chiudi", onclick: () => dlg.close() }, icon("close"))),
    body,
  );
  let redrawLearned = () => {};
  let redrawLog = () => {};
  const learnedSec = learnedSection(ctx, (fn) => (redrawLearned = fn));
  const logSec = logSection(ctx, (fn) => (redrawLog = fn));
  body.append(settingsSection(ctx), probeSection(ctx, () => { redrawLearned(); redrawLog(); }), learnedSec, archiveSection(ctx), logSec);
  dlg.showModal();
}

function updatesSection(ctx) {
  const box = h("div", { class: "upd-box" }, h("div", { class: "hint" }, "Controllo stato aggiornamenti…"));
  const sec = h("section", null, h("h3", null, "Aggiornamenti automatici"), box);

  const isExt = typeof chrome !== "undefined" && chrome.runtime && typeof chrome.runtime.sendMessage === "function";
  if (!isExt) {
    clear(box);
    box.appendChild(h("div", { class: "hint" }, "Gli aggiornamenti automatici sono attivi quando l'app è caricata come estensione in Edge o Chrome."));
    return { sec, setStatus: () => {} };
  }

  let busy = false;

  function render(st) {
    clear(box);
    if (!st || st.error) {
      box.appendChild(h("div", { class: "hint" }, "Impossibile leggere lo stato aggiornamenti: " + ((st && st.error) || "errore sconosciuto")));
      return;
    }
    const lc = st.lastCheck;
    const helper = st.helper || {};
    const cfg = st.config || {};
    const hasUpd = lc && lc.status === "update_available";

    const statusPill = hasUpd
      ? h("span", { class: "upd-pill accent" }, `Nuova versione: v${lc.remoteVersion}`)
      : lc && lc.status === "up_to_date"
        ? h("span", { class: "upd-pill ok" }, "Aggiornata")
        : lc && lc.status === "auth_required"
          ? h("span", { class: "upd-pill warn" }, "Server aggiornamenti non raggiungibile")
          : lc && lc.status === "error"
            ? h("span", { class: "upd-pill warn" }, "Controllo non riuscito")
            : h("span", { class: "upd-pill" }, "Non ancora controllata");

    const helperPill = helper.available
      ? h("span", { class: "upd-pill ok", title: helper.installDir || "" }, "Helper locale attivo")
      : h("span", { class: "upd-pill warn" }, "Helper locale non attivato");

    box.appendChild(
      h("div", { class: "upd-row" },
        h("strong", null, `Versione installata: v${st.currentVersion}`),
        statusPill,
        helperPill),
    );

    if (lc && lc.commitMessage) {
      box.appendChild(h("div", { class: "hint", style: { marginTop: "0" } },
        `Ultimo aggiornamento disponibile: «${lc.commitMessage}»` + (lc.checkedAt ? ` · controllato ${new Date(lc.checkedAt).toLocaleString("it-IT")}` : "")));
    } else if (lc && lc.error) {
      box.appendChild(h("div", { class: "rd-note", style: { marginTop: "0" } }, lc.error));
    }

    const checkBtn = h("button", {
      type: "button",
      class: "btn btn-small",
      disabled: busy ? true : null,
      onclick: async () => {
        busy = true;
        checkBtn.disabled = true;
        checkBtn.textContent = "Controllo…";
        try {
          const next = await ctx.checkUpdates(false);
          busy = false;
          render(next);
          if (next && next.lastCheck && next.lastCheck.status === "update_available") {
            toast(`Nuova versione disponibile: v${next.lastCheck.remoteVersion}`, "ok");
          } else if (next && next.lastCheck && next.lastCheck.status === "up_to_date") {
            toast("Ricerca TKT è già aggiornata all'ultima versione", "ok");
          }
        } catch (e) {
          busy = false;
          toast("Controllo aggiornamenti non riuscito: " + e.message, "err", 4000);
          render(await ctx.getUpdateStatus(true).catch(() => null));
        }
      },
    }, icon("reload"), "Controlla ora");

    const applyBtn = h("button", {
      type: "button",
      class: "btn btn-small btn-primary",
      disabled: busy || !helper.available ? true : null,
      title: !helper.available
        ? "Attiva prima l'helper locale (una sola volta)"
        : helper.hasGit
          ? "Aggiorna la cartella clone Git con git pull --ff-only (se non riesce applica l'archivio ZIP come prima), poi riavvia l'estensione"
          : "Scarica e applica subito l'ultima versione, poi riavvia l'estensione",
      onclick: async () => {
        busy = true;
        applyBtn.disabled = true;
        applyBtn.textContent = "Aggiornamento in corso…";
        try {
          const r = await ctx.applyUpdate();
          if (r && r.ok) {
            toast(`Aggiornata alla v${r.version}! Riavvio automatico…`, "ok", 5000);
          } else {
            toast((r && r.error) || "Aggiornamento non riuscito", "err", 6000);
            busy = false;
            render(await ctx.getUpdateStatus(true));
          }
        } catch (e) {
          toast("Errore aggiornamento: " + e.message, "err", 5000);
          busy = false;
          render(await ctx.getUpdateStatus(true));
        }
      },
    }, icon("download"), hasUpd ? `Aggiorna a v${lc.remoteVersion}` : "Reinstalla ultima versione");

    const reloadBtn = h("button", {
      type: "button",
      class: "btn btn-small btn-subtle",
      title: "Ricarica l'estensione dalla cartella locale senza aprire edge://extensions",
      onclick: () => ctx.reloadExtension(),
    }, icon("reload"), "Ricarica estensione");

    box.appendChild(h("div", { class: "upd-row" }, checkBtn, applyBtn, reloadBtn));

    // Opzioni automatiche
    const autoCheckCb = h("input", {
      type: "checkbox",
      checked: cfg.autoCheck !== false ? true : null,
      onchange: async () => render(await ctx.saveUpdaterConfig({ autoCheck: autoCheckCb.checked })),
    });
    const autoApplyCb = h("input", {
      type: "checkbox",
      checked: cfg.autoUpdate !== false ? true : null,
      disabled: !helper.available ? true : null,
      onchange: async () => render(await ctx.saveUpdaterConfig({ autoUpdate: autoApplyCb.checked })),
    });
    box.appendChild(
      h("div", { style: { display: "grid", gap: "4px" } },
        h("label", { class: "check" }, autoCheckCb, "Controlla automaticamente nuovi aggiornamenti ogni 4 ore"),
        h("label", { class: "check" }, autoApplyCb, "Installa automaticamente gli aggiornamenti in background (richiede helper locale attivo)")),
    );

    if (cfg.autoCheck !== false && st.nextCheckAt) {
      box.appendChild(h("div", { class: "hint", style: { marginTop: "0" } },
        `Prossimo controllo automatico previsto: ${new Date(st.nextCheckAt).toLocaleString("it-IT")}`));
    }

    if (!helper.available) {
      const idCode = h("code", { class: "upd-code" }, st.extensionId || "—");
      box.appendChild(
        h("div", { class: "notice", style: { margin: "2px 0 0" } },
          h("div", { style: { fontWeight: "650", marginBottom: "6px" } }, "Attivazione una-tantum (5 secondi, senza permessi amministratore):"),
          h("ol", { class: "upd-steps" },
            h("li", null, "Apri la cartella dell'estensione sul tuo PC e fai doppio clic una sola volta su ", h("code", { class: "upd-code" }, "updater\\attiva_autoaggiornamento.bat"), "."),
            h("li", null, "Rileva da solo Edge e Chrome. Se ti chiede l'ID estensione, incolla: ", idCode, " ",
              h("button", { type: "button", class: "linkbtn", onclick: () => { navigator.clipboard.writeText(st.extensionId || ""); toast("ID estensione copiato", "ok", 1400); } }, "Copia ID")),
            h("li", null, "Torna qui e clicca ", h("button", { type: "button", class: "linkbtn", onclick: async () => render(await ctx.getUpdateStatus(true)) }, "Verifica helper"), ". Da quel momento gli aggiornamenti sono automatici!"))),
      );
    } else if (helper.installDir) {
      box.appendChild(h("div", { class: "hint", style: { marginTop: "0" } }, `Cartella aggiornata automaticamente: ${helper.installDir}` +
        (helper.hasGit ? " (clone Git: si aggiorna con git pull --ff-only; se il pull non riesce si applica l'archivio ZIP, che sovrascrive le modifiche locali ai file dell'estensione)" : "")));
    }
  }

  ctx.getUpdateStatus(true).then(render, (e) => render({ error: e.message }));
  return { sec, setStatus: (st) => { if (!busy) render(st); } };
}

function probeSection(ctx, onDone) {
  const steps = h("div", { class: "steps" });
  let report = null;
  const copyBtn = h("button", { class: "btn", disabled: true, onclick: () => { navigator.clipboard.writeText(JSON.stringify(report, null, 1)); toast("Rapporto copiato: incollalo nella chat", "ok"); } }, icon("copy"), "Copia rapporto");
  const runBtn = h("button", { class: "btn btn-primary", onclick: run }, "Avvia la diagnostica");

  function draw(list) {
    clear(steps);
    for (const s of list) {
      const done = s.ms != null;
      steps.appendChild(h("div", { class: "st" },
        h("span", { class: done ? (s.ok ? "ok" : "ko") : "" }, done ? (s.ok ? "✓" : "✗") : "…"),
        h("span", null, s.name),
        s.detail ? h("span", { class: "d" }, String(s.detail)) : null));
    }
  }

  async function run() {
    runBtn.disabled = true;
    copyBtn.disabled = true;
    try {
      const sampleTicketId =
        (ctx.S.current && !isLegacyTicketNumber(ctx.S.current) && !isKbId(ctx.S.current) && !isFaqId(ctx.S.current) ? ctx.S.current : null) ||
        (ctx.S.sampleTicket && ctx.S.sampleTicket.id) ||
        null;
      const res = await runProbe(ctx.hda, { onStep: draw, sampleTicketId, learned: ctx.S.calib.learned, captures: ctx.S.captures, log: ctx.log });
      if (res.workingContains && res.workingContains.wildcard) {
        ctx.S.caps.containsText = res.workingContains;
        ctx.S.calib.containsText = res.workingContains;
      }
      if (res.workingFullText) {
        ctx.S.caps.fullTextRule = res.workingFullText;
        ctx.S.caps.fullTextBroken = null;
        ctx.S.calib.overrides = { ...(ctx.S.calib.overrides || {}), text: { ...res.workingFullText, source: "calibrato" } };
      }
      await kvSet("caps", ctx.S.caps);
      // la configurazione appena letta aggiorna subito colonne e filtri
      if (res.config && Object.keys(res.config.mapping || {}).length) await ctx.reloadCalibration(true, res.config);
      let arDiag = null;
      if (ctx.ar && typeof ctx.ar.checkStatus === "function") {
        const arStep = { name: "Area Riservata (Ricerca avanzata)", ok: false, detail: "", ms: null };
        res.steps.push(arStep);
        draw(res.steps);
        const tAr = Date.now();
        try {
          const st = await ctx.ar.checkStatus();
          arStep.ms = Date.now() - tAr;
          arStep.ok = st.connected === true;
          arStep.detail = st.connected
            ? `collegata (${st.mode || "direct"}${st.idCenSer ? ", centro " + st.idCenSer : ""})`
            : "non collegata o sessione scaduta (clicca «Collega Area Riservata»)";
          arDiag = { connected: st.connected === true, mode: st.mode || null, origin: st.origin || ctx.ar.state.origin, idCenSer: st.idCenSer || ctx.ar.state.idCenSer || "" };
        } catch (e) {
          arStep.ms = Date.now() - tAr;
          arStep.ok = false;
          arStep.detail = e.message;
          arDiag = { connected: false, error: e.message };
        }
        draw(res.steps);
      }
      report = {
        ...res.report,
        steps: res.steps,
        transport: ctx.hda && ctx.S.connected ? "ok" : "non connesso",
        ar: arDiag,
        caps: ctx.S.caps,
        rules: Object.fromEntries(FILTER_DEFS.map((d) => { const r = ruleFor(d, ctx.S.calib); return [d.key, `${r.property} ${r.op}${r.wildcard ? " %…%" : ""}${r.extKey ? " [" + r.extKey + "]" : ""} (${r.source})`]; })),
        lookups: ctx.lookups ? ctx.lookups.sizes() : null,
      };
      copyBtn.disabled = false;
      onDone();
      const ko = res.steps.filter((s) => !s.ok).length;
      toast(ko ? `Diagnostica finita: ${ko} prove non riuscite` : "Diagnostica finita: tutto ok", ko ? "info" : "ok");
    } catch (e) {
      toast("Diagnostica interrotta: " + e.message, "err");
    } finally {
      runBtn.disabled = false;
      onDone();
    }
  }

  return h("section", null,
    h("h3", null, "Diagnostica"),
    h("p", { class: "hint" }, "Prova, solo in lettura, ogni servizio di Touch usato dall'estensione. Il rapporto contiene solo esiti, nomi di colonne e formati dei filtri: nessun nome di cliente, testo o numero di ticket. Se hai un ticket aperto viene usato come prova."),
    h("div", { style: { display: "flex", gap: "8px" } }, runBtn, copyBtn),
    steps);
}

function learnedSection(ctx, setRedraw) {
  const box = h("div", { class: "learned" });
  function draw() {
    clear(box);
    const L = ctx.S.calib.learned || {};
    const keys = Object.keys(L);
    for (const d of FILTER_DEFS) {
      const r = ruleFor(d, ctx.S.calib);
      box.appendChild(h("div", { class: "lrow" },
        h("div", null, h("b", null, d.label), " — ", h("code", null, `${r.property} ${r.op}${r.wildcard ? ' "%…%"' : ""}${r.extKey ? " [" + r.extKey + "]" : ""}`), " ",
          h("span", { class: r.source === "predefinito" ? "ko" : "ok", style: { fontSize: "11.5px" } }, r.source))));
    }
    const extra = keys.filter((k) => !FILTER_DEFS.some((d) => d.touchId === k));
    if (extra.length) box.appendChild(h("div", { class: "hint" }, "Altri filtri visti in Touch: " + extra.join(", ")));
  }
  draw();
  if (setRedraw) setRedraw(draw);
  return h("section", null,
    h("h3", null, "Filtri: come vengono inviati a Touch"),
    h("p", { class: "hint" }, "«predefinito» = formato ipotizzato. Per renderlo sicuro, apri Touch, usa quel filtro una volta nella lista ticket e l'estensione registra il formato esatto («appreso da Touch»)."),
    box,
    h("div", null, h("button", { class: "btn btn-small", onclick: async () => {
      if (!confirm("Dimenticare i filtri appresi e le ricerche registrate da Touch?")) return;
      ctx.S.calib.learned = {};
      ctx.S.captures = [];
      await kvSet("learned", {});
      await kvSet("captures", []);
      draw();
      toast("Filtri appresi azzerati", "ok");
    } }, "Dimentica i filtri appresi")));
}

function settingsSection(ctx) {
  const st = ctx.S.settings;
  const sel = (key, opts, label, hint) => {
    const s = h("select", { class: "input", style: { width: "100%" }, onchange: async () => { await ctx.saveSettings({ [key]: isNaN(+s.value) ? s.value : +s.value }); toast("Impostazione salvata", "ok", 1200); } },
      opts.map(([v, l]) => h("option", { value: v, selected: String(st[key]) === String(v) ? true : null }, l)));
    return h("div", { class: "field" }, h("label", null, label), s, hint ? h("div", { class: "hint" }, hint) : null);
  };
  const themeSel = h("select", {
    class: "input",
    style: { width: "100%" },
    onchange: async () => {
      await ctx.setTheme(themeSel.value);
      toast(themeSel.value === "light" ? "Tema chiaro attivato" : "Tema scuro attivato", "ok", 1200);
    },
  },
    [["dark", "Scuro (nero e blu)"], ["light", "Chiaro (bianco e blu)"]].map(([v, l]) =>
      h("option", { value: v, selected: (st.theme || "dark") === v ? true : null }, l)));
  const fontSel = h("select", {
    class: "input",
    style: { width: "100%" },
    onchange: async () => {
      await ctx.setFontSize(fontSel.value);
      toast("Dimensione testo aggiornata", "ok", 1200);
    },
  },
    [["normal", "Normale (100%)"], ["large", "Grande (110%)"], ["xlarge", "Molto grande (120%)"]].map(([v, l]) =>
      h("option", { value: v, selected: (st.fontSize || "normal") === v ? true : null }, l)));
  const cb = h("input", { type: "checkbox", checked: st.archiveOnRead ? true : null, onchange: () => ctx.saveSettings({ archiveOnRead: cb.checked }) });
  return h("section", null,
    h("h3", null, "Impostazioni"),
    h("div", { class: "settings" },
      h("div", { class: "field" }, h("label", null, "Tema interfaccia"), themeSel, h("div", { class: "hint" }, "Puoi cambiarlo anche con un clic dal pulsante in basso a sinistra.")),
      h("div", { class: "field" }, h("label", null, "Dimensione testo"), fontSel, h("div", { class: "hint" }, "Ingrandisce testi, filtri e messaggi per facilitare la lettura.")),
      sel("pageSize", [[50, "50"], [100, "100"], [200, "200"]], "Ticket per pagina"),
      sel("archiveCap", [[100, "100"], [300, "300"], [1000, "1000"], [3000, "3000"]], "Massimo per «Archivia risultati»", "Tanti ticket = tante richieste al portale: meglio a blocchi."),
      sel("portalLang", [["auto", "Automatica (la stessa di Touch)"], ["it", "Italiano"], ["en", "Inglese"]], "Lingua del portale", "Automatica usa la lingua delle richieste della pagina di Touch. Ricarica la pagina dopo averla cambiata."),
      centroField(ctx),
      h("div", { class: "field" }, h("label", null, "Archivio"), h("label", { class: "check" }, cb, "Salva nell'archivio locale ogni ticket che apro")),
      defaultSortsField(ctx)));
}

function defaultSortsField(ctx) {
  const defs = normalizeDefaultSorts(ctx.S.settings && ctx.S.settings.defaultSorts);
  const scopes = ["touch", "kb", "faq", "archive"];
  const rows = scopes.map((scope) => {
    const map = SORT_MAPS[scope];
    const cur = defs[scope];
    const keySel = h("select", { class: "input", "aria-label": `Ordine predefinito ${SORT_SCOPE_LABELS[scope]}` },
      Object.entries(map).map(([k, s]) => h("option", { value: k, selected: cur.key === k ? true : null }, s.label)));
    const dirSel = h("select", { class: "input sort-dir-sel", "aria-label": `Direzione ordine ${SORT_SCOPE_LABELS[scope]}` },
      [["DESC", "Decrescente"], ["ASC", "Crescente"]].map(([v, l]) => h("option", { value: v, selected: cur.dir === v ? true : null }, l)));
    const syncDir = () => {
      const noDir = keySel.value === "relevance" && scope !== "archive";
      dirSel.disabled = noDir;
      if (noDir) dirSel.value = "DESC";
    };
    const apply = async () => {
      syncDir();
      const next = normalizeSort({ key: keySel.value, dir: dirSel.value }, scope);
      if (typeof ctx.setDefaultSort === "function") {
        await ctx.setDefaultSort(scope, next, { applyToActive: true });
      }
      toast(`Ordine predefinito (${SORT_SCOPE_LABELS[scope]}): ${formatSortLabel(next, scope)}`, "ok", 1800);
    };
    keySel.addEventListener("change", apply);
    dirSel.addEventListener("change", apply);
    syncDir();
    return h("div", { class: "sort-def-row" },
      h("span", { class: "sort-def-scope" }, SORT_SCOPE_LABELS[scope]),
      h("div", { class: "sort-def-controls" }, keySel, dirSel));
  });
  return h("div", { class: "field sort-defaults-field" },
    h("label", null, "Ordine predefinito dei risultati"),
    h("div", { class: "sort-defaults-grid" }, rows),
    h("div", { class: "hint" }, "Applicato all'avvio e alle nuove schede di ricerca. Puoi impostarlo anche direttamente dalla barra sopra i risultati con «Imposta predefinito»."));
}

/** Centro servizi dell'Area Riservata: di solito l'app lo trova da sola (dal modulo dell'Area Riservata); qui lo si può scrivere a mano. */
function centroField(ctx) {
  const found = ctx.arCentre ? ctx.arCentre() : "";
  const inp = h("input", { class: "input", type: "text", value: ctx.S.settings.arCentro || "", placeholder: found ? `trovato: ${found}` : "es. PAOW", maxlength: "12", style: { maxWidth: "160px", textTransform: "uppercase" } });
  inp.addEventListener("change", () => {
    ctx.saveSettings({ arCentro: inp.value.trim().toUpperCase() });
  });
  return h("div", { class: "field" }, h("label", null, "Centro servizi dell'Area Riservata"), inp,
    h("div", { class: "hint" }, "Serve a Ricerca avanzata (Area Riservata) per cercare solo tra i ticket del tuo centro. Vuoto = lo trova l'app" + (found ? ` (ora: ${found}).` : ".")));
}

function archiveSection(ctx) {
  const info = h("span", null, `${(ctx.S.archiveCount || 0).toLocaleString("it-IT")} ticket nell'archivio locale di questo browser.`);
  return h("section", null,
    h("h3", null, "Archivio locale"),
    h("div", { style: { display: "flex", gap: "10px", alignItems: "center" } }, info,
      h("button", { class: "btn btn-small", onclick: async () => {
        if (!confirm("Cancellare tutti i ticket salvati nell'archivio locale? Le note ed etichette personali non vengono toccate.")) return;
        await clearArchive();
        await ctx.refreshArchiveCount();
        ctx.S.archived.clear();
        ctx.S.archiveHits = [];
        if (ctx.archiveReset) ctx.archiveReset();
        info.textContent = "Archivio svuotato.";
        toast("Archivio svuotato", "ok");
      } }, "Svuota")));
}

function logSection(ctx, setRedraw) {
  const pre = h("pre", { class: "log" }, ctx.LOG.slice(-180).join("\n") || "(vuoto)");
  if (setRedraw) setRedraw(() => { pre.textContent = ctx.LOG.slice(-180).join("\n") || "(vuoto)"; });
  return h("section", null,
    h("h3", null, "Registro"),
    h("p", { class: "hint" }, "Le ultime operazioni (utile in caso di problemi). Può contenere numeri di ticket: non condividerlo se non serve."),
    pre,
    h("div", null, h("button", { class: "btn btn-small", onclick: () => { navigator.clipboard.writeText(ctx.LOG.join("\n")); toast("Registro copiato", "ok", 1200); } }, icon("copy"), "Copia registro")));
}
