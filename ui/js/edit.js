// PDFStudio — Edit mode: change the text that is already in a PDF.
//
// Click a line of text → it becomes editable in place (same font, size, colour, direction).
// Nothing in the file changes until you save: the edits live in `TextEdits.edits`, the page
// shows the new text over a cover of the page colour, and edit-save.js does the real work
// (cuts the old text out of the page, writes the new text with correct Arabic shaping).

import { PX } from "./viewer.js";
import { buildModel } from "./textmodel.js";
import { isCtrl } from "./modkeys.js";
import { normalize, normalizeWithMap, findAll } from "./arabic.js";
import { describeFont, paraDir, isArabicCp, LINE_H, fitWsp, keepMode } from "./textwrite.js";
import * as FS from "./fontsrc.js";
import * as PL from "../vendor/pdf-lib/pdf-lib.esm.min.js";
import { pageImages } from "./edit-save.js";
import { readDigitFonts, markDigitShapes, shapesForText, shownText } from "./digitshape.js";
import { fullRect, hasCrop, hasShape } from "./image-edit.js";
import { fileToCanvas } from "./stamps.js";

const hex2 = (n) => n.toString(16).padStart(2, "0");
const toHex = (r, g, b) => "#" + hex2(r) + hex2(g) + hex2(b);

/** Most common colour in a canvas region = page colour; far-from-it pixels = text colour. */
function sampleColors(canvas, fx0, fy0, fx1, fy1) {
  const out = { bg: "#ffffff", color: "#000000" };
  try {
    const W = canvas.width, H = canvas.height;
    const x0 = Math.max(0, Math.floor(fx0 * W)), y0 = Math.max(0, Math.floor(fy0 * H));
    const x1 = Math.min(W, Math.ceil(fx1 * W)), y1 = Math.min(H, Math.ceil(fy1 * H));
    if (x1 - x0 < 2 || y1 - y0 < 2) return out;
    const d = canvas.getContext("2d").getImageData(x0, y0, x1 - x0, y1 - y0).data;
    const buckets = new Map();
    for (let i = 0; i < d.length; i += 4) {
      const k = (d[i] >> 3) << 10 | (d[i + 1] >> 3) << 5 | (d[i + 2] >> 3);
      const b = buckets.get(k) || { n: 0, r: 0, g: 0, b: 0 };
      b.n++; b.r += d[i]; b.g += d[i + 1]; b.b += d[i + 2];
      buckets.set(k, b);
    }
    let best = null;
    for (const b of buckets.values()) if (!best || b.n > best.n) best = b;
    const br = Math.round(best.r / best.n), bg = Math.round(best.g / best.n), bb = Math.round(best.b / best.n);
    out.bg = toHex(br, bg, bb);
    const far = [];
    let maxD = 0;
    for (let i = 0; i < d.length; i += 4) {
      const dist = Math.abs(d[i] - br) + Math.abs(d[i + 1] - bg) + Math.abs(d[i + 2] - bb);
      if (dist > 60) { far.push([dist, d[i], d[i + 1], d[i + 2]]); if (dist > maxD) maxD = dist; }
    }
    if (far.length) {
      let r = 0, g = 0, b = 0, n = 0;
      for (const [dist, rr, gg, bl] of far) if (dist >= maxD * 0.75) { r += rr; g += gg; b += bl; n++; }
      out.color = toHex(Math.round(r / n), Math.round(g / n), Math.round(b / n));
    } else {
      // text on a dark page: the text is lighter than the page
      out.color = (br + bg + bb) / 3 < 128 ? "#ffffff" : "#000000";
    }
  } catch { /* canvas not readable: keep defaults */ }
  return out;
}

let measureCtx = null;
function ascentRatio(family, bold, italic) {
  try {
    measureCtx = measureCtx || document.createElement("canvas").getContext("2d");
    measureCtx.font = `${italic ? "italic " : ""}${bold ? "bold " : ""}100px "${family}"`;
    const m = measureCtx.measureText("Hg");
    if (m.fontBoundingBoxAscent) return { a: m.fontBoundingBoxAscent / 100, d: m.fontBoundingBoxDescent / 100 };
  } catch { /* ignore */ }
  return { a: 0.95, d: 0.3 };
}

/** 9.96 → 10, 11.04 → 11: page sizes come from a matrix and carry a tiny rounding error. */
const snapSize = (v) => { const r = Math.round(v * 2) / 2; return Math.abs(v - r) <= Math.max(0.1, v * 0.01) ? r : Math.round(v * 100) / 100; };

