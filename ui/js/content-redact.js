// PDFStudio — cuts single letters out of the show-text instructions of a content stream.
//
// A line of text is often ONE instruction: (Please keep this Confidential) Tj.
// To hide one word we have to know where every letter sits, so the widths of the font are read from
// the font dictionary (/Widths, or /W for two-byte fonts). The letters inside the marked areas are dropped and
// the text is rewritten as  [(Please keep this ) -3340 ( )] TJ  — the gap keeps everything else exactly where it was.
// If a font's widths cannot be read, the whole instruction is dropped when it touches an area (safe, but wider).

import { parseOps, mul } from "./content-edit.js";

const IDENT = [1, 0, 0, 1, 0, 0];

/** Bytes of a (literal) or <hex> string token. */
export function strBytes(tok) {
  const out = [];
  if (tok[0] === "<") {
    const h = tok.slice(1, -1).replace(/[^0-9a-fA-F]/g, "");
    for (let i = 0; i < h.length; i += 2) out.push(parseInt((h.slice(i, i + 2) + "0").slice(0, 2), 16));
    return out;
  }
  const s = tok.slice(1, -1);
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c !== "\\") { out.push(s.charCodeAt(i) & 255); continue; }
    const d = s[++i];
    if (d === undefined) break;
    if (d === "n") out.push(10); else if (d === "r") out.push(13); else if (d === "t") out.push(9);
    else if (d === "b") out.push(8); else if (d === "f") out.push(12);
    else if (d >= "0" && d <= "7") { let v = d, k = 0; while (k < 2 && s[i + 1] >= "0" && s[i + 1] <= "7") { v += s[++i]; k++; } out.push(parseInt(v, 8) & 255); }
    else if (d === "\r") { if (s[i + 1] === "\n") i++; }
    else if (d === "\n") { /* continuation */ }
    else out.push(d.charCodeAt(0) & 255);
  }
  return out;
}
const hexOf = (bytes) => "<" + bytes.map((b) => b.toString(16).padStart(2, "0")).join("") + ">";

/** The items of a TJ array: [{k:"s", tok}|{k:"n", v}] */
function arrItems(tok) {
  const out = []; let i = 1; const s = tok;
  while (i < s.length - 1) {
    const c = s[i];
    if (c === "(") { let d = 1, j = i + 1; while (j < s.length && d) { if (s[j] === "\\") j += 2; else { if (s[j] === "(") d++; else if (s[j] === ")") d--; j++; } } out.push({ k: "s", tok: s.slice(i, j) }); i = j; }
    else if (c === "<") { const j = s.indexOf(">", i); out.push({ k: "s", tok: s.slice(i, j + 1) }); i = j + 1; }
    else if (/[\s\]]/.test(c)) i++;
    else { let j = i; while (j < s.length - 1 && /[0-9+\-.eE]/.test(s[j])) j++; if (j === i) j = i + 1; const v = parseFloat(s.slice(i, j)); if (!isNaN(v)) out.push({ k: "n", v }); i = j; }
  }
  return out;
}

/**
 * s: content stream (latin1). marks: [{x0,y0,x1,y1}] in the stream's space. fontOf(name) → {bytes:1|2, width(code)→1/1000 em} | null.
 * Returns {out, changed, whole, forms}.
 */
