// PDFStudio — Tools: improving scanned pages (everything runs on this computer, no network).
//
// Only pages that ARE a picture are touched: a page whose area is (almost) all picture(s) and that draws no text.
// Text pages (and scans that already carry a text layer) are left exactly as they are.
//
// The picture of such a page is drawn at its own resolution, changed, and put back as a JPEG in the same page object
// (so bookmarks and links that point at the page keep working). The changes, in this order whatever the screen order:
//   (smart improve by the neural network, tools-ai.js) → straighten (skew) → background → text → font weight → invert colours
//
// The pixel functions work on plain RGBA arrays, so they can be tested without a browser.

import * as PL from "../vendor/pdf-lib/pdf-lib.esm.min.js";
import { loadDocument, pdfjsLib } from "./viewer.js";
import { startAi, sharedAi, cleanPage } from "./tools-ai.js";

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lumOf = (d, i) => (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;

// ------------------------------------------------------------------ pixel functions (d = RGBA, w × h)

/**
 * Background: lighting is evened out (shadows, yellow paper), then light greys are pushed to white; levels 4–6 also drop specks.
 * - the paper colour of each block ignores thin bright strokes (white lettering on a band) and is smoothed over a wide area, so no blocks show;
 * - a place is never brightened by more than about 18% over the paper near it, so coloured bands stay coloured;
 * - thin strokes darker than their surroundings (pale writing, faint stamps) are not pushed to white; the higher the level, the
 *   fainter the stroke that is no longer protected.
 */
export function cleanBackground(d, w, h, level, dpi = 300) {
  const L = clamp(Math.round(level), 0, 6);                                  // 0 = only the lighting is evened out and near-white becomes white
  const B = Math.max(12, Math.round((dpi / 300) * 32));
  const bw = Math.ceil(w / B), bh = Math.ceil(h / B), nb = bw * bh;
  const plane = [new Uint8Array(nb), new Uint8Array(nb), new Uint8Array(nb)];
  for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {          // the brightest value of each channel in the block
    let r = 0, g = 0, b = 0;
    const y1 = Math.min(h, (by + 1) * B), x1 = Math.min(w, (bx + 1) * B);
    for (let y = by * B; y < y1; y++) for (let x = bx * B, p = (y * w + x) * 4; x < x1; x++, p += 4) {
      if (d[p] > r) r = d[p]; if (d[p + 1] > g) g = d[p + 1]; if (d[p + 2] > b) b = d[p + 2];
    }
    const o = by * bw + bx; plane[0][o] = r; plane[1][o] = g; plane[2][o] = b;
  }
  const R = Math.max(2, Math.round((300 * dpi) / 200 / B));
  const bg = new Float32Array(nb * 3), opens = [];
  for (let c = 0; c < 3; c++) opens.push(windowFilter(windowFilter(plane[c], bw, bh, 1, false), bw, bh, 1, true));   // thin bright strokes vanish
  // a coloured band or picture has sharp edges; shading and yellowing change smoothly. Only near sharp edges is the lift limited.
  const lo = windowFilter(opens[1], bw, bh, 1, false), hi = windowFilter(opens[1], bw, bh, 1, true), sharp = new Uint8Array(nb);
  for (let i = 0; i < nb; i++) sharp[i] = hi[i] - lo[i] > 35 ? 1 : 0;
  const sharpNear = windowFilter(sharp, bw, bh, R, true);
  for (let c = 0; c < 3; c++) {
    const open = opens[c], near = windowFilter(open, bw, bh, R, true);                       // the paper around
    for (let i = 0; i < nb; i++) bg[i * 3 + c] = sharpNear[i] ? Math.max(open[i], near[i] * 0.85) : open[i];
  }
  const mean = (src) => {
    const out = new Float32Array(src.length);
    for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) for (let c = 0; c < 3; c++) {
      let t = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) t += src[(clamp(by + dy, 0, bh - 1) * bw + clamp(bx + dx, 0, bw - 1)) * 3 + c];
      out[(by * bw + bx) * 3 + c] = t / 9;
    }
    return out;
  };
  const sm = mean(mean(bg));
  for (let y = 0; y < h; y++) {                                              // even out the lighting
    const by = Math.min(bh - 1, (y / B) | 0);
    for (let x = 0, p = y * w * 4; x < w; x++, p += 4) {
      const o = (by * bw + Math.min(bw - 1, (x / B) | 0)) * 3;
      d[p] = Math.min(255, (d[p] * 255) / Math.max(sm[o], 120));
      d[p + 1] = Math.min(255, (d[p + 1] * 255) / Math.max(sm[o + 1], 120));
      d[p + 2] = Math.min(255, (d[p + 2] * 255) / Math.max(sm[o + 2], 120));
    }
  }
  // light greys to white, but not over thin strokes
  const n = w * h, g = new Uint8Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) g[i] = lumOf(d, p);
  const rs = Math.max(4, Math.round((10 * dpi) / 200)), closed = strokeRef(g, w, h, rs);
  const T = [252, 240, 232, 224, 214, 204, 194][L], ramp = L ? 28 : 14, pc = [4, 8, 11, 14, 18, 22, 26][L];
  const gs = boxMean(g, w, h, Math.max(2, Math.round((3 * dpi) / 200)));      // on flat places the decision uses the local mean, so grain does not make a dither
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    let f = clamp(((closed[i] - g[i] <= 10 ? gs[i] : g[i]) - (T - ramp)) / ramp, 0, 1);
    if (f === 0) continue;
    f *= 1 - clamp((closed[i] - g[i] - pc) / 6, 0, 1);
    d[p] += (255 - d[p]) * f; d[p + 1] += (255 - d[p + 1]) * f; d[p + 2] += (255 - d[p + 2]) * f;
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

