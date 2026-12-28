// PDFStudio — document search with Arabic awareness.
// Searches the page's LOGICAL text (see textmodel.js), so it works whether the
// PDF stores Arabic as presentation forms, with diacritics, or in visual order.

import { normalizeWithMap, normalize, findAll } from "./arabic.js";
import { reorder } from "./bidi.js";

export class DocSearch {
  /** getModel(num) -> Promise<{text, src, lines}> */
  constructor(pdf, getModel) {
    this.pdf = pdf;
    this.getModel = getModel;
    this.norm = new Map();   // num -> {text, map, model}
    this.query = "";
    this.loose = true;
    this.results = [];       // [{page, start, end}] in model.text coordinates
    this.index = -1;
    this.runId = 0;
  }

  async #pageNorm(num, loose) {
    const key = num + (loose ? "l" : "s");
    if (this.norm.has(key)) return this.norm.get(key);
    const model = await this.getModel(num);
    const { text, map } = normalizeWithMap(model.text, loose);
    const v = { text, map, model };
    this.norm.set(key, v);
    return v;
  }

  async run(query, loose, onProgress) {
    const id = ++this.runId;
    this.query = query; this.loose = loose;
    const results = this.results = []; this.index = -1;     // this run fills its own list; a run that was replaced never touches the new one
    const needle = normalize(query, loose);
    if (!needle) { onProgress?.(1, results); return results; }
    const n = this.pdf.numPages;
    for (let num = 1; num <= n; num++) {
      if (id !== this.runId) return null;
      let pn;
      try { pn = await this.#pageNorm(num, loose); } catch { continue; }
      if (id !== this.runId) return null;                    // replaced while this page was being prepared
      // newlines act like spaces inside a phrase
      const hay = pn.text.replace(/\n/g, " ");
      for (const at of findAll(hay, needle)) {
        const start = pn.map[at], end = pn.map[at + needle.length - 1] + 1;
        results.push({ page: num, start, end });
      }
      if (num % 10 === 0 || num === n) onProgress?.(num / n, results);
    }
    return results;
  }

  cancel() { this.runId++; }

  snippet(r, radius = 32) {
    const text = this.norm.get(r.page + (this.loose ? "l" : "s"))?.model.text || "";
    const a = Math.max(0, r.start - radius), b = Math.min(text.length, r.end + radius);
    const flat = (s) => s.replace(/\n/g, " ");
    return {
      before: (a > 0 ? "…" : "") + flat(text.slice(a, r.start)),
      match: flat(text.slice(r.start, r.end)),
      after: flat(text.slice(r.end, b)) + (b < text.length ? "…" : ""),
    };
  }

  /**
   * Highlight this page's matches. `p` is the viewer page (p.model, p.items, p.textDivs). The boxes are drawn on a layer of their own
   * from the file's real glyph positions (so they fit the words even where the browser's replacement font has other widths), and the
   * text layer itself is not touched. Returns the box elements of the current match.
   */
  highlight(p) {
    if (p.hlBox) { p.hlBox.remove(); p.hlBox = null; }
    for (const sp of p.textDivs || []) if (sp && sp._orig !== undefined) { sp.textContent = sp._orig; delete sp._orig; }   // (older marks)
    if (!p.textDivs || !this.query || !p.model) return [];
    const mine = this.results.map((r, i) => [r, i]).filter(([r]) => r.page === p.num);
    if (!mine.length) return [];
    const perSpan = new Map(); // item index -> [[from,to,isCur]]
    for (const [r, gi] of mine) {
      const isCur = gi === this.index;
      const touched = new Map();
      for (let i = r.start; i < r.end; i++) {
        const sr = p.model.src[i];
        if (!sr) continue;
        const cur = touched.get(sr[0]);
        if (!cur) touched.set(sr[0], [sr[1], sr[1] + 1]);
        else { cur[0] = Math.min(cur[0], sr[1]); cur[1] = Math.max(cur[1], sr[1] + 1); }
      }
      for (const [idx, [a, b]] of touched) {
        if (!perSpan.has(idx)) perSpan.set(idx, []);
        perSpan.get(idx).push([a, b, isCur]);
      }
    }
    const box = document.createElement("div");
    box.className = "hlBox";
    p.div.insertBefore(box, p.textDiv || null);
    p.hlBox = box;
    const pr = p.div.getBoundingClientRect(), current = [];
    for (const [idx, segs] of perSpan) {
      const sp = p.textDivs[idx], it = p.items && p.items[idx];
      if (!sp || !it) continue;
      const sr = sp.getBoundingClientRect();
      if (!(sr.width > 0)) continue;
      for (const [a, b, isCur] of segs) {
        let x0 = null, x1 = null;
        const g = glyphSpan(it, a, b);
        if (g) { x0 = sr.left + g[0] * sr.width; x1 = sr.left + g[1] * sr.width; }
        else {
          const r = domSpan(sp, a, b);                       // not enough glyph facts: where the browser put those characters
          if (r) { x0 = r.left; x1 = r.right; }
        }
        if (x0 === null || !(x1 > x0)) continue;
        const d = document.createElement("div");
        d.className = "hlw" + (isCur ? " current" : "");
        d.style.cssText = `left:${(x0 - pr.left).toFixed(2)}px;top:${(sr.top - pr.top).toFixed(2)}px;width:${(x1 - x0).toFixed(2)}px;height:${sr.height.toFixed(2)}px`;
        box.append(d);
        if (isCur) current.push(d);
      }
    }
    return current;
  }
}