export function redactText(s, marks, fontOf, opts = {}) {
  const ops = parseOps(s);
  let ctm = opts.baseCtm || IDENT;
  const stack = [];
  let Tm = IDENT, Tlm = IDENT;
  let font = null, fs = 1, Tc = 0, Tw = 0, Tz = 100, TL = 0;
  const cuts = []; const forms = [];
  let changed = 0, whole = 0;
  const fills = [];                               // exact boxes of searched words: {id, x0,x1,y0,y1}
  const exactDone = new Map();                    // mark id → number of parts cut exactly
  const v = (a, k) => (a[k] && a[k].t === "num" ? a[k].v : 0);

  for (const r of ops) {
    const a = r.args;
    switch (r.op) {
      case "q": stack.push({ ctm, font, fs, Tc, Tw, Tz, TL }); break;
      case "Q": { const p = stack.pop(); if (p) ({ ctm, font, fs, Tc, Tw, Tz, TL } = p); break; }
      case "cm": ctm = mul([v(a, 0), v(a, 1), v(a, 2), v(a, 3), v(a, 4), v(a, 5)], ctm); break;
      case "BT": Tm = Tlm = IDENT; break;
      case "Tf": font = a[0] && a[0].t === "name" ? a[0].v : null; fs = v(a, 1); break;
      case "Tc": Tc = v(a, 0); break;
      case "Tw": Tw = v(a, 0); break;
      case "Tz": Tz = v(a, 0); break;
      case "TL": TL = v(a, 0); break;
      case "Td": Tlm = mul([1, 0, 0, 1, v(a, 0), v(a, 1)], Tlm); Tm = Tlm; break;
      case "TD": TL = -v(a, 1); Tlm = mul([1, 0, 0, 1, v(a, 0), v(a, 1)], Tlm); Tm = Tlm; break;
      case "Tm": Tlm = Tm = [v(a, 0), v(a, 1), v(a, 2), v(a, 3), v(a, 4), v(a, 5)]; break;
      case "T*": Tlm = mul([1, 0, 0, 1, 0, -TL], Tlm); Tm = Tlm; break;
      case "Do": if (a[0] && a[0].t === "name") forms.push({ name: a[0].v, ctm }); break;
      default: break;
    }
    if (!["Tj", "TJ", "'", "\""].includes(r.op)) continue;
    let prefix = "";
    if (r.op === "'" || r.op === "\"") {
      if (r.op === "\"") { Tw = v(a, 0); Tc = v(a, 1); prefix = `${Tw} Tw ${Tc} Tc `; }
      Tlm = mul([1, 0, 0, 1, 0, -TL], Tlm); Tm = Tlm; prefix += "T* ";
    }
    const strTok = r.op === "TJ" ? null : (a[a.length - 1] && (a[a.length - 1].t === "str" || a[a.length - 1].t === "hex") ? s.slice(a[a.length - 1].start, a[a.length - 1].end) : null);
    const arrTok = r.op === "TJ" && a[0] && a[0].t === "arr" ? s.slice(a[0].start, a[0].end) : null;
    const elems = arrTok ? arrItems(arrTok) : strTok ? [{ k: "s", tok: strTok }] : [];
    const M = mul(Tm, ctm);
    const fi = font ? fontOf(font) : null;
    const th = Tz / 100;
    const upright = Math.abs(M[1]) < 1e-3 * Math.abs(M[0] || 1) && M[0] > 0 && Math.abs(M[2]) < 0.5 * Math.abs(M[3] || 1);
    let adv = 0;                                    // text-space advance of the whole op
    const codes = [];                               // per code: {el, b:[bytes], x0, x1 (page), adv, drop}
    if (fi && upright) {
      for (let ei = 0; ei < elems.length; ei++) {
        const el = elems[ei];
        if (el.k === "n") { adv += -el.v / 1000 * fs * th; continue; }
        const bytes = strBytes(el.tok);
        for (let i = 0; i + fi.bytes <= bytes.length; i += fi.bytes) {
          const code = fi.bytes === 2 ? (bytes[i] << 8) | bytes[i + 1] : bytes[i];
          const w = (fi.width(code) / 1000 * fs + Tc + (fi.bytes === 1 && code === 32 ? Tw : 0)) * th;
          const gw = fi.width(code) / 1000 * fs * th;
          codes.push({ ei, b: bytes.slice(i, i + fi.bytes), x0: M[4] + adv * M[0], x1: M[4] + (adv + Math.max(gw, 0)) * M[0], adv: w, drop: false });
          adv += w;
        }
      }
      let any = false;
      for (const m of marks) {
        const part = m.parts && m.parts.find((q) => Math.abs(M[4] - q.x) < 0.8 && Math.abs(M[5] - q.y) < 0.8);
        if (part && part.exact && part.n === codes.length && part.e <= codes.length) {
          for (let i = part.s; i < part.e; i++) { codes[i].drop = true; any = true; }
          if (part.e > part.s) {
            fills.push({ id: m.id, x0: codes[part.s].x0, x1: codes[part.e - 1].x1, y0: m.y0, y1: m.y1 });
            exactDone.set(m.id, (exactDone.get(m.id) || 0) + 1);
          }
          continue;
        }
        if (!(M[5] >= m.y0 - 0.5 && M[5] <= m.y1 + 0.5)) continue;
        for (const c of codes) {
          const gw = c.x1 - c.x0, ov = Math.min(c.x1, m.x1) - Math.max(c.x0, m.x0);
          if (gw > 0 ? ov > gw * 0.4 : (c.x0 >= m.x0 && c.x0 <= m.x1)) { c.drop = true; any = true; }
        }
      }
      if (any) {
        // rebuild as a TJ array
        const parts = []; let cur = [], gap = 0;
        const flush = () => { if (cur.length) { parts.push(hexOf(cur)); cur = []; } };
        const pushGap = () => { if (gap) { flush(); parts.push(String(Math.round(gap * 100) / 100)); gap = 0; } };
        const per = fs * th || 1;
        const byEl = new Map();
        for (const c of codes) { if (!byEl.has(c.ei)) byEl.set(c.ei, []); byEl.get(c.ei).push(c); }
        for (let ei = 0; ei < elems.length; ei++) {
          const el = elems[ei];
          if (el.k === "n") { gap += el.v; continue; }
          for (const c of byEl.get(ei) || []) {
            if (c.drop) gap += -(c.adv / per) * 1000;
            else { pushGap(); cur.push(...c.b); }
          }
        }
        pushGap(); flush();
        const kept = codes.some((c) => !c.drop);
        const text = kept ? `${prefix}[${parts.join(" ")}] TJ` : (prefix || " ");
        cuts.push({ start: r.start, end: r.end, text });
        changed++;
      }
    } else {
      // widths unknown (or rotated text): drop the whole instruction if it starts inside an area
      const hit = marks.some((m) => M[4] >= m.x0 - 1 && M[4] <= m.x1 + 1 && M[5] >= m.y0 - 0.5 && M[5] <= m.y1 + 0.5);
      if (hit) { cuts.push({ start: r.start, end: r.end, text: prefix || " " }); changed++; whole++; }
      // advance unknown: use the width pdf.js would not give us → leave the text position to the next Td / Tm
      continue;
    }
    Tm = mul([1, 0, 0, 1, adv, 0], Tm);
  }
  let out = "", pos = 0;
  for (const c of cuts) { out += s.slice(pos, c.start) + c.text; pos = c.end; }
  out += s.slice(pos);
  return { out, changed, whole, forms, fills, exactDone };
}
