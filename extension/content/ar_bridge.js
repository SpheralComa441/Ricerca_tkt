// Script di contenuto nelle pagine dell'Area Riservata Zucchetti (www.zucchetti.it/areariservata).
// Funziona solo in lettura a supporto di Ricerca avanzata (Storico) e allegati dell'Area Riservata.

(() => {
  if (window.__rtktArBridge) return;
  window.__rtktArBridge = true;

  const state = (window.__rtktArState = window.__rtktArState || {
    idCenSer: "",
  });

  function extractCentreFromHtml(html) {
    const s = String(html || "");
    const cen =
      /\bw_IdCenSer\s*=\s*['"]([A-Z0-9_]{2,12})['"]/.exec(s) ||
      /\bIdCenSer:([A-Z0-9_]{2,12})\b/.exec(s);
    if (cen && cen[1]) return cen[1];
    const sel = /<select[^>]*name=['"]CentroServizi['"][^>]*>([\s\S]*?)<\/select>/i.exec(s);
    if (!sel) return "";
    const codes = [...sel[1].matchAll(/<option[^>]*value=['"]([A-Z0-9_]{2,12})['"]/gi)].map((m) => m[1].toUpperCase());
    if (!codes.length) return "";
    if (codes.length === 1) return codes[0];
    const decl = /DeclareWVs\(([^\n<]{0,200})/.exec(s);
    const preset = decl ? [...decl[1].matchAll(/'([A-Z0-9_]{2,12})'/g)].map((m) => m[1]).find((c) => codes.includes(c)) : "";
    return preset || "";
  }

  function looksLikeLoginPage() {
    if (document.querySelector('input[type="password"]')) return true;
    const title = String(document.title || "");
    if (/(?:login|accedi|autenticazione|sign\s*in)/i.test(title)) return true;
    return false;
  }

  async function checkStatus(hint = {}) {
    if (hint && hint.idCenSer) state.idCenSer = hint.idCenSer;
    if (looksLikeLoginPage()) return { ok: false, url: location.href, origin: location.origin };
    if (!state.idCenSer) {
      try {
        const fromDoc = extractCentreFromHtml(document.documentElement ? document.documentElement.innerHTML : "");
        if (fromDoc) state.idCenSer = fromDoc;
      } catch {
        /* */
      }
    }
    if (!state.idCenSer) {
      try {
        const r = await fetch(location.origin + "/areariservata/servlet/gspv_winf_search?m_cDecoration=none", {
          credentials: "same-origin",
          cache: "no-store",
        });
        if (r.ok) {
          const text = await r.text();
          if (/<input[^>]+type\s*=\s*["']?password\b/i.test(text)) {
            return { ok: false, url: r.url || location.href, origin: location.origin };
          }
          const c = extractCentreFromHtml(text);
          if (c) state.idCenSer = c;
        }
      } catch {
        /* */
      }
    }
    return { ok: true, idCenSer: state.idCenSer, url: location.href, origin: location.origin };
  }

  // Richiesta di sola lettura a una pagina dell'Area Riservata (Storico): stessa sessione della scheda
  async function plainFetch({ path, method = "GET", body = null }) {
    if (!/^\/(jsp|servlet)\//i.test(String(path || ""))) return { error: "percorso-non-ammesso" };
    const base = location.origin + "/areariservata";
    const r = await fetch(base + path, {
      method,
      credentials: "include",
      cache: "no-store",
      headers: body != null ? { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" } : {},
      body: body != null ? body : undefined,
    });
    return { ok: r.ok, status: r.status, url: r.url, redirected: r.redirected, origin: location.origin, text: await r.text() };
  }

  // Scaricamento binario di un allegato dell'Area Riservata (es. /servlet/gsdm_btlk_openfile?...)
  async function plainFetchBinary({ path }) {
    if (!/^\/(jsp|servlet)\//i.test(String(path || ""))) return { error: "percorso-non-ammesso" };
    const base = location.origin + "/areariservata";
    const r = await fetch(base + path, { method: "GET", credentials: "include", cache: "no-store" });
    const contentType = r.headers.get("content-type") || "";
    const contentDisposition = r.headers.get("content-disposition") || "";
    if (!r.ok) return { ok: false, status: r.status, contentType, contentDisposition, origin: location.origin };
    const buf = new Uint8Array(await r.arrayBuffer());
    const chunk = 0x8000;
    let bin = "";
    for (let i = 0; i < buf.length; i += chunk) {
      bin += String.fromCharCode.apply(null, buf.subarray(i, i + chunk));
    }
    return { ok: true, status: r.status, contentType, contentDisposition, base64: btoa(bin), origin: location.origin };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== "ar-cmd") return;
    const run = async () => {
      if (msg.cmd === "status") return await checkStatus(msg.hint || {});
      if (msg.cmd === "fetch") return await plainFetch(msg);
      if (msg.cmd === "fetchBinary") return await plainFetchBinary(msg);
      return { error: "comando-sconosciuto" };
    };
    run().then(sendResponse, (e) => sendResponse({ error: String((e && e.message) || e) }));
    return true;
  });
})();