/** Where the browser drew characters a..b (code points) of a text-layer span. */
function domSpan(sp, a, b) {
  const node = sp.firstChild;
  if (!node || node.nodeType !== 3) return null;
  const chars = [...node.data];
  if (b > chars.length) return null;
  const u = (n) => chars.slice(0, n).join("").length;
  const r = document.createRange();
  r.setStart(node, u(a)); r.setEnd(node, u(b));
  const q = r.getBoundingClientRect();
  return q.width > 0 ? q : null;
}

const SKIP = /[\s\p{Cf}]/u, STRIP = /[\s\p{M}\p{Cf}]/gu;

/**
 * The part of an item (0..1 of its width, from its left edge) that characters a..b of its text occupy, read from the real glyph advances the file
 * states. null when the facts do not line up with the text (then the caller measures the browser's drawing instead).
 */
export function glyphSpan(it, a, b) {
  const gx = it._gx, str = it.str;
  if (!gx || !gx.length || !str || (it.transform && Math.abs(it.transform[1]) > 0.01)) return null;
  let m = it._hlmap;
  if (m === undefined) { m = it._hlmap = buildMap(it); }
  if (!m) return null;
  let lo = Infinity, hi = -Infinity;
  for (let k = a; k < b; k++) {
    const e = m.char[k];
    if (e === undefined || e < 0) continue;
    if (m.s[e] < lo) lo = m.s[e];
    if (m.e[e] > hi) hi = m.e[e];
  }
  if (!(hi > lo)) return null;
  const wem = it.transform && it.width > 0 && Math.abs(it.transform[0]) > 0 ? it.width / Math.abs(it.transform[0]) : m.total;   // the item's width in em: positions are absolute from its left edge
  const r0 = lo / wem, r1 = hi / wem;
  if (r0 < -0.03 || r1 > 1.06) return null;                // the facts do not fit this item: measure the browser's drawing instead
  return [Math.max(0, r0), Math.min(1, r1)];
}

export function buildMap(it) {
  try {
    const gx = it._gx, chars = [...it.str];
    // glyph start/end (em) in the order the file draws them, spaces included
    const s = [], e = []; let pos = 0;
    gx.forEach((g, k) => { if (k) pos += +g.gap || 0; s.push(pos); pos += (g.w || 0) / 1000; e.push(pos); });
    let total = pos;
    if (!(total > 0)) { if (gx.length === 1) { s[0] = 0; e[0] = total = 1; } else return null; }
    const glyphs = []; gx.forEach((g, k) => { if (!g.sp) glyphs.push(k); });
    // characters of the text in drawn order
    let visual = chars.map((c, i) => i);
    if (it.dir === "rtl" && chars.length > 1 && !/^[\p{N}\s]+$/u.test(it.str)) {
      const { order } = reorder(it.str, "rtl");
      if (order.length !== chars.length) return null;
      visual = order;
    }
    const vis = visual.filter((i) => !SKIP.test(chars[i]));
    const char = new Array(chars.length).fill(-1);
    let at = 0;
    for (const k of glyphs) {                       // a glyph can stand for several characters (lam-alef)
      const u = [...gx[k].u], got = vis.slice(at, at + u.length);
      if (got.length !== u.length) return null;
      const a = got.map((i) => chars[i]).sort().join(""), b = u.slice().sort().join("");
      if (strip(a) !== strip(b)) return null;
      got.forEach((ci) => { char[ci] = k; });
      at += u.length;
    }
    if (at !== vis.length) return null;
    return { char, s, e, total };
  } catch (_) { return null; }
}
const strip = (x) => x.replace(STRIP, "");
