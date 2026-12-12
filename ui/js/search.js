// PDFStudio — document search with Arabic awareness.
// Searches the page's LOGICAL text (see textmodel.js), so it works whether the
// PDF stores Arabic as presentation forms, with diacritics, or in visual order.

import { normalizeWithMap, normalize, findAll } from "./arabic.js";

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
    this.results = []; this.index = -1;
    const needle = normalize(query, loose);
    if (!needle) { onProgress?.(1, this.results); return this.results; }
    const n = this.pdf.numPages;
    for (let num = 1; num <= n; num++) {
      if (id !== this.runId) return null;
      let pn;
      try { pn = await this.#pageNorm(num, loose); } catch { continue; }
      // newlines act like spaces inside a phrase
      const hay = pn.text.replace(/\n/g, " ");
      for (const at of findAll(hay, needle)) {
        const start = pn.map[at], end = pn.map[at + needle.length - 1] + 1;
        this.results.push({ page: num, start, end });
      }
      if (num % 10 === 0 || num === n) onProgress?.(num / n, this.results);
    }
    return this.results;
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
   * Highlight this page's matches on its text-layer spans. `p` is the viewer page
   * (p.model, p.textDivs). Returns the marker elements of the current match.
   */
  highlight(p) {
    if (!p.textDivs) return [];
    // restore spans touched earlier
    for (const sp of p.textDivs) if (sp && sp._orig !== undefined) { sp.textContent = sp._orig; delete sp._orig; }
    if (!this.query || !p.model) return [];
    const mine = this.results.map((r, i) => [r, i]).filter(([r]) => r.page === p.num);
    if (!mine.length) return [];
    const perSpan = new Map(); // span index -> [[from,to,isCur]]
    for (const [r, gi] of mine) {
      const isCur = gi === this.index;
      const touched = new Map();
      for (let i = r.start; i < r.end; i++) {
        const s = p.model.src[i];
        if (!s) continue;
        const cur = touched.get(s[0]);
        if (!cur) touched.set(s[0], [s[1], s[1] + 1]);
        else { cur[0] = Math.min(cur[0], s[1]); cur[1] = Math.max(cur[1], s[1] + 1); }
      }
      for (const [idx, [a, b]] of touched) {
        if (!perSpan.has(idx)) perSpan.set(idx, []);
        perSpan.get(idx).push([a, b, isCur]);
      }
    }
    const current = [];
    for (const [idx, segs] of perSpan) {
      const sp = p.textDivs[idx];
      if (!sp || sp.children.length) continue;
      const chars = [...sp.textContent];
      sp._orig = sp.textContent;
      segs.sort((x, y) => x[0] - y[0]);
      sp.textContent = "";
      let pos = 0;
      for (const [a, b, isCur] of segs) {
        if (a < pos) continue;
        if (a > pos) sp.append(chars.slice(pos, a).join(""));
        const m = document.createElement("span");
        m.className = "hlw" + (isCur ? " current" : "");
        m.textContent = chars.slice(a, b).join("");
        sp.append(m);
        if (isCur) current.push(m);
        pos = b;
      }
      if (pos < chars.length) sp.append(chars.slice(pos).join(""));
    }
    return current;
  }
}
