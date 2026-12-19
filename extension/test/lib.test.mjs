// Test delle librerie (node --test extension/test). Dati sintetici: nessun dato reale del portale.

import { test } from "node:test";
import assert from "node:assert/strict";

import { parseMsDate, ticketIdFrom, ticketIdVariants, ticketNumber, displayTicketNumber, isLegacyTicketNumber, isTouchNativeId, ticketMergeKey, tokens, queryTerms, matchesAllTokens, norm, csvCell, fmtDate } from "../lib/util.js";
import { parseListConfig, isMainIncidentsListParams, isValidIncidentsListConfig } from "../lib/listconfig.js";
import { makeRowReader, rowFromIncident } from "../lib/rows.js";
import { buildConditions, emptyFilters, formatDateValue, learnFromConditions, ruleFor, DEF, describeFilters, filterPayload, pickCalibrationSample, isUnconstrained, hasNarrowingFilter, primaryTerm } from "../lib/filters.js";
import { htmlToText, splitQuoted, linkifyParts, decodeEntities, unescapeIfEscapedHtml, cleanText } from "../lib/richtext.js";
import { makeTransport, AuthError, HdaError, formBody, abortable } from "../lib/transport.js";
import { makeHda, parsePreviewAttachmentResponse, guessMimeFromName } from "../lib/hda.js";
import { extractCentreFromForm, makeAr } from "../lib/ar.js";
import { loadTicket, normalizeAttachment } from "../lib/ticket.js";

// ---------------------------------------------------------------- util

test("parseMsDate: formato /Date(ms)/, data nulla HDA, ISO", () => {
  assert.equal(parseMsDate("/Date(1700000000000)/").getTime(), 1700000000000);
  assert.equal(parseMsDate("\\/Date(1700000000000+0100)\\/").getTime(), 1700000000000);
  assert.equal(parseMsDate("/Date(-2208992400000)/"), null);
  assert.equal(parseMsDate(""), null);
  assert.equal(parseMsDate(null), null);
  assert.equal(fmtDate(new Date(2026, 10, 6)), "06/11/2026");
});

test("numero ticket ↔ ID HDA: 8 cifre → Z, 5-7 cifre senza Z, la Z scritta resta, varianti ID", () => {
  assert.equal(ticketIdFrom("10500123"), "10500123Z");
  assert.equal(ticketIdFrom(" #10500123 "), "10500123Z");
  assert.equal(ticketIdFrom("10500123z"), "10500123Z");
  assert.equal(ticketIdFrom("9018200"), "9018200");
  assert.equal(ticketIdFrom("9042633"), "9042633");
  // ticket nativo di Touch a 7 cifre: la Z scritta dall'utente non si perde
  assert.equal(ticketIdFrom("9042633Z"), "9042633Z");
  assert.equal(ticketIdFrom("tk 11943797"), "11943797Z");
  assert.equal(ticketIdFrom("TKT#9876543z"), "9876543Z");
  assert.equal(ticketIdFrom("ticket n. 8900042"), "8900042");
  // senza Z si provano entrambe le forme; con la Z solo quella
  assert.deepEqual(ticketIdVariants("9042633"), ["9042633", "9042633Z"]);
  assert.deepEqual(ticketIdVariants("9042633Z"), ["9042633Z"]);
  assert.deepEqual(ticketIdVariants("10500123"), ["10500123Z", "10500123"]);
  assert.deepEqual(ticketIdVariants("10500123Z"), ["10500123Z"]);
  assert.equal(ticketIdFrom("cedolino"), null);
  assert.equal(ticketIdFrom("12 34"), null);
  assert.equal(ticketIdFrom("tk"), null);
  assert.equal(ticketNumber("10500123Z"), "10500123");
  assert.equal(ticketNumber("9042633"), "9042633");
  assert.equal(displayTicketNumber("12044583Z"), "12044583Z");
  assert.equal(displayTicketNumber("#12044583z"), "12044583Z");
  assert.equal(displayTicketNumber("9042633"), "9042633");
  assert.equal(isLegacyTicketNumber("9018200"), true);
  assert.equal(isLegacyTicketNumber("#8907717"), true);
  assert.equal(isLegacyTicketNumber("9018200Z"), false);
  assert.equal(isLegacyTicketNumber("11935498Z"), false);
  assert.equal(isTouchNativeId("9876543Z"), true);
  assert.equal(isTouchNativeId("9876543"), false);
});

test("ticketMergeKey: un ticket di Touch con la Z non si unisce al ticket del Vecchio Cruscotto con le stesse cifre", () => {
  assert.notEqual(ticketMergeKey({ id: "9876543Z" }), ticketMergeKey({ id: "9876543", source: "ar" }));
  // Touch migrato (senza Z) e Vecchio Cruscotto con lo stesso numero sono lo stesso ticket
  assert.equal(ticketMergeKey({ id: "9042633" }), ticketMergeKey({ id: "9042633", source: "ar" }));
  assert.equal(ticketMergeKey({ id: "11943797Z" }), ticketMergeKey({ id: "11943797z" }));
});

test("tokens, queryTerms, matchesAllTokens e norm: frasi tra virgolette, accenti", () => {
  assert.deepEqual(tokens('Perché "cedolino errato" TFR'), ["perche", "cedolino errato", "tfr"]);
  assert.deepEqual(queryTerms('Perché "cedolino errato" TFR'), ["Perché", "cedolino errato", "TFR"]);
  assert.equal(matchesAllTokens("Calcolo detassazione su cedolino", "cedolino detassazione"), true);
  assert.equal(matchesAllTokens("Calcolo detassazione su cedolino", "cedolino ferie"), false);
  assert.equal(norm("  Città   Più "), "citta piu");
});

test("csvCell", () => {
  assert.equal(csvCell("a;b"), '"a;b"');
  assert.equal(csvCell('x"y'), '"x""y"');
  assert.equal(csvCell(null), "");
});

// ---------------------------------------------------------------- configurazione elenco

const CFG_SRC = [
  'Ext.define("x",{store:{proxy:{url:"/HDAPortal/WSCView/ListData/TicketConversationItems?_pl=en"},',
  'aliasExpressionMapping:{"c0":"Account.CompanyName","c1":"ID","c2":"Text","c3":"User.FullName"},',
  '"ViewID":"Default"},columns:[{dataIndex:"c2",text:"Detail",flex:1},{dataIndex:"c3",text:"User"}],',
  'items:[{id:"App_UC_defaultFilter_Default_filterText",itemId:"filterText","isFilter":true,"isDefaultFilter":true,hidden:true,"filterOperator":"sw",xtype:"textfield",emptyText:"Detail",name:"Text"},',
  '{id:"App_UC_filter_Default_filterText",itemId:"filterText","isFilter":true,"filterOperator":"sw",xtype:"textfield",fieldLabel:"Detail",name:"Text",listeners:{change:function(){const s=`{}`;if(a){b()}}},"filterExtensionKey":"FT_EXT"},',
  '{id:"App_UC_filter_Default_ModifiedBy",itemId:"ModifiedBy","isFilter":true,"filterOperator":"eq",xtype:"objectlink",fieldLabel:"Modified by",triggers:{"clear":{hidden:true}},listeners:{change:{fn:function(){}}},valueHiddenName:"id","filterExtensionKey":"MOD_EXT"},',
  '{id:"App_UC_filter_Default_AssignedUserOrGroupFilter",itemId:"AssignedUserOrGroupFilter",bin:[{id:"App_UC_filter_Default_AssignedUserOrGroupFilter_settingTriggerMenu",itemId:"settingTriggerMenu"}],"isFilter":true,"filterOperator":"eq",xtype:"objectlink",fieldLabel:"Assigned to",valueHiddenName:"AssignedUserOrGroupID"},',
  '{id:"App_UC_filter_Default_filterUserID",itemId:"filterUserID","isFilter":true,"filterOperator":"eq",xtype:"combo",fieldLabel:"User",name:"UserID",hidden:true}]});',
].join("");

test("parseListConfig: mappa colonne, colonne, filtri con filterExtensionKey, valueHiddenName e menu annidato", () => {
  const cfg = parseListConfig(CFG_SRC);
  assert.deepEqual(cfg.mapping, { c0: "Account.CompanyName", c1: "ID", c2: "Text", c3: "User.FullName" });
  assert.equal(cfg.reverse.ID, "c1");
  assert.equal(cfg.columns.c2, "Detail");
  assert.equal(cfg.viewId, "Default");
  assert.equal(cfg.storeUrl, "/HDAPortal/WSCView/ListData/TicketConversationItems?_pl=en");
  const byId = Object.fromEntries(cfg.filters.map((f) => [f.itemId, f]));
  assert.equal(byId.settingTriggerMenu, undefined);
  assert.equal(byId.AssignedUserOrGroupFilter.name, "AssignedUserOrGroupID");
  assert.equal(byId.AssignedUserOrGroupFilter.op, "eq");
  assert.equal(byId.filterText.op, "sw");
  assert.equal(byId.filterText.name, "Text");
  assert.equal(byId.filterText.label, "Detail");
  assert.equal(byId.filterText.hidden, false);
  assert.equal(byId.filterText.extKey, "FT_EXT");
  assert.equal(byId.ModifiedBy.name, "id");
  assert.equal(byId.ModifiedBy.extKey, "MOD_EXT");
  assert.equal(byId.ModifiedBy.hidden, false);
  assert.equal(byId.filterUserID.op, "eq");
  assert.equal(byId.filterUserID.hidden, true);
});

// ---------------------------------------------------------------- righe

