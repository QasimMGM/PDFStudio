// PDFStudio — the Unicode Bidirectional Algorithm (UAX #9), the one every browser and Word follow.
//
// One module, two jobs: turning logical text into the order it is DRAWN in (writing a line),
// and — by checking a candidate against it — turning drawn order back into logical text (reading a line).
// It must agree with the browser character for character; see the differential test in the project notes.
//
// reorder(text, base) -> { order, levels, paraLevel, mirrored }
//   text   : string (one line / one paragraph; no line breaks)
//   base   : "ltr" | "rtl" | "auto" (auto = first strong letter, as the web does)
//   order  : code-point indices in VISUAL order (left to right on the page); controls that draw nothing are left out
//   levels : embedding level of every code point (indexed by position in the text)
//   mirrored[i] : true when the character at index i is drawn in its mirrored form (brackets in right-to-left runs)

const MAX_DEPTH = 125;

// ---------------------------------------------------------------- character classes
const T = { L: 0, R: 1, AL: 2, EN: 3, ES: 4, ET: 5, AN: 6, CS: 7, NSM: 8, BN: 9, B: 10, S: 11, WS: 12, ON: 13, LRE: 14, LRO: 15, RLE: 16, RLO: 17, PDF: 18, LRI: 19, RLI: 20, FSI: 21, PDI: 22 };
export const BidiType = T;

const inR = (c, ...r) => { for (let i = 0; i < r.length; i += 2) if (c >= r[i] && c <= r[i + 1]) return true; return false; };

export function classify(cp) {
  if (cp < 0x80) {
    if (cp >= 0x30 && cp <= 0x39) return T.EN;
    if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) return T.L;
    switch (cp) {
      case 0x20: return T.WS;
      case 0x09: case 0x0b: case 0x1f: return T.S;
      case 0x0a: case 0x0d: case 0x1c: case 0x1d: case 0x1e: return T.B;
      case 0x2b: case 0x2d: return T.ES;
      case 0x23: case 0x24: case 0x25: return T.ET;
      case 0x2c: case 0x2e: case 0x2f: case 0x3a: return T.CS;
    }
    if (cp < 0x20 || cp === 0x7f) return T.BN;
    return T.ON;
  }
  // explicit formatting
  switch (cp) {
    case 0x202a: return T.LRE; case 0x202b: return T.RLE; case 0x202c: return T.PDF; case 0x202d: return T.LRO; case 0x202e: return T.RLO;
    case 0x2066: return T.LRI; case 0x2067: return T.RLI; case 0x2068: return T.FSI; case 0x2069: return T.PDI;
    case 0x200e: return T.L; case 0x200f: return T.R; case 0x061c: return T.AL;
    case 0x2029: return T.B; case 0x0085: return T.B;
    case 0x00a0: case 0x202f: return T.CS;
    case 0x200b: case 0x200c: case 0x200d: case 0xfeff: case 0x00ad: case 0x2060: case 0x2061: case 0x2062: case 0x2063: case 0x2064: return T.BN;
  }
  if (cp >= 0x80 && cp < 0xa0) return T.BN;
  if (cp === 0x00b2 || cp === 0x00b3 || cp === 0x00b9) return T.EN;
  if (cp >= 0x00a2 && cp <= 0x00a5) return T.ET;
  if (cp === 0x00b0 || cp === 0x00b1) return T.ET;
  if (cp === 0x2212) return T.ES;
  if (cp === 0x2044) return T.CS;
  if (cp >= 0x2030 && cp <= 0x2034) return T.ET;
  if (cp >= 0x20a0 && cp <= 0x20cf) return T.ET;
  if (cp === 0x2070 || (cp >= 0x2074 && cp <= 0x2079) || (cp >= 0x2080 && cp <= 0x2089)) return T.EN;
  if (cp >= 0x2000 && cp <= 0x200a) return T.WS;
  if (cp === 0x1680 || cp === 0x2028 || cp === 0x205f || cp === 0x3000) return T.WS;
  if (cp >= 0xff10 && cp <= 0xff19) return T.EN;
  // Arabic block
  if (cp >= 0x0600 && cp <= 0x06ff) {
    if (inR(cp, 0x0600, 0x0605, 0x0660, 0x0669, 0x066b, 0x066c, 0x06dd)) return T.AN;
    if (inR(cp, 0x06f0, 0x06f9)) return T.EN;
    if (cp === 0x066a) return T.ET;
    if (cp === 0x060c) return T.CS;
    if (inR(cp, 0x064b, 0x065f, 0x0670, 0x0670, 0x06d6, 0x06dc, 0x06df, 0x06e4, 0x06e7, 0x06e8, 0x06ea, 0x06ed, 0x0610, 0x061a)) return T.NSM;
    if (inR(cp, 0x0606, 0x060b, 0x060e, 0x060f, 0x061e, 0x061e)) return T.ON;
    if (cp === 0x060d) return T.AL;
    return T.AL;
  }
  if (inR(cp, 0x0700, 0x074f, 0x0750, 0x077f, 0x0780, 0x07bf, 0x08a0, 0x08e1, 0x08e3, 0x08ff, 0xfb50, 0xfd3d, 0xfd50, 0xfdcf, 0xfdf0, 0xfdfc, 0xfe70, 0xfefc)) {
    if (inR(cp, 0x0711, 0x0711, 0x0730, 0x074a, 0x07a6, 0x07b0, 0x08d3, 0x08e1, 0x08e3, 0x08ff)) return T.NSM;
    return T.AL;
  }
  if (cp === 0x08e2) return T.AN;
  if (inR(cp, 0x0590, 0x05ff, 0x07c0, 0x085f, 0xfb1d, 0xfb4f, 0x10800, 0x10fff, 0x1e800, 0x1efff)) {
    if (inR(cp, 0x0591, 0x05bd, 0x05bf, 0x05bf, 0x05c1, 0x05c2, 0x05c4, 0x05c5, 0x05c7, 0x05c7)) return T.NSM;
    return T.R;
  }
  if (/\p{Mn}|\p{Me}/u.test(String.fromCodePoint(cp))) return T.NSM;
  if (/\p{L}|\p{Nl}|\p{Lm}|\p{Nd}/u.test(String.fromCodePoint(cp))) return /\p{Nd}/u.test(String.fromCodePoint(cp)) ? T.L : T.L;
  if (/\p{Mc}/u.test(String.fromCodePoint(cp))) return T.L;
  if (/\p{Cf}|\p{Cc}/u.test(String.fromCodePoint(cp))) return T.BN;
  return T.ON;
}

