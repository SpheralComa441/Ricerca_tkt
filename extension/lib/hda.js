// Client dei servizi dati del portale HDA TOUCH (gli stessi che usa l'interfaccia di Touch).
//
// Verificati sulle richieste reali (HAR del 07/11/2026):
//   POST /WSCView/ListData/<Collection>       elenco filtrato e paginato (colonne c0…cN)
//   POST /WSCView/List?Entity=<Collection>    configurazione dell'elenco (JS: colonne e filtri)
//   POST /WSC/Projection                      colonne scelte di un'entità, con filtro
//   GET  /WSCView/GetObjectAndDescription/<id>?entity=<Collection>
//   GET  /WSCView/GetStaticList?entity=TicketStatuses
//   POST /WSC/RunAnalysis                     analisi del portale (es. riepilogo ticket)
// Da verificare (usati solo come alternativa): POST /WSC/Get/<Entity>/<id>, ObjectSearch con "query".
//
// Solo letture: l'estensione non chiama mai Save, Delete, Lock o Close.

import { formBody, query, HdaError } from "./transport.js";
import { parseListConfig } from "./listconfig.js";
import { filterPayload } from "./filters.js";
import { parseMsDate } from "./util.js";

export function makeHda(transport, opts = {}) {
  let pl = opts.lang || "it"; // lingua del portale (_pl): la stessa che usa la pagina di Touch
  let lastUserId = null;

  function noteToken(data) {
    // il portale rimanda un token firmato; se ne legge solo l'utente (wsc_uid), mai lo si salva
    if (lastUserId || !data || typeof data.requestToken !== "string") return;
    try {
      let jwt = data.requestToken;
      if (!jwt.includes(".")) jwt = atob(jwt);
      const payload = JSON.parse(atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
      if (payload && payload.wsc_uid) lastUserId = String(payload.wsc_uid);
    } catch {
      /* formato diverso: pazienza */
    }
  }

  async function post(path, params, expect = "json", signal) {
    const data = await transport.request({ path, method: "POST", body: formBody(params), expect, signal });
    if (expect === "json") noteToken(data);
    return data;
  }
  async function get(path, signal, expect = "json") {
    const data = await transport.request({ path, method: "GET", expect, signal });
    if (expect === "json") noteToken(data);
    return data;
  }

  return {
    get currentUserId() {
      return lastUserId;
    },

    get lang() {
      return pl;
    },
    /** Cambia la lingua del portale (_pl) per le richieste successive */
    setLang(l) {
      if (l && /^[a-z]{2}(-[A-Za-z]{2})?$/.test(l)) pl = l;
    },

    /** Elenco filtrato. conditions = array di condizioni; sort = [{property:"c20",direction:"DESC"}] */
    async listData(collection, { viewId = "Default", conditions = [], page = 1, start = 0, limit = 50, sort = [], signal } = {}) {
      const data = await post(
        `/WSCView/ListData/${encodeURIComponent(collection)}?_pl=${pl}&_dc=${Date.now()}`,
        { ViewID: viewId, FilterAreaID: "", MinFilters: "", filter: filterPayload(conditions), page, start, limit, sort },
        "json",
        signal,
      );
      return { rows: Array.isArray(data.data) ? data.data : [], total: Number(data.total) || 0 };
    },

    /** Configurazione dell'elenco (risposta JS) già interpretata */
    async listConfig(collection, extra = {}) {
      const qs = query({ _pl: pl, Entity: collection, ...extra });
      const src = await post(`/WSCView/List${qs}`, { containerId: "rtkt-probe-" + Math.random().toString(36).slice(2, 8) }, "text");
      const cfg = parseListConfig(src);
      cfg.size = src.length;
      return cfg;
    },

    /** Colonne scelte di un'entità. columns = espressioni ("Text", "User.FullName", …) */
    async projection(entity, conditions, columns, limit = 100, signal) {
      const names = columns.map((c) => c.replace(/[^A-Za-z0-9_]/g, "_"));
      const data = await post(
        `/WSC/Projection?_pl=${pl}`,
        { entity, filter: conditions, columnNames: names, columnExpressions: columns, limit },
        "json",
        signal,
      );
      const rows = Array.isArray(data.data) ? data.data : [];
      // righe con le chiavi = espressioni originali
      return rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, r[names[i]] ?? r[c] ?? null])));
    },

    async getObject(collection, id, signal) {
      const data = await get(`/WSCView/GetObjectAndDescription/${encodeURIComponent(id)}${query({ _pl: pl, entity: collection, _dc: Date.now() })}`, signal);
      return data.data || null;
    },

    async staticList(entity, limit = 500) {
      const data = await get(`/WSCView/GetStaticList${query({ _pl: pl, entity, page: 1, start: 0, limit })}`);
      return Array.isArray(data.data) ? data.data : [];
    },

    /** Elenco statico leggero ({ ID, ObjectDescription }) usato dai filtri KB e FAQ; di riserva usa GetStaticList. */
    async staticSimpleList(entity, limit = 100, signal) {
      try {
        const data = await get(`/WSCView/GetStaticSimpleList${query({ _pl: pl, entity, page: 1, start: 0, limit })}`, signal);
        return Array.isArray(data.data) ? data.data : [];
      } catch {
        const data = await get(`/WSCView/GetStaticList${query({ _pl: pl, entity, page: 1, start: 0, limit })}`, signal);
        return Array.isArray(data.data) ? data.data : [];
      }
    },

    /** Albero gerarchico (es. CatalogFolders per Cartella in KB e FAQ). */
    async treeData(entity, signal) {
      const data = await post(
        `/WSCView/TreeData${query({ _pl: pl, entity, _dc: Date.now() })}`,
        { enableInnerNodeChecking: "true", node: "#ROOT#" },
        "json",
        signal,
      );
      if (Array.isArray(data)) return data;
      return Array.isArray(data && data.data) ? data.data : [];
    },

    /** Albero gerarchico completo (es. Service per i prodotti in KB). */
    async hierarchyTree(entity, signal) {
      const data = await post(
        `/WSCView/GetHierarchyTree${query({ _pl: pl, _dc: Date.now() })}`,
        { Entity: entity, RootID: "", HierarchyMode: "Full", HierarchyExpansionMode: "ToLeaves", SearchFilters: "", ShowNotFilteredElements: "false", node: "#ROOT#" },
        "json",
        signal,
      );
      if (Array.isArray(data)) return data;
      return Array.isArray(data && data.data) ? data.data : [];
    },

    /** Anteprima HTML in sola lettura di KBArticle o Faq (non blocca mai il record in Touch). */
    async htmlPreview(entity, id, signal) {
      const qs = query({ Entity: entity, ContainerId: "rtkt_preview", _pl: pl, _dc: Date.now() });
      const raw = await get(`/WSCView/HTMLPreview/${encodeURIComponent(id)}${qs}`, signal, "text");
      return parseHtmlPreviewResponse(raw);
    },

    /** Da verificare: lettura completa di un oggetto (quella che usa il dettaglio di Touch) */
    async wscGet(entity, id, signal) {
      const data = await post(`/WSC/Get/${encodeURIComponent(entity)}/${encodeURIComponent(id)}?_pl=${pl}`, {}, "json", signal);
      const d = data && (data.data || data);
      if (!d || typeof d !== "object") throw new HdaError("Risposta vuota da WSC/Get");
      return d;
    },

    /** Ricerca per le caselle con suggerimenti (formato del parametro di testo da verificare) */
    async objectSearch(collection, { text = "", searchFieldName = "", filter = [], limit = 25 } = {}) {
      const data = await get(`/WSCView/ObjectSearch${query({ _pl: pl, entity: collection, _dc: Date.now(), filter, searchFieldName, query: text, limit })}`);
      return Array.isArray(data.data) ? data.data : [];
    },

    async runAnalysis(analysisID, parameters) {
      const data = await post(`/WSC/RunAnalysis?_pl=${pl}`, { analysisID, parameters });
      return Array.isArray(data.data) ? data.data : [];
    },

    /**
     * Elenco di tutti gli allegati di un ticket (sia su Incident sia sui messaggi TicketConversationItem,
     * grazie a extKey="EXTEND_TICKET_ATTACHMENT" verificato sulle richieste reali di Touch).
     */
    async listAttachments(ticketId, signal) {
      if (!ticketId) return [];
      const conditions = [
        {
          property: "ParentObjectID",
          value: String(ticketId),
          op: "eq",
          lock: false,
          extKey: "EXTEND_TICKET_ATTACHMENT",
          description: null,
          parameterControlId: null,
        },
      ];
      const { rows } = await this.listData("Attachments", {
        viewId: "AttachmentPreview",
        conditions,
        page: 1,
        start: 0,
        limit: 100,
        sort: [{ property: "c6", direction: "DESC" }],
        signal,
      });
      return rows;
    },

    /**
     * Elenco degli allegati di un articolo KB o di una FAQ (vista AttachmentPreview verificata su Touch).
     * Colonne AttachmentPreview: c0 ContentType, c1 Description, c2 FileName, c3 Author, c4 ID, c5 KBSize, c6 LastUpdate, c7 ParentObject, c8 ParentObjectID.
     */
    async listEntityAttachments(parentObject, parentObjectId, signal) {
      if (!parentObject || !parentObjectId) return [];
      const conditions = [
        { property: "ParentObject", value: String(parentObject), op: "eq", lock: false, extKey: null, description: null, parameterControlId: null },
        { property: "ParentObjectID", value: String(parentObjectId), op: "eq", lock: false, extKey: null, description: null, parameterControlId: null },
      ];
      const { rows } = await this.listData("Attachments", {
        viewId: "AttachmentPreview",
        conditions,
        page: 1,
        start: 0,
        limit: 100,
        sort: [{ property: "c6", direction: "DESC" }],
        signal,
      });
      return rows.map((r) => normalizePreviewAttachment(r, parentObject, parentObjectId)).filter(Boolean);
    },

    /** Legge il ContentType di un allegato (GET /WSCView/GetAttachmentContentType/<id>). */
    async getAttachmentContentType(id, { parentObject = "Incident", parentObjectId = "", signal } = {}) {
      const qs = query({
        _pl: pl,
        ParentObjectEntity: parentObject || "Incident",
        ParentObjectID: parentObjectId || "",
        UniqueID: "",
        _dc: Date.now(),
      });
      const data = await get(`/WSCView/GetAttachmentContentType/${encodeURIComponent(id)}${qs}`, signal);
      return (data && data.data && data.data.contentType) || "";
    },

    /**
     * Scarica il contenuto (in Base64) e i metadati di un allegato tramite POST /WSCView/PreviewAttachment
     * (lo stesso endpoint usato da HDA TOUCH sia per l'anteprima sia per il pulsante Download).
     */
    async previewAttachment(id, { parentObject = "Incident", parentObjectId = "", contentType = "", fileName = "", signal } = {}) {
      const cleanName = String(fileName || "").trim();
      let mime = String(contentType || "").trim();
      if (!mime) {
        try {
          mime = String((await this.getAttachmentContentType(id, { parentObject, parentObjectId, signal })) || "").trim();
        } catch {
          mime = guessMimeFromName(cleanName);
        }
      }
      const raw = await post(
        `/WSCView/PreviewAttachment?_pl=${pl}`,
        {
          ID: id,
          ParentObjectEntity: parentObject || "Incident",
          ParentObjectID: parentObjectId || "",
          UniqueID: "",
          ContentType: mime || "application/octet-stream",
          containerId: "window-3813",
          openingMode: "window",
          detailMode: "window",
        },
        "text",
        signal,
      );
      return parsePreviewAttachmentResponse(raw, { contentType: mime, fileName: cleanName });
    },

    /** Scarica un'immagine o risorsa binaria del portale Touch (es. Image/InlineImage/<guid>). */
    async fetchBinary(path, signal) {
      if (typeof transport.requestBinary === "function") {
        return await transport.requestBinary({ path, signal });
      }
      const text = await transport.request({ path, method: "GET", expect: "text", signal });
      return { bytes: new TextEncoder().encode(String(text || "")), contentType: "" };
    },
  };
}