test("makeRowReader: mappa di riserva (nessuna configurazione)", () => {
  const rr = makeRowReader(null);
  const r = rr.read({ c23: "12345678Z", c45: "Oggetto prova", c59: "S1", c20: "/Date(1700000000000)/", c16: "Mario", c17: "Rossi", c1: "Ditta Prova Srl" });
  assert.equal(r.id, "12345678Z");
  assert.equal(r.subject, "Oggetto prova");
  assert.equal(r.statusId, "S1");
  assert.equal(r.date.getTime(), 1700000000000);
  assert.equal(r.contact, "Mario Rossi");
  assert.equal(r.account, "Ditta Prova Srl");
  assert.equal(rr.sortAlias("date"), "c20");
});

test("makeRowReader: mappa dalla configurazione", () => {
  const rr = makeRowReader({ c0: "ID", c1: "Subject", c2: "Date", c3: "OwnerUserGroup.Description" });
  const r = rr.read({ c0: "22222222Z", c1: "Altro", c2: "/Date(1600000000000)/", c3: "Gruppo X" });
  assert.equal(r.id, "22222222Z");
  assert.equal(r.subject, "Altro");
  assert.equal(r.ownerGroup, "Gruppo X");
  assert.equal(rr.sortAlias("date"), "c2");
  assert.equal(rr.sortAlias("lastChange"), null);
});

test("makeRowReader: nomi reali colonne Touch (OwnerUserGroup, AssignedUserGroup, AssignedUserOrGroup, CLK.CompanyName)", () => {
  const rr = makeRowReader({
    c0: "Account.AccountCode",
    c1: "Account.CompanyName",
    c7: "AssignedUserGroup",
    c10: "AssignedUserOrGroup",
    c15: "CLK.CompanyName",
    c23: "ID",
    c35: "OwnerUser.FullName",
    c36: "OwnerUserGroup",
    c45: "Subject",
    c46: "Supplier.Name",
    c50: "TicketPriority",
    c56: "TicketStatus",
    c57: "TicketStatus.TranslatedDescription",
    c59: "TicketStatusID",
    c60: "TicketType",
  });
  const r = rr.read({
    c0: "1234",
    c1: "PARTNER SPA",
    c7: "Paghe 2° Livello",
    c10: "Laura Verdi",
    c15: "AZIENDA FINALE SRL",
    c23: "11973804Z",
    c35: "Andrea Minopoli",
    c36: "Paghe 1° Livello",
    c45: "Quesito detassazione",
    c46: "Zucchetti HR",
    c50: "Alta",
    c56: "In progress",
    c57: "In lavorazione",
    c59: "S2",
    c60: "Assistenza",
  });
  assert.equal(r.ownerGroup, "Paghe 1° Livello");
  assert.equal(r.assignedGroup, "Paghe 2° Livello");
  assert.equal(r.assigned, "Laura Verdi");
  assert.equal(r.originalClient, "AZIENDA FINALE SRL");
  assert.equal(r.supplier, "Zucchetti HR");
  assert.equal(r.priorityText, "Alta");
  assert.equal(r.statusText, "In lavorazione");
  assert.equal(r.typeText, "Assistenza");
});

// ---------------------------------------------------------------- filtri

test("buildConditions: formato verificato (Domain, eq con id, in con |)", () => {
  const f = { ...emptyFilters(), statuses: ["S1", "S2"], ownerGroups: [{ id: "G1", label: "Gruppo 1" }] };
  const c = buildConditions(f, {});
  assert.deepEqual(c[0], { property: "id", value: "1", op: "eq", extKey: "TICKETDOMAIN", id: "Domain" });
  assert.deepEqual(c.find((x) => x.property === "TicketStatusID"), { property: "TicketStatusID", value: "S1|S2", op: "in", id: "StatusFilter" });
  assert.deepEqual(c.find((x) => x.property === "OwnerUserGroupID"), { property: "OwnerUserGroupID", value: "G1", op: "eq", id: "OwnerUserGroupID" });
  const json = JSON.stringify(filterPayload(c));
  assert.match(json, /^\{"type":"AND","conditions":\[.*\],"subfilters":\[\]\}$/);
});

test("buildConditions: più gruppi → in; numero ticket → ID eq senza testo", () => {
  const f = { ...emptyFilters(), text: "10500123", ownerGroups: [{ id: "G1" }, { id: "G2" }] };
  const c = buildConditions(f, {});
  assert.deepEqual(c.find((x) => x.property === "OwnerUserGroupID"), { property: "OwnerUserGroupID", value: "G1|G2", op: "in", id: "OwnerUserGroupID" });
  assert.deepEqual(c.find((x) => x.id === "ID"), { property: "ID", value: "10500123Z", op: "eq", id: "ID" });
  assert.equal(c.some((x) => x.id === "FullText"), false);
});

test("ruleFor, isUnconstrained, hasNarrowingFilter, primaryTerm e condizioni per parole cercate", () => {
  assert.equal(primaryTerm(["info", "detassazione", "premi"]), "detassazione");
  const defText = ruleFor(DEF.text, {});
  assert.equal(defText.source, "verificato");
  assert.equal(defText.op, "eq");
  assert.equal(defText.extKey, "INCLUDECONVERSATIONITEM");
  const cfg = {
    config: [{ itemId: "FullText", op: "ct", name: "FullTextField" }, { itemId: "Subject", op: "in", name: "Subject" }],
    // una calibrazione errata senza wildcard (es. ct senza %) viene ignorata per non rompere la ricerca nell'oggetto
    containsText: { op: "ct", wildcard: false },
  };
  const r1 = ruleFor(DEF.text, cfg);
  assert.equal(r1.op, "ct");
  assert.equal(r1.property, "FullTextField");
  assert.equal(r1.source, "configurazione Touch");
  // Subject conserva "like" con "%…%"
  const rSub = ruleFor(DEF.subject, cfg);
  assert.equal(rSub.op, "like");
  assert.equal(rSub.wildcard, true);
  const cSub = buildConditions({ ...emptyFilters(), subject: "ricalcolo detassazione" }, cfg);
  assert.deepEqual(
    cSub.filter((x) => x.id === "Subject"),
    [
      { property: "Subject", value: "%ricalcolo%", op: "like", id: "Subject" },
      { property: "Subject", value: "%detassazione%", op: "like", id: "Subject" },
    ]
  );
  // Con primaryTermOnly invia a SQL Server il termine più selettivo (evitando l'OR lato server di Touch)
  const cPrimary = buildConditions(
    { ...emptyFilters(), text: "info detassazione", subject: "info detassazione" },
    { primaryTermOnly: true }
  );
  assert.deepEqual(
    cPrimary.filter((x) => x.id === "FullText"),
    [{ property: "FullText", value: "detassazione", op: "eq", extKey: "INCLUDECONVERSATIONITEM", id: "FullText" }]
  );
  assert.deepEqual(
    cPrimary.filter((x) => x.id === "Subject"),
    [{ property: "Subject", value: "%detassazione%", op: "like", id: "Subject" }]
  );

  const r2 = ruleFor(DEF.text, { ...cfg, learned: { FullText: { property: "FT", op: "like", value: "x" } } });
  assert.deepEqual([r2.property, r2.op, r2.source], ["FT", "like", "appreso da Touch"]);

  assert.equal(isUnconstrained(emptyFilters()), true);
  assert.equal(isUnconstrained({ ...emptyFilters(), text: "detassazione" }), false);
  assert.equal(hasNarrowingFilter({ ...emptyFilters(), text: "detassazione" }), false);
  assert.equal(hasNarrowingFilter({ ...emptyFilters(), text: "detassazione", ownerGroups: [{ id: "G1" }] }), true);
});

test("pickCalibrationSample estrae una parola non iniziale dall'oggetto", () => {
  const s = pickCalibrationSample("Notifica di creazione nuovo ticket - RICALCOLO DETASSAZIONE [11939865Z]");
  assert.equal(s.word, "Notifica");
  assert.equal(s.mid, "creazione");
  const s2 = pickCalibrationSample("Detassazione");
  assert.equal(s2.mid, "etassazione");
});

test("formatDateValue imita il formato appreso", () => {
  const ms = new Date(2026, 0, 15, 0, 0, 0).getTime();
  assert.equal(formatDateValue("2026-01-15", "/Date(1600000000000)/"), `/Date(${ms})/`);
  assert.equal(formatDateValue("2026-01-15", "01/02/2025"), "15/01/2026");
  assert.equal(formatDateValue("2026-01-15", "01/02/2025 10:00:00", true), "15/01/2026 23:59:59");
  assert.equal(formatDateValue("2026-01-15", "2025-02-01"), "2026-01-15");
  assert.equal(formatDateValue("2026-01-15", undefined), "2026-01-15T00:00:00");
  assert.equal(formatDateValue("2026-01-15", undefined, true), "2026-01-15T23:59:59");
});

test("learnFromConditions: salta Domain e filtri bloccati", () => {
  const L = learnFromConditions([
    { property: "id", value: "1", op: "eq", extKey: "TICKETDOMAIN", id: "Domain" },
    { property: "TicketStatusID", value: "S1|S2", op: "in", lock: true },
    { property: "Date", value: "/Date(1700000000000)/", op: "ge", id: "DateFromFilter" },
  ]);
  assert.deepEqual(Object.keys(L), ["DateFromFilter"]);
  assert.equal(L.DateFromFilter.op, "ge");
  // e la data successiva usa lo stesso formato
  const c = buildConditions({ ...emptyFilters(), dateFrom: "2026-03-01" }, { learned: L });
  assert.match(c.find((x) => x.id === "DateFromFilter").value, /^\/Date\(\d+\)\/$/);
});

test("describeFilters: gruppo di stati con il nome del gruppo", () => {
  const chips = describeFilters({ ...emptyFilters(), text: "cedolino", accounts: [{ id: "A1", label: "Ditta" }] });
  assert.deepEqual(chips.map((c) => c.key), ["text", "accounts"]);
  assert.match(chips[1].label, /Cliente: Ditta/);
});

