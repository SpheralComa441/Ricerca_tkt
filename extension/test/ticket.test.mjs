// Test della costruzione del ticket (timeline) con dati sintetici.

import { test } from "node:test";
import assert from "node:assert/strict";

import { normalizeItem, buildTimeline, timelineText, formatTicketTxt, ticketTxtFilename, loadTicket, fetchIncidentRow, fetchIncidentRecord, incidentRowFromRecord, findTicketVariant, CONV_ALIAS, CONV_COLUMNS, CONV_COLUMNS_CORE } from "../lib/ticket.js";
import { makeHda, attachmentPreviewKind } from "../lib/hda.js";

const D = (iso) => `/Date(${new Date(iso).getTime()})/`;

test("normalizeItem: ruoli, nota interna, creazione", () => {
  const sys = normalizeItem({ ID: "1", UserID: "#HDASRV#", Text: "Ticket creato", FirstUpdate: D("2026-01-01T10:00:00"), SiteVisible: true });
  assert.equal(sys.role, "system");
  assert.equal(sys.author, "Sistema");
  const mail = normalizeItem({ ID: "2", UserID: "#HDAMAIL#", "Contact.FirstName": "Anna", "Contact.LastName": "Bianchi", Text: "Risposta via email" });
  assert.equal(mail.role, "customer");
  assert.equal(mail.author, "Anna Bianchi");
  const op = normalizeItem({ ID: "3", UserID: "U9", "User.FullName": "Operatore Nove", Text: "<p>Nota</p>", SiteVisible: false });
  assert.equal(op.role, "operator");
  assert.equal(op.internal, true);
  assert.equal(op.text, "Nota");
  assert.ok(op.html);
  const cr = normalizeItem({ ID: "4", MSGDIR: "CREATION", ContactID: "C1", Text: "x" });
  assert.equal(cr.creation, true);
  assert.equal(cr.role, "customer");
});

test("normalizeItem: testo troncato solo se viene dall'elenco", () => {
  const long = "a".repeat(500);
  assert.equal(normalizeItem({ Text: long, _fromList: true }).truncated, true);
  assert.equal(normalizeItem({ Text: long }).truncated, false);
});

test("buildTimeline: richiesta → messaggi in ordine → soluzione, senza doppioni", () => {
  const problem = "Il cedolino di gennaio riporta un importo errato nella voce straordinari del dipendente.";
  const items = [
    { ID: "c", UserID: "U1", "User.FullName": "Op", Text: "Seconda risposta", FirstUpdate: D("2026-01-03T09:00:00") },
    { ID: "a", UserID: "#HDASRV#", MSGDIR: "CREATION", Text: problem, FirstUpdate: D("2026-01-01T10:00:00") },
    { ID: "b", UserID: "U1", "User.FullName": "Op", Text: "Prima risposta", FirstUpdate: D("2026-01-02T09:00:00") },
    { ID: "b2", UserID: "U1", "User.FullName": "Op", Text: "Prima risposta", FirstUpdate: D("2026-01-02T09:00:20") },
  ];
  const tl = buildTimeline({ ticket: { ProblemHTML: `<p>${problem}</p>`, SolutionHTML: "<p>Corretto</p>", Date: D("2026-01-01T10:00:00"), ClosureDate: D("2026-01-04T10:00:00") }, row: { contact: "Anna B", account: "Ditta" }, items });
  assert.deepEqual(tl.map((e) => e.kind), ["request", "message", "message", "solution"]);
  assert.deepEqual(tl.filter((e) => e.kind === "message").map((e) => e.text), ["Prima risposta", "Seconda risposta"]);
  assert.equal(tl[0].author, "Anna B");
  assert.equal(tl[3].text, "Corretto");
  const txt = timelineText(tl, "Ticket 1");
  assert.match(txt, /^Ticket 1\n\n— RICHIESTA · Anna B/);
  assert.match(txt, /— SOLUZIONE/);
});

test("buildTimeline: le note interne restano (il lettore le può nascondere)", () => {
  const tl = buildTimeline({ ticket: {}, row: {}, items: [{ ID: "x", UserID: "U1", Text: "interna", SiteVisible: false, FirstUpdate: D("2026-01-01T00:00:00") }] });
  assert.equal(tl.length, 1);
  assert.equal(tl[0].internal, true);
});

test("loadTicket: Projection non disponibile → elenco Storico conversazioni", async () => {
  const calls = [];
  const hda = {
    async projection(entity) {
      calls.push("projection:" + entity);
      throw new Error("non consentito");
    },
    async wscGet() {
      calls.push("get");
      return { ID: "1Z", ProblemHTML: "<p>Richiesta</p>", Subject: "Oggetto" };
    },
    async listData(coll, opts) {
      calls.push("list:" + coll + ":" + opts.viewId);
      const rev = Object.fromEntries(Object.entries(CONV_ALIAS).map(([a, e]) => [e, a]));
      return { rows: [{ [rev.ID]: "m1", [rev.Text]: "x".repeat(500), [rev.UserID]: "U1", [rev["User.FullName"]]: "Op", [rev.FirstUpdate]: D("2026-02-01T08:00:00"), [rev.SiteVisible]: true }], total: 1 };
    },
  };
  const caps = {};
  const full = await loadTicket(hda, "1Z", { row: { id: "1Z", subject: "Oggetto" }, caps });
  // ID certo (riga dall'elenco): dati del ticket e conversazione partono insieme
  assert.deepEqual([...calls].sort(), ["get", "list:TicketConversationItems:ConversationHistory", "projection:Incident", "projection:TicketConversationItem"]);
  assert.ok(calls.indexOf("projection:TicketConversationItem") < calls.indexOf("get"), "conversazione in parallelo, non dopo il ticket");
  assert.equal(caps.ticketVia, "get");
  assert.equal(caps.convVia, "list");
  assert.equal(full.timeline[0].kind, "request");
  assert.equal(full.timeline[1].truncated, true);
  assert.ok(full.notes.some((n) => /500 caratteri/.test(n)));
});

// ---------------------------------------------------------------- numeri ticket nei due cruscotti