/** Riconosce il formato immagine dai byte iniziali (magic header), poi da header o nome file. */
export function sniffImageMime(bytes, declared = "", fileName = "") {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return "image/gif";
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return "image/bmp";
  if (b.length >= 4 && b[0] === 0x00 && b[1] === 0x00 && b[2] === 0x01 && b[3] === 0x00) return "image/x-icon";
  if (b.length >= 4 && ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0x00) || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0x00 && b[3] === 0x2a))) return "image/tiff";
  const dec = String(declared || "").split(";")[0].trim().toLowerCase();
  if (/^image\/(png|jpe?g|gif|webp|bmp|x-icon|vnd\.microsoft\.icon|tiff?|avif)$/.test(dec)) return dec;
  const g = guessMimeFromName(fileName);
  return /^image\//.test(g) && g !== "image/svg+xml" ? g : "image/png";
}

export function guessMimeFromName(name = "") {
  const lower = String(name || "").toLowerCase().trim();
  if (/\.pdf$/.test(lower)) return "application/pdf";
  if (/\.(xlsx|xlsm)$/.test(lower)) return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if (/\.xls$/.test(lower)) return "application/vnd.ms-excel";
  if (/\.csv$/.test(lower)) return "text/csv";
  if (/\.docx$/.test(lower)) return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  if (/\.doc$/.test(lower)) return "application/msword";
  if (/\.(png|jpg|jpeg|gif|webp|bmp|svg|tif|tiff)$/.test(lower)) {
    const ext = lower.split(".").pop();
    if (ext === "svg") return "image/svg+xml";
    if (ext === "jpg") return "image/jpeg";
    if (ext === "tif") return "image/tiff";
    return `image/${ext}`;
  }
  if (/\.html?$/.test(lower)) return "text/html";
  if (/\.json$/.test(lower)) return "application/json";
  if (/\.xml$/.test(lower)) return "application/xml";
  if (/\.(txt|log|md|yaml|yml|ini|cfg|sql|properties|inf|rpt)$/.test(lower)) return "text/plain";
  if (/\.(mp4|webm|ogg)$/.test(lower)) return `video/${lower.split(".").pop()}`;
  if (/\.avi$/.test(lower)) return "video/x-msvideo";
  if (/\.zip$/.test(lower)) return "application/zip";
  return "application/octet-stream";
}

