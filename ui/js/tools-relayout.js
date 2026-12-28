// PDFStudio — Tools: translating a PDF in place ("same layout").
// The text of every page is read in blocks (a paragraph, a heading, a table cell…) together with where each block sits;
// the blocks are translated; the old text is really taken out of the page and the translation is written in the same
// box (smaller when it needs more room). Pictures, drawings and colours stay as they were.
// Pages that are only a picture (scans) get a patch of the paper colour behind the new text, because the old words are part of the picture.
import * as PL from "../vendor/pdf-lib/pdf-lib.esm.min.js";
import { pdfjsLib } from "./viewer.js";
import { enrichItems } from "./pageinfo.js";
import { buildModel } from "./textmodel.js";
import { removeTextIn } from "./redact-save.js";
import { coveredByPicture } from "./tools-enhance.js";
import { drawTranslated } from "./tools-engine.js";
import { translateText } from "./tools-translate.js";

const median = (a) => { const s = a.slice().sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

/** Joins the lines of a page into blocks. lines: [{text, x0, x1, y, size, dir}] → [{lines, text, x0, x1, size, first, last, dir}] */
export function groupBlocks(lines) {
  const sorted = lines.slice().sort((a, b) => b.y - a.y || a.x0 - b.x0);
  const open = [], all = [];
  for (const ln of sorted) {
    let best = null, bestGap = Infinity;
    for (const b of open) {
      const L = b.lines[b.lines.length - 1], gap = L.y - ln.y;
      if (b.closed || gap < 0.55 * ln.size || gap > 2.3 * Math.max(ln.size, L.size)) continue;
      if (Math.abs(ln.size - L.size) > 0.14 * Math.max(ln.size, L.size)) continue;
      const ov = Math.min(L.x1, ln.x1) - Math.max(L.x0, ln.x0);
      if (ov < 0.5 * Math.min(L.x1 - L.x0, ln.x1 - ln.x0)) continue;
      const rtl = (b.dir || ln.dir) === "rtl";
      if (rtl ? b.x1 - ln.x1 > 1.5 * ln.size : ln.x0 - b.x0 > 1.5 * ln.size) continue;      // an indented line starts a paragraph
      if (gap < bestGap) { best = b; bestGap = gap; }
    }
    if (best) {
      best.lines.push(ln); best.x0 = Math.min(best.x0, ln.x0); best.x1 = Math.max(best.x1, ln.x1);
      best.dir = best.dir || ln.dir;
      if (ln.x1 - ln.x0 < 0.7 * (best.x1 - best.x0)) best.closed = true;                       // a short line ends the paragraph
    } else {
      const b = { lines: [ln], x0: ln.x0, x1: ln.x1, dir: ln.dir, closed: false };
      open.push(b); all.push(b);
    }
  }
  return all.map((b) => {
    const size = median(b.lines.map((l) => l.size)), first = b.lines[0].y, last = b.lines[b.lines.length - 1].y;
    return { lines: b.lines, text: b.lines.map((l) => l.text).join(" ").replace(/\s+/g, " ").trim(), x0: b.x0, x1: b.x1, size, first, last, dir: b.dir,
      top: first + size * 0.82, height: first - last + size * 1.15, pitch: b.lines.length > 1 ? (first - last) / (b.lines.length - 1) : size * 1.3 };
  });
}

/** The text blocks of a pdf.js page: {items, blocks} (upright text only; turned text stays as it is). */
export async function pageBlocks(page) {
  const tc = await page.getTextContent({ includeMarkedContent: true, disableNormalization: true });
  const items = tc.items.filter((it) => it.str !== undefined);
  await enrichItems(page, tc, items, pdfjsLib.OPS);
  const model = buildModel(items), lines = [];
  for (const ln of model.lines) {
    if (ln.angle !== 0) continue;
    const text = model.text.slice(ln.start, ln.end).replace(/\s+/g, " ").trim();
    if (!text) continue;
    let x0 = Infinity, x1 = -Infinity;
    for (const i of ln.idxs) { const it = items[i]; if (!it.str || !it.str.trim() || !(it.width > 0)) continue; x0 = Math.min(x0, it.transform[4]); x1 = Math.max(x1, it.transform[4] + it.width); }
    if (!isFinite(x0) || x1 - x0 < 1) continue;
    lines.push({ text, x0, x1, y: ln.y, size: ln.h, dir: ln.dir });
  }
  return { items, blocks: groupBlocks(lines) };
}

const arabicShare = (s) => { const l = (s.match(/\p{L}/gu) || []).length; return l ? (s.match(/[\u0600-\u06FF\u0750-\u077F]/g) || []).length / l : 0; };

/** Translates many short texts: in batches (one per line), falling back to one at a time when a batch comes back with a different number of lines. */
export async function translateMany(texts, o, env = {}) {
  const out = new Array(texts.length).fill(null), batches = [];
  let cur = [], len = 0;
  texts.forEach((t, i) => { if (cur.length && len + t.length > 1100) { batches.push(cur); cur = []; len = 0; } cur.push(i); len += t.length + 1; });
  if (cur.length) batches.push(cur);
  for (let bi = 0; bi < batches.length; bi++) {
    if (env.stop && env.stop()) throw new Error("STOPPED");
    env.onProgress && env.onProgress(bi, batches.length);
    const b = batches[bi];
    const r = await translateText(b.map((i) => texts[i].replace(/\n/g, " ")).join("\n"), o, { fetch: env.fetch, stop: env.stop });
    const parts = r.text.split("\n").map((s) => s.trim());
    if (parts.length === b.length && parts.every(Boolean)) b.forEach((i, k) => { out[i] = parts[k]; });
    else for (const i of b) { if (env.stop && env.stop()) throw new Error("STOPPED"); out[i] = (await translateText(texts[i], o, { fetch: env.fetch, stop: env.stop })).text.replace(/\n/g, " ").trim(); }
  }
  env.onProgress && env.onProgress(batches.length, batches.length);
  return out;
}

/** The commonest colour inside a box of a rendered page: {hex, lum}. */
function paperColour(cv, vp, b) {
  const [ax, ay] = vp.convertToViewportPoint(b.x0, b.top - b.height), [bx, by] = vp.convertToViewportPoint(b.x1, b.top);
  const x0 = Math.max(0, Math.floor(Math.min(ax, bx))), y0 = Math.max(0, Math.floor(Math.min(ay, by)));
  const w = Math.min(cv.width - x0, Math.ceil(Math.abs(bx - ax))), h = Math.min(cv.height - y0, Math.ceil(Math.abs(by - ay)));
  if (w < 1 || h < 1) return { hex: "#ffffff", lum: 255 };
  const d = cv.getContext("2d").getImageData(x0, y0, w, h).data, bins = new Map();
  for (let p = 0; p < d.length; p += 4) {
    const k = ((d[p] >> 3) << 10) | ((d[p + 1] >> 3) << 5) | (d[p + 2] >> 3), e = bins.get(k) || [0, 0, 0, 0];
    e[0]++; e[1] += d[p]; e[2] += d[p + 1]; e[3] += d[p + 2]; bins.set(k, e);
  }
  let best = null; for (const e of bins.values()) if (!best || e[0] > best[0]) best = e;
  const r = Math.round(best[1] / best[0]), g = Math.round(best[2] / best[0]), bl = Math.round(best[3] / best[0]);
  return { hex: "#" + [r, g, bl].map((v) => v.toString(16).padStart(2, "0")).join(""), lum: 0.299 * r + 0.587 * g + 0.114 * bl };
}

/**
 * Translates the document `bytes` in place. pdf = the same file opened by pdf.js; o = {from, to}; env = {fetch, stop(), onProgress(a, b), fontHooks}.
 * Returns {bytes, blocks, pages} or {noText: true}.
 */
export async function translateLayout(bytes, pdf, o, env = {}) {
  const pages = [];
  let n = 0;
  for (let i = 1; i <= pdf.numPages; i++) {
    if (env.stop && env.stop()) throw new Error("STOPPED");
    const page = await pdf.getPage(i), { items, blocks } = await pageBlocks(page);
    const keep = blocks.filter((b) => /\p{L}/u.test(b.text) && !(o.to === "ar" && arabicShare(b.text) > 0.6));
    pages.push({ i, page, items, blocks: keep, picture: keep.length ? !!(await coveredByPicture(page)) : false });
    n += keep.length;
  }
  if (!n) return { noText: true };
  const flat = pages.flatMap((p) => p.blocks), tr = await translateMany(flat.map((b) => b.text), o, env);
  flat.forEach((b, k) => { b.out = tr[k]; });
  const doc = await PL.PDFDocument.load(bytes, { updateMetadata: false });
  let done = 0;
  for (const p of pages) {
    if (!p.blocks.length) continue;
    const vp = p.page.getViewport({ scale: 0.6 }), cv = document.createElement("canvas");
    cv.width = Math.ceil(vp.width); cv.height = Math.ceil(vp.height);
    const cx = cv.getContext("2d", { willReadFrequently: true }); cx.fillStyle = "#fff"; cx.fillRect(0, 0, cv.width, cv.height);
    await p.page.render({ canvasContext: cx, viewport: vp, background: "#ffffff" }).promise;
    const marks = p.blocks.map((b, k) => ({ id: k, x0: b.x0 - 0.5, x1: b.x1 + 0.5, y0: b.last - 0.5, y1: b.first + 0.5 }));
    const draw = p.blocks.filter((b) => b.out).map((b) => {
      const c = paperColour(cv, vp, b);
      return { text: b.out, x0: b.x0, x1: b.x1, top: b.top, height: b.height, size: b.size, pitch: b.pitch, light: c.lum < 110, fill: p.picture ? c.hex : null };
    });
    cv.width = cv.height = 0;
    const pg = doc.getPage(p.i - 1);
    removeTextIn(doc, pg, marks, p.items);
    done += await drawTranslated(doc, pg, draw, env.fontHooks || {});
    p.page.cleanup();
  }
  return { bytes: await doc.save(), blocks: done, pages: pages.length };
}