/** Portale finto: tickets = { ID: riga Incident }, ogni chiamata è registrata */
function fakePortal(tickets) {
  const calls = [];
  const hda = {
    async listData(coll, opts) {
      const idc = (opts.conditions || []).find((c) => c.property === "ID");
      calls.push(`list:${coll}:${idc ? idc.value : ""}`);
      if (coll === "Incidents" && idc && tickets[idc.value]) return { rows: [{ c23: idc.value, c45: tickets[idc.value].Subject }], total: 1 };
      return { rows: [], total: 0 };
    },
    async projection(entity, conditions) {
      const v = conditions[0].value;
      calls.push(`projection:${entity}:${v}`);
      if (entity === "Incident") return tickets[v] ? [tickets[v]] : [];
      return [];
    },
    async wscGet(_e, id) {
      calls.push("get:" + id);
      throw new Error("Object Not Found");
    },
  };
  return { hda, calls };
}
const rowReader = { read: (raw) => ({ id: raw.c23, subject: raw.c45 }) };
const conditionsFor = (id) => [{ property: "ID", value: id, op: "eq" }];

test("loadTicket: numero a 7 cifre senza riga → varianti con e senza Z in parallelo, trova il ticket nativo 9876543Z", async () => {
  const { hda, calls } = fakePortal({ "9876543Z": { ID: "9876543Z", Subject: "Ticket nativo Touch", ProblemHTML: "<p>Richiesta</p>" } });
  const full = await loadTicket(hda, "9876543", { rowReader, conditionsFor, caps: {} });
  assert.equal(full.id, "9876543Z");
  assert.equal(full.row.id, "9876543Z");
  assert.equal(full.timeline[0].kind, "request");
  assert.deepEqual(calls.slice(0, 2), ["list:Incidents:9876543", "list:Incidents:9876543Z"]);
  assert.ok(calls.includes("projection:TicketConversationItem:9876543Z"));
});

test("loadTicket: numero a 7 cifre con la Z scritta cerca solo la variante con Z su Touch", async () => {
  const { hda, calls } = fakePortal({});
  await assert.rejects(() => loadTicket(hda, "9876543Z", { rowReader, conditionsFor, caps: {} }), /non trovato/);
  assert.deepEqual(calls.filter((c) => c.startsWith("list:")), ["list:Incidents:9876543Z"]);
});

test("loadTicket: numero a 5-7 cifre assente su Touch segnala errore di ticket storico (Ricerca avanzata)", async () => {
  const { hda, calls } = fakePortal({});
  await assert.rejects(
    () => loadTicket(hda, "8900042", { rowReader, conditionsFor, caps: {} }),
    (err) => {
      assert.equal(err.isLegacyTicket, true);
      assert.equal(err.ticketNum, "8900042");
      assert.match(err.message, /Ricerca avanzata/);
      return true;
    },
  );
  assert.deepEqual(calls.filter((c) => c.startsWith("list:")), ["list:Incidents:8900042", "list:Incidents:8900042Z"]);
});

test("loadTicket: se Projection rifiuta le colonne estese OTHERDEPT/REMOTETKT, riprova con CONV_COLUMNS_CORE senza perdere TextHTML", async () => {
  const triedCols = [];
  const hda = {
    async projection(entity, _cond, cols) {
      if (entity === "Incident") return [{ ID: "11Z", Subject: "Prova", ProblemHTML: "<p>Richiesta</p>", Date: D("2026-03-01T09:00:00") }];
      triedCols.push([...cols]);
      if (cols.includes("OTHERDEPT")) throw new Error("Invalid column OTHERDEPT");
      return [{ ID: "m1", UserID: "U1", "User.FullName": "Laura Verdi", TextHTML: "<p>Risposta completa oltre 500 caratteri</p>", FirstUpdate: D("2026-03-01T10:00:00"), SiteVisible: false }];
    },
  };
  const caps = {};
  const full = await loadTicket(hda, "11Z", { row: { id: "11Z", subject: "Prova" }, caps });
  assert.equal(triedCols.length, 2);
  assert.deepEqual(triedCols[0], CONV_COLUMNS);
  assert.deepEqual(triedCols[1], CONV_COLUMNS_CORE);
  assert.equal(caps.convCoreOnly, true);
  assert.equal(caps.convVia, "projection");
  assert.equal(full.timeline[1].internal, true);
  assert.match(full.timeline[1].text, /oltre 500 caratteri/);
});

