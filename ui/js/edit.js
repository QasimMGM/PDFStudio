// PDFStudio — Edit mode: change the text that is already in a PDF.
//
// Click a line of text → it becomes editable in place (same font, size, colour, direction).
// Nothing in the file changes until you save: the edits live in `TextEdits.edits`, the page
// shows the new text over a cover of the page colour, and edit-save.js does the real work
// (cuts the old text out of the page, writes the new text with correct Arabic shaping).

import { PX } from "./viewer.js";
import { buildModel } from "./textmodel.js";
import { describeFont, paraDir, isArabicCp, LINE_H } from "./textwrite.js";
import * as FS from "./fontsrc.js";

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
    this.ro = new ResizeObserver(() => this.layers.forEach((o, n) => this.layout(n)));
    this.warned = false;
    // fonts finish loading (installed list read, a font file decoded): redraw with the right ones
    this.docDown = (ev) => {
      if (!this.active || !this.cur || !this.cur.isNew || this.editor || this.#adding) return;
      if (ev.target.closest && ev.target.closest(".eseg, .ehandle, #propsBody, #toolstrip, .modal, #palette")) return;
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
  #snap() { return JSON.stringify([...this.edits.values()]); }
  #push() { this.undoStack.push(this.#snap()); this.redoStack = []; if (this.undoStack.length > 100) this.undoStack.shift(); }
  #restore(s) {
    this.edits = new Map(JSON.parse(s).map((e) => [e.key, e]));
    if (this.cur && !this.edits.has(this.cur.key)) this.cur = null;
    this.dirty = true;
    this.layers.forEach((o, n) => this.renderPage(n));
    this.host.onChange(); this.host.onSelect();
  }
  canUndo() { return this.undoStack.length > 0; }
  canRedo() { return this.redoStack.length > 0; }
  undo() { this.#commitEditor(); if (!this.undoStack.length) return; this.redoStack.push(this.#snap()); this.#restore(this.undoStack.pop()); }
  redo() { this.#commitEditor(); if (!this.redoStack.length) return; this.undoStack.push(this.#snap()); this.#restore(this.redoStack.pop()); }
  list() { this.#commitEditor(); return [...this.edits.values()]; }
  count() { return this.edits.size; }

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
  async #ensureSegments(num) {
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
      const items = p.items;
      const segs = [];
      for (const L of model.lines) {
        if (L.angle !== 0) continue;
        const gl = L.idxs.map((i) => items[i]).filter(Boolean).sort((a, b) => a.transform[4] - b.transform[4]);
        const size0 = Math.hypot(gl[0]?.transform[2] || 0, gl[0]?.transform[3] || 0) || 10;
        let group = [], prevEnd = null;
        const flush = () => { if (group.some((it) => it.str.trim())) segs.push(group); group = []; prevEnd = null; };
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
        const text = m.text.replace(/\n+$/g, "").replace(/\n/g, " ");
        if (!text.trim()) continue;
        const key = `${num}:${Math.round(x0)}:${Math.round(base)}`;
        const c1 = vp.convertToViewportPoint(x0, base - size * 0.25), c2 = vp.convertToViewportPoint(x1, base + size * 0.85);
        o.segs.push({
          key, num, x0, x1, base, size, text, fontName: lead.fontName, arFont: bAr.n, latFont: bLat.n, wsp,
          items: g.map((it) => ({ x: it.transform[4], w: it.width, y: it.transform[5] })),
          D: { x0: Math.min(c1[0], c2[0]), y0: Math.min(c1[1], c2[1]), x1: Math.max(c1[0], c2[0]), y1: Math.max(c1[1], c2[1]) },
          fx: [Math.min(c1[0], c2[0]) / vp.width, Math.min(c1[1], c2[1]) / vp.height, Math.max(c1[0], c2[0]) / vp.width, Math.max(c1[1], c2[1]) / vp.height],
          styles: p.tc?.styles?.[lead.fontName] || {},
        });
      }
    } catch (e) { console.warn(e); o.segs = []; }
    this.renderPage(num);
  }

  /** Draw the lines of a page: hover boxes for untouched ones, cover + new text for edited ones. */
  renderPage(num) {
    const o = this.layers.get(num); if (!o) return;
    const k = this.#k;
    const keep = this.editor && this.editor.seg.num === num ? this.editor.el : null;
    [...o.box.children].forEach((c) => { if (c !== keep && !(keep && c.contains(keep))) c.remove(); });
    for (const s of [...(o.segs || []), ...this.#newSegs(num)]) {
      const e = this.edits.get(s.key);
      if (this.editor && this.editor.seg.key === s.key) continue;
      const el = document.createElement("div");
      el.className = "eseg" + (e ? " edited" : "") + (this.cur && this.cur.key === s.key ? " sel" : "");
      el.dataset.key = s.key;
      const pad = 1.5;
      el.style.left = (s.D.x0 - pad) * k + "px"; el.style.top = (s.D.y0 - pad) * k + "px";
      el.style.width = (s.D.x1 - s.D.x0 + 2 * pad) * k + "px"; el.style.height = (s.D.y1 - s.D.y0 + 2 * pad) * k + "px";
      if (e) { el.style.background = e.bg; this.#paintText(el, s, e); }
      o.box.append(el);
      if (e && e.isNew) { this.#fitNew(el, s, e, o); if (this.cur && this.cur.key === s.key && !this.editor) this.#addHandles(el, e, num); }
    }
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
    if (on) { this.cur = null; this.layers.forEach((o, n) => this.renderPage(n)); }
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
    const dir = near ? paraDir(near.text) : base.dir;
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
    el.style.top = ((s.D.y1 - s.D.y0) * 0 + (this.#baselineY(s) - s.D.y0 + 1.5) * k - ((lh - px * (asc.a + asc.d)) / 2 + px * asc.a)) + "px";
    const align = e.align || (e.dir === "rtl" ? "end" : "start");
    el.style.left = el.style.right = "auto"; el.style.transform = "";
    const W = (s.D.x1 - s.D.x0 + 3) * k;
    if (align === "end") el.style.right = pad - 0 + "px";
    else if (align === "center") { el.style.left = W / 2 + "px"; el.style.transform = "translateX(-50%)"; }
    else el.style.left = pad + "px";
    el.style.minWidth = "0";
  }
  #baselineY(s) {   // baseline of the line on screen (page points, from the top)
    if (s.by !== undefined) return s.by;
    return s.D.y1 - 0.25 * s.size;
  }
  #paintText(box, s, e) {
    const t = document.createElement("div");
    t.className = "etxt";
    t.textContent = e.text;
    this.#styleText(t, s, e);
    box.append(t);
  }

  // ------------------------------------------------------------ editing
  async #newRecord(s) {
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
    const canvas = o.p.div.querySelector("canvas");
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
      key: s.key, page: s.num, orig: s.text, text: s.text,
      dir: paraDir(s.text), align: null,
      x0: s.x0, x1: s.x1, baseline: s.base, size: snapSize(s.size),
      color: col.color, bg: col.bg, bold: d.bold, italic: d.italic, ar, lat,
      detected: d.name || (fobj ? "?" : ""), detectedSize: snapSize(s.size),
      regions: this.#regionsOf(s), wsp: s.wsp || 0,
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

  #onDown(e, num) {
    if (!this.active) return;
    if (e.button === 2) { if (this.#adding) { e.preventDefault(); this.setAdding(false); } return; }
    if (this.editor && this.editor.el.contains(e.target)) return;   // clicking inside the open editor
    const el = e.target.closest(".eseg");
    const s = el ? [...(this.layers.get(num).segs || []), ...this.#newSegs(num)].find((x) => x.key === el.dataset.key) : null;
    if (s && s.isNew && e.button === 0) {                           // a new text: select it, drag to move
      e.preventDefault(); e.stopPropagation();
      this.#commitEditor();
      const rec = this.edits.get(s.key); if (!rec) return;
      if (this.cur !== rec) { this.cur = rec; this.renderPage(num); this.host.onSelect(); }
      this.#startDrag(e, rec, num, "move");
      return;
    }
    if (this.#adding) { e.preventDefault(); e.stopPropagation(); this.#addAt(num, e); return; }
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
  #startDrag(ev, rec0, num, how) {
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
        this.#push();
        if (how === "move" && (m.ctrlKey || m.metaKey)) {                       // Ctrl: copy, and drag the copy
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

  hasSelectedNew() { return !!(this.active && this.cur && this.cur.isNew && this.edits.has(this.cur.key) && !this.editor); }
  /** Arrow keys: move the selected new text (page points). */
  nudge(dx, dy) {
    const r = this.cur; if (!r || !r.isNew) return;
    this.#push(); r.x0 += dx; r.x1 += dx; r.baseline -= dy; this.dirty = true;
    this.renderPage(r.page); this.host.onChange();
  }
  editSelected() { const r = this.cur; if (!r || !r.isNew) return; const s = this.#newSegs(r.page).find((x) => x.key === r.key); if (s) this.#beginEdit(s); }
  deselect() { if (!this.cur) return; this.cur = null; this.layers.forEach((o, n) => this.renderPage(n)); this.host.onSelect(); }
  removeSelected() {
    const r = this.cur; if (!r || !r.isNew || !this.edits.has(r.key)) return;
    this.#push(); this.edits.delete(r.key); this.cur = null; this.dirty = true;
    this.renderPage(r.page); this.host.onChange(); this.host.onSelect();
  }
  duplicateSelected() {
    const r = this.cur; if (!r || !r.isNew) return;
    this.#push();
    const c = { ...r, key: `new:${r.page}:${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`, x0: r.x0 + 10, x1: r.x1 + 10, baseline: r.baseline - 10 };
    this.edits.set(c.key, c); this.cur = c; this.dirty = true;
    this.renderPage(r.page); this.host.onChange(); this.host.onSelect();
  }

  async #beginEdit(s, preset) {
    this.#commitEditor();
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
    const ed = document.createElement("div");
    ed.className = "etxt etxt-edit";
    ed.contentEditable = "plaintext-only";
    if (ed.contentEditable !== "plaintext-only") ed.contentEditable = "true";
    ed.spellcheck = false;
    ed.textContent = rec.text;
    this.#styleText(ed, s, rec);
    el.append(ed);
    o.box.append(el);
    this.editor = { el, ed, seg: s, rec, existed, before: rec.text };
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
        if (!ed.existed || true) rec.dir = rec.dirLocked ? rec.dir : paraDir(text || rec.orig);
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
      ed.el.style.background = rec.bg;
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
