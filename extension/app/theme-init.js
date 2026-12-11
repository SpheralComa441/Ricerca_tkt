// Applica tema e dimensione testo salvati prima del primo render (nessun flash, conforme CSP MV3).
try {
  const t = localStorage.getItem("ricerca_tkt_theme");
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
  const fs = localStorage.getItem("ricerca_tkt_fontsize");
  if (fs === "normal" || fs === "large" || fs === "xlarge") document.documentElement.dataset.fontSize = fs;
} catch {}
