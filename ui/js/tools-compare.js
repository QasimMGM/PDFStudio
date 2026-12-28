// PDFStudio — Tools: comparing two PDF files (all on this computer).
//  compareText(pagesA, pagesB, o)    word-by-word differences, page by page
//  textReportHtml(res, names, words) the report as one HTML page
//  compareVisual(pdfA, pdfB, o)      pages drawn and laid over each other: removed = red, added = green
// Page i of the first file is compared with page i of the second.

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// ------------------------------------------------------------------ words
const MARKS = /[\u064B-\u065F\u0670\u06D6-\u06ED\u0640]/g;               // Arabic vowel marks and tatweel
const ALEF = /[\u0622\u0623\u0625\u0671]/g;
/** What two words must have in common to count as the same. */
export function keyOf(w, o = {}) {
  let k = w.normalize("NFC");
  if (o.marks !== false) k = k.replace(MARKS, "");
  if (o.marks !== false) k = k.replace(ALEF, "\u0627").replace(/\u0649/g, "\u064A");
  if (o.nocase !== false) k = k.toLowerCase();
  return k;
}
const wordsOf = (text) => String(text || "").split(/\s+/).filter(Boolean);

/** Myers' difference of two arrays of keys → [[op, i, j]…] with op "=" "-" "+". Gives up (null) when they differ in more than `cap` places. */
function myers(a, b, cap = 4000) {
  const n = a.length, m = b.length, max = Math.min(n + m, cap), off = max + 1;
  const v = new Int32Array(2 * max + 3), trace = [];
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) {
        const ops = []; let px = n, py = m;
        for (let dd = d; dd > 0; dd--) {
          const vv = trace[dd], kk = px - py;
          const prevK = kk === -dd || (kk !== dd && vv[off + kk - 1] < vv[off + kk + 1]) ? kk + 1 : kk - 1;
          const prevX = vv[off + prevK], prevY = prevX - prevK;
          while (px > prevX && py > prevY) { px--; py--; ops.push(["=", px, py]); }
          if (px === prevX) { py--; ops.push(["+", px, py]); } else { px--; ops.push(["-", px, py]); }
        }
        while (px > 0 && py > 0) { px--; py--; ops.push(["=", px, py]); }
        return ops.reverse();
      }
    }
  }
  return null;
}
/** Differences of two texts: [{t: "=" | "-" | "+", w}] (words), with the common beginning and end cut off first. */
export function diffWords(textA, textB, o = {}) {
  const A = wordsOf(textA), B = wordsOf(textB), ka = A.map((w) => keyOf(w, o)), kb = B.map((w) => keyOf(w, o));
  let s = 0; while (s < A.length && s < B.length && ka[s] === kb[s]) s++;
  let ea = A.length, eb = B.length; while (ea > s && eb > s && ka[ea - 1] === kb[eb - 1]) { ea--; eb--; }
  const out = [];
  for (let i = 0; i < s; i++) out.push({ t: "=", w: B[i] });
  const ops = myers(ka.slice(s, ea), kb.slice(s, eb));
  if (ops) for (const [op, i, j] of ops) out.push(op === "=" ? { t: "=", w: B[s + j] } : op === "-" ? { t: "-", w: A[s + i] } : { t: "+", w: B[s + j] });
  else { for (let i = s; i < ea; i++) out.push({ t: "-", w: A[i] }); for (let j = s; j < eb; j++) out.push({ t: "+", w: B[j] }); }
  for (let i = ea; i < A.length; i++) out.push({ t: "=", w: B[eb + i - ea] });
  return out;
}
/** Page by page: {pages: [{n, ops, added, removed, missing?: "a"|"b"}], added, removed, changedPages: [n…]}. */
export function compareText(pagesA, pagesB, o = {}) {
  const n = Math.max(pagesA.length, pagesB.length), pages = [];
  let added = 0, removed = 0;
  for (let i = 0; i < n; i++) {
    const a = pagesA[i], b = pagesB[i], missing = a == null ? "a" : b == null ? "b" : null;
    const ops = diffWords(a || "", b || "", o);
    const ad = ops.filter((x) => x.t === "+").length, rm = ops.filter((x) => x.t === "-").length;
    added += ad; removed += rm;
    pages.push({ n: i + 1, ops, added: ad, removed: rm, missing });
  }
  return { pages, added, removed, changedPages: pages.filter((p) => p.added || p.removed).map((p) => p.n), pagesA: pagesA.length, pagesB: pagesB.length };
}

