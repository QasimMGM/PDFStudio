// PDFStudio — document view: lays out the pages of one PDF, renders only the
// pages near the screen, keeps a selectable text layer on each page, follows
// internal links, and handles zoom / rotation / view modes.

import * as pdfjsLib from "../vendor/pdfjs/pdf.min.mjs";
import { buildModel, textForItems } from "./textmodel.js";
import { enrichItems } from "./pageinfo.js";

const VENDOR = new URL("../vendor/pdfjs/", import.meta.url).href;
pdfjsLib.GlobalWorkerOptions.workerSrc = VENDOR + "pdf.worker.min.mjs";
export { pdfjsLib };

export const PX = 96 / 72;              // CSS pixels per PDF point
const PAD = 24, GAP = 16, SPREAD_GAP = 12;
const MAX_CANVAS_PIXELS = 16_000_000;
const KEEP_RENDERED = 24;        // canvases kept in memory
export const MIN_SCALE = 0.1, MAX_SCALE = 8;

export function loadDocument(bytes, onPassword) {
  const task = pdfjsLib.getDocument({
    data: bytes,
    cMapUrl: VENDOR + "cmaps/",
    cMapPacked: true,
    standardFontDataUrl: VENDOR + "standard_fonts/",
    wasmUrl: VENDOR + "wasm/",
    iccUrl: VENDOR + "iccs/",
    isEvalSupported: false,
    enableXfa: false,
    fontExtraProperties: true,      // lets Edit mode read the PDF's own font file to find the same font in Windows
  });
  if (onPassword) task.onPassword = onPassword;
  return task;
}

export class DocView {
  constructor(host, pdf, opts = {}) {
    this.pdf = pdf;
    this.opts = opts;
    this.n = pdf.numPages;
    this.zoomMode = opts.zoom || "fit-width";
    this.scale = 1;
    this.rotation = 0;
    this.view = opts.view || "continuous";
    this.spreadRtl = !!opts.spreadRtl;
    this.current = 1;
    this.renderQueue = new Set();
    this.rendering = 0;
    this.visible = new Set();
    this.destroyed = false;
    this.onPageChange = opts.onPageChange || (() => {});
    this.onZoomChange = opts.onZoomChange || (() => {});
    this.onTextLayer = opts.onTextLayer || (() => {});
    this.onPage = opts.onPage || (() => {});

    this.el = document.createElement("div");
    this.el.className = "doc-view";
    this.el.dir = "ltr";
    this.el.tabIndex = 0;
    this.pagesEl = document.createElement("div");
    this.pagesEl.className = "pages";
    this.el.append(this.pagesEl);
    host.append(this.el);

    this.pages = [];
    for (let i = 1; i <= this.n; i++) {
      const div = document.createElement("div");
      div.className = "page";
      div.dataset.page = i;
      div.innerHTML = '<div class="page-loading"></div>';
      this.pages.push({ num: i, div, baseW: 612 * PX, baseH: 792 * PX, known: false,
        canvas: null, renderedScale: 0, task: null, textDiv: null, textKey: "", linkDiv: null, links: null });
    }

    this.io = new IntersectionObserver((entries) => this.#onIntersect(entries), { root: this.el, rootMargin: "900px 0px" });
    this.pages.forEach((p) => this.io.observe(p.div));

    this.el.addEventListener("scroll", () => this.#onScroll(), { passive: true });
    this.el.addEventListener("copy", (e) => this.#onCopy(e));
    this.el.addEventListener("wheel", (e) => this.#onWheel(e), { passive: false });
    this.ro = new ResizeObserver(() => {
      if (this.el.hidden || !this.el.clientWidth) return;
      if (typeof this.zoomMode === "string") this.#applyZoom(this.zoomMode, null, true);
    });
    this.ro.observe(this.el);
  }

  async init() {
    await this.#measure(1);
    this.pages.forEach((p) => { if (!p.known) { p.baseW = this.pages[0].baseW; p.baseH = this.pages[0].baseH; } });
    this.#buildRows();
    this.#applyZoom(this.zoomMode, null, true);
    this.#measureRest();
  }

  // ---------- sizes ----------
  async #measure(num) {
    const p = this.pages[num - 1];
    const page = await this.pdf.getPage(num);
    const vp = page.getViewport({ scale: PX });
    p.baseW = vp.width; p.baseH = vp.height; p.known = true; p.pdfRotate = page.rotate;
    return page;
  }
  async #measureRest() {
    let changed = false;
    for (let i = 2; i <= this.n && !this.destroyed; i++) {
      const p = this.pages[i - 1];
      const ow = p.baseW, oh = p.baseH;
      try { await this.#measure(i); } catch { continue; }
      if (p.baseW !== ow || p.baseH !== oh) changed = true;
      if (changed && i % 50 === 0) { this.#relayout(); changed = false; }
    }
    if (changed) this.#relayout();
  }
  #dims(p) {
    const swap = this.rotation % 180 !== 0;
    return swap ? [p.baseH, p.baseW] : [p.baseW, p.baseH];
  }

  // ---------- layout ----------
  #buildRows() {
    this.pagesEl.replaceChildren();
    this.rows = [];
    const step = this.view === "spread" ? 2 : 1;
    for (let i = 0; i < this.n; i += step) {
      const row = document.createElement("div");
      row.className = "page-row" + (this.view === "spread" && this.spreadRtl ? " rtl" : "");
      const members = this.pages.slice(i, i + step);
      members.forEach((p) => { row.append(p.div); p.row = this.rows.length; });
      this.pagesEl.append(row);
      this.rows.push({ el: row, pages: members });
    }
    this.el.classList.toggle("single", this.view === "single");
    this.#markCurrentRow();
  }
  #relayout() {
    const s = this.scale;
    for (const p of this.pages) {
      const [w, h] = this.#dims(p);
      p.div.style.width = Math.floor(w * s) + "px";
      p.div.style.height = Math.floor(h * s) + "px";
      p.div.style.setProperty("--total-scale-factor", s * PX);
      p.div.style.setProperty("--scale-factor", s * PX);
    }
  }
  #fitScale(mode) {
    const ref = this.pages[this.current - 1] || this.pages[0];
    const [w, h] = this.#dims(ref);
    const cols = this.view === "spread" ? 2 : 1;
    const availW = Math.max(100, this.el.clientWidth - PAD * 2 - (cols - 1) * SPREAD_GAP - 2);
    const availH = Math.max(100, this.el.clientHeight - PAD * 2);
    const fw = availW / (w * cols);
    if (mode === "fit-width") return fw;
    return Math.min(fw, availH / h);
  }

