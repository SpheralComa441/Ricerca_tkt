// Script di contenuto nelle pagine di HDA TOUCH.
// Serve solo come "ponte": esegue dall'interno del portale (stessa origine, stessa sessione)
// le richieste di lettura che l'app dell'estensione non riesce a fare direttamente.

(() => {
  if (window.__rtktBridge) return;
  window.__rtktBridge = true;

  const ALLOWED = /^\/(WSCView\/(ListData|List|GetObjectAndDescription|GetObjectAndDescriptionHierarchy|GetMultiObjectAndDescription|GetMultiObjectAndDescriptionHierarchy|GetStaticList|GetStaticSimpleList|ObjectSearch|TreeData|GetHierarchyTree|HTMLPreview|GetAttachmentContentType|PreviewAttachment)|WSC\/(Projection|Get|RunAnalysis)|Image\/InlineImage\/|EntityImage\/GetEntityImage\b|Attachment\/(GetThumbnailBlob|GetBlob|Download)\b)/;

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.type !== "hda-fetch") return;
    const req = msg.req || {};
    const rawPath = String(req.path || "");
    if (!ALLOWED.test(rawPath)) {
      sendResponse({ error: "percorso non consentito" });
      return;
    }
    const method = String(req.method || "GET").toUpperCase();
    if (req.binary) {
      if (method !== "GET") {
        sendResponse({ error: "metodo non consentito" });
        return;
      }
      fetch(location.origin + "/HDAPortal" + rawPath, { method: "GET", credentials: "same-origin", cache: "no-store" })
        .then(async (r) => {
          const buf = new Uint8Array(await r.arrayBuffer());
          const chunk = 0x8000;
          let bin = "";
          for (let i = 0; i < buf.length; i += chunk) {
            bin += String.fromCharCode.apply(null, buf.subarray(i, i + chunk));
          }
          sendResponse({
            status: r.status,
            url: r.url,
            redirected: r.redirected,
            contentType: r.headers.get("content-type") || "",
            base64: btoa(bin),
          });
        })
        .catch((e) => sendResponse({ error: String((e && e.message) || e) }));
      return true;
    }
    const headers = { "X-Requested-With": "XMLHttpRequest" };
    if (req.body != null) headers["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8";
    // _rtkt=1: così il service worker non scambia queste letture per filtri scelti in Touch
    const path = rawPath + (rawPath.includes("?") ? "&" : "?") + "_rtkt=1";
    fetch(location.origin + "/HDAPortal" + path, { method: req.method || "GET", credentials: "same-origin", cache: "no-store", headers, body: req.body ?? undefined })
      .then(async (r) => sendResponse({ status: r.status, url: r.url, redirected: r.redirected, contentType: r.headers.get("content-type") || "", text: await r.text() }))
      .catch((e) => sendResponse({ error: String((e && e.message) || e) }));
    return true; // risposta asincrona
  });
})();