/**
 * Come mostrare un allegato nell'anteprima del lettore. Si guarda il tipo base, senza parametri ("; charset=…").
 * I formati a markup (HTML, XHTML, XML, SVG) sono "attivi": il blob per "Apri in scheda" è sempre text/plain,
 * così non diventano mai documenti vivi nell'origine dell'estensione; l'SVG si mostra solo dentro <img>
 * (svgImageType), dove non esegue script. I documenti Office (docx, xlsx, pptx…) sono binari anche se il
 * loro tipo contiene "xml" (openxmlformats).
 */
export function attachmentPreviewKind(contentType = "", fileName = "") {
  const fname = String(fileName || "").toLowerCase().trim();
  const baseMime = String(contentType || guessMimeFromName(fname)).split(";")[0].trim().toLowerCase();
  const isOffice = /^application\/vnd\.(openxmlformats-|ms-word\.|ms-excel\.|ms-powerpoint\.)/.test(baseMime) || /\.(docx|docm|dotx|dotm|xlsx|xlsm|xlsb|xltx|xltm|pptx|pptm|ppsx|ppsm|potx|potm)$/.test(fname);
  const isPdf = baseMime === "application/pdf" || fname.endsWith(".pdf");
  const isSvg = /svg/.test(baseMime) || fname.endsWith(".svg");
  const isImage = baseMime.startsWith("image/") || /\.(png|jpe?g|gif|webp|bmp|svg)$/.test(fname);
  const isCsv = baseMime === "text/csv" || fname.endsWith(".csv");
  const isHtml = baseMime === "text/html" || baseMime === "application/xhtml+xml" || /\.(html?|xht|xhtml)$/.test(fname);
  const isXmlDoc =
    baseMime === "text/xml" || baseMime === "application/xml" || baseMime === "text/xsl" || /\+xml$/.test(baseMime) || /\.(xml|xsl|xslt|xht|xhtml|svg)$/.test(fname);
  const isText = !isOffice && (baseMime.startsWith("text/") || /json|xml|yaml|yml/.test(baseMime) || /\.(txt|log|xml|json|sql|ini|cfg|md|properties|inf|rpt)$/.test(fname));
  const isVideo = ["video/mp4", "video/webm", "video/ogg"].includes(baseMime) || /\.(mp4|webm|ogg)$/.test(fname);
  const isActive = isHtml || isSvg || isXmlDoc;
  return {
    baseMime,
    isPdf,
    isImage,
    isSvg,
    isCsv,
    isHtml,
    isText,
    isVideo,
    isActive,
    // tipo del blob per "Apri in scheda" e per i visualizzatori PDF/immagine/video
    blobType: isPdf ? "application/pdf" : isActive ? "text/plain" : String(contentType || "").trim() || "application/octet-stream",
    // tipo del blob riservato all'<img> di un SVG (un'immagine non esegue script)
    svgImageType: isImage && isSvg ? "image/svg+xml" : "",
  };
}

