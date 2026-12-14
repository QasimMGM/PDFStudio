// PDFStudio — removes text from a PDF content stream.
//
// A page's drawing instructions are a small language: "BT /F1 12 Tf 72 700 Td (Hello) Tj ET".
// To really delete a piece of text (not just hide it under a white box) the show-text
// instructions (Tj, TJ, ', ") that start inside the edited area have to be cut out.
// This file reads the instructions, follows the text position (Td, Tm, cm, q/Q…) so it knows
// where every show-text instruction starts on the page, and removes the ones that start
// inside the given regions. Everything else is copied byte-for-byte.
//
// Works on a "latin1 string" (one char = one byte), so offsets are exact.

const WS = " \t\r\n\f\0";
const DELIM = "()<>[]{}/%";
const isWs = (c) => WS.includes(c);
const isDelim = (c) => DELIM.includes(c);

export const mul = (A, B) => [
  A[0] * B[0] + A[1] * B[2], A[0] * B[1] + A[1] * B[3],
  A[2] * B[0] + A[3] * B[2], A[2] * B[1] + A[3] * B[3],
  A[4] * B[0] + A[5] * B[2] + B[4], A[4] * B[1] + A[5] * B[3] + B[5],
];
const IDENT = [1, 0, 0, 1, 0, 0];

/** Split a content stream into instructions: [{op, args, start, end}] */
export function parseOps(s) {
  const out = [];
  let i = 0, n = s.length;
  let args = [], argStart = -1;
  const pushArg = (a) => { if (argStart < 0) argStart = a.start; args.push(a); };
  while (i < n) {
    const c = s[i];
    if (isWs(c)) { i++; continue; }
    if (c === "%") { while (i < n && s[i] !== "\n" && s[i] !== "\r") i++; continue; }
    const st = i;
    if (c === "(") {
      let depth = 1; i++;
      while (i < n && depth) {
        const d = s[i];
        if (d === "\\") i += 2;
        else { if (d === "(") depth++; else if (d === ")") depth--; i++; }
      }
      pushArg({ t: "str", start: st, end: i });
    } else if (c === "<" && s[i + 1] === "<") {
      let depth = 1; i += 2;
      while (i < n && depth) {
        if (s[i] === "<" && s[i + 1] === "<") { depth++; i += 2; }
        else if (s[i] === ">" && s[i + 1] === ">") { depth--; i += 2; }
        else if (s[i] === "(") { // string inside a dictionary
          let d2 = 1; i++;
          while (i < n && d2) { if (s[i] === "\\") i += 2; else { if (s[i] === "(") d2++; else if (s[i] === ")") d2--; i++; } }
        } else i++;
      }
      pushArg({ t: "dict", start: st, end: i });
    } else if (c === "<") {
      i++; while (i < n && s[i] !== ">") i++; i++;
      pushArg({ t: "hex", start: st, end: i });
    } else if (c === "[") {
      let depth = 1; i++;
      while (i < n && depth) {
        const d = s[i];
        if (d === "(") { let d2 = 1; i++; while (i < n && d2) { if (s[i] === "\\") i += 2; else { if (s[i] === "(") d2++; else if (s[i] === ")") d2--; i++; } } }
        else if (d === "[") { depth++; i++; }
        else if (d === "]") { depth--; i++; }
        else i++;
      }
      pushArg({ t: "arr", start: st, end: i });
    } else if (c === "/") {
      i++; while (i < n && !isWs(s[i]) && !isDelim(s[i])) i++;
      pushArg({ t: "name", v: s.slice(st + 1, i), start: st, end: i });
    } else if (c === "]" || c === ">" || c === ")" || c === "{" || c === "}") {
      i++; // stray delimiter: ignore
    } else {
      while (i < n && !isWs(s[i]) && !isDelim(s[i])) i++;
      const w = s.slice(st, i);
      if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(w)) pushArg({ t: "num", v: parseFloat(w), start: st, end: i });
      else {
        const rec = { op: w, args, start: argStart < 0 ? st : argStart, end: i };
        if (w === "BI") {
          // inline image: skip its binary data
          let j = i;
          const idm = /[\s\0]ID[\s\0]/g; idm.lastIndex = j;
          const m = idm.exec(s);
          if (m) {
            j = m.index + m[0].length;
            let e = j;
            for (;;) {
              const k = s.indexOf("EI", e);
              if (k < 0) { e = n; break; }
              const before = s[k - 1], after = s[k + 2];
              if ((before === undefined || isWs(before)) && (after === undefined || isWs(after) || isDelim(after))) { e = k + 2; break; }
              e = k + 2;
            }
            rec.end = e; i = e;
          }
        }
        out.push(rec);
        args = []; argStart = -1;
      }
    }
  }
  return out;
}

