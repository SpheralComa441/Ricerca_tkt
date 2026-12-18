// Connettore Area Riservata Zucchetti (www.zucchetti.it/areariservata) a supporto di Ricerca avanzata (Storico).
// Gestisce sessione (scheda aperta o diretto con transito SSO), centro servizi e scaricamento allegati in sola lettura.

export const AR_ORIGIN = "https://www.zucchetti.it";
export const AR_BASE = "https://www.zucchetti.it/areariservata";
export const AR_SEARCH_URL = "https://www.zucchetti.it/areariservata/jsp/gspv_psearch.jsp";

/** Valida un'origine dell'Area Riservata (solo HTTPS su *.zucchetti.it). */
export function normalizeArOrigin(raw) {
  try {
    const u = new URL(String(raw || ""));
    if (u.protocol === "https:" && /^(?:[a-z0-9-]+\.)*zucchetti\.it$/i.test(u.hostname)) return u.origin;
  } catch {
    /* */
  }
  return "";
}

export function resolveArUrl(rawUrl, origin = AR_ORIGIN) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) return s;
  const safeOrigin = normalizeArOrigin(origin) || AR_ORIGIN;
  const base = `${safeOrigin}/areariservata`;
  if (s.startsWith("../")) return `${base}/${s.slice(3)}`;
  if (s.startsWith("/")) return `${safeOrigin}${s}`;
  return `${base}/jsp/${s}`;
}

/**
 * Il centro servizi dell'operatore dal modulo di ricerca del portale (servlet/gspv_winf_search):
 *   <select name='CentroServizi' …><option value=''></option><option value='PAOW' >[HR] Paghe Infinity</option></select>
 *   DeclareWVs('PAOW','',…)   ← il centro preselezionato
 * Con più centri vale quello preselezionato; con uno solo, quello.
 */
