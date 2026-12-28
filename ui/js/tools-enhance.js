// PDFStudio — Tools: improving scanned pages (everything runs on this computer, no network).
//
// Only pages that ARE a picture are touched: a page whose area is (almost) all picture(s) and that draws no text.
// Text pages (and scans that already carry a text layer) are left exactly as they are.
//
// The picture of such a page is drawn at its own resolution, changed, and put back as a JPEG in the same page object
// (so bookmarks and links that point at the page keep working). The changes, in this order whatever the screen order:
//   straighten (skew) → background → text → font weight → invert colours
//
// The pixel functions work on plain RGBA arrays, so they can be tested without a browser.

import * as PL from "../vendor/pdf-lib/pdf-lib.esm.min.js";
import { loadDocument, pdfjsLib } from "./viewer.js";

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lumOf = (d, i) => (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;

// ------------------------------------------------------------------ pixel functions (d = RGBA, w × h)

/** Background: lighting is evened out (shadows, yellow paper), then light greys are pushed to white; levels 4–6 also drop specks. */
export function cleanBackground(d, w, h, level, dpi = 300) {
  const L = clamp(Math.round(level), 1, 6);
  const B = Math.max(12, Math.round((dpi / 300) * 32));
  const bw = Math.ceil(w / B), bh = Math.ceil(h / B);
  // the paper colour of every block = the brightest value of each channel in it, widened to the neighbours and smoothed
  let bg = new Float32Array(bw * bh * 3);
  for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
    let r = 0, g = 0, b = 0;
    const y1 = Math.min(h, (by + 1) * B), x1 = Math.min(w, (bx + 1) * B);
    for (let y = by * B; y < y1; y++) for (let x = bx * B, p = (y * w + x) * 4; x < x1; x++, p += 4) {
      if (d[p] > r) r = d[p]; if (d[p + 1] > g) g = d[p + 1]; if (d[p + 2] > b) b = d[p + 2];
    }
    const o = (by * bw + bx) * 3; bg[o] = r; bg[o + 1] = g; bg[o + 2] = b;
  }
  const filt = (src, fn) => {
    const out = new Float32Array(src.length);
    for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) for (let c = 0; c < 3; c++) {
      const vals = [];
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const yy = clamp(by + dy, 0, bh - 1), xx = clamp(bx + dx, 0, bw - 1); vals.push(src[(yy * bw + xx) * 3 + c]);
      }
      out[(by * bw + bx) * 3 + c] = fn(vals);
    }
    return out;
  };
  bg = filt(bg, (v) => Math.max(...v));
  bg = filt(bg, (v) => v.reduce((a, b) => a + b, 0) / v.length);
  const T = [240, 232, 224, 214, 204, 194][L - 1], ramp = 28;
  for (let y = 0; y < h; y++) {
    const by = Math.min(bh - 1, (y / B) | 0);
    for (let x = 0, p = y * w * 4; x < w; x++, p += 4) {
      const o = (by * bw + Math.min(bw - 1, (x / B) | 0)) * 3;
      const r = Math.min(255, (d[p] * 255) / Math.max(bg[o], 120));
      const g = Math.min(255, (d[p + 1] * 255) / Math.max(bg[o + 1], 120));
      const b = Math.min(255, (d[p + 2] * 255) / Math.max(bg[o + 2], 120));
      const Y = (r * 77 + g * 150 + b * 29) / 256, f = clamp((Y - (T - ramp)) / ramp, 0, 1);
      d[p] = r + (255 - r) * f; d[p + 1] = g + (255 - g) * f; d[p + 2] = b + (255 - b) * f;
    }
  }
  if (L >= 4) despeckle(d, w, h, [4, 8, 14][L - 4] * (dpi / 300) ** 2);
}