// ---------------------------------------------------------------- paired brackets (N0) and mirroring (L4)
const BR_OPEN = { 0x28: 0x29, 0x5b: 0x5d, 0x7b: 0x7d, 0x2045: 0x2046, 0x207d: 0x207e, 0x208d: 0x208e, 0x2308: 0x2309, 0x230a: 0x230b, 0x3008: 0x3009, 0x300a: 0x300b, 0x300c: 0x300d, 0x300e: 0x300f, 0x3010: 0x3011, 0x27e8: 0x27e9, 0xff08: 0xff09, 0xff3b: 0xff3d, 0xff5b: 0xff5d };
const BR_CLOSE = {}; for (const [o, c] of Object.entries(BR_OPEN)) BR_CLOSE[c] = +o;
const canon = (cp) => (cp === 0x2329 ? 0x3008 : cp === 0x232a ? 0x3009 : cp);
const MIRROR = { 0x28: 0x29, 0x29: 0x28, 0x3c: 0x3e, 0x3e: 0x3c, 0x5b: 0x5d, 0x5d: 0x5b, 0x7b: 0x7d, 0x7d: 0x7b, 0xab: 0xbb, 0xbb: 0xab, 0x2039: 0x203a, 0x203a: 0x2039, 0x2045: 0x2046, 0x2046: 0x2045, 0x207d: 0x207e, 0x207e: 0x207d, 0x208d: 0x208e, 0x208e: 0x208d, 0x2208: 0x220b, 0x220b: 0x2208, 0x2264: 0x2265, 0x2265: 0x2264, 0x3008: 0x3009, 0x3009: 0x3008, 0xff08: 0xff09, 0xff09: 0xff08 };
/** The mirrored counterpart of a character (or the character itself). */
export function mirrorChar(ch) { const m = MIRROR[ch.codePointAt(0)]; return m ? String.fromCodePoint(m) : ch; }