export function extractCentreFromForm(html) {
  const s = String(html || "");
  const sel = /<select[^>]*name=['"]CentroServizi['"][^>]*>([\s\S]*?)<\/select>/i.exec(s);
  if (!sel) return "";
  const codes = [...sel[1].matchAll(/<option[^>]*value=['"]([A-Z0-9_]{2,12})['"]/gi)].map((m) => m[1].toUpperCase());
  if (!codes.length) return "";
  if (codes.length === 1) return codes[0];
  const decl = /DeclareWVs\(([^\n<]{0,200})/.exec(s);
  const preset = decl ? [...decl[1].matchAll(/'([A-Z0-9_]{2,12})'/g)].map((m) => m[1]).find((c) => codes.includes(c)) : "";
  return preset || "";
}

function decodeHtmlEntities(s) {
  return String(s || "")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      const cp = parseInt(h, 16);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);/g, (_, d) => {
      const cp = parseInt(d, 10);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

/** Vero se la risposta dell'Area Riservata sembra una pagina di accesso / sessione scaduta (non contenuto del portale). */
export function looksLikeArLogin(html, res = null) {
  if (res && (res.status === 401 || res.status === 403)) return true;
  const url = String((res && res.url) || "");
  if (url && !/\/areariservata\/(?:jsp|servlet)\//i.test(url) && /(?:^https?:\/\/sso\.zucchetti\.it\/|\/(?:login|logon|signin|autentic|idp\/))/i.test(url)) {
    return true;
  }
  const s = String(html || "");
  if (!s.trim()) return false;
  const head = s.slice(0, 20000);
  if (/<input[^>]+type\s*=\s*["']?password\b/i.test(head)) return true;
  if (/<form[^>]+(?:login|logon|signin|j_security_check|autentic)/i.test(head)) return true;
  if (/(?:top|parent|window)\.location(?:\.href)?\s*=\s*['"][^'"]*(?:sso\.zucchetti\.it|\/(?:login|logon|signin|autentic|cplogin))/i.test(head)) return true;
  if (/<meta[^>]+http-equiv\s*=\s*['"]?refresh['"]?[^>]+url\s*=\s*[^'">]*(?:sso\.zucchetti\.it|\/(?:login|logon|signin|autentic|cplogin))/i.test(head)) return true;
  if (/name=['"]CentroServizi['"]/i.test(head)) return false;
  if (/<(?:!doctype\s+html|html|body)\b/i.test(head) && /\b(?:sessione\s+scaduta|session\s+expired|effettuare\s+l['’]accesso|effettuare\s+il\s+login|accesso\s+negato|non\s+autorizzato|utente\s+non\s+autenticato)\b/i.test(head)) return true;
  if (/ZtVWeb|gspv_|sipv_|gspl_/i.test(head)) return false;
  if (/<title[^>]*>[^<]*(?:login|accedi|autenticazione|sign\s*in)/i.test(head)) return true;
  if (head.length < 400 && /<(?:!doctype\s+html|html|body)\b/i.test(head) && /\b(?:login|accedi)\b/i.test(head)) return true;
  return false;
}

/**
 * Riconosce solo un modulo di transito SSO automatico (SAML/OIDC) verso un host https://*.zucchetti.it/*,
 * privo di campi password/credenziali e di verifiche anti-bot. Non invia mai moduli di login interattivi.
 */
export function extractZucchettiSsoForm(html, currentUrl = "") {
  const s = String(html || "");
  if (!s || !/<form\b/i.test(s)) return null;
  if (/<input[^>]+type\s*=\s*["']?password\b/i.test(s)) return null;
  if (/\b(?:g-recaptcha|h-captcha|cf-turnstile|recaptcha|hcaptcha|turnstile)\b/i.test(s)) return null;
  const fm = /<form\b([^>]*)>([\s\S]*?)<\/form>/i.exec(s);
  if (!fm) return null;
  const attrs = fm[1] || "";
  const inner = fm[2] || "";
  const actionM = /\baction\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
  const rawAction = decodeHtmlEntities((actionM && (actionM[1] ?? actionM[2] ?? actionM[3])) || "").trim();
  if (!rawAction) return null;
  let actionUrl = "";
  try {
    const resolved = currentUrl ? new URL(rawAction, currentUrl) : new URL(rawAction);
    if (!normalizeArOrigin(resolved.origin)) return null;
    actionUrl = resolved.href;
  } catch {
    return null;
  }
  const methodM = /\bmethod\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
  const method = String((methodM && (methodM[1] || methodM[2] || methodM[3])) || "GET").trim().toUpperCase();
  if (method !== "POST") return null;

  const params = new URLSearchParams();
  let hasSsoToken = false;
  let hasNonHiddenInput = false;
  for (const m of inner.matchAll(/<input\b([^>]*)>/gi)) {
    const a = m[1] || "";
    const typeM = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(a);
    const type = String((typeM && (typeM[1] || typeM[2] || typeM[3])) || "text").trim().toLowerCase();
    if (type === "submit" || type === "button" || type === "image" || type === "reset") continue;
    if (type !== "hidden") {
      hasNonHiddenInput = true;
      break;
    }
    const nameM = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(a);
    const name = decodeHtmlEntities((nameM && (nameM[1] ?? nameM[2] ?? nameM[3])) || "");
    if (!name) continue;
    const valM = /\bvalue\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*))/i.exec(a);
    const val = decodeHtmlEntities((valM && (valM[1] ?? valM[2] ?? valM[3])) || "");
    params.append(name, val);
    if (/^(?:SAMLResponse|SAMLRequest|RelayState|wresult|wctx|wa|code|id_token|state|session_state|ticket|token|assertion)$/i.test(name)) {
      hasSsoToken = true;
    }
  }
  if (hasNonHiddenInput || !hasSsoToken) return null;
  return { action: actionUrl, method: "POST", body: params.toString() };
}

/**
 * Client per Ricerca avanzata (Area Riservata Zucchetti): usa la scheda Area Riservata se aperta,
 * altrimenti lavora direttamente dall'estensione con la sessione del browser e le regole DNR di background.js.
 */
export function makeAr(opts = {}) {
  const {
    log = () => {},
    fetch: fetchImpl = globalThis.fetch,
    origin: initOrigin = AR_ORIGIN,
    onOriginChange = () => {},
    sendMessage = null,
  } = opts;
  const inExt = typeof chrome !== "undefined" && !!(chrome.runtime && chrome.runtime.id);
  const hasBridge = inExt || typeof sendMessage === "function";
  const canDirect = inExt || typeof opts.fetch === "function" || !globalThis.location || Boolean(normalizeArOrigin(globalThis.location.origin));
  const state = {
    connected: null,
    idCenSer: "",
    origin: normalizeArOrigin(initOrigin) || AR_ORIGIN,
  };
  const arBase = () => `${state.origin}/areariservata`;

  function setOrigin(raw) {
    const next = normalizeArOrigin(raw);
    if (!next || next === state.origin) return;
    state.origin = next;
    try {
      onOriginChange(next);
    } catch {
      /* */
    }
    if (typeof sendMessage === "function") {
      Promise.resolve(sendMessage({ type: "ar-set-origin", origin: next })).catch(() => {});
    } else if (inExt && chrome.runtime && typeof chrome.runtime.sendMessage === "function") {
      chrome.runtime.sendMessage({ type: "ar-set-origin", origin: next }).catch(() => {});
    }
  }

  function adoptResponseOrigin(r) {
    const url = String((r && r.url) || "");
    if (/^https:\/\/(?:[a-z0-9-]+\.)*zucchetti\.it\/areariservata\//i.test(url)) setOrigin(url);
  }

  async function readRespText(r) {
    if (!r) return "";
    if (typeof r.text === "function") return await r.text();
    if (typeof r.arrayBuffer === "function") return new TextDecoder("utf-8", { fatal: false }).decode(await r.arrayBuffer());
    return "";
  }

  async function sendBridge(payload) {
    if (!hasBridge) return { error: "no-ext" };
    try {
      const res = (typeof sendMessage === "function"
        ? await sendMessage({ type: "ar-proxy", ...payload })
        : await chrome.runtime.sendMessage({ type: "ar-proxy", ...payload })) || { error: "empty" };
      if (res && typeof res === "object") {
        if (res.origin) setOrigin(res.origin);
        else if (res.url) setOrigin(res.url);
      }
      return res;
    } catch (e) {
      return { error: String((e && e.message) || e) };
    }
  }

  async function fetchWithSsoFollow(url, init = {}) {
    let curUrl = url;
    let ssoFollowed = false;
    let r = await fetchImpl(curUrl, { credentials: "include", cache: "no-store", ...init });
    let text = await readRespText(r);
    for (let hop = 0; hop < 2; hop++) {
      if (!r || !r.ok) break;
      const form = extractZucchettiSsoForm(text, (r && r.url) || curUrl);
      if (!form) break;
      ssoFollowed = true;
      try {
        log(`area riservata: completamento transito SSO (${new URL(form.action).host})`);
      } catch {
        /* */
      }
      curUrl = form.action;
      r = await fetchImpl(curUrl, {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
        body: form.body,
      });
      text = await readRespText(r);
    }
    adoptResponseOrigin(r);
    return { r, text, ssoFollowed };
  }

  const warmInFlight = new Map();
  async function warmDirectSession(preferPath = "/jsp/gspv_psearch.jsp") {
    if (!fetchImpl || !canDirect) return { ok: false, sawLogin: false, ssoFollowed: false };
    const key = preferPath || "/jsp/gspv_psearch.jsp";
    if (warmInFlight.has(key)) return warmInFlight.get(key);
    const promise = (async () => {
      try {
        const { r, text, ssoFollowed } = await fetchWithSsoFollow(`${arBase()}${key}`);
        if (!r || !r.ok) return { ok: false, sawLogin: false, ssoFollowed };
        if (looksLikeArLogin(text, r)) return { ok: false, sawLogin: true, ssoFollowed };
        const cen = /\bw_IdCenSer\s*=\s*['"]([A-Z0-9_]{2,12})['"]/.exec(text);
        if (cen && cen[1] && !state.idCenSer) state.idCenSer = cen[1];
        return { ok: true, sawLogin: false, ssoFollowed };
      } catch {
        return { ok: false, sawLogin: false, ssoFollowed: false };
      }
    })();
    warmInFlight.set(key, promise);
    try {
      return await promise;
    } finally {
      warmInFlight.delete(key);
    }
  }

  /**
   * Verifica che la sessione diretta sull'Area Riservata sia effettivamente autenticata come operatore.
   * Ritorna `{ status: "auth" | "unauth" | "unknown", refreshed: boolean, centre: string }`.
   */
  async function checkDirectOperatorSession() {
    if (!fetchImpl || !canDirect) return { status: "unknown", refreshed: false, centre: "" };
    try {
      const { r, text, ssoFollowed } = await fetchWithSsoFollow(`${arBase()}/servlet/gspv_winf_search?m_cDecoration=none`);
      if (!r || r.status === 404 || r.status >= 500) return { status: "unknown", refreshed: ssoFollowed, centre: "" };
      if (r.status === 401 || r.status === 403 || looksLikeArLogin(text, r)) {
        return { status: "unauth", refreshed: ssoFollowed, centre: "" };
      }
      const centre = extractCentreFromForm(text);
      if (centre || (/gspv_winf_search|DeclareWVs/i.test(text) && !looksLikeArLogin(text, r))) {
        if (centre && !state.idCenSer) state.idCenSer = centre;
        return { status: "auth", refreshed: ssoFollowed, centre };
      }
      if (r.ok && text.trim().length > 200) {
        return { status: "unauth", refreshed: ssoFollowed, centre: "" };
      }
      return { status: "unknown", refreshed: ssoFollowed, centre: "" };
    } catch {
      return { status: "unknown", refreshed: false, centre: "" };
    }
  }

  async function discoverDirect() {
    if (!fetchImpl || !canDirect) return false;
    const w = await warmDirectSession("/jsp/gspv_psearch.jsp");
    if (!w.ok && w.sawLogin) {
      state.connected = false;
      log(`area riservata diretta non riuscita (sessione scaduta / accesso richiesto, ${state.origin})`);
      return false;
    }
    const auth = await checkDirectOperatorSession();
    if (auth.status === "unauth") {
      state.connected = false;
      log(`area riservata diretta non riuscita (sessione non autenticata, ${state.origin})`);
      return false;
    }
    if (auth.status === "auth" || w.ok) {
      state.connected = true;
      return true;
    }
    state.connected = false;
    log(`area riservata diretta non riuscita (sessione non attiva, ${state.origin})`);
    return false;
  }

  async function checkStatus() {
    const res = await sendBridge({ cmd: "status" });
    if (res && res.ok) {
      if (res.idCenSer) state.idCenSer = res.idCenSer;
      state.connected = true;
      return { connected: true, mode: "tab", idCenSer: state.idCenSer, origin: state.origin };
    }
    if (await discoverDirect()) {
      return { connected: true, mode: "direct", idCenSer: state.idCenSer, origin: state.origin };
    }
    state.connected = false;
    return { connected: false, origin: state.origin };
  }

  /**
   * Richiesta di sola lettura a una pagina dell'Area Riservata (usata da Ricerca avanzata / Storico):
   * prima dalla scheda dell'Area Riservata aperta (stessa sessione del portale), altrimenti direttamente
   * dall'estensione con riscaldamento automatico della sessione su richiesta fredda.
   * path: "/jsp/…" o "/servlet/…". Ritorna il testo della risposta.
   */
  async function request(path, { method = "GET", body = null, warmPath = "/jsp/gspv_psearch.jsp", isValid = null } = {}) {
    if (!/^\/(jsp|servlet)\//i.test(String(path || ""))) throw new Error("Percorso non ammesso");
    const viaTab = await sendBridge({ cmd: "fetch", path, method, body });
    const tabUsable = viaTab && viaTab.ok && typeof viaTab.text === "string" && viaTab.status < 400;
    if (tabUsable && !looksLikeArLogin(viaTab.text, viaTab) && (typeof isValid !== "function" || isValid(viaTab.text))) {
      state.connected = true;
      return viaTab.text;
    }
    if (!fetchImpl || !canDirect) {
      if (tabUsable) return viaTab.text;
      throw new Error("Area Riservata non raggiungibile");
    }

    const doDirect = async () => {
      const r = await fetchImpl(`${arBase()}${path}`, {
        method,
        credentials: "include",
        cache: "no-store",
        headers: body != null ? { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" } : {},
        body: body != null ? body : undefined,
      });
      const text = await readRespText(r);
      return { r, text };
    };

    let { r, text } = await doDirect();
    const needsWarm =
      !r.ok ||
      looksLikeArLogin(text, r) ||
      Boolean(extractZucchettiSsoForm(text, (r && r.url) || `${arBase()}${path}`)) ||
      (typeof isValid === "function" && !isValid(text));
    if (needsWarm) {
      const w = await warmDirectSession(warmPath || "/jsp/gspv_psearch.jsp");
      if (w.ok) {
        ({ r, text } = await doDirect());
      }
    }
    if (!r.ok) {
      log(`area riservata ${method} ${path.split("?")[0]} → ${r.status} (direct, ${state.origin})`);
      throw new Error(`L'Area Riservata ha risposto ${r.status}`);
    }
    if (looksLikeArLogin(text, r)) {
      state.connected = false;
    } else {
      adoptResponseOrigin(r);
      if (typeof isValid !== "function" || isValid(text)) {
        state.connected = true;
      }
    }
    return text;
  }

  /** Estrae il nome file dall'header Content-Disposition (RFC 5987 o classico). */
  function fileNameFromDisposition(cd) {
    const s = String(cd || "");
    const mStar = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(s);
    if (mStar) {
      try { return decodeURIComponent(mStar[1].trim().replace(/^"|"$/g, "")); } catch { /* */ }
    }
    const m = /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(s);
    return m ? m[1].trim() : "";
  }

  function decodeBase64Bytes(b64) {
    const bin = atob(String(b64 || "").replace(/\s+/g, ""));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  /**
   * Scarica i byte di un allegato dell'Area Riservata (es. /servlet/gsdm_btlk_openfile?p_VFCODICEID=...&p_VFAUTHCODE=...).
   * Prova prima dalla scheda Area Riservata aperta, altrimenti direttamente con i cookie di sessione.
   */
  async function requestBinary(path, { fileName = "" } = {}) {
    if (!/^\/(jsp|servlet)\//i.test(String(path || ""))) throw new Error("Percorso non ammesso");
    const isLoginHtmlBytes = (bytes, ct, expectedName) => {
      const cleanCt = String(ct || "").split(";")[0].trim().toLowerCase();
      const wantsHtml = /\.html?$/i.test(String(expectedName || ""));
      if (!wantsHtml && cleanCt.includes("text/html") && bytes.length < 200_000) {
        const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, 1200));
        if (/(login|password|accedi|session|autenticazione|error|non autorizzato)/i.test(head) || /^\s*<!doctype html|^\s*<html/i.test(head)) {
          return true;
        }
      }
      return false;
    };
    const checkNotLoginHtml = (bytes, ct, expectedName) => {
      if (isLoginHtmlBytes(bytes, ct, expectedName)) {
        throw new Error("Sessione Area Riservata scaduta o allegato non accessibile: apri l'Area Riservata, accedi e riprova.");
      }
      return String(ct || "").split(";")[0].trim().toLowerCase();
    };

    const viaTab = await sendBridge({ cmd: "fetchBinary", path });
    if (viaTab && viaTab.ok && typeof viaTab.base64 === "string" && viaTab.status < 400) {
      const bytes = decodeBase64Bytes(viaTab.base64);
      const cleanCt = checkNotLoginHtml(bytes, viaTab.contentType, fileName);
      return {
        bytes,
        contentType: cleanCt,
        fileName: fileNameFromDisposition(viaTab.contentDisposition) || fileName,
      };
    }
    if (!fetchImpl || !canDirect) throw new Error("Area Riservata non raggiungibile");
    const doDirectBin = async () => {
      const r = await fetchImpl(`${arBase()}${path}`, { method: "GET", credentials: "include", cache: "no-store" });
      const ct = r.headers && typeof r.headers.get === "function" ? r.headers.get("content-type") || "" : "";
      const cd = r.headers && typeof r.headers.get === "function" ? r.headers.get("content-disposition") || "" : "";
      const bytes = r.ok ? new Uint8Array(await r.arrayBuffer()) : new Uint8Array(0);
      return { r, bytes, ct, cd };
    };
    let { r, bytes, ct, cd } = await doDirectBin();
    if ((!r.ok && (r.status === 401 || r.status === 403)) || (r.ok && isLoginHtmlBytes(bytes, ct, fileName))) {
      const w = await warmDirectSession("/jsp/gspv_psearch.jsp");
      if (w.ok) ({ r, bytes, ct, cd } = await doDirectBin());
    }
    if (!r.ok) throw new Error(`L'Area Riservata ha risposto ${r.status}`);
    const cleanCt = checkNotLoginHtml(bytes, ct, fileName);
    adoptResponseOrigin(r);
    return {
      bytes,
      contentType: cleanCt,
      fileName: fileNameFromDisposition(cd) || fileName,
    };
  }

  /**
   * Il centro servizi dell'operatore (es. "PAOW") letto dal modulo di Ricerca avanzata dell'Area Riservata.
   */
  async function findCentre() {
    if (state.idCenSer) return state.idCenSer;
    for (const form of ["/servlet/gspv_winf_search?m_cDecoration=none", "/servlet/gspv_wsearch?m_cDecoration=none"]) {
      try {
        const c = extractCentreFromForm(await request(form, { warmPath: "/jsp/gspv_psearch.jsp", isValid: (h) => Boolean(extractCentreFromForm(h)) }));
        if (c) {
          state.idCenSer = c;
          log(`area riservata: centro servizi ${c} (dal modulo di ricerca del portale)`);
          return c;
        }
      } catch (e) {
        log(`centro servizi dal modulo di ricerca: ${e.message}`);
      }
    }
    return "";
  }

  function setCentre(c) {
    const v = String(c || "").trim().toUpperCase();
    if (!v) {
      state.idCenSer = "";
      return;
    }
    if (/^[A-Z0-9_]{2,12}$/.test(v)) state.idCenSer = v;
  }

  function openHome(url) {
    const target = resolveArUrl(url, state.origin) || `${arBase()}/jsp/gspv_psearch.jsp`;
    if (inExt && chrome.tabs) chrome.tabs.create({ url: target });
    else window.open(target, "_blank");
  }

  return {
    get state() {
      return state;
    },
    checkStatus,
    request,
    requestBinary,
    findCentre,
    setCentre,
    setOrigin,
    openHome,
  };
}