  #applyZoom(mode, anchor, keepPage) {
    if (this.el.hidden || !this.el.clientWidth) { this.zoomMode = mode; return; }
    const old = this.scale;
    let s = typeof mode === "number" ? mode : this.#fitScale(mode);
    s = Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));
    this.zoomMode = mode;
    // remember the position before scaling
    const el = this.el;
    const ax = anchor ? anchor.x : el.clientWidth / 2;
    const ay = anchor ? anchor.y : 0;
    const cx = el.scrollLeft + ax, cy = el.scrollTop + ay;
    const curPage = this.current;
    const pageTop = this.pages[curPage - 1].div.offsetTop;
    const within = old ? (el.scrollTop - pageTop) / old : 0;

    this.scale = s;
    this.#relayout();
    if (anchor) {
      const r = s / old;
      el.scrollLeft = (cx - PAD) * r + PAD - ax;
      el.scrollTop = (cy - PAD) * r + PAD - ay;
    } else if (keepPage) {
      const top = this.pages[curPage - 1].div.offsetTop;
      el.scrollTop = top + within * s;
      el.scrollLeft = (el.scrollWidth - el.clientWidth) / 2;
    }
    if (Math.abs(old - s) > 1e-6) this.#invalidate();
    this.onZoomChange(this.scale, this.zoomMode);
    this.#scheduleRender();
  }

  setZoom(mode, anchor) { this.#applyZoom(mode, anchor, true); }
  zoomBy(factor, anchor) {
    const steps = [0.1, 0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5, 6, 8];
    const s = this.scale;
    let next;
    if (factor > 1) next = steps.find((x) => x > s + 0.001) ?? MAX_SCALE;
    else next = [...steps].reverse().find((x) => x < s - 0.001) ?? MIN_SCALE;
    this.#applyZoom(next, anchor, !anchor);
  }
  setView(view) {
    if (view === this.view) return;
    const cur = this.current;
    this.view = view;
    this.#buildRows();
    this.#applyZoom(this.zoomMode, null, false);
    this.goTo(cur);
  }
  setSpreadRtl(v) { this.spreadRtl = v; if (this.view === "spread") { this.#buildRows(); this.goTo(this.current); } }
  rotate() {
    const cur = this.current;
    this.rotation = (this.rotation + 90) % 360;
    this.#invalidate(true);
    this.#applyZoom(this.zoomMode, null, false);
    this.goTo(cur);
  }

  #invalidate(textToo) {
    for (const p of this.pages) {
      p.renderedScale = 0;
      if (textToo) p.textKey = "";
    }
  }

  // ---------- navigation ----------
  goTo(num, yInPage = 0) {
    num = Math.min(this.n, Math.max(1, num | 0));
    this.current = num;
    this.#markCurrentRow();
    const p = this.pages[num - 1];
    if (this.view === "single") this.el.scrollTop = Math.max(0, yInPage - 20);
    else this.el.scrollTop = p.div.offsetTop - PAD / 2 + yInPage;
    this.onPageChange(num);
    this.#scheduleRender();
  }
  next() { this.goTo(this.current + (this.view === "spread" ? 2 : 1)); }
  prev() { this.goTo(this.current - (this.view === "spread" ? 2 : 1)); }

  /** Go to a PDF destination (outline item or internal link). */
  async goToDest(dest) {
    try {
      let d = dest;
      if (typeof d === "string") d = await this.pdf.getDestination(d);
      if (!Array.isArray(d)) return;
      const ref = d[0];
      let idx;
      if (typeof ref === "number") idx = ref;
      else if (ref && typeof ref === "object") idx = await this.pdf.getPageIndex(ref);
      else return;
      const num = idx + 1;
      let y = 0;
      const kind = d[1] && d[1].name;
      if (kind === "XYZ" || kind === "FitH" || kind === "FitBH") {
        const top = kind === "XYZ" ? d[3] : d[2];
        if (typeof top === "number") {
          const page = await this.pdf.getPage(num);
          const vp = page.getViewport({ scale: this.scale * PX, rotation: (page.rotate + this.rotation) % 360 });
          const pt = vp.convertToViewportPoint(typeof d[2] === "number" && kind === "XYZ" ? d[2] : 0, top);
          y = Math.max(0, pt[1]);
        }
      }
      this.goTo(num, y);
    } catch (e) { console.warn("dest", e); }
  }

  #markCurrentRow() {
    if (!this.rows) return;
    const r = this.pages[this.current - 1]?.row ?? 0;
    this.rows.forEach((row, i) => row.el.classList.toggle("current", i === r));
  }

  #onScroll() {
    if (this.scrollRaf) return;
    this.scrollRaf = requestAnimationFrame(() => {
      this.scrollRaf = 0;
      if (this.view === "single") return;
      const line = this.el.scrollTop + this.el.clientHeight * 0.3;
      let lo = 0, hi = this.rows.length - 1, best = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (this.rows[mid].el.offsetTop <= line) { best = mid; lo = mid + 1; } else hi = mid - 1;
      }
      const num = this.rows[best].pages[0].num;
      if (num !== this.current) {
        this.current = num;
        this.#markCurrentRow();
        this.onPageChange(num);
      }
    });
  }

  #onWheel(e) {
    if (e.ctrlKey) {
      e.preventDefault();
      const r = this.el.getBoundingClientRect();
      this.zoomBy(e.deltaY < 0 ? 1.1 : 0.9, { x: e.clientX - r.left, y: e.clientY - r.top });
      return;
    }
    if (this.view === "single") {
      const el = this.el;
      const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
      const atTop = el.scrollTop <= 0;
      if (e.deltaY > 0 && atBottom && this.current < this.n) { e.preventDefault(); this.goTo(this.current + 1); }
      else if (e.deltaY < 0 && atTop && this.current > 1) {
        e.preventDefault(); this.goTo(this.current - 1); el.scrollTop = el.scrollHeight;
      }
    }
  }

  // ---------- rendering ----------
  #onIntersect(entries) {
    for (const en of entries) {
      const num = +en.target.dataset.page;
      if (en.isIntersecting) this.visible.add(num); else this.visible.delete(num);
    }
    this.#scheduleRender();
  }

  #scheduleRender() {
    if (this.destroyed) return;
    let list = [...this.visible];
    if (this.view === "single") list = this.rows[this.pages[this.current - 1].row].pages.map((p) => p.num);
    list.sort((a, b) => Math.abs(a - this.current) - Math.abs(b - this.current));
    for (const num of list) {
      const p = this.pages[num - 1];
      if (Math.abs(p.renderedScale - this.scale) > 1e-6 && !p.task) this.renderQueue.add(num);
    }
    this.#pump();
  }

  #pump() {
    while (this.rendering < 2 && this.renderQueue.size) {
      const num = this.renderQueue.values().next().value;
      this.renderQueue.delete(num);
      this.rendering++;
      this.#renderPage(this.pages[num - 1]).finally(() => { this.rendering--; this.#pump(); });
    }
    if (!this.rendering && !this.renderQueue.size) this.#release();
  }

  async #renderPage(p) {
    const scale = this.scale, rot = this.rotation, doc = this.pdf;
    let page;
    try { page = await doc.getPage(p.num); } catch { return; }
    if (this.destroyed || doc !== this.pdf || scale !== this.scale || rot !== this.rotation) return;
    const viewport = page.getViewport({ scale: scale * PX, rotation: (page.rotate + rot) % 360 });
    let dpr = window.devicePixelRatio || 1;
    const px = viewport.width * viewport.height * dpr * dpr;
    if (px > MAX_CANVAS_PIXELS) dpr = Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
    canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
    const ctx = canvas.getContext("2d", { alpha: false });
    const task = page.render({ canvasContext: ctx, viewport, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null });
    p.task = task;
    try { await task.promise; }
    catch (e) { p.task = null; if (e && e.name !== "RenderingCancelledException") console.warn(e); return; }
    p.task = null;
    if (this.destroyed || doc !== this.pdf) return;
    if (scale !== this.scale || rot !== this.rotation) { this.#scheduleRender(); return; }
    const loading = p.div.querySelector(".page-loading");
    if (loading) loading.remove();
    if (p.canvas) p.canvas.replaceWith(canvas); else p.div.prepend(canvas);
    p.canvas = canvas;
    p.renderedScale = scale;
    this.onPage(p);

    const key = scale + "/" + rot;
    if (p.textKey !== key) {
      p.textKey = key;
      await this.#renderText(p, page, viewport);
      await this.#renderLinks(p, page, viewport);
    }
  }

  async #renderText(p, page, viewport) {
    const div = document.createElement("div");
    div.className = "textLayer";
    try {
      if (!p.tc) {
        p.tc = await page.getTextContent({ includeMarkedContent: true, disableNormalization: true });
        p.items = p.tc.items.filter((it) => it.str !== undefined);
        await enrichItems(page, p.tc, p.items, pdfjsLib.OPS);
        p.model = buildModel(p.items);
      }
      const tl = new pdfjsLib.TextLayer({ textContentSource: p.tc, container: div, viewport });
      await tl.render();
      p.textDivs = tl.textDivs; // textDivs[i] belongs to p.items[i]
    } catch (e) { console.warn("text layer", e); p.textDivs = []; }
    if (p.textDiv) p.textDiv.replaceWith(div); else p.div.append(div);
    p.textDiv = div;
    this.onTextLayer(p);
  }

  /**
   * Copy in real reading order: the glyph spans touched by the selection are
   * mapped back to the page's logical text model, so Arabic is copied joined
   * and right-to-left instead of as reversed, broken letters.
   */
  #onCopy(e) {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    const parts = [];
    for (const p of this.pages) {
      if (!p.textDivs || !p.model || !sel.containsNode(p.div, true)) continue;
      const chosen = new Map();   // item index -> [from, to) in characters of that item
      p.textDivs.forEach((span, i) => {
        if (!p.items[i]?.str || !range.intersectsNode(span)) return;
        const off = selectedOffsets(range, span);
        if (off) chosen.set(i, off);
      });
      if (chosen.size) parts.push(textForItems(p.model, chosen));
    }
    if (!parts.length) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", parts.join("\n"));
  }

  async #renderLinks(p, page, viewport) {
    if (!p.links) {
      try { p.links = (await page.getAnnotations({ intent: "display" })).filter((a) => a.subtype === "Link" && (a.dest || a.url)); }
      catch { p.links = []; }
    }
    if (p.linkDiv) p.linkDiv.remove();
    let links = p.links;
    if (this.linkProvider) { try { const mine = await this.linkProvider(p.num); if (mine) links = mine; } catch { /* the file's own links */ } }   // links changed in Edit mode count here too
    if (!links.length) return;
    const layer = document.createElement("div");
    layer.className = "link-layer";
    for (const a of links) {
      const p1 = viewport.convertToViewportPoint(a.rect[0], a.rect[1]);
      const p2 = viewport.convertToViewportPoint(a.rect[2], a.rect[3]);
      const r = [p1[0], p1[1], p2[0], p2[1]];
      const x = Math.min(r[0], r[2]), y = Math.min(r[1], r[3]);
      const el = document.createElement("a");
      el.style.left = x + "px"; el.style.top = y + "px";
      el.style.width = Math.abs(r[2] - r[0]) + "px"; el.style.height = Math.abs(r[3] - r[1]) + "px";
      if (a.url) { el.title = a.url; el.href = "#"; el.addEventListener("click", (e) => { e.preventDefault(); this.opts.onOpenLink?.(a.url); }); }
      else if (a.destPage) { el.href = "#"; el.addEventListener("click", (e) => { e.preventDefault(); this.goTo(a.destPage); }); }
      else { el.href = "#"; el.addEventListener("click", (e) => { e.preventDefault(); this.goToDest(a.dest); }); }
      layer.append(el);
    }
    p.div.append(layer);
    p.linkDiv = layer;
  }

  /** Draw the link layers again (after links were changed in Edit mode). */
  async refreshLinks() {
    for (const p of this.pages) {
      if (!p.canvas || !p.textKey) continue;
      try {
        const page = await this.pdf.getPage(p.num);
        await this.#renderLinks(p, page, page.getViewport({ scale: this.scale * PX, rotation: (page.rotate + this.rotation) % 360 }));
      } catch (e) { console.warn(e); }
    }
  }

  /** Free canvases of pages far from the current one. */
  #release() {
    const rendered = this.pages.filter((p) => p.canvas && !this.visible.has(p.num));
    if (rendered.length + this.visible.size <= KEEP_RENDERED) return;
    rendered.sort((a, b) => Math.abs(b.num - this.current) - Math.abs(a.num - this.current));
    const drop = rendered.length + this.visible.size - KEEP_RENDERED;
    for (const p of rendered.slice(0, drop)) {
      p.canvas.remove(); p.canvas = null; p.renderedScale = 0;
    }
  }

  textLayerOf(num) { return this.pages[num - 1]?.textDiv || null; }

  /** Logical text model of a page (for search), built once. */
  async modelOf(num) {
    const p = this.pages[num - 1];
    if (p.model) return p.model;
    const page = await this.pdf.getPage(num);
    p.tc = await page.getTextContent({ includeMarkedContent: true, disableNormalization: true });
    p.items = p.tc.items.filter((it) => it.str !== undefined);
    await enrichItems(page, p.tc, p.items, pdfjsLib.OPS);
    p.model = buildModel(p.items);
    return p.model;
  }

  /** Change the text of items: fn(item) gives the new string, or undefined to leave the item as it was in the file. */
  maskText(num, fn) {
    const p = this.pages[num - 1];
    if (!p || !p.items) return false;
    let ch = false;
    p.items.forEach((it, i) => {
      const base = it._s !== undefined ? it._s : it.str;
      const was = it.str;
      const o = { ...it, str: base };
      const ns = base ? fn(o, p.tc && p.tc.styles) : undefined;
      if (ns !== undefined && ns !== base) { if (it._s === undefined) it._s = base; it.str = ns; }
      else if (it._s !== undefined) { it.str = it._s; delete it._s; }
      if (it.str !== was) { ch = true; if (p.textDivs && p.textDivs[i]) p.textDivs[i].textContent = it.str; }
    });
    if (ch) p.model = buildModel(p.items);
    return ch;
  }

  /** Show another copy of the same document (the saved file in Read mode, the working one otherwise). */
  swapDocument(pdf) {
    if (pdf === this.pdf) return;
    this.pdf = pdf;
    this.renderQueue.clear();
    for (const p of this.pages) {
      try { p.task?.cancel(); } catch { /* ignore */ }
      p.task = null;
      p.canvas?.remove(); p.canvas = null; p.renderedScale = 0;
      p.textDiv?.remove(); p.textDiv = null; p.textKey = ""; p.textDivs = null;
      p.linkDiv?.remove(); p.linkDiv = null; p.links = null;
      p.tc = null; p.items = null; p.model = null;
    }
    this.#scheduleRender();
  }

  show(v) { this.el.hidden = !v; if (v) this.#applyZoom(this.zoomMode, null, true); }

  destroy() {
    this.destroyed = true;
    this.io.disconnect(); this.ro.disconnect();
    for (const p of this.pages) { try { p.task?.cancel(); } catch {} }
    this.el.remove();
    try { this.pdf.destroy(); } catch {}
  }
}

/** Which characters of a text-layer span lie inside the selection range: [from, to) in code points. */
function selectedOffsets(range, span) {
  const full = span.textContent;
  let base = 0, from = -1, to = -1;
  const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
  let tn;
  while ((tn = walker.nextNode())) {
    const len = tn.nodeValue.length;
    if (range.intersectsNode(tn)) {
      const s0 = range.comparePoint(tn, 0) >= 0 ? 0 : (tn === range.startContainer ? range.startOffset : 0);
      const e0 = range.comparePoint(tn, len) <= 0 ? len : (tn === range.endContainer ? range.endOffset : len);
      if (e0 > s0) { if (from < 0) from = base + s0; to = base + e0; }
    }
    base += len;
  }
  if (from < 0) return null;
  const cp = (n) => [...full.slice(0, n)].length;
  return [cp(from), cp(to)];
}