test("formatTicketTxt: estrazione cronologica completa con note interne, 2° livello (OTHERDEPT/REMOTETKT), partner, gruppo, data/ora e allegati", () => {
  const items = [
    // volutamente fuori ordine per verificare il riordino cronologico
    {
      ID: "m3",
      UserID: "U1",
      "User.FullName": "Laura Verdi",
      Text: "Confermiamo la correzione sulla versione 26.12.",
      FirstUpdate: D("2026-11-20T15:40:00"),
      SiteVisible: true,
    },
    {
      ID: "m2",
      UserID: "U9",
      "User.FullName": "Marco Fontana",
      Text: "Analisi 2° livello: anomalia riprodotta su SQL.",
      FirstUpdate: D("2026-11-19T11:25:00"),
      SiteVisible: false,
      OTHERDEPT: true,
      REMOTETKT: "2L-9941",
    },
    {
      ID: "m1",
      UserID: "U1",
      "User.FullName": "Laura Verdi",
      Text: "Nota interna di presa in carico.",
      FirstUpdate: D("2026-11-18T10:05:00"),
      SiteVisible: false,
    },
    {
      ID: "m1b",
      UserID: "#HDAMAIL#",
      "Contact.FirstName": "Mario",
      "Contact.LastName": "Rossi",
      "Account.CompanyName": "PARTNER ALFA SRL",
      Text: "Allego il file di log richiesto.",
      FirstUpdate: D("2026-11-18T14:15:00"),
      SiteVisible: true,
    },
  ];
  const row = {
    id: "11973804Z",
    source: "touch",
    subject: "Detassazione premi di risultato",
    statusId: "S6",
    statusText: "Risolto",
    typeText: "Assistenza",
    priorityText: "P2 - Alta",
    account: "PARTNER ALFA SRL",
    customerCode: "100234",
    originalClient: "BETA MECCANICA SPA",
    contact: "Mario Rossi",
    ownerGroup: "Paghe 1° Livello",
    ownerUser: "Laura Verdi",
    assignedGroup: "Paghe 2° Livello",
    assigned: "Laura Verdi",
    catalog: "Paghe Infinity",
    date: new Date(2026, 10, 18, 9, 15),
    lastChange: new Date(2026, 10, 20, 16, 0),
  };
  const attachments = [
    { id: "A1", fileName: "log_errore.txt", sizeKb: 12.4, author: "Mario Rossi", date: new Date(2026, 10, 18, 14, 15), parentObject: "TicketConversationItem", parentObjectId: "m1b" },
  ];
  const timeline = buildTimeline({
    ticket: {
      ID: "11973804Z",
      Subject: row.subject,
      ProblemHTML: "<p>Nel cedolino manca la detassazione.</p>",
      SolutionHTML: "<p>Aggiornato parametro voce.</p>",
      Date: D("2026-11-18T09:15:00"),
      ClosureDate: D("2026-11-20T16:00:00"),
    },
    row,
    items,
    attachments,
  });

  // Anche se passiamo la timeline invertita, formatTicketTxt la ristampa sempre in ordine cronologico
  const reversedFull = { id: "11973804Z", source: "touch", row, ticket: { TKMAILTO: "m.rossi@alfa.it" }, attachments, timeline: timeline.slice().reverse() };
  assert.equal(ticketTxtFilename(reversedFull), "ticket_11973804Z.txt");

  const txt = formatTicketTxt(reversedFull, { exportedAt: new Date(2026, 10, 27, 17, 50) });
  assert.match(txt, /TICKET #11973804Z — Detassazione premi di risultato/);
  assert.match(txt, /Cliente \/ Partner:\s+PARTNER ALFA SRL \(cod\. 100234\)/);
  assert.match(txt, /Cliente originale:\s+BETA MECCANICA SPA/);
  assert.match(txt, /Gruppo owner:\s+Paghe 1° Livello/);
  assert.match(txt, /Totale scambi:\s+6 \(di cui 2 note interne \/ 2° livello\)/);
  assert.match(txt, /log_errore\.txt \(12,4 KB/);

  // Verifica ordine cronologico e contenuti chiave di ogni scambio
  const i1 = txt.indexOf("[1] RICHIESTA INIZIALE");
  const i2 = txt.indexOf("[2] NOTA INTERNA\n");
  const i3 = txt.indexOf("[3] MESSAGGIO CLIENTE / PARTNER");
  const i4 = txt.indexOf("[4] NOTA INTERNA / SCAMBIO 2° LIVELLO");
  const i5 = txt.indexOf("[5] RISPOSTA OPERATORE");
  const i6 = txt.indexOf("[6] SOLUZIONE");
  assert.ok(i1 > 0 && i2 > i1 && i3 > i2 && i4 > i3 && i5 > i4 && i6 > i5, "tutti i 6 scambi presenti in ordine cronologico");

  assert.match(txt.slice(i1, i2), /Data e ora:\s+18\/11\/2026 09:15[\s\S]*Chi scrive:\s+Mario Rossi \(Cliente \/ Partner\)[\s\S]*Gruppo \/ Partner:\s+PARTNER ALFA SRL \(cod\. 100234\) — Cliente originale: BETA MECCANICA SPA/);
  assert.match(txt.slice(i2, i3), /Data e ora:\s+18\/11\/2026 10:05[\s\S]*Chi scrive:\s+Laura Verdi \(Operatore\)[\s\S]*Visibilità:\s+NON visibile a clienti e partner \(Nota interna\)/);
  assert.match(txt.slice(i3, i4), /Data e ora:\s+18\/11\/2026 14:15[\s\S]*Allegati messaggio:\s+log_errore\.txt \(12,4 KB\)/);
  assert.match(txt.slice(i4, i5), /Data e ora:\s+19\/11\/2026 11:25[\s\S]*Chi scrive:\s+Marco Fontana \(Operatore\)[\s\S]*Gruppo \/ Partner:\s+Altro reparto \/ 2° livello \(rif\. 2L-9941\)[\s\S]*Rif\. 2° livello:\s+Ticket remoto: 2L-9941[\s\S]*Visibilità:\s+NON visibile a clienti e partner \(Nota interna \/ scambio 2° livello\)/);
  assert.match(txt.slice(i6), /Data e ora:\s+20\/11\/2026 16:00[\s\S]*Aggiornato parametro voce\./);
});

test("buildTimeline & formatTicketTxt: preserva messaggi con sola immagine incollata senza scartarli o deduplicarli", () => {
  const tl = buildTimeline({
    ticket: {
      ID: "100Z",
      Subject: "Solo schermate",
      ProblemHTML: '<p><img src="Image/InlineImage/11111111-1111-1111-1111-111111111111"></p>',
      Date: D("2026-12-04T09:00:00"),
      SolutionHTML: '<p><img src="Image/InlineImage/22222222-2222-2222-2222-222222222222"></p>',
      ClosureDate: D("2026-12-04T10:00:00"),
    },
    row: { id: "100Z", account: "Studio Test", date: new Date(2026, 11, 4, 9, 0) },
    items: [
      { ID: "m1", UserID: "U1", "User.FullName": "Laura Verdi", TextHTML: '<p><img src="Image/InlineImage/33333333-3333-3333-3333-333333333333"></p>', FirstUpdate: D("2026-12-04T09:05:00"), SiteVisible: true },
      { ID: "m2", UserID: "U1", "User.FullName": "Laura Verdi", TextHTML: '<p><img src="Image/InlineImage/44444444-4444-4444-4444-444444444444"></p>', FirstUpdate: D("2026-12-04T09:05:10"), SiteVisible: true },
    ],
    attachments: [],
  });
  assert.equal(tl.length, 4, "richiesta + 2 risposte nella stessa minuto con sola immagine + soluzione");
  const txt = formatTicketTxt({ id: "100Z", source: "touch", row: { id: "100Z", subject: "Solo schermate" }, timeline: tl, attachments: [] });
  assert.equal((txt.match(/\[Immagine incollata nel messaggio\]/g) || []).length, 4);
});

test("normalizeItem: BrainBusiness (#BB#) con ContactID/AccountID è cliente con nome del contatto/partner", () => {
  // Caso reale dalla cattura HDA Touch (T6241430Z su ticket 12044583Z)
  const bb = normalizeItem({
    ID: "T6241430Z",
    UserID: "#BB#",
    "User.FullName": "BrainBusiness",
    ContactID: "C35561X",
    "Contact.FirstName": "Gino",
    "Contact.LastName": "Basili",
    AccountID: "C185995X",
    "Account.CompanyName": "EVOTRE SRL",
    SiteVisible: true,
    Text: "Ciao Mariangela, ma rifare il cedolino è un problema?",
    FirstUpdate: D("2026-12-10T14:46:00"),
  });
  assert.equal(bb.role, "customer");
  assert.equal(bb.author, "Gino Basili");
  assert.equal(bb.account, "EVOTRE SRL");
  assert.equal(bb.internal, false);

  // Solo AccountID senza ContactID → nome azienda/partner, ruolo customer
  const acctOnly = normalizeItem({
    ID: "T2",
    UserID: "#BB#",
    "User.FullName": "BrainBusiness",
    AccountID: "C185995X",
    "Account.CompanyName": "EVOTRE SRL",
    SiteVisible: true,
    Text: "Risposta dal partner",
  });
  assert.equal(acctOnly.role, "customer");
  assert.equal(acctOnly.author, "EVOTRE SRL");

  // Nota interna tecnica di BrainBusiness senza ContactID né AccountID → resta sistema (non cliente)
  const bbSys = normalizeItem({
    ID: "T3",
    UserID: "#BB#",
    "User.FullName": "BrainBusiness",
    SiteVisible: false,
    Text: "Aggiornamento automatico stato",
  });
  assert.equal(bbSys.role, "system");
  assert.equal(bbSys.author, "Sistema");
  assert.equal(bbSys.internal, true);

  // Operatore reale (nessun ContactID/AccountID) → operatore
  const op = normalizeItem({
    ID: "T6235728Z",
    UserID: "P7274X",
    "User.FullName": "VARRIALE MARIANGELA",
    ContactID: "",
    AccountID: "",
    SiteVisible: true,
    Text: "Ciao Gino",
  });
  assert.equal(op.role, "operator");
  assert.equal(op.author, "VARRIALE MARIANGELA");
});

test("fetchIncidentRow: legge il ticket direttamente via Projection/Get risolvendo etichette da lookups e getObject", async () => {
  const hda = {
    async projection(entity, conds) {
      assert.equal(entity, "Incident");
      assert.equal(conds[0].value, "12027823Z");
      return [{
        ID: "12027823Z",
        Subject: "copia integrale rapporto di lavoro",
        Problem: "Richiesta test",
        TicketStatusID: "Z5C",
        TicketTypeID: "T10Z",
        TicketPriorityID: "P4",
        Date: D("2026-12-03T12:31:00"),
        LastChange: D("2026-12-14T16:00:00"),
        AccountID: "C245317X",
        ContactID: "C8461X",
        OwnerUserGroupID: "G10663HR",
        OwnerUserID: "P2430X",
        AssignedUserID: "P2430X",
        CTITMDESC: "HR > Paghe > Paghe Infinity",
        CLASSCLI: "Infinity Business Partner",
      }];
    },
    async getObject(coll, id) {
      if (coll === "Accounts" && id === "C245317X") return { CompanyName: "HRZ S.P.A.", AccountCode: "122143" };
      if (coll === "Contacts" && id === "C8461X") return { FirstName: "ALBERTO", LastName: "ZAMBELLI" };
      return null;
    },
  };
  const lookups = {
    label(kind, id) {
      if (kind === "groups" && id === "G10663HR") return "Paghe Infinity - Paghe Web P";
      if (kind === "users" && id === "P2430X") return "OPERATORE TEST";
      return null;
    },
  };
  const row = await fetchIncidentRow(hda, "12027823Z", { lookups });
  assert.equal(row.id, "12027823Z");
  assert.equal(row.account, "HRZ S.P.A.");
  assert.equal(row.customerCode, "122143");
  assert.equal(row.contact, "ALBERTO ZAMBELLI");
  assert.equal(row.ownerGroup, "Paghe Infinity - Paghe Web P");
  assert.equal(row.assigned, "OPERATORE TEST");
  assert.equal(row.statusText, "Assegnato");
});

test("loadTicket: se ListData con Domain torna 0 righe, riprova senza Domain e sintetizza la riga da Incident", async () => {
  const listCalls = [];
  const hda = {
    async listData(coll, opts) {
      if (coll === "Incidents") {
        listCalls.push(opts.conditions);
        return { rows: [], total: 0 };
      }
      return { rows: [], total: 0 };
    },
    async projection(entity) {
      if (entity === "Incident") {
        return [{ ID: "12027823Z", Subject: "Ticket fuori dominio", Problem: "Dettaglio", TicketStatusID: "Z5C", Date: D("2026-12-03T12:31:00") }];
      }
      return [];
    },
  };
  const condWithDomain = (id) => [
    { property: "id", value: "1", op: "eq", extKey: "TICKETDOMAIN", id: "Domain" },
    { property: "ID", value: id, op: "eq", id: "ID" },
  ];
  const full = await loadTicket(hda, "12027823Z", { rowReader, conditionsFor: condWithDomain, caps: {} });
  assert.equal(listCalls.length, 2, "prima con Domain, poi retry senza Domain");
  assert.equal(listCalls[0].length, 2);
  assert.equal(listCalls[1].length, 1);
  assert.equal(listCalls[1][0].property, "ID");
  assert.equal(full.id, "12027823Z");
  assert.equal(full.row.id, "12027823Z");
  assert.equal(full.row.subject, "Ticket fuori dominio");
  assert.equal(full.row.statusText, "Assegnato");
});

// ---------------------------------------------------------------- richiesta troncata e doppioni

const LONG_REQUEST =
  "Buongiorno, da questa mattina la procedura di elaborazione dei cedolini si interrompe con un errore durante il calcolo dei contributi. " +
  "Abbiamo provato a rilanciare l'elaborazione su tutti i dipendenti, poi solo sui dipendenti a tempo indeterminato, ma il risultato non cambia. " +
  "Il log della procedura riporta diverse righe di avviso relative alle voci variabili del mese e una riga finale di errore bloccante. " +
  "Abbiamo verificato le tabelle aggiornate con l'ultimo rilascio e i parametri della ditta sembrano corretti, come nei mesi precedenti. " +
  "Vi chiediamo di verificare con urgenza perché dobbiamo consegnare i cedolini entro domani mattina al cliente finale. " +
  "In allegato al ticket trovate il log completo. Dettaglio tecnico dell'errore finale: codice 0xE42 sul modulo contributi INPS, voce 1250.";

test("buildTimeline: richiesta troncata dall'elenco → il messaggio di creazione ne porta il testo completo invece di sparire", () => {
  assert.ok(LONG_REQUEST.length > 600);
  const preview = LONG_REQUEST.slice(0, 500);
  const tl = buildTimeline({
    ticket: {},
    row: { id: "5Z", problem: preview, contact: "Anna B" },
    items: [
      { ID: "c1", UserID: "#HDASRV#", MSGDIR: "CREATION", Text: LONG_REQUEST, FirstUpdate: D("2026-01-01T10:00:00") },
      { ID: "c2", UserID: "U1", "User.FullName": "Op", Text: "Verifichiamo subito.", FirstUpdate: D("2026-01-01T11:00:00") },
    ],
  });
  assert.deepEqual(tl.map((e) => e.kind), ["request", "message"]);
  assert.equal(tl[0].text, LONG_REQUEST);
  assert.equal(tl[0].truncated, false);
  assert.equal(tl[0].author, "Anna B");
  assert.equal(tl[1].text, "Verifichiamo subito.");
  const txt = formatTicketTxt({ id: "5Z", row: { id: "5Z", subject: "Errore" }, timeline: tl, attachments: [] });
  assert.match(txt, /0xE42/);
  assert.doesNotMatch(txt, /testo troncato/);

  // richiesta completa dal ticket: il messaggio di creazione si toglie e la richiesta resta quella del ticket
  const tl2 = buildTimeline({
    ticket: { Problem: "Richiesta originale del ticket con tutti i dettagli." },
    row: { id: "5Z" },
    items: [{ ID: "c1", UserID: "#HDASRV#", MSGDIR: "CREATION", Text: "Richiesta originale del ticket con tutti i dettagli. Altro testo", FirstUpdate: D("2026-01-01T10:00:00") }],
  });
  assert.deepEqual(tl2.map((e) => e.kind), ["request"]);
  assert.equal(tl2[0].text, "Richiesta originale del ticket con tutti i dettagli.");
});

test("loadTicket: senza dati del ticket la nota 'testo completo non disponibile' compare solo se la richiesta resta troncata", async () => {
  const preview = LONG_REQUEST.slice(0, 500);
  const portal = (withCreation) => ({
    async projection(entity) {
      if (entity === "Incident") throw new Error("The underlying connection was closed");
      return [
        ...(withCreation ? [{ ID: "c1", UserID: "#HDASRV#", MSGDIR: "CREATION", TextHTML: `<p>${LONG_REQUEST}</p>`, FirstUpdate: D("2026-01-01T10:00:00"), SiteVisible: true }] : []),
        { ID: "c2", UserID: "U1", "User.FullName": "Op", Text: "Verifichiamo subito.", FirstUpdate: D("2026-01-01T11:00:00"), SiteVisible: true },
      ];
    },
    async wscGet() {
      throw new Error("The underlying connection was closed");
    },
  });
  const full = await loadTicket(portal(true), "5Z", { row: { id: "5Z", subject: "Errore", problem: preview }, caps: {} });
  assert.equal(full.ticket, null);
  assert.equal(full.timeline[0].kind, "request");
  assert.equal(full.timeline[0].truncated, false);
  assert.match(full.timeline[0].text, /0xE42/);
  assert.ok(full.timeline[0].html);
  assert.equal(full.timeline.length, 2);
  assert.ok(!full.notes.some((n) => /Testo completo della richiesta/.test(n)));

  const partial = await loadTicket(portal(false), "5Z", { row: { id: "5Z", subject: "Errore", problem: preview }, caps: {} });
  assert.equal(partial.timeline[0].truncated, true);
  assert.ok(partial.notes.some((n) => /Testo completo della richiesta non disponibile/.test(n)));
});

test("buildTimeline: messaggi diversi con lo stesso inizio nello stesso minuto restano tutti (nota interna inclusa)", () => {
  const template =
    "Gentile cliente, in riferimento alla sua segnalazione le comunichiamo che il nostro reparto tecnico ha preso in carico la richiesta e la sta analizzando con la massima priorità possibile. ";
  assert.ok(template.length > 170);
  const tl = buildTimeline({
    ticket: {},
    row: {},
    items: [
      { ID: "m1", UserID: "U1", "User.FullName": "Op", Text: template + "La ricontatteremo a breve.", FirstUpdate: D("2026-01-05T10:00:00"), SiteVisible: true },
      { ID: "m2", UserID: "U1", "User.FullName": "Op", Text: template + "NOTA INTERNA: patch da verificare con il 2° livello.", FirstUpdate: D("2026-01-05T10:00:10"), SiteVisible: false },
    ],
  });
  assert.equal(tl.length, 2);
  assert.equal(tl[1].internal, true);
  assert.match(timelineText(tl), /NOTA INTERNA: patch da verificare/);
  assert.match(formatTicketTxt({ id: "1Z", row: { id: "1Z" }, timeline: tl, attachments: [] }), /patch da verificare/);

  // stesso testo ma una pubblica e una interna: non sono doppioni
  const tl2 = buildTimeline({
    ticket: {},
    row: {},
    items: [
      { ID: "p", UserID: "U1", "User.FullName": "Op", Text: "Aggiornato il parametro.", FirstUpdate: D("2026-01-05T10:00:00"), SiteVisible: true },
      { ID: "i", UserID: "U1", "User.FullName": "Op", Text: "Aggiornato il parametro.", FirstUpdate: D("2026-01-05T10:00:05"), SiteVisible: false },
    ],
  });
  assert.deepEqual(tl2.map((e) => e.internal), [false, true]);
});

test("buildTimeline: messaggi senza testo (solo allegati) di autori diversi nello stesso minuto non si fondono; i veri doppioni sì", () => {
  const att = (id, user, name, sec) => ({ ID: id, UserID: user, "User.FullName": name, Text: "", "TicketConversationItemStat.AttachmentCount": 1, FirstUpdate: D(`2026-01-06T09:00:${sec}`), SiteVisible: true });
  // elenco allegati non disponibile (listAttachments fallito): restano i soli conteggi
  const tl = buildTimeline({ ticket: {}, row: {}, items: [att("a1", "U1", "Laura Verdi", "05"), att("a2", "U2", "Marco Fontana", "20")], attachments: [] });
  assert.deepEqual(tl.map((e) => e.author), ["Laura Verdi", "Marco Fontana"]);
  // stesso autore, stesso testo, stesso minuto: doppione del portale
  const dup = buildTimeline({
    ticket: {},
    row: {},
    items: [
      { ID: "d1", UserID: "U1", "User.FullName": "Op", Text: "Prima   risposta", FirstUpdate: D("2026-01-02T09:00:00") },
      { ID: "d2", UserID: "U1", "User.FullName": "Op", Text: "Prima risposta", FirstUpdate: D("2026-01-02T09:00:20") },
    ],
  });
  assert.equal(dup.length, 1);
});

// ---------------------------------------------------------------- annullamento dei caricamenti superati

const abortErr = () => Object.assign(new Error("Richiesta annullata"), { name: "AbortError" });
/** Risposta finta dopo `ms`; rifiuta con AbortError appena il segnale viene annullato (come il trasporto reale). */
function later(value, ms, signal, fail = null) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortErr());
    const t = setTimeout(() => (fail ? reject(fail) : resolve(value)), ms);
    if (signal) signal.addEventListener("abort", () => { clearTimeout(t); reject(abortErr()); }, { once: true });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Portale finto lento: registra ogni chiamata e il segnale ricevuto */
function slowPortal({ ms = 40, incidentFails = false } = {}) {
  const calls = [];
  const hda = {
    projection(entity, _conds, _cols, _limit, signal) {
      calls.push({ name: "projection:" + entity, signal });
      if (entity === "Incident") return later([{ ID: "7Z", Subject: "Lento", ProblemHTML: "<p>Richiesta</p>" }], ms, signal, incidentFails ? new Error("non consentito") : null);
      return later([{ ID: "m1", UserID: "U1", "User.FullName": "Op", Text: "Risposta", FirstUpdate: D("2026-02-01T08:00:00") }], ms, signal);
    },
    wscGet(_e, id, signal) {
      calls.push({ name: "get", signal });
      return later({ ID: id, Subject: "Lento", ProblemHTML: "<p>Richiesta</p>" }, ms, signal);
    },
    listData(coll, opts) {
      calls.push({ name: "list:" + coll + (opts.viewId ? ":" + opts.viewId : ""), signal: opts.signal });
      if (coll === "Incidents") return later({ rows: [], total: 0 }, ms, opts.signal);
      return later({ rows: [], total: 0 }, ms, opts.signal);
    },
    listAttachments(_id, signal) {
      calls.push({ name: "attachments", signal });
      return later([], ms, signal);
    },
  };
  return { hda, calls };
}

test("loadTicket con signal annullato a metà: AbortError, nessun ripiego e caps invariati", async () => {
  const { hda, calls } = slowPortal();
  const caps = { ticketVia: "projection" };
  const before = structuredClone(caps);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 10);
  await assert.rejects(() => loadTicket(hda, "7Z", { row: { id: "7Z", subject: "Lento" }, caps, signal: ac.signal }), (e) => e.name === "AbortError");
  await sleep(80);
  assert.deepEqual(caps, before);
  assert.deepEqual(calls.map((c) => c.name).sort(), ["attachments", "projection:Incident", "projection:TicketConversationItem"]);
  assert.ok(calls.every((c) => c.signal === ac.signal), "ogni richiesta riceve il segnale");
});

