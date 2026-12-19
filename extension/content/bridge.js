// Script di contenuto nelle pagine di HDA TOUCH.
// Serve solo come "ponte": esegue dall'interno del portale (stessa origine, stessa sessione)
// le richieste di lettura che l'app dell'estensione non riesce a fare direttamente.

(() => {
  if (window.__rtktBridgeListener) {
    try {
      chrome.runtime.onMessage.removeListener(window.__rtktBridgeListener);
    } catch {
      /* */
    }
  }
  window.__rtktBridge = 4;

  // Servizi WSCView/WSC: nome esatto, seguito da "/", "?" o fine (così "List" non vale anche per "ListXyz").
  const ALLOWED = /^\/(?:(?:WSCView\/(?:ListData|List|GetObjectAndDescription|GetObjectAndDescriptionHierarchy|GetMultiObjectAndDescription|GetMultiObjectAndDescriptionHierarchy|GetStaticList|GetStaticSimpleList|ObjectSearch|TreeData|GetHierarchyTree|HTMLPreview|GetAttachmentContentType|PreviewAttachment)|WSC\/(?:Projection|Get|RunAnalysis))(?:[/?]|$)|Image\/(?:InlineImage\/|GetInlineImage\b)|EntityImage\/GetEntityImage\b|Attachment\/(?:GetThumbnailBlob|GetBlob|Download|GetAttachment)\b)/i;
  // fetch risolve "." e ".." (anche scritti %2e) e tratta "\" come "/": nella parte prima di "?" non devono
  // esserci, altrimenti un percorso consentito potrebbe uscire verso un altro servizio del portale.
  const UNSAFE_PATH = /\\|%2e|(?:^|\/)\.\.?(?:\/|$)/i;
  const isAllowedPath = (p) => ALLOWED.test(p) && !UNSAFE_PATH.test(p.split(/[?#]/, 1)[0]);
  const controllers = new Map();
  const earlyAborts = new Set();

  const onMessage = (msg, _sender, sendResponse) => {
    if (!msg) return;
    if (msg.type === "hda-abort") {
      const reqId = msg.reqId ? String(msg.reqId) : "";
      if (reqId) {
        const ac = controllers.get(reqId);
        if (ac) {
          controllers.delete(reqId);
          try { ac.abort(); } catch { /* */ }
        } else {
          earlyAborts.add(reqId);
          setTimeout(() => earlyAborts.delete(reqId), 10000);
        }
      }
      sendResponse({ ok: true });
      return;
    }
    if (msg.type !== "hda-fetch") return;
    const req = msg.req || {};
    const reqId = req.reqId ? String(req.reqId) : "";
    if (reqId && earlyAborts.has(reqId)) {
      earlyAborts.delete(reqId);
      sendResponse({ aborted: true });
      return;
    }
    const rawPath = String(req.path || "");
    if (!isAllowedPath(rawPath)) {
      sendResponse({ error: "percorso non consentito" });
      return;
    }
    const method = String(req.method || "GET").toUpperCase();
    const ac = new AbortController();
    if (reqId) controllers.set(reqId, ac);
    const cleanup = () => { if (reqId) controllers.delete(reqId); };
    const onError = (e) => {
      cleanup();
      if (ac.signal.aborted || (e && e.name === "AbortError")) sendResponse({ aborted: true });
      else sendResponse({ error: String((e && e.message) || e) });
    };
    if (req.binary) {
      if (method !== "GET") {
        cleanup();
        sendResponse({ error: "metodo non consentito" });
        return;
      }
      fetch(location.origin + "/HDAPortal" + rawPath, { method: "GET", credentials: "same-origin", cache: "no-store", signal: ac.signal })
        .then(async (r) => {
          const buf = new Uint8Array(await r.arrayBuffer());
          const chunk = 0x8000;
          let bin = "";
          for (let i = 0; i < buf.length; i += chunk) {
            bin += String.fromCharCode.apply(null, buf.subarray(i, i + chunk));
          }
          cleanup();
          sendResponse({
            status: r.status,
            url: r.url,
            redirected: r.redirected,
            contentType: r.headers.get("content-type") || "",
            base64: btoa(bin),
          });
        })
        .catch(onError);
      return true;
    }
    const headers = { "X-Requested-With": "XMLHttpRequest" };
    if (req.body != null) headers["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8";
    // _rtkt=1: così il service worker non scambia queste letture per filtri scelti in Touch
    const path = rawPath + (rawPath.includes("?") ? "&" : "?") + "_rtkt=1";
    fetch(location.origin + "/HDAPortal" + path, { method: req.method || "GET", credentials: "same-origin", cache: "no-store", headers, body: req.body ?? undefined, signal: ac.signal })
      .then(async (r) => {
        const text = await r.text();
        cleanup();
        sendResponse({ status: r.status, url: r.url, redirected: r.redirected, contentType: r.headers.get("content-type") || "", text });
      })
      .catch(onError);
    return true; // risposta asincrona
  };

  window.__rtktBridgeListener = onMessage;
  chrome.runtime.onMessage.addListener(onMessage);
})();