export class TextEdits {
  constructor(view, host) {
    this.view = view; this.host = host;
    this.layers = new Map();        // page number -> {p, layer, box, segs}
    this.edits = new Map();         // segment key -> edit record
    this.active = false;
    this.cur = null;                // record being edited / selected
    this.dirty = false;
    this.undoStack = []; this.redoStack = [];
    this.editor = null;             // {el, seg}
    this.imgs = new Map();          // pictures changed by the user: key -> record (page space, y up)
    this.imgData = new Map();       // replacement / new pictures: id -> {bytes, mime, w, h, url}
    this.imgBmp = new Map();        // preview bitmaps cut from the page: original key -> {url, bg}
    this.hitKeys = new Set(); this.hitCur = null;   // lines holding find results (Ctrl+H bar)
    this.curImg = null;             // key of the selected picture
    this.cropMode = false;          // the handles of the selected picture move the crop edges
    this.ro = new ResizeObserver(() => this.layers.forEach((o, n) => this.layout(n)));
    this.warned = false;
    // fonts finish loading (installed list read, a font file decoded): redraw with the right ones
    this.docDown = (ev) => {
      if (!this.active || this.#adding) return;
      if (!this.cur && !this.curImg && !this.editor) return;
      if (ev.target.closest && ev.target.closest(".eseg, .eimg, .ehandle, #propsBody, #toolstrip, .modal, #palette, #findbar")) return;
      this.#commitEditor();        // a click outside any line: finish typing, then nothing stays selected
      this.deselect();
    };
    document.addEventListener("pointerdown", this.docDown, true);
    this.offFonts = FS.onFontsChanged(() => {
      if (!this.active) return;
      this.layers.forEach((o, n) => this.renderPage(n));
      if (this.editor && this.cur) this.#styleText(this.editor.ed, this.editor.seg, this.cur);
    });
  }
  destroy() { this.offFonts && this.offFonts(); document.removeEventListener("pointerdown", this.docDown, true); }

  // ------------------------------------------------------------ history
  #snap() { return JSON.stringify({ t: [...this.edits.values()], i: [...this.imgs.values()] }); }
  #push() { this.undoStack.push(this.#snap()); this.redoStack = []; if (this.undoStack.length > 100) this.undoStack.shift(); }
  #restore(s) {
    const st = JSON.parse(s);
    this.edits = new Map(st.t.map((e) => [e.key, e]));
    this.imgs = new Map(st.i.map((e) => [e.key, e]));
    if (this.cur && !this.edits.has(this.cur.key)) this.cur = null;
    if (this.curImg && !this.imgs.has(this.curImg) && !/:i\d+$/.test(this.curImg)) this.curImg = null;
    this.cropMode = false; this.dirty = true;
    this.layers.forEach((o, n) => this.renderPage(n));
    this.host.onChange(); this.host.onSelect();
  }
  canUndo() { return this.undoStack.length > 0; }
  canRedo() { return this.redoStack.length > 0; }
  undo() { this.#commitEditor(); if (!this.undoStack.length) return false; this.redoStack.push(this.#snap()); this.#restore(this.undoStack.pop()); return true; }
  redo() { this.#commitEditor(); if (!this.redoStack.length) return false; this.undoStack.push(this.#snap()); this.#restore(this.redoStack.pop()); return true; }
  list() { this.#commitEditor(); return [...this.edits.values()]; }
  count() { return this.edits.size + this.imgs.size; }

  // ------------------------------------------------------------ pages
  setActive(on) {
    if (!on) { this.#commitEditor(); this.setAdding(false); }
    this.active = on;
    if (on) FS.initFonts();
    this.layers.forEach((o) => o.layer.classList.toggle("on", on));
    if (!on) this.cur = null;
    if (on) this.view.pages.forEach((p) => { if (this.layers.has(p.num)) this.#ensureSegments(p.num); });
  }

  attach(p) {
    let o = this.layers.get(p.num);
    if (!o) {
      const layer = document.createElement("div");
      layer.className = "edit-layer";
      const box = document.createElement("div");
      box.className = "edit-box";
      layer.append(box);
      p.div.append(layer);
      o = { p, layer, box, segs: null };
      this.layers.set(p.num, o);
      box.addEventListener("pointerdown", (e) => this.#onDown(e, p.num));
      box.addEventListener("dblclick", (e) => this.#onDbl(e, p.num));
      this.ro.observe(p.div);
    } else if (!p.div.contains(o.layer)) p.div.append(o.layer);
    o.layer.classList.toggle("on", this.active);
    o.layer.classList.toggle("adding", this.#adding);
    this.layout(p.num);
    if (this.active) this.#ensureSegments(p.num);
    else this.renderPage(p.num);
  }

  layout(num) {
    const o = this.layers.get(num); if (!o) return;
    const p = o.p, s = this.view.scale;
    o.box.style.width = p.baseW * s + "px";
    o.box.style.height = p.baseH * s + "px";
    o.box.style.transform = `translate(-50%,-50%) rotate(${this.view.rotation}deg)`;
    this.renderPage(num);
  }

  get #k() { return PX * this.view.scale; }   // CSS pixels per PDF point

  /** Find the editable text lines of a page (once). */
  #ensureSegments(num) {
    const o = this.layers.get(num); if (!o) return Promise.resolve();
    if (!o.segP) o.segP = this.#buildSegs(num);
    return o.segP;
  }

  async #buildSegs(num) {
    const o = this.layers.get(num); if (!o || o.segs) return;
    o.segs = [];                                   // mark as started
    try {
      const model = await this.view.modelOf(num);
      const p = o.p;
      const page = await this.view.pdf.getPage(num);
      if (page.rotate % 360 !== 0) {
        if (!this.warned) { this.warned = true; this.host.toast("editRotated"); }
        return;
      }
      const vp = page.getViewport({ scale: 1 });
      o.vp = vp;
      o.imgs = await this.#detect(num);
      const items = p.items;
      // which digit shape the page really draws (Word stores Western digits but may draw Arabic-Indic ones)
      try {
        if (!this.digitFonts && this.plDoc) this.digitFonts = this.plDoc.then((d) => readDigitFonts(d, PL, globalThis.fontkit)).catch(() => new Map());
        if (this.digitFonts) markDigitShapes(items, await this.digitFonts);
      } catch (e) { console.warn(e); }
      const segs = [];
      for (const L of model.lines) {
        if (L.angle !== 0) continue;
        const gl = L.idxs.map((i) => items[i]).filter(Boolean).sort((a, b) => a.transform[4] - b.transform[4]);
        const size0 = Math.hypot(gl[0]?.transform[2] || 0, gl[0]?.transform[3] || 0) || 10;
        let group = [], prevEnd = null;
        const flush = () => {
          // blank items at the ends (the gap after a bullet or number) are not part of the line: their cut-out margin would eat the neighbour
          while (group.length && !group[0].str.trim()) group.shift();
          while (group.length && !group[group.length - 1].str.trim()) group.pop();
          if (group.some((it) => it.str.trim())) segs.push(group); group = []; prevEnd = null;
        };
        for (const it of gl) {
          const vis = it.str.trim() && it.width > 0;
          if (vis && prevEnd !== null && it.transform[4] - prevEnd > size0 * 1.6) flush();
          group.push(it);
          if (vis) prevEnd = Math.max(prevEnd ?? -1e9, it.transform[4] + it.width);
        }
        flush();
      }
      o.segs = [];
      for (const g of segs) {
        const vis = g.filter((it) => it.str.trim() && it.width > 0);
        if (!vis.length) continue;
        const x0 = Math.min(...vis.map((it) => it.transform[4]));
        const x1 = Math.max(...vis.map((it) => it.transform[4] + it.width));
        // which font carries the Arabic letters and which the Latin ones (Word often splits one line over several fonts)
        const cnt = new Map();
        for (const it of vis) {
          const c = cnt.get(it.fontName) || { ar: 0, lat: 0 }; cnt.set(it.fontName, c);
          for (const ch of it.str) { const cp = ch.codePointAt(0); if (isArabicCp(cp)) c.ar++; else if (/[A-Za-z]/.test(ch)) c.lat++; }
        }
        const best = (k) => { let n = null, v = 0; for (const [f, c] of cnt) if (c[k] > v) { v = c[k]; n = f; } return { n, v }; };
        const bAr = best("ar"), bLat = best("lat");
        const primary = bAr.v && bAr.v >= bLat.v ? bAr.n : (bLat.v ? bLat.n : null);
        const pool = primary ? vis.filter((it) => it.fontName === primary) : vis;
        const lead = pool.slice().sort((a, b) => b.str.length - a.str.length)[0];
        const base = lead.transform[5];
        const size = Math.hypot(lead.transform[2], lead.transform[3]) || 10;
        // wider-than-natural gaps between words (justified lines, added spacing): measured so the edited line keeps them
        const sorted = vis.slice().sort((a, b) => a.transform[4] - b.transform[4]);
        const sz = Math.hypot(lead.transform[2], lead.transform[3]) || 10;
        const gaps = [];
        let endX = null;
        for (const it of sorted) {
          const ix = it.transform[4];
          if (endX !== null) { const gp = ix - endX; if (gp > sz * 0.1 && gp < sz * 1.5) gaps.push(gp); }
          endX = Math.max(endX ?? -1e9, ix + it.width);
        }
        let wsp = 0;
        if (gaps.length >= 2) {
          gaps.sort((a, b) => a - b);
          const med = gaps[gaps.length >> 1];
          const natural = /courier|mono|consolas|cousine/i.test(lead.fontName + (p.tc?.styles?.[lead.fontName]?.fontFamily || "")) ? 0.6 : 0.27;
          const ex = med / sz - natural;
          if (ex >= 0.12) wsp = Math.min(1, +ex.toFixed(3));
        }
        const m = buildModel(g);
        const pageDir = (m.lines.find((l) => l.dir) || {}).dir || null;   // paragraph direction proven by the page (only when the first letter gives the wrong one)
        const text = m.text.replace(/\n+$/g, "").replace(/\n/g, " ");
        if (!text.trim()) continue;
        const key = `${num}:${Math.round(x0)}:${Math.round(base)}`;
        const c1 = vp.convertToViewportPoint(x0, base - size * 0.25), c2 = vp.convertToViewportPoint(x1, base + size * 0.85);
        o.segs.push({
          key, num, x0, x1, base, size, text, dir: pageDir, digits: shapesForText(text, m.src, g), fontName: lead.fontName, arFont: bAr.n, latFont: bLat.n, wsp,
          items: g.map((it) => ({ x: it.transform[4], w: it.width, y: it.transform[5] })),
          D: { x0: Math.min(c1[0], c2[0]), y0: Math.min(c1[1], c2[1]), x1: Math.max(c1[0], c2[0]), y1: Math.max(c1[1], c2[1]) },
          fx: [Math.min(c1[0], c2[0]) / vp.width, Math.min(c1[1], c2[1]) / vp.height, Math.max(c1[0], c2[0]) / vp.width, Math.max(c1[1], c2[1]) / vp.height],
          styles: p.tc?.styles?.[lead.fontName] || {},
        });
      }
    } catch (e) { console.warn(e); o.segs = []; }
    // justified lines: the edge where the line ENDS (right for English, left for Arabic) lines up with at least two other
    // lines that also share their start edge (a real block), and this line starts inside that block. A first line
    // with an indent still counts; the short last line of a paragraph and ragged lines never do.
    for (const q of o.segs) {
      const rtl = (q.dir || paraDir(q.text)) === "rtl";
      const end = rtl ? "x0" : "x1", start = rtl ? "x1" : "x0";
      q.flush = false;
      if (!(q.x1 - q.x0 > 40)) continue;
      const mates = o.segs.filter((r) => r !== q && Math.abs(r[end] - q[end]) < 1.2 && Math.abs(r.base - q.base) > q.size * 0.5);
      if (mates.length < 2) continue;
      const blockStart = mates.map((r) => r[start]).find((v) => mates.filter((r) => Math.abs(r[start] - v) < 1.2).length >= 2);
      if (blockStart === undefined) continue;
      q.flush = rtl ? q[start] <= blockStart + 1.2 : q[start] >= blockStart - 1.2;
    }
    this.renderPage(num);
  }

  /** Draw the lines of a page: hover boxes for untouched ones, cover + new text for edited ones. */
  renderPage(num) {
    const o = this.layers.get(num); if (!o) return;
    const k = this.#k;
    const keep = this.editor && this.editor.seg.num === num ? this.editor.el : null;
    [...o.box.children].forEach((c) => { if (c !== keep && !(keep && c.contains(keep))) c.remove(); });
    if (keep) this.#rescaleEditor(o);
    this.#renderImages(num, o, k);
    for (const s of [...(o.segs || []), ...this.#newSegs(num)]) {
      const e = this.edits.get(s.key);
      if (this.editor && this.editor.seg.key === s.key) continue;
      const el = document.createElement("div");
      el.className = "eseg" + (e ? " edited" : "") + (this.cur && this.cur.key === s.key ? " sel" : "") +
        (this.hitKeys.has(s.key) ? (this.hitCur === s.key ? " hit hit-cur" : " hit") : "");
      el.dataset.key = s.key;
      const pad = 1.5;
      el.style.left = (s.D.x0 - pad) * k + "px"; el.style.top = (s.D.y0 - pad) * k + "px";
      el.style.width = (s.D.x1 - s.D.x0 + 2 * pad) * k + "px"; el.style.height = (s.D.y1 - s.D.y0 + 2 * pad) * k + "px";
      if (e) { el.style.background = e.bg; if (!s.isNew) this.#addCover(el, o, s, e.bg); this.#paintText(el, s, e); }
      if (!s.isNew) this.#addEdges(el, s);
      o.box.append(el);
      if (e && !e.isNew) { const t = el.querySelector(".etxt"); if (t) this.#fitFlush(t, e); }   // measured only once the line is on the page
      if (e && e.isNew) { this.#fitNew(el, s, e, o); if (this.cur && this.cur.key === s.key && !this.editor) this.#addHandles(el, e, num); }
    }
  }

  /** Box (page points, from the top) of the text line under a point: used to give a whole line a link. */
  async segBoxAt(num, x, y) {
    await this.#ensureSegments(num);
    const o = this.layers.get(num);
    const s = o && (o.segs || []).find((q) => x >= q.D.x0 && x <= q.D.x1 && y >= q.D.y0 && y <= q.D.y1);
    return s ? { x0: s.D.x0, y0: s.D.y0, x1: s.D.x1, y1: s.D.y1 } : null;
  }

  // ------------------------------------------------------------ find & replace
  /** Every match of `query` in the text of the lines as they would be saved (edited lines with their new text). */
  async findText(query, loose = true) {
    const needle = normalize(query, loose);
    if (!needle) return [];
    const hits = [];
    const n = this.view.pdf.numPages;
    for (let num = 1; num <= n; num++) {
      const p = this.view.pages[num - 1];
      if (!this.layers.has(num)) this.attach(p);
      await this.view.modelOf(num);
      await this.#ensureSegments(num);
      const o = this.layers.get(num);
      for (const s of [...(o.segs || []), ...this.#newSegs(num)]) {
        const e = this.edits.get(s.key);
        const text = e ? e.text : s.text;
        if (!text || !text.trim()) continue;
        const { text: hay0, map } = normalizeWithMap(text, loose);
        const hay = hay0.replace(/\n/g, " ");
        for (const at of findAll(hay, needle)) {
          const start = map[at], end = map[at + needle.length - 1] + 1;
          hits.push({ page: num, key: s.key, start, end, before: text.slice(Math.max(0, start - 24), start), match: text.slice(start, end), after: text.slice(end, end + 24) });
        }
      }
    }
    return hits;
  }

  /** Mark the lines holding results (current one stronger) and bring the current one into view. */
  setHits(hits, cur) {
    this.hitKeys = new Set(hits.map((h) => h.key));
    this.hitCur = cur ? cur.key : null;
    this.layers.forEach((o, n) => this.renderPage(n));
    if (cur) {
      const o = this.layers.get(cur.page);
      const el = o && o.box.querySelector(`.eseg[data-key="${CSS.escape(cur.key)}"]`);
      if (el && !this.#shown(el)) el.scrollIntoView({ block: "center", inline: "nearest" });   // a result that is already on screen does not move the page
    }
  }
  /** Is this element fully inside the visible part of the page area (with a little margin)? */
  #shown(el) {
    const host = this.view.el, a = host.getBoundingClientRect(), b = el.getBoundingClientRect(), m = 24;
    return b.top >= a.top + m && b.bottom <= a.bottom - m && b.left >= a.left && b.right <= a.right;
  }
  /** Is the line holding this result already visible (so the viewer need not be moved)? */
  hitVisible(cur) {
    const o = this.layers.get(cur.page), el = o && o.box.querySelector(`.eseg[data-key="${CSS.escape(cur.key)}"]`);
    return !!el && this.#shown(el);
  }
  clearHits() { if (this.hitKeys.size || this.hitCur) { this.hitKeys = new Set(); this.hitCur = null; this.layers.forEach((o, n) => this.renderPage(n)); } }

  /** The page picture the line colours are read from: the one on screen, or a small one drawn off screen. */
  async #canvasOf(num) {
    const p = this.view.pages[num - 1];
    const c = p && p.div.querySelector("canvas");
    if (c && c.width > 8) return c;
    this.offCanvas ||= new Map();
    if (this.offCanvas.has(num)) return this.offCanvas.get(num);
    try {
      const page = await this.view.pdf.getPage(num);
      const vp = page.getViewport({ scale: 1.5 });
      const cv = document.createElement("canvas"); cv.width = Math.ceil(vp.width); cv.height = Math.ceil(vp.height);
      await page.render({ canvasContext: cv.getContext("2d"), viewport: vp }).promise;
      this.offCanvas.set(num, cv);
      return cv;
    } catch { return null; }
  }

  /** Replace the given hits by `repl`: one undo step. Returns how many were replaced. */
  async replaceHits(hits, repl) {
    this.#commitEditor();
    const byKey = new Map();
    for (const h of hits) { if (!byKey.has(h.key)) byKey.set(h.key, []); byKey.get(h.key).push(h); }
    const prepared = [];
    for (const [key, list] of byKey) {
      const num = list[0].page;
      const o = this.layers.get(num);
      const seg = [...(o.segs || []), ...this.#newSegs(num)].find((q) => q.key === key);
      if (!seg) continue;
      let rec = this.edits.get(key);
      if (!rec) rec = await this.#newRecord(seg, await this.#canvasOf(num));
      prepared.push({ key, num, rec, list });
    }
    if (!prepared.length) return 0;
    this.#push();
    let count = 0;
    for (const { key, num, rec, list } of prepared) {
      let text = rec.text;
      for (const h of list.slice().sort((a, b) => b.start - a.start)) {
        text = text.slice(0, h.start) + repl + text.slice(h.end);
        count++;
      }
      rec.text = text;
      if (!rec.dirLocked) rec.dir = rec.pageDir || paraDir(text || rec.orig);
      if (rec.isNew) { if (text.trim()) this.edits.set(key, rec); else { this.edits.delete(key); if (this.cur === rec) this.cur = null; } }
      else if (text === rec.orig && !this.#propsChanged(rec)) this.edits.delete(key);
      else this.edits.set(key, rec);
      this.renderPage(num);
    }
    this.dirty = true; this.host.onChange(); this.host.onSelect();
    return count;
  }

  // ------------------------------------------------------------ pictures
  async #detect(num) {
    try {
      if (!this.plDoc) this.plDoc = PL.PDFDocument.load(this.host.bytes(), { updateMetadata: false }).catch(() => null);
      const doc = await this.plDoc; if (!doc) return [];
      return pageImages(doc, doc.getPages()[num - 1]);
    } catch (e) { console.warn(e); return []; }
  }

  /** Page-space rect (y up) → box on screen in page points (y down). */
  #dRect(o, r) {
    const a = o.vp.convertToViewportPoint(r.x0, r.y0), b = o.vp.convertToViewportPoint(r.x1, r.y1);
    return { x0: Math.min(a[0], b[0]), y0: Math.min(a[1], b[1]), x1: Math.max(a[0], b[0]), y1: Math.max(a[1], b[1]) };
  }
  #place(el, D, k) {
    el.style.left = D.x0 * k + "px"; el.style.top = D.y0 * k + "px";
    el.style.width = (D.x1 - D.x0) * k + "px"; el.style.height = (D.y1 - D.y0) * k + "px";
  }
  #origKey(r) { return `p${r.page}:i${r.isCopy ? r.srcIdx : r.idx}`; }

  /** Cut the picture out of the rendered page (preview while it is moved) and remember the page colour around it. */
  #capture(num, d) {
    const key = `p${num}:i${d.idx}`;
    if (this.imgBmp.has(key)) return;
    const o = this.layers.get(num); const canvas = o && o.p.canvas;
    const out = { url: "", bg: "#ffffff" };
    try {
      const D = this.#dRect(o, d.rect), W = o.vp.width, H = o.vp.height;
      const f = canvas.width / W;
      const sx = Math.max(0, Math.round(D.x0 * f)), sy = Math.max(0, Math.round(D.y0 * f));
      const sw = Math.max(1, Math.min(canvas.width - sx, Math.round((D.x1 - D.x0) * f))), sh = Math.max(1, Math.min(canvas.height - sy, Math.round((D.y1 - D.y0) * f)));
      const c = document.createElement("canvas"); c.width = sw; c.height = sh;
      c.getContext("2d").drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
      out.url = c.toDataURL("image/png");
      // page colour = most common colour of thin strips just outside the picture
      const votes = new Map(), g = 2.5;
      for (const [a, b, c2, d2] of [[D.x0 - g, D.y0, D.x0 - 0.5, D.y1], [D.x1 + 0.5, D.y0, D.x1 + g, D.y1], [D.x0, D.y0 - g, D.x1, D.y0 - 0.5], [D.x0, D.y1 + 0.5, D.x1, D.y1 + g]]) {
        if (a < 0 || b < 0 || c2 > W || d2 > H) continue;
        const bgc = sampleColors(canvas, a / W, b / H, c2 / W, d2 / H).bg;
        votes.set(bgc, (votes.get(bgc) || 0) + 1);
      }
      let best = 0; for (const [col, n] of votes) if (n > best) { best = n; out.bg = col; }
    } catch { /* canvas not readable: no preview of the moved picture */ }
    this.imgBmp.set(key, out);
  }

  /** The record of a detected picture (made when the user first changes it). */
  #ensureRec(num, d) {
    const key = `p${num}:i${d.idx}`;
    let r = this.imgs.get(key);
    if (!r) {
      this.#capture(num, d);
      r = { key, page: num, idx: d.idx, srcIdx: d.idx, isCopy: false, kind: d.kind, aligned: d.aligned, deleted: false, repl: null,
        x0: d.rect.x0, y0: d.rect.y0, x1: d.rect.x1, y1: d.rect.y1, ox0: d.rect.x0, oy0: d.rect.y0, ox1: d.rect.x1, oy1: d.rect.y1 };
      this.imgs.set(key, r);
    }
    return r;
  }
  #detected(key) {
    const m = /^p(\d+):i(\d+)$/.exec(key); if (!m) return null;
    const o = this.layers.get(+m[1]);
    const d = o && (o.imgs || []).find((x) => x.idx === +m[2]);
    return d ? { num: +m[1], d } : null;
  }
  /** Record for a key, creating it for an untouched detected picture. */
  #recOf(key) {
    if (this.imgs.has(key)) return this.imgs.get(key);
    const f = this.#detected(key); return f ? this.#ensureRec(f.num, f.d) : null;
  }
  get imgCur() { return this.curImg ? (this.imgs.get(this.curImg) || (() => { const f = this.#detected(this.curImg); return f ? { key: this.curImg, page: f.num, aligned: f.d.aligned, x0: f.d.rect.x0, x1: f.d.rect.x1, y0: f.d.rect.y0, y1: f.d.rect.y1, untouched: true } : null; })()) : null; }

  #renderImages(num, o, k) {
    if (!o.vp) return;
    const mk = (cls) => { const e = document.createElement("div"); e.className = cls; return e; };
    const show = (key, rect, rec) => {
      const el = mk("eimg" + (this.curImg === key ? " sel" : ""));
      el.dataset.key = key;
      if (rec && (rec.isCopy || rec.srcIdx === -1)) el.classList.add("user");   // added by the user: sits above the text
      this.#place(el, this.#dRect(o, rect), k);
      const cropping = this.cropMode && this.curImg === key;
      if (rec) {
        const src = rec.repl ? (this.imgData.get(rec.repl) || {}).url : (this.imgBmp.get(this.#origKey(rec)) || {}).url;
        if (src && (hasShape(rec.ori, rec.crop) || cropping)) {
          // turned / flipped / cropped: the whole picture sits in a clipping window that is the visible part
          const DV = this.#dRect(o, rect), DF = this.#dRect(o, fullRect(rect, rec.crop));
          const ori = rec.ori || { r: 0, f: 0 }, odd = ori.r % 2 === 1;
          const fw = (DF.x1 - DF.x0) * k, fh = (DF.y1 - DF.y0) * k;
          const pw = odd ? fh : fw, ph = odd ? fw : fh;
          const cx = ((DF.x0 + DF.x1) / 2 - DV.x0) * k, cy = ((DF.y0 + DF.y1) / 2 - DV.y0) * k;
          const pic = (dim) => {
            const p = mk("eimg-pic" + (dim ? " dim" : ""));
            p.style.cssText += `;left:${cx - pw / 2}px;top:${cy - ph / 2}px;width:${pw}px;height:${ph}px;background-image:url("${src}");background-size:${rec.repl ? "contain" : "100% 100%"};transform:rotate(${ori.r * 90}deg) scaleX(${ori.f ? -1 : 1})`;
            return p;
          };
          if (cropping) el.append(pic(true));
          const win = mk("eimg-clip"); win.append(pic(false)); el.append(win);
          el.classList.add("shaped");
        } else if (src) {
          el.style.backgroundImage = `url("${src}")`;
          el.style.backgroundSize = rec.repl ? "contain" : "100% 100%";
          el.classList.add("filled");
        }
      }
      if (cropping) { el.classList.add("cropping"); el.addEventListener("dblclick", (ev) => { ev.preventDefault(); ev.stopPropagation(); this.endCrop(true); }); }
      o.box.append(el);
      if (this.curImg === key) this.#imgHandles(el, key, num, rec ? rec.aligned !== false : true);
    };
    for (const d of o.imgs || []) {
      const key = `p${num}:i${d.idx}`, rec = this.imgs.get(key);
      if (rec) {
        const cv = mk("eimg-cover"); cv.style.background = (this.imgBmp.get(key) || {}).bg || "#fff";
        this.#place(cv, this.#dRect(o, { x0: rec.ox0, y0: rec.oy0, x1: rec.ox1, y1: rec.oy1 }), k);
        o.box.append(cv);
        if (!rec.deleted) show(key, rec, rec);
      } else show(key, d.rect, null);
    }
    for (const rec of this.imgs.values()) if (rec.page === num && (rec.isCopy || rec.srcIdx === -1) && !rec.deleted) show(rec.key, rec, rec);
  }

  #imgHandles(el, key, num, aligned) {
    if (!aligned) return;
    for (const c of ["nw", "ne", "sw", "se", "n", "s", "e", "w"]) {
      const h = document.createElement("div");
      h.className = "ehandle " + c; h.dataset.c = c;
      h.addEventListener("pointerdown", (ev) => { ev.preventDefault(); ev.stopPropagation(); this.#imgDrag(ev, key, num, c); });
      el.append(h);
    }
  }

  #selectImg(key) {
    this.#commitEditor();
    this.cur = null; this.curImg = key; this.cropMode = false;
    this.layers.forEach((o, n) => this.renderPage(n));
    this.host.onSelect();
  }

  /** Drag a picture: "move" (Shift: straight line, Ctrl: copy) or a handle (corners keep the proportions, Shift frees them). */
  #imgDrag(ev, key, num, how) {
    const o = this.layers.get(num), k = this.#k;
    const start = { x: ev.clientX, y: ev.clientY };
    let rec = this.imgs.get(key) || (() => { const f = this.#detected(key); return f ? { key, page: num, aligned: f.d.aligned, ...f.d.rect, untouched: true } : null; })();
    if (!rec) return;
    const orig = { x0: rec.x0, y0: rec.y0, x1: rec.x1, y1: rec.y1 };
    const F0 = fullRect(orig, rec.crop);
    let target = null, moved = false;
    const w0 = Math.max(1e-3, orig.x1 - orig.x0), h0 = Math.max(1e-3, orig.y1 - orig.y0);
    const mv = (m) => {
      const dx = (m.clientX - start.x) / k, dy = -(m.clientY - start.y) / k;
      if (!moved) {
        if (Math.hypot(dx, dy) * k < 3) return;
        moved = true; if (!this.cropMode) this.#push();
        const base = this.#recOf(key);
        if (how === "move" && isCtrl(m)) {                 // Ctrl: copy, drag the copy
          const ck = `p${num}:c${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
          target = { ...base, key: ck, isCopy: true, idx: -1, srcIdx: base.srcIdx === undefined ? base.idx : base.srcIdx, deleted: false, repl: base.repl };
          if (base.srcIdx === -1) { target.srcIdx = -1; target.isCopy = false; }
          this.imgs.set(ck, target); this.curImg = ck; key = ck;
          // the copy starts where the original is; the original stays put
          target.x0 = orig.x0; target.y0 = orig.y0; target.x1 = orig.x1; target.y1 = orig.y1;
        } else target = base;
      }
      let n = { ...orig };
      if (how === "move") {
        let mx = dx, my = dy;
        if (m.shiftKey) { if (Math.abs(dx) >= Math.abs(dy)) my = 0; else mx = 0; }
        n = { x0: orig.x0 + mx, x1: orig.x1 + mx, y0: orig.y0 + my, y1: orig.y1 + my };
      } else {
        if (how.includes("w")) n.x0 = Math.min(orig.x0 + dx, orig.x1 - 4);
        if (how.includes("e")) n.x1 = Math.max(orig.x1 + dx, orig.x0 + 4);
        if (how.includes("s")) n.y0 = Math.min(orig.y0 + dy, orig.y1 - 4);
        if (how.includes("n")) n.y1 = Math.max(orig.y1 + dy, orig.y0 + 4);
        if (how.length === 2 && !m.shiftKey && !this.cropMode) {                              // corner: keep the proportions
          const f = Math.max(0.05, Math.max((n.x1 - n.x0) / w0, (n.y1 - n.y0) / h0));
          const fx = how.includes("w") ? orig.x1 : orig.x0, fy = how.includes("s") ? orig.y1 : orig.y0;
          n = {
            x0: how.includes("w") ? fx - w0 * f : fx, x1: how.includes("w") ? fx : fx + w0 * f,
            y0: how.includes("s") ? fy - h0 * f : fy, y1: how.includes("s") ? fy : fy + h0 * f,
          };
        }
      }
      if (this.cropMode && how !== "move") {                               // handles move the crop edges, inside the whole picture
        const F = F0;
        n.x0 = Math.max(F.x0, Math.min(n.x0, orig.x1 - 4)); n.x1 = Math.min(F.x1, Math.max(n.x1, orig.x0 + 4));
        n.y0 = Math.max(F.y0, Math.min(n.y0, orig.y1 - 4)); n.y1 = Math.min(F.y1, Math.max(n.y1, orig.y0 + 4));
        const fw = F.x1 - F.x0, fh = F.y1 - F.y0;
        target.crop = { l: (n.x0 - F.x0) / fw, r: (F.x1 - n.x1) / fw, b: (n.y0 - F.y0) / fh, t: (F.y1 - n.y1) / fh };
      }
      Object.assign(target, n);
      this.dirty = true; this.layers.forEach((oo, nn) => this.renderPage(nn)); this.host.onChange();
    };
    const up = () => {
      document.removeEventListener("pointermove", mv, true); document.removeEventListener("pointerup", up, true);
      if (moved) this.host.onSelect();
    };
    document.addEventListener("pointermove", mv, true); document.addEventListener("pointerup", up, true);
  }

  // ---- turn / flip / crop the selected picture
  /** Change the selected picture's shape; fn gets {full, crop, ori} and returns the new ones. */
  #reshape(fn) {
    const r = this.curImg && this.#recOf(this.curImg);
    if (!r || r.aligned === false) return;
    this.#push();
    const crop = { l: 0, t: 0, r: 0, b: 0, ...(r.crop || {}) };
    const out = fn({ full: fullRect(r, crop), crop, ori: { r: 0, f: 0, ...(r.ori || {}) } });
    const F = out.full, c = out.crop;
    r.ori = out.ori; r.crop = c;
    const W = F.x1 - F.x0, H = F.y1 - F.y0;
    r.x0 = F.x0 + c.l * W; r.x1 = F.x1 - c.r * W; r.y1 = F.y1 - c.t * H; r.y0 = F.y0 + c.b * H;
    this.dirty = true; this.layers.forEach((o, n) => this.renderPage(n)); this.host.onChange(); this.host.onSelect();
  }
  /** Quarter turn: dir 1 = clockwise, -1 = counter-clockwise. */
  rotateImage(dir) {
    this.#reshape(({ full, crop, ori }) => {
      const cx = (full.x0 + full.x1) / 2, cy = (full.y0 + full.y1) / 2, w = full.x1 - full.x0, h = full.y1 - full.y0;
      const c = dir > 0 ? { l: crop.b, t: crop.l, r: crop.t, b: crop.r } : { l: crop.t, t: crop.r, r: crop.b, b: crop.l };
      return { full: { x0: cx - h / 2, x1: cx + h / 2, y0: cy - w / 2, y1: cy + w / 2 }, crop: c, ori: { r: (ori.r + (dir > 0 ? 1 : 3)) % 4, f: ori.f } };
    });
  }
  flipImage(axis) {
    this.#reshape(({ full, crop, ori }) => {
      // flip left-right: mirror, so the turn count reverses; up-down = half turn + left-right
      const flipH = (o) => ({ r: (4 - o.r) % 4, f: o.f ^ 1 });
      if (axis === "h") return { full, crop: { ...crop, l: crop.r, r: crop.l }, ori: flipH(ori) };
      return { full, crop: { ...crop, t: crop.b, b: crop.t }, ori: flipH({ r: (ori.r + 2) % 4, f: ori.f }) };
    });
  }
  /** Start cropping the selected picture; pressing again (or Enter / double-click) applies it, Esc cancels. */
  toggleCrop() {
    if (this.cropMode) { this.endCrop(true); return; }
    if (!this.curImg) return;
    const r = this.#recOf(this.curImg); if (!r || r.aligned === false) return;
    this.#push();                                  // one undo step for the whole crop session
    this.cropMode = true;
    this.layers.forEach((o, n) => this.renderPage(n)); this.host.onSelect();
  }
  endCrop(apply) {
    if (!this.cropMode) return;
    if (!apply) { this.#restore(this.undoStack.pop()); return; }   // Esc: back to how it was before cropping
    this.cropMode = false;
    if (this.undoStack.length && this.undoStack[this.undoStack.length - 1] === this.#snap()) this.undoStack.pop();   // nothing changed
    this.layers.forEach((o, n) => this.renderPage(n)); this.host.onSelect(); this.host.onChange();
  }
  resetImageShape() {
    const r = this.curImg && this.#recOf(this.curImg); if (!r || !(hasShape(r.ori, r.crop))) return;
    this.#reshape(({ full, ori }) => {
      const odd = ori.r % 2 === 1, cx = (full.x0 + full.x1) / 2, cy = (full.y0 + full.y1) / 2;
      const w = full.x1 - full.x0, h = full.y1 - full.y0, W = odd ? h : w, H = odd ? w : h;
      return { full: { x0: cx - W / 2, x1: cx + W / 2, y0: cy - H / 2, y1: cy + H / 2 }, crop: { l: 0, t: 0, r: 0, b: 0 }, ori: { r: 0, f: 0 } };
    });
  }
  get imageShape() { const r = this.curImg && this.imgs.get(this.curImg); return r ? { shaped: hasShape(r.ori, r.crop), cropping: this.cropMode } : { shaped: false, cropping: this.cropMode }; }

  /** The changes to write into the PDF. */
  imageEdits() {
    const recs = [...this.imgs.values()].filter((r) => !(r.deleted && (r.isCopy || r.srcIdx === -1)));
    const data = new Map();
    for (const r of recs) if (r.repl && this.imgData.has(r.repl)) data.set(r.repl, this.imgData.get(r.repl));
    return { recs, data };
  }

  /** Choose a picture file and use it (replace the selected picture, or add a new one on the current page). */
  async #loadFile(file) {
    const { canvas } = await fileToCanvas(file);
    const big = canvas.width * canvas.height > 4e6;
    const url = canvas.toDataURL(big ? "image/jpeg" : "image/png", 0.9);
    const bin = atob(url.split(",")[1]); const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const id = "r" + Date.now().toString(36) + Math.floor(Math.random() * 1e4);
    this.imgData.set(id, { bytes, mime: big ? "image/jpeg" : "image/png", w: canvas.width, h: canvas.height, url });
    return id;
  }
  async replaceSelectedImage(file) {
    const cur = this.curImg; if (!cur) return;
    const id = await this.#loadFile(file);
    this.#push();
    const rec = this.#recOf(cur); if (!rec) return;
    rec.repl = id; rec.deleted = false; this.dirty = true;
    this.layers.forEach((o, n) => this.renderPage(n)); this.host.onChange(); this.host.onSelect();
  }
  async insertImage(file) {
    const num = this.view.current || 1;
    const o = this.layers.get(num); if (!o) return;
    if (!o.vp) await this.#ensureSegments(num);
    const id = await this.#loadFile(file);
    const d = this.imgData.get(id);
    const vp = o.vp;
    const [pw, ph] = [Math.abs(vp.viewBox[2] - vp.viewBox[0]), Math.abs(vp.viewBox[3] - vp.viewBox[1])];
    const f = Math.min(1, (pw * 0.4) / d.w, (ph * 0.4) / d.h);
    const w = d.w * f, h = d.h * f;
    const cx = (vp.viewBox[0] + vp.viewBox[2]) / 2, cy = (vp.viewBox[1] + vp.viewBox[3]) / 2;
    this.#push();
    const key = `p${num}:c${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
    this.imgs.set(key, { key, page: num, idx: -1, srcIdx: -1, isCopy: false, aligned: true, deleted: false, repl: id, x0: cx - w / 2, y0: cy - h / 2, x1: cx + w / 2, y1: cy + h / 2, ox0: 0, oy0: 0, ox1: 0, oy1: 0 });
    this.cur = null; this.curImg = key; this.dirty = true;
    this.layers.forEach((oo, n) => this.renderPage(n)); this.host.onChange(); this.host.onSelect();
  }

  // ------------------------------------------------------------ new text (the "add text" tool)
  /** Box of a new text on screen, from its anchor (the click) and measured width w (page points). */
  #dOf(rec, o, w) {
    const align = rec.align || (rec.dir === "rtl" ? "end" : "start");
    const x0 = align === "end" ? rec.x1 - w : align === "center" ? rec.x0 - w / 2 : rec.x0, x1 = x0 + w;
    const n = Math.max(1, String(rec.text || "").split("\n").length);
    const yTop = rec.baseline + rec.size * 0.85, yBot = rec.baseline - (n - 1) * rec.size * LINE_H - rec.size * 0.25;
    const vp = o.vp;
    const c1 = vp.convertToViewportPoint(x0, yBot), c2 = vp.convertToViewportPoint(x1, yTop);
    return { x0: Math.min(c1[0], c2[0]), y0: Math.min(c1[1], c2[1]), x1: Math.max(c1[0], c2[0]), y1: Math.max(c1[1], c2[1]), by: vp.convertToViewportPoint(x0, rec.baseline)[1] };
  }
  #newSegs(num) {
    const o = this.layers.get(num); if (!o || !o.vp) return [];
    const out = [];
    for (const rec of this.edits.values()) {
      if (!rec.isNew || rec.page !== num) continue;
      out.push({ key: rec.key, num, x0: rec.x0, x1: rec.x1, base: rec.baseline, size: rec.size, text: rec.text, isNew: true, styles: {}, items: [], D: this.#dOf(rec, o, rec.w || rec.size * 4) });
      out[out.length - 1].by = out[out.length - 1].D.by;
    }
    return out;
  }
  /** After the text is drawn: make the hover box exactly as wide as the text. */
  #fitNew(el, s, e, o) {
    const t = el.querySelector(".etxt"); if (!t) return;
    const w = Math.max(t.scrollWidth / this.#k, e.size * 0.6);
    if (Math.abs(w - (e.w || 0)) > 0.3) e.w = w;
    s.D = this.#dOf(e, o, e.w); s.by = s.D.by;
    const k = this.#k, pad = 1.5;
    el.style.left = (s.D.x0 - pad) * k + "px"; el.style.width = (s.D.x1 - s.D.x0 + 2 * pad) * k + "px";
    el.style.top = (s.D.y0 - pad) * k + "px"; el.style.height = (s.D.y1 - s.D.y0 + 2 * pad) * k + "px";
  }

  get adding() { return this.#adding; }
  #adding = false;
  setAdding(on) {
    if (on && !this.active) return;
    if (on === this.#adding) return;
    this.#commitEditor();
    this.#adding = on;
    this.layers.forEach((o) => o.layer.classList.toggle("adding", on));
    if (on) { this.cur = null; this.curImg = null; this.layers.forEach((o, n) => this.renderPage(n)); }
    if (this.#onKey) { document.removeEventListener("keydown", this.#onKey, true); this.#onKey = null; }
    if (on) {
      this.#onKey = (ev) => { if (ev.key === "Escape" && !this.editor) { ev.preventDefault(); this.setAdding(false); this.host.onSelect(); } };
      document.addEventListener("keydown", this.#onKey, true);
    }
    this.host.onSelect();
  }
  #onKey = null;
  toggleAdding() { this.setAdding(!this.#adding); }

  /** The line of text nearest to a point (page points on screen): its font, size and colour are copied. */
  #nearest(num, dx, dy) {
    const o = this.layers.get(num); let best = null, bd = Infinity;
    for (const s of o.segs || []) {
      const cx = Math.max(s.D.x0, Math.min(dx, s.D.x1)), cy = Math.max(s.D.y0, Math.min(dy, s.D.y1));
      const d = Math.hypot(cx - dx, (cy - dy) * 1.5);
      if (d < bd) { bd = d; best = s; }
    }
    return best;
  }

  async #addAt(num, ev) {
    const o = this.layers.get(num);
    if (!o || !o.vp) return;
    if (this.view.rotation % 360 !== 0) { this.host.toast("editRotated"); return; }
    const r = o.box.getBoundingClientRect(), k = this.#k;
    const dx = (ev.clientX - r.left) / k, dy = (ev.clientY - r.top) / k;
    if (dx < 0 || dy < 0 || dx > o.vp.width || dy > o.vp.height) return;
    this.#commitEditor();
    const near = this.#nearest(num, dx, dy);
    let base;
    if (near) base = await this.#newRecord(near);
    else base = { size: 12, color: "#000000", bold: false, italic: false, ar: "naskh", lat: "sans", detected: "", detectedSize: 12, dir: document.documentElement.dir === "rtl" ? "rtl" : "ltr" };
    const [px, py] = o.vp.convertToPdfPoint(dx, dy);
    const dir = near ? (near.dir || paraDir(near.text)) : base.dir;
    const rec = {
      ...base, key: `new:${num}:${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`, page: num, isNew: true,
      orig: "", text: "", dir, dirLocked: true, align: null, x0: px, x1: px, baseline: py - base.size * 0.3,
      bg: "transparent", regions: [], w: base.size * 4,
    };
    const seg = { key: rec.key, num, x0: rec.x0, x1: rec.x1, base: rec.baseline, size: rec.size, text: "", isNew: true, styles: {}, items: [], D: this.#dOf(rec, o, rec.w) };
    seg.by = seg.D.by;
    this.#beginEdit(seg, rec);
  }

  /** On-screen fonts for a record: Arabic and Latin, in the order the text direction needs. */
  #fonts(e) {
    const a = FS.preview("ar", e.ar, e.bold, e.italic, e.detected), l = FS.preview("lat", e.lat, e.bold, e.italic, e.detected);
    return { a, l, first: e.dir === "rtl" ? a : l };
  }

  /** Style a text element like the final result (same fonts). */
  #styleText(el, s, e) {
    const k = this.#k;
    const f = this.#fonts(e);
    const fam = e.dir === "rtl" ? `"${f.a.family}","${f.l.family}"` : `"${f.l.family}","${f.a.family}"`;
    const asc = ascentRatio(f.first.family.split('","')[0], f.first.bold, f.first.italic);
    const px = e.size * k;
    const pad = 1.5 * k;
    el.style.position = "absolute";
    el.style.fontFamily = fam + ",sans-serif";
    el.style.fontSize = px + "px";
    el.style.fontWeight = f.first.bold ? "700" : "400";
    el.style.fontStyle = f.first.italic ? "italic" : "normal";
    el.style.color = e.color;
    const lh = e.isNew ? px * LINE_H : px * (asc.a + asc.d);
    el.style.lineHeight = lh + "px";
    el.style.textAlign = (e.align || (e.dir === "rtl" ? "end" : "start")) === "end" ? "right" : (e.align === "center" ? "center" : "left");
    el.style.whiteSpace = "pre";
    el.style.wordSpacing = e.wsp ? (e.wsp * px) + "px" : "";
    el.dir = e.dir;
    this.#fitFlush(el, e);
    el.style.top = ((s.D.y1 - s.D.y0) * 0 + (this.#baselineY(s) - s.D.y0 + 1.5) * k - ((lh - px * (asc.a + asc.d)) / 2 + px * asc.a)) + "px";
    const align = e.align || (e.dir === "rtl" ? "end" : "start");
    el.style.left = el.style.right = "auto"; el.style.transform = "";
    const W = (s.D.x1 - s.D.x0 + 3) * k;
    if (align === "end") el.style.right = pad - 0 + "px";
    else if (align === "center") { el.style.left = W / 2 + "px"; el.style.transform = "translateX(-50%)"; }
    else el.style.left = pad + "px";
    el.style.minWidth = "0";
  }
  /** A justified line keeps its width after an edit: the spaces take up the difference (preview). */
  #fitFlush(el, e) {
    const mode = keepMode(e);
    if (!mode || !el.isConnected || !e.text || e.text.includes("\n")) return;
    const n = (e.text.match(/[ \u00a0]/g) || []).length; if (!n) return;
    const k = this.#k, px = e.size * k;
    el.style.wordSpacing = "0px";
    const nat = el.offsetWidth / k;
    el.style.wordSpacing = (fitWsp(nat, e.x1 - e.x0, n, e.size, e.wsp || 0, mode === "force") * px) + "px";
  }
  #baselineY(s) {   // baseline of the line on screen (page points, from the top)
    if (s.by !== undefined) return s.by;
    return s.D.y1 - 0.25 * s.size;
  }
  #paintText(box, s, e) {
    const t = document.createElement("div");
    t.className = "etxt";
    t.textContent = shownText(e);
    this.#styleText(t, s, e);
    box.append(t);
    this.#fitFlush(t, e);
  }

  // ------------------------------------------------------------ editing
  async #newRecord(s, canvasIn) {
    await FS.initFonts();            // installed fonts known before the line's font is matched
    const o = this.layers.get(s.num);
    const page = await this.view.pdf.getPage(s.num);
    let fobj = null;
    try { if (page.commonObjs.has(s.fontName)) fobj = page.commonObjs.get(s.fontName); } catch { /* not loaded */ }
    const css = (s.styles && s.styles.fontFamily) || "";
    const d = describeFont(fobj?.name || "", {
      bold: fobj ? !!(fobj.bold || fobj.black) : undefined, italic: fobj ? !!fobj.italic : undefined,
      mono: fobj?.isMonospace || /monospace/.test(css), serif: fobj?.isSerifFont || /\bserif\b/.test(css) && !/sans/.test(css),
    });
    let col = { bg: "#ffffff", color: "#000000" };
    const canvas = canvasIn || o.p.div.querySelector("canvas");
    if (canvas && this.view.rotation === 0) col = sampleColors(canvas, ...s.fx);
    // the same font installed in Windows (or one the user chose for it before) is used for the role of this line's text
    const hasAr = [...s.text].some((c) => isArabicCp(c.codePointAt(0)));
    // each role (Arabic / Latin) takes the font that really carries those letters in this line
    const objOf = (name) => { try { return page.commonObjs.has(name) ? page.commonObjs.get(name) : null; } catch { return null; } };
    const roleFont = async (name, wantAr) => {
      const fo = name === s.fontName ? fobj : objOf(name);
      const dd = describeFont(fo?.name || "", {
        bold: fo ? !!(fo.bold || fo.black) : undefined, italic: fo ? !!fo.italic : undefined,
        mono: fo?.isMonospace, serif: fo?.isSerifFont,
      });
      return { d: dd, m: await FS.matchFont(fo?.name || "", fo?.data, wantAr) };
    };
    const m = await FS.matchFont(fobj?.name || "", fobj?.data, hasAr);
    let ar = m.ar || (m.sys && hasAr ? m.sys : d.ar), lat = m.lat || (m.sys && !hasAr ? m.sys : d.lat);
    if (s.arFont && s.arFont !== s.fontName) { const r = await roleFont(s.arFont, true); ar = r.m.ar || r.m.sys || r.d.ar; }
    if (s.latFont && s.latFont !== s.fontName) { const r = await roleFont(s.latFont, false); lat = r.m.lat || r.m.sys || r.d.lat; }
    return {
      key: s.key, page: s.num, orig: s.text, text: s.text, digits: s.digits || "",
      dir: s.dir || paraDir(s.text), pageDir: s.dir || null, align: null,
      x0: s.x0, x1: s.x1, baseline: s.base, size: snapSize(s.size),
      color: col.color, bg: col.bg, bold: d.bold, italic: d.italic, ar, lat,
      detected: d.name || (fobj ? "?" : ""), detectedSize: snapSize(s.size),
      regions: this.#regionsOf(s), wsp: s.wsp || 0, flush: !!s.flush,
    };
  }

  /** Where the old text must be cut out: one band per baseline (raised/lowered letters have their own). */
  #regionsOf(s) {
    const m = Math.max(5, s.size * 0.5);
    const bands = [];
    for (const it of s.items) {
      let b = bands.find((q) => Math.abs(q.y - it.y) < 1.5);
      if (!b) { b = { y: it.y, items: [] }; bands.push(b); }
      b.items.push(it);
    }
    return bands.map((b) => {
      const lead = Math.abs(b.y - s.base) < 1.5, h = s.size * (lead ? 0.35 : 0.25);
      return { x0: Math.min(...b.items.map((i) => i.x)) - m, x1: Math.max(...b.items.map((i) => i.x + i.w)) + m, y0: b.y - h, y1: b.y + h, items: b.items };
    });
  }

  /** How far (page points) the cover may reach above and below the line box: descenders (ج ع ق) and marks poke out of it. */
  #reach(o, s) {
    let up = s.size * 0.12, down = s.size * 0.28;
    for (const n of o.segs || []) {
      if (n === s || n.D.x1 < s.D.x0 || n.D.x0 > s.D.x1) continue;
      if (n.D.y0 >= s.D.y1 - 0.5) down = Math.min(down, Math.max(0, n.D.y0 - s.D.y1 - 0.5));
      else if (n.D.y1 <= s.D.y0 + 0.5) up = Math.min(up, Math.max(0, s.D.y0 - n.D.y1 - 0.5));
    }
    return { up, down };
  }
  #addCover(el, o, s, bg) {
    const { up, down } = this.#reach(o, s), k = this.#k;
    const c = document.createElement("div");
    c.className = "ecover";
    c.style.cssText = `position:absolute;left:0;right:0;top:${-up * k}px;bottom:${-down * k}px;background:${bg};pointer-events:none`;
    el.prepend(c);
  }
  /** The open editor follows a change of the page scale (zoom, fit-to-width after a panel opens) instead of keeping the old size. */
  #rescaleEditor(o) {
    const ed = this.editor; if (!ed) return;
    const { el, seg: s, rec } = ed, k = this.#k, pad = 1.5;
    if (ed.k === k) return;
    ed.k = k;
    el.style.left = (s.D.x0 - pad) * k + "px"; el.style.top = (s.D.y0 - pad) * k + "px";
    el.style.width = (s.D.x1 - s.D.x0 + 2 * pad) * k + "px"; el.style.height = (s.D.y1 - s.D.y0 + 2 * pad) * k + "px";
    const c = el.querySelector(".ecover");
    if (c) { const { up, down } = this.#reach(o, s); c.style.top = -up * k + "px"; c.style.bottom = -down * k + "px"; }
    this.#styleText(ed.ed, s, rec);
  }
  /** Grab bars along the frame of a line: dragging them moves the line (Ctrl: a copy). */
  #addEdges(el, s) {
    for (const c of ["t", "b", "l", "r"]) {
      const g = document.createElement("div");
      g.className = "eedge " + c; g.dataset.key = s.key;
      el.append(g);
    }
  }

  /** Drag a line by its frame: the old text is removed and the line becomes a free text at the new place. */
  async #lineMove(ev, s, num) {
    this.#commitEditor();
    const start = { x: ev.clientX, y: ev.clientY };
    const rec0 = this.edits.get(s.key) || await this.#newRecord(s);
    const copy = isCtrl(ev);
    let done = false;
    const mv = (m) => {
      if (done || Math.hypot(m.clientX - start.x, m.clientY - start.y) < 3) return;
      done = true; clean();
      this.#push();
      const o = this.layers.get(num);
      const w = Math.max(rec0.size * 0.6, s.D.x1 - s.D.x0);
      const nr = {
        ...rec0, key: `new:${num}:${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`, page: num, isNew: true,
        orig: "", dirLocked: true, bg: "transparent", regions: [], touched: true, w,
      };
      if (!isCtrl(m)) { rec0.text = ""; this.edits.set(rec0.key, rec0); }   // moved: the old text goes away
      this.edits.set(nr.key, nr); this.cur = nr; this.curImg = null; this.dirty = true;
      this.renderPage(num); this.host.onChange(); this.host.onSelect();
      this.#startDrag({ clientX: start.x, clientY: start.y }, nr, num, "move", true);
      // hand the pointer over: replay this move so the drag follows it from here
      document.dispatchEvent(new PointerEvent("pointermove", { clientX: m.clientX, clientY: m.clientY, shiftKey: m.shiftKey, bubbles: true }));
    };
    const up = () => { if (!done) { done = true; clean(); this.#beginEdit(s); } };
    const clean = () => { document.removeEventListener("pointermove", mv, true); document.removeEventListener("pointerup", up, true); };
    document.addEventListener("pointermove", mv, true); document.addEventListener("pointerup", up, true);
  }

  #onDown(e, num) {
    if (!this.active) return;
    if (e.button === 2) { if (this.#adding) { e.preventDefault(); this.setAdding(false); } return; }
    const edge = e.button === 0 && !this.#adding ? e.target.closest?.(".eedge") : null;
    if (edge) {                                                      // frame of an existing line: move it
      const se = [...(this.layers.get(num).segs || [])].find((x) => x.key === edge.dataset.key);
      if (se) { e.preventDefault(); e.stopPropagation(); this.#lineMove(e, se, num); return; }
    }
    if (this.editor && this.editor.el.contains(e.target)) return;   // clicking inside the open editor
    let el = e.target.closest(".eseg");
    if (!el && e.altKey && e.button === 0 && !this.#adding && e.target.closest?.(".eimg.user")) {   // Alt: the text under a picture
      el = document.elementsFromPoint(e.clientX, e.clientY).find((n) => n.classList?.contains("eseg")) || null;
    }
    const s = el ? [...(this.layers.get(num).segs || []), ...this.#newSegs(num)].find((x) => x.key === el.dataset.key) : null;
    if (s && s.isNew && e.button === 0) {                           // a new text: select it, drag to move
      e.preventDefault(); e.stopPropagation();
      this.#commitEditor();
      const rec = this.edits.get(s.key); if (!rec) return;
      if (this.cur !== rec || this.curImg) { this.cur = rec; this.curImg = null; this.layers.forEach((oo, nn) => this.renderPage(nn)); this.host.onSelect(); }
      this.#startDrag(e, rec, num, "move");
      return;
    }
    if (this.#adding) { e.preventDefault(); e.stopPropagation(); this.#addAt(num, e); return; }
    const ie = !s && e.button === 0 ? e.target.closest(".eimg") : null;
    if (ie) {                                                        // a picture: select it, drag to move
      e.preventDefault(); e.stopPropagation();
      const key = ie.dataset.key;
      if (this.curImg !== key) this.#selectImg(key);
      this.#imgDrag(e, key, num, "move");
      return;
    }
    if (!s) return;
    e.preventDefault(); e.stopPropagation();
    this.#beginEdit(s);
  }

  #onDbl(e, num) {
    if (!this.active || this.editor) return;
    const el = e.target.closest(".eseg"); if (!el) return;
    const s = this.#newSegs(num).find((x) => x.key === el.dataset.key);
    if (s) { e.preventDefault(); this.#beginEdit(s); }
  }

  // ------------------------------------------------------------ selecting, moving, resizing a new text
  #addHandles(el, rec, num) {
    for (const c of ["nw", "ne", "sw", "se"]) {
      const h = document.createElement("div");
      h.className = "ehandle " + c; h.dataset.c = c;
      h.addEventListener("pointerdown", (ev) => { ev.preventDefault(); ev.stopPropagation(); this.#startDrag(ev, rec, num, c); });
      el.append(h);
    }
  }

  /** Box of a new text in page points (y up): {l, r, b, t}. */
  #boxPdf(rec) {
    const w = rec.w || rec.size * 4, align = rec.align || (rec.dir === "rtl" ? "end" : "start");
    const l = align === "end" ? rec.x1 - w : align === "center" ? rec.x0 - w / 2 : rec.x0;
    const n = Math.max(1, String(rec.text || "").split("\n").length);
    return { l, r: l + w, t: rec.baseline + rec.size * 0.85, b: rec.baseline - (n - 1) * rec.size * LINE_H - rec.size * 0.25 };
  }

  /**
   * Drag a new text: "move" (Shift keeps a straight line, Ctrl copies it) or a corner (scales the size).
   * The whole drag is one undo step.
   */
  #startDrag(ev, rec0, num, how, handed = false) {
    const o = this.layers.get(num), k = this.#k;
    const start = { x: ev.clientX, y: ev.clientY };
    const orig = { x0: rec0.x0, x1: rec0.x1, baseline: rec0.baseline, size: rec0.size, w: rec0.w };
    const bx = this.#boxPdf(rec0);
    let target = rec0, moved = false;
    const fixed = how === "move" ? null : { x: how.includes("w") ? bx.r : bx.l, y: how.includes("n") ? bx.b : bx.t };
    const bw = Math.max(1, bx.r - bx.l), bh = Math.max(1, bx.t - bx.b);
    const mv = (m) => {
      const dx = (m.clientX - start.x) / k, dy = (m.clientY - start.y) / k;
      if (!moved) {
        if (Math.hypot(dx, dy) * k < 3) return;
        moved = true;
        if (!handed) this.#push();
        if (how === "move" && !handed && isCtrl(m)) {                       // Ctrl: copy, and drag the copy
          target = { ...rec0, key: `new:${num}:${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}` };
          this.edits.set(target.key, target); this.cur = target;
        }
      }
      if (how === "move") {
        let mx = dx, my = dy;
        if (m.shiftKey) { if (Math.abs(dx) >= Math.abs(dy)) my = 0; else mx = 0; }   // Shift: straight line
        target.x0 = orig.x0 + mx; target.x1 = orig.x1 + mx; target.baseline = orig.baseline - my;
      } else {
        const r = o.box.getBoundingClientRect();
        const [px, py] = o.vp.convertToPdfPoint((m.clientX - r.left) / k, (m.clientY - r.top) / k);
        const f = Math.min(20, Math.max(0.2, Math.max(Math.abs(px - fixed.x) / bw, Math.abs(py - fixed.y) / bh)));
        target.size = Math.max(1, orig.size * f);
        target.x0 = target.x1 = fixed.x + (orig.x0 - fixed.x) * f;
        target.baseline = fixed.y + (orig.baseline - fixed.y) * f;
        target.w = (orig.w || orig.size * 4) * f;
      }
      target.touched = true; this.dirty = true;
      this.renderPage(num); this.host.onChange();
    };
    const up = () => {
      document.removeEventListener("pointermove", mv, true); document.removeEventListener("pointerup", up, true);
      if (moved) {
        if (how !== "move") target.size = Math.round(target.size * 10) / 10;
        this.renderPage(num); this.host.onSelect();
      }
    };
    document.addEventListener("pointermove", mv, true); document.addEventListener("pointerup", up, true);
  }

  hasSelectedNew() { return !!(this.active && !this.editor && ((this.cur && this.cur.isNew && this.edits.has(this.cur.key)) || this.curImg)); }
  /** Arrow keys: move the selected new text (page points). */
  nudge(dx, dy) {
    if (this.curImg) {
      const r = this.#recOf(this.curImg); if (!r) return;
      this.#push(); r.x0 += dx; r.x1 += dx; r.y0 += dy; r.y1 += dy; this.dirty = true;
      this.layers.forEach((o, n) => this.renderPage(n)); this.host.onChange(); return;
    }
    const r = this.cur; if (!r || !r.isNew) return;
    this.#push(); r.x0 += dx; r.x1 += dx; r.baseline -= dy; this.dirty = true;
    this.renderPage(r.page); this.host.onChange();
  }
  editSelected() { if (this.curImg && this.cropMode) { this.endCrop(true); return; } if (this.curImg) { this.host.pickImage && this.host.pickImage(true); return; } const r = this.cur; if (!r || !r.isNew) return; const s = this.#newSegs(r.page).find((x) => x.key === r.key); if (s) this.#beginEdit(s); }
  deselect() { if (this.cropMode) { this.endCrop(false); return; } if (!this.cur && !this.curImg) return; this.cur = null; this.curImg = null; this.layers.forEach((o, n) => this.renderPage(n)); this.host.onSelect(); }
  removeSelected() {
    if (this.curImg) {
      const r = this.#recOf(this.curImg); if (!r) return;
      this.#push();
      if (r.isCopy || r.srcIdx === -1) this.imgs.delete(r.key); else r.deleted = true;
      this.curImg = null; this.cropMode = false; this.dirty = true;
      this.layers.forEach((o, n) => this.renderPage(n)); this.host.onChange(); this.host.onSelect(); return;
    }
    const r = this.cur; if (!r || !r.isNew || !this.edits.has(r.key)) return;
    this.#push(); this.edits.delete(r.key); this.cur = null; this.dirty = true;
    this.renderPage(r.page); this.host.onChange(); this.host.onSelect();
  }
  duplicateSelected() {
    if (this.curImg) {
      const b = this.#recOf(this.curImg); if (!b) return;
      this.#push();
      const ck = `p${b.page}:c${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
      const c = { ...b, key: ck, isCopy: b.srcIdx !== -1, idx: -1, deleted: false, x0: b.x0 + 12, x1: b.x1 + 12, y0: b.y0 - 12, y1: b.y1 - 12 };
      this.imgs.set(ck, c); this.curImg = ck; this.dirty = true;
      this.layers.forEach((o, n) => this.renderPage(n)); this.host.onChange(); this.host.onSelect(); return;
    }
    const r = this.cur; if (!r || !r.isNew) return;
    this.#push();
    const c = { ...r, key: `new:${r.page}:${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`, x0: r.x0 + 10, x1: r.x1 + 10, baseline: r.baseline - 10 };
    this.edits.set(c.key, c); this.cur = c; this.dirty = true;
    this.renderPage(r.page); this.host.onChange(); this.host.onSelect();
  }

  async #beginEdit(s, preset) {
    this.#commitEditor();
    if (this.curImg) { this.curImg = null; this.layers.forEach((o, n) => this.renderPage(n)); }
    let rec = preset || this.edits.get(s.key);
    const existed = !!rec;
    if (!rec) rec = await this.#newRecord(s);
    this.cur = rec;
    const o = this.layers.get(s.num);
    this.renderPage(s.num);
    const old = o.box.querySelector(`.eseg[data-key="${CSS.escape(s.key)}"]`); if (old) old.remove();
    const k = this.#k;
    const el = document.createElement("div");
    el.className = "eseg editing";
    el.dataset.key = s.key;
    const pad = 1.5;
    el.style.left = (s.D.x0 - pad) * k + "px"; el.style.top = (s.D.y0 - pad) * k + "px";
    el.style.width = (s.D.x1 - s.D.x0 + 2 * pad) * k + "px"; el.style.height = (s.D.y1 - s.D.y0 + 2 * pad) * k + "px";
    el.style.background = rec.bg;
    if (!rec.isNew) { this.#addCover(el, o, s, rec.bg); this.#addEdges(el, s); }
    const ed = document.createElement("div");
    ed.className = "etxt etxt-edit";
    ed.contentEditable = "plaintext-only";
    if (ed.contentEditable !== "plaintext-only") ed.contentEditable = "true";
    ed.spellcheck = false;
    ed.textContent = rec.text;
    this.#styleText(ed, s, rec);
    el.append(ed);
    o.box.append(el);
    this.editor = { el, ed, seg: s, rec, existed, before: rec.text, k };
    ed.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        if (ev.shiftKey && rec.isNew) document.execCommand("insertLineBreak");   // Shift+Enter: next line
        else this.#commitEditor();
      }
      else if (ev.key === "Escape") { ev.preventDefault(); this.#cancelEditor(); }
      ev.stopPropagation();
    });
    ed.addEventListener("paste", (ev) => {
      ev.preventDefault();
      let txt = (ev.clipboardData || window.clipboardData).getData("text").replace(/\r/g, "");
      if (!rec.isNew) txt = txt.replace(/\n+/g, " ");
      document.execCommand("insertText", false, txt);
    });
    ed.addEventListener("blur", () => setTimeout(() => { if (this.editor && this.editor.ed === ed && !ed.matches(":focus")) this.#commitEditor(); }, 120));
    ed.focus();
    const r = document.createRange(); r.selectNodeContents(ed);
    const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
    this.host.onSelect();
  }

  /** Text typed in the editor. A new text may have several lines (Shift+Enter); an edited line never does. */
  #typed(ed, multi) {
    const raw = ed.ed.innerText.replace(/\r/g, "");
    return multi ? raw.replace(/\n+$/g, "") : raw.replace(/[\r\n]+/g, " ");
  }

  #cancelEditor() {
    const ed = this.editor; if (!ed) return;
    this.editor = null;
    ed.el.remove();
    this.renderPage(ed.seg.num); this.host.onSelect();
  }

  #commitEditor() {
    const ed = this.editor; if (!ed) return;
    this.editor = null;
    const rec = ed.rec;
    const text = this.#typed(ed, !!rec.isNew);
    const widthPt = ed.ed.scrollWidth / this.#k;      // measured while the editor is still on the page
    ed.el.remove();
    const changed = text !== ed.before;
    if (changed || ed.existed) {
      if (changed) {
        this.#push();
        rec.text = text;
        if (!ed.existed || true) rec.dir = rec.dirLocked ? rec.dir : (rec.pageDir || paraDir(text || rec.orig));
        if (rec.isNew) { if (text.trim()) { rec.w = Math.max(widthPt, rec.size * 0.6); this.edits.set(rec.key, rec); } else { this.edits.delete(rec.key); if (this.cur === rec) this.cur = null; } }
        else if (text === rec.orig && !this.#propsChanged(rec)) this.edits.delete(rec.key); else this.edits.set(rec.key, rec);
        this.dirty = true; this.host.onChange();
      }
    }
    this.renderPage(ed.seg.num); this.host.onSelect();
  }
  #propsChanged(rec) { return !!rec.touched; }

  /** Change a property (font, size, colour…) of the line being edited. */
  setProp(patch) {
    const ed = this.editor;
    const rec = this.cur; if (!rec) return;
    if (ed && ed.rec === rec) {
      // keep what has been typed so far
      const typed = this.#typed(ed, !!rec.isNew);
      Object.assign(rec, patch);
      rec.touched = true; if ("dir" in patch) rec.dirLocked = true;
      this.#styleText(ed.ed, ed.seg, rec);
      ed.el.style.background = rec.bg; const cv = ed.el.querySelector(".ecover"); if (cv) cv.style.background = rec.bg;
      ed.ed.textContent = typed;
      this.edits.set(rec.key, rec);
      if (!this.edits.has(rec.key)) this.edits.set(rec.key, rec);
      this.dirty = true; this.host.onChange();
      return;
    }
    this.#push();
    Object.assign(rec, patch); rec.touched = true; if ("dir" in patch) rec.dirLocked = true;
    this.edits.set(rec.key, rec);
    this.dirty = true;
    this.renderPage(rec.page); this.host.onChange();
  }

  /** Put the original text back. */
  revert() {
    const rec = this.cur; if (!rec) return;
    this.#cancelEditor();
    if (!this.edits.has(rec.key)) return;
    this.#push(); this.edits.delete(rec.key); this.cur = null; this.dirty = true;
    this.renderPage(rec.page); this.host.onChange(); this.host.onSelect();
  }

  /** Remove the text of the line completely. */
  deleteText() {
    const rec = this.cur; if (!rec) return;
    if (rec.isNew) { this.#cancelEditor(); this.removeSelected(); return; }
    if (this.editor) { this.editor.ed.textContent = ""; this.#commitEditor(); }
    else { this.#push(); rec.text = ""; this.edits.set(rec.key, rec); this.dirty = true; this.renderPage(rec.page); this.host.onChange(); }
    this.host.onSelect();
  }
}