/**
 * Estrae `{ data, htmlContents, model }` dalla risposta JS Ext.NET di `/WSCView/HTMLPreview/<id>?Entity=KBArticle|Faq`
 * (`{"ConfigurationHolder":true,"HTMLPreviewConfig":"{\"data\":{...},\"htmlContents\":[...],\"model\":{...}}"}`).
 */
export function parseHtmlPreviewResponse(raw) {
  if (!raw) throw new HdaError("Risposta vuota da HTMLPreview");
  if (typeof raw === "object" && raw.data) return raw;
  const s = String(raw);
  const m = /"HTMLPreviewConfig"\s*:\s*("(?:\\.|[^"\\])*")/.exec(s);
  if (m) {
    try {
      const inner = JSON.parse(m[1]);
      const obj = typeof inner === "string" ? JSON.parse(inner) : inner;
      if (obj && typeof obj === "object") return obj;
    } catch {
      /* continua */
    }
  }
  if (s.trim().startsWith("{")) {
    try {
      const j = JSON.parse(s);
      if (j && typeof j === "object") return j;
    } catch {
      /* continua */
    }
  }
  throw new HdaError("Contenuto anteprima non trovato nella risposta del portale");
}

/**
 * Normalizza una riga di `ListData/Attachments` (vista `AttachmentPreview`) o di `HTMLPreview.Data.Attachments`.
 * Elimina gli spazi finali dai campi a lunghezza fissa di SQL Server (es. `FileName`, `ContentType`).
 */