/** One page of the report: unchanged words plain, removed ones red and struck through, added ones green. */
function pageHtml(p, w) {
  const body = p.ops.length ? p.ops.map((x) => (x.t === "=" ? esc(x.w) : x.t === "-" ? `<del>${esc(x.w)}</del>` : `<ins>${esc(x.w)}</ins>`)).join(" ") : `<span class="mut">${esc(w.empty)}</span>`;
  const tag = p.missing === "a" ? ` <span class="tg">${esc(w.onlyB)}</span>` : p.missing === "b" ? ` <span class="tg">${esc(w.onlyA)}</span>` : "";
  const st = p.added || p.removed ? `<span class="cnt"><ins>+${p.added}</ins> <del>−${p.removed}</del></span>` : `<span class="same">${esc(w.same)}</span>`;
  return `<section${p.added || p.removed ? "" : ' class="eq"'}><h3>${esc(w.page)} ${p.n}${tag} ${st}</h3><p dir="auto">${body}</p></section>`;
}
/** The whole report as an HTML page. names = [a, b]; w = the words of the report (language of the screen); rtl = the screen's direction. */
export function textReportHtml(res, names, w, rtl) {
  const head = `<h1>${esc(w.title)}</h1><div class="meta"><b>${esc(w.first)}:</b> <span dir="auto">${esc(names[0])}</span> (${res.pagesA}) &nbsp; <b>${esc(w.second)}:</b> <span dir="auto">${esc(names[1])}</span> (${res.pagesB})</div>`
    + `<div class="sum">${res.changedPages.length ? `${esc(w.changed)}: ${res.changedPages.length} · <ins>+${res.added}</ins> <del>−${res.removed}</del><br>${esc(w.pages)}: ${res.changedPages.join("، ")}` : esc(w.identical)}</div>`
    + `<div class="key"><del>${esc(w.removedKey)}</del> <ins>${esc(w.addedKey)}</ins></div>`;
  return `<!doctype html><html lang="${rtl ? "ar" : "en"}" dir="${rtl ? "rtl" : "ltr"}"><head><meta charset="utf-8"><title>${esc(w.title)}</title><style>
body{font:16px/1.9 "Segoe UI",Tahoma,Arial,sans-serif;max-width:900px;margin:24px auto;padding:0 16px;color:#222}
h1{font-size:22px}h3{font-size:14px;margin:0 0 4px;color:#555}section{border-top:1px solid #ddd;padding:10px 0}section.eq{opacity:.55}
ins{background:#d6f5dc;color:#0a5c1c;text-decoration:none;padding:0 2px;border-radius:3px}del{background:#fbd9d9;color:#a11;padding:0 2px;border-radius:3px}
.meta,.sum,.key{margin:6px 0}.sum{padding:8px 12px;background:#f3f6f8;border-radius:8px}.mut,.same{color:#888;font-weight:400}.tg{background:#fff3cd;padding:0 6px;border-radius:4px}.cnt{margin-inline-start:8px}
</style></head><body>${head}${res.pages.map((p) => pageHtml(p, w)).join("")}</body></html>`;
}

// ------------------------------------------------------------------ pictures
/** A page drawn on a canvas whose size is w × h (the page is stretched to fit when its shape differs). */
async function drawPage(pdf, n, w, h, scale) {
  const page = await pdf.getPage(n);
  const base = page.getViewport({ scale: 1 }), cv = document.createElement("canvas");
  cv.width = w; cv.height = h;
  const cx = cv.getContext("2d", { willReadFrequently: true });
  cx.fillStyle = "#fff"; cx.fillRect(0, 0, w, h);
  const vp = page.getViewport({ scale: scale });
  const sx = w / vp.width, sy = h / vp.height;
  cx.save(); cx.scale(sx, sy);
  await page.render({ canvasContext: cx, viewport: vp, background: "rgba(255,255,255,1)" }).promise;
  cx.restore();
  return { cv, cx, size: [base.width, base.height] };
}
const SENS = { low: 80, normal: 48, high: 24 };