/** Mean of a grey plane over a (2r+1) square window. */
function boxMean(src, w, h, r) {
  const W1 = w + 1, I = new Float64Array(W1 * (h + 1)), out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) { let row = 0; for (let x = 0; x < w; x++) { row += src[y * w + x]; I[(y + 1) * W1 + x + 1] = I[y * W1 + x + 1] + row; } }
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
      out[y * w + x] = (I[y1 * W1 + x1] - I[y0 * W1 + x1] - I[y1 * W1 + x0] + I[y0 * W1 + x0]) / ((x1 - x0) * (y1 - y0));
    }
  }
  return out;
}

/**
 * The grey level each place would have without thin DARK strokes (ref − grey is large on writing).
 * Light lettering on a darker band must not count as paper next to which the band looks like writing, so before the closing the
 * picture is clipped to the typical level of its surroundings (the middle value of 8-pixel cells, smoothed): the lettering then
 * disappears into the band, while on white paper the clip changes nothing.
 */
function strokeRef(g, w, h, r) {
  const C = 8, cw = Math.ceil(w / C), ch = Math.ceil(h / C), med = new Uint8Array(cw * ch), buf = new Uint8Array(C * C);
  for (let cy = 0; cy < ch; cy++) for (let cx = 0; cx < cw; cx++) {
    let k = 0; const y1 = Math.min(h, (cy + 1) * C), x1 = Math.min(w, (cx + 1) * C);
    for (let y = cy * C; y < y1; y++) for (let x = cx * C; x < x1; x++) buf[k++] = g[y * w + x];
    const part = buf.subarray(0, k); part.sort(); med[cy * cw + cx] = part[k >> 1];
  }
  const gr = boxMean(med, cw, ch, 2), clip = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) { const o = ((y / C) | 0) * cw; for (let x = 0, i = y * w; x < w; x++, i++) { const lim = gr[o + ((x / C) | 0)] + 6; clip[i] = g[i] > lim ? lim : g[i]; } }
  return windowFilter(windowFilter(clip, w, h, r, true), w, h, r, false);
}

/** Square-window maximum (or minimum) of a grey plane, two passes (rows, then columns). */
function windowFilter(src, w, h, r, max) {
  const tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) {
      let m = max ? 0 : 255; const x0 = Math.max(0, x - r), x1 = Math.min(w - 1, x + r);
      for (let k = x0; k <= x1; k++) { const v = src[o + k]; if (max ? v > m : v < m) m = v; }
      tmp[o + x] = m;
    }
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      let m = max ? 0 : 255; const y0 = Math.max(0, y - r), y1 = Math.min(h - 1, y + r);
      for (let k = y0; k <= y1; k++) { const v = tmp[k * w + x]; if (max ? v > m : v < m) m = v; }
      out[y * w + x] = m;
    }
  }
  return out;
}