// ---------------------------------------------------------------- testo ricco

test("htmlToText: paragrafi, a capo, entità, HTML codificato", () => {
  assert.equal(htmlToText("<p>Buongiorno,</p><p>il cedolino &egrave; errato<br>grazie</p>"), "Buongiorno,\n\nil cedolino è errato\ngrazie");
  assert.equal(htmlToText("&lt;p&gt;Ciao &amp;amp; arrivederci&lt;/p&gt;"), "Ciao & arrivederci");
  assert.equal(decodeEntities("&#8364; &#x41; &nbsp;"), "€ A \u00a0");
  assert.equal(unescapeIfEscapedHtml("a &lt; b"), "a &lt; b");
  assert.equal(cleanText("a\u200b\r\n\n\n\nb"), "a\n\nb");
});

test("splitQuoted: risposte citate in italiano e inglese", () => {
  const t = "Ecco la risposta.\n\nIl giorno 3 nov 2026, Mario ha scritto:\n> testo vecchio";
  assert.deepEqual(splitQuoted(t), { main: "Ecco la risposta.", quoted: "Il giorno 3 nov 2026, Mario ha scritto:\n> testo vecchio" });
  const t2 = "Ok grazie\nDa: Assistenza\nInviato: lunedì\nOggetto: prova\ncorpo";
  assert.equal(splitQuoted(t2).main, "Ok grazie");
  const t3 = "Da: qui inizia il testo ma non è una citazione\nfine";
  assert.equal(splitQuoted(t3).quoted, "");
});

test("linkifyParts: URL e numeri di ticket (8 cifre con Z, 7 cifre senza Z)", () => {
  const p = linkifyParts("vedi tk 10500123, #9042633 e https://example.com/x?y=1 non 2026 né 12345");
  assert.deepEqual(p.filter((x) => x.t !== "text").map((x) => x.t), ["ticket", "ticket", "url"]);
  assert.equal(p.filter((x) => x.t === "ticket")[0].id, "10500123Z");
  assert.equal(p.filter((x) => x.t === "ticket")[1].id, "9042633");
  assert.ok(p.find((x) => x.t === "url").v.startsWith("https://example.com/x?y=1"));
  assert.equal(p.filter((x) => x.t === "ticket").length, 2);
  const z = linkifyParts("vedi 9876543Z");
  assert.equal(z.find((x) => x.t === "ticket").id, "9876543Z");
});

// ---------------------------------------------------------------- trasporto

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const r = handler(url, init);
    return {
      status: r.status || 200,
      url,
      redirected: false,
      headers: { get: (k) => (k.toLowerCase() === "content-type" ? r.type || "application/json" : null) },
      text: async () => r.body,
    };
  };
  fn.calls = calls;
  return fn;
}

test("transport: JSON ok, invio form con cookie", () => {
  return (async () => {
    const f = fakeFetch(() => ({ body: JSON.stringify({ success: true, data: [1, 2], total: 2 }) }));
    const t = makeTransport({ base: "https://x/HDAPortal", fetch: f });
    const d = await t.request({ path: "/WSCView/ListData/Incidents", method: "POST", body: formBody({ a: 1, b: { c: 2 } }), expect: "json" });
    assert.deepEqual(d.data, [1, 2]);
    assert.equal(f.calls[0].init.credentials, "include");
    assert.equal(f.calls[0].init.body, "a=1&b=%7B%22c%22%3A2%7D");
  })();
});

test("transport: pagina di login → AuthError; success:false → HdaError", async () => {
  const login = fakeFetch(() => ({ type: "text/html", body: '<html><form action="/login"><input type="password"></form></html>' }));
  await assert.rejects(makeTransport({ base: "https://x", fetch: login }).request({ path: "/a", expect: "json" }), AuthError);
  const ko = fakeFetch(() => ({ body: JSON.stringify({ success: false, result: { desc: "campo sconosciuto" } }) }));
  await assert.rejects(makeTransport({ base: "https://x", fetch: ko }).request({ path: "/a", expect: "json" }), (e) => e instanceof HdaError && /campo sconosciuto/.test(e.message));
  const s401 = fakeFetch(() => ({ status: 401, body: "" }));
  await assert.rejects(makeTransport({ base: "https://x", fetch: s401 }).request({ path: "/a", expect: "json" }), AuthError);
});

test("hda: listData invia il formato verificato e legge l'utente dal token", async () => {
  const payload = Buffer.from(JSON.stringify({ wsc_uid: "U123" })).toString("base64url");
  const token = Buffer.from(`xx.${payload}.yy`).toString("base64");
  const f = fakeFetch(() => ({ body: JSON.stringify({ success: true, data: [{ c0: "a" }], total: 7, requestToken: token }) }));
  const hda = makeHda(makeTransport({ base: "https://x/HDAPortal", fetch: f }));
  const { rows, total } = await hda.listData("Incidents", { conditions: [{ property: "ID", value: "1Z", op: "eq" }], limit: 50, sort: [{ property: "c20", direction: "DESC" }] });
  assert.equal(total, 7);
  assert.equal(rows.length, 1);
  assert.equal(hda.currentUserId, "U123");
  const call = f.calls[0];
  // lingua del portale come la pagina di Touch (_pl=it nelle richieste reali)
  assert.match(call.url, /^https:\/\/x\/HDAPortal\/WSCView\/ListData\/Incidents\?_pl=it&_dc=\d+$/);
  hda.setLang("en");
  await hda.listData("Incidents", {});
  assert.match(f.calls[1].url, /\?_pl=en&/);
  const body = new URLSearchParams(call.init.body);
  assert.equal(body.get("ViewID"), "Default");
  assert.equal(body.get("limit"), "50");
  assert.deepEqual(JSON.parse(body.get("filter")), { type: "AND", conditions: [{ property: "ID", value: "1Z", op: "eq" }], subfilters: [] });
  assert.deepEqual(JSON.parse(body.get("sort")), [{ property: "c20", direction: "DESC" }]);
});

test("hda: projection rimappa le colonne sulle espressioni", async () => {
  const f = fakeFetch(() => ({ body: JSON.stringify({ success: true, data: [{ ID: "1", User_FullName: "Op Uno" }] }) }));
  const hda = makeHda(makeTransport({ base: "https://x/HDAPortal", fetch: f }));
  const rows = await hda.projection("TicketConversationItem", [], ["ID", "User.FullName"], 10);
  assert.deepEqual(rows, [{ ID: "1", "User.FullName": "Op Uno" }]);
  const body = new URLSearchParams(f.calls[0].init.body);
  assert.equal(body.get("entity"), "TicketConversationItem");
  assert.deepEqual(JSON.parse(body.get("columnNames")), ["ID", "User_FullName"]);
  assert.deepEqual(JSON.parse(body.get("columnExpressions")), ["ID", "User.FullName"]);
});

test("loadTicket: risolve i ticket a 7 cifre senza Z su HDA TOUCH (es. 9042633) anche se aperti dalla ricerca per parole", async () => {
  const fakeHda = {
    async projection(entity, conditions) {
      const idVal = conditions && conditions[0] && conditions[0].value;
      if (entity === "Incident") {
        // Su HDA TOUCH i ticket a 7 cifre hanno ID = "9042633" (senza Z)
        if (idVal === "9042633") {
          return [{ ID: "9042633", Subject: "Allineamento voci retributive", Problem: "Richiesta completa del cliente", Solution: "Soluzione applicata" }];
        }
        return [];
      }
      if (entity === "TicketConversationItem") {
        if (idVal === "9042633") {
          return [{ ID: "C1", CreationDate: "/Date(1700000000000)/", Text: "Risposta completa operatore", Type: 4, Visibility: true, "User.FullName": "Mario Rossi" }];
        }
        return [];
      }
      return [];
    },
    async get() {
      throw new Error("Object Not Found");
    },
    async listData() {
      return { rows: [], total: 0 };
    },
  };
  const rowFromList = { id: "9042633", subject: "Allineamento voci retributive", problem: "Anteprima" };
  const full = await loadTicket(fakeHda, "9042633", { row: rowFromList });
  assert.equal(full.id, "9042633");
  assert.ok(full.ticket);
  assert.equal(full.ticket.Problem, "Richiesta completa del cliente");
  assert.equal(full.notes.length, 0);
  assert.equal(full.timeline.length, 3);
});

