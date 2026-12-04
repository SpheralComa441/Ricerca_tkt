// Trasporto HTTP verso il portale HDA TOUCH.
//
// Nell'estensione la pagina dell'app chiama direttamente https://zucchetti.support/HDAPortal/...
// con i cookie della sessione già aperta nel browser (permesso host nel manifest).
// Se il browser non manda i cookie (o la sessione risulta scaduta) si passa per una scheda
// Touch aperta: lo script di contenuto fa la stessa richiesta dall'interno del portale.
// Fuori dall'estensione (sviluppo/test con il portale finto) si usa l'origine della pagina.

export const PORTAL_ORIGIN = "https://zucchetti.support";
export const PORTAL_BASE = PORTAL_ORIGIN + "/HDAPortal";

export class AuthError extends Error {
  constructor(msg = "Sessione Touch non attiva: apri HDA TOUCH in una scheda ed esegui l'accesso.") {
    super(msg);
    this.name = "AuthError";
  }
}

export class HdaError extends Error {
  constructor(msg, info = {}) {
    super(msg);
    this.name = "HdaError";
    this.info = info;
  }
}

const inExtension = () => typeof chrome !== "undefined" && !!(chrome.runtime && chrome.runtime.id);

/**
 * Errori del portale che non dipendono dalla richiesta ma da come arriva al portale: la sessione di Touch
 * vive su uno dei server dietro il bilanciatore (cookie BIGipServer…) e il collegamento al servizio dati è
 * legato a quella sessione. Una richiesta che arriva "da fuori" (dall'estensione) può finire senza quel
 * collegamento: il portale non chiede l'accesso ma risponde con questi errori.
 */
const INFRA_ERROR = /underlying connection|webservice|server configuration|configuration parameters/i;
const LOAD_ERROR = /caricamento dei dati|loading (?:the )?data|error occurred while loading/i;

function failureText(res) {
  if (!res || res.status >= 400) return "";
  const t = String(res.text || "").trim();
  if (!t.startsWith("{")) return "";
  try {
    const d = JSON.parse(t);
    if (!d || d.success !== false) return "";
    return String((d.result && (d.result.desc || d.result.code)) || d.message || "");
  } catch {
    return "";
  }
}