/**
 * Lays page i of each file over each other. o = {dpi (default 90), sens: "low"|"normal"|"high"}; stop(); onPage(a, b).
 * Returns {pages: [{n, ratio, same: bool, png: Uint8Array|null, w, h, sizeDiffers}], changed: [n…], pagesA, pagesB}.
 * The picture of a page that differs: the page in light grey, what only the first file has in red, what only the second has in green.
 */
export async function compareVisual(pdfA, pdfB, o = {}, env = {}) {
  const dpi = o.dpi || 90, tol = SENS[o.sens] || SENS.normal, scale = dpi / 72;
  const n = Math.max(pdfA.numPages, pdfB.numPages), pages = [];
  for (let i = 1; i <= n; i++) {
    if (env.stop && env.stop()) throw new Error("STOPPED");
    env.onPage && env.onPage(i, n);
    if (i > pdfA.numPages || i > pdfB.numPages) { pages.push({ n: i, ratio: 1, same: false, png: null, missing: i > pdfA.numPages ? "a" : "b" }); continue; }
    const pa = await pdfA.getPage(i), pb = await pdfB.getPage(i);
    const va = pa.getViewport({ scale }), vb = pb.getViewport({ scale: 1 });
    const w = Math.min(2400, Math.ceil(va.width)), h = Math.min(3400, Math.ceil(va.height));
    const A = await drawPage(pdfA, i, w, h, scale), B = await drawPage(pdfB, i, w, h, scale);
    const sizeDiffers = Math.abs(A.size[0] / A.size[1] - B.size[0] / B.size[1]) > 0.01 || Math.abs(A.size[0] - B.size[0]) > 2;
    const da = A.cx.getImageData(0, 0, w, h), db = B.cx.getImageData(0, 0, w, h);
    const lum = (d, p) => d[p] * 0.299 + d[p + 1] * 0.587 + d[p + 2] * 0.114;
    // a pixel is "ink of A only" when it is much darker in A, "ink of B only" when much darker in B
    const mark = new Uint8Array(w * h);                       // 1 removed, 2 added
    let diff = 0;
    for (let p = 0, q = 0; q < w * h; p += 4, q++) {
      const la = lum(da.data, p), lb = lum(db.data, p), dd = lb - la;
      if (dd > tol) { mark[q] = 1; diff++; } else if (dd < -tol) { mark[q] = 2; diff++; }
    }
    const ratio = diff / (w * h), same = diff < 8 && !sizeDiffers;
    let png = null;
    if (!same) {
      const out = A.cx.createImageData(w, h);
      for (let p = 0, q = 0; q < w * h; p += 4, q++) {
        const g = 255 - (255 - (lum(da.data, p) + lum(db.data, p)) / 2) * 0.35;
        let r = g, gg = g, bb = g;
        // widen the marks a little so thin strokes stay visible
        const m = mark[q];
        if (m === 1) { r = 220; gg = 30; bb = 30; } else if (m === 2) { r = 20; gg = 150; bb = 50; }
        out.data[p] = r; out.data[p + 1] = gg; out.data[p + 2] = bb; out.data[p + 3] = 255;
      }
      A.cx.putImageData(out, 0, 0);
      const blob = await new Promise((r) => A.cv.toBlob(r, "image/png"));
      png = new Uint8Array(await blob.arrayBuffer());
    }
    pages.push({ n: i, ratio, same, png, w, h, sizeDiffers, size: A.size });
    A.cv.width = A.cv.height = B.cv.width = B.cv.height = 0;
  }
  return { pages, changed: pages.filter((p) => !p.same).map((p) => p.n), pagesA: pdfA.numPages, pagesB: pdfB.numPages };
}