test("allegati: normalizeAttachment (8 e 9 colonne con KBSize), parsePreviewAttachmentResponse e hda.listAttachments / previewAttachment", async () => {
  // Nuovo schema reale HDA Touch (ViewID=AttachmentPreview, 9 colonne con c5 = KBSize)
  const rawRow9 = {
    c0: "image/png",
    c1: "VC 1 Ass.min-mas.PNG",
    c2: "VC 1 Ass.min-mas.PNG",
    c3: "Customer Portal",
    c4: "A7822660Z",
    c5: 76.39,
    c6: "/Date(1795704011180)/",
    c7: "TicketConversationItem",
    c8: "T6068607Z",
  };
  const att9 = normalizeAttachment(rawRow9, "11973804Z");
  assert.equal(att9.id, "A7822660Z");
  assert.equal(att9.fileName, "VC 1 Ass.min-mas.PNG");
  assert.equal(att9.contentType, "image/png");
  assert.equal(att9.author, "Customer Portal");
  assert.equal(att9.sizeKb, 76.39);
  assert.equal(att9.date.getTime(), 1795704011180);
  assert.equal(att9.parentObject, "TicketConversationItem");
  assert.equal(att9.parentObjectId, "T6068607Z");

  // Schema legacy a 8 colonne (senza c5 = KBSize)
  const rawRow = {
    c7: "11944440Z",
    c3: "Customer Portal",
    c4: "A7593422Z",
    c0: "application/pdf",
    c5: "/Date(1794228998220)/",
    c1: "retribuzione lavoratore a chiamata.pdf",
    c6: "Incident",
    c2: "retribuzione lavoratore a chiamata.pdf",
  };
  const att = normalizeAttachment(rawRow, "11944440Z");
  assert.equal(att.id, "A7593422Z");
  assert.equal(att.fileName, "retribuzione lavoratore a chiamata.pdf");
  assert.equal(att.contentType, "application/pdf");
  assert.equal(att.author, "Customer Portal");
  assert.equal(att.parentObject, "Incident");
  assert.equal(att.parentObjectId, "11944440Z");
  assert.equal(att.date.getTime(), 1794228998220);
  assert.equal(guessMimeFromName("stampa.csv"), "text/csv");

  // Risposta reale Ext.NET di /WSCView/PreviewAttachment
  const extNetScript =
    'Ext.ComponentManager.onAvailable("window-3813",function(){Ext.getCmp("window-3813").add({bin:[{"ConfigurationHolder":true,"model":"{\\"contentType\\":\\"application/pdf\\",\\"content\\":\\"JVBERi0xLjQK\\",\\"fileName\\":\\"retribuzione lavoratore a chiamata.pdf\\"}"}]});});';
  const parsed = parsePreviewAttachmentResponse(extNetScript);
  assert.deepEqual(parsed, {
    contentType: "application/pdf",
    content: "JVBERi0xLjQK",
    fileName: "retribuzione lavoratore a chiamata.pdf",
  });

  const f = fakeFetch((url) => {
    if (url.includes("/WSCView/ListData/Attachments")) {
      return { body: JSON.stringify({ success: true, data: [rawRow], total: 1 }) };
    }
    if (url.includes("/WSCView/PreviewAttachment")) {
      return { type: "application/javascript", body: extNetScript };
    }
    return { body: JSON.stringify({ success: true, data: [] }) };
  });
  const hda = makeHda(makeTransport({ base: "https://x/HDAPortal", fetch: f }));
  const list = await hda.listAttachments("11944440Z");
  assert.equal(list.length, 1);
  const filterSent = JSON.parse(new URLSearchParams(f.calls[0].init.body).get("filter"));
  assert.equal(filterSent.conditions[0].property, "ParentObjectID");
  assert.equal(filterSent.conditions[0].value, "11944440Z");
  assert.equal(filterSent.conditions[0].extKey, "EXTEND_TICKET_ATTACHMENT");

  const prev = await hda.previewAttachment("A7593422Z", {
    parentObject: "Incident",
    parentObjectId: "11944440Z",
    contentType: "application/pdf",
    fileName: "retribuzione lavoratore a chiamata.pdf",
  });
  assert.equal(prev.content, "JVBERi0xLjQK");
  assert.equal(prev.fileName, "retribuzione lavoratore a chiamata.pdf");
});

// ---------------------------------------------------------------- correzioni della revisione

test("splitQuoted: righe citate con '>' in una sola scansione (messaggi molto lunghi restano veloci)", () => {
  const long = ["Risposta nuova", ...Array.from({ length: 20000 }, (_, i) => (i % 50 === 0 ? "" : "> riga citata " + i))].join("\n");
  const t0 = Date.now();
  const r = splitQuoted(long);
  assert.ok(Date.now() - t0 < 500, "troppo lento");
  assert.equal(r.main, "Risposta nuova");
  assert.ok(r.quoted.startsWith("> riga citata 1"));
  assert.deepEqual(splitQuoted("a\n> b\nc\n> d"), { main: "a\n> b\nc", quoted: "> d" });
});

test("stati sconosciuti: 'In attesa di chiusura' è in attesa, non chiuso", async () => {
  const { mergePortalStatuses, statusInfo } = await import("../lib/statuses.js");
  mergePortalStatuses([{ ID: "X91", Description: "In attesa di chiusura" }, { ID: "X92", Description: "Closed by customer" }]);
  assert.equal(statusInfo("X91").group, "waiting");
  assert.equal(statusInfo("X92").group, "closed");
  assert.equal(statusInfo("S5").group, "closed");
});

test("stati aperti per i ripieghi 'ticket aperti': aperti e in attesa, mai chiusi; nuovi stati del portale inclusi", async () => {
  const { openStatusIds, OPEN_STATUS_IDS } = await import("../lib/filters.js");
  const { mergePortalStatuses, statusInfo } = await import("../lib/statuses.js");
  for (const id of ["S1", "S2", "S3", "S7", "Z5C", "Z4C", "S8", "S10", "Z6C"]) assert.ok(OPEN_STATUS_IDS.includes(id), id);
  for (const id of ["S4", "S5", "S6", "Z7C", "S13"]) {
    assert.ok(!OPEN_STATUS_IDS.includes(id), `${id} è chiuso`);
    assert.ok(!openStatusIds().includes(id), `${id} è chiuso`);
  }
  assert.ok(OPEN_STATUS_IDS.every((id) => openStatusIds().includes(id)));
  // calcolato al momento: gli stati arrivati dopo dal portale contano (gli aperti e quelli in attesa, non i chiusi)
  mergePortalStatuses([{ ID: "X93", Description: "Preso in carico" }, { ID: "X94", Description: "In attesa di ricambio" }, { ID: "X95", Description: "Chiuso d'ufficio" }]);
  const now = openStatusIds();
  assert.ok(now.includes("X93") && now.includes("X94") && !now.includes("X95"));
  assert.ok(now.every((id) => statusInfo(id).group !== "closed"));
  assert.notEqual(openStatusIds(), openStatusIds(), "ogni chiamata dà un elenco nuovo (modificabile senza toccare gli altri)");
});

test("splitQuoted: una riga di soli trattini non nasconde il resto, i separatori di Outlook sì", () => {
  // separatori del testo (tabelle, note): niente testo citato
  for (const t of ["Ciao\n-----\nTabella:\nA | B\n-----\nfine", "Analisi:\n----------\ndiagnosi del problema", "Grazie\n-- \nMario Rossi\nUfficio paghe"]) {
    assert.deepEqual(splitQuoted(t), { main: t.trim(), quoted: "" }, JSON.stringify(t));
  }
  // separatori con l'etichetta: come prima
  assert.deepEqual(splitQuoted("Ok, risolto.\n-----Messaggio originale-----\nDa: Assistenza\nvecchio testo"), { main: "Ok, risolto.", quoted: "-----Messaggio originale-----\nDa: Assistenza\nvecchio testo" });
  assert.equal(splitQuoted("Thanks\n-----Original Message-----\nold").main, "Thanks");
  assert.equal(splitQuoted("Vedi sotto\n---------- Forwarded message ---------\nFrom: a").main, "Vedi sotto");
  assert.equal(splitQuoted("Inoltro\n----- Messaggio inoltrato -----\ntesto").main, "Inoltro");
  // trattini seguiti a breve dall'intestazione del messaggio citato (entro 4 righe): testo citato
  assert.deepEqual(splitQuoted("Risposta\n\n--------\nDa: Mario\ncorpo vecchio"), { main: "Risposta", quoted: "--------\nDa: Mario\ncorpo vecchio" });
  assert.equal(splitQuoted("Risposta\n-----\n\n\n\nSent: Monday\nold").main, "Risposta");
  assert.equal(splitQuoted("Risposta\n-----\nData: 3 marzo\nold").main, "Risposta");
  // intestazione troppo lontana (5ª riga): la riga di trattini resta testo
  assert.equal(splitQuoted("Risposta\n-----\na\nb\nc\nd\nInviato: lunedì").quoted, "");
});

