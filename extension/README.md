# Ricerca TKT — Estensione Chrome / Edge (v5.5)

Applicazione dedicata in una scheda del browser per cercare e leggere **ticket**, **Knowledge Base** e **FAQ** di **HDA TOUCH** (`https://zucchetti.support/HDAPortal/`) — più **Ricerca avanzata** dell'Area Riservata — con interfaccia Helpdesk in **tema scuro (nero e blu ad alto contrasto)** o **tema chiaro (bianco e blu)** intercambiabile con un clic, barra rapida delle **Date** sopra i risultati, **ordine predefinito dei risultati personalizzabile** e **aggiornamenti automatici**.

Parla in **sola lettura** con gli stessi servizi dati che usa l'interfaccia di Touch (`WSCView/ListData`, `WSCView/List`, `WSCView/HTMLPreview`, `WSC/Projection`, `WSCView/GetStaticList`, `WSCView/GetStaticSimpleList`, `WSCView/TreeData`), usando la sessione già aperta nel browser. Non chiama mai `Detail`, `DoLockObject`, `Save`, `Delete` o `Close`: leggere un ticket, un articolo KB o una FAQ qui **non blocca mai il record** in Touch per gli altri operatori.

## Installazione (Chrome o Edge, nessuna compilazione)

1. Scarica o clona questa cartella sul PC.
2. Apri `chrome://extensions` (oppure `edge://extensions` su Edge).
3. Attiva **Modalità sviluppatore** (in alto a destra su Chrome, a sinistra su Edge).
4. Premi **Carica estensione non pacchettizzata** (*Load unpacked*) e seleziona la cartella `extension`.
5. Fissa l'icona **Ricerca TKT** nella barra del browser (oppure usa <kbd>Alt</kbd>+<kbd>Maiusc</kbd>+<kbd>T</kbd>).

## Aggiornamenti automatici

Per motivi di sicurezza Chrome ed Edge non permettono a un'estensione caricata da cartella locale di sovrascrivere da sola i propri file senza un piccolo helper locale autorizzato dall'utente. Per attivare gli aggiornamenti automatici **una volta per tutte** (senza permessi amministratore):

1. Nella cartella scaricata di Ricerca TKT fai doppio clic una sola volta su `updater\attiva_autoaggiornamento.bat`.
2. Lo script rileva automaticamente l'ID dell'estensione su Edge e Chrome e registra l'helper `it.ricercatkt.updater` solo nel registro utente (`HKCU`).
3. Da quel momento Ricerca TKT controlla da sola eventuali nuove versioni ogni 4 ore, le scarica, aggiorna i file e ricarica l'estensione automaticamente (oppure con un clic su **Aggiorna ora**), su qualsiasi PC senza bisogno di account o configurazioni extra.

Se la cartella è un **clone Git**, l'helper prova prima `git pull --ff-only origin main` (Git deve essere nel `PATH`), che aggiorna senza toccare le modifiche locali. Se il pull non riesce (per esempio in un clone aggiornato in passato con lo ZIP, Git assente o credenziali richieste) applica l'archivio ZIP come le versioni precedenti: in quel caso le modifiche locali ai file dell'estensione vengono sovrascritte. Chi modifica i file a mano nel clone è meglio che non attivi l'helper e aggiorni con `aggiorna.bat`.

Per disattivare l'helper locale in qualsiasi momento esegui `updater\disattiva_autoaggiornamento.bat`.

## Uso