test("loadTicket: annullato durante la Projection non prova WSC/Get né l'elenco ConversationHistory", async () => {
  const { hda, calls } = slowPortal();
  const caps = {};
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 10);
  await assert.rejects(() => loadTicket(hda, "7Z", { row: { id: "7Z" }, caps, signal: ac.signal }), { name: "AbortError" });
  await sleep(80);
  const names = calls.map((c) => c.name);
  assert.ok(!names.includes("get"));
  assert.ok(!names.includes("list:TicketConversationItems:ConversationHistory"));
  assert.deepEqual(caps, {});

  // solo il numero: annullato durante ListData con dominio → niente secondo tentativo senza dominio
  const p2 = slowPortal();
  const ac2 = new AbortController();
  setTimeout(() => ac2.abort(), 10);
  const condWithDomain = (id) => [
    { property: "id", value: "1", op: "eq", extKey: "TICKETDOMAIN", id: "Domain" },
    { property: "ID", value: id, op: "eq", id: "ID" },
  ];
  await assert.rejects(() => loadTicket(p2.hda, "7Z", { rowReader, conditionsFor: condWithDomain, caps: {}, signal: ac2.signal }), { name: "AbortError" });
  await sleep(80);
  assert.deepEqual(p2.calls.map((c) => c.name), ["list:Incidents"]);
});