export function makeTransport(opts = {}) {
  const base = opts.base ?? (inExtension() ? PORTAL_BASE : (globalThis.location ? location.origin + "/HDAPortal" : PORTAL_BASE));
  let mode = opts.mode || "direct"; // "direct" | "proxy"
  const log = opts.log || (() => {});
  const onModeChange = opts.onModeChange || (() => {});
  const fetchImpl = opts.fetch || ((...a) => fetch(...a));
  const sendMessage = opts.sendMessage || ((m) => chrome.runtime.sendMessage(m));
  const worked = { direct: 0, proxy: 0 }; // risposte buone per ciascuna strada in questa sessione

  function b64ToBytes(b64) {
    const clean = String(b64 || "").replace(/\s+/g, "");
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function looksLikeLogin(res, text = "") {
    if (res.status === 401 || res.status === 403) return true;
    if (res.redirected && /login|logon|signin|account\/log/i.test(res.url || "")) return true;
    const ct = res.contentType || "";
    if (/text\/html/i.test(ct) && /<form[^>]+(login|logon)|type=["']?password/i.test(String(text).slice(0, 20000))) return true;
    return false;
  }

  async function direct(req) {
    const res = await fetchImpl(base + req.path, {
      method: req.method || "GET",
      credentials: "include",
      cache: "no-store", // GetStaticList è memorizzabile 60 s: un errore non deve restare in memoria
      headers: req.body != null ? { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8", "X-Requested-With": "XMLHttpRequest" } : { "X-Requested-With": "XMLHttpRequest" },
      body: req.body ?? undefined,
      signal: req.signal,
    });
    const text = await res.text();
    return { status: res.status, url: res.url, redirected: res.redirected, contentType: res.headers.get("content-type") || "", text };
  }

  async function directBinary(req) {
    const res = await fetchImpl(base + req.path, {
      method: "GET",
      credentials: "include",
      cache: "no-store",
      signal: req.signal,
    });
    const bytes = new Uint8Array(await res.arrayBuffer());
    return { status: res.status, url: res.url, redirected: res.redirected, contentType: res.headers.get("content-type") || "", bytes };
  }

  async function viaProxy(req) {
    if (!inExtension() && !opts.sendMessage) throw new AuthError();
    // la scheda di Touch completa comunque la sua richiesta, ma chi l'ha chiesta smette di aspettarla
    const out = await abortable(sendMessage({ type: "hda-proxy", req: { path: req.path, method: req.method, body: req.body, binary: !!req.binary } }), req.signal);
    if (!out || out.error === "no-tab") throw new AuthError("Nessuna scheda HDA TOUCH aperta: aprila, accedi e riprova.");
    if (out.error) throw new HdaError(out.error);
    if (req.binary) {
      return {
        status: out.status,
        url: out.url,
        redirected: out.redirected,
        contentType: out.contentType || "",
        bytes: typeof out.base64 === "string" ? b64ToBytes(out.base64) : new Uint8Array(0),
      };
    }
    return out;
  }

  /** La risposta va ripetuta dall'altra strada? (sessione non vista o collegamento del portale non disponibile) */
  function needsOtherWay(way, res) {
    if (looksLikeLogin(res, res.text)) return "login";
    const msg = failureText(res);
    if (msg && INFRA_ERROR.test(msg)) return "infra";
    // "errore durante il caricamento dei dati" è anche l'errore di una ricerca troppo pesante: si cambia strada
    // solo finché questa strada non ha ancora mai funzionato
    if (msg && LOAD_ERROR.test(msg) && !worked[way]) return "infra";
    return "";
  }

  /**
   * req: { path, method, body (stringa urlencoded), expect: "json"|"text", signal }
   * Ritorna l'oggetto JSON (expect json) o il testo.
   */
  async function request(req) {
    const t0 = Date.now();
    const canProxy = inExtension() || !!opts.sendMessage;
    const ways = mode === "proxy" ? ["proxy", "direct"] : canProxy ? ["direct", "proxy"] : ["direct"];
    let res = null;
    let used = null;
    let problem = "";
    let proxyError = null;
    for (const way of ways) {
      let r;
      try {
        r = way === "direct" ? await direct(req) : await viaProxy(req);
      } catch (e) {
        if (e.name === "AbortError") throw e;
        if (way === "proxy") proxyError = e;
        log(`${way === "direct" ? "diretta" : "tramite la scheda Touch"}: ${e.message}`);
        if (way === "direct" && !inExtension() && !opts.sendMessage) throw new HdaError("Portale non raggiungibile: " + e.message);
        continue;
      }
      res = r;
      used = way;
      problem = needsOtherWay(way, r);
      if (!problem) break;
      log(`${way === "direct" ? "diretta" : "tramite la scheda Touch"}: ${problem === "login" ? "sessione non vista" : "errore del collegamento del portale («" + failureText(r).slice(0, 80) + "»)"}, provo l'altra strada`);
    }
    if (!res) {
      if (proxyError instanceof AuthError) throw proxyError;
      throw proxyError || new HdaError("Portale non raggiungibile");
    }
    if (!problem) {
      worked[used] += 1;
      if (used !== mode) {
        log(`da ora le richieste a Touch passano ${used === "proxy" ? "dalla scheda di HDA TOUCH" : "direttamente"}`);
        mode = used;
        onModeChange(mode);
      }
    }
    log(`${req.method || "GET"} ${req.path.split("?")[0]} → ${res.status} (${Date.now() - t0} ms, ${used})`);
    if (looksLikeLogin(res, res.text)) throw new AuthError();
    if (res.status >= 400) throw new HdaError(`Il portale ha risposto ${res.status}`, { status: res.status, path: req.path, sample: res.text.slice(0, 300) });
    if (problem === "infra") {
      const msg = failureText(res);
      // nessuna scheda di Touch da cui ripetere la richiesta: è lì che serve aprirla
      if (proxyError instanceof AuthError) {
        throw new AuthError(`HDA TOUCH ha risposto «${msg}». Apri HDA TOUCH in una scheda (con l'accesso fatto) e premi Riprova: l'estensione passerà da quella scheda.`);
      }
      throw new HdaError(`HDA TOUCH ha risposto «${msg}» anche dalla sua scheda: ricarica la pagina di HDA TOUCH (se serve esci e rientra) e premi Riprova.`, { path: req.path, infra: true });
    }
    if (req.expect === "text") return res.text;
    let data;
    try {
      data = JSON.parse(res.text);
    } catch {
      if (/<html|<!doctype/i.test(res.text.slice(0, 500))) throw new AuthError();
      throw new HdaError("Risposta del portale non in formato JSON", { path: req.path, sample: res.text.slice(0, 300) });
    }
    if (data && data.success === false) {
      const desc = (data.result && (data.result.desc || data.result.code)) || data.message || "errore sconosciuto";
      throw new HdaError("Il portale ha rifiutato la richiesta: " + desc, { path: req.path, result: data.result });
    }
    return data;
  }

  /**
   * Scarica una risorsa binaria (es. immagine incollata Image/InlineImage/<guid>) in sola lettura,
   * provando prima la strada attiva e ripiegando sull'altra se la sessione non viene vista.
   */
  async function requestBinary({ path, signal } = {}) {
    const t0 = Date.now();
    const canProxy = inExtension() || !!opts.sendMessage;
    const ways = mode === "proxy" ? ["proxy", "direct"] : canProxy ? ["direct", "proxy"] : ["direct"];
    let res = null;
    let used = null;
    let isAuth = false;
    let proxyError = null;
    const binReq = { path, method: "GET", binary: true, signal };
    for (const way of ways) {
      let r;
      try {
        r = way === "direct" ? await directBinary(binReq) : await viaProxy(binReq);
      } catch (e) {
        if (e.name === "AbortError") throw e;
        if (way === "proxy") proxyError = e;
        if (way === "direct" && !inExtension() && !opts.sendMessage) throw new HdaError("Portale non raggiungibile: " + e.message);
        continue;
      }
      res = r;
      used = way;
      isAuth = looksLikeLogin(r, "") || /text\/html/i.test(r.contentType || "");
      if (!isAuth && r.status < 400) break;
      if (!isAuth && r.status >= 400) break;
    }
    if (!res) {
      if (proxyError instanceof AuthError) throw proxyError;
      throw proxyError || new HdaError("Portale non raggiungibile");
    }
    if (!isAuth && res.status < 400) {
      worked[used] += 1;
      if (used !== mode) {
        log(`da ora le richieste a Touch passano ${used === "proxy" ? "dalla scheda di HDA TOUCH" : "direttamente"}`);
        mode = used;
        onModeChange(mode);
      }
    }
    log(`GET ${String(path || "").split("?")[0]} → ${res.status} (${Date.now() - t0} ms, ${used})`);
    if (isAuth) throw new AuthError();
    if (res.status >= 400) throw new HdaError(`Il portale ha risposto ${res.status}`, { status: res.status, path });
    if (!res.bytes || !res.bytes.byteLength) throw new HdaError("Contenuto immagine vuoto", { path });
    return { bytes: res.bytes, contentType: res.contentType || "" };
  }

  return {
    request,
    requestBinary,
    get mode() { return mode; },
    set mode(m) { mode = m; },
    base,
  };
}

function abortError() {
  if (typeof DOMException === "function") return new DOMException("Richiesta annullata", "AbortError");
  return Object.assign(new Error("Richiesta annullata"), { name: "AbortError" });
}

/** La promessa, ma rifiutata con AbortError appena `signal` viene annullato. */
export function abortable(p, signal) {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(p).then(
      (v) => (signal.removeEventListener("abort", onAbort), resolve(v)),
      (e) => (signal.removeEventListener("abort", onAbort), reject(e)),
    );
  });
}

/** {a:1,b:[..]} → "a=1&b=%5B..%5D" (gli oggetti diventano JSON, come fa ExtJS) */
export function formBody(params) {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => {
      const s = v === null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
      return encodeURIComponent(k) + "=" + encodeURIComponent(s);
    })
    .join("&");
}

export function query(params) {
  const b = formBody(params);
  return b ? "?" + b : "";
}
