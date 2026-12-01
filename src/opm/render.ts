import { Marked } from "marked";
import markedFootnote from "marked-footnote";

/** Output modes the preview renders. */
export const PREVIEW_MODES = ["web", "print", "markdown", "chunk", "typst", "latex"] as const;
export type PreviewMode = (typeof PREVIEW_MODES)[number];
export const isPreviewMode = (m: unknown): m is PreviewMode =>
  PREVIEW_MODES.includes(m as PreviewMode);

/**
 * Turn opm's output into the page the preview frame shows: web output as is,
 * print output paginated by Paged.js, Markdown rendered to HTML. Every page
 * keeps its scroll position across refreshes and tells the panel when it is
 * ready (`oddityPreview` messages).
 */
export function previewPage(mode: PreviewMode, output: string, pagedJs: string): string {
  switch (mode) {
    case "print":
      return inject(output, PAGED_BOOT + `<script src="${pagedJs}" onerror="parent.postMessage({oddityPreview:'error',message:'Paged.js could not be loaded'},'*')"></script>` + themeScript("light"));
    case "markdown":
      return inject(
        `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${MARKDOWN_CSS}</style></head><body>${markdown.parse(output)}</body></html>`,
        SCROLL_KEEPER + READY + THEME
      );
    default:
      return inject(output, SCROLL_KEEPER + READY + THEME);
  }
}

/**
 * A page of a chunk run, on its way to the preview frame: keeps its scroll
 * position and tells the panel which page is showing, so a refresh reloads
 * that page instead of going back to the first.
 */
export function chunkPage(html: string): string {
  return inject(html, SCROLL_KEEPER + READY + THEME);
}

/**
 * Typst's pages, one SVG each, as sheets. `v` busts the cache: the files keep
 * their names from one compile to the next.
 */
export function typstPage(pages: string[], v: number): string {
  const imgs = pages
    .map((p, i) => `<img class="sheet" src="${encodeURI(p)}?v=${v}" alt="Page ${i + 1}">`)
    .join("");
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${TYPST_CSS}</style></head><body>${imgs}
<script>${SCROLL_FN}
(function () {
  var imgs = Array.prototype.slice.call(document.images), left = imgs.length, failed = false;
  function one(e) {
    if (e && e.type === 'error') failed = true;
    if (--left > 0) return;
    window.__oddityScroll.restore();
    parent.postMessage(failed
      ? { oddityPreview: 'error', message: 'A page could not be loaded' }
      : { oddityPreview: 'done', pages: imgs.length }, '*');
  }
  if (!left) { left = 1; one(); }
  imgs.forEach(function (img) {
    if (img.complete) one();
    else { img.addEventListener('load', one); img.addEventListener('error', one); }
  });
})();
</script>${SHEET_VIEW}</body></html>`;
}

/**
 * The PDF the LaTeX engine compiled, drawn page by page with pdf.js (`pdfjs`: the
 * folder the preview server serves it from), as sheets like Typst's. `v`
 * busts the cache: the file keeps its name from one compile to the next.
 */
export function latexPage(pdf: string, v: number, pdfjs: string): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${TYPST_CSS}</style></head><body>
<script>${SCROLL_FN}</script>
<script type="module">
const fail = (e) => parent.postMessage({ oddityPreview: 'error', message: 'The PDF could not be shown: ' + (e && e.message || e) }, '*');
try {
  const pdfjs = await import(${JSON.stringify(pdfjs + "/pdf.min.mjs")});
  pdfjs.GlobalWorkerOptions.workerSrc = ${JSON.stringify(pdfjs + "/pdf.worker.min.mjs")};
  const doc = await pdfjs.getDocument(${JSON.stringify(encodeURI(pdf) + "?v=" + v)}).promise;
  const ratio = window.devicePixelRatio || 1;
  const sheets = new Map();
  // Pages near the viewport are drawn at the zoom (at most 4 device pixels per
  // CSS pixel), the others at 100 %: a long document at 400 % would fill memory
  const want = (s) => s.near ? Math.min(4, ratio * Math.max(1, window.__oddityZoom ? window.__oddityZoom() : 1)) : ratio;
  async function draw(s, scale) {
    if (s.scale === scale) return;
    s.scale = scale;
    if (s.task) s.task.cancel();
    // Draw off screen, then copy: resizing the canvas would blank it meanwhile
    const off = document.createElement('canvas');
    off.width = Math.floor(s.view.width * scale);
    off.height = Math.floor(s.view.height * scale);
    const task = s.task = s.page.render({ canvasContext: off.getContext('2d'), viewport: s.view, transform: scale === 1 ? null : [scale, 0, 0, scale, 0, 0] });
    try {
      await task.promise;
    } catch (e) {
      if (e && e.name === 'RenderingCancelledException') return;
      throw e;
    }
    s.task = null;
    s.canvas.width = off.width;
    s.canvas.height = off.height;
    s.canvas.getContext('2d').drawImage(off, 0, 0);
  }
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    // CSS pixels at 96 dpi, as the browser shows a PDF at 100 %
    const view = page.getViewport({ scale: 96 / 72 });
    const canvas = document.createElement('canvas');
    canvas.className = 'sheet';
    canvas.style.width = view.width + 'px';
    canvas.style.aspectRatio = view.width + ' / ' + view.height;
    canvas.setAttribute('aria-label', 'Page ' + n);
    document.body.appendChild(canvas);
    const s = { page, view, canvas, scale: 0, near: false, task: null };
    sheets.set(canvas, s);
    await draw(s, ratio);
  }
  const redraw = (s) => draw(s, want(s)).catch(fail);
  const seen = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const s = sheets.get(e.target);
      s.near = e.isIntersecting;
      redraw(s);
    }
  }, { root: document, rootMargin: '100% 0px' });
  sheets.forEach((s) => seen.observe(s.canvas));
  let timer;
  window.__oddityRedraw = () => {
    clearTimeout(timer);
    timer = setTimeout(() => sheets.forEach(redraw), 200);
  };
  window.__oddityScroll.restore();
  parent.postMessage({ oddityPreview: 'done', pages: doc.numPages }, '*');
} catch (e) {
  fail(e);
}
</script>${SHEET_VIEW}</body></html>`;
}

