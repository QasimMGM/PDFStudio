// PDFStudio — Annotate mode engine.
// Every page gets an SVG layer drawn in PDF points (origin top-left, y down,
// page orientation as displayed at 0° view rotation). Annotations live in a
// model (items) that is rendered into those layers, edited with the mouse,
// kept in an undo history and written into the PDF by annot-save.js.

import { PX } from "./viewer.js";
import { isAlt, isCtrl, isAltKeyEvent } from "./modkeys.js";

// Alt held => side handles become skew handles (cursor changes via CSS class)
{
  const set = (on) => document.body && document.body.classList.toggle("alt-key", on);
  addEventListener("keydown", (e) => { if (isAltKeyEvent(e)) set(true); });
  addEventListener("keyup", (e) => { if (isAltKeyEvent(e)) set(false); });
  addEventListener("blur", () => set(false));
}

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
    fillOn: true, fill: "#FFFFFF", stroke: "#000000", strokeW: 1, fillOpacity: 1, strokeOpacity: 1 },
  ink: { stroke: "#E53935", strokeW: 2.5, opacity: 1 },
  rect: { fillOn: true, fill: "#FFFFFF", stroke: "#000000", strokeW: 1, fillOpacity: 1, strokeOpacity: 1 },
  ellipse: { fillOn: true, fill: "#FFFFFF", stroke: "#000000", strokeW: 1, fillOpacity: 1, strokeOpacity: 1 },
  polygon: { sides: 5, fillOn: true, fill: "#FFFFFF", stroke: "#000000", strokeW: 1, fillOpacity: 1, strokeOpacity: 1 },
  star: { sides: 5, inner: 0.4, fillOn: true, fill: "#FFFFFF", stroke: "#000000", strokeW: 1, fillOpacity: 1, strokeOpacity: 1 },
  line: { stroke: "#000000", strokeW: 1, opacity: 1 },
  arrow: { stroke: "#000000", strokeW: 1, opacity: 1 },
  stamp: { opacity: 1 },
  signature: { opacity: 1 },
  image: { opacity: 1 },
};

