// Testo dei ticket: pulizia dell'HTML del portale e del testo semplice delle conversazioni.
//
// Le funzioni "a stringa" (decodeEntities, htmlToText, splitQuoted, linkifyParts) non usano il DOM
// e sono testate con node. sanitizeHtml / textToFragment costruiscono nodi DOM sicuri: niente
// innerHTML con dati del portale, solo un elenco chiuso di tag e attributi.

const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", egrave: "è", eacute: "é", agrave: "à", ograve: "ò", ugrave: "ù", igrave: "ì", Egrave: "È", euro: "€", laquo: "«", raquo: "»", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", hellip: "…", ndash: "–", mdash: "—", deg: "°" };

export function decodeEntities(s) {
  return String(s ?? "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return NAMED[e] ?? NAMED[e.toLowerCase()] ?? m;
  });
}

/** HTML scritto come testo ("&lt;p&gt;ciao&lt;/p&gt;") → HTML vero (anche doppio escape o <img> singolo) */
export function unescapeIfEscapedHtml(s) {
  let t = String(s ?? "");
  for (let pass = 0; pass < 2; pass++) {
    if (/&lt;\/?(p|div|br|span|table|b|strong|ul|ol|li|font|em|i|u|img|a|h[1-6]|blockquote|pre|code|hr|tr|td|th)\b/i.test(t) && !/<\/?(p|div|br|span|img)\b/i.test(t)) {
      const dec = decodeEntities(t);
      if (dec === t) break;
      t = dec;
    } else {
      break;
    }
  }
  // Eventuale tag &lt;img ...&gt; rimasto codificato dentro un wrapper <p>/<div> già HTML
  if (/&lt;img\b/i.test(t)) {
    t = t.replace(/&lt;(img\b(?:(?!&gt;|[<>]).)*?(?:src|data-mce-src|data-src)\s*=\s*(?:&quot;|&#39;|&#x27;|["'])(?:(?!&gt;|[<>]).)*?)&gt;/gi, (_m, inner) => `<${decodeEntities(inner)}>`);
  }
  return t;
}

export function isProbablyHtml(s) {
  return /<\/?(p|div|br|span|table|b|strong|ul|ol|li|font|em|i|u|h[1-6]|img|a)\b[^>]*>/i.test(String(s ?? ""));
}

/** Vero se l'HTML contiene almeno un tag <img> reale (escluso il pixel segnaposto 1x1 di ExtJS). */
export function hasHtmlImages(html) {
  const s = unescapeIfEscapedHtml(html);
  if (!/<img\b/i.test(s)) return false;
  for (const m of s.matchAll(/<img\b([^>]*)>/gi)) {
    const attrs = m[1] || "";
    const cands = [];
    for (const attr of ["src", "data-mce-src", "data-src"]) {
      const am = new RegExp(`(?:^|\\s)${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(attrs);
      const val = am ? (am[1] ?? am[2] ?? am[3] ?? "").trim() : "";
      if (val) cands.push(decodeEntities(val));
    }
    if (!cands.length) continue;
    if (cands.every((c) => /^data:image\/gif;base64,R0lGODlhAQAB/i.test(c))) continue;
    return true;
  }
  return false;
}

const DATA_IMG_RE = /^data:\s*(image\/(?:png|x-png|jpe?g|pjpeg|gif|webp|bmp|x-icon|vnd\.microsoft\.icon|tiff?|avif))(?:\s*;\s*[a-z0-9._=-]+)*\s*;\s*base64\s*,([a-z0-9+/=\s]+)$/i;
const BLANK_GIF_SRC = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const HDA_IMG_PATH_RE = /^\/(Image\/(InlineImage\/|GetInlineImage\b)|EntityImage\/GetEntityImage\b|Attachment\/(GetThumbnailBlob|GetBlob|Download|GetAttachment)\b)/i;
const AR_IMG_PATH_RE = /^\/(servlet|jsp)\//i;

function decodeSafe(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * Classifica il `src` di un <img> ricevuto da ticket/KB/FAQ:
 *  - `spacer`: 1x1 vuoto (scartato);
 *  - `data`: `data:image/...;base64,...` sicuro (niente SVG);
 *  - `hda`: percorso di sola lettura su HDA Touch (`Image/InlineImage/<guid>`, `Attachment/GetBlob`, …);
 *  - `ar`: percorso di sola lettura sull'Area Riservata (`/servlet/...`, `/jsp/...`);
 *  - `cid`: riferimento inline email (`cid:...`, risolto dagli allegati del ticket);
 *  - `blocked`: URL esterni di terze parti o schemi non sicuri (sostituito da `[immagine]`).
 */
export function classifyInlineImageSrc(rawSrc, { source = "touch" } = {}) {
  const s = String(rawSrc || "").trim();
  if (!s || /^data:image\/gif;base64,R0lGODlhAQAB/i.test(s)) return { kind: "spacer" };

  const dm = DATA_IMG_RE.exec(s);
  if (dm) {
    const cleanB64 = dm[2].replace(/\s+/g, "");
    if (!cleanB64) return { kind: "blocked" };
    let mime = dm[1].toLowerCase();
    if (mime === "image/pjpeg" || mime === "image/jpg") mime = "image/jpeg";
    else if (mime === "image/x-png") mime = "image/png";
    return { kind: "data", src: `data:${mime};base64,${cleanB64}` };
  }

  if (/^data:/i.test(s)) return { kind: "blocked" };

  const cm = /^cid:([^\x00-\x1f<>]+)$/i.exec(s);
  if (cm) {
    const cid = cm[1].replace(/^<|>$/g, "").trim();
    if (!cid) return { kind: "blocked" };
    return { kind: "cid", cid, cidName: decodeSafe(cid.split("@")[0]) };
  }

  if (/[\x00-\x1f\\]/.test(s) || /^(?:javascript|vbscript|file|blob|about):/i.test(s)) {
    return { kind: "blocked" };
  }

  const isArSource = source === "ar" || source === "storico";
  try {
    if (/^https?:\/\//i.test(s) || s.startsWith("//")) {
      const u = new URL(s.startsWith("//") ? "https:" + s : s);
      const host = u.hostname.toLowerCase();
      if (host === "zucchetti.support" || host.endsWith(".zucchetti.support")) {
        const sub = u.pathname.replace(/^\/HDAPortal(?=\/|$)/i, "") + u.search;
        if (HDA_IMG_PATH_RE.test(sub)) return { kind: "hda", path: sub };
      } else if (host === "zucchetti.it" || host.endsWith(".zucchetti.it")) {
        if (/^\/HDAPortal\//i.test(u.pathname)) {
          const sub = u.pathname.replace(/^\/HDAPortal(?=\/|$)/i, "") + u.search;
          if (HDA_IMG_PATH_RE.test(sub)) return { kind: "hda", path: sub };
        }
        if (/^\/areariservata\//i.test(u.pathname)) {
          const sub = u.pathname.replace(/^\/areariservata(?=\/|$)/i, "") + u.search;
          if (AR_IMG_PATH_RE.test(sub)) return { kind: "ar", path: sub };
        }
      }
      return { kind: "blocked" };
    }

    if (/^\/HDAPortal\//i.test(s)) {
      const u = new URL(s, "https://zucchetti.support");
      const sub = u.pathname.replace(/^\/HDAPortal(?=\/|$)/i, "") + u.search;
      if (HDA_IMG_PATH_RE.test(sub)) return { kind: "hda", path: sub };
      return { kind: "blocked" };
    }

    if (/^\/areariservata\//i.test(s)) {
      const u = new URL(s, "https://www.zucchetti.it");
      const sub = u.pathname.replace(/^\/areariservata(?=\/|$)/i, "") + u.search;
      if (AR_IMG_PATH_RE.test(sub)) return { kind: "ar", path: sub };
      return { kind: "blocked" };
    }

    // Percorso relativo di Touch (es. "Image/InlineImage/<guid>", "../Image/InlineImage/...", "/Image/InlineImage/...")
    const relClean = s.replace(/^(?:\.\.?\/)+/, "").replace(/^\/+/, "").replace(/^HDAPortal\//i, "");
    const hdaUrl = new URL(relClean, "https://zucchetti.support/HDAPortal/");
    if (hdaUrl.hostname === "zucchetti.support" && /^\/HDAPortal\//i.test(hdaUrl.pathname)) {
      const sub = hdaUrl.pathname.slice("/HDAPortal".length) + hdaUrl.search;
      if (HDA_IMG_PATH_RE.test(sub)) return { kind: "hda", path: sub };
    }

    if (isArSource) {
      const arUrl = new URL(s, "https://www.zucchetti.it/areariservata/jsp/");
      if (arUrl.hostname === "www.zucchetti.it" && /^\/areariservata\//i.test(arUrl.pathname)) {
        const sub = arUrl.pathname.slice("/areariservata".length) + arUrl.search;
        if (AR_IMG_PATH_RE.test(sub)) return { kind: "ar", path: sub };
      }
    }
  } catch {
    return { kind: "blocked" };
  }

  return { kind: "blocked" };
}

/** Sceglie il primo riferimento immagine valido tra src / data-mce-src / data-src. */
export function pickInlineImageInfo(candidates, opts = {}) {
  const list = Array.isArray(candidates) ? candidates : [candidates];
  let hasBlocked = false;
  for (const raw of list) {
    if (!String(raw || "").trim()) continue;
    const info = classifyInlineImageSrc(raw, opts);
    if (info.kind === "data" || info.kind === "hda" || info.kind === "ar" || info.kind === "cid") return info;
    if (info.kind === "blocked") hasBlocked = true;
  }
  return { kind: hasBlocked ? "blocked" : "spacer" };
}

/** HTML → testo semplice leggibile (per ricerca, anteprime, copia) */
export function htmlToText(html) {
  let s = unescapeIfEscapedHtml(html);
  s = s.replace(/<(script|style|head|title)[^>]*>[\s\S]*?<\/\1>/gi, "");
  s = s.replace(/<!--[\s\S]*?-->/g, "");
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<li[^>]*>/gi, "\n• ");
  s = s.replace(/<\/(p|div|li|tr|h[1-6]|blockquote|pre|table|ul|ol)>/gi, "\n");
  s = s.replace(/<(p|div|tr|h[1-6]|blockquote|pre|table|ul|ol)\b[^>]*>/gi, "\n");
  s = s.replace(/<\/t[dh]>/gi, "\t");
  s = s.replace(/<[^>]+>/g, "");
  return cleanText(s);
}

/** Entità HTML, spazi, righe vuote multiple, caratteri invisibili */
export function cleanText(s) {
  return decodeEntities(String(s ?? ""))
    .replace(/\r\n?/g, "\n")
    .replace(/[\u200b\u200c\u200d\ufeff]/g, "")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+(?=\S)/g, (m) => (m.includes("\t") ? "\n" : m))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const QUOTE_START = [
  /^-{2,}\s*(original message|messaggio originale|forwarded message|messaggio inoltrato)\s*-*\s*$/i,
  /^-{2,}$/,
  /^(il giorno|in data)\b.{0,200}\bha scritto:?\s*$/i,
  /^on\b.{0,200}\bwrote:?\s*$/i,
  /^(da|from):\s.+$/i,
  /^_{5,}\s*$/,
];

/**
 * Separa il testo nuovo da quello citato (risposte precedenti riportate sotto).
 * Ritorna { main, quoted } — quoted è "" se non c'è.
 */
export function splitQuoted(text) {
  const lines = String(text ?? "").split("\n");
  for (let i = 1; i < lines.length; i++) {
    const l = lines[i].trim();
    if (QUOTE_START.some((re) => re.test(l))) {
      // "Da:" conta solo se seguito a breve da "Inviato:/Sent:/Oggetto:/A:"
      if (/^(da|from):/i.test(l) && !lines.slice(i + 1, i + 5).some((x) => /^(inviato|sent|oggetto|subject|a|to|data|date):/i.test(x.trim()))) continue;
      // una riga di soli trattini è spesso un separatore del testo: conta solo se seguita a breve da "Da:/From:/Inviato:/Data:"
      if (/^-{2,}$/.test(l) && !lines.slice(i + 1, i + 5).some((x) => /^(da|from|inviato|sent|data|date):/i.test(x.trim()))) continue;
      const main = lines.slice(0, i).join("\n").trim();
      if (main.length < 3) continue;
      return { main, quoted: lines.slice(i).join("\n").trim() };
    }
  }
  // righe che iniziano con ">" fino alla fine (una sola scansione dal fondo: i messaggi lunghi restano veloci)
  let k = -1;
  for (let i = lines.length - 1; i > 0; i--) {
    if (!lines[i].trim()) continue;
    if (!/^\s*>/.test(lines[i])) break;
    k = i;
  }
  if (k > 0) return { main: lines.slice(0, k).join("\n").trim(), quoted: lines.slice(k).join("\n").trim() };
  return { main: String(text ?? "").trim(), quoted: "" };
}

/**
 * Divide una riga di testo in parti: testo, link, numeri di ticket (7-8 cifre, eventualmente
 * preceduti da "tk", "ticket", "#").
 */
export function linkifyParts(s) {
  const out = [];
  // numeri di ticket HDA: 7 cifre (5000000-9999999) o 8 cifre che iniziano con 1 (10000000-19999999)
  const re = /(https?:\/\/[^\s<>"')\]]+)|(?:\b(?:tk|tkt|ticket|segnalazione)\.?\s*(?:n\.?|nr\.?|num\.?)?\s*#?|#)?\b([5-9]\d{6}|1\d{7})(Z)?\b/gi;
  let last = 0;
  for (const m of String(s ?? "").matchAll(re)) {
    if (m.index > last) out.push({ t: "text", v: s.slice(last, m.index) });
    if (m[1]) out.push({ t: "url", v: m[1] });
    else out.push({ t: "ticket", v: m[0], id: m[3] || m[2].length >= 8 ? m[2] + "Z" : m[2] });
    last = m.index + m[0].length;
  }
  if (last < String(s ?? "").length) out.push({ t: "text", v: s.slice(last) });
  return out;
}

// ---------------------------------------------------------------- DOM (solo nel browser)

const ALLOWED = new Set(["p", "br", "b", "strong", "i", "em", "u", "s", "ul", "ol", "li", "table", "thead", "tbody", "tfoot", "tr", "td", "th", "blockquote", "pre", "code", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "sub", "sup", "div", "span", "a", "font", "center", "small", "big"]);
const BLOCKISH = new Set(["div", "center"]);
// form, button, select e textarea non sono qui: come gli altri tag non ammessi si tolgono tenendo il testo
// (le pagine ASP.NET hanno tutto il contenuto dentro <form>)
const DROP = new Set(["script", "style", "head", "title", "meta", "link", "iframe", "object", "embed", "input", "svg", "math", "noscript"]);

/**
 * HTML del portale → DocumentFragment pulito.
 * I numeri di ticket trovati nel testo diventano <a class="rt-ticket" data-ticket="…">.
 * Le immagini incollate sicure (data:image, portali Zucchetti, cid email) diventano <img class="rt-inline-img">.
 */
export function sanitizeHtml(html, doc = document, opts = {}) {
  const src = unescapeIfEscapedHtml(html);
  const source = opts.source || "touch";
  const parsed = new DOMParser().parseFromString(`<body>${src}</body>`, "text/html");
  const frag = doc.createDocumentFragment();
  const walk = (node, parent, inLink) => {
    for (const ch of [...node.childNodes]) {
      if (ch.nodeType === 3) {
        appendLinkified(ch.nodeValue, parent, doc, inLink);
      } else if (ch.nodeType === 1) {
        const tag = ch.tagName.toLowerCase();
        if (DROP.has(tag)) continue;
        if (tag === "img") {
          const alt = (ch.getAttribute("alt") || ch.getAttribute("title") || "").trim();
          const wAttr = parseInt(ch.getAttribute("width") || "", 10);
          const hAttr = parseInt(ch.getAttribute("height") || "", 10);
          if (wAttr === 1 && hAttr === 1) continue;
          const info = pickInlineImageInfo(
            [ch.getAttribute("src"), ch.getAttribute("data-mce-src"), ch.getAttribute("data-src")],
            { source },
          );
          if (info.kind === "spacer") continue;
          if (info.kind === "blocked") {
            const ph = doc.createElement("span");
            ph.className = "rt-img";
            ph.textContent = alt ? `[immagine: ${alt}]` : "[immagine]";
            parent.appendChild(ph);
            continue;
          }
          const img = doc.createElement("img");
          img.className = "rt-inline-img";
          img.setAttribute("decoding", "async");
          if (alt) img.setAttribute("alt", alt);
          if (Number.isFinite(wAttr) && wAttr >= 16 && wAttr <= 1200) img.setAttribute("width", String(wAttr));
          img.dataset.rtKind = info.kind;
          if (info.kind === "data") {
            img.setAttribute("src", info.src);
          } else {
            img.setAttribute("src", BLANK_GIF_SRC);
            img.dataset.rtLoading = "1";
            if (info.path) img.dataset.rtPath = info.path;
            if (info.cid) img.dataset.rtCid = info.cid;
            if (info.cidName) img.dataset.rtCidName = info.cidName;
          }
          parent.appendChild(img);
          continue;
        }
        if (!ALLOWED.has(tag) || (tag === "a" && inLink)) {
          walk(ch, parent, inLink);
          continue;
        }
        const outTag = tag === "font" || tag === "big" || tag === "small" ? "span" : BLOCKISH.has(tag) ? "div" : tag;
        const el = doc.createElement(outTag);
        if (tag === "a") {
          const href = ch.getAttribute("href") || "";
          if (/^(https?:|mailto:)/i.test(href)) {
            el.setAttribute("href", href);
            el.setAttribute("target", "_blank");
            el.setAttribute("rel", "noopener noreferrer");
          }
        }
        if ((tag === "td" || tag === "th") && ch.getAttribute("colspan")) el.setAttribute("colspan", String(parseInt(ch.getAttribute("colspan"), 10) || 1));
        if ((tag === "td" || tag === "th") && ch.getAttribute("rowspan")) el.setAttribute("rowspan", String(parseInt(ch.getAttribute("rowspan"), 10) || 1));
        walk(ch, el, inLink || tag === "a");
        parent.appendChild(el);
      }
    }
  };
  walk(parsed.body, frag, false);
  // paragrafi vuoti in fondo e in testa (frequenti nell'HTML dell'editor) — preserva quelli che contengono immagini
  const isEmpty = (n) => n && n.nodeType === 1 && /^(p|div|br)$/i.test(n.tagName) && !n.textContent.trim() && !n.querySelector("table,li,img");
  while (isEmpty(frag.firstChild)) frag.removeChild(frag.firstChild);
  while (isEmpty(frag.lastChild)) frag.removeChild(frag.lastChild);
  return frag;
}

function appendLinkified(text, parent, doc, inLink) {
  if (inLink) {
    parent.appendChild(doc.createTextNode(text));
    return;
  }
  for (const p of linkifyParts(text)) {
    if (p.t === "text") parent.appendChild(doc.createTextNode(p.v));
    else if (p.t === "url") {
      const a = doc.createElement("a");
      a.href = p.v;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.textContent = p.v;
      parent.appendChild(a);
    } else {
      const a = doc.createElement("a");
      a.href = "#";
      a.className = "rt-ticket";
      a.dataset.ticket = p.id;
      a.title = "Apri il ticket " + p.id;
      a.textContent = p.v;
      parent.appendChild(a);
    }
  }
}

/** Testo semplice → frammento con paragrafi, a capo, link e numeri di ticket cliccabili */
export function textToFragment(text, doc = document, opts = {}) {
  const frag = doc.createDocumentFragment();
  const paras = cleanText(text).split(/\n{2,}/);
  for (const para of paras) {
    if (!para.trim()) continue;
    const p = doc.createElement("p");
    para.split("\n").forEach((line, i) => {
      if (i) p.appendChild(doc.createElement("br"));
      appendLinkified(line, p, doc, false);
    });
    frag.appendChild(p);
  }
  return frag;
}