test("loadTicket: un errore vero (non annullamento) continua a usare i ripieghi; un segnale mai annullato non cambia il risultato", async () => {
  const p = slowPortal({ ms: 1, incidentFails: true });
  const caps = {};
  const full = await loadTicket(p.hda, "7Z", { row: { id: "7Z", subject: "Lento" }, caps, signal: new AbortController().signal });
  assert.equal(caps.ticketVia, "get");
  assert.ok(p.calls.some((c) => c.name === "get"));
  assert.equal(full.ticket.ID, "7Z");

  const { hda } = fakePortal({ "9876543Z": { ID: "9876543Z", Subject: "Ticket nativo Touch", ProblemHTML: "<p>Richiesta</p>" } });
  const a = await loadTicket(hda, "9876543", { rowReader, conditionsFor, caps: {} });
  const b = await loadTicket(hda, "9876543", { rowReader, conditionsFor, caps: {}, signal: new AbortController().signal });
  assert.deepEqual(b, a);
});

test("hda.wscGet inoltra il signal al trasporto", async () => {
  const reqs = [];
  const hda = makeHda({ request: async (req) => (reqs.push(req), { data: { ID: req.path.split("/")[4].split("?")[0] } }) });
  const ac = new AbortController();
  const d = await hda.wscGet("Incident", "1Z", ac.signal);
  assert.equal(d.ID, "1Z");
  assert.equal(reqs[0].signal, ac.signal);
  assert.equal(reqs[0].method, "POST");
  assert.match(reqs[0].path, /^\/WSC\/Get\/Incident\/1Z\?_pl=it$/);
  await hda.wscGet("Incident", "2Z");
  assert.equal(reqs[1].signal, undefined);
});