const SHOW = new Set(["Tj", "TJ", "'", "\""]);

/**
 * Remove the show-text instructions that start inside a region.
 * regions: [{id, x0, y0, x1, y1, items?:[{x,w}]}] in the stream's own space (page space for a page).
 * opts.baseCtm: matrix in force when the stream starts (for form XObjects).
 * Returns {out, removed: Map(regionId -> count), forms: [{name, ctm}]} — `forms` lists the
 * form XObjects drawn (Do), so the caller can process those too.
 */
export function stripText(s, regions, opts = {}) {
  const ops = parseOps(s);
  let ctm = opts.baseCtm || IDENT;
  const stack = [];
  let Tm = IDENT, Tlm = IDENT;
  let fs = 1, Tc = 0, Tw = 0, Tz = 100, TL = 0, Ts = 0;
  const removed = new Map();
  const forms = [];
  const cuts = []; // {start, end, text}
  let pending = 0, pendingOp = null; // advance lost by a removed op while a kept one follows

  const findRegion = (x, y) => {
    for (const r of regions) {
      if (x >= r.x0 && x <= r.x1 && y >= r.y0 && y <= r.y1) return r;
    }
    return null;
  };

  for (const r of ops) {
    const a = r.args, v = (k) => (a[k] && a[k].t === "num" ? a[k].v : 0);
    switch (r.op) {
      case "q": stack.push({ ctm, fs, Tc, Tw, Tz, TL, Ts }); break;
      case "Q": { const p = stack.pop(); if (p) ({ ctm, fs, Tc, Tw, Tz, TL, Ts } = p); break; }
      case "cm": ctm = mul([v(0), v(1), v(2), v(3), v(4), v(5)], ctm); break;
      case "BT": Tm = Tlm = IDENT; pending = 0; break;
      case "Tf": fs = v(1); break;
      case "Tc": Tc = v(0); break;
      case "Tw": Tw = v(0); break;
      case "Tz": Tz = v(0); break;
      case "TL": TL = v(0); break;
      case "Ts": Ts = v(0); break;
      case "Td": Tlm = mul([1, 0, 0, 1, v(0), v(1)], Tlm); Tm = Tlm; pending = 0; break;
      case "TD": TL = -v(1); Tlm = mul([1, 0, 0, 1, v(0), v(1)], Tlm); Tm = Tlm; pending = 0; break;
      case "Tm": Tlm = Tm = [v(0), v(1), v(2), v(3), v(4), v(5)]; pending = 0; break;
      case "T*": Tlm = mul([1, 0, 0, 1, 0, -TL], Tlm); Tm = Tlm; pending = 0; break;
      case "Do": if (a[0] && a[0].t === "name") forms.push({ name: a[0].v, ctm }); break;
      default: break;
    }
    if (!SHOW.has(r.op)) continue;

    if (r.op === "'" || r.op === "\"") {
      if (r.op === "\"") { Tw = v(0); Tc = v(1); }
      Tlm = mul([1, 0, 0, 1, 0, -TL], Tlm); Tm = Tlm; pending = 0;
    }
    const M = mul(Tm, ctm);
    const ox = Ts * M[2] + M[4], oy = Ts * M[3] + M[5];
    const reg = findRegion(ox, oy);
    if (reg) {
      removed.set(reg.id, (removed.get(reg.id) || 0) + 1);
      let text = "";
      if (r.op === "'") text = "T*";
      else if (r.op === "\"") text = `${a[0] ? v(0) : 0} Tw ${v(1)} Tc T*`;
      if (!pending) {
        // lost advance: how far this op moved the text position along the line
        const it = (reg.items || []).find((q) => ox >= q.x - 1.5 && ox <= q.x + q.w + 1.5);
        if (it) { pending = Math.max(0, it.x + it.w - ox); pendingOp = { M, fs, Tz }; }
      }
      cuts.push({ start: r.start, end: r.end, text: text || " " });
    } else if (pending > 0 && pendingOp) {
      // a kept text op that would slide left now that the one before it is gone → push it back
      const sx = Math.hypot(pendingOp.M[0], pendingOp.M[1]) || 1;
      const th = (pendingOp.Tz || 100) / 100;
      const N = -(pending / sx) * 1000 / ((pendingOp.fs || 1) * th);
      cuts.push({ start: r.start, end: r.start, text: `[${N.toFixed(2)}] TJ ` });
      pending = 0;
    }
  }

  let out = "", pos = 0;
  for (const c of cuts) { out += s.slice(pos, c.start) + c.text; pos = c.end; }
  out += s.slice(pos);
  return { out, removed, forms };
}
