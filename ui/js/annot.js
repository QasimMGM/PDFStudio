// PDFStudio — Annotate mode engine.
// Every page gets an SVG layer drawn in PDF points (origin top-left, y down,
// page orientation as displayed at 0° view rotation). Annotations live in a
// model (items) that is rendered into those layers, edited with the mouse,
// kept in an undo history and written into the PDF by annot-save.js.

import { PX } from "./viewer.js";

const SVGNS = "http://www.w3.org/2000/svg";
const XHTML = "http://www.w3.org/1999/xhtml";
const mk = (tag, attrs = {}) => {
  const e = document.createElementNS(SVGNS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  return e;
};

/** Last-used settings per tool start from these values. */
export const DEF = {
  highlight: { color: "#FFE600", opacity: 0.4 },
  underline: { color: "#E53935", opacity: 1, strokeW: 1.5 },
  strike: { color: "#E53935", opacity: 1, strokeW: 1.5 },
  note: { color: "#FFC107", opacity: 1 },
  textbox: { font: "Segoe UI", size: 14, color: "#111111", bold: false, italic: false, align: "auto",
    fillOn: false, fill: "#FFFFFF", stroke: "#0F6E6E", strokeW: 0, fillOpacity: 1, strokeOpacity: 1 },
  ink: { stroke: "#E53935", strokeW: 2.5, opacity: 1 },
  rect: { fillOn: false, fill: "#FFEB3B", stroke: "#E53935", strokeW: 2, fillOpacity: 1, strokeOpacity: 1 },
  ellipse: { fillOn: false, fill: "#FFEB3B", stroke: "#E53935", strokeW: 2, fillOpacity: 1, strokeOpacity: 1 },
  line: { stroke: "#E53935", strokeW: 2, opacity: 1 },
  arrow: { stroke: "#E53935", strokeW: 2, opacity: 1 },
  stamp: { opacity: 1, keepRatio: true },
  signature: { opacity: 1, keepRatio: true },
  image: { opacity: 1, keepRatio: true },
};

/** Which property controls each kind of element offers. */
export const FIELDS = {
  highlight: ["color", "opacity"],
  underline: ["color", "strokeW", "opacity"],
  strike: ["color", "strokeW", "opacity"],
  note: ["color", "opacity"],
  textbox: ["text", "fill", "fillOpacity", "stroke", "strokeW", "strokeOpacity"],
  ink: ["stroke", "strokeW", "opacity"],
  rect: ["fill", "fillOpacity", "stroke", "strokeW", "strokeOpacity"],
  ellipse: ["fill", "fillOpacity", "stroke", "strokeW", "strokeOpacity"],
  line: ["stroke", "strokeW", "opacity"],
  arrow: ["stroke", "strokeW", "opacity"],
  stamp: ["opacity"], signature: ["opacity"], image: ["opacity"],
};
export const MARKUP = new Set(["highlight", "underline", "strike"]);
export const BOXED = new Set(["textbox", "rect", "ellipse", "stamp", "signature", "image"]);
export const PIC = new Set(["stamp", "signature", "image"]);
export const rgba = (hex, a) => { const n = parseInt((hex || "#000000").slice(1), 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`; };
const DRAG_TOOLS = new Set(["note", "textbox", "ink", "rect", "ellipse", "line", "arrow", "stamp", "signature", "image"]);
const REVERT_AFTER = new Set(["note", "textbox", "stamp", "signature", "image"]);
export const NOTE_SIZE = 22;

const SPLIT = new Set(["rect", "ellipse", "textbox"]);
const fo_ = (it) => it.fillOpacity ?? it.opacity ?? 1, so_ = (it) => it.strokeOpacity ?? it.opacity ?? 1;
const clone = (o) => JSON.parse(JSON.stringify(o));

export function bboxOf(it) {
  switch (it.type) {
    case "highlight": case "underline": case "strike": {
      let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
      for (const q of it.quads) { x0 = Math.min(x0, q.x); y0 = Math.min(y0, q.y); x1 = Math.max(x1, q.x + q.w); y1 = Math.max(y1, q.y + q.h); }
      return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    }
    case "note": return { x: it.x, y: it.y, w: NOTE_SIZE, h: NOTE_SIZE };
    case "ink": {
      let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
      for (const [x, y] of it.points) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
      const pad = (it.strokeW || 1) / 2;
      return { x: x0 - pad, y: y0 - pad, w: x1 - x0 + 2 * pad, h: y1 - y0 + 2 * pad };
    }
    case "line": case "arrow": {
      const x = Math.min(it.x1, it.x2), y = Math.min(it.y1, it.y2);
      return { x, y, w: Math.abs(it.x2 - it.x1), h: Math.abs(it.y2 - it.y1) };
    }
    default: return { x: it.x, y: it.y, w: it.w, h: it.h };
  }
}

/** Arrow head triangle points for a line (shared with the PDF writer). */
export function arrowHead(it) {
  const dx = it.x2 - it.x1, dy = it.y2 - it.y1, len = Math.hypot(dx, dy) || 1;
  const ux = dx / len, uy = dy / len;
  const hl = Math.min(len * 0.6, Math.max(10, it.strokeW * 4.5)), hw = hl * 0.45;
  const bx = it.x2 - ux * hl, by = it.y2 - uy * hl;
  return { tip: [it.x2, it.y2], a: [bx - uy * hw, by + ux * hw], b: [bx + uy * hw, by - ux * hw], base: [bx, by] };
}

export function inkPathD(pts) {
  if (pts.length === 1) { const [x, y] = pts[0]; return `M${x} ${y}l0.01 0`; }
  if (pts.length === 2) return `M${pts[0][0]} ${pts[0][1]}L${pts[1][0]} ${pts[1][1]}`;
  let d = `M${pts[0][0]} ${pts[0][1]}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const mx = (pts[i][0] + pts[i + 1][0]) / 2, my = (pts[i][1] + pts[i + 1][1]) / 2;
    d += `Q${pts[i][0]} ${pts[i][1]} ${mx} ${my}`;
  }
  const l = pts[pts.length - 1];
  return d + `L${l[0]} ${l[1]}`;
}

/** The HTML box that shows (and is rasterised for) a text box. */
export function textboxDiv(it) {
  const d = document.createElementNS(XHTML, "div");
  const fam = `"${it.font}", "Segoe UI", Tahoma, "Noto Naskh Arabic", "Noto Sans Arabic", sans-serif`;
  d.style.cssText = `width:100%;height:100%;box-sizing:border-box;padding:3px 5px;overflow:hidden;white-space:pre-wrap;` +
    `overflow-wrap:anywhere;unicode-bidi:plaintext;line-height:1.4;margin:0;outline:none;` +
    `font-family:${fam};font-size:${it.size}px;font-weight:${it.bold ? 700 : 400};font-style:${it.italic ? "italic" : "normal"};` +
    `color:${it.color};text-align:${it.align === "auto" ? "start" : it.align};` +
    `background:${it.fillOn ? rgba(it.fill, it.fillOpacity ?? it.opacity ?? 1) : "transparent"};` +
    (it.strokeW > 0 ? `border:${it.strokeW}px solid ${rgba(it.stroke, it.strokeOpacity ?? it.opacity ?? 1)};` : "");
  d.textContent = it.text || "";
  return d;
}

export class Annots {
  constructor(view, host) {
    this.view = view;
    this.host = host;              // { onChange(), onSelect(), onTool(), toast(msg), defaults, saveDefaults(), getImage(id) }
    this.items = [];
    this.imgs = new Map();         // imageId -> data URL
    this.undoStack = []; this.redoStack = [];
    this.sel = null;               // selected item id
    this.tool = "select";
    this.toolArg = null;           // e.g. library item to place
    this.active = false;           // annotate mode on
    this.ov = new Map();           // page number -> overlay
    this.seq = 1;
    this.dirty = false;
    this.lastKey = ""; this.lastT = 0;
    view.el.addEventListener("pointerdown", (e) => this.#bgDown(e), true);
    view.el.addEventListener("mouseup", (e) => this.#selectionUp(e));
    view.el.addEventListener("dblclick", (e) => this.#dbl(e));
    this.bar = null;
    this.ro = new ResizeObserver((ents) => { for (const en of ents) { const n = +en.target.dataset.page; const o = this.ov.get(n); if (o) this.layout(n); } });
  }

  // ---------------------------------------------------------------- ids / data
  newId() { return "a" + Date.now().toString(36) + (this.seq++).toString(36); }
  find(id) { return this.items.find((i) => i.id === id) || null; }
  get selected() { return this.sel ? this.find(this.sel) : null; }
  pageDims(num) {
    const p = this.view.pages[num - 1];
    return [p.baseW / PX, p.baseH / PX];
  }
  addImage(dataUrl) {
    for (const [id, u] of this.imgs) if (u === dataUrl) return id;
    const id = "i" + Date.now().toString(36) + (this.seq++).toString(36);
    this.imgs.set(id, dataUrl);
    return id;
  }

  // ---------------------------------------------------------------- history
  #snap() { return clone(this.items); }
  pushUndo(key = "") {
    const now = Date.now();
    if (key && key === this.lastKey && now - this.lastT < 1500) { this.lastT = now; return; }
    this.lastKey = key; this.lastT = now;
    this.undoStack.push(this.#snap());
    if (this.undoStack.length > 120) this.undoStack.shift();
    this.redoStack = [];
  }
  changed() { this.dirty = true; this.host.onChange(); }
  undo() {
    if (!this.undoStack.length) return;
    this.redoStack.push(this.#snap());
    this.items = this.undoStack.pop();
    this.lastKey = "";
    this.#afterHistory();
  }
  redo() {
    if (!this.redoStack.length) return;
    this.undoStack.push(this.#snap());
    this.items = this.redoStack.pop();
    this.lastKey = "";
    this.#afterHistory();
  }
  #afterHistory() {
    if (this.sel && !this.find(this.sel)) this.sel = null;
    this.renderAll();
    this.dirty = true;
    this.host.onChange(); this.host.onSelect();
  }
  canUndo() { return this.undoStack.length > 0; }
  canRedo() { return this.redoStack.length > 0; }

  /** Replace the whole model (used when a file is opened). */
  load(items, imgs) {
    this.items = items; this.imgs = imgs || this.imgs;
    this.undoStack = []; this.redoStack = []; this.sel = null; this.dirty = false;
    this.renderAll();
  }

  // ---------------------------------------------------------------- overlays
  attach(p) {
    let o = this.ov.get(p.num);
    if (!o) {
      const layer = document.createElement("div");
      layer.className = "annot-layer";
      const svg = mk("svg", { class: "annot-svg" });
      const itemsG = mk("g", { class: "items" });
      const uiG = mk("g", { class: "ui" });
      const cap = mk("rect", { class: "capture", fill: "transparent", x: 0, y: 0 });
      svg.append(itemsG, cap, uiG);
      layer.append(svg);
      p.div.append(layer);
      o = { p, layer, svg, itemsG, uiG, cap };
      this.ov.set(p.num, o);
      cap.addEventListener("pointerdown", (e) => this.#capDown(e, p.num));
      svg.addEventListener("pointerdown", (e) => this.#svgDown(e, p.num));
      this.ro.observe(p.div);
    } else if (!p.div.contains(o.layer)) p.div.append(o.layer);
    this.layout(p.num);
    this.renderPage(p.num);
  }

  layout(num) {
    const o = this.ov.get(num); if (!o) return;
    const p = o.p, s = this.view.scale;
    const [W, H] = this.pageDims(num);
    o.svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    o.svg.style.width = p.baseW * s + "px";
    o.svg.style.height = p.baseH * s + "px";
    o.svg.style.transform = `translate(-50%,-50%) rotate(${this.view.rotation}deg)`;
    o.cap.setAttribute("width", W); o.cap.setAttribute("height", H);
    this.#applyInteractivity(o);
    this.renderUi(num);
  }

  #applyInteractivity(o) {
    const drawing = this.active && DRAG_TOOLS.has(this.tool);
    o.layer.classList.toggle("inter", this.active && this.tool === "select");
    o.layer.classList.toggle("drawing", drawing);
    o.layer.dataset.tool = this.tool;
  }

  setActive(on) {
    this.active = on;
    if (!on) { this.sel = null; this.hideBar(); }
    this.ov.forEach((o, n) => { this.#applyInteractivity(o); this.renderUi(n); });
    this.host.onSelect();
  }
  setTool(tool, arg = null) {
    this.tool = tool; this.toolArg = arg;
    if (tool !== "select" || !this.sel) { /* keep selection only for select tool */ }
    if (tool !== "select") this.sel = null;
    this.ov.forEach((o, n) => { this.#applyInteractivity(o); this.renderUi(n); });
    this.hideBar();
    this.host.onTool(); this.host.onSelect();
  }

  renderAll() { this.ov.forEach((o, n) => this.renderPage(n)); }
  renderPage(num) {
    const o = this.ov.get(num); if (!o) return;
    o.itemsG.replaceChildren();
    for (const it of this.items) if (it.page === num) o.itemsG.append(this.build(it));
    this.renderUi(num);
  }
  refresh(it) {
    const o = this.ov.get(it.page); if (!o) return;
    const old = o.itemsG.querySelector(`[data-id="${it.id}"]`);
    const g = this.build(it);
    if (old) old.replaceWith(g); else o.itemsG.append(g);
    this.renderUi(it.page);
  }

  // ---------------------------------------------------------------- drawing items
  build(it) {
    const g = mk("g", { "data-id": it.id, class: "ann ann-" + it.type });
    if (it.opacity != null && it.type !== "highlight" && !SPLIT.has(it.type)) g.setAttribute("opacity", it.opacity);
    switch (it.type) {
      case "highlight":
        g.style.mixBlendMode = "multiply";
        g.setAttribute("opacity", it.opacity);
        for (const q of it.quads) g.append(mk("rect", { x: q.x, y: q.y, width: q.w, height: q.h, fill: it.color }));
        break;
      case "underline": case "strike":
        for (const q of it.quads) {
          const y = it.type === "underline" ? q.y + q.h - it.strokeW : q.y + q.h * 0.52;
          g.append(mk("line", { x1: q.x, x2: q.x + q.w, y1: y, y2: y, stroke: it.color, "stroke-width": it.strokeW }));
          g.append(mk("rect", { x: q.x, y: q.y, width: q.w, height: q.h, fill: "transparent" }));
        }
        break;
      case "note": {
        g.append(mk("path", { d: `M${it.x} ${it.y}h22v16h-12l-6 5v-5h-4z`, fill: it.color, stroke: "rgba(0,0,0,.55)", "stroke-width": 1, "stroke-linejoin": "round" }));
        g.append(mk("path", { d: `M${it.x + 5} ${it.y + 5}h12M${it.x + 5} ${it.y + 10}h8`, stroke: "rgba(0,0,0,.6)", "stroke-width": 1.4, "stroke-linecap": "round", fill: "none" }));
        break;
      }
      case "textbox": {
        const fo = mk("foreignObject", { x: it.x, y: it.y, width: it.w, height: it.h });
        fo.append(textboxDiv(it));
        g.append(fo);
        break;
      }
      case "ink":
        g.append(mk("path", { d: inkPathD(it.points), fill: "none", stroke: it.stroke, "stroke-width": it.strokeW, "stroke-linecap": "round", "stroke-linejoin": "round" }));
        break;
      case "rect":
        g.append(mk("rect", { x: it.x, y: it.y, width: it.w, height: it.h, fill: it.fillOn ? it.fill : "none", "fill-opacity": fo_(it), stroke: it.strokeW > 0 ? it.stroke : "none", "stroke-opacity": so_(it), "stroke-width": it.strokeW, "pointer-events": it.fillOn ? "all" : "visiblePainted" }));
        if (!it.fillOn) g.append(mk("rect", { x: it.x, y: it.y, width: it.w, height: it.h, fill: "none", stroke: "transparent", "stroke-width": Math.max(8, it.strokeW), "pointer-events": "stroke" }));
        break;
      case "ellipse":
        g.append(mk("ellipse", { cx: it.x + it.w / 2, cy: it.y + it.h / 2, rx: it.w / 2, ry: it.h / 2, fill: it.fillOn ? it.fill : "none", "fill-opacity": fo_(it), stroke: it.strokeW > 0 ? it.stroke : "none", "stroke-opacity": so_(it), "stroke-width": it.strokeW }));
        if (!it.fillOn) g.append(mk("ellipse", { cx: it.x + it.w / 2, cy: it.y + it.h / 2, rx: it.w / 2, ry: it.h / 2, fill: "none", stroke: "transparent", "stroke-width": Math.max(8, it.strokeW), "pointer-events": "stroke" }));
        break;
      case "line": case "arrow": {
        g.append(mk("line", { x1: it.x1, y1: it.y1, x2: it.x2, y2: it.y2, stroke: "transparent", "stroke-width": Math.max(10, it.strokeW) }));
        if (it.type === "arrow") {
          const h = arrowHead(it);
          g.append(mk("line", { x1: it.x1, y1: it.y1, x2: h.base[0], y2: h.base[1], stroke: it.stroke, "stroke-width": it.strokeW, "stroke-linecap": "butt", "pointer-events": "none" }));
          g.append(mk("polygon", { points: `${h.tip} ${h.a} ${h.b}`, fill: it.stroke, "pointer-events": "none" }));
        } else g.append(mk("line", { x1: it.x1, y1: it.y1, x2: it.x2, y2: it.y2, stroke: it.stroke, "stroke-width": it.strokeW, "stroke-linecap": "butt", "pointer-events": "none" }));
        break;
      }
      case "stamp": case "signature": case "image":
        g.append(mk("image", { x: it.x, y: it.y, width: it.w, height: it.h, href: this.imgs.get(it.imgId) || "", preserveAspectRatio: "none" }));
        break;
    }
    return g;
  }

  // ---------------------------------------------------------------- selection UI
  renderUi(num) {
    const o = this.ov.get(num); if (!o) return;
    o.uiG.replaceChildren();
    const it = this.active ? this.selected : null;
    if (!it || it.page !== num) return;
    const s = this.view.scale * PX;
    const hs = 9 / s;
    const b = bboxOf(it);
    const frame = mk("rect", { x: b.x, y: b.y, width: b.w, height: b.h, fill: "none", stroke: "#0F8FFF", "stroke-width": 1, "stroke-dasharray": "4 3", "vector-effect": "non-scaling-stroke", "pointer-events": "none" });
    o.uiG.append(frame);
    const handle = (name, x, y, cur) => {
      const r = mk("rect", { x: x - hs / 2, y: y - hs / 2, width: hs, height: hs, fill: "#fff", stroke: "#0F8FFF", "stroke-width": 1.2, "vector-effect": "non-scaling-stroke", "data-h": name, class: "handle" });
      r.style.cursor = cur;
      o.uiG.append(r);
    };
    if (BOXED.has(it.type)) {
      const { x, y, w, h } = b;
      handle("nw", x, y, "nwse-resize"); handle("n", x + w / 2, y, "ns-resize"); handle("ne", x + w, y, "nesw-resize");
      handle("e", x + w, y + h / 2, "ew-resize"); handle("se", x + w, y + h, "nwse-resize"); handle("s", x + w / 2, y + h, "ns-resize");
      handle("sw", x, y + h, "nesw-resize"); handle("w", x, y + h / 2, "ew-resize");
    } else if (it.type === "line" || it.type === "arrow") {
      handle("p1", it.x1, it.y1, "crosshair"); handle("p2", it.x2, it.y2, "crosshair");
    }
  }

  select(id) {
    const prev = this.selected;
    this.sel = id;
    if (prev) this.renderUi(prev.page);
    const cur = this.selected;
    if (cur) { this.renderUi(cur.page); }
    this.host.onSelect();
  }

  // ---------------------------------------------------------------- pointer helpers
  #pt(num, e) {
    const o = this.ov.get(num);
    const m = o.svg.getScreenCTM();
    if (!m) return [0, 0];
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse());
    return [p.x, p.y];
  }
  #pageOfEvent(e) {
    const g = e.target.closest?.(".page");
    return g ? +g.dataset.page : 0;
  }

  #bgDown(e) {
    if (!this.active) return;
    if (e.target.closest(".annot-svg [data-id], .annot-svg .handle, .selbar, .tbx-editing")) return;
    if (this.sel && this.tool === "select") { this.sel = null; this.host.onSelect(); this.ov.forEach((o, n) => this.renderUi(n)); }
    if (!e.target.closest(".selbar")) this.hideBar();
  }

  #svgDown(e, num) {
    if (!this.active || e.button !== 0) return;
    const h = e.target.closest?.("[data-h]");
    const g = e.target.closest?.("[data-id]");
    if (this.tool !== "select") return;
    if (h && this.selected) { e.preventDefault(); e.stopPropagation(); this.#startResize(e, num, this.selected, h.dataset.h); return; }
    if (g) {
      const it = this.find(g.dataset.id);
      if (!it) return;
      if (this.editing === it.id) return;
      this.select(it.id);
      e.preventDefault(); e.stopPropagation();
      this.#startMove(e, num, it);
    }
  }

  #startMove(e, num, it) {
    this.pushUndo();
    const orig = clone(it);
    const [x0, y0] = this.#pt(num, e);
    let moved = false;
    const move = (ev) => {
      const [x, y] = this.#pt(num, ev);
      const dx = x - x0, dy = y - y0;
      if (!moved && Math.hypot(dx, dy) * this.view.scale * PX < 3) return;
      moved = true;
      this.#translate(it, orig, dx, dy);
      this.refresh(it);
    };
    const up = () => {
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up);
      if (!moved) { this.undoStack.pop(); return; }
      this.#propagate(it);
      this.changed(); this.host.onSelect();
    };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
  }

  #translate(it, orig, dx, dy) {
    if (orig.quads) it.quads = orig.quads.map((q) => ({ ...q, x: q.x + dx, y: q.y + dy }));
    else if (orig.points) it.points = orig.points.map(([x, y]) => [x + dx, y + dy]);
    else if (orig.x1 != null) { it.x1 = orig.x1 + dx; it.y1 = orig.y1 + dy; it.x2 = orig.x2 + dx; it.y2 = orig.y2 + dy; }
    else { it.x = orig.x + dx; it.y = orig.y + dy; }
  }

  #startResize(e, num, it, hname) {
    this.pushUndo();
    const orig = clone(it);
    const ratio = orig.w && orig.h ? orig.w / orig.h : 1;
    const keep = PIC.has(it.type) && it.keepRatio !== false;
    const move = (ev) => {
      let [x, y] = this.#pt(num, ev);
      if (hname === "p1") { it.x1 = x; it.y1 = y; }
      else if (hname === "p2") { it.x2 = x; it.y2 = y; if (ev.shiftKey) { const dx = x - it.x1, dy = y - it.y1; if (Math.abs(dx) > Math.abs(dy) * 2) it.y2 = it.y1; else if (Math.abs(dy) > Math.abs(dx) * 2) it.x2 = it.x1; } }
      else {
        let x0 = orig.x, y0 = orig.y, x1 = orig.x + orig.w, y1 = orig.y + orig.h;
        if (hname.includes("w")) x0 = Math.min(x, x1 - 6);
        if (hname.includes("e")) x1 = Math.max(x, x0 + 6);
        if (hname.includes("n")) y0 = Math.min(y, y1 - 6);
        if (hname.includes("s")) y1 = Math.max(y, y0 + 6);
        if ((keep || ev.shiftKey) && hname.length === 2) {
          let w = x1 - x0, h = y1 - y0;
          if (w / ratio > h) h = w / ratio; else w = h * ratio;
          if (hname.includes("w")) x0 = x1 - w; else x1 = x0 + w;
          if (hname.includes("n")) y0 = y1 - h; else y1 = y0 + h;
        }
        it.x = x0; it.y = y0; it.w = x1 - x0; it.h = y1 - y0;
      }
      this.refresh(it);
    };
    const up = () => {
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up);
      this.#propagate(it);
      this.host.onResized?.(it);
      this.changed(); this.host.onSelect();
    };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
  }

  // ---------------------------------------------------------------- creating with the mouse
  #capDown(e, num) {
    if (!this.active || e.button !== 0 || !DRAG_TOOLS.has(this.tool)) return;
    e.preventDefault(); e.stopPropagation();
    const o = this.ov.get(num);
    const tool = this.tool;
    const [x0, y0] = this.#pt(num, e);
    const d = this.host.defaults(tool);
    const pts = [[x0, y0]];
    let x1 = x0, y1 = y0, dragged = false;
    const prev = mk("g", { "pointer-events": "none" });
    o.uiG.append(prev);
    const s = this.view.scale * PX;
    const draw = () => {
      prev.replaceChildren();
      if (tool === "ink") prev.append(mk("path", { d: inkPathD(pts), fill: "none", stroke: d.stroke, "stroke-width": d.strokeW, "stroke-linecap": "round", "stroke-linejoin": "round", opacity: d.opacity }));
      else if (tool === "line" || tool === "arrow") prev.append(mk("line", { x1: x0, y1: y0, x2: x1, y2: y1, stroke: d.stroke, "stroke-width": d.strokeW, opacity: d.opacity }));
      else {
        const r = mk("rect", { x: Math.min(x0, x1), y: Math.min(y0, y1), width: Math.abs(x1 - x0), height: Math.abs(y1 - y0), fill: tool === "rect" || tool === "ellipse" ? "rgba(15,143,255,.08)" : "none", stroke: "#0F8FFF", "stroke-width": 1, "stroke-dasharray": "4 3", "vector-effect": "non-scaling-stroke" });
        prev.append(r);
      }
    };
    const move = (ev) => {
      [x1, y1] = this.#pt(num, ev);
      if (Math.hypot(x1 - x0, y1 - y0) * s > 3) dragged = true;
      if (tool === "ink") pts.push([x1, y1]);
      if (ev.shiftKey && (tool === "line" || tool === "arrow")) { if (Math.abs(x1 - x0) > Math.abs(y1 - y0) * 2) y1 = y0; else if (Math.abs(y1 - y0) > Math.abs(x1 - x0) * 2) x1 = x0; }
      draw();
    };
    const up = (ev) => {
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up);
      prev.remove();
      this.#finishCreate(tool, num, { x0, y0, x1, y1, pts, dragged, shift: ev.shiftKey });
    };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
  }

  #finishCreate(tool, num, g) {
    const d = clone(this.host.defaults(tool));
    const [W, H] = this.pageDims(num);
    let it = null;
    const bx = Math.min(g.x0, g.x1), by = Math.min(g.y0, g.y1), bw = Math.abs(g.x1 - g.x0), bh = Math.abs(g.y1 - g.y0);
    switch (tool) {
      case "ink": {
        const pts = simplify(g.pts, 0.6);
        it = { type: "ink", points: pts, ...d };
        break;
      }
      case "rect": case "ellipse": {
        let w = bw, h = bh, x = bx, y = by;
        if (!g.dragged) { w = 110; h = 70; x = g.x0 - w / 2; y = g.y0 - h / 2; }
        else if (g.shift) { const m = Math.max(w, h); w = h = m; x = g.x1 < g.x0 ? g.x0 - m : g.x0; y = g.y1 < g.y0 ? g.y0 - m : g.y0; }
        it = { type: tool, x, y, w, h, ...d };
        break;
      }
      case "line": case "arrow":
        if (!g.dragged) return;
        it = { type: tool, x1: g.x0, y1: g.y0, x2: g.x1, y2: g.y1, ...d };
        break;
      case "textbox": {
        let w = bw, h = bh, x = bx, y = by;
        if (!g.dragged || w < 30 || h < 16) { w = 190; h = Math.round(d.size * 1.4 + 8); x = g.x0; y = g.y0; }
        it = { type: "textbox", x, y, w, h, text: "", ...d };
        break;
      }
      case "note":
        it = { type: "note", x: g.x0 - 3, y: g.y0 - 3, ...d, comment: "" };
        break;
      case "stamp": case "signature": case "image": {
        const lib = this.toolArg;
        if (!lib) return;
        const iw = lib.defW || Math.min(160, W * 0.28);
        const ratio = lib.w / lib.h;
        let w = iw, h = iw / ratio, x = g.x0 - w / 2, y = g.y0 - h / 2;
        if (g.dragged && bw > 10) { w = bw; h = bw / ratio; x = bx; y = by; }
        it = { type: tool, x, y, w, h, imgId: lib.imgId, libId: lib.id, name: lib.name, ...d };
        if (lib.lockSize) it.lockSize = true;
        break;
      }
    }
    if (!it) return;
    it.id = this.newId(); it.page = num; it.date = new Date().toISOString();
    if (it.x != null && BOXED.has(it.type)) { it.x = Math.max(-5, Math.min(it.x, W - 10)); it.y = Math.max(-5, Math.min(it.y, H - 10)); }
    this.pushUndo();
    this.items.push(it);
    this.changed();
    this.refresh(it);
    if (REVERT_AFTER.has(tool)) this.setTool("select");
    this.select(it.id);
    if (tool === "textbox") this.editText(it.id);
    if (tool === "note") this.host.focusComment?.();
  }

  // ---------------------------------------------------------------- text box editing
  #dbl(e) {
    if (!this.active || this.tool !== "select") return;
    const g = e.target.closest?.(".annot-svg [data-id]");
    if (!g) return;
    const it = this.find(g.dataset.id);
    if (it && it.type === "textbox") this.editText(it.id);
  }
  editText(id) {
    const it = this.find(id); if (!it) return;
    const o = this.ov.get(it.page); if (!o) return;
    const g = o.itemsG.querySelector(`[data-id="${id}"]`); if (!g) return;
    const div = g.querySelector("div"); const fo = g.querySelector("foreignObject");
    this.editing = id;
    div.contentEditable = "plaintext-only";
    div.classList.add("tbx-editing");
    div.style.overflow = "visible";
    div.focus();
    const rng = document.createRange(); rng.selectNodeContents(div); rng.collapse(false);
    const sl = getSelection(); sl.removeAllRanges(); sl.addRange(rng);
    const before = it.text;
    const grow = () => {
      const need = Math.ceil(div.scrollHeight);
      if (need > it.h) { it.h = need; fo.setAttribute("height", need); this.renderUi(it.page); }
    };
    div.addEventListener("input", grow);
    const done = () => {
      div.removeEventListener("input", grow);
      div.removeEventListener("blur", done);
      div.removeEventListener("keydown", key);
      const txt = div.innerText.replace(/\r/g, "").replace(/\n$/, "");
      this.editing = null;
      if (txt !== before) { this.pushUndo(); it.text = txt; this.changed(); }
      if (!txt.trim() && !it.comment) { // an empty text box is removed
        this.items = this.items.filter((i) => i !== it);
        if (this.sel === id) this.sel = null;
        this.renderPage(it.page); this.changed(); this.host.onSelect();
        return;
      }
      this.refresh(it);
    };
    const key = (ev) => { if (ev.key === "Escape") { ev.preventDefault(); div.blur(); } };
    div.addEventListener("blur", done);
    div.addEventListener("keydown", key);
  }

  // ---------------------------------------------------------------- text selection → markup
  #selectionUp(e) {
    if (!this.active) return;
    if (e.target.closest?.(".selbar")) return;
    const tool = this.tool;
    if (tool !== "select" && !MARKUP.has(tool)) return;
    setTimeout(() => {
      const sel = getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) { if (tool === "select") this.hideBar(); return; }
      const range = sel.getRangeAt(0);
      if (!this.view.el.contains(range.commonAncestorContainer)) return;
      const per = this.quadsOfRange(range);
      if (!per.length) return;
      if (MARKUP.has(tool)) { this.addMarkup(tool, per); sel.removeAllRanges(); }
      else this.#showBar(range, per);
    }, 0);
  }

  /** Rectangles (page points) covered by a text selection, per page. */
  quadsOfRange(range) {
    const out = [];
    for (const p of this.view.pages) {
      if (!p.textDiv || !p.textDivs || !range.intersectsNode(p.textDiv)) continue;
      const o = this.ov.get(p.num); if (!o) continue;
      const inv = o.svg.getScreenCTM()?.inverse(); if (!inv) continue;
      const rects = [];
      for (const span of p.textDivs) {
        if (!range.intersectsNode(span)) continue;
        const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
        let tn;
        while ((tn = walker.nextNode())) {
          if (!range.intersectsNode(tn)) continue;
          const len = tn.nodeValue.length;
          const s0 = range.comparePoint(tn, 0) >= 0 ? 0 : (tn === range.startContainer ? range.startOffset : 0);
          const e0 = range.comparePoint(tn, len) <= 0 ? len : (tn === range.endContainer ? range.endOffset : len);
          if (e0 <= s0) continue;
          const r = document.createRange(); r.setStart(tn, s0); r.setEnd(tn, e0);
          for (const cr of r.getClientRects()) {
            if (cr.width < 0.5 || cr.height < 0.5) continue;
            const a = new DOMPoint(cr.left, cr.top).matrixTransform(inv), b = new DOMPoint(cr.right, cr.bottom).matrixTransform(inv);
            rects.push({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) });
          }
        }
      }
      const merged = mergeRects(rects);
      if (merged.length) out.push({ page: p.num, quads: merged });
    }
    return out;
  }

  addMarkup(type, per, extra = {}) {
    const d = clone(this.host.defaults(type));
    this.pushUndo();
    let last = null;
    for (const { page, quads } of per) {
      const it = { id: this.newId(), page, type, quads, ...d, ...extra, date: new Date().toISOString() };
      this.items.push(it); this.refresh(it); last = it;
    }
    this.changed();
    if (last && this.tool === "select") this.select(last.id);
    return last;
  }

  #showBar(range, per) {
    this.hideBar();
    const rs = range.getClientRects();
    const last = rs[rs.length - 1]; if (!last) return;
    const bar = document.createElement("div");
    bar.className = "selbar";
    const cols = ["#FFE600", "#7CFC00", "#FF8FC8", "#7FD3FF"];
    bar.innerHTML = cols.map((c) => `<button class="sw" data-hl="${c}" style="background:${c}" title="${this.host.label("toolHighlight")}"></button>`).join("") +
      `<button data-k="underline" title="${this.host.label("toolUnderline")}">${this.host.icon("underline")}</button>` +
      `<button data-k="strike" title="${this.host.label("toolStrike")}">${this.host.icon("strike")}</button>` +
      `<button data-k="comment" title="${this.host.label("selBarComment")}">${this.host.icon("note")}</button>`;
    document.body.append(bar);
    const bw = bar.offsetWidth;
    bar.style.left = Math.max(8, Math.min(innerWidth - bw - 8, last.right - bw / 2)) + "px";
    bar.style.top = Math.min(innerHeight - 50, last.bottom + 8) + "px";
    bar.addEventListener("mousedown", (e) => e.preventDefault());
    bar.addEventListener("click", (e) => {
      const b = e.target.closest("button"); if (!b) return;
      let it;
      if (b.dataset.hl) it = this.addMarkup("highlight", per, { color: b.dataset.hl });
      else if (b.dataset.k === "underline") it = this.addMarkup("underline", per);
      else if (b.dataset.k === "strike") it = this.addMarkup("strike", per);
      else it = this.addMarkup("highlight", per);
      getSelection().removeAllRanges();
      this.hideBar();
      if (it) { this.select(it.id); if (b.dataset.k === "comment") this.host.focusComment?.(); }
    });
    this.bar = bar;
  }
  hideBar() { this.bar?.remove(); this.bar = null; }

  // ---------------------------------------------------------------- editing API (used by the panels)
  update(id, patch, key = "") {
    const it = this.find(id); if (!it) return;
    this.pushUndo(key || "u" + id + Object.keys(patch).join());
    Object.assign(it, patch);
    this.changed();
    if (this.editing !== id) this.refresh(it);
    this.#propagate(it);
  }
  /** Keep repeated stamps in step with each other. */
  #propagate(it) {
    if (!it.rep || it.syncCopies === false) return;
    for (const c of this.items) {
      if (c === it || c.rep !== it.rep) continue;
      Object.assign(c, { x: it.x, y: it.y, w: it.w, h: it.h, opacity: it.opacity, merge: it.merge, keepRatio: it.keepRatio, syncCopies: it.syncCopies });
      this.refresh(c);
    }
  }
  remove(id) {
    const it = this.find(id); if (!it) return;
    this.pushUndo();
    this.items = this.items.filter((i) => i !== it);
    if (this.sel === id) this.sel = null;
    this.renderPage(it.page);
    this.changed(); this.host.onSelect();
  }
  removeSelected() { if (this.sel) this.remove(this.sel); }
  duplicate(id) {
    const it = this.find(id); if (!it) return;
    this.pushUndo();
    const c = clone(it); c.id = this.newId(); delete c.rep;
    const off = 12;
    if (c.quads) c.quads.forEach((q) => { q.x += off; q.y += off; });
    else if (c.points) c.points = c.points.map(([x, y]) => [x + off, y + off]);
    else if (c.x1 != null) { c.x1 += off; c.x2 += off; c.y1 += off; c.y2 += off; }
    else { c.x += off; c.y += off; }
    this.items.push(c);
    this.refresh(c); this.changed(); this.select(c.id);
  }
  order(id, front) {
    const i = this.items.findIndex((x) => x.id === id); if (i < 0) return;
    this.pushUndo();
    const [it] = this.items.splice(i, 1);
    if (front) this.items.push(it); else this.items.unshift(it);
    this.renderPage(it.page); this.changed();
  }
  nudge(dx, dy) {
    const it = this.selected; if (!it || this.editing) return false;
    this.pushUndo("nudge" + it.id);
    this.#translate(it, clone(it), dx, dy);
    this.#propagate(it);
    this.refresh(it); this.changed();
    return true;
  }

  /** Put copies of a stamp on other pages (all pages or a list). */
  repeat(id, pages) {
    const src = this.find(id); if (!src) return 0;
    this.pushUndo();
    if (!src.rep) src.rep = this.newId();
    this.items = this.items.filter((c) => !(c.rep === src.rep && c !== src));
    let n = 0;
    for (const pg of pages) {
      if (pg === src.page || pg < 1 || pg > this.view.n) continue;
      const c = clone(src); c.id = this.newId(); c.page = pg; c.rep = src.rep;
      const [W, H] = this.pageDims(pg);
      c.x = Math.max(0, Math.min(c.x, W - c.w)); c.y = Math.max(0, Math.min(c.y, H - c.h));
      this.items.push(c); n++;
    }
    this.renderAll(); this.changed();
    return n;
  }
  removeCopies(id) {
    const src = this.find(id); if (!src?.rep) return;
    this.pushUndo();
    this.items = this.items.filter((c) => !(c.rep === src.rep && c !== src));
    delete src.rep;
    this.renderAll(); this.changed(); this.host.onSelect();
  }
  copiesOf(id) {
    const src = this.find(id);
    return src?.rep ? this.items.filter((c) => c.rep === src.rep && c !== src).map((c) => c.page).sort((a, b) => a - b) : [];
  }

  destroy() { this.ro.disconnect(); this.hideBar(); }
}

// ------------------------------------------------------------------ geometry helpers
function mergeRects(rects) {
  rects.sort((a, b) => (Math.abs(a.y - b.y) < 2 ? a.x - b.x : a.y - b.y));
  const out = [];
  for (const r of rects) {
    const l = out[out.length - 1];
    if (l && Math.abs(l.y - r.y) < Math.max(2, r.h * 0.35) && Math.abs(l.h - r.h) < r.h * 0.6 && r.x <= l.x + l.w + 3 && r.x + r.w >= l.x - 3) {
      const x0 = Math.min(l.x, r.x), x1 = Math.max(l.x + l.w, r.x + r.w), y0 = Math.min(l.y, r.y), y1 = Math.max(l.y + l.h, r.y + r.h);
      l.x = x0; l.w = x1 - x0; l.y = y0; l.h = y1 - y0;
    } else out.push({ ...r });
  }
  return out;
}

function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const out = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const [x, y] = out[out.length - 1];
    if (Math.hypot(pts[i][0] - x, pts[i][1] - y) >= tol) out.push(pts[i]);
  }
  out.push(pts[pts.length - 1]);
  return out.map(([x, y]) => [Math.round(x * 100) / 100, Math.round(y * 100) / 100]);
}