export function normalizePreviewAttachment(r, fallbackParentObject = "", fallbackParentId = "") {
  if (!r || typeof r !== "object") return null;
  const id = String(r.ID || r.c4 || r.id || "").trim();
  if (!id) return null;
  const fileName = String(r.FileName || r.c2 || r.fileName || r.Description || r.c1 || id).trim();
  const desc = String(r.Description || r.c1 || r.description || "").trim();
  const contentType = String(r.ContentType || r.c0 || r.contentType || guessMimeFromName(fileName)).trim();
  const author = String(r["FirstUpdateUser.FullName"] || r.c3 || r.author || "").trim();
  const hasKbSizeCol = r.c8 !== undefined || typeof r.c5 === "number" || /^\/Date\(/.test(String(r.c6 || ""));
  const rawSize = r.KBSize != null ? r.KBSize : hasKbSizeCol ? r.c5 : r.sizeKb;
  const sizeKb = rawSize != null && rawSize !== "" ? Number(rawSize) : null;
  const date = parseMsDate(r.LastUpdate || (hasKbSizeCol ? r.c6 : r.c5) || r.date);
  const rawParentObj = String(r.ParentObject || (hasKbSizeCol ? r.c7 : r.c6) || r.parentObject || fallbackParentObject || "").trim();
  const parentObject = rawParentObj && !/^\/Date\(/.test(rawParentObj) ? rawParentObj : String(fallbackParentObject || "").trim();
  const parentObjectId = String(r.ParentObjectID || (hasKbSizeCol ? r.c8 : r.c7) || r.parentObjectId || fallbackParentId || "").trim();
  return {
    id,
    fileName,
    description: desc && desc !== fileName ? desc : "",
    contentType: contentType || guessMimeFromName(fileName),
    author,
    sizeKb: Number.isFinite(sizeKb) && sizeKb > 0 ? sizeKb : null,
    date,
    parentObject,
    parentObjectId,
    url: r.url || "",
  };
}

/**
 * Estrae `{ content, contentType, fileName }` dalla risposta JS Ext.NET di `/WSCView/PreviewAttachment`
 * (`{"ConfigurationHolder":true,"model":"{\"contentType\":\"...\",\"content\":\"<base64>\",\"fileName\":\"...\"}"}`).
 */
export function parsePreviewAttachmentResponse(raw, fallback = {}) {
  if (!raw) throw new HdaError("Risposta vuota dal portale per l'allegato");
  if (typeof raw === "object" && raw.content) {
    const fn = String(raw.fileName || fallback.fileName || "allegato").trim();
    return {
      content: String(raw.content),
      contentType: String(raw.contentType || fallback.contentType || guessMimeFromName(fn)).trim(),
      fileName: fn,
    };
  }
  const s = String(raw);
  const m = /"model"\s*:\s*("(?:\\.|[^"\\])*")/.exec(s);
  if (m) {
    try {
      const inner = JSON.parse(m[1]);
      const obj = typeof inner === "string" ? JSON.parse(inner) : inner;
      if (obj && obj.content) {
        const fn = String(obj.fileName || fallback.fileName || "allegato").trim();
        return {
          content: String(obj.content),
          contentType: String(obj.contentType || fallback.contentType || guessMimeFromName(fn)).trim(),
          fileName: fn,
        };
      }
    } catch {
      /* continua */
    }
  }
  if (s.trim().startsWith("{")) {
    try {
      const j = JSON.parse(s);
      const d = j.data || j;
      if (d && d.content) {
        const fn = String(d.fileName || fallback.fileName || "allegato").trim();
        return {
          content: String(d.content),
          contentType: String(d.contentType || fallback.contentType || guessMimeFromName(fn)).trim(),
          fileName: fn,
        };
      }
    } catch {
      /* continua */
    }
  }
  throw new HdaError("Contenuto dell'allegato non disponibile nella risposta del portale");
}