const isIsolateInit = (t) => t === T.LRI || t === T.RLI || t === T.FSI;
const isRemoved = (t) => t === T.LRE || t === T.RLE || t === T.LRO || t === T.RLO || t === T.PDF || t === T.BN;
const isNI = (t) => t === T.B || t === T.S || t === T.WS || t === T.ON || isIsolateInit(t) || t === T.PDI;
const dirOf = (level) => (level & 1 ? T.R : T.L);

function matchIsolates(types) {
  const n = types.length, matchPDI = new Array(n).fill(-1), matchInit = new Array(n).fill(-1);
  const st = [];
  for (let i = 0; i < n; i++) {
    const t = types[i];
    if (isIsolateInit(t)) st.push(i);
    else if (t === T.PDI && st.length) { const o = st.pop(); matchPDI[o] = i; matchInit[i] = o; }
    else if (t === T.B) st.length = 0;
  }
  return { matchPDI, matchInit };
}

/** P2/P3 over types[from, to): level 0 or 1 of the first strong letter (isolates skipped), or `dflt`. */
function firstStrongLevel(types, matchPDI, from, to, dflt) {
  for (let i = from; i < to; i++) {
    const t = types[i];
    if (t === T.L) return 0;
    if (t === T.R || t === T.AL) return 1;
    if (isIsolateInit(t)) { if (matchPDI[i] < 0) return dflt; i = matchPDI[i]; }
  }
  return dflt;
}