/**
 * Text: thin strokes that are darker than the paper right around them are made black, in proportion to how much darker they are.
 * The measure is relative (not a fixed grey), so pale writing is taken as well as dark writing; the higher the level, the paler the
 * stroke that is still taken. Wide dark areas (bands, photographs) have no contrast against their own surroundings and stay as they are,
 * and so does light writing on a dark ground.
 */
export function darkenText(d, level, w, h, dpi = 200) {
  const auto = level === "auto", n = w * h;
  let L = auto ? 3 : clamp(Math.round(level), 1, 6);
  const r = Math.max(4, Math.round((10 * dpi) / 200));                 // window radius: about 2.5 stroke widths
  const g = new Uint8Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) g[i] = lumOf(d, p);
  const closed = strokeRef(g, w, h, r);                                            // the page without its thin strokes
  if (auto) {                                                         // faint writing on the page → take paler strokes too
    const hist = new Uint32Array(256); let cnt = 0;
    for (let i = 0; i < n; i++) { const c = closed[i] - g[i]; if (c > 14) { hist[c]++; cnt++; } }
    if (cnt > 200) { let acc = 0, p90 = 0; for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= cnt * 0.9) { p90 = v; break; } } if (p90 < 60) L = 4; }
  }
  const c0 = [34, 30, 26, 22, 18, 14][L - 1], c1 = c0 + 22;
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const c = closed[i] - g[i];
    if (c <= c0) continue;
    const f = 1 - Math.min(1, (c - c0) / (c1 - c0));
    d[p] *= f; d[p + 1] *= f; d[p + 2] *= f;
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
    if (a && Math.abs(a) >= (o.minAngle || 0)) {
      const out = document.createElement("canvas"); out.width = c.width; out.height = c.height;
      const ox = out.getContext("2d"); ox.fillStyle = o.fill || "#fff"; ox.fillRect(0, 0, out.width, out.height);
      ox.translate(out.width / 2, out.height / 2); ox.rotate((-a * Math.PI) / 180); ox.drawImage(c, -c.width / 2, -c.height / 2);
      c = out;
    }
  }
  if (o.bg || o.text || o.weight || o.invert) {
    const cx = c.getContext("2d", { willReadFrequently: true }), id = cx.getImageData(0, 0, c.width, c.height);
    if (o.bg) cleanBackground(id.data, c.width, c.height, o.bg, dpi);
    if (o.text) darkenText(id.data, o.text, c.width, c.height, dpi);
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
  if (!(o && (o.ai || o.text || o.bg || o.weight || o.deskew || o.invert))) return bytes;
  const pdf = await loadDocument(bytes.slice()).promise;
  let doc = null, changed = 0, ai = null;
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
        if (o.ai) {                                                  // the neural network first, then whatever else is ticked
          await cleanPage(cv, {
            ai: async () => (hooks.aiShared ? sharedAi(hooks.status) : (ai ||= await startAi(hooks.status))),       // the preview keeps one session; a run opens its own
            strength: o.aiStrength, key: hooks.aiKey ? `${hooks.aiKey}|${hooks.aiIds ? hooks.aiIds[n - 1] : n}` : null,
            progress: (a, b) => hooks.onTile && hooks.onTile(n, a, b), stop: hooks.aiStop || hooks.stop,
          });
        }
        const out = enhanceCanvas(cv, o, k * 72);
        const jpg = new Uint8Array(await (await toBlob(out, "image/jpeg", 0.9)).arrayBuffer());
        const trimmed = out.width !== cv.width || out.height !== cv.height, ow = out.width, oh = out.height;     // a trimmed page is smaller
        cv.width = cv.height = 0; if (out !== cv) out.width = out.height = 0;
        if (!doc) doc = await PL.PDFDocument.load(bytes, { updateMetadata: false });
        const pg = doc.getPage(n - 1), img = await doc.embedJpg(jpg), ctx = doc.context, N_ = PL.PDFName.of;
        const W = trimmed ? ow / k : v0.width, H = trimmed ? oh / k : v0.height;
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
  } finally { try { await pdf.destroy(); } catch { /* ignore */ } if (ai) await ai.close(); }
  return changed ? doc.save() : bytes;
}
