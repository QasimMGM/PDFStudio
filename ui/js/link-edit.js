// PDFStudio — links (Edit mode): create, change and delete the clickable links of a page.
// A link is a real PDF "Link" annotation (web address / mail, or a page of the same file); the text under it is not touched.

import { PX } from "./viewer.js";
import { t } from "./i18n.js";

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

export class LinkEdits {
  constructor(view, host) {
    this.view = view; this.host = host;        // host: { onChange(), toast(msg), segBoxAt(num, x, y) → viewport-point box }
    this.links = new Map();                    // id -> { id, page, rect (PDF space), url, destPage, orig, state }
    this.layers = new Map();                   // page number -> { layer, vp }
    this.loaded = new Set();
    this.active = false;
    this.sel = null;
    this.dirty = false;
    this.seq = 0;
    document.addEventListener("keydown", (e) => {
      if (!this.active || e.key !== "Escape") return;
      if (this.pop) this.#closePop(true); else this.setActive(false);
      e.preventDefault(); e.stopPropagation();
    }, true);
  }

  get #k() { return this.view.scale * PX; }

  attach(p) {
    let o = this.layers.get(p.num);
    if (!o) {
      const layer = document.createElement("div");
      layer.className = "link-edit-layer";
      layer.hidden = !this.active;
      p.div.append(layer);
      o = { layer, vp: null };
      this.layers.set(p.num, o);
      layer.addEventListener("pointerdown", (e) => this.#down(e, p.num));
    }
    if (this.active) this.#render(p.num);
  }

  async setActive(on) {
    if (on && (this.view.rotation || 0) !== 0) { this.host.toast(t("linkNeedRot0")); return; }
    this.active = on;
    if (!on) this.#closePop(true);
    document.body.classList.toggle("link-mode", on);
    this.layers.forEach((o, n) => { o.layer.hidden = !on; });
    if (on) for (const [n] of this.layers) await this.#render(n);
    this.host.onToggle?.();
  }

  async #page(num) {
    const o = this.layers.get(num);
    if (!o.vp) { const page = await this.view.pdf.getPage(num); o.page = page; o.vp = page.getViewport({ scale: 1 }); }
    return o;
  }