/** Small dark specks (dust) become white; anything bigger than maxArea pixels (letters, Arabic dots, punctuation) stays. */
export function despeckle(d, w, h, maxArea) {
  const n = w * h, dark = new Uint8Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) dark[i] = lumOf(d, p) < 150 ? 1 : 0;
  const seen = new Uint8Array(n), stack = new Int32Array(Math.min(n, 400000));
  const lim = Math.max(1, Math.round(maxArea));
  for (let s = 0; s < n; s++) {
    if (!dark[s] || seen[s]) continue;
    let sp = 0, area = 0, big = false; const members = [];
    stack[sp++] = s; seen[s] = 1;
    while (sp) {
      const i = stack[--sp]; area++;
      if (!big) { members.push(i); if (area > lim) { big = true; members.length = 0; } }
      const x = i % w, y = (i / w) | 0;
      for (let k = 0; k < 8; k++) {
        const nx = x + (k === 0 || k === 3 || k === 5 ? -1 : k === 2 || k === 4 || k === 7 ? 1 : 0), ny = y + (k < 3 ? -1 : k > 4 ? 1 : 0);
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const j = ny * w + nx;
        if (dark[j] && !seen[j]) { seen[j] = 1; if (sp < stack.length) stack[sp++] = j; }
      }
    }
    if (!big) for (const i of members) { const p = i * 4; d[p] = d[p + 1] = d[p + 2] = 255; }
  }
}

/** Text: dark or faint strokes are made black; the higher the level the lighter the writing that is taken. */
export function darkenText(d, level) {
  const T = [85, 105, 125, 145, 165, 185][clamp(Math.round(level), 1, 6) - 1], T0 = T * 0.6;
  for (let p = 0; p < d.length; p += 4) {
    const Y = lumOf(d, p);
    if (Y >= T || Y === 0) continue;
    const Y2 = Y <= T0 ? 0 : ((Y - T0) * T) / (T - T0), f = Y2 / Y;
    d[p] = d[p] * f; d[p + 1] = d[p + 1] * f; d[p + 2] = d[p + 2] * f;
  }
}

/** Font weight (1–3): dark strokes grow by about one pixel at 300 dpi (level 1 is a half-strength step). */
export function thicken(d, w, h, level, dpi = 300) {
  const L = clamp(Math.round(level), 1, 3), r = Math.max(1, Math.round([1, 1, 2][L - 1] * (dpi / 300))), mix = L === 1 ? 0.5 : 1;
  const tmp = new Uint8ClampedArray(d.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {                    // horizontal minimum
    const p = (y * w + x) * 4;
    for (let c = 0; c < 3; c++) { let m = 255; for (let k = -r; k <= r; k++) { const v = d[(y * w + clamp(x + k, 0, w - 1)) * 4 + c]; if (v < m) m = v; } tmp[p + c] = m; }
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {                    // vertical minimum, then mixed with the original
    const p = (y * w + x) * 4;
    for (let c = 0; c < 3; c++) { let m = 255; for (let k = -r; k <= r; k++) { const v = tmp[(clamp(y + k, 0, h - 1) * w + x) * 4 + c]; if (v < m) m = v; } d[p + c] = d[p + c] * (1 - mix) + m * mix; }
  }
}

export function invertColors(d) { for (let p = 0; p < d.length; p += 4) { d[p] = 255 - d[p]; d[p + 1] = 255 - d[p + 1]; d[p + 2] = 255 - d[p + 2]; } }

/** The angle in degrees (positive = the lines run downwards to the right) at which the text lines are most nearly horizontal. */
export function skewAngle(d, w, h) {
  const k = Math.max(1, Math.round(Math.max(w, h) / 1000)), sw = Math.floor(w / k), sh = Math.floor(h / k);
  const g = new Uint8Array(sw * sh);
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
    let s = 0; for (let j = 0; j < k; j++) for (let i = 0; i < k; i++) s += lumOf(d, ((y * k + j) * w + x * k + i) * 4);
    g[y * sw + x] = (s / (k * k)) | 0;
  }
  // ink = clearly darker than the paper around it (the paper may be shaded or yellow, so no single global threshold)
  const B = 12, bw = Math.ceil(sw / B), bh = Math.ceil(sh / B), mx = new Uint8Array(bw * bh);
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) { const o = ((y / B) | 0) * bw + ((x / B) | 0); if (g[y * sw + x] > mx[o]) mx[o] = g[y * sw + x]; }
  const loc = new Uint8Array(bw * bh);
  for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) { let m = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const v = mx[clamp(by + dy, 0, bh - 1) * bw + clamp(bx + dx, 0, bw - 1)]; if (v > m) m = v; } loc[by * bw + bx] = m; }
  const pts = [];
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) { const v = g[y * sw + x], bgv = loc[((y / B) | 0) * bw + ((x / B) | 0)]; if (bgv - v > 50 && v < bgv * 0.7) pts.push(y * sw + x); }
  if (pts.length < 200) return 0;
  const step = Math.max(1, Math.floor(pts.length / 120000)), xs = [], ys = [];
  for (let i = 0; i < pts.length; i += step) { xs.push(pts[i] % sw); ys.push((pts[i] / sw) | 0); }
  const off = sw + sh, bins = new Uint32Array(2 * off + 4);
  const score = (deg) => {
    const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
    bins.fill(0);
    for (let i = 0; i < xs.length; i++) bins[Math.round(ys[i] * c - xs[i] * s) + off]++;
    let t = 0; for (let i = 0; i < bins.length; i++) t += bins[i] * bins[i];
    return t;
  };
  let bestA = 0, bestS = -1; const s0 = score(0);
  for (let a = -8; a <= 8.001; a += 0.2) { const s = score(a); if (s > bestS) { bestS = s; bestA = a; } }
  for (let a = bestA - 0.2; a <= bestA + 0.2001; a += 0.04) { const s = score(a); if (s > bestS) { bestS = s; bestA = a; } }
  if (Math.abs(bestA) < 0.15 || bestS < s0 * 1.03) return 0;
  return bestA;
}