export function reorder(text, base = "auto") {
  const cps = Array.from(text, (c) => c.codePointAt(0));
  const n = cps.length;
  const orig = cps.map(classify);
  const { matchPDI, matchInit } = matchIsolates(orig);
  const paraLevel = base === "rtl" ? 1 : base === "ltr" ? 0 : firstStrongLevel(orig, matchPDI, 0, n, 0);

  // ---- X1–X8: explicit levels
  const levels = new Array(n).fill(paraLevel);
  const types = orig.slice();
  const stack = [{ level: paraLevel, override: null, isolate: false }];
  let overIso = 0, overEmb = 0, validIso = 0;
  const nextOdd = (l) => (l & 1 ? l + 2 : l + 1), nextEven = (l) => (l & 1 ? l + 1 : l + 2);
  for (let i = 0; i < n; i++) {
    const t = orig[i], top = stack[stack.length - 1];
    if (t === T.RLE || t === T.LRE || t === T.RLO || t === T.LRO) {
      levels[i] = top.level;
      const nl = t === T.RLE || t === T.RLO ? nextOdd(top.level) : nextEven(top.level);
      if (nl <= MAX_DEPTH && overIso === 0 && overEmb === 0) stack.push({ level: nl, override: t === T.RLO ? T.R : t === T.LRO ? T.L : null, isolate: false });
      else if (overIso === 0) overEmb++;
    } else if (isIsolateInit(t)) {
      levels[i] = top.level; if (top.override !== null) types[i] = top.override;
      let rtl = t === T.RLI;
      if (t === T.FSI) rtl = firstStrongLevel(orig, matchPDI, i + 1, matchPDI[i] >= 0 ? matchPDI[i] : n, 0) === 1;
      const nl = rtl ? nextOdd(top.level) : nextEven(top.level);
      if (nl <= MAX_DEPTH && overIso === 0 && overEmb === 0) { validIso++; stack.push({ level: nl, override: null, isolate: true }); }
      else overIso++;
    } else if (t === T.PDI) {
      if (overIso > 0) overIso--;
      else if (validIso > 0) { overEmb = 0; while (!stack[stack.length - 1].isolate) stack.pop(); stack.pop(); validIso--; }
      const cur = stack[stack.length - 1];
      levels[i] = cur.level; if (cur.override !== null) types[i] = cur.override;
    } else if (t === T.PDF) {
      levels[i] = top.level;
      if (overIso > 0) { /* nothing */ } else if (overEmb > 0) overEmb--; else if (!top.isolate && stack.length >= 2) stack.pop();
    } else if (t === T.B) {
      levels[i] = paraLevel;
    } else if (t === T.BN) {
      levels[i] = top.level;
    } else {
      levels[i] = top.level; if (top.override !== null) types[i] = top.override;
    }
  }

  // ---- X9/X10: level runs and isolating run sequences (removed characters take no part)
  const kept = []; for (let i = 0; i < n; i++) if (!isRemoved(orig[i])) kept.push(i);
  const runs = []; let curRun = null;
  for (const i of kept) { if (curRun && levels[curRun[0]] === levels[i]) curRun.push(i); else { curRun = [i]; runs.push(curRun); } }
  const runOfFirst = new Map(); runs.forEach((r) => runOfFirst.set(r[0], r));
  const seqs = [];
  for (const r of runs) {
    const f = r[0];
    if (orig[f] === T.PDI && matchInit[f] >= 0) continue;
    const seq = r.slice();
    for (;;) {
      const last = seq[seq.length - 1];
      if (isIsolateInit(orig[last]) && matchPDI[last] >= 0 && runOfFirst.has(matchPDI[last])) seq.push(...runOfFirst.get(matchPDI[last]));
      else break;
    }
    seqs.push(seq);
  }
  const keptPos = new Map(); kept.forEach((i, k) => keptPos.set(i, k));

  const out = levels.slice();
  for (const seq of seqs) {
    const lvl = levels[seq[0]];
    const k0 = keptPos.get(seq[0]), kl = keptPos.get(seq[seq.length - 1]);
    const prevLevel = k0 > 0 ? levels[kept[k0 - 1]] : paraLevel;
    const lastI = seq[seq.length - 1];
    const nextLevel = isIsolateInit(orig[lastI]) && matchPDI[lastI] < 0 ? paraLevel : kl + 1 < kept.length ? levels[kept[kl + 1]] : paraLevel;
    const sos = dirOf(Math.max(lvl, prevLevel)), eos = dirOf(Math.max(lvl, nextLevel));
    const ty = seq.map((i) => types[i]);
    const m = ty.length;

    // W1
    for (let k = 0; k < m; k++) if (ty[k] === T.NSM) { const p = k === 0 ? sos : ty[k - 1]; ty[k] = isIsolateInit(p) || p === T.PDI ? T.ON : p; }
    // W2
    for (let k = 0; k < m; k++) if (ty[k] === T.EN) { for (let j = k - 1; j >= -1; j--) { const s = j < 0 ? sos : ty[j]; if (s === T.L || s === T.R || s === T.AL) { if (s === T.AL) ty[k] = T.AN; break; } } }
    // W3
    for (let k = 0; k < m; k++) if (ty[k] === T.AL) ty[k] = T.R;
    // W4
    for (let k = 1; k < m - 1; k++) {
      if (ty[k] === T.ES && ty[k - 1] === T.EN && ty[k + 1] === T.EN) ty[k] = T.EN;
      else if (ty[k] === T.CS && ty[k - 1] === T.EN && ty[k + 1] === T.EN) ty[k] = T.EN;
      else if (ty[k] === T.CS && ty[k - 1] === T.AN && ty[k + 1] === T.AN) ty[k] = T.AN;
    }
    // W5
    for (let k = 0; k < m; k++) if (ty[k] === T.ET) {
      let e = k; while (e < m && ty[e] === T.ET) e++;
      if ((k > 0 && ty[k - 1] === T.EN) || (e < m && ty[e] === T.EN)) for (let q = k; q < e; q++) ty[q] = T.EN;
      k = e - 1;
    }
    // W6
    for (let k = 0; k < m; k++) if (ty[k] === T.ES || ty[k] === T.ET || ty[k] === T.CS) ty[k] = T.ON;
    // W7
    for (let k = 0; k < m; k++) if (ty[k] === T.EN) { for (let j = k - 1; j >= -1; j--) { const s = j < 0 ? sos : ty[j]; if (s === T.L || s === T.R) { if (s === T.L) ty[k] = T.L; break; } } }

    // N0: paired brackets
    {
      const pairs = []; const bst = [];
      for (let k = 0; k < m; k++) {
        if (ty[k] !== T.ON) continue;
        const cp = canon(cps[seq[k]]);
        if (BR_OPEN[cp] !== undefined) { if (bst.length >= 63) break; bst.push({ close: canon(BR_OPEN[cp]), k }); }
        else if (BR_CLOSE[cp] !== undefined) {
          for (let s = bst.length - 1; s >= 0; s--) if (bst[s].close === cp) { pairs.push([bst[s].k, k]); bst.length = s; break; }
        }
      }
      pairs.sort((a, b) => a[0] - b[0]);
      const e = dirOf(lvl);
      const strongOf = (t) => (t === T.L ? T.L : t === T.R || t === T.EN || t === T.AN ? T.R : null);
      for (const [o, c] of pairs) {
        let foundE = false, foundO = false;
        for (let k = o + 1; k < c; k++) { const s = strongOf(ty[k]); if (s === null) continue; if (s === e) { foundE = true; break; } foundO = true; }
        let setTo = null;
        if (foundE) setTo = e;
        else if (foundO) {
          let ctx = sos;
          for (let k = o - 1; k >= 0; k--) { const s = strongOf(ty[k]); if (s !== null) { ctx = s; break; } }
          setTo = ctx !== e ? ctx : e;
        }
        if (setTo !== null) {
          ty[o] = setTo; ty[c] = setTo;
          for (const idx of [o, c]) for (let k = idx + 1; k < m && types[seq[k]] === T.NSM && orig[seq[k]] === T.NSM; k++) ty[k] = setTo;
        }
      }
    }
    // N1 / N2
    for (let k = 0; k < m; k++) if (isNI(ty[k])) {
      let e = k; while (e < m && isNI(ty[e])) e++;
      const lead = k === 0 ? sos : (ty[k - 1] === T.L ? T.L : T.R);
      const trail = e === m ? eos : (ty[e] === T.L ? T.L : T.R);
      const d = lead === trail ? lead : dirOf(lvl);
      for (let q = k; q < e; q++) ty[q] = d;
      k = e - 1;
    }
    // I1 / I2
    for (let k = 0; k < m; k++) {
      const t = ty[k]; let l = lvl;
      if (!(lvl & 1)) { if (t === T.R) l += 1; else if (t === T.AN || t === T.EN) l += 2; }
      else if (t === T.L || t === T.EN || t === T.AN) l += 1;
      out[seq[k]] = l;
    }
  }

  // removed characters follow the level of the character before them
  for (let i = 0; i < n; i++) if (isRemoved(orig[i])) out[i] = i > 0 ? out[i - 1] : paraLevel;
  // L1: separators and trailing white space return to the paragraph level
  {
    let trailing = true;
    for (let i = n - 1; i >= 0; i--) {
      const t = orig[i];
      if (t === T.B || t === T.S) { out[i] = paraLevel; trailing = true; continue; }
      if (t === T.WS || isIsolateInit(t) || t === T.PDI || isRemoved(t)) { if (trailing) out[i] = paraLevel; continue; }
      trailing = false;
    }
  }

  // ---- L2: reorder
  const idx = []; for (let i = 0; i < n; i++) idx.push(i);
  let hi = 0, lowOdd = 126;
  for (let i = 0; i < n; i++) { if (out[i] > hi) hi = out[i]; if (out[i] & 1 && out[i] < lowOdd) lowOdd = out[i]; }
  for (let lv = hi; lv >= lowOdd; lv--) {
    for (let i = 0; i < n; i++) if (out[idx[i]] >= lv) { let j = i; while (j < n && out[idx[j]] >= lv) j++; for (let a = i, b = j - 1; a < b; a++, b--) { const x = idx[a]; idx[a] = idx[b]; idx[b] = x; } i = j; }
  }
  const mirrored = cps.map((cp, i) => (out[i] & 1) === 1 && MIRROR[cp] !== undefined);
  // characters that draw nothing leave the visual order
  const order = idx.filter((i) => !isRemoved(orig[i]) && !isIsolateInit(orig[i]) && orig[i] !== T.PDI);
  return { order, levels: out, paraLevel, mirrored };
}

/** The line as it is drawn, left to right (mirrored brackets applied). */
export function visualText(text, base = "auto") {
  const chars = Array.from(text);
  const { order, mirrored } = reorder(text, base);
  return order.map((i) => (mirrored[i] ? mirrorChar(chars[i]) : chars[i])).join("");
}