/**
 * The LaTeX source, when there is no LaTeX engine to typeset it, with opm's
 * note on what to install (`missing`).
 */
export function latexSourcePage(source: string, missing: string): string {
  const escaped = escapeHtml(source);
  return inject(
    `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${LATEX_SOURCE_CSS}</style></head><body>` +
      `<p class="note">The preview shows the LaTeX source. ${escapeHtml(missing)} ` +
      `If it is installed in a folder VS Code does not search, point the <code>oddity.opm.latex</code> setting at it. ` +
      `Then restart opm to see the typeset pages.</p><pre>${escaped}</pre></body></html>`,
    SCROLL_KEEPER + READY + THEME
  );
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`);
}

const markdown = new Marked().use(markedFootnote());

/** Put scripts at the end of the body (or document). */
function inject(html: string, scripts: string): string {
  if (/<\/body\s*>/i.test(html)) {
    return html.replace(/<\/body\s*>(?![\s\S]*<\/body\s*>)/i, scripts + "</body>");
  }
  if (/<\/html\s*>/i.test(html)) {
    return html.replace(/<\/html\s*>/i, scripts + "</html>");
  }
  return html + scripts;
}

/**
 * Remember each page's scroll position in sessionStorage (the frame's origin
 * is the preview server, so it survives the reload) and restore it after a
 * refresh.
 */
const SCROLL_FN = /* js */ `
window.__oddityScroll = {
  restore: function () {
    var key = 'oddity-scroll:' + location.pathname;
    try {
      var y = +sessionStorage.getItem(key) || 0;
      if (y) window.scrollTo(0, y);
    } catch (e) {}
    var t;
    window.addEventListener('scroll', function () {
      clearTimeout(t);
      t = setTimeout(function () {
        try { sessionStorage.setItem(key, String(window.scrollY)); } catch (e) {}
      }, 100);
    }, { passive: true });
  }
};
`;

const SCROLL_KEEPER = `<script>${SCROLL_FN}window.__oddityScroll.restore();</script>`;
const READY = `<script>parent.postMessage({oddityPreview:'done',path:location.pathname},'*');</script>`;

/**
 * The preview's color theme, driven by the panel's Theme menu ("dark" or
 * "light"). Sets `data-oddity-theme` and `color-scheme` on the root element,
 * so ODD stylesheets can key on them and the UA chrome (scrollbars, form
 * controls, canvas) follows. It also rewrites `prefers-color-scheme` media
 * rules of same-origin stylesheets to match the chosen theme: in a webview
 * iframe that media feature follows the OS, not VS Code, which is why the
 * preview could not be switched before. The choice persists in
 * sessionStorage (same origin as the scroll keeper), so it survives
 * refreshes; with nothing stored, the page asks the panel. With `fixed`, the
 * page keeps that theme and ignores the menu (print output is for paper).
 */
const themeScript = (fixed?: "light") => `<script>
(function () {
  var KEY = "oddity-theme";
  var FIXED = ${JSON.stringify(fixed ?? null)};
  var originals = new WeakMap();
  function rewriteList(list, owner, theme) {
    for (var i = 0; i < list.length; i++) {
      var r = list[i];
      if (!(r instanceof CSSMediaRule)) continue;
      var cond = originals.get(r) || r.conditionText || r.media.mediaText || "";
      var m = /prefers-color-scheme:\\s*(dark|light)/i.exec(cond);
      if (m) {
        if (!originals.has(r)) originals.set(r, cond);
        var active = (m[1].toLowerCase() === "dark") === (theme === "dark");
        var rest = cond.replace(/\\(\\s*prefers-color-scheme:\\s*(dark|light)\\s*\\)/i, "")
          .replace(/^\\s*and\\s+|\\s+and\\s*$/i, "").replace(/^[,\\s]+|[,\\s]+$/g, "").trim();
        var want = active ? (rest || "all") : "not all";
        if ((r.conditionText || "") !== want) {
          var set = false;
          try { r.conditionText = want; set = r.conditionText === want; } catch (e) {}
          if (!set && owner && owner.deleteRule) {
            try {
              var inner = "";
              for (var j = 0; j < r.cssRules.length; j++) inner += r.cssRules[j].cssText + "\\n";
              owner.deleteRule(i);
              owner.insertRule("@media " + want + "{" + inner + "}", i);
              originals.set(list[i], cond);
              i--;
            } catch (e) {}
          }
        }
      }
      if (r.cssRules) rewriteList(r.cssRules, r, theme);
    }
  }
  function rewriteAll(theme) {
    for (var i = 0; i < document.styleSheets.length; i++) {
      try { rewriteList(document.styleSheets[i].cssRules, document.styleSheets[i], theme); } catch (e) {}
    }
  }
  function current() { return document.documentElement.getAttribute("data-oddity-theme"); }
  function apply(t) {
    if (t !== "dark" && t !== "light") return;
    var root = document.documentElement;
    root.setAttribute("data-oddity-theme", t);
    root.style.colorScheme = t;
    try { sessionStorage.setItem(KEY, t); } catch (e) {}
    rewriteAll(t);
  }
  window.addEventListener("message", function (e) {
    if (FIXED) return;
    if (e.data && (e.data.oddityTheme === "dark" || e.data.oddityTheme === "light")) apply(e.data.oddityTheme);
  });
  // Stylesheets added later (Paged.js rebuilds the DOM, links load async)
  new MutationObserver(function () {
    var t = current();
    if (t) rewriteAll(t);
  }).observe(document.documentElement, { childList: true, subtree: true });
  var stored = null;
  try { stored = sessionStorage.getItem(KEY); } catch (e) {}
  if (FIXED) apply(FIXED);
  else if (stored === "dark" || stored === "light") apply(stored);
  else parent.postMessage({ oddityThemeRequest: true }, "*");
  window.addEventListener("load", function () { var t = current(); if (t) rewriteAll(t); });
})();
</script>
<style>
  html[data-oddity-theme="dark"] { background: #1e1e1e; }
  html[data-oddity-theme="light"] { background: #fff; }
</style>`;
const THEME = themeScript();

/** Sheet look for the paginated print preview, from OPM Studio. */
const PAGED_CSS = /* css */ `
@media screen {
  html, body { margin: 0 !important; max-width: none !important; padding: 0 !important; background: #efece4 !important; }
  .pagedjs_pages { display: flex !important; flex-direction: column !important; align-items: center !important; width: 100% !important; margin: 0 auto !important; }
  .pagedjs_page {
    background: #fff !important;
    box-shadow: 0 1px 2px rgba(31,29,26,.10), 0 4px 10px rgba(31,29,26,.08), 0 12px 28px rgba(31,29,26,.10) !important;
    border-radius: 2px; margin: 12mm 0 0 !important; flex-shrink: 0 !important; flex-grow: 0 !important;
  }
  .pagedjs_page:last-of-type { margin-bottom: 12mm !important; }
  .pagedjs_first_page { margin-left: 0 !important; }
}
`;

/**
 * Paged.js setup. The sheet CSS goes in after pagination because Paged.js
 * rebuilds the DOM and drops screen rules while it works.
 */
const PAGED_BOOT = `<script>${SCROLL_FN}
window.PagedConfig = {
  auto: true,
  after: function (flow) {
    var s = document.createElement('style');
    s.textContent = ${JSON.stringify(PAGED_CSS)};
    document.head.appendChild(s);
    window.__oddityScroll.restore();
    parent.postMessage({ oddityPreview: 'done', pages: flow && flow.total }, '*');
  }
};
</script>`;

/** The sheet look of the print preview, for Typst's pages. */
const TYPST_CSS = /* css */ `
/* No background of its own: the panel's, VS Code's editor background, shows
   through. "light dark" matches the panel's color scheme, else the browser
   paints the frame opaque. */
:root { color-scheme: light dark; }
html, body { margin: 0; padding: 0; background: transparent; }
body { display: flex; flex-direction: column; align-items: center; padding: 12mm 12px; gap: 12mm; box-sizing: border-box; }
.sheet {
  display: block; max-width: 100%; height: auto; background: #fff; border-radius: 2px;
  box-shadow: 0 0 0 1px rgba(0,0,0,.08), 0 1px 2px rgba(0,0,0,.18), 0 4px 10px rgba(0,0,0,.14), 0 12px 28px rgba(0,0,0,.16);
}
/* Spreads: odd pages on the right, even on the left, meeting at the spine */
html[data-oddity-layout=spread] body {
  display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 3px; row-gap: 12mm; align-items: start;
}
html[data-oddity-layout=spread] .sheet:nth-of-type(odd) { justify-self: start; }
html[data-oddity-layout=spread] .sheet:nth-of-type(even) { justify-self: end; }
html[data-oddity-layout=spread] .sheet:first-of-type { grid-column: 2; }
/* Zoomed: natural size times the zoom, scrolling sideways when wider than the panel */
html[data-oddity-zoomed] body { width: max-content; min-width: 100%; }
html[data-oddity-zoomed] .sheet { max-width: none; zoom: var(--oddity-zoom); }
html[data-oddity-zoomed][data-oddity-layout=spread] body { grid-template-columns: repeat(2, max-content); justify-content: center; }
`;

/**
 * Layout and zoom of the sheets. Layout: a single column, or book-style
 * spreads (page 1 alone on the right, then 2–3, 4–5…). Zoom: "fit" (natural
 * size, shrunk to the width of the panel) or a factor. The panel sets both
 * with the `layout` and `zoom` query parameters when it loads the frame, and
 * with `oddityLayout` and `oddityZoom` ("in", "out", "fit") messages, which
 * need no reload; Ctrl+wheel (and pinching a trackpad) zooms too. The frame
 * reports each new zoom with an `oddityZoomed` message.
 */
const SHEET_VIEW = `<script>
(function () {
  var root = document.documentElement, zoom = "fit";
  var STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];
  function layout(l) {
    if (l === "spread" || l === "single") root.setAttribute("data-oddity-layout", l);
  }
  /** The scale the sheets show at: with "fit", the first one's. */
  function scale() {
    if (zoom !== "fit") return zoom;
    var s = document.querySelector(".sheet");
    var natural = s && (s.naturalWidth || parseFloat(s.style.width));
    return natural ? s.getBoundingClientRect().width / natural : 1;
  }
  function apply(z, report) {
    if (z !== "fit") {
      z = Number(z);
      if (!(z > 0)) return;
      z = Math.min(4, Math.max(0.25, Math.round(z * 100) / 100));
    }
    if (z === zoom) return;
    // Keep the same part of the document in view
    var se = document.scrollingElement;
    var fx = se.scrollWidth ? (se.scrollLeft + se.clientWidth / 2) / se.scrollWidth : 0;
    var fy = se.scrollHeight ? se.scrollTop / se.scrollHeight : 0;
    zoom = z;
    if (z === "fit") {
      root.removeAttribute("data-oddity-zoomed");
      root.style.removeProperty("--oddity-zoom");
    } else {
      root.setAttribute("data-oddity-zoomed", "");
      root.style.setProperty("--oddity-zoom", String(z));
    }
    se.scrollLeft = fx * se.scrollWidth - se.clientWidth / 2;
    se.scrollTop = fy * se.scrollHeight;
    if (window.__oddityRedraw) window.__oddityRedraw();
    if (report) parent.postMessage({ oddityZoomed: z }, "*");
  }
  function step(up) {
    var c = scale(), i;
    if (up) {
      for (i = 0; i < STEPS.length - 1 && STEPS[i] <= c + 0.005; i++);
    } else {
      for (i = STEPS.length - 1; i > 0 && STEPS[i] >= c - 0.005; i--);
    }
    apply(STEPS[i], true);
  }
  /** For the LaTeX pages: the resolution to draw at. */
  window.__oddityZoom = function () { return zoom === "fit" ? 1 : zoom; };
  var q = new URLSearchParams(location.search);
  layout(q.get("layout"));
  if (q.get("zoom")) apply(q.get("zoom"), false);
  window.addEventListener("message", function (e) {
    var d = e.data;
    if (!d) return;
    if (d.oddityLayout) layout(d.oddityLayout);
    if (d.oddityZoom === "in" || d.oddityZoom === "out") step(d.oddityZoom === "in");
    else if (d.oddityZoom === "fit") apply("fit", true);
  });
  window.addEventListener("wheel", function (e) {
    if (!e.ctrlKey) return;
    e.preventDefault();
    apply(scale() * Math.exp(-e.deltaY * 0.01), true);
  }, { passive: false });
})();
</script>`;

const LATEX_SOURCE_CSS =
  "body{margin:0;padding:1rem;color:#222;background:#fff;font:13px/1.5 system-ui,sans-serif}.note{margin:0 0 1rem;padding:.5rem .75rem;border-left:3px solid #c90;background:#fbf6e9}pre{margin:0;font:12px/1.45 ui-monospace,monospace;white-space:pre-wrap}" +
  "html[data-oddity-theme=dark] body{color:#d4d4d4;background:#1e1e1e}html[data-oddity-theme=dark] .note{background:#2d2a20;border-left-color:#a80}";

const MARKDOWN_CSS =
  "body{font:15px/1.6 system-ui,sans-serif;max-width:46rem;margin:1.5rem auto;padding:0 1rem;color:#222;background:#fff}pre,code{font-family:ui-monospace,monospace;background:#f3f3f0}pre{padding:.75rem;overflow:auto}blockquote{margin-left:0;padding-left:1rem;border-left:3px solid #ccc;color:#555}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:.25rem .5rem}img{max-width:100%}.footnotes{margin-top:2rem;border-top:1px solid #ccc;font-size:.9em}.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)}" +
  "html[data-oddity-theme=dark] body{color:#d4d4d4;background:#1e1e1e}html[data-oddity-theme=dark] pre,html[data-oddity-theme=dark] code{background:#2d2d2d}html[data-oddity-theme=dark] blockquote{border-left-color:#555;color:#a8a8a8}html[data-oddity-theme=dark] td,html[data-oddity-theme=dark] th{border-color:#555}html[data-oddity-theme=dark] .footnotes{border-top-color:#555}";