1. Apri `https://zucchetti.support/HDAPortal/` ed esegui l'accesso normalmente.
2. Clicca l'icona **Ricerca TKT**: si apre la scheda dell'applicazione con la barra di navigazione sinistra (**Fonti**, pulsante **Tema chiaro / Tema scuro** e **Diagnostica**), la colonna **Filtri** (aperta di default e richiudibile con il tasto **Filtri**), la **barra rapida delle Date** subito sopra l'elenco dei risultati, le schede sottolineate (*Risultati · Archivio locale · Preferiti · Recenti*) e, a destra, il pannello **Attività recente** che lascia spazio al **Lettore** quando apri un elemento.
3. **Filtri (HDA Touch)**:
   - **Date (barra rapida in alto sopra i risultati)**: selettore *Aperto* / *Aggiornato* con intervallo *(dal – al)* e scelte rapide (*7 giorni*, *30 giorni*, *12 mesi*, *Quest'anno*, *Anno scorso*). Presente in alto in tutte le 4 fonti con i rispettivi campi data.
   - **Stato**: tre pulsanti chiari (**Aperti**, **In attesa**, **Chiusi**) più *Scegli i singoli stati* con tutti i 32 stati di Touch in italiano. Nessuno scelto = **tutti gli stati** (compresi i chiusi, che Touch di solito nasconde).
   - **Gruppi e persone**: *Gruppo di lavoro (Gruppo owner)*, *Gruppo partecipante* (ticket in cui il gruppo è owner, in carico o ha avuto interventi/note dei propri operatori, con scelta rapida **Il mio gruppo**), *Assegnato a (in carico ora)* (chi ha in lavorazione il ticket adesso, operatore o gruppo, con scelta rapida **Solo i miei**), *Owner del ticket (titolare)* (l'operatore *Owner* in Touch, che può differire da *Assegnato a* se il ticket è stato girato), *Modificato da*, con suggerimenti immediati e scelta multipla a "gettoni".
   - **Cliente e prodotto**: *Cliente* (per ragione sociale o codice), *Prodotto*, *Classificazione cliente*.
   - **Testo, tipo e priorità**: barra principale (numero ticket o parole), *L'oggetto contiene*, *Tag*, *Tipo di ticket*, *Priorità*.
4. **Lettura del ticket**:
   - Un'unica **timeline ordinata**: *Richiesta iniziale* → *Messaggi* → *Soluzione*, senza il messaggio automatico di creazione che ripete la richiesta, con HTML ripulito e **immagini/schermate incollate** visualizzate direttamente nel testo (cliccabili per ingrandirle o scaricarle).
   - **Colori solo sulla barra intestazione (label con ruolo e nominativo)** e **corpo del testo sempre bianco**: **giallo** per i clienti (inclusa la richiesta iniziale), **verde** per le note interne, **blu** per la *Soluzione* nei ticket chiusi.
   - Le risposte email con lo storico citato sotto hanno il pulsante **Mostra il testo citato**.
   - I numeri di ticket citati nel testo (es. `tk 10500123`) sono cliccabili e aprono quel ticket direttamente nel lettore.
   - Barra strumenti della conversazione: mostra/nascondi **Note interne**, ordine **Dal più vecchio / Dal più recente**, **Cerca nel ticket** con evidenziazione immediata, **Copia** tutto il ticket come testo pulito, **Apri in Touch** (apre il dettaglio nella scheda di Touch).
   - **Estrazione completa in `.txt` e allegati in `.zip`**: subito sopra il riquadro **Allegati** è presente il tasto **Esporta storia (.txt)** che scarica un file di testo leggibile con i metadati del ticket, l'elenco allegati e **tutta la cronologia in ordine cronologico** (incluse note interne e scambi con 2° livello non visibili a clienti e partner). Con più allegati, **Scarica ZIP (N)** li scarica tutti insieme in un unico archivio `.zip`.
5. **Cercare dentro il testo delle conversazioni (Archivio locale)**:
   - Ogni ticket che apri viene salvato automaticamente nell'archivio locale del browser (`IndexedDB`) con **tutta la conversazione**.
   - Con **Archivia** puoi salvare in blocco i ticket della ricerca corrente (2 alla volta con pausa, saltando quelli non modificati).
   - Nella scheda **Archivio locale** la ricerca trova le parole anche dentro tutti i messaggi e le note interne.

## Le fonti: HDA Touch, Ricerca avanzata, Knowledge Base, FAQ

Nella barra laterale sinistra ci sono quattro fonti, ognuna con il proprio colore distintivo e il conteggio dei risultati trovati. Lo stesso colore segna il bordo sinistro della scheda e il badge nel lettore, così si vede sempre da dove proviene ogni elemento.

| Fonte | Che cos'è | Come si cerca |
|---|---|---|
| **HDA Touch** (blu) | I ticket di HDA TOUCH (inclusi i ticket storici migrati) | Parole, numero, barra Date in alto e filtri a sinistra |
| **Ricerca avanzata** (ciano) | La *Ricerca avanzata* dell'Area Riservata: archivio storico completo (anche prima del 2024) | Numero ticket, periodo nella barra Date in alto (riferito all'ultimo aggiornamento o all'apertura), stato aperto/chiuso, codice cliente, gruppo, operatore. **Non cerca per parole** (nel portale i campi oggetto e testo sono disattivati) |
| **Knowledge Base** (verde) | Gli articoli Knowledge Base di **HDA TOUCH** (`KBArticles`) | Parole o codice KB (`KB4335Z`, `KB12051HR`) dalla barra in alto, tasto **Sfoglia tutti**, barra Date in alto e filtri di Touch a sinistra (*Titolo*, *Codice*, *Stato*, *Tipo*, *Cartella*, *Argomento*, *Lingua*, *Prodotto*, *Versione prodotto*, *Allegati*) |
| **FAQ** (azzurro) | Le **FAQ di HDA TOUCH** (`Faqs`), in una scheda completamente dedicata | La barra globale **non** cerca nelle FAQ. Nella scheda FAQ hai la **casella unificata** (*Domanda + Risposta*, più parole, singolare/plurale, ordinamento per attinenza), la barra Date in alto (*Creata* + *Cambio stato da*) e i campi separati *Domanda* / *Risposta* + filtri di Touch a sinistra |

- **Numero ticket** nella casella in alto: si cerca in HDA Touch e, insieme, in Ricerca avanzata (solo per i numeri di 5-7 cifre senza Z). Il ticket si apre da solo e la fonte passa a quella che lo contiene. Un **codice KB** (es. `KB4335Z`) passa invece alla Knowledge Base e apre l'articolo.
- **Niente ricerche non richieste**: ogni fonte ticket/KB cerca solo quando c'è qualcosa da cercare (parole, codice/numero o un filtro). La scheda **FAQ** carica invece l'elenco aggiornato di HD Touch appena la apri, pronto per essere filtrato.
- **L'app si apre sempre vuota**: parole e filtri dell'ultima volta non vengono ricordati. Per ritrovare una ricerca usa *Salva ricerca*. Restano invece l'ordinamento predefinito personalizzato, le impostazioni, i preferiti e i recenti.
- **Parole** nella casella in alto: si cercano in HDA Touch e Knowledge Base (mai nelle FAQ). La scheda Ricerca avanzata lo dice e propone i suoi filtri.
- **Ogni fonte ha i suoi filtri**: i filtri **Date** sono sempre pronti nella barra in alto subito sopra i risultati, mentre la colonna Filtri a sinistra cambia automaticamente con la fonte attiva e vale solo per quella fonte. Cambiare un filtro rifà la ricerca solo lì e non cambia fonte.
- **Scheda Ricerca avanzata**: a sinistra compaiono i suoi filtri e in alto la barra del periodo. Di partenza il periodo è «fino al 2023»; con *Tutti gli anni* si cerca su tutto. Senza nessun filtro non parte nessuna ricerca.
- **Centro servizi**: Ricerca avanzata cerca solo tra i ticket del tuo centro (es. `PAOW`); i partner usano lo stesso portale con un loro centro, e i loro ticket non devono comparire. L'app legge il centro dal modulo di ricerca dell'Area Riservata, oppure lo si scrive in *Diagnostica → Impostazioni → Centro servizi dell'Area Riservata*.
- Nelle viste *Archivio locale*, *Preferiti* e *Recenti* ogni scheda porta il badge e il colore della propria fonte.

## Knowledge Base (HD Touch)

La fonte **Knowledge Base** interroga direttamente `ListData/KBArticles` di **HDA TOUCH**, sostituendo integralmente le vecchie schede SKB dell'Area Riservata. Basta quindi la sessione di HDA TOUCH (non serve più l'Area Riservata).

- **Ricerca**: dalla barra in alto puoi cercare parole (l'app interroga in parallelo il testo completo `FullText` con varianti/asterisco e il `Titolo`, unendo e ordinando per attinenza) oppure un codice articolo (`KB4335Z`, `KB12051HR`). Con **Sfoglia tutti** o scegliendo un filtro a sinistra puoi esplorare tutti gli articoli senza testo.
- **Filtri di Touch**: *Data creazione (dal – al)* e preset rapidi nella barra Date sopra i risultati; a sinistra *Titolo contiene*, *Codice*, *Stato* (**Pubblicato**, **Pubblicato Internamente**, **Non Pubblicato**, **Archived**), *Tipo* (**Informazione**, **Errore**), *Cartella* (albero `CatalogFolders`), *Argomento* (`CatalogItems`), *Prodotto* (`Services`), *Versione Prodotto*, *Lingua* e *Allegati* (**Sì** / **No**).
- **Lettura in sola lettura**: aprendo una scheda l'app legge il contenuto HTML completo tramite `WSCView/HTMLPreview` e l'elenco allegati tramite `ListData/Attachments` (`AttachmentPreview`), senza bloccare l'articolo. Gli allegati si aprono in anteprima direttamente nel lettore e **Apri in Touch** apre l'articolo (`KBArticle` / `CommKB`) nella scheda di Touch.
- Le schede lette finiscono nell'archivio locale, nei *Recenti*, in *Attività recente* e si possono aggiungere ai *Preferiti*.

## FAQ (HD Touch)

La fonte **FAQ** interroga direttamente `ListData/Faqs` di **HDA TOUCH** con una ricerca isolata e dedicata:

- **Ricerca isolata dalla barra principale**: ciò che scrivi nella barra globale per ticket/KB **non** filtra le FAQ. Quando passi alla fonte **FAQ**, la barra in alto diventa automaticamente la **casella di ricerca unificata delle FAQ**.
- **Casella unificata (Domanda + Risposta)**: cerca contemporaneamente nella **Domanda** e nella **Risposta**, supportando **più parole**, **singolare/plurale italiano**, evidenziazione dei termini e **ordinamento per attinenza**. Per le risposte che superano i 500 caratteri troncati dall'elenco di Touch, l'app verifica automaticamente il testo integrale (`Projection`) così da non perdere corrispondenze.
- **Barra Date in alto + due caselle separate e filtri di Touch a sinistra**: subito sopra i risultati trovi **Data creazione (dal – al)** e **Data cambio stato (da)**; nella colonna Filtri a sinistra trovi le due caselle separate **Domanda** e **Risposta** (identiche al cruscotto di Touch), più tutti i filtri funzionanti di HD Touch: **Codice**, **Stato** (*Pubblicato*, *Pubblicato internamente*, *Non Pubblicato*), **Cartella**, **Elemento di catalogo** e **Importanza (min.)**. *(I filtri Categoria e Tags di Touch sono esclusi volutamente perché non funzionanti nel portale).*
- **Lettura in sola lettura**: apre Domanda, Risposta HTML completa (`WSCView/HTMLPreview`), metadati (codice, stato, importanza, date di pubblicazione/visibilità), allegati in anteprima e tasto **Apri in Touch** (`Entity=Faq`).

## Più schede aperte insieme: «Nuova pagina»

Un ticket, un articolo della Knowledge Base o una FAQ si può aprire in una pagina del browser tutta sua, dove si vede solo il lettore. Le pagine restano aperte una accanto all'altra e il titolo di ognuna dice numero/codice e oggetto.

- **Dal lettore**: pulsante **Nuova pagina**.
- **Dall'elenco**: il pulsante con la freccia che compare a destra della scheda passandoci sopra, oppure **Ctrl+clic** (o clic con la rotella) sulla scheda: la pagina si apre dietro e nell'elenco non cambia niente.
- Nella pagina singola la **X** chiude la pagina; **Apri la ricerca**, in alto, mostra lì l'app intera. *Esc* non chiude la pagina.
- La pagina legge il contenuto dal portale per conto suo: serve la stessa sessione aperta (Touch o Area Riservata).

## Se non si collega a Touch

L'app prova prima a chiamare Touch direttamente. Se Touch risponde con un errore del suo collegamento interno (per esempio «An error occourred on the webservice underlying connection…» o «Si è verificato un errore durante il caricamento dei dati»), ripete la stessa richiesta dalla **scheda di HDA TOUCH aperta**, con i suoi cookie e lo stesso server, e da quel momento passa sempre da lì. In alto compare *Connesso a Touch (tramite scheda)*.

- Tieni aperta una scheda di HDA TOUCH con l'accesso fatto: tornando sull'app riprova da sola.
- Se l'errore arriva anche dalla scheda, il problema è della sessione di Touch: ricarica la pagina di Touch (se serve esci e rientra) e premi *Riprova*.
- La lingua delle richieste (`_pl`) è la stessa che usa la pagina di Touch (Impostazioni → *Lingua del portale* → *Automatica*).

## Ricerca per numero ticket (HDA TOUCH e Ricerca avanzata)

Scrivi il numero nella barra principale (vanno bene anche `#`, `tk`, `ticket n.` davanti):

| Scrivi | HDA TOUCH | Ricerca avanzata (Area Riservata) |
|---|---|---|
| `11943797` (8 cifre) | `11943797Z` e `11943797`, in parallelo | non interrogata (usa il campo numero nella scheda Ricerca avanzata) |
| `9876543` (7 cifre) | `9876543` (migrato) e `9876543Z` (nativo), in parallelo | `p_NumIni=9876543` |
| `9876543Z` (Z scritta) | solo `9876543Z` | non interrogata |

- Si apre da solo il ticket trovato nella forma scritta (7 cifre senza Z → prima il ticket senza Z, poi quello di Touch con la Z); con la Z scritta, sempre quello di Touch.
- Un numero ticket nella casella porta solo a quel ticket e **non tiene conto dei filtri a sinistra**: quando scegli un filtro (gruppo, stato, cliente…) il numero rimasto da una ricerca precedente si toglie da solo, e se scrivi un numero con dei filtri già scelti un avviso lo ricorda (*Togli il numero*).

## Gruppo di lavoro e testo nella casella

- **Gruppo di lavoro** è il *Gruppo owner* del ticket in Touch (es. `Paghe Infinity - Paghe Web P`). Per trovare invece tutti i ticket a cui un gruppo ha preso parte (owner, attualmente assegnati al gruppo oppure lavorati/commentati dai suoi operatori) usa **Gruppo partecipante** (con scelta rapida **Il mio gruppo**). Per i soli ticket attualmente in carico usa *Assegnato a*.
- Con delle parole nella casella di ricerca e un filtro scelto, si cercano le parole **solo nei ticket del filtro**: sopra l'elenco un avviso lo dice e con *Togli il testo* vedi tutti i ticket del gruppo.
- **Asterisco automatico in HDA Touch** (di partenza): le parole della casella in alto vanno a Touch con l'asterisco, come si fa a mano nel portale. «centro di costo» si cerca come `centr* di cost*`: valgono singolare, plurale e le parole che iniziano allo stesso modo. Sopra l'elenco si legge come è stata mandata la ricerca («Cercato come: …»).
  - L'app toglie la desinenza e mette l'asterisco, lasciando sempre almeno quattro lettere. Restano come sono le parole fino a tre lettere (*di*, *non*), i numeri e le sigle con cifre o segni (*730*, *L307*, *26.05.00*), le parole di servizio (*della*, *nelle*…) e le parole dove l'asterisco è già scritto.
  - In cima ai filtri di HDA Touch, **Parole della casella in alto** → *Esatte* spegne l'asterisco automatico (la scelta resta anche alle prossime aperture). L'asterisco scritto a mano vale sempre, anche nella Knowledge Base.
  - Con l'asterisco il numero di ticket è quello di Touch e *Mostra altri* carica le pagine successive. Le ricerche con l'asterisco sono più lente (nel portale una decina di secondi): se Touch supera il suo limite di 25 secondi l'app riprova sugli ultimi 24 mesi e lo dice.
- **Più parole in HDA Touch, con «Esatte»**: l'app cerca come il portale. Tutto il testo della casella va a Touch in una sola ricerca, ed è Touch a trovare i ticket che contengono tutte le parole (in oggetto, richiesta, soluzione o messaggi). Il numero di ticket è quello del portale e *Mostra altri* carica le pagine successive. Unica differenza: l'app non applica i filtri fissi della vista di Touch su stati e tipi, quindi può trovarne qualcuno in più.
  - **Ricerca estesa** (pulsante nell'avviso sopra l'elenco): Touch cerca le parole scritte così, quindi «maggiorazione» non trova «maggiorazioni». La ricerca estesa chiede a Touch i ticket con la parola più lunga e controlla gli altri uno per uno nell'app, contando anche singolari e plurali. È lenta (150 ticket alla volta, fino a 1.500 per clic): serve quando non si vuole perdere niente.
  - Con una "frase tra virgolette" resta il modo dell'app: parola o frase più lunga al portale, il resto verificato nell'app.

## Trovare il ticket giusto: attinenza, ordine predefinito, varianti, filtro in elenco

Tutto calcolato nel browser: nessun testo dei ticket esce dal PC.

- **Ordine predefinito personalizzabile**: puoi scegliere l'ordine predefinito (criterio e direzione) per **HDA Touch**, **Knowledge Base**, **FAQ** e **Archivio locale** direttamente dalla barra sopra i risultati con **Imposta predefinito**, oppure da **Diagnostica → Impostazioni → Ordine predefinito dei risultati**. L'impostazione viene applicata all'avvio e in ogni nuova scheda di ricerca.
- **Ordina per «Attinenza»** (ordinamento di fabbrica): in alto i ticket più vicini alle parole cercate. L'ordine è a fasce, dalla più alta:
  1. tutte le parole vicine nel testo;
  2. tutte le parole vicine nell'oggetto;
  3. tutte le parole ma lontane tra loro (prima nel testo, poi nell'oggetto, poi divise tra oggetto e testo);
  4. alcune parole nel testo;
  5. alcune parole nell'oggetto e nel testo;
  6. alcune parole solo nell'oggetto.

  «Vicine» vuol dire entro poche parole l'una dall'altra, nello stesso messaggio (due parole: entro sei). Dentro una fascia vengono prima le parole più strette o scritte come frase, la parola esatta rispetto alla variante e chi ha più parole; a parità, il ticket più recente. Con una parola sola: prima chi l'ha nel testo, poi chi l'ha solo nell'oggetto. Senza parole nella casella l'ordine è dal più recente.
  - «Testo» è la richiesta e la soluzione dei ticket caricati (i primi 150; con *Mostra altri* se ne aggiungono).
- **Singolare e plurale**: «cedolino» vale anche per «cedolini», «premio» per «premi». Le varianti contano nella verifica «tutte le parole», nell'attinenza e sono evidenziate in giallo. Una "frase tra virgolette" si cerca invece così com'è scritta.
- **Estratto**: sotto l'oggetto si vede il punto del testo dove compaiono le parole cercate, non l'inizio del messaggio.
- **Filtra in elenco** (casella sopra i risultati): restringe i ticket già trovati mentre scrivi, senza interrogare il portale. Tutte le parole devono comparire; `-parola` toglie i ticket che la contengono. Cerca anche in numero, cliente, gruppo, operatore e stato. *Esc* la svuota; si azzera a ogni nuova ricerca dalla casella in alto.

## Velocità

- I risultati compaiono **man mano che arrivano**: prima l'oggetto dei ticket di Touch, poi la ricerca dentro i messaggi di Touch (la più lenta). Sotto l'elenco si vede dove sta ancora cercando.
- Le ricerche fatte negli ultimi 2 minuti tornano **subito dalla memoria**; il pulsante ↻ (Aggiorna) le rifà sempre sul portale.
- Mentre scrivi si cerca dopo una breve pausa e da 3 caratteri (o un numero ticket completo); <kbd>Invio</kbd> cerca subito. Un **numero ticket o un codice KB incollato** si cerca subito, senza pausa.
- <kbd>Invio</kbd> mentre la stessa ricerca è già in corso non la rifà da capo: la lascia finire (meno richieste pesanti al portale).
- Con più parole nella casella (o solo filtri), passare da **Attinenza** a **Data di apertura (decrescente)** e viceversa riordina i ticket già letti, senza richiederli al portale.
- Quando la ricerca nei messaggi di Touch (che copre anche l'oggetto) ha risposto, quella sull'oggetto non si aspetta più: su tutto lo storico può arrivare al timeout di 25 s.
- **Senza parole né filtri HDA Touch non carica niente**: all'avvio, o svuotando casella e filtri, l'elenco resta vuoto e al portale non si chiede nessun elenco. Per vedere i ticket aperti basta scegliere lo stato «Aperti» (o il proprio gruppo) a sinistra.
- Aprendo un ticket dall'elenco, dati, conversazione e allegati si caricano insieme.

## Auto-apprendimento dei filtri e Diagnostica

Alcuni filtri di Touch (formato delle date, ricerca nel testo completo, oggetto, tag) non compaiono nel tracciato iniziale e vengono appresi automaticamente:

- **Come insegnare un filtro all'estensione**: apri la scheda di Touch, usa una volta quel filtro nell'elenco ticket (*All tickets*) e l'estensione registra da sola proprietà, operatore e formato del valore (`appreso da Touch`). Inoltre nella sezione **Filtri usati in Touch** puoi riapplicare con un clic le ultime ricerche fatte nel portale.
- **Diagnostica**: il pulsante **Diagnostica** in alto a destra prova in sola lettura tutti i servizi del portale e genera con **Copia rapporto** un JSON **senza dati personali** (solo esiti, mappa colonne `c0…cN`, definizioni dei filtri e forma dei valori).

## Sviluppo e test

```bash
# Test automatici delle librerie (Node 20+)
node --test extension/test/*.test.mjs

# Portale finto con dati sintetici per provare l'interfaccia fuori da Touch
python3 extension/dev/mock_server.py 8765
# → http://localhost:8765/app/index.html
```