// ------------------------------------------------------------------ pages

/** The changes on one drawn page. o = {text, bg, weight, deskew, invert} (levels, 0 = off). Returns the canvas to encode. */
export function enhanceCanvas(cv, o, dpi) {
  let c = cv;
  if (o.deskew) {
    const cx = c.getContext("2d", { willReadFrequently: true });
    const id = cx.getImageData(0, 0, c.width, c.height), a = skewAngle(id.data, c.width, c.height);
    if (a) {
      const out = document.createElement("canvas"); out.width = c.width; out.height = c.height;
      const ox = out.getContext("2d"); ox.fillStyle = "#fff"; ox.fillRect(0, 0, out.width, out.height);
      ox.translate(out.width / 2, out.height / 2); ox.rotate((-a * Math.PI) / 180); ox.drawImage(c, -c.width / 2, -c.height / 2);
      c = out;
    }
  }
  if (o.bg || o.text || o.weight || o.invert) {
    const cx = c.getContext("2d", { willReadFrequently: true }), id = cx.getImageData(0, 0, c.width, c.height);
    if (o.bg) cleanBackground(id.data, c.width, c.height, o.bg, dpi);
    if (o.text) darkenText(id.data, o.text);
    if (o.weight) thicken(id.data, c.width, c.height, o.weight, dpi);
    if (o.invert) invertColors(id.data);
    cx.putImageData(id, 0, 0);
  }
  return c;
}

const toBlob = (cv, type, q) => new Promise((r) => cv.toBlob(r, type, q));
const mulM = (a, b) => pdfjsLib.Util.transform(a, b);

/** {dpi} when the page is only picture(s) and draws no text, otherwise null. */
async function imageOnly(page, ignoreText = false) {
  const OPS = pdfjsLib.OPS, vp = page.getViewport({ scale: 1 }), ol = await page.getOperatorList();
  const text = new Set([OPS.showText, OPS.showSpacedText, OPS.nextLineShowText, OPS.nextLineSetSpacingShowText]);
  let ctm = vp.transform.slice(), area = 0, dpi = 0; const stack = [];
  for (let i = 0; i < ol.fnArray.length; i++) {
    const fn = ol.fnArray[i], a = ol.argsArray[i];
    if (!ignoreText && text.has(fn)) return null;
    if (fn === OPS.save) stack.push(ctm.slice());
    else if (fn === OPS.restore) ctm = stack.pop() || ctm;
    else if (fn === OPS.transform) ctm = mulM(ctm, a);
    else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject || fn === OPS.paintImageMaskXObject) {
      let px = 0;
      try {
        let img = a[0];
        if (fn === OPS.paintImageXObject) { const store = String(a[0]).startsWith("g_") ? page.commonObjs : page.objs; img = await new Promise((res) => { store.get(a[0], res); setTimeout(() => res(null), 5000); }); }
        px = (img && img.width) || 0;
      } catch { px = 0; }
      const det = Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]);
      area += det;
      const placedW = Math.hypot(ctm[0], ctm[1]);
      if (px && placedW) dpi = Math.max(dpi, (px / placedW) * 72);
    }
  }
  if (area / (vp.width * vp.height) < 0.8) return null;
  return { dpi: dpi || 200 };
}