/** Which property controls each kind of element offers. */
export const FIELDS = {
  highlight: ["color", "opacity"],
  underline: ["color", "strokeW", "opacity"],
  strike: ["color", "strokeW", "opacity"],
  note: ["color", "opacity"],
  textbox: ["text", "fill", "fillOpacity", "stroke", "strokeW", "dash", "strokeOpacity"],
  ink: ["stroke", "strokeW", "dash", "opacity"],
  rect: ["fill", "fillOpacity", "stroke", "strokeW", "dash", "strokeOpacity"],
  ellipse: ["fill", "fillOpacity", "stroke", "strokeW", "dash", "strokeOpacity"],
  polygon: ["sides", "fill", "fillOpacity", "stroke", "strokeW", "dash", "strokeOpacity"],
  star: ["sides", "inner", "fill", "fillOpacity", "stroke", "strokeW", "dash", "strokeOpacity"],
  line: ["stroke", "strokeW", "dash", "opacity"],
  arrow: ["stroke", "strokeW", "dash", "opacity"],
  stamp: ["opacity"], signature: ["opacity"], image: ["opacity"],
};
/** Dash pattern (in stroke widths) for the line types: null = continuous. */
export function dashPattern(it) {
  const w = Math.max(it.strokeW || 1, 1);
  if (it.dash === "dot") return [w, w * 1.7];
  if (it.dash === "dash") return [w * 4.5, w * 2.5];
  return null;
}
export const MARKUP = new Set(["highlight", "underline", "strike"]);
export const BOXED = new Set(["textbox", "rect", "ellipse", "polygon", "star", "stamp", "signature", "image"]);
export const PIC = new Set(["stamp", "signature", "image"]);
export const rgba = (hex, a) => { const n = parseInt((hex || "#000000").slice(1), 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`; };
const DRAG_TOOLS = new Set(["note", "textbox", "ink", "rect", "ellipse", "polygon", "star", "line", "arrow", "stamp", "signature", "image"]);
const REVERT_AFTER = new Set(["note", "textbox", "stamp", "signature", "image"]);
export const NOTE_SIZE = 11;

const SPLIT = new Set(["rect", "ellipse", "polygon", "star", "textbox"]);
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


/** Box a boxed item really covers on the page (after its turn / skew). */
export function visBox(it) {
  if (BOXED.has(it.type) && it.tf) {
    const cs = cornersOf(it);
    const xs = cs.map((p) => p[0]), ys = cs.map((p) => p[1]);
    return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
  }
  return bboxOf(it);
}

// ---- transform (turn / skew) of boxed items: it.tf = SVG matrix [a b c d e f] in page space, it.pv = pivot offset from the box centre
export const IDM = [1, 0, 0, 1, 0, 0];
export const tfMul = (A, B) => [A[0] * B[0] + A[2] * B[1], A[1] * B[0] + A[3] * B[1], A[0] * B[2] + A[2] * B[3], A[1] * B[2] + A[3] * B[3],
  A[0] * B[4] + A[2] * B[5] + A[4], A[1] * B[4] + A[3] * B[5] + A[5]];
export const tfApply = (T, x, y) => [T[0] * x + T[2] * y + T[4], T[1] * x + T[3] * y + T[5]];
export function tfInv(T) {
  const det = T[0] * T[3] - T[1] * T[2] || 1e-9;
  const a = T[3] / det, b = -T[1] / det, c = -T[2] / det, d = T[0] / det;
  return [a, b, c, d, -(a * T[4] + c * T[5]), -(b * T[4] + d * T[5])];
}
export const tfIsId = (T) => !T || T.every((v, i) => Math.abs(v - IDM[i]) < 1e-7);
/** Page-space corners of an item's box (after turning/skewing). */
export function cornersOf(it) {
  const b = bboxOf(it), T = it.tf || IDM;
  return [[b.x, b.y], [b.x + b.w, b.y], [b.x + b.w, b.y + b.h], [b.x, b.y + b.h]].map(([x, y]) => tfApply(T, x, y));
}
/** The vertices of a polygon / star fitted to the item's box. */
export function polyPoints(it) {
  const n = Math.max(3, Math.min(24, Math.round(it.sides || 5)));
  const star = it.type === "star", inner = Math.max(0.05, Math.min(0.95, it.inner ?? 0.4));
  const cnt = star ? n * 2 : n, raw = [];
  for (let k = 0; k < cnt; k++) {
    const a = -Math.PI / 2 + (2 * Math.PI * k) / cnt, r = star && k % 2 ? inner : 1;
    raw.push([r * Math.cos(a), r * Math.sin(a)]);
  }
  const xs = raw.map((p) => p[0]), ys = raw.map((p) => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  return raw.map(([x, y]) => [it.x + ((x - x0) / (x1 - x0 || 1)) * it.w, it.y + ((y - y0) / (y1 - y0 || 1)) * it.h]);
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
    (it.strokeW > 0 ? `border:${it.strokeW}px ${it.dash === "dot" ? "dotted" : it.dash === "dash" ? "dashed" : "solid"} ${rgba(it.stroke, it.strokeOpacity ?? it.opacity ?? 1)};` : "");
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
    this.more = new Set();         // further selected ids (Shift-click / marquee); `sel` is the first one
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
    // right click ends the current tool and goes back to Select
    view.el.addEventListener("contextmenu", (e) => {
      if (this.active && this.tool !== "select") { e.preventDefault(); this.setTool("select"); }
    });
    this.bar = null;
    this.ro = new ResizeObserver((ents) => { for (const en of ents) { const n = +en.target.dataset.page; const o = this.ov.get(n); if (o) this.layout(n); } });
  }

  // ---------------------------------------------------------------- ids / data
  newId() { return "a" + Date.now().toString(36) + (this.seq++).toString(36); }
  find(id) { return this.items.find((i) => i.id === id) || null; }
  get selected() { return this.sel ? this.find(this.sel) : null; }
  get selIds() { return this.sel ? [this.sel, ...this.more] : []; }
  get selItems() { return this.selIds.map((i) => this.find(i)).filter(Boolean); }
  isSel(id) { return id === this.sel || this.more.has(id); }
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
    for (const id of [...this.more]) if (!this.find(id)) this.more.delete(id);
    if (this.sel && !this.find(this.sel)) { this.sel = this.more.size ? [...this.more][0] : null; this.more.delete(this.sel); }
    this.renderAll();
    this.dirty = true;
    this.host.onChange(); this.host.onSelect();
  }
  canUndo() { return this.undoStack.length > 0; }
  canRedo() { return this.redoStack.length > 0; }

  /** Replace the whole model (used when a file is opened). */
  load(items, imgs) {
    this.items = items; this.imgs = imgs || this.imgs;
    this.undoStack = []; this.redoStack = []; this.sel = null; this.more.clear(); this.dirty = false;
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
      cap.addEventListener("pointermove", (e) => this.#ghostMove(e, p.num));
      cap.addEventListener("pointerleave", () => this.#ghostOff());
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
    if (!on) { this.sel = null; this.more.clear(); this.hideBar(); }
    this.ov.forEach((o, n) => { this.#applyInteractivity(o); this.renderUi(n); });
    this.host.onSelect();
  }
  setTool(tool, arg = null) {
    this.tool = tool; this.toolArg = arg;
    if (tool !== "select" || !this.sel) { /* keep selection only for select tool */ }
    if (tool !== "select") { this.sel = null; this.more.clear(); }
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
        const K = NOTE_SIZE / 22;                                  // the icon is drawn on a 22-unit grid and scaled
        g.append(mk("rect", { x: it.x - 3, y: it.y - 3, width: NOTE_SIZE + 6, height: NOTE_SIZE + 6, fill: "transparent" }));   // easier to hit
        const s = mk("g", { transform: `translate(${it.x} ${it.y}) scale(${K})` });
        s.append(mk("path", { d: "M0 0h22v16h-12l-6 5v-5h-4z", fill: it.color, stroke: "rgba(0,0,0,.55)", "stroke-width": 1 / K * 0.7, "stroke-linejoin": "round" }));
        s.append(mk("path", { d: "M5 5h12M5 10h8", stroke: "rgba(0,0,0,.6)", "stroke-width": 1.4 / K * 0.8, "stroke-linecap": "round", fill: "none" }));
        g.append(s);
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
      case "polygon": case "star": {
        const pts = polyPoints(it).map((p) => p.join(",")).join(" ");
        g.append(mk("polygon", { points: pts, fill: it.fillOn ? it.fill : "none", "fill-opacity": fo_(it), stroke: it.strokeW > 0 ? it.stroke : "none", "stroke-opacity": so_(it), "stroke-width": it.strokeW, "stroke-linejoin": "miter", "pointer-events": it.fillOn ? "all" : "visiblePainted" }));
        if (!it.fillOn) g.append(mk("polygon", { points: pts, fill: "none", stroke: "transparent", "stroke-width": Math.max(8, it.strokeW), "pointer-events": "stroke" }));
        break;
      }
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
    const dp = dashPattern(it);
    if (dp && it.type !== "textbox") g.querySelectorAll("[stroke]").forEach((el) => {
      const st = el.getAttribute("stroke");
      if (st && st !== "none" && st !== "transparent") el.setAttribute("stroke-dasharray", dp.join(" "));
    });
    if (it.tf && BOXED.has(it.type)) g.setAttribute("transform", `matrix(${it.tf.join(" ")})`);
    if (it.type === "note" || it.comment) this.#noteEvents(g, it);
    return g;
  }

  // ---------------------------------------------------------------- notes: the text sits in the note itself
  /** Hovering a note shows its text; a click (without dragging) opens it for editing. */
  #noteEvents(g, it) {
    g.addEventListener("pointerenter", () => this.#showTip(g, it.id));
    g.addEventListener("pointerleave", () => this.#hideTip());
    let sx = 0, sy = 0, moved = false;
    g.addEventListener("pointerdown", (e) => { sx = e.clientX; sy = e.clientY; moved = false; this.#hideTip(); });
    g.addEventListener("pointermove", (e) => { if (Math.hypot(e.clientX - sx, e.clientY - sy) > 4) moved = true; });
    g.addEventListener("pointerup", (e) => {
      if (moved || e.button !== 0 || it.type !== "note" || this.tool !== "select") return;
      setTimeout(() => { if (this.find(it.id)) this.openNote(it.id); }, 0);
    });
  }
  #showTip(g, id) {
    const it = this.find(id); if (!it || !it.comment || this.notePop) return;
    this.#hideTip();
    const tip = document.createElement("div");
    tip.className = "notetip"; tip.dir = "auto"; tip.textContent = it.comment;
    document.body.append(tip);
    const r = g.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight;
    tip.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2)) + "px";
    tip.style.top = (r.bottom + 8 + h > innerHeight ? Math.max(8, r.top - h - 8) : r.bottom + 8) + "px";
    this.tipEl = tip;
  }
  #hideTip() { if (this.tipEl) { this.tipEl.remove(); this.tipEl = null; } }
  /** Small editor next to a note (or any marked item): the text is written straight into the item. */
  openNote(id) {
    this.closeNote();
    const it = this.find(id); if (!it) return;
    const o = this.ov.get(it.page), el = o && o.itemsG.querySelector(`[data-id="${id}"]`); if (!el) return;
    this.#hideTip();
    const r = el.getBoundingClientRect(), pop = document.createElement("div");
    pop.className = "notepop";
    const ta = document.createElement("textarea");
    ta.dir = "auto"; ta.rows = 4; ta.placeholder = this.host.label("commentPh"); ta.value = it.comment || "";
    pop.append(ta); document.body.append(pop);
    const w = pop.offsetWidth, h = pop.offsetHeight;
    pop.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.left)) + "px";
    pop.style.top = (r.bottom + 8 + h > innerHeight ? Math.max(8, r.top - h - 8) : r.bottom + 8) + "px";
    ta.addEventListener("input", () => this.update(id, { comment: ta.value }, "cm" + id));
    ta.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); this.closeNote(); } });
    const away = (e) => { if (!pop.contains(e.target)) this.closeNote(); };
    setTimeout(() => document.addEventListener("pointerdown", away, true), 0);
    this.notePop = { pop, id, away };
    ta.focus();
  }
  closeNote() {
    const n = this.notePop; if (!n) return;
    this.notePop = null;
    document.removeEventListener("pointerdown", n.away, true);
    n.pop.remove();
    const it = this.find(n.id);
    if (it && it.type === "note" && !(it.comment || "").trim()) this.remove(n.id);     // an empty note is not kept
  }

  // ---------------------------------------------------------------- selection UI
  renderUi(num) {
    const o = this.ov.get(num); if (!o) return;
    o.uiG.replaceChildren();
    const sels = this.active ? this.selItems.filter((i) => i.page === num) : [];
    if (!sels.length) return;
    const s = this.view.scale * PX;
    if (this.selIds.length > 1) { this.#drawGroup(o, sels); return; }
    const it = sels[0];
    const hs = 9 / s;
    const b = bboxOf(it);
    const T = it.tf || IDM, boxed = BOXED.has(it.type);
    const P = (x, y) => (boxed ? tfApply(T, x, y) : [x, y]);
    const cs = boxed ? cornersOf(it) : [[b.x, b.y], [b.x + b.w, b.y], [b.x + b.w, b.y + b.h], [b.x, b.y + b.h]];
    o.uiG.append(mk("polygon", { points: cs.map((p) => p.join(",")).join(" "), fill: "none", stroke: "#0F8FFF", "stroke-width": 1, "stroke-dasharray": "4 3", "vector-effect": "non-scaling-stroke", "pointer-events": "none" }));
    const handle = (name, [x, y], cur) => {
      const r = mk("rect", { x: x - hs / 2, y: y - hs / 2, width: hs, height: hs, fill: "#fff", stroke: "#0F8FFF", "stroke-width": 1.2, "vector-effect": "non-scaling-stroke", "data-h": name, class: "handle" });
      r.style.cursor = cur;
      o.uiG.append(r);
    };
    if (boxed) {
      const { x, y, w, h } = b;
      handle("nw", P(x, y), "nwse-resize"); handle("n", P(x + w / 2, y), "ns-resize"); handle("ne", P(x + w, y), "nesw-resize");
      handle("e", P(x + w, y + h / 2), "ew-resize"); handle("se", P(x + w, y + h), "nwse-resize"); handle("s", P(x + w / 2, y + h), "ns-resize");
      handle("sw", P(x, y + h), "nesw-resize"); handle("w", P(x, y + h / 2), "ew-resize");
      // rotation handle above the top edge, and the movable centre of rotation
      const top = P(x + w / 2, y), dir = [T[2] * -1, T[3] * -1], dl = Math.hypot(dir[0], dir[1]) || 1;
      const rp = [top[0] + (dir[0] / dl) * (26 / s), top[1] + (dir[1] / dl) * (26 / s)];
      o.uiG.append(mk("line", { x1: top[0], y1: top[1], x2: rp[0], y2: rp[1], stroke: "#0F8FFF", "stroke-width": 1, "vector-effect": "non-scaling-stroke", "pointer-events": "none" }));
      const rot = mk("circle", { cx: rp[0], cy: rp[1], r: hs * 0.62, fill: "#fff", stroke: "#0F8FFF", "stroke-width": 1.2, "vector-effect": "non-scaling-stroke", "data-h": "rot", class: "handle" });
      rot.style.cursor = "grab"; o.uiG.append(rot);
      const pv = it.pv || [0, 0], pc = P(x + w / 2 + pv[0], y + h / 2 + pv[1]);
      const piv = mk("circle", { cx: pc[0], cy: pc[1], r: hs * 0.5, fill: "rgba(15,143,255,.25)", stroke: "#0F8FFF", "stroke-width": 1.2, "vector-effect": "non-scaling-stroke", "data-h": "pivot", class: "handle" });
      piv.style.cursor = "move"; o.uiG.append(piv);
      o.uiG.append(mk("path", { d: `M${pc[0] - hs * 0.9} ${pc[1]}H${pc[0] + hs * 0.9}M${pc[0]} ${pc[1] - hs * 0.9}V${pc[1] + hs * 0.9}`, stroke: "#0F8FFF", "stroke-width": 1, "vector-effect": "non-scaling-stroke", "pointer-events": "none" }));
    } else if (it.type === "line" || it.type === "arrow") {
      handle("p1", [it.x1, it.y1], "crosshair"); handle("p2", [it.x2, it.y2], "crosshair");
    }
  }

  /** Frames of several selected items plus one box round all of them (no handles). */
  #drawGroup(o, sels) {
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    for (const it of sels) {
      const b = visBox(it); x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
      const cs = BOXED.has(it.type) ? cornersOf(it) : [[b.x, b.y], [b.x + b.w, b.y], [b.x + b.w, b.y + b.h], [b.x, b.y + b.h]];
      o.uiG.append(mk("polygon", { points: cs.map((p) => p.join(",")).join(" "), fill: "none", stroke: "#0F8FFF", "stroke-width": 1, "stroke-dasharray": "4 3", "vector-effect": "non-scaling-stroke", "pointer-events": "none" }));
    }
    o.uiG.append(mk("rect", { x: x0, y: y0, width: x1 - x0, height: y1 - y0, fill: "rgba(15,143,255,.05)", stroke: "#0F8FFF", "stroke-width": 1.4, "vector-effect": "non-scaling-stroke", "pointer-events": "none" }));
  }

  /** Select an item; with `add` (Shift) it is added to / removed from the selection (same page only). */
  select(id, add = false) {
    const pages = new Set(this.selItems.map((i) => i.page));
    if (add && id && this.sel) {
      const it = this.find(id), cur = this.selected;
      if (!it || (cur && it.page !== cur.page)) return;
      if (this.isSel(id)) {
        if (id === this.sel) { const nx = [...this.more][0]; this.sel = nx || null; if (nx) this.more.delete(nx); }
        else this.more.delete(id);
      } else this.more.add(id);
    } else { this.sel = id; this.more = new Set(); }
    this.selItems.forEach((i) => pages.add(i.page));
    pages.forEach((n) => this.renderUi(n));
    this.host.onSelect();
  }
  selectMany(ids) {
    const pages = new Set(this.selItems.map((i) => i.page));
    this.sel = ids[0] || null; this.more = new Set(ids.slice(1));
    this.selItems.forEach((i) => pages.add(i.page));
    pages.forEach((n) => this.renderUi(n));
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
    if (this.tool === "select" && e.button === 0) {
      const num = this.#pageOfEvent(e);
      if (num && !e.target.closest(".textLayer span, .selbar, input, textarea")) this.#marquee(e, num);
    }
    if (this.sel && this.tool === "select" && !e.shiftKey) { this.sel = null; this.more.clear(); this.host.onSelect(); this.ov.forEach((o, n) => this.renderUi(n)); }
    if (!e.target.closest(".selbar")) this.hideBar();
  }

  #svgDown(e, num) {
    if (!this.active || e.button !== 0) return;
    const h = e.target.closest?.("[data-h]");
    const g = e.target.closest?.("[data-id]");
    if (h && this.selected) { e.preventDefault(); e.stopPropagation(); this.#startResize(e, num, this.selected, h.dataset.h); return; }
    if (this.tool !== "select") return;
    if (g) {
      const it = this.find(g.dataset.id);
      if (!it) return;
      if (this.editing === it.id) return;
      e.preventDefault(); e.stopPropagation();
      if (e.shiftKey) {                       // Shift: add to / take from the selection (a drag still moves, straight)
        const was = this.isSel(it.id);
        if (!was) this.select(it.id, true);
        this.#startMove(e, num, it, was);
        return;
      }
      if (!(this.isSel(it.id) && this.selIds.length > 1)) this.select(it.id);
      this.#startMove(e, num, it);
    }
  }

  #startMove(e, num, it, toggleOff = false) {
    this.pushUndo();
    let group = this.selItems.filter((i) => i.page === num);
    if (!group.includes(it)) group = [it];
    let origs = group.map(clone);
    const [x0, y0] = this.#pt(num, e);
    let moved = false;
    const move = (ev) => {
      const [x, y] = this.#pt(num, ev);
      let dx = x - x0, dy = y - y0;
      if (!moved && Math.hypot(dx, dy) * this.view.scale * PX < 3) return;
      if (!moved && isCtrl(ev)) {            // Ctrl: the copies are what moves
        const copies = group.map((g) => { const c = clone(g); c.id = this.newId(); this.items.push(c); return c; });
        group = copies; origs = copies.map(clone);
        this.sel = copies[0].id; this.more = new Set(copies.slice(1).map((c) => c.id));
        this.renderPage(num); this.host.onSelect();
      }
      moved = true;
      if (ev.shiftKey) { if (Math.abs(dx) >= Math.abs(dy)) dy = 0; else dx = 0; }       // Shift: straight line
      group.forEach((g, i) => this.#translate(g, origs[i], dx, dy));
      group.forEach((g) => this.refresh(g));
    };
    const up = () => {
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up);
      if (!moved) { this.undoStack.pop(); if (toggleOff) this.select(it.id, true); return; }
      this.changed(); this.host.onSelect();
    };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
  }

  /** Drag a rectangle on empty page space: everything it touches becomes the selection (Shift adds). */
  #marquee(e, num) {
    const o = this.ov.get(num); if (!o) return;
    const [x0, y0] = this.#pt(num, e);
    const s = this.view.scale * PX;
    const add = e.shiftKey, base = add ? this.selIds : [];
    let box = null, on = false, x1 = x0, y1 = y0;
    const move = (ev) => {
      [x1, y1] = this.#pt(num, ev);
      if (!on && Math.hypot(x1 - x0, y1 - y0) * s < 5) return;
      if (!on) { on = true; document.body.classList.add("marquee"); box = mk("rect", { fill: "rgba(15,143,255,.12)", stroke: "#0F8FFF", "stroke-width": 1, "stroke-dasharray": "4 3", "vector-effect": "non-scaling-stroke", "pointer-events": "none" }); o.uiG.append(box); }
      getSelection()?.removeAllRanges();
      box.setAttribute("x", Math.min(x0, x1)); box.setAttribute("y", Math.min(y0, y1));
      box.setAttribute("width", Math.abs(x1 - x0)); box.setAttribute("height", Math.abs(y1 - y0));
    };
    const up = () => {
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up);
      document.body.classList.remove("marquee");
      if (!on) return;
      box?.remove();
      const rx0 = Math.min(x0, x1), rx1 = Math.max(x0, x1), ry0 = Math.min(y0, y1), ry1 = Math.max(y0, y1);
      const hit = this.items.filter((i) => i.page === num).filter((i) => { const b = visBox(i); return b.x < rx1 && b.x + b.w > rx0 && b.y < ry1 && b.y + b.h > ry0; }).map((i) => i.id);
      const ids = add && this.selected && this.selected.page === num ? [...new Set([...base, ...hit])] : hit;
      if (ids.length) this.selectMany(ids);
      else { this.sel = null; this.more.clear(); this.host.onSelect(); this.ov.forEach((oo, n) => this.renderUi(n)); }
    };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
  }

  #translate(it, orig, dx, dy) {
    if (orig.quads) it.quads = orig.quads.map((q) => ({ ...q, x: q.x + dx, y: q.y + dy }));
    else if (orig.points) it.points = orig.points.map(([x, y]) => [x + dx, y + dy]);
    else if (orig.x1 != null) { it.x1 = orig.x1 + dx; it.y1 = orig.y1 + dy; it.x2 = orig.x2 + dx; it.y2 = orig.y2 + dy; }
    else if (orig.tf) { it.tf = [orig.tf[0], orig.tf[1], orig.tf[2], orig.tf[3], orig.tf[4] + dx, orig.tf[5] + dy]; }
    else { it.x = orig.x + dx; it.y = orig.y + dy; }
  }

  #startResize(e, num, it, hname) {
    this.pushUndo();
    const orig = clone(it);
    const T0 = orig.tf || IDM, Ti = tfInv(T0);
    const ratio = orig.w && orig.h ? orig.w / orig.h : 1;
    const cx = (orig.x ?? 0) + (orig.w ?? 0) / 2, cy = (orig.y ?? 0) + (orig.h ?? 0) / 2;
    const alt = isAlt(e), side = hname.length === 1 && "nsew".includes(hname);
    const pv0 = orig.pv || [0, 0];
    const pivPage = BOXED.has(it.type) ? tfApply(T0, cx + pv0[0], cy + pv0[1]) : null;
    const a0 = (() => { const [px, py] = this.#pt(num, e); return pivPage ? Math.atan2(py - pivPage[1], px - pivPage[0]) : 0; })();
    let moved = false;
    const finishTf = () => { if (tfIsId(it.tf)) delete it.tf; };
    const move = (ev) => {
      const [px, py] = this.#pt(num, ev);
      moved = true;
      if (hname === "rot") {
        let d = Math.atan2(py - pivPage[1], px - pivPage[0]) - a0;
        if (ev.shiftKey) { const st = Math.PI / 12; const tot = Math.atan2(T0[1], T0[0]) + d; d = Math.round(tot / st) * st - Math.atan2(T0[1], T0[0]); }
        const c = Math.cos(d), sn = Math.sin(d);
        const R = [c, sn, -sn, c, pivPage[0] - c * pivPage[0] + sn * pivPage[1], pivPage[1] - sn * pivPage[0] - c * pivPage[1]];
        it.tf = tfMul(R, T0); finishTf();
      } else if (hname === "pivot") {
        let [lx, ly] = tfApply(Ti, px, py);
        if (ev.shiftKey) {                                              // Shift: straight along the item's own horizontal or vertical from where the drag began
          if (Math.abs(lx - cx - pv0[0]) >= Math.abs(ly - cy - pv0[1])) ly = cy + pv0[1]; else lx = cx + pv0[0];
        }
        it.pv = [lx - cx, ly - cy];
        if (Math.hypot(it.pv[0], it.pv[1]) < 0.5) delete it.pv;
      } else if (alt && side) {                                         // Alt + side handle: skew
        const [lx, ly] = tfApply(Ti, px, py);
        const x0 = orig.x, y0 = orig.y, x1 = orig.x + orig.w, y1 = orig.y + orig.h, fixed = isCtrl(ev);
        let S;
        if (hname === "n" || hname === "s") {
          const hy = hname === "n" ? y0 : y1, ref = fixed ? (hname === "n" ? y1 : y0) : cy;
          const k = Math.max(-8, Math.min(8, (lx - cx) / (hy - ref || 1)));
          S = [1, 0, k, 1, -k * ref, 0];
        } else {
          const hx = hname === "w" ? x0 : x1, ref = fixed ? (hname === "w" ? x1 : x0) : cx;
          const k = Math.max(-8, Math.min(8, (ly - cy) / (hx - ref || 1)));
          S = [1, k, 0, 1, 0, -k * ref];
        }
        it.tf = tfMul(T0, S); finishTf();
      } else if (hname === "p1") { it.x1 = px; it.y1 = py; }
      else if (hname === "p2") { it.x2 = px; it.y2 = py; if (ev.shiftKey) { const dx = px - it.x1, dy = py - it.y1; if (Math.abs(dx) > Math.abs(dy) * 2) it.y2 = it.y1; else if (Math.abs(dy) > Math.abs(dx) * 2) it.x2 = it.x1; } }
      else {
        const [x, y] = tfApply(Ti, px, py);                              // pointer in the item's own (un-turned) coordinates
        const sym = isCtrl(ev);                            // Ctrl: grow/shrink from both opposite sides
        let x0 = orig.x, y0 = orig.y, x1 = orig.x + orig.w, y1 = orig.y + orig.h;
        if (sym) {
          if (hname.includes("w") || hname.includes("e")) { const d = Math.max(Math.abs(x - cx), 3); x0 = cx - d; x1 = cx + d; }
          if (hname.includes("n") || hname.includes("s")) { const d = Math.max(Math.abs(y - cy), 3); y0 = cy - d; y1 = cy + d; }
        } else {
          if (hname.includes("w")) x0 = Math.min(x, x1 - 6);
          if (hname.includes("e")) x1 = Math.max(x, x0 + 6);
          if (hname.includes("n")) y0 = Math.min(y, y1 - 6);
          if (hname.includes("s")) y1 = Math.max(y, y0 + 6);
        }
        if (hname.length === 2 && !ev.shiftKey) {                        // corners keep the proportions (Shift = free)
          let w = x1 - x0, h = y1 - y0;
          if (w / ratio > h) h = w / ratio; else w = h * ratio;
          if (sym) { x0 = cx - w / 2; x1 = cx + w / 2; y0 = cy - h / 2; y1 = cy + h / 2; }
          else { if (hname.includes("w")) x0 = x1 - w; else x1 = x0 + w; if (hname.includes("n")) y0 = y1 - h; else y1 = y0 + h; }
        }
        it.x = x0; it.y = y0; it.w = x1 - x0; it.h = y1 - y0;
      }
      this.refresh(it);
    };
    const up = () => {
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up);
      if (!moved) { this.undoStack.pop(); return; }
      this.changed(); this.host.onSelect();
    };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
  }

  // ---------------------------------------------------------------- creating with the mouse
  /** A stamp / signature / picture about to be placed follows the mouse, in its real size, so that its place and size are seen before the click. */
  #ghostMove(e, num) {
    if (!this.active || !PIC.has(this.tool) || !this.toolArg || e.buttons) { this.#ghostOff(); return; }
    const o = this.ov.get(num); if (!o) return;
    const [x, y] = this.#pt(num, e);
    const it = this.#buildItem(this.tool, num, { x0: x, y0: y, x1: x, y1: y, pts: [[x, y]], dragged: false });
    if (!it) return;
    it.id = "tmp";
    if (this._ghost && (!this._ghost.isConnected || this._ghostO !== o)) this.#ghostOff();
    if (!this._ghost) { this._ghost = mk("g", { "pointer-events": "none", opacity: 0.6 }); this._ghostO = o; o.uiG.append(this._ghost); }
    this._ghost.replaceChildren(this.build(it));
  }
  #ghostOff() { if (this._ghost) { this._ghost.remove(); this._ghost = null; this._ghostO = null; } }

  #capDown(e, num) {
    this.#ghostOff();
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
    let shift = false, center = false;
    const draw = () => {
      prev.replaceChildren();
      if (tool === "ink") { prev.append(mk("path", { d: inkPathD(pts), fill: "none", stroke: d.stroke, "stroke-width": d.strokeW, "stroke-linecap": "round", "stroke-linejoin": "round", opacity: d.opacity })); return; }
      // the real shape, with its own colour / width / fill, grows under the mouse
      const it = this.#buildItem(tool, num, { x0, y0, x1, y1, pts, dragged: true, shift, center });
      if (it) { it.id = "tmp"; prev.append(this.build(it)); }
    };
    const move = (ev) => {
      [x1, y1] = this.#pt(num, ev);
      shift = ev.shiftKey; center = isCtrl(ev);
      if (Math.hypot(x1 - x0, y1 - y0) * s > 3) dragged = true;
      if (tool === "ink") pts.push([x1, y1]);
      if (ev.shiftKey && (tool === "line" || tool === "arrow")) { if (Math.abs(x1 - x0) > Math.abs(y1 - y0) * 2) y1 = y0; else if (Math.abs(y1 - y0) > Math.abs(x1 - x0) * 2) x1 = x0; }
      if (dragged) draw();
    };
    const up = (ev) => {
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up);
      prev.remove();
      this.#finishCreate(tool, num, { x0, y0, x1, y1, pts, dragged, shift: ev.shiftKey, center: isCtrl(ev) });
    };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
  }

  /** The item a drag would create (also used for the live preview while drawing). */
  #buildItem(tool, num, g) {
    const d = clone(this.host.defaults(tool));
    const [W, H] = this.pageDims(num);
    let it = null;
    if (g.center && g.dragged && ["rect", "ellipse", "polygon", "star", "line", "arrow", "textbox"].includes(tool)) {
      // Ctrl: the first point is the centre
      let dx = g.x1 - g.x0, dy = g.y1 - g.y0;
      if (g.shift && tool !== "line" && tool !== "arrow") { const m = Math.max(Math.abs(dx), Math.abs(dy)); dx = (dx < 0 ? -1 : 1) * m; dy = (dy < 0 ? -1 : 1) * m; }
      g = { ...g, x0: g.x0 - dx, y0: g.y0 - dy, x1: g.x0 + dx, y1: g.y0 + dy, shift: false };
    }
    const bx = Math.min(g.x0, g.x1), by = Math.min(g.y0, g.y1), bw = Math.abs(g.x1 - g.x0), bh = Math.abs(g.y1 - g.y0);
    switch (tool) {
      case "ink": {
        const pts = simplify(g.pts, 0.6);
        it = { type: "ink", points: pts, ...d };
        break;
      }
      case "rect": case "ellipse": case "polygon": case "star": {
        let w = bw, h = bh, x = bx, y = by;
        if (!g.dragged) { w = d.defW || 110; h = d.defH || 70; x = g.x0 - w / 2; y = g.y0 - h / 2; }
        else if (g.shift) { const m = Math.max(w, h); w = h = m; x = g.x1 < g.x0 ? g.x0 - m : g.x0; y = g.y1 < g.y0 ? g.y0 - m : g.y0; }
        it = { type: tool, x, y, w, h, ...d };
        break;
      }
      case "line": case "arrow":
        if (!g.dragged) { g.x1 = g.x0 + (d.defLen || 120); g.y1 = g.y0; }
        it = { type: tool, x1: g.x0, y1: g.y0, x2: g.x1, y2: g.y1, ...d };
        break;
      case "textbox": {
        let w = bw, h = bh, x = bx, y = by;
        if (!g.dragged || w < 30 || h < 16) { w = d.defW || 190; h = d.defH || Math.round(d.size * 1.4 + 8); x = g.x0; y = g.y0; }
        it = { type: "textbox", x, y, w, h, text: "", ...d };
        break;
      }
      case "note":
        it = { type: "note", x: g.x0 - 3, y: g.y0 - 3, ...d, comment: "" };
        break;
      case "stamp": case "signature": case "image": {
        const lib = this.toolArg;
        if (!lib) return null;
        const iw = lib.defW || d.defW || Math.min(160, W * 0.28);
        const ratio = lib.w / lib.h;
        let w = iw, h = lib.defH && lib.defW ? lib.defH : iw / ratio, x = g.x0 - w / 2, y = g.y0 - h / 2;
        if (g.dragged && bw > 10) { w = bw; h = bw / ratio; x = bx; y = by; }
        it = { type: tool, x, y, w, h, imgId: lib.imgId, libId: lib.id, name: lib.name, ...d };
        break;
      }
    }
    return it;
  }

  #finishCreate(tool, num, g) {
    const it = this.#buildItem(tool, num, g);
    if (!it) return;
    const [W, H] = this.pageDims(num);
    delete it.defW; delete it.defH; delete it.defLen;
    it.id = this.newId(); it.page = num; it.date = new Date().toISOString();
    if (it.x != null && BOXED.has(it.type)) { it.x = Math.max(-5, Math.min(it.x, W - 10)); it.y = Math.max(-5, Math.min(it.y, H - 10)); }
    this.pushUndo();
    this.items.push(it);
    this.changed();
    this.refresh(it);
    if (REVERT_AFTER.has(tool)) this.setTool("select");
    this.select(it.id);
    if (tool === "textbox") this.editText(it.id);
    if (tool === "note") this.openNote(it.id);
  }

  // ---------------------------------------------------------------- text box editing
  #dbl(e) {
    if (!this.active || this.tool !== "select") return;
    if (e.target.closest?.("[data-h=pivot]") && this.selected?.pv) {          // double-click the centre of rotation: back to the middle
      const it = this.selected; this.pushUndo(); delete it.pv; this.refresh(it); this.changed(); return;
    }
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

  /**
   * Marks the selected text. The same mark on the same text again takes it off (toggle): the new quads are compared with the marks of this
   * type already on the page. A different colour of a highlight replaces the old colour instead.
   */
  addMarkup(type, per, extra = {}) {
    const d = clone(this.host.defaults(type));
    const area = (q) => Math.max(0, q.w) * Math.max(0, q.h);
    const inter = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
    const covered = (q, items) => items.some((it) => it.quads.some((e) => inter(q, e) >= 0.8 * area(q)));
    const touch = (q, e) => inter(q, e) >= 0.3 * Math.min(area(q), area(e));
    const removeIds = new Set(), fresh = [];
    let skipped = false;
    for (const { page, quads } of per) {
      const same = this.items.filter((it) => it.type === type && it.page === page && it.quads);
      const recolor = (it) => type === "highlight" && extra.color && it.color !== extra.color;
      const keep = same.filter((it) => !recolor(it));
      // what is not marked yet: a quad that is only partly marked keeps just its free part, so two marks never lie on top of each other
      const open = [];
      for (const q of quads) {
        if (covered(q, keep)) continue;
        const cuts = [];
        for (const it of keep) for (const e of it.quads) {
          const vy = Math.min(q.y + q.h, e.y + e.h) - Math.max(q.y, e.y);
          if (vy >= 0.5 * Math.min(q.h, e.h) && e.x < q.x + q.w && e.x + e.w > q.x) cuts.push([Math.max(q.x, e.x), Math.min(q.x + q.w, e.x + e.w)]);
        }
        cuts.sort((a, b) => a[0] - b[0]);
        let at = q.x;
        const end = q.x + q.w, free = [];
        for (const [a, b] of cuts) { if (a > at + 0.5) free.push([at, a]); at = Math.max(at, b); }
        if (end > at + 0.5) free.push([at, end]);
        for (const [a, b] of free) open.push({ ...q, x: a, w: b - a });
      }
      if (!open.length) {                                      // everything is marked already → take the marks off
        for (const it of same) {
          const mine = it.quads.filter((e) => quads.some((q) => touch(q, e))), all = it.quads.reduce((n, e) => n + area(e), 0);
          if (mine.length && mine.reduce((n, e) => n + area(e), 0) >= 0.5 * all) removeIds.add(it.id);
          else skipped = true;                                // a small part of a large mark: leave it
        }
        continue;
      }
      for (const it of same) if (recolor(it) && it.quads.some((e) => quads.some((q) => touch(q, e)))) removeIds.add(it.id);
      fresh.push({ page, quads: open });
    }
    if (!removeIds.size && !fresh.length) return null;
    this.pushUndo();
    const pages = new Set();
    if (removeIds.size) {
      for (const it of this.items) if (removeIds.has(it.id)) pages.add(it.page);
      this.items = this.items.filter((x) => !removeIds.has(x.id));
      if (this.sel && removeIds.has(this.sel)) { this.sel = null; this.more.clear(); } else for (const id of removeIds) this.more.delete(id);
    }
    let last = null;
    for (const { page, quads } of fresh) {
      const it = { id: this.newId(), page, type, quads, ...d, ...extra, date: new Date().toISOString() };
      this.items.push(it); this.refresh(it); last = it;
    }
    void skipped;
    pages.forEach((n) => this.renderPage(n));
    this.changed(); this.host.onSelect();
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
      if (it) { this.select(it.id); if (b.dataset.k === "comment") this.openNote(it.id); }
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
  }
  remove(id) {
    const it = this.find(id); if (!it) return;
    this.pushUndo();
    this.items = this.items.filter((i) => i !== it);
    if (this.sel === id) { this.sel = null; this.more.clear(); } else this.more.delete(id);
    this.renderPage(it.page);
    this.changed(); this.host.onSelect();
  }
  removeSelected() {
    const its = this.selItems; if (!its.length) return;
    this.pushUndo();
    const ids = new Set(its.map((i) => i.id)), pages = new Set(its.map((i) => i.page));
    this.items = this.items.filter((i) => !ids.has(i.id));
    this.sel = null; this.more.clear();
    pages.forEach((n) => this.renderPage(n));
    this.changed(); this.host.onSelect();
  }
  duplicate(id) {
    const base = this.selIds.length > 1 && this.isSel(id) ? this.selItems : [this.find(id)].filter(Boolean);
    if (!base.length) return;
    this.pushUndo();
    const off = 12, copies = [];
    for (const it of base) {
      const c = clone(it); c.id = this.newId();
      if (c.quads) c.quads.forEach((q) => { q.x += off; q.y += off; });
      else if (c.points) c.points = c.points.map(([x, y]) => [x + off, y + off]);
      else if (c.x1 != null) { c.x1 += off; c.x2 += off; c.y1 += off; c.y2 += off; }
      else if (c.tf) c.tf = [c.tf[0], c.tf[1], c.tf[2], c.tf[3], c.tf[4] + off, c.tf[5] + off];
      else { c.x += off; c.y += off; }
      this.items.push(c); copies.push(c);
    }
    copies.forEach((c) => this.refresh(c)); this.changed(); this.selectMany(copies.map((c) => c.id));
  }
  /** Arrange: "front" | "forward" | "backward" | "back" for the selected items (relative order is kept). */
  orderSel(op) {
    const its = this.selItems; if (!its.length) return;
    const ids = new Set(its.map((i) => i.id)), page = its[0].page;
    const slots = []; this.items.forEach((it, i) => { if (it.page === page) slots.push(i); });
    let list = slots.map((i) => this.items[i]);
    const S = (i) => ids.has(list[i].id);
    if (op === "front") list = [...list.filter((i) => !ids.has(i.id)), ...list.filter((i) => ids.has(i.id))];
    else if (op === "back") list = [...list.filter((i) => ids.has(i.id)), ...list.filter((i) => !ids.has(i.id))];
    else if (op === "forward") { for (let i = list.length - 2; i >= 0; i--) if (S(i) && !S(i + 1)) [list[i], list[i + 1]] = [list[i + 1], list[i]]; }
    else if (op === "backward") { for (let i = 1; i < list.length; i++) if (S(i) && !S(i - 1)) [list[i], list[i - 1]] = [list[i - 1], list[i]]; }
    this.pushUndo();
    slots.forEach((si, k) => { this.items[si] = list[k]; });
    this.renderPage(page); this.changed();
  }
  order(id, front) { this.orderSel(front ? "front" : "back"); }
  /** Align the selected items: "l" "hc" "r" "t" "vc" "b". One item aligns to the page, several to each other. */
  alignSel(mode) {
    const its = this.selItems; if (!its.length) return;
    const boxes = its.map(visBox);
    let R;
    if (its.length === 1) { const [W, H] = this.pageDims(its[0].page); R = { x0: 0, y0: 0, x1: W, y1: H }; }
    else R = { x0: Math.min(...boxes.map((b) => b.x)), y0: Math.min(...boxes.map((b) => b.y)), x1: Math.max(...boxes.map((b) => b.x + b.w)), y1: Math.max(...boxes.map((b) => b.y + b.h)) };
    this.pushUndo();
    its.forEach((it, i) => {
      const b = boxes[i]; let dx = 0, dy = 0;
      if (mode === "l") dx = R.x0 - b.x; else if (mode === "r") dx = R.x1 - (b.x + b.w); else if (mode === "hc") dx = (R.x0 + R.x1) / 2 - (b.x + b.w / 2);
      else if (mode === "t") dy = R.y0 - b.y; else if (mode === "b") dy = R.y1 - (b.y + b.h); else if (mode === "vc") dy = (R.y0 + R.y1) / 2 - (b.y + b.h / 2);
      if (dx || dy) this.#translate(it, clone(it), dx, dy);
      this.refresh(it);
    });
    this.changed(); this.host.onSelect();
  }
  /** Equal gaps between three or more items: "h" or "v". */
  distributeSel(axis) {
    const its = this.selItems; if (its.length < 3) return;
    const h = axis === "h";
    const list = its.map((it) => ({ it, b: visBox(it) })).sort((a, b) => (h ? a.b.x - b.b.x : a.b.y - b.b.y));
    const first = list[0].b, last = list[list.length - 1].b;
    const span = h ? last.x + last.w - first.x : last.y + last.h - first.y;
    const sum = list.reduce((a, q) => a + (h ? q.b.w : q.b.h), 0);
    const gap = (span - sum) / (list.length - 1);
    this.pushUndo();
    let pos = h ? first.x : first.y;
    for (const q of list) {
      const d = pos - (h ? q.b.x : q.b.y);
      if (d) this.#translate(q.it, clone(q.it), h ? d : 0, h ? 0 : d);
      this.refresh(q.it);
      pos += (h ? q.b.w : q.b.h) + gap;
    }
    this.changed(); this.host.onSelect();
  }
  nudge(dx, dy) {
    const its = this.selItems; if (!its.length || this.editing) return false;
    this.pushUndo("nudge" + its.map((i) => i.id).join());
    its.forEach((it) => { this.#translate(it, clone(it), dx, dy); this.refresh(it); });
    this.changed();
    return true;
  }

  /** Put independent copies of an element on other pages (same place on each page). */
  repeat(id, pages) {
    const src = this.find(id); if (!src) return 0;
    this.pushUndo();
    let n = 0;
    for (const pg of pages) {
      if (pg === src.page || pg < 1 || pg > this.view.n) continue;
      const c = clone(src); c.id = this.newId(); c.page = pg; c.date = new Date().toISOString();
      const [W, H] = this.pageDims(pg), bb = bboxOf(c);
      const dx = Math.max(0, Math.min(bb.x, W - bb.w)) - bb.x, dy = Math.max(0, Math.min(bb.y, H - bb.h)) - bb.y;
      if (dx || dy) this.#translate(c, clone(c), dx, dy);
      this.items.push(c); n++;
    }
    this.renderAll(); this.changed();
    return n;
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