// ---------------------------------------------------------------- ricerca di una variante del numero ticket

const DOMAIN = { property: "id", value: "1", op: "eq", extKey: "TICKETDOMAIN", id: "Domain" };
const conditionsForIdD = (id) => [{ ...DOMAIN }, { property: "ID", value: id, op: "eq", id: "ID" }];
const readRawRows = (rows) => rows.map((r) => ({ id: r.c23, subject: r.c45 }));
const INC = { ID: "12027823Z", Subject: "Ticket fuori dominio", Problem: "Dettaglio", TicketStatusID: "Z5C", Date: D("2026-12-03T12:31:00"), AccountID: "C1X" };

/** Ambiente finto per findTicketVariant con ritardi configurabili */
function variantEnv({ domainRows = [], noDomainRows = [], noDomainError = null, projRec = null, getRec = null, ms = {} } = {}) {
  const calls = [];
  const seen = {};
  const listIncidents = ({ conditions, page, start, limit, signal }) => {
    assert.deepEqual([page, start, limit], [1, 0, 5]);
    const withDomain = conditions.some((c) => c.id === "Domain");
    calls.push(withDomain ? "list:domain" : "list:nodomain");
    if (withDomain) return later({ rows: domainRows, total: domainRows.length }, ms.domain ?? 5, signal);
    assert.deepEqual(conditions, [{ property: "ID", value: "12027823Z", op: "eq", id: "ID" }]);
    return later({ rows: noDomainRows, total: noDomainRows.length }, ms.noDomain ?? 20, signal, noDomainError);
  };
  const hda = {
    projection(entity, _conds, _cols, _limit, signal) {
      calls.push("projection");
      seen.projectionSignal = signal;
      return later(projRec ? [projRec] : [], ms.projection ?? 5, signal);
    },
    wscGet(_e, _id, signal) {
      calls.push("get");
      return later(getRec, ms.get ?? 5, signal, getRec ? null : new Error("Object Not Found"));
    },
    getObject(coll) {
      calls.push("getObject:" + coll);
      return Promise.resolve(coll === "Accounts" ? { CompanyName: "DITTA SPA" } : null);
    },
  };
  return { calls, seen, opts: { listIncidents, readRawRows, conditionsForId: conditionsForIdD, hda, lookups: null, log: () => {} } };
}