/** Which pages are pictures (true) — for the "n of m pages will be processed" note. */
/** Is the page covered by a picture (a scan), whether or not it also has text (e.g. read by OCR)? {dpi} or null. */
export const coveredByPicture = (page) => imageOnly(page, true);
export async function scanImagePages(bytes, stop) {
  const pdf = await loadDocument(bytes.slice()).promise, out = [];
  try {
    for (let n = 1; n <= pdf.numPages; n++) {
      if (stop && stop()) throw new Error("STOPPED");
      const page = await pdf.getPage(n);
      out.push(!!(await imageOnly(page))); page.cleanup();
    }
  } finally { try { await pdf.destroy(); } catch { /* ignore */ } }
  return out;
}

/** The file with its picture pages improved; the same bytes when there was nothing to do. */
export async function enhanceDoc(bytes, o, hooks = {}) {
  if (!(o && (o.text || o.bg || o.weight || o.deskew || o.invert))) return bytes;
  const pdf = await loadDocument(bytes.slice()).promise;
  let doc = null, changed = 0;
  try {
    const N = pdf.numPages;
    for (let n = 1; n <= N; n++) {
      if (hooks.stop && hooks.stop()) throw new Error("STOPPED");
      const page = await pdf.getPage(n);
      const info = await imageOnly(page);
      if (info) {
        const v0 = page.getViewport({ scale: 1 });
        const dpi = clamp(info.dpi, 72, 600), k = Math.min(dpi / 72, 5200 / Math.max(v0.width, v0.height));
        const vp = page.getViewport({ scale: k });
        const cv = document.createElement("canvas"); cv.width = Math.ceil(vp.width); cv.height = Math.ceil(vp.height);
        const cx = cv.getContext("2d", { willReadFrequently: true }); cx.fillStyle = "#fff"; cx.fillRect(0, 0, cv.width, cv.height);
        await page.render({ canvasContext: cx, viewport: vp, background: "#ffffff" }).promise;
        const out = enhanceCanvas(cv, o, k * 72);
        const jpg = new Uint8Array(await (await toBlob(out, "image/jpeg", 0.9)).arrayBuffer());
        cv.width = cv.height = 0; if (out !== cv) out.width = out.height = 0;
        if (!doc) doc = await PL.PDFDocument.load(bytes, { updateMetadata: false });
        const pg = doc.getPage(n - 1), img = await doc.embedJpg(jpg), ctx = doc.context, N_ = PL.PDFName.of;
        const W = v0.width, H = v0.height;
        pg.node.set(N_("Resources"), ctx.obj({ XObject: { EnhIm: img.ref } }));
        pg.node.set(N_("Contents"), ctx.register(ctx.flateStream(new TextEncoder().encode(`q ${W} 0 0 ${H} 0 0 cm /EnhIm Do Q\n`))));
        pg.setMediaBox(0, 0, W, H);
        for (const key of ["CropBox", "TrimBox", "BleedBox", "ArtBox", "Annots", "Rotate"]) pg.node.delete(N_(key));
        changed++;
      }
      page.cleanup();
      if (hooks.onPage) hooks.onPage(n, N);
      if (n % 2 === 0) await new Promise((r) => setTimeout(r, 0));
    }
  } finally { try { await pdf.destroy(); } catch { /* ignore */ } }
  return changed ? doc.save() : bytes;
}