test("sanitizeHtml: form, button, select e textarea si tolgono tenendo il testo; script, input e simili no", async () => {
  const { sanitizeHtml } = await import("../lib/richtext.js");
  // DOM minimo (parser per HTML semplice e ben chiuso): sanitizeHtml usa solo childNodes, tagName, getAttribute e la creazione di nodi
  const VOID = new Set(["br", "hr", "img", "input", "meta", "link"]);
  class FakeNode {
    constructor(nodeType, tag = "", value = "") {
      Object.assign(this, { nodeType, tagName: tag.toUpperCase(), nodeValue: value, childNodes: [], attrs: {}, dataset: {} });
    }
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    appendChild(c) { this.childNodes.push(c); return c; }
    removeChild(c) { this.childNodes.splice(this.childNodes.indexOf(c), 1); return c; }
    get firstChild() { return this.childNodes[0] || null; }
    get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
    get textContent() { return this.nodeType === 3 ? this.nodeValue : this.childNodes.map((c) => c.textContent).join(""); }
    set textContent(v) { this.childNodes = [new FakeNode(3, "", String(v))]; }
    querySelector(sel) {
      const tags = sel.split(",").map((x) => x.trim().toUpperCase());
      const find = (n) => { for (const c of n.childNodes) { if (c.nodeType === 1 && tags.includes(c.tagName)) return c; const f = find(c); if (f) return f; } return null; };
      return find(this);
    }
  }
  const parse = (html) => {
    const root = new FakeNode(1, "html");
    const stack = [root];
    for (const m of html.matchAll(/<\/([a-z0-9]+)\s*>|<([a-z0-9]+)((?:\s+[a-z-]+(?:="[^"]*")?)*)\s*\/?>|([^<]+)/gi)) {
      const top = stack[stack.length - 1];
      if (m[1]) {
        const at = stack.map((n) => n.tagName).lastIndexOf(m[1].toUpperCase());
        if (at > 0) stack.length = at;
      } else if (m[2]) {
        const el = top.appendChild(new FakeNode(1, m[2]));
        for (const a of (m[3] || "").matchAll(/([a-z-]+)(?:="([^"]*)")?/gi)) el.attrs[a[1].toLowerCase()] = a[2] ?? "";
        if (!VOID.has(m[2].toLowerCase())) stack.push(el);
      } else top.appendChild(new FakeNode(3, "", m[4]));
    }
    return { body: root.childNodes[0] };
  };
  const doc = { createDocumentFragment: () => new FakeNode(11), createElement: (t) => new FakeNode(1, t), createTextNode: (v) => new FakeNode(3, "", v) };
  const ser = (n) => (n.nodeType === 3 ? n.nodeValue : n.nodeType === 11 ? n.childNodes.map(ser).join("") : `<${n.tagName.toLowerCase()}${Object.keys(n.attrs).map((k) => ` ${k}`).join("")}>${n.childNodes.map(ser).join("")}</${n.tagName.toLowerCase()}>`);
  const had = "DOMParser" in globalThis;
  const prev = globalThis.DOMParser;
  globalThis.DOMParser = class { parseFromString(s) { return parse(s); } };
  try {
    const clean = (html) => ser(sanitizeHtml(html, doc));
    assert.equal(clean('<form action="https://evil"><input name="a"><button>go</button></form>'), "go");
    assert.equal(clean('<body><form id="form1"><h1>Report</h1><table><tr><td>A</td></tr></table></form></body>'), "<h1>Report</h1><table><tr><td>A</td></tr></table>");
    assert.equal(clean("<p>Scelta: <select><option>Uno</option> <option>Due</option></select></p><textarea>nota libera</textarea>"), "<p>Scelta: Uno Due</p>nota libera");
    assert.equal(clean("<script>alert(1)</script><style>p{}</style><iframe>x</iframe><noscript>n</noscript><p>ok</p>"), "<p>ok</p>");
  } finally {
    if (had) globalThis.DOMParser = prev;
    else delete globalThis.DOMParser;
  }
});

test("lookups: un solo caricamento dell'elenco completo alla volta e segno 'completo' salvato", async () => {
  const { makeLookups } = await import("../lib/lookups.js");
  const kv = {};
  let calls = 0;
  const hda = { async projection() { calls++; await new Promise((r) => setTimeout(r, 30)); return [{ ID: "U1", FullName: "Laura Verdi", Active: true }]; } };
  const lk = makeLookups(hda, { kvGet: async (k, d) => kv[k] ?? d, kvSet: async (k, v) => { kv[k] = v; } });
  const [a, b] = await Promise.all([lk.loadFull("users"), lk.loadFull("users")]);
  assert.equal(a && b, true);
  assert.equal(calls, 1);
  await new Promise((r) => setTimeout(r, 1700)); // salvataggio rimandato di 1,5 s
  assert.equal(kv.lookups.full.loaded.users, true);
  const again = makeLookups(hda, { kvGet: async (k, d) => kv[k] ?? d, kvSet: async (k, v) => { kv[k] = v; } });
  await again.restore();
  await again.loadFull("users");
  assert.equal(calls, 1, "dopo il riavvio l'elenco completo non si riscarica");
});

// ---------------------------------------------------------------- trasporto: errore del collegamento del portale

const INFRA = JSON.stringify({ success: false, result: { desc: "An error occourred on the webservice underlying connection. Check webservice URL and server configuration parameters!" } });
const LOADERR = JSON.stringify({ success: false, result: { desc: "Si è verificato un errore durante il caricamento dei dati." } });
const OK = JSON.stringify({ success: true, data: [{ ID: "S1" }], total: 1 });

test("transport: errore del collegamento del portale in diretta → stessa richiesta dalla scheda di Touch, poi resta lì", async () => {
  const fetch = fakeFetch(() => ({ body: INFRA }));
  const sent = [];
  const modes = [];
  const t = makeTransport({ base: "https://x/HDAPortal", fetch, sendMessage: async (m) => (sent.push(m), { status: 200, contentType: "application/json", text: OK }), onModeChange: (m) => modes.push(m) });
  const d = await t.request({ path: "/WSCView/GetStaticList?_pl=it&entity=TicketStatuses", expect: "json" });
  assert.equal(d.data[0].ID, "S1");
  assert.equal(fetch.calls[0].init.cache, "no-store", "un errore memorizzabile 60 s non deve restare nella cache del browser");
  assert.equal(sent[0].type, "hda-proxy");
  assert.equal(t.mode, "proxy");
  assert.deepEqual(modes, ["proxy"]);
  await t.request({ path: "/WSCView/GetStaticList", expect: "json" });
  assert.equal(fetch.calls.length, 1, "le richieste successive passano subito dalla scheda");
});

test("transport: errore del collegamento senza scheda di Touch → AuthError che spiega di aprirla", async () => {
  const t = makeTransport({ base: "https://x/HDAPortal", fetch: fakeFetch(() => ({ body: INFRA })), sendMessage: async () => ({ error: "no-tab" }) });
  await assert.rejects(() => t.request({ path: "/WSCView/GetStaticList", expect: "json" }), (e) => e instanceof AuthError && /underlying connection/.test(e.message) && /Apri HDA TOUCH/.test(e.message));
  assert.equal(t.mode, "direct");
});

test("transport: errore anche dalla scheda → messaggio che dice di ricaricare Touch", async () => {
  const t = makeTransport({ base: "https://x/HDAPortal", fetch: fakeFetch(() => ({ body: INFRA })), sendMessage: async () => ({ status: 200, contentType: "application/json", text: INFRA }) });
  await assert.rejects(() => t.request({ path: "/WSCView/GetStaticList", expect: "json" }), (e) => e instanceof HdaError && /ricarica la pagina di HDA TOUCH/.test(e.message));
});

test("transport: dalla scheda (modo ricordato) ma scheda chiusa → diretta", async () => {
  const fetch = fakeFetch(() => ({ body: OK }));
  const t = makeTransport({ base: "https://x/HDAPortal", mode: "proxy", fetch, sendMessage: async () => ({ error: "no-tab" }) });
  const d = await t.request({ path: "/WSCView/GetStaticList", expect: "json" });
  assert.equal(d.total, 1);
  assert.equal(t.mode, "direct");
});

test("transport: 'errore durante il caricamento dei dati' dopo che la strada ha già funzionato è un errore della ricerca, non si ripete", async () => {
  let n = 0;
  const fetch = fakeFetch(() => ({ body: n++ === 0 ? OK : LOADERR }));
  let proxied = 0;
  const t = makeTransport({ base: "https://x/HDAPortal", fetch, sendMessage: async () => (proxied++, { status: 200, contentType: "application/json", text: OK }) });
  await t.request({ path: "/a", expect: "json" });
  await assert.rejects(() => t.request({ path: "/b", expect: "json" }), /caricamento dei dati/);
  assert.equal(proxied, 0);
});

test("transport: una richiesta dalla scheda di Touch si può annullare (invia hda-abort con reqId e non aspetta la risposta)", async () => {
  let release;
  const slow = new Promise((r) => (release = r));
  const sent = [];
  const t = makeTransport({
    base: "https://x/HDAPortal",
    mode: "proxy",
    fetch: fakeFetch(() => ({ body: OK })),
    sendMessage: (m) => {
      sent.push(m);
      if (m.type === "hda-abort") return Promise.resolve({ ok: true });
      return slow.then(() => ({ status: 200, contentType: "application/json", text: OK }));
    },
  });
  const ac = new AbortController();
  const p = t.request({ path: "/WSCView/ListData/Incidents", method: "POST", body: "a=1", expect: "json", signal: ac.signal });
  ac.abort();
  await assert.rejects(p, (e) => e.name === "AbortError");
  release();
  const proxyMsg = sent.find((m) => m.type === "hda-proxy");
  const abortMsg = sent.find((m) => m.type === "hda-abort");
  assert.ok(proxyMsg && proxyMsg.req && proxyMsg.req.reqId, "hda-proxy include reqId");
  assert.deepEqual(abortMsg, { type: "hda-abort", reqId: proxyMsg.req.reqId }, "hda-abort notifica lo stesso reqId");

  // Risposta { aborted: true } dal ponte → AbortError senza inviare abort su richiesta completata
  const sentOk = [];
  const t2 = makeTransport({
    base: "https://x/HDAPortal",
    mode: "proxy",
    fetch: fakeFetch(() => ({ body: OK })),
    sendMessage: async (m) => {
      sentOk.push(m);
      return m.req && m.req.path === "/aborted" ? { aborted: true } : { status: 200, contentType: "application/json", text: OK };
    },
  });
  const acOk = new AbortController();
  await t2.request({ path: "/ok", expect: "json", signal: acOk.signal });
  acOk.abort(); // annullato dopo il completamento: non deve inviare hda-abort
  assert.equal(sentOk.some((m) => m.type === "hda-abort"), false);
  await assert.rejects(t2.request({ path: "/aborted", expect: "json" }), (e) => e.name === "AbortError");

  // abortable: senza segnale resta la promessa; già annullato → rifiuta subito; risultato normale passa
  assert.equal(await abortable(Promise.resolve(7)), 7);
  assert.equal(await abortable(Promise.resolve(8), new AbortController().signal), 8);
  const done = new AbortController();
  done.abort();
  await assert.rejects(abortable(new Promise(() => {}), done.signal), (e) => e.name === "AbortError");
});

test("ar: centro servizi letto dal modulo di ricerca del portale e impostazione manuale (Area Riservata)", async () => {
  const FORM = `<script>\nDeclareWVs('PAOW','',new Date(2026,10,10,0,0,0,0),['',''],0);\n</script>
<select name='CentroServizi' id='MQCQNKQMGB' class='Combobox' title='Centro servizi'><option value=''></option>\n<option value='PAOW' >[HR] Paghe Infinity</option>\n</select>`;
  assert.equal(extractCentreFromForm(FORM), "PAOW");
  assert.equal(extractCentreFromForm("<html>login</html>"), "");
  const two = `<script>DeclareWVs('','PRES1',new Date(2026,0,1),0);</script><select name='CentroServizi'><option value=''></option><option value='PAOW'>a</option><option value='PRES1' >b</option></select>`;
  assert.equal(extractCentreFromForm(two), "PRES1", "con più centri vale quello preselezionato");
  assert.equal(extractCentreFromForm(two.replace("'PRES1',new", "'',new")), "", "più centri e nessuno preselezionato: non si tira a indovinare");

  const fetchImpl = async (url) => {
    const body = /gspv_winf_search/.test(url) ? FORM : "<html><body>ZtVWeb</body></html>";
    return { ok: true, status: 200, url, text: async () => body };
  };
  const ar = makeAr({ fetch: fetchImpl });
  assert.equal(await ar.findCentre(), "PAOW");
  assert.equal(ar.state.idCenSer, "PAOW");

  // centro scritto a mano nelle impostazioni
  const manual = makeAr({ fetch: fetchImpl });
  manual.setCentre("paox");
  assert.equal(manual.state.idCenSer, "PAOX");
  manual.setCentre("non valido!");
  assert.equal(manual.state.idCenSer, "PAOX");
  manual.setCentre("");
  assert.equal(manual.state.idCenSer, "");
});

// ---------------------------------------------------------------- attinenza (calcolata nel browser)

test("attinenza: radici italiane, tutte le parole con le varianti, fasce di attinenza, estratto, filtro dell'elenco", async () => {
  const { stem, matchesAllTerms, scoreRow, relevance, TIERS, sortByRelevance, bestSnippet, listFilter, highlightPatterns, searchTerms } = await import("../lib/relevance.js");
  for (const [a, b] of [["cedolino", "cedolini"], ["premio", "premi"], ["paga", "paghe"], ["malattia", "malattie"], ["voce", "voci"], ["detassazione", "detassazioni"]]) {
    assert.equal(stem(a), stem(b), `${a}/${b}`);
  }
  assert.equal(stem("tfr"), "tfr");
  assert.equal(stem("f24"), "f24", "le sigle con cifre restano come sono");
  assert.notEqual(stem("premio"), stem("premessa"));

  assert.equal(matchesAllTerms("abbiamo i premi e il cedolino", "premio cedolini"), true, "singolare e plurale valgono");
  assert.equal(matchesAllTerms("abbiamo i premi", "premio tfr"), false);
  assert.equal(matchesAllTerms("versione 26.05.00 installata", "26.05.00"), true, "le parole con segni si cercano così come sono");
  assert.equal(matchesAllTerms("Città di Castello", "citta"), true, "senza distinzione di accenti");
  assert.equal(matchesAllTerms("il libro unico del lavoro", '"libro unico"'), true);
  assert.equal(matchesAllTerms("unico libro", '"libro unico"'), false, "una frase tra virgolette va trovata intera");
  assert.equal(matchesAllTerms("qualsiasi", ""), true);

  // Fasce nell'ordine scelto dagli operatori: il testo conta più dell'oggetto, le parole vicine più di tutto.
  const far = " " + "bla ".repeat(30);
  const cases = {
    nearText: { subject: "Quesito", problem: "serve la detassazione del premio aziendale" },
    nearSubject: { subject: "Detassazione premio", problem: "vedi allegato" },
    allTextFar: { subject: "Quesito", problem: "detassazione" + far + "premio" },
    allSubjectFar: { subject: "Detassazione" + far + "premio", problem: "vedi allegato" },
    allSplit: { subject: "Detassazione", problem: "il premio non risulta" },
    someText: { subject: "Quesito", problem: "il premio non risulta" },
    someBoth: { subject: "Premio di produzione", problem: "il premio non risulta" },
    someSubject: { subject: "Premio di produzione", problem: "vedi allegato" },
    none: { subject: "Altro", problem: "niente" },
  };
  const tierOf = (k) => relevance(cases[k], "detassazione premio").tier;
  assert.deepEqual(
    Object.keys(cases).map(tierOf),
    [TIERS.ALL_NEAR_TEXT, TIERS.ALL_NEAR_SUBJECT, TIERS.ALL_TEXT, TIERS.ALL_SUBJECT, TIERS.ALL_SPLIT, TIERS.SOME_TEXT, TIERS.SOME_BOTH, TIERS.SOME_SUBJECT, TIERS.NONE],
  );
  const shuffled = ["someSubject", "allSplit", "none", "nearSubject", "someText", "allTextFar", "nearText", "someBoth", "allSubjectFar"].map((k) => ({ id: k, ...cases[k] }));
  assert.deepEqual(sortByRelevance(shuffled, "detassazione premio").map((r) => r.id), Object.keys(cases), "l'ordine dell'elenco segue le fasce");
  assert.equal(scoreRow(cases.none, "detassazione premio"), 0);
  // la fascia decide sempre: il testo vicino batte l'oggetto perfetto
  assert.ok(scoreRow(cases.nearText, "detassazione premio") > scoreRow({ subject: "Detassazione premio", problem: "" }, "detassazione premio"));
  // una parola sola: nel testo vale più che nel solo oggetto
  assert.ok(scoreRow({ subject: "x", problem: "la detassazione" }, "detassazione") > scoreRow({ subject: "Detassazione", problem: "vedi allegato" }, "detassazione"));
  // dentro la stessa fascia: parole più strette, parola esatta più della variante, più parole trovate
  assert.ok(scoreRow({ problem: "detassazione premio" }, "detassazione premio") > scoreRow({ problem: "detassazione applicata al solo premio" }, "detassazione premio"), "più strette");
  assert.ok(scoreRow({ problem: "detassazione dei premi" }, "detassazione premi") > scoreRow({ problem: "detassazione dei premi" }, "detassazione premio"), "esatta > variante");
  assert.ok(scoreRow({ problem: "premio e conguaglio" }, "detassazione premio conguaglio") > scoreRow({ problem: "solo premio" }, "detassazione premio conguaglio"), "più parole trovate");
  // «vicine» = entro poche parole (2 parole: 6); oltre, è la fascia «tutte ma lontane»
  assert.equal(relevance({ problem: "detassazione uno due tre quattro premio" }, "detassazione premio").tier, TIERS.ALL_NEAR_TEXT);
  assert.equal(relevance({ problem: "detassazione uno due tre quattro cinque premio" }, "detassazione premio").tier, TIERS.ALL_TEXT);
  // vicine vuol dire nello stesso pezzo di testo: richiesta e messaggi non si attaccano
  assert.equal(relevance({ problem: "chiede la detassazione", fullText: "premio di produzione" }, "detassazione premio").tier, TIERS.ALL_TEXT);
  // nel testo completo del Vecchio Cruscotto l'oggetto ripetuto all'inizio non conta come testo
  assert.equal(relevance({ subject: "Detassazione premio", fullText: "Detassazione premio  vedi allegato  risposto" }, "detassazione premio").tier, TIERS.ALL_NEAR_SUBJECT);
  // i messaggi del Vecchio Cruscotto (separati da due spazi) sono pezzi distinti; i tag HTML non sono parole
  assert.equal(relevance({ fullText: "chiede la detassazione  premio di produzione" }, "detassazione premio").tier, TIERS.ALL_TEXT);
  assert.equal(relevance({ problem: "la <b>detassazione</b><br><br><br><br><br>del <i>premio</i>" }, "detassazione premio").tier, TIERS.ALL_NEAR_TEXT);
  // una frase tra virgolette è un termine solo
  assert.equal(relevance({ problem: "il libro unico del lavoro non stampa" }, '"libro unico" stampa').tier, TIERS.ALL_NEAR_TEXT);
  assert.deepEqual(sortByRelevance(shuffled, "").map((r) => r.id), shuffled.map((r) => r.id), "senza parole l'ordine non cambia");
  // a parità di punteggio, dal più recente
  const same = [{ id: "old", subject: "premio", date: new Date(2020, 0, 1) }, { id: "new", subject: "premio", date: new Date(2026, 0, 1) }];
  assert.deepEqual(sortByRelevance(same, "premio").map((r) => r.id), ["new", "old"]);

  const long = "Buongiorno, " + "testo iniziale poco utile. ".repeat(30) + "Il cliente chiede la detassazione dei premi di risultato per il 2026. " + "altro testo. ".repeat(40);
  const snip = bestSnippet(long, "detassazione premio", 160);
  assert.match(snip, /detassazione dei premi di risultato/);
  assert.ok(snip.startsWith("… ") && snip.endsWith(" …") && snip.length <= 170);
  assert.equal(bestSnippet("breve", "x", 300), "breve");
  assert.equal(bestSnippet(long, "", 50), long.slice(0, 50));

  const f = listFilter("premio -cedolino");
  assert.equal(f("Detassazione premi"), true);
  assert.equal(f("premi sul cedolino"), false, "-parola esclude (anche le varianti)");
  assert.equal(f("altro"), false);
  assert.equal(listFilter("  "), null, "casella vuota: nessun filtro");
  assert.equal(listFilter("-uniemens")("errore uniemens"), false);
  assert.equal(listFilter("-uniemens")("stampa cedolino"), true, "solo esclusioni");

  assert.deepEqual(highlightPatterns('premio "libro unico" tfr'), [{ text: "premio", stem: "prem" }, { text: "libro unico", stem: "" }, { text: "tfr", stem: "" }]);
  assert.deepEqual(searchTerms("premio -cedolino").map((t) => t.text), ["premio"], "le esclusioni non sono parole da cercare");
});

test("touch: più parole vanno al portale in una sola condizione, come fa HDA Touch; la soluzione è testo del ticket", async () => {
  const { buildConditions } = await import("../lib/filters.js");
  const { makeRowReader } = await import("../lib/rows.js");
  const { relevance, TIERS } = await import("../lib/relevance.js");
  const textConds = (calib) => buildConditions({ ...emptyFilters(), text: "detassazione maggiorazione" }, calib).filter((c) => c.property === "FullText");

  // come nella richiesta reale di Touch: FullText eq «detassazione maggiorazione» [INCLUDECONVERSATIONITEM]
  const native = textConds({ singleFullText: true });
  assert.equal(native.length, 1);
  assert.equal(native[0].value, "detassazione maggiorazione");
  assert.equal(native[0].op, "eq");
  assert.equal(native[0].extKey, "INCLUDECONVERSATIONITEM");
  // ricerca estesa: la parola più lunga al portale, le altre verificate nell'app
  const wide = textConds({ primaryTermOnly: true });
  assert.equal(wide.length, 1);
  assert.equal(wide[0].value, "maggiorazione");
  // una parola sola: uguale nei due modi
  const one = (calib) => buildConditions({ ...emptyFilters(), text: "cigs" }, calib).find((c) => c.property === "FullText").value;
  assert.equal(one({ singleFullText: true }), "cigs");
  assert.equal(one({ primaryTermOnly: true }), "cigs");

  // la colonna Solution dell'elenco (c44 nella vista Default)
  const row = makeRowReader(null).read({ c23: "10500123Z", c45: "Quesito", c40: "vedi allegato", c44: "si applica la detassazione alla maggiorazione" });
  assert.equal(row.solution, "si applica la detassazione alla maggiorazione");
  assert.equal(makeRowReader({ c1: "ID", c2: "Solution" }).read({ c1: "1", c2: "testo" }).solution, "testo");
  assert.equal(relevance(row, "detassazione maggiorazione").tier, TIERS.ALL_NEAR_TEXT, "le parole nella soluzione valgono come testo");
  assert.equal(relevance({ ...row, solution: "" }, "detassazione maggiorazione").tier, TIERS.NONE);
});

test("asterisco: automatico per HDA Touch, scritto a mano ovunque", async () => {
  const { wildcardWord, wildcardText, buildConditions: bc } = await import("../lib/filters.js");
  const { searchTerms, relevance, matchesAllTerms, TIERS, highlightPatterns } = await import("../lib/relevance.js");
  const { buildKbConditions } = await import("../lib/kb.js");
  const { tokens: toks } = await import("../lib/util.js");

  // la radice più l'asterisco: singolare, plurale e parole che iniziano allo stesso modo
  assert.equal(wildcardWord("centro"), "centr*");
  assert.equal(wildcardWord("costi"), "cost*");
  assert.equal(wildcardWord("centr"), "centr*");
  assert.equal(wildcardWord("cedolino"), "cedolin*");
  assert.equal(wildcardWord("premio"), "prem*");
  assert.equal(wildcardWord("attività"), "attivit*", "senza accento: la radice vale per tutte le forme");
  assert.equal(wildcardWord("Detassazione"), "detassazion*");
  assert.equal(wildcardWord("paghe"), "pagh*", "mai meno di quattro lettere prima dell'asterisco");
  assert.equal(wildcardWord("voce"), "voce*");
  // restano come sono: asterisco già scritto, parole corte, numeri e sigle, parole di servizio
  assert.equal(wildcardWord("centr*"), "centr*");
  assert.equal(wildcardWord("di"), "di");
  assert.equal(wildcardWord("non"), "non");
  assert.equal(wildcardWord("730"), "730");
  assert.equal(wildcardWord("L307"), "L307");
  assert.equal(wildcardWord("26.05.00"), "26.05.00");
  assert.equal(wildcardWord("della"), "della");
  assert.equal(wildcardText("centro di costo"), "centr* di cost*");
  assert.equal(wildcardText("centr di cost"), "centr* di cost*");
  assert.equal(wildcardText("centr* di cost*"), "centr* di cost*");
  assert.equal(wildcardText('"centro di costo" errato'), '"centro di costo" errato', "con una frase tra virgolette non si tocca niente");
  assert.equal(wildcardText(""), "");

  // a Touch: una sola condizione FullText con il testo così trasformato (come «centr* di cost*» scritto nel portale)
  const ft = (text, calib) => bc({ ...emptyFilters(), text }, calib).filter((c) => c.property === "FullText").map((c) => c.value);
  assert.deepEqual(ft("centro di costo", { singleFullText: true, autoWildcard: true }), ["centr* di cost*"]);
  assert.deepEqual(ft("cedolino", { singleFullText: true, autoWildcard: true }), ["cedolin*"]);
  assert.deepEqual(ft("centro di costo", { singleFullText: true }), ["centro di costo"], "senza l'opzione: parole esatte");
  assert.deepEqual(ft("centr* di cost*", { singleFullText: true }), ["centr* di cost*"], "l'asterisco a mano passa sempre");
  // il numero ticket non diventa mai una parola con l'asterisco
  assert.deepEqual(ft("10500123", { singleFullText: true, autoWildcard: true }), []);

  // nel browser l'asterisco non è una lettera: «centr*» è la parola che inizia per «centr»
  assert.deepEqual(toks("centr* di cost*"), ["centr", "di", "cost"]);
  assert.deepEqual(searchTerms("centr* costo").map((t) => [t.text, t.stem, !!t.prefix]), [["centr", "centr", true], ["costo", "cost", false]]);
  assert.equal(matchesAllTerms("ripartizione per centri di costo", "centr* di cost*"), true);
  assert.equal(matchesAllTerms("centrale dei costi", "centr* cost*"), true);
  assert.equal(matchesAllTerms("nessuna delle due", "centr* cost*"), false);
  assert.equal(relevance({ subject: "x", problem: "errore sui centri di costo del cantiere" }, "centr* di cost*").tier, TIERS.ALL_NEAR_TEXT);
  assert.deepEqual(highlightPatterns("centr* di").map((p) => p.text), ["centr", "di"]);
  // senza asterisco scritto: le parole che iniziano con la radice contano, ma meno della parola o del suo plurale
  const exact = relevance({ subject: "", problem: "il centro di costo è sbagliato" }, "centro costo");
  const loose = relevance({ subject: "", problem: "la centrale dei costi è sbagliata" }, "centro costo");
  assert.equal(loose.tier, exact.tier, "tutte le parole vicine nel testo in tutti e due");
  assert.ok(exact.score > loose.score, "la parola scritta così viene prima");

  // Knowledge Base Touch: l'asterisco scritto resta
  assert.deepEqual(buildKbConditions({ text: "cost*", autoWildcard: false }), [{ property: "FullText", value: "cost*", op: "eq", id: "FullText" }]);
});

test("immagini incollate: classificazione sicura, escape HTML con img, sniffing MIME e trasporto binario", async () => {
  const { classifyInlineImageSrc, pickInlineImageInfo, hasHtmlImages, unescapeIfEscapedHtml } = await import("../lib/richtext.js");
  const { sniffImageMime } = await import("../lib/hda.js");

  // Touch relative InlineImage GUID + varianti TinyMCE + URL completi + data URI sicuri + cid + Area Riservata
  assert.deepEqual(
    classifyInlineImageSrc("Image/InlineImage/0b6a1d8c-6e20-479a-b4b8-a54352a3dbcd"),
    { kind: "hda", path: "/Image/InlineImage/0b6a1d8c-6e20-479a-b4b8-a54352a3dbcd" },
  );
  assert.deepEqual(
    classifyInlineImageSrc("../Image/InlineImage/0b6a1d8c-6e20-479a-b4b8-a54352a3dbcd"),
    { kind: "hda", path: "/Image/InlineImage/0b6a1d8c-6e20-479a-b4b8-a54352a3dbcd" },
  );
  assert.deepEqual(
    classifyInlineImageSrc("/Image/InlineImage/0b6a1d8c-6e20-479a-b4b8-a54352a3dbcd"),
    { kind: "hda", path: "/Image/InlineImage/0b6a1d8c-6e20-479a-b4b8-a54352a3dbcd" },
  );
  assert.deepEqual(
    classifyInlineImageSrc("HDAPortal/Image/InlineImage/0b6a1d8c-6e20-479a-b4b8-a54352a3dbcd"),
    { kind: "hda", path: "/Image/InlineImage/0b6a1d8c-6e20-479a-b4b8-a54352a3dbcd" },
  );
  assert.deepEqual(
    classifyInlineImageSrc("https://zucchetti.support/HDAPortal/Attachment/GetThumbnailBlob?id=A1&width=80"),
    { kind: "hda", path: "/Attachment/GetThumbnailBlob?id=A1&width=80" },
  );
  assert.deepEqual(
    classifyInlineImageSrc("data:image/PNG;base64,iVBORw0K\nGg=="),
    { kind: "data", src: "data:image/png;base64,iVBORw0KGg==" },
  );
  assert.deepEqual(
    classifyInlineImageSrc("data:image/png; charset=utf-8; base64,iVBORw=="),
    { kind: "data", src: "data:image/png;base64,iVBORw==" },
  );
  assert.deepEqual(
    classifyInlineImageSrc("data:image/pjpeg;base64,/9j/4AAQ"),
    { kind: "data", src: "data:image/jpeg;base64,/9j/4AAQ" },
  );
  assert.deepEqual(
    classifyInlineImageSrc("cid:image001.png@01DB1234.5678"),
    { kind: "cid", cid: "image001.png@01DB1234.5678", cidName: "image001.png" },
  );
  assert.deepEqual(
    classifyInlineImageSrc("cid:Immagine 1.png@01DB1234"),
    { kind: "cid", cid: "Immagine 1.png@01DB1234", cidName: "Immagine 1.png" },
  );
  assert.deepEqual(
    classifyInlineImageSrc("../servlet/gsdm_btlk_openfile?p_VFCODICEID=1&p_VFAUTHCODE=abc", { source: "storico" }),
    { kind: "ar", path: "/servlet/gsdm_btlk_openfile?p_VFCODICEID=1&p_VFAUTHCODE=abc" },
  );
  // Fallback automatico src="blob:..." → data-mce-src="Image/InlineImage/..."
  assert.deepEqual(
    pickInlineImageInfo(["blob:https://zucchetti.support/temp-1", "Image/InlineImage/0b6a1d8c-6e20-479a-b4b8-a54352a3dbcd"]),
    { kind: "hda", path: "/Image/InlineImage/0b6a1d8c-6e20-479a-b4b8-a54352a3dbcd" },
  );
  // Pixel spia 1x1 ExtJS → spacer; terze parti, path traversal e SVG data URI → blocked
  assert.equal(classifyInlineImageSrc("data:image/gif;base64,R0lGODlhAQABAID/AMDAwAAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==").kind, "spacer");
  assert.equal(classifyInlineImageSrc("https://tracker.esterna.example/pixel.png").kind, "blocked");
  assert.equal(classifyInlineImageSrc("https://evil.example/Image/InlineImage/0b6a1d8c-6e20-479a-b4b8-a54352a3dbcd").kind, "blocked");
  assert.equal(classifyInlineImageSrc("data:image/svg+xml;base64,PHN2Zy8+").kind, "blocked");
  assert.equal(classifyInlineImageSrc("../../etc/passwd").kind, "blocked");
  assert.equal(classifyInlineImageSrc("Image/InlineImage/../../etc/passwd").kind, "blocked");
  assert.equal(classifyInlineImageSrc("/HDAPortal/WSC/DeleteTicket?id=1").kind, "blocked");

  // HTML escaped con <img> (pattern reale da TextHTML HAR) e rilevamento immagini reali
  const escaped = "&lt;p&gt;Ciao&lt;/p&gt;\r\n&lt;p&gt;&lt;img src=&quot;Image/InlineImage/0b6a1d8c-6e20-479a-b4b8-a54352a3dbcd&quot; data-mce-src=&quot;Image/InlineImage/0b6a1d8c-6e20-479a-b4b8-a54352a3dbcd&quot;&gt;&lt;/p&gt;";
  assert.match(unescapeIfEscapedHtml(escaped), /<img src="Image\/InlineImage\/0b6a1d8c-6e20-479a-b4b8-a54352a3dbcd"/);
  assert.equal(hasHtmlImages(escaped), true);
  assert.equal(hasHtmlImages("<p>Testo &lt;img src=&quot;Image/InlineImage/0b6a1d8c-6e20-479a-b4b8-a54352a3dbcd&quot;&gt;</p>"), true);
  assert.match(unescapeIfEscapedHtml("<p>Testo &lt;img src=&quot;Image/InlineImage/0b6a1d8c-6e20-479a-b4b8-a54352a3dbcd&quot;&gt;</p>"), /<img src="Image\/InlineImage\/0b6a1d8c-6e20-479a-b4b8-a54352a3dbcd">/);
  assert.equal(hasHtmlImages('<img src="data:image/gif;base64,R0lGODlhAQABAID/AMDAwAAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==">'), false);

  // Sniffing MIME dai byte reali
  assert.equal(sniffImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "application/octet-stream"), "image/png");
  assert.equal(sniffImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), ""), "image/jpeg");

  // transport.requestBinary: ripiego automatico sul ponte Touch quando diretto risponde con login HTML, 404/500 o JSON d'errore
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
  const b64 = Buffer.from(pngBytes).toString("base64");
  const mockProxy = async (m) => {
    assert.equal(m.req.binary, true);
    assert.equal(m.req.path, "/Image/InlineImage/0b6a1d8c-6e20-479a-b4b8-a54352a3dbcd");
    return { status: 200, url: "", redirected: false, contentType: "image/png", base64: b64 };
  };
  for (const directResp of [
    () => new Response("<html>login</html>", { status: 200, headers: { "Content-Type": "text/html" } }),
    () => new Response("Not Found", { status: 404, headers: { "Content-Type": "text/plain" } }),
    () => new Response('{"success":false,"result":{"desc":"underlying connection"}}', { status: 200, headers: { "Content-Type": "application/json" } }),
  ]) {
    const t = makeTransport({ fetch: async () => directResp(), sendMessage: mockProxy });
    const got = await t.requestBinary({ path: "/Image/InlineImage/0b6a1d8c-6e20-479a-b4b8-a54352a3dbcd" });
    assert.equal(got.contentType, "image/png");
    assert.deepEqual(got.bytes, pngBytes);
  }
});

test("isMainIncidentsListParams e isValidIncidentsListConfig: scartano sotto-viste ridotte (es. ChildTickets a 7 colonne)", () => {
  assert.equal(isMainIncidentsListParams({ Entity: "Incidents" }), true);
  assert.equal(isMainIncidentsListParams({ Entity: "Incidents", ViewID: "Default" }), true);
  assert.equal(isMainIncidentsListParams({ Entity: "Incidents", ViewID: "ChildTickets" }), false);
  assert.equal(isMainIncidentsListParams({ Entity: "Incidents", _Context: '{"ContextObject":"Incidents"}' }), false);
  assert.equal(isMainIncidentsListParams({ Entity: "Incidents", Filter: '[{"property":"ParentTicketID"}]' }), false);
  assert.equal(isMainIncidentsListParams({ Entity: "KBArticles" }), false);

  // Sotto-vista a 7 colonne come quella catturata nel bug di produzione
  const smallMapping = { c0: "ID", c1: "Subject", c2: "Date", c3: "LastChange", c4: "TicketStatusID", c5: "Account.CompanyName", c6: "OwnerUserGroup" };
  assert.equal(isValidIncidentsListConfig({ viewId: "Default", mapping: smallMapping }), false);
  // Vista completa Default (almeno 15 colonne con ID, Date, Subject, LastChange)
  const fullMapping = {
    ...smallMapping,
    c7: "Problem", c8: "Solution", c9: "TicketPriority", c10: "TicketTypeID", c11: "OwnerUserID",
    c12: "AssignedUserID", c13: "Contact.FirstName", c14: "Contact.LastName", c15: "CTITMDESC",
  };
  assert.equal(isValidIncidentsListConfig({ viewId: "Default", mapping: fullMapping }), true);
  assert.equal(isValidIncidentsListConfig({ viewId: "ChildTickets", mapping: fullMapping }), false);
  const noDateMapping = { ...fullMapping };
  delete noDateMapping.c2;
  assert.equal(isValidIncidentsListConfig({ viewId: "Default", mapping: noDateMapping }), false);
});

test("rowFromIncident: normalizza un record Incident diretto (anche con stato Z5C Assegnato e OPTK true)", () => {
  const row = rowFromIncident(
    {
      ID: "12027823Z",
      Subject: "copia integrale rapporto di lavoro",
      Problem: "ciao abbiamo rilevato un problema",
      TicketStatusID: "Z5C",
      TicketTypeID: "T10Z",
      TicketPriorityID: "P4",
      Date: "/Date(1796297491597)/",
      LastChange: "/Date(1797262073730)/",
      AccountID: "C245317X",
      OwnerUserGroupID: "G10663HR",
      OwnerUserID: "P2430X",
      AssignedUserID: "P2430X",
      CTITMDESC: "HR > Paghe > Paghe Infinity",
      CLASSCLI: "Infinity Business Partner",
      OPTK: true,
    },
    { account: "HRZ S.P.A.", customerCode: "122143", contact: "ALBERTO ZAMBELLI", ownerGroup: "Paghe Infinity", ownerUser: "OPERATORE TEST", assigned: "OPERATORE TEST" },
  );
  assert.equal(row.id, "12027823Z");
  assert.equal(row.statusId, "Z5C");
  assert.equal(row.statusText, "Assegnato");
  assert.equal(row.typeText, "Informazione");
  assert.equal(row.priorityText, "P4 - Bassa");
  assert.equal(row.account, "HRZ S.P.A.");
  assert.equal(row.customerCode, "122143");
  assert.equal(row.contact, "ALBERTO ZAMBELLI");
  assert.equal(row.ownerGroup, "Paghe Infinity");
  assert.equal(row.assigned, "OPERATORE TEST");
  assert.equal(row.catalog, "HR > Paghe > Paghe Infinity");
  assert.equal(row.classCli, "Infinity Business Partner");
  assert.ok(row.date instanceof Date);
  assert.ok(row.lastChange instanceof Date);
});

test("ruleFor: filtri verificati senza extKey non ereditano extKey speciali di viste secondarie (es. FORWARDEDTICKET)", () => {
  const learned = {
    OwnerUserID: { property: "OwnerUserID", op: "eq", extKey: "FORWARDEDTICKET", value: "P2430X" },
    AssignedUserOrGroupFilter: { property: "AssignedUserOrGroupID", op: "eq", extKey: "ASSIGNEDUSER_NORMAL_VISIBILITY", value: "P2430X" },
    FullText: { property: "FullText", op: "eq", extKey: "INCLUDECONVERSATIONITEM", value: "prova" },
  };
  const ownerRule = ruleFor(DEF.ownerUsers, { learned });
  assert.equal(ownerRule.extKey, undefined);
  const assignedRule = ruleFor(DEF.assigned, { learned });
  assert.equal(assignedRule.extKey, undefined);
  const textRule = ruleFor(DEF.text, { learned });
  assert.equal(textRule.extKey, "INCLUDECONVERSATIONITEM");
});