test("findTicketVariant: trovato con il dominio → nessun altro tentativo", async () => {
  const env = variantEnv({ domainRows: [{ c23: "12027823Z", c45: "Nel dominio" }] });
  const rows = await findTicketVariant("12027823Z", env.opts);
  assert.deepEqual(rows, [{ id: "12027823Z", subject: "Nel dominio" }]);
  assert.deepEqual(env.calls, ["list:domain"]);
});

test("findTicketVariant: vince l'elenco senza dominio anche se la lettura diretta avrebbe un record (che viene annullata)", async () => {
  const env = variantEnv({ noDomainRows: [{ c23: "12027823Z", c45: "Fuori dominio" }], projRec: INC, ms: { noDomain: 10, projection: 60 } });
  const rows = await findTicketVariant("12027823Z", env.opts);
  assert.deepEqual(rows, [{ id: "12027823Z", subject: "Fuori dominio" }]);
  assert.equal(env.calls[0], "list:domain");
  assert.ok(env.calls.includes("projection"), "lettura diretta partita insieme al fallback");
  assert.equal(env.seen.projectionSignal.aborted, true);
  await sleep(80);
  assert.ok(!env.calls.some((c) => c.startsWith("getObject")));
  assert.ok(!env.calls.includes("get"));
});

test("findTicketVariant: elenco senza dominio vuoto → riga diretta uguale a fetchIncidentRow", async () => {
  const env = variantEnv({ projRec: INC, ms: { projection: 30, noDomain: 5 } });
  const rows = await findTicketVariant("12027823Z", env.opts);
  assert.equal(env.calls[0], "list:domain");
  const expected = await fetchIncidentRow(
    { projection: async () => [INC], getObject: async (coll) => (coll === "Accounts" ? { CompanyName: "DITTA SPA" } : null) },
    "12027823Z",
  );
  assert.deepEqual(rows, [expected]);
  assert.equal(rows[0].account, "DITTA SPA");
  assert.equal(rows[0].subject, "Ticket fuori dominio");
  // le stesse due metà usate a mano danno la stessa riga
  const rec = await fetchIncidentRecord({ projection: async () => [INC] }, "12027823Z");
  assert.deepEqual(await incidentRowFromRecord({ getObject: async (coll) => (coll === "Accounts" ? { CompanyName: "DITTA SPA" } : null) }, rec), expected);
});

test("findTicketVariant: Projection vuota → si usa la riga di WSC/Get", async () => {
  const env = variantEnv({ getRec: { ...INC, Subject: "Da WSC/Get" } });
  const rows = await findTicketVariant("12027823Z", env.opts);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, "12027823Z");
  assert.equal(rows[0].subject, "Da WSC/Get");
  assert.equal(env.calls[0], "list:domain");
  assert.ok(env.calls.indexOf("get") > env.calls.indexOf("projection"));
});

test("findTicketVariant: nulla da nessuna parte → []", async () => {
  const env = variantEnv({});
  assert.deepEqual(await findTicketVariant("12027823Z", env.opts), []);
  assert.deepEqual([...env.calls].sort(), ["get", "list:domain", "list:nodomain", "projection"]);
  assert.equal(env.calls[0], "list:domain");
});

test("findTicketVariant: AuthError del fallback senza dominio si propaga e annulla la lettura diretta", async () => {
  const authErr = Object.assign(new Error("Sessione Touch non attiva"), { name: "AuthError" });
  const env = variantEnv({ noDomainError: authErr, projRec: INC, ms: { noDomain: 5, projection: 50 } });
  await assert.rejects(() => findTicketVariant("12027823Z", env.opts), { name: "AuthError" });
  assert.equal(env.calls[0], "list:domain");
  assert.equal(env.seen.projectionSignal.aborted, true);
  // un errore qualsiasi del fallback invece non ferma la lettura diretta
  const env2 = variantEnv({ noDomainError: new Error("errore durante il caricamento dei dati"), projRec: INC });
  const rows = await findTicketVariant("12027823Z", env2.opts);
  assert.equal(rows[0].subject, "Ticket fuori dominio");
});