  async #destPage(dest) {
    try {
      const pdf = this.view.pdf;
      let d = dest;
      if (typeof d === "string") d = await pdf.getDestination(d);
      if (!Array.isArray(d)) return null;
      const ref = d[0];
      return typeof ref === "object" && ref !== null ? (await pdf.getPageIndex(ref)) + 1 : (Number.isInteger(ref) ? ref + 1 : null);
    } catch { return null; }
  }

  async #load(num) {
    if (this.loaded.has(num)) return;
    this.loaded.add(num);
    const o = await this.#page(num);
    let anns = [];
    try { anns = (await o.page.getAnnotations({ intent: "display" })).filter((a) => a.subtype === "Link"); } catch { /* none */ }
    let i = 0;
    for (const a of anns) {
      i++;
      if (!a.rect) continue;
      const url = a.url || a.unsafeUrl || null;
      const destPage = url ? null : await this.#destPage(a.dest);
      const id = `o${num}:${i}`;
      this.links.set(id, { id, page: num, rect: a.rect.slice(), url, destPage, hasTarget: !!(url || destPage), orig: { rect: a.rect.slice() }, state: "orig" });
    }
  }

  /** The links of a page as Read mode should offer them (edited, new and deleted ones counted), or null while nothing was changed. */
  async readLinks(num) {
    if (!this.dirty) return null;
    try {
      await this.#load(num);
      return [...this.links.values()].filter((l) => l.page === num && l.state !== "deleted" && l.rect && (l.url || l.destPage))
        .map((l) => ({ rect: l.rect, url: l.url || null, destPage: l.url ? null : l.destPage }));
    } catch { return null; }
  }

  /** Viewport rectangle (CSS px) of a link. */
  #box(o, l) {
    const [x0, y0] = o.vp.convertToViewportPoint(l.rect[0], l.rect[1]), [x1, y1] = o.vp.convertToViewportPoint(l.rect[2], l.rect[3]);
    const k = this.#k;
    return { x: Math.min(x0, x1) * k, y: Math.min(y0, y1) * k, w: Math.abs(x1 - x0) * k, h: Math.abs(y1 - y0) * k };
  }

  async #render(num) {
    const o = await this.#page(num);
    await this.#load(num);
    o.layer.querySelectorAll(".lk").forEach((e) => e.remove());
    for (const l of this.links.values()) {
      if (l.page !== num || l.state === "deleted") continue;
      const b = this.#box(o, l);
      const el = document.createElement("div");
      el.className = "lk" + (l.id === this.sel ? " sel" : "");
      el.dataset.id = l.id;
      el.style.cssText = `left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px`;
      el.title = l.url || (l.destPage ? t("linkToPage", { n: l.destPage }) : "");
      o.layer.append(el);
    }
  }

  async refresh() { if (this.active) for (const [n] of this.layers) await this.#render(n); }

  // ------------------------------------------------------------ mouse
  async #down(e, num) {
    if (e.button !== 0 || e.target.closest(".link-pop")) return;
    e.preventDefault();
    const o = await this.#page(num);
    const hit = e.target.closest(".lk");
    const k = this.#k;
    const box = o.layer.getBoundingClientRect();
    const pt = (ev) => [(ev.clientX - box.left) / k, (ev.clientY - box.top) / k];
    const [x0, y0] = pt(e);
    if (hit) { const l = this.links.get(hit.dataset.id); if (l) this.#open(num, l, false); return; }
    this.#closePop(true);
    let x1 = x0, y1 = y0, rub = null, on = false;
    const move = (ev) => {
      [x1, y1] = pt(ev);
      if (!on && Math.hypot(x1 - x0, y1 - y0) * k < 5) return;
      if (!on) { on = true; rub = document.createElement("div"); rub.className = "lk-rub"; o.layer.append(rub); }
      rub.style.cssText = `left:${Math.min(x0, x1) * k}px;top:${Math.min(y0, y1) * k}px;width:${Math.abs(x1 - x0) * k}px;height:${Math.abs(y1 - y0) * k}px`;
    };
    const up = async () => {
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up);
      rub?.remove();
      let vb = null;
      if (on) vb = [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
      else { const s = await this.host.segBoxAt(num, x0, y0); if (s) vb = [s.x0, s.y0, s.x1, s.y1]; }
      if (!vb) return;
      const [a, b] = o.vp.convertToPdfPoint(vb[0], vb[1]), [c, d] = o.vp.convertToPdfPoint(vb[2], vb[3]);
      const l = { id: `n${++this.seq}`, page: num, rect: [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)], url: null, destPage: null, orig: null, state: "new", hasTarget: false, draft: true };
      this.links.set(l.id, l);
      await this.#render(num);
      this.#open(num, l, true);
    };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
  }

  // ------------------------------------------------------------ the small panel next to a link
  #open(num, l, isNew) {
    this.#closePop(true);
    const o = this.layers.get(num);
    this.sel = l.id;
    o.layer.querySelectorAll(".lk").forEach((e) => e.classList.toggle("sel", e.dataset.id === l.id));
    const b = this.#box(o, l);
    const n = this.view.pdf.numPages;
    const kind = l.url ? "web" : l.destPage ? "page" : "web";
    const pop = document.createElement("div");
    pop.className = "link-pop";
    pop.addEventListener("pointerdown", (e) => e.stopPropagation());
    pop.innerHTML = `
      <div class="lp-row"><select id="lpKind"><option value="web">${esc(t("linkWeb"))}</option><option value="page">${esc(t("linkPage"))}</option></select></div>
      <div class="lp-row"><input id="lpVal" type="text" dir="ltr" spellcheck="false"></div>
      <div class="lp-row lp-btns"><button class="lp-ok">${esc(t("linkApply"))}</button><button class="lp-del secondary">${esc(t("linkDelete"))}</button><button class="lp-x secondary" title="Esc">✕</button></div>
      <div class="lp-err"></div>`;
    o.layer.append(pop);
    const kindEl = pop.querySelector("#lpKind"), val = pop.querySelector("#lpVal"), err = pop.querySelector(".lp-err");
    kindEl.value = kind;
    const sync = () => {
      val.placeholder = kindEl.value === "web" ? t("linkUrlPh") : t("linkPagePh", { n });
      val.inputMode = kindEl.value === "web" ? "url" : "numeric";
    };
    val.value = l.url || (l.destPage ? String(l.destPage) : "");
    sync(); kindEl.addEventListener("change", () => { val.value = ""; sync(); val.focus(); });
    const place = () => {
      const pw = pop.offsetWidth, ph = pop.offsetHeight, W = o.layer.offsetWidth, H = o.layer.offsetHeight;
      let x = Math.min(Math.max(4, b.x), Math.max(4, W - pw - 4));
      let y = b.y + b.h + 6; if (y + ph > H - 4) y = Math.max(4, b.y - ph - 6);
      pop.style.left = x + "px"; pop.style.top = y + "px";
    };
    place();
    const apply = () => {
      const v = val.value.trim();
      if (kindEl.value === "web") {
        if (!v) { err.textContent = t("linkBadUrl"); return; }
        let u = v;
        if (!/^[a-z][a-z0-9+.-]*:/i.test(u)) u = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(u) ? "mailto:" + u : "https://" + u;
        this.#set(l, { url: u, destPage: null });
      } else {
        const pn = parseInt(v, 10);
        if (!(pn >= 1 && pn <= n)) { err.textContent = t("linkBadPage", { n }); return; }
        this.#set(l, { url: null, destPage: pn });
      }
      this.#closePop(false); this.setActive(false);   // done: the frames vanish, the tool ends
    };
    pop.querySelector(".lp-ok").addEventListener("click", apply);
    pop.querySelector(".lp-x").addEventListener("click", () => this.#closePop(true));
    pop.querySelector(".lp-del").addEventListener("click", () => { this.#remove(l); this.#closePop(false); this.setActive(false); });
    val.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); apply(); } e.stopPropagation(); });
    this.pop = { el: pop, link: l, num };
    val.focus(); val.select();
  }

  #closePop(cancel) {
    if (!this.pop) return;
    const { el, link, num } = this.pop;
    el.remove(); this.pop = null; this.sel = null;
    if (cancel && link.draft && !link.hasTarget) { this.links.delete(link.id); }
    this.#render(num);
  }

  #set(l, v) {
    Object.assign(l, v, { hasTarget: true, draft: false });
    if (l.state === "orig") l.state = "edited";
    this.dirty = true; this.host.onChange();
  }
  #remove(l) {
    if (l.state === "new") this.links.delete(l.id); else l.state = "deleted";
    this.dirty = true; this.host.onChange();
  }

  /** What changed, for saving. */
  changes() {
    const out = [];
    for (const l of this.links.values()) {
      if (l.state === "orig") continue;
      if (l.state === "new" && !l.hasTarget) continue;
      out.push({ page: l.page, origRect: l.orig ? l.orig.rect : null, rect: l.rect, url: l.url, destPage: l.destPage, deleted: l.state === "deleted" });
    }
    return out;
  }
  count() { return this.changes().length; }
  markSaved() { this.dirty = false; }
}
