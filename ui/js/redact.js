// PDFStudio — redaction (Edit mode): mark areas, or find words and choose which results to hide.
// Marks stay changeable (move, resize, delete, undo) until the file is saved; saving really removes
// the text and picture pixels under them (see redact-save.js).

import { makeDraggable } from "./dragbar.js";
import { PX, pdfjsLib } from "./viewer.js";
import { t } from "./i18n.js";
import { itemInMark } from "./redact-save.js";

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const ALEF = /[\u0622\u0623\u0625\u0671]/g;

/** Loose form of a text: no diacritics / tatweel, alef and yeh variants merged, lower case. Keeps a map back to the source. */
function norm(s) {
  let out = "", map = [];
  for (let i = 0; i < s.length; i++) {
    let ch = s[i];
    if (/[\u064B-\u065F\u0670\u0640\u200c-\u200f\u202a-\u202e]/.test(ch)) continue;
    ch = ch.replace(ALEF, "\u0627").replace("\u0649", "\u064a").toLowerCase();
    if (/\s/.test(ch)) ch = " ";
    out += ch; map.push(i);
  }
  return { text: out, map };
}

export class RedactEdits {
  constructor(view, host) {
    this.view = view; this.host = host;      // host: { onChange(), toast(msg), onToggle(), segBoxAt(num,x,y), barHost }
    this.marks = new Map();
    this.layers = new Map();
    this.vps = new Map(); this.tcs = new Map(); this.sty = new Map();
    this.active = false; this.dirty = false; this.shown = false;
    this.fill = "#000000"; this.label = "";
    this.sel = null; this.seq = 0;
    this.hits = []; this.hi = -1; this.run = 0;
    this.undoS = []; this.redoS = [];
    this.#buildBar();
    document.addEventListener("keydown", (e) => {
      if (!this.active) return;
      if (e.key === "Escape" && !e.target.closest?.("#redbar input")) { e.preventDefault(); e.stopPropagation(); this.setActive(false); }
      else if ((e.key === "Delete" || e.key === "Backspace") && this.sel && !e.target.closest?.("input,textarea,select")) { e.preventDefault(); e.stopPropagation(); this.#delete(this.sel); }
    }, true);
  }

  get #k() { return this.view.scale * PX; }

  // ------------------------------------------------------------ bar
  #buildBar() {
    const bar = document.createElement("div");
    bar.id = "redbar"; bar.hidden = true;
    bar.innerHTML = `
      <div class="rb-row"><input id="rbFind" type="text" spellcheck="false"><button class="rb-btn" id="rbPrev">‹</button><button class="rb-btn" id="rbNext">›</button><span id="rbCount" class="rb-count"></span><button class="rb-btn" id="rbClose">✕</button></div>
      <div class="rb-row rb-acts"><button class="rb-txt" id="rbApply"></button></div>
      <div class="rb-row rb-acts"><button class="rb-txt" id="rbSkip"></button><button class="rb-txt" id="rbOne"></button><button class="rb-txt" id="rbAll"></button></div>
      <div class="rb-row"><label class="rb-lbl"><span id="rbFillT"></span><input type="color" id="rbFill" value="#000000"></label><input id="rbLabel" type="text" spellcheck="false"></div>
      <div class="rb-info" id="rbInfo"></div>`;
    this.host.barHost.append(bar);
    this.bar = bar;
    makeDraggable(bar, "redact");
    const $ = (id) => bar.querySelector("#" + id);
    this.$ = $;
    $("rbFind").addEventListener("input", () => { clearTimeout(this.tm); this.tm = setTimeout(() => this.#search(), 250); });
    $("rbNext").addEventListener("click", () => this.#step(1));
    $("rbPrev").addEventListener("click", () => this.#step(-1));
    $("rbClose").addEventListener("click", () => this.setActive(false));
    $("rbApply").addEventListener("click", () => this.apply());
    $("rbSkip").addEventListener("click", () => this.#toggleSkip());
    $("rbOne").addEventListener("click", () => this.#hideOne());
    $("rbAll").addEventListener("click", () => this.#hideAll());
    $("rbFill").addEventListener("input", (e) => { this.fill = e.target.value; this.#changed(false); this.refresh(); });
    $("rbLabel").addEventListener("input", (e) => { this.label = e.target.value; this.#changed(false); });
    bar.addEventListener("keydown", (e) => {
      if (e.target.matches("input[type=text]")) e.stopPropagation();
      if (e.key === "Escape") { e.preventDefault(); this.setActive(false); }
      else if (e.key === "Enter" && e.target.id === "rbFind") { e.preventDefault(); clearTimeout(this.tm); if (!this.hits.length) this.#search(); else this.#step(e.shiftKey ? -1 : 1); }
    });
  }
  relabel() {
    const $ = this.$;
    $("rbFind").placeholder = t("rbFind"); $("rbLabel").placeholder = t("rbLabel");
    $("rbSkip").textContent = t("rbSkip"); $("rbOne").textContent = t("rbOne"); $("rbAll").textContent = t("rbAll");
    $("rbFillT").textContent = t("rbFill"); $("rbApply").textContent = t("rbApply");
    $("rbPrev").title = t("fbPrev"); $("rbNext").title = t("fbNext"); $("rbClose").title = t("fbClose");
    this.#info();
  }
  #info() {
    const n = this.pending();
    this.$("rbInfo").textContent = n ? t("rbMarks", { n }) : t("rbHint");
    this.$("rbApply").disabled = !n;
  }
  #counter() {
    const h = this.hits.filter((x) => x.state === "hide").length, s = this.hits.length - h;
    this.$("rbCount").textContent = this.hits.length ? `${this.hi + 1} / ${this.hits.length}` : (this.$("rbFind").value.trim() ? t("searchNone") : "");
    this.$("rbInfo").textContent = this.hits.length ? t("rbStat", { h, s }) : (this.pending() ? t("rbMarks", { n: this.pending() }) : t("rbHint"));
    this.$("rbApply").disabled = !this.pending();
    const cur = this.hits[this.hi];
    this.$("rbSkip").textContent = cur && cur.state === "skip" ? t("rbHideState") : t("rbSkip");
    this.$("rbSkip").disabled = !cur; this.$("rbOne").disabled = !cur || cur.state === "skip"; this.$("rbAll").disabled = !h;
  }

  // ------------------------------------------------------------ layers
  attach(p) {
    let o = this.layers.get(p.num);
    if (!o) {
      const layer = document.createElement("div");
      layer.className = "red-layer"; layer.hidden = !this.active;
      p.div.append(layer);
      const done = document.createElement("div");
      done.className = "red-done"; done.hidden = !this.shown;
      p.div.append(done);
      o = { layer, done }; this.layers.set(p.num, o);
      layer.addEventListener("pointerdown", (e) => this.#down(e, p.num));
    }
    if (this.active) this.#render(p.num);
    this.#renderDone(p.num);
  }

  async setActive(on) {
    if (on && (this.view.rotation || 0) !== 0) { this.host.toast(t("linkNeedRot0")); return; }
    if (on === this.active) return;
    this.active = on;
    document.body.classList.toggle("red-mode", on);
    this.bar.hidden = !on;
    this.layers.forEach((o) => { o.layer.hidden = !on; });
    if (on) { this.relabel(); this.#counter(); this.$("rbFind").focus(); this.refresh(); }
    else { this.hits = []; this.hi = -1; this.run++; this.sel = null; if (this.bar.contains(document.activeElement)) document.activeElement.blur(); this.refresh(); }
    this.host.onToggle?.();
  }
  refresh() { for (const [n] of this.layers) { if (this.active) this.#render(n); this.#renderDone(n); } }
  /** Applied areas show (opaque) in Edit mode even when the tool is closed. */
  setShown(on) { this.shown = on; this.layers.forEach((o) => { o.done.hidden = !on; }); if (on) this.refresh(); }

  /** The areas already hidden: opaque boxes that also block clicks on the text beneath. */
  async #renderDone(num) {
    const o = this.layers.get(num); if (!o) return;
    const vp = await this.#vp(num);
    o.done.querySelectorAll(".rd").forEach((e) => e.remove());
    for (const m of this.marks.values()) {
      if (m.page !== num || this.active) continue;
      const b = this.#box(vp, m);
      const el = document.createElement("div");
      el.className = "rd" + (m.applied ? "" : " pend");
      el.style.cssText = `left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px;--rf:${this.fill}`;
      if (m.applied && this.label) el.textContent = this.label;
      o.done.append(el);
    }
  }

  /** Turn every area that is still being drawn into a real hiding: opaque, text gone from the program. */
  apply() {
    const todo = [...this.marks.values()].filter((m) => !m.applied);
    if (!todo.length) return;
    this.#push();
    for (const m of todo) m.applied = true;
    this.sel = null;
    this.#changed();
  }

  /** Text inside an applied area leaves the program (search, copy, selection); undo brings it back. */
  maskPage(num) {
    const ms = [...this.marks.values()].filter((m) => m.applied && m.page === num);
    return this.view.maskText(num, (it, styles) => {
      if (!ms.length || !it.str || !(it.width > 0)) return undefined;
      const hit = ms.filter((m) => itemInMark(it, m));
      if (!hit.length) return undefined;
      const c = (this.mctx ||= document.createElement("canvas").getContext("2d"));
      const sz = Math.hypot(it.transform[2], it.transform[3]) || 10;
      c.font = `${Math.max(8, sz)}px ${(styles && styles[it.fontName] && styles[it.fontName].fontFamily) || "serif"}`;
      const chars = [...it.str];
      const W = c.measureText(it.str).width || 1;
      let acc = "", out = "";
      for (const ch of chars) {
        const a = c.measureText(acc).width / W; acc += ch; const b = c.measureText(acc).width / W;
        const [l, r] = it.dir === "rtl" ? [1 - b, 1 - a] : [a, b];
        const cx = it.transform[4] + ((l + r) / 2) * it.width;
        if (!hit.some((m) => cx >= m.x0 && cx <= m.x1)) out += ch;
      }
      return out;
    });
  }
  #mask() { for (let n = 1; n <= this.view.n; n++) this.maskPage(n); }

  async #vp(num) {
    if (!this.vps.has(num)) { const pg = await this.view.pdf.getPage(num); if (pg.rotate % 360) { this.host.toast(t("linkNeedRot0")); } this.vps.set(num, pg.getViewport({ scale: 1 })); }
    return this.vps.get(num);
  }
  async #items(num) {
    if (!this.tcs.has(num)) { const pg = await this.view.pdf.getPage(num); const tc = await pg.getTextContent(); this.tcs.set(num, tc.items.filter((i) => i.str !== undefined)); this.sty.set(num, tc.styles || {}); }
    return this.tcs.get(num);
  }

  /** PDF-space rect → CSS box on the page layer. */
  #box(vp, r) {
    const [x0, y0] = vp.convertToViewportPoint(r.x0, r.y1), [x1, y1] = vp.convertToViewportPoint(r.x1, r.y0);
    const k = this.#k;
    return { x: Math.min(x0, x1) * k, y: Math.min(y0, y1) * k, w: Math.abs(x1 - x0) * k, h: Math.abs(y1 - y0) * k };
  }
  /** Display rect (points, top-left origin) → PDF-space rect. */
  #pdfRect(vp, x0, y0, x1, y1) {
    const [a, b] = vp.convertToPdfPoint(x0, y0), [c, d] = vp.convertToPdfPoint(x1, y1);
    return { x0: Math.min(a, c), y0: Math.min(b, d), x1: Math.max(a, c), y1: Math.max(b, d) };
  }

  async #render(num) {
    const o = this.layers.get(num); if (!o) return;
    const vp = await this.#vp(num);
    o.layer.querySelectorAll(".rm,.rh").forEach((e) => e.remove());
    for (const h of this.hits) {
      if (h.page !== num) continue;
      const b = this.#box(vp, h.r);
      const el = document.createElement("div");
      el.className = `rh ${h.state}${h === this.hits[this.hi] ? " cur" : ""}`;
      el.style.cssText = `left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px`;
      o.layer.append(el);
    }
    for (const m of this.marks.values()) {
      if (m.page !== num) continue;
      const b = this.#box(vp, m);
      const el = document.createElement("div");
      el.className = "rm" + (m.applied ? " ap" : "") + (m.id === this.sel ? " sel" : ""); el.dataset.id = m.id;
      el.style.cssText = `left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px;--rf:${this.fill}`;
      if (m.id === this.sel) for (const h of ["nw", "n", "ne", "e", "se", "s", "sw", "w"]) { const hd = document.createElement("i"); hd.className = "rmh"; hd.dataset.h = h; el.append(hd); }
      o.layer.append(el);
    }
  }

  // ------------------------------------------------------------ undo
  #snap() { return JSON.stringify([...this.marks.values()]); }
  #push() { this.undoS.push(this.#snap()); if (this.undoS.length > 100) this.undoS.shift(); this.redoS = []; }
  #restore(s) { this.marks = new Map(JSON.parse(s).map((m) => [m.id, m])); if (!this.marks.has(this.sel)) this.sel = null; this.#changed(false); this.refresh(); }
  canUndo() { return this.undoS.length > 0; }
  canRedo() { return this.redoS.length > 0; }
  undo() { if (!this.undoS.length) return false; this.redoS.push(this.#snap()); this.#restore(this.undoS.pop()); return true; }
  redo() { if (!this.redoS.length) return false; this.undoS.push(this.#snap()); this.#restore(this.redoS.pop()); return true; }
  #changed(push = true) { this.dirty = true; this.#info(); this.#mask(); this.refresh(); this.host.onChange(); }
  #delete(id) { this.#push(); this.marks.delete(id); this.sel = null; this.#changed(); this.refresh(); }
  #add(page, r) {
    if (r.x1 - r.x0 < 2 || r.y1 - r.y0 < 2) return null;
    const m = { id: "m" + (++this.seq), page, ...r };
    this.marks.set(m.id, m); this.sel = m.id; return m;
  }

  // ------------------------------------------------------------ mouse
  async #down(e, num) {
    if (e.button !== 0) return;
    e.preventDefault();
    if (this.bar.contains(document.activeElement)) document.activeElement.blur();
    const o = this.layers.get(num), vp = await this.#vp(num);
    const k = this.#k, box = o.layer.getBoundingClientRect();
    const pt = (ev) => [(ev.clientX - box.left) / k, (ev.clientY - box.top) / k];
    const [x0, y0] = pt(e);
    const mEl = e.target.closest(".rm"), hd = e.target.closest(".rmh");
    if (mEl) {
      const m = this.marks.get(mEl.dataset.id); if (!m) return;
      if (this.sel !== m.id) { this.sel = m.id; this.#render(num); }
      const start = { ...m }; let pushed = false;
      const h = hd ? hd.dataset.h : null;
      const move = (ev) => {
        const [x, y] = pt(ev), dx = x - x0, dy = y - y0;      // display points; PDF y runs the other way
        if (!pushed && Math.hypot(dx, dy) * k < 3) return;
        if (!pushed) { this.#push(); pushed = true; }
        let { x0: a, y0: b, x1: c, y1: d } = start;
        if (!h) { a += dx; c += dx; b -= dy; d -= dy; }
        else {
          if (h.includes("w")) a += dx; if (h.includes("e")) c += dx;
          if (h.includes("n")) d -= dy; if (h.includes("s")) b -= dy;
        }
        m.x0 = Math.min(a, c); m.x1 = Math.max(a, c); m.y0 = Math.min(b, d); m.y1 = Math.max(b, d);
        this.#render(num);
      };
      const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); if (pushed) this.#changed(); };
      window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
      return;
    }
    if (this.sel) { this.sel = null; this.#render(num); }
    let x1 = x0, y1 = y0, rub = null, on = false;
    const move = (ev) => {
      [x1, y1] = pt(ev);
      if (!on && Math.hypot(x1 - x0, y1 - y0) * k < 5) return;
      if (!on) { on = true; rub = document.createElement("div"); rub.className = "rrub"; o.layer.append(rub); }
      rub.style.cssText = `left:${Math.min(x0, x1) * k}px;top:${Math.min(y0, y1) * k}px;width:${Math.abs(x1 - x0) * k}px;height:${Math.abs(y1 - y0) * k}px`;
    };
    const up = async () => {
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up);
      rub?.remove();
      let d = null;
      if (on) d = [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
      else { const s = await this.host.segBoxAt(num, x0, y0); if (s) d = [s.x0, s.y0, s.x1, s.y1]; }
      if (!d) return;
      this.#push();
      if (this.#add(num, this.#pdfRect(vp, ...d))) { this.#changed(); this.#render(num); } else this.undoS.pop();
    };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
  }

  /** Where letters s..e of an item lie, as fractions (0..1) of its width, measured with the browser's version of the font. */
  #fracs(num, it, sz, s, e) {
    const c = (this.mctx ||= document.createElement("canvas").getContext("2d"));
    const fam = (this.sty.get(num) || {})[it.fontName]?.fontFamily || "serif";
    c.font = `${Math.max(8, sz)}px ${fam}`;
    const W = c.measureText(it.str).width || 1;
    return [c.measureText(it.str.slice(0, s)).width / W, c.measureText(it.str.slice(0, e)).width / W];
  }

  // ------------------------------------------------------------ search with hide / skip
  async #search() {
    const id = ++this.run;
    const q = this.$("rbFind").value;
    const nq = norm(q).text.trim();
    if (!nq) { this.hits = []; this.hi = -1; this.#counter(); this.refresh(); return; }
    this.$("rbCount").textContent = t("searching", { p: 0 });
    const hits = [];
    const n = this.view.pdf.numPages;
    for (let num = 1; num <= n; num++) {
      const items = await this.#items(num);
      if (id !== this.run) return;
      // lines: items on one baseline, read left→right and right→left
      const idx = items.map((it, i) => i).filter((i) => items[i].str && items[i].width > 0);
      idx.sort((a, b) => items[b].transform[5] - items[a].transform[5]);
      const lines = [];
      for (const i of idx) {
        const sz = Math.hypot(items[i].transform[2], items[i].transform[3]) || 10;
        const L = lines.find((l) => Math.abs(l.y - items[i].transform[5]) < sz * 0.4);
        if (L) L.ids.push(i); else lines.push({ y: items[i].transform[5], ids: [i] });
      }
      const seen = new Set();
      for (const L of lines) {
        for (const dir of [1, -1]) {
          const ids = L.ids.slice().sort((a, b) => dir * (items[a].transform[4] - items[b].transform[4]));
          let text = "", owner = [], off = [];
          ids.forEach((i) => { const st = items[i].str; for (let q = 0; q < st.length; q++) { text += st[q]; owner.push(i); off.push(q); } });
          const { text: hay, map } = norm(text);
          for (let at = hay.indexOf(nq); at >= 0; at = hay.indexOf(nq, at + 1)) {
            const used = new Map();                  // item → [first char, last char + 1] of the match inside it
            for (let j = at; j < at + nq.length; j++) { const i = owner[map[j]], o = off[map[j]]; const u = used.get(i); if (u) { u[0] = Math.min(u[0], o); u[1] = Math.max(u[1], o + 1); } else used.set(i, [o, o + 1]); }
            const key = [...used].map(([i, u]) => i + ":" + u.join("-")).sort().join(",");
            if (seen.has(key)) continue;
            seen.add(key);
            const parts = [], bs = [];
            for (const [i, [s0, e0]] of used) {
              const it = items[i], tr = it.transform, sz = Math.hypot(tr[2], tr[3]) || 10, n = it.str.length;
              const exact = it.dir !== "rtl";
              let a = 0, b = 1;
              if (s0 > 0 || e0 < n) {
                const f = this.#fracs(num, it, sz, s0, e0);
                if (it.dir === "rtl") { a = 1 - f[1]; b = 1 - f[0]; } else { a = f[0]; b = f[1]; }
              }
              const pad = exact ? 0.4 : sz * 0.2;
              bs.push({ c0: tr[4] + a * it.width, c1: tr[4] + b * it.width, x0: tr[4] + a * it.width - pad, x1: tr[4] + b * it.width + pad, y0: tr[5] - sz * 0.28, y1: tr[5] + sz * 0.9 });
              parts.push({ x: tr[4], y: tr[5], s: s0, e: e0, n, exact });
            }
            hits.push({ page: num, state: "hide", parts, core: { x0: Math.min(...bs.map((q) => q.c0)), x1: Math.max(...bs.map((q) => q.c1)), y0: Math.min(...bs.map((q) => q.y0)), y1: Math.max(...bs.map((q) => q.y1)) }, r: { x0: Math.min(...bs.map((q) => q.x0)), x1: Math.max(...bs.map((q) => q.x1)), y0: Math.min(...bs.map((q) => q.y0)), y1: Math.max(...bs.map((q) => q.y1)) } });
          }
        }
      }
    }
    if (id !== this.run) return;
    hits.sort((a, b) => a.page - b.page || b.r.y1 - a.r.y1 || a.r.x0 - b.r.x0);
    // words already hidden are not offered again
    const done = [...this.marks.values()].filter((m) => m.applied);
    for (let q = hits.length - 1; q >= 0; q--) {
      const c = hits[q].core || hits[q].r;
      if (done.some((m) => m.page === hits[q].page && Math.min(c.x1, m.x1) - Math.max(c.x0, m.x0) > 0.5 * (c.x1 - c.x0) && Math.min(c.y1, m.y1) - Math.max(c.y0, m.y0) > 0)) hits.splice(q, 1);
    }
    this.hits = hits;
    const cp = this.view.current;
    const j = hits.findIndex((h) => h.page >= cp);
    this.hi = hits.length ? (j < 0 ? 0 : j) : -1;
    this.#show();
  }
  async #show() {
    this.#counter(); this.refresh();
    const cur = this.hits[this.hi]; if (!cur) return;
    this.view.goTo(cur.page);
    const id = this.run; await new Promise((r) => setTimeout(r, 160));
    if (id !== this.run) return;
    await this.#render(cur.page);
    const el = this.layers.get(cur.page)?.layer.querySelector(".rh.cur");
    el?.scrollIntoView({ block: "center", inline: "nearest" });
  }
  #step(d) { if (!this.hits.length) return; this.hi = (this.hi + d + this.hits.length) % this.hits.length; this.#show(); }
  #toggleSkip() {
    const cur = this.hits[this.hi]; if (!cur) return;
    cur.state = cur.state === "skip" ? "hide" : "skip";
    const wasSkip = cur.state === "skip";
    if (wasSkip && this.hits.length > 1) { this.hi = (this.hi + 1) % this.hits.length; this.#show(); } else { this.#counter(); this.refresh(); }
  }
  #hideOne() {
    const cur = this.hits[this.hi]; if (!cur || cur.state === "skip") return;
    this.#push(); { const m = this.#add(cur.page, { ...cur.r }); if (m) { m.parts = cur.parts; m.core = cur.core; m.applied = true; } } this.sel = null;
    this.hits.splice(this.hi, 1);
    if (this.hi >= this.hits.length) this.hi = this.hits.length - 1;
    this.#changed(); this.#show();
  }
  #hideAll() {
    const keep = this.hits.filter((h) => h.state === "skip");
    const go = this.hits.filter((h) => h.state === "hide");
    if (!go.length) return;
    this.#push();
    for (const h of go) { const m = this.#add(h.page, { ...h.r }); if (m) { m.parts = h.parts; m.core = h.core; m.applied = true; } }
    this.sel = null; this.hits = keep; this.hi = keep.length ? 0 : -1;
    this.#changed(); this.#show();
  }

  // ------------------------------------------------------------ saving
  changes() { return [...this.marks.values()].filter((m) => m.applied).map((m) => ({ id: m.id, parts: m.parts, core: m.core, page: m.page, x0: m.x0, y0: m.y0, x1: m.x1, y1: m.y1, fill: this.fill, label: this.label })); }
  /** Applied marks are the ones saved; areas still being drawn are not. */
  count() { return [...this.marks.values()].filter((m) => m.applied).length; }
  pending() { return [...this.marks.values()].filter((m) => !m.applied).length; }
  markSaved() { this.dirty = false; }
  /** The text items of every page that has a mark (for finding what to cut). */
  async data() {
    const items = new Map();
    for (const pn of new Set([...this.marks.values()].filter((m) => m.applied).map((m) => m.page))) items.set(pn, await this.#items(pn));
    return { marks: this.changes(), items };
  }
  /** Re-read the saved file: how many text items still sit inside a mark? */
  async verify(bytes) {
    const task = pdfjsLib.getDocument({ data: bytes.slice() });
    const pdf = await task.promise;
    let left = 0;
    try {
      for (const pn of new Set([...this.marks.values()].filter((m) => m.applied).map((m) => m.page))) {
        const pg = await pdf.getPage(pn);
        const tc = await pg.getTextContent();
        for (const it of tc.items) if (it.str !== undefined && !(this.label && this.label.includes(it.str.trim())) && [...this.marks.values()].some((m) => m.applied && m.page === pn && itemInMark(it, m.core ? { x0: m.core.x0 + 1, x1: m.core.x1 - 1, y0: m.core.y0, y1: m.core.y1 } : m))) { left++; }
      }
    } finally { try { await task.destroy(); } catch { /* ignore */ } }
    return left;
  }
}