test("findTicketVariant: annullamento esterno → AbortError (prima o durante i fallback)", async () => {
  const env = variantEnv({ ms: { domain: 40 } });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 5);
  await assert.rejects(() => findTicketVariant("12027823Z", { ...env.opts, signal: ac.signal }), { name: "AbortError" });
  assert.deepEqual(env.calls, ["list:domain"]);

  const env2 = variantEnv({ projRec: INC, ms: { domain: 1, noDomain: 40, projection: 40 } });
  const ac2 = new AbortController();
  setTimeout(() => ac2.abort(), 15);
  await assert.rejects(() => findTicketVariant("12027823Z", { ...env2.opts, signal: ac2.signal }), { name: "AbortError" });
  assert.equal(env2.calls[0], "list:domain");
  assert.equal(env2.seen.projectionSignal.aborted, true);
  await sleep(60);
  assert.ok(!env2.calls.some((c) => c.startsWith("getObject")));
});

// ---------------------------------------------------------------- anteprima allegati

test("attachmentPreviewKind: tipo base senza parametri, markup sempre inerte, Office come binario", () => {
  const k = attachmentPreviewKind;
  // HTML servito con charset e senza estensione .html: anteprima ripulita, blob text/plain
  const html = k("text/html; charset=ISO-8859-1", "stampa.jsp");
  assert.equal(html.isHtml, true);
  assert.equal(html.isActive, true);
  assert.equal(html.blobType, "text/plain");
  const xhtml = k("application/xhtml+xml", "report.xhtml");
  assert.equal(xhtml.isHtml, true);
  assert.equal(xhtml.blobType, "text/plain");
  for (const [ct, fn] of [["text/xml", "dati.xml"], ["application/xml", "dati.xml"], ["", "dati.xml"], ["application/rss+xml", "feed"], ["text/xsl", "stile.xsl"]]) {
    const x = k(ct, fn);
    assert.equal(x.isActive, true, `${ct} ${fn}`);
    assert.equal(x.blobType, "text/plain", `${ct} ${fn}`);
    assert.equal(x.isHtml, false);
  }
  assert.equal(k("text/xml", "dati.xml").isText, true);
  // SVG: immagine visibile tramite un blob image/svg+xml riservato all'<img>, "Apri in scheda" in text/plain
  const svg = k("image/svg+xml", "logo.svg");
  assert.equal(svg.isImage, true);
  assert.equal(svg.blobType, "text/plain");
  assert.equal(svg.svgImageType, "image/svg+xml");
  assert.equal(k("", "logo.svg").svgImageType, "image/svg+xml");
  assert.equal(k("image/png", "a.png").svgImageType, "");
  // documenti Office (openxmlformats contiene "xml"): scheda binaria, non testo
  for (const [ct, fn] of [
    ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "lettera.docx"],
    ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "foglio.xlsx"],
    ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "slide.pptx"],
    ["", "foglio.xlsx"],
    ["application/octet-stream", "lettera.docx"],
  ]) {
    const o = k(ct, fn);
    assert.equal(o.isText, false, `${ct} ${fn}`);
    assert.equal(o.isActive, false);
    assert.ok(!o.isPdf && !o.isImage && !o.isCsv && !o.isHtml && !o.isVideo, `${ct} ${fn}`);
    assert.equal(o.blobType, ct || "application/octet-stream");
  }
  // parametri del tipo non cambiano più la classificazione
  assert.equal(k("application/pdf; name=a", "a").isPdf, true);
  assert.equal(k("text/csv; charset=utf-8", "export").isCsv, true);
  assert.equal(k("video/mp4; codecs=avc1", "clip").isVideo, true);
});

test("attachmentPreviewKind: PDF, immagini, CSV, video e testo si classificano come prima", () => {
  // classificazione precedente (reader.js fino alla v5.5.5) per i formati non a markup
  const old = (contentType, fileName) => {
    const mime = String(contentType || "").toLowerCase();
    const fname = String(fileName || "").toLowerCase();
    return {
      isPdf: mime === "application/pdf" || fname.endsWith(".pdf"),
      isImage: mime.startsWith("image/") || /\.(png|jpe?g|gif|webp|bmp|svg)$/.test(fname),
      isCsv: mime === "text/csv" || fname.endsWith(".csv"),
      isText: mime.startsWith("text/") || /json|xml|yaml|yml/.test(mime) || /\.(txt|log|xml|json|sql|ini|cfg|md|properties|inf|rpt)$/.test(fname),
      isVideo: ["video/mp4", "video/webm", "video/ogg"].includes(mime) || /\.(mp4|webm|ogg)$/.test(fname),
      blobType: contentType || "application/octet-stream",
    };
  };
  const cases = [
    ["application/pdf", "fattura.pdf"],
    ["application/octet-stream", "fattura.pdf"],
    ["image/png", "schermata.png"],
    ["image/jpeg", "foto.jpg"],
    ["", "foto.jpeg"],
    ["image/gif", "anim.gif"],
    ["text/csv", "export.csv"],
    ["application/vnd.ms-excel", "export.csv"],
    ["video/mp4", "registrazione.mp4"],
    ["video/webm", "clip.webm"],
    ["text/plain", "log_errore.txt"],
    ["application/octet-stream", "procedura.log"],
    ["application/json", "dati.json"],
    ["application/x-yaml", "conf.yml"],
    ["text/plain", "query.sql"],
    ["application/msword", "vecchio.doc"],
    ["application/vnd.ms-excel", "vecchio.xls"],
    ["application/zip", "archivio.zip"],
    ["application/octet-stream", "setup.exe"],
  ];
  for (const [ct, fn] of cases) {
    const a = attachmentPreviewKind(ct, fn);
    const b = old(ct || "", fn);
    // senza contentType il vecchio codice usava guessMimeFromName per classificare, come ora
    if (ct) for (const key of ["isPdf", "isImage", "isCsv", "isText", "isVideo"]) assert.equal(a[key], b[key], `${key} ${ct} ${fn}`);
    assert.equal(a.isActive, false, `${ct} ${fn}`);
    assert.equal(a.blobType, a.isPdf ? "application/pdf" : b.blobType, `${ct} ${fn}`);
  }
  assert.equal(attachmentPreviewKind("", "foto.jpeg").isImage, true);
  assert.equal(attachmentPreviewKind("", "").blobType, "application/octet-stream");
});
