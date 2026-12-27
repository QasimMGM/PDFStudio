// PDFStudio — rebuilds the real (logical) reading order of a page's text.
//
// Most PDFs store Arabic the way it is DRAWN: one glyph at a time, left to
// right on the page, using pre-joined "presentation form" characters. Copying
// that text as-is gives reversed, broken words — the classic Arabic PDF bug.
// Here the glyphs are grouped into lines, ordered by their position on the
// page, and the line is turned back into logical order with the bidi rules
// (Arabic runs read right-to-left, numbers and Latin words stay left-to-right),
// then presentation forms are converted back to normal letters.
// Every output character remembers which text item (glyph span) it came from,
// so search highlights and copy can be traced back to the page.
import { reorder } from "./bidi.js";


const RTL_RE = /[֐-׿؀-ٟ\u066D-\u06EFۺ-ࣿיִ-﷿ﹰ-﻿]/;
const LTR_RE = /[\p{L}\p{N}]/u;
const ET = new Set(["%", "‰", "°", "٪", "$", "€", "£", "+", "#"]);
const CS = new Set([".", ",", ":", "/", "-", "٫", "٬"]);
const MIRROR = { "(": ")", ")": "(", "[": "]", "]": "[", "{": "}", "}": "{", "<": ">", ">": "<", "«": "»", "»": "«" };

function isMarkChar(c) {
  if (!c || !c.trim()) return false;
  const n = c.normalize("NFKC").trim();
  return n.length > 0 && /^\p{M}+$/u.test(n);
}

/** Chars of an RTL item (logical order) in drawn order, if the standard bidi order matches what the file draws; else null. */
function drawnOrder(chars, drawn) {
  if (!drawn) return null;
  const { order } = reorder(chars.map((o) => o.c).join(""), "rtl");
  if (order.length !== chars.length) return null;
  const strip = (x) => x.replace(/[\s\p{M}]/gu, "");
  if (strip(order.map((i) => chars[i].c).join("")) !== strip(drawn)) return null;
  return order.map((i) => chars[i]);
}

export function charClass(c) {
  if (RTL_RE.test(c)) return "R";
  if (LTR_RE.test(c)) return "L";
  return "N";
}

/** Reorder one visual line (array of {c, src}) into logical order. */
const OPEN = "([{«<", CLOSE = ")]}»>";
/** Are the brackets of a logical-order line properly paired (opener before closer)? */
function bracketsBalanced(arr) {
  const d = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0 };
  let any = false;
  for (const x of arr) {
    const o = OPEN.indexOf(x.c), c = CLOSE.indexOf(x.c);
    if (o >= 0) { d[o]++; any = true; }
    else if (c >= 0) { any = true; if (--d[c] < 0) return false; }
  }
  return !any || Object.values(d).every((v) => v === 0);
}

/** Today's reading of a visual line (brackets stored as drawn or as typed — whichever pairs up). */
/** Bracket style evidence of the page being read: lines only one reading pairs up (t = drawn/mirrored characters, f = typed characters), and lines none does. */
let EV = null;
/** Style decided from that evidence ("typed" / null) — used for a bracket whose partner is on another line, which no reading can pair up. */
let STYLE = null;
function visualToLogicalOld(chars, force) {
  const a = visualToLogicalM(chars, true, force);
  const ba = bracketsBalanced(a);
  if (ba && !EV) return a;
  // some producers (Word) store brackets as the logical character, others (browsers) as the drawn, mirrored one
  const b = visualToLogicalM(chars, false, force);
  const bb = bracketsBalanced(b);
  if (EV && force === undefined && a.some((x) => OPEN.includes(x.c) || CLOSE.includes(x.c))) {
    if (ba && !bb) EV.t++; else if (bb && !ba) EV.f++; else if (!ba && !bb) EV.lone++;
  }
  if (ba) return a;
  if (bb) return b;
  if (!a.some((x) => "([{«)]}»".includes(x.c))) return a;   // only < > (a comparison sign, not a bracket): leave as is
  // Neither reading pairs up (the partner of a bracket is on the next line, or a list marker "a)"). The reading the standard rules
  // draw like the page wins; then the one with fewer stray brackets; then the style the rest of the page shows.
  const sc = (r) => Math.min(misplaced(chars, r), misplaced(chars, r, true, "rtl"));
  const ca = sc(a), cb = sc(b);
  if (ca !== cb) return ca < cb ? a : b;
  const ua = strayBrackets(a), ub = strayBrackets(b);
  if (ua !== ub) return ua < ub ? a : b;
  return STYLE === "typed" ? b : a;
}
function strayBrackets(arr) {
  const d = [0, 0, 0, 0, 0]; let stray = 0;
  for (const x of arr) {
    const o = OPEN.indexOf(x.c), c = CLOSE.indexOf(x.c);
    if (o >= 0) d[o]++;
    else if (c >= 0) { if (d[c] > 0) d[c]--; else stray++; }
  }
  return stray + d.reduce((p, q) => p + q, 0);
}

/** Direction the editor and the writer give a logical text: that of its first strong letter (same rule as textwrite.paraDir). */
function textDir(logical) {
  for (const x of logical) { const k = charClass(x.c); if (k === "R") return "rtl"; if (k === "L" && /\p{L}/u.test(x.c)) return "ltr"; }
  return "ltr";
}

/** Line direction by the rule above: LTR only when the line starts AND ends (visually) with Latin/numbers. null = no RTL letter. */
function lineRtl(chars) {
  let r = 0, first = null, last = null;
  for (const x of chars) {
    const k = charClass(x.c);
    if (k === "R") r++;
    if (k !== "N") { if (first === null) first = k; last = k; }
  }
  return r ? !(first === "L" && last === "L") : null;
}

/** Bracket pairs count as the same character when comparing what is drawn (a producer may store the mirrored or the plain one). */
const SAME_BRACKET = { ")": "(", "]": "[", "}": "{", ">": "<", "»": "«" };
/**
 * How many characters of `logical`, once the standard bidi rules draw them, are NOT where the page has them (-1 = cannot tell).
 * Combining marks are left out (their place on the page is only approximate); equal characters are interchangeable.
 */
function misplaced(chars, logical, loose = true, base = null) {
  if (logical.length !== chars.length) return -1;
  const { order, mirrored } = reorder(logical.map((x) => x.c).join(""), base || textDir(logical));
  if (order.length !== logical.length) return -1;
  const norm = (c) => (loose ? SAME_BRACKET[c] || c : c);
  const drawn = [];
  for (const i of order) { const c = mirrored[i] ? (MIRROR[logical[i].c] || logical[i].c) : logical[i].c; if (!isMarkChar(c)) drawn.push(norm(c)); }
  const page = chars.filter((x) => !isMarkChar(x.c)).map((x) => norm(x.c));
  let bad = Math.abs(drawn.length - page.length);
  for (let i = 0; i < Math.min(drawn.length, page.length); i++) if (drawn[i] !== page[i]) bad++;
  return bad;
}

/**
 * Visual line → logical text. The result is checked by running the standard bidi rules forward: the text must draw exactly
 * the line that is on the page. Today's reading is kept whenever it passes (or when nothing better is found).
 */
function visualToLogical(chars) {
  chars.forEach((x, i) => { x._k = i; });
  const a = visualToLogicalOld(chars);
  if (misplaced(chars, a) <= 0) return a;
  // other readings of the same line, tried in this order; the first one the bidi rules draw exactly like the page wins
  const tries = [
    () => ({ r: visualToLogicalOld(chars, true), loose: true }),
    () => ({ r: visualToLogicalOld(chars, false), loose: true }),
    () => ({ r: searchNumberOrder(chars, true), loose: false }),
    () => { const r = searchNumberOrder(chars, false); return { r: r && bracketsBalanced(r) ? r : null, loose: true }; },
    () => ({ r: flipNumberSpans(chars, a), loose: true }),
    () => ({ r: flipNumberSpans(chars, visualToLogicalOld(chars, true)), loose: true }),
    () => ({ r: flipNumberSpans(chars, visualToLogicalOld(chars, false)), loose: true }),
  ];
  const cands = [];
  for (const t of tries) {
    const { r, loose } = t();
    if (r && misplaced(chars, r, loose) === 0) return r;
    if (r) cands.push({ r, loose });
  }
  // Nothing is drawn like the page with the direction the text's first letter gives. The paragraph itself may run the other way
  // (a line that starts with Latin letters inside an Arabic paragraph, e.g. "W1: كتلة…"): if the opposite direction draws the
  // line exactly like the page, the reading is kept and that direction is recorded on it (the editor and writer then use it).
  // Only toward right-to-left: reading a line as left-to-right text that starts with an Arabic word would just give the page's
  // visual order back (reversed words), which is useless for search and copy.
  const opp = "rtl";
  for (const { r, loose } of [{ r: a, loose: true }, ...cands]) {
    if (textDir(r) === "rtl") continue;   // already tried with its own direction (right-to-left)
    if (misplaced(chars, r, loose, opp) === 0) { r.dir = opp; return r; }
  }
  return a;
}

/** A left-to-right chunk as pieces: digit groups (a single . , : / between digits belongs to the number), Latin words (with what sits
 *  between two letters) and whatever else lies between them. */
const NUM_SEP = new Set([".", ",", ":", "/", "٫", "٬"]);
const isDigit = (c) => /\p{N}/u.test(c);
const isLatinLetter = (c) => /\p{L}/u.test(c) && charClass(c) === "L";
function chunkPieces(run) {
  const out = [];
  let i = 0;
  while (i < run.length) {
    const c = run[i].c;
    let j = i;
    if (isDigit(c)) {
      while (j + 1 < run.length) {
        if (isDigit(run[j + 1].c)) { j++; continue; }
        if (NUM_SEP.has(run[j + 1].c) && j + 2 < run.length && isDigit(run[j + 2].c)) { j += 2; continue; }
        break;
      }
      out.push({ k: "d", ch: run.slice(i, j + 1) });
    } else if (isLatinLetter(c)) {
      while (j + 1 < run.length) {
        const n = run[j + 1].c;
        if (isLatinLetter(n) || isDigit(n)) { j++; continue; }
        let k = j + 1;
        while (k < run.length && !isLatinLetter(run[k].c) && !isDigit(run[k].c)) k++;
        if (k < run.length && k > j + 1 && isLatinLetter(run[k].c)) { j = k; continue; }
        break;
      }
      out.push({ k: "u", ch: run.slice(i, j + 1) });
    } else {
      while (j + 1 < run.length && !isDigit(run[j + 1].c) && !isLatinLetter(run[j + 1].c)) j++;
      out.push({ k: "n", ch: run.slice(i, j + 1) });
    }
    i = j + 1;
  }
  return out;
}

/**
 * Same reading as visualToLogicalM for a right-to-left line, except that a left-to-right chunk (numbers, Latin words, and what
 * separates them) may be written in the opposite order of its pieces. That is how the bidi rules draw such a chunk after Arabic:
 * the pieces run right-to-left, each piece itself left-to-right (2-4-2020 is drawn 2020-4-2). Each chunk is tried both ways and
 * the result is kept only when the standard bidi rules draw the whole line exactly as the page shows it.
 */
function searchNumberOrder(chars, mirror) {
  const rev = chars.slice().reverse();
  const cls = rev.map((x) => charClass(x.c));
  const plan = [];     // {one} | {run:[chars in page order], pieces}
  let i = 0;
  while (i < rev.length) {
    if (cls[i] !== "L") { plan.push({ one: rev[i] }); i++; continue; }
    let j = i;
    while (j + 1 < rev.length) {
      if (cls[j + 1] === "L") { j++; continue; }
      if (cls[j + 1] === "N") {
        let k = j + 1;
        while (k < rev.length && cls[k] === "N") k++;
        // like the bidi rules: whatever neutral sits between two left-to-right characters belongs to the same left-to-right run
        if (k < rev.length && cls[k] === "L") { j = k; continue; }
      }
      break;
    }
    let a = i, b = j;
    if (a > 0 && ET.has(rev[a - 1].c) && plan.length && plan[plan.length - 1].one === rev[a - 1]) { a--; plan.pop(); }
    if (b + 1 < rev.length && ET.has(rev[b + 1].c)) b++;
    const run = rev.slice(a, b + 1).reverse();
    const pieces = chunkPieces(run);
    // a sign stuck to a number (95%, ±2) is written before or after it: the order of that pair is flippable too
    plan.push({ run, pieces, flippable: pieces.filter((p) => p.k !== "n").length > 1 });
    i = b + 1;
  }
  const flipChars = (p) => (p.k !== "n" ? p.ch : p.ch.slice().reverse().map((x) => { const m = mirror ? MIRROR[x.c] : null; return m ? { c: m, src: x.src, _k: x._k } : x; }));
  const build = (flips) => {
    const out = [];
    plan.forEach((p, n) => {
      if (p.one) { const m = mirror ? MIRROR[p.one.c] : null; out.push(m ? { c: m, src: p.one.src, _k: p.one._k } : p.one); }
      else if (flips.has(n)) for (const q of p.pieces.slice().reverse()) out.push(...flipChars(q));
      else out.push(...p.run);
    });
    return out;
  };
  const flips = new Set();
  let cur = build(flips), score = misplaced(chars, cur, !mirror);
  if (score === 0) return cur;
  if (score < 0) return null;
  const all = new Set(); plan.forEach((p, n) => { if (p.flippable) all.add(n); });
  if (!all.size) return null;
  const tryAll = build(all);
  if (misplaced(chars, tryAll, !mirror) === 0) return tryAll;
  for (let pass = 0; pass < 2 && score > 0; pass++) {
    let moved = false;
    plan.forEach((p, n) => {
      if (!p.flippable || score <= 0) return;
      const t = new Set(flips); if (t.has(n)) t.delete(n); else t.add(n);
      const c = build(t), sc = misplaced(chars, c, !mirror);
      if (sc >= 0 && sc < score) { flips.clear(); t.forEach((v) => flips.add(v)); cur = c; score = sc; moved = true; }
    });
    if (!moved) break;
  }
  return flips.size ? cur : null;
}

/**
 * Takes a reading (logical order) and tries to rewrite the stretches that hold only numbers and what separates them
 * (2020-4-2): written in the opposite order of their pieces, the bidi rules draw them the other way round. A stretch is changed
 * only if the whole line then draws exactly like the page.
 */
function flipNumberSpans(chars, base) {
  const spans = [];
  let i = 0;
  while (i < base.length) {
    if (!isDigit(base[i].c)) { i++; continue; }
    let j = i, last = i;
    while (j + 1 < base.length) {
      const n = base[j + 1].c;
      if (isDigit(n)) { j++; last = j; continue; }
      if (charClass(n) === "N") { j++; continue; }
      break;
    }
    const span = base.slice(i, last + 1);
    const pieces = chunkPieces(span);
    if (pieces.filter((p) => p.k === "d").length > 1) spans.push({ from: i, to: last, pieces });
    i = last + 1;
  }
  if (!spans.length) return null;
  const build = (flips) => {
    const out = [];
    let pos = 0;
    spans.forEach((sp, n) => {
      out.push(...base.slice(pos, sp.from));
      if (flips.has(n)) {
        for (const q of sp.pieces.slice().reverse()) {
          if (q.k !== "n") out.push(...q.ch);
          else out.push(...q.ch.slice().reverse().map((x) => { const m = MIRROR[x.c]; return m ? { c: m, src: x.src, _k: x._k } : x; }));
        }
      } else out.push(...base.slice(sp.from, sp.to + 1));
      pos = sp.to + 1;
    });
    out.push(...base.slice(pos));
    return out;
  };
  const flips = new Set();
  let cur = base, score = misplaced(chars, cur, true);
  if (score <= 0) return null;
  for (let pass = 0; pass < 2 && score > 0; pass++) {
    let moved = false;
    spans.forEach((sp, n) => {
      if (score <= 0) return;
      const t = new Set(flips); if (t.has(n)) t.delete(n); else t.add(n);
      const c = build(t), sc = misplaced(chars, c, true);
      if (sc >= 0 && sc < score) { flips.clear(); t.forEach((v) => flips.add(v)); cur = c; score = sc; moved = true; }
    });
    if (!moved) break;
  }
  return score === 0 ? cur : null;
}

function visualToLogicalM(chars, mirror, force) {
  let r = 0, first = null, last = null;
  for (const x of chars) {
    const k = charClass(x.c);
    if (k === "R") r++;
    if (k !== "N") { if (first === null) first = k; last = k; }
  }
  if (!r) return chars;                       // pure LTR line: already logical
  // LTR only when the line starts AND ends (visually) with Latin/numbers
  const rtlPara = force === undefined ? !(first === "L" && last === "L") : force;
  if (rtlPara) {
    const rev = chars.slice().reverse();
    const cls = rev.map((x) => charClass(x.c));
    const out = [];
    let i = 0;
    while (i < rev.length) {
      if (cls[i] !== "L") {
        const m = mirror ? MIRROR[rev[i].c] : null;
        out.push(m ? { c: m, src: rev[i].src, _k: rev[i]._k } : rev[i]);
        i++; continue;
      }
      // LTR run: L chars plus neutrals that sit between L chars (e.g. "PDF Studio", "2026/12/11")
      let j = i;
      while (j + 1 < rev.length) {
        if (cls[j + 1] === "L") { j++; continue; }
        if (cls[j + 1] === "N") {
          let k = j + 1;
          while (k < rev.length && cls[k] === "N") k++;
          const between = rev.slice(j + 1, k).every((x) => x.c === " " || CS.has(x.c) || ET.has(x.c));
          if (k < rev.length && cls[k] === "L" && between) { j = k; continue; }
        }
        break;
      }
      // number terminators stuck to the run (35% / %35)
      let a = i, b = j;
      if (a > 0 && ET.has(rev[a - 1].c)) a--;
      if (b + 1 < rev.length && ET.has(rev[b + 1].c)) b++;
      // the chars before i that we pulled in were already pushed — undo that
      if (a < i) out.pop();
      const run = rev.slice(a, b + 1).reverse();
      // a percent/degree sign written before the number goes after it (35%, not %35)
      if (run.length > 1 && ET.has(run[0].c) && /\p{N}/u.test(run[1].c)) run.push(run.shift());
      out.push(...run);
      i = b + 1;
    }
    return out;
  }
  // LTR line with embedded Arabic: reverse each Arabic run (with spaces inside it)
  const cls = chars.map((x) => charClass(x.c));
  const out = [];
  let i = 0;
  while (i < chars.length) {
    if (cls[i] !== "R") { out.push(chars[i]); i++; continue; }
    let j = i;
    while (j + 1 < chars.length) {
      if (cls[j + 1] === "R") { j++; continue; }
      if (cls[j + 1] === "N") {
        let k = j + 1;
        while (k < chars.length && cls[k] === "N") k++;
        if (k < chars.length && cls[k] === "R") { j = k; continue; }
      }
      break;
    }
    out.push(...chars.slice(i, j + 1).reverse());
    i = j + 1;
  }
  return out;
}

/**
 * Build the logical text model of a page.
 * items: pdf.js text items (only those with a `str`), in text-layer order.
 * Returns { text, src } — src[i] = [itemIndex, offsetInItem] or null (inserted space / newline),
 * plus `lines` for copy.
 */
/** Some producers store the word space as a control character (e.g. U+0003): it is a space. */
const CTRL_T = /[\u0000-\u0008\u000b-\u001f\u007f]/, CTRL_G = /[\u0000-\u0008\u000b-\u001f\u007f]/g;
export function cleanItems(items) {
  for (const it of items) if (it.str && CTRL_T.test(it.str)) it.str = it.str.replace(CTRL_G, " ");
}

// Where does a word end? Three sources, most reliable first:
//  1. the file itself wrote a space between the two items (even a squeezed, almost zero-width one):
//     then any clearly positive gap is a word boundary (only measuring noise is below NOISE);
//  2. otherwise the line's own gaps decide: letters of one word touch (gaps near 0), words are apart —
//     when the two groups are clearly separate the limit lies between them, so a tight or a loose line sets its own limit;
//  3. otherwise fixed fractions of the font size.
const NOISE = 0.04;
function lineGapNeed(L) {
  const gl = L.glyphs.filter((g) => g.it.str.trim() && !/^\s*\p{M}+\s*$/u.test(g.it.str));
  const gaps = [];
  let end = null;
  for (const g of gl) {
    if (end !== null) gaps.push((g.x - end) / L.h);
    end = end === null ? g.x + g.w : Math.max(end, g.x + g.w);
  }
  if (gaps.length < 4) return null;
  gaps.sort((a, b) => a - b);
  let k = -1;
  while (k + 1 < gaps.length && gaps[k + 1] <= 0.07) k++;
  if (k < 1 || k + 1 >= gaps.length) return null;       // no letter-joins group, or no word group
  const diff = gaps[k + 1] - gaps[k];
  if (diff < 0.04) return null;
  return Math.max(NOISE, Math.max(0, gaps[k]) + diff / 2);
}

export function buildModel(items) {
  EV = { t: 0, f: 0, lone: 0 }; STYLE = null;
  let res;
  try {
    res = buildModelOnce(items);
    const ev = EV; EV = null;
    // the page stores brackets as typed (Word, InDesign): read it again with that style for the brackets no reading can pair up
    if (ev.lone && ev.f > ev.t) { STYLE = "typed"; res = buildModelOnce(items); }
  } finally { EV = null; STYLE = null; }
  return res;
}
function buildModelOnce(items) {
  cleanItems(items);
  const glyphs = [];
  items.forEach((it, idx) => {
    if (!it.str) return;
    const [a, b, c, d, e, f] = it.transform;
    const angle = Math.round(Math.atan2(b, a) * 180 / Math.PI);
    const h = Math.hypot(c, d) || it.height || 10;
    glyphs.push({ idx, it, x: e, y: f, w: it.width || 0, h, angle });
  });

  // group into lines (same angle, close baselines)
  const lines = [];
  const sorted = glyphs.slice().sort((p, q) => p.angle - q.angle || q.y - p.y || p.x - q.x);
  for (const g of sorted) {
    let line = null;
    for (let k = lines.length - 1; k >= 0 && k >= lines.length - 3; k--) {
      const L = lines[k];
      if (L.angle === g.angle && Math.abs(L.y - g.y) < Math.max(2, Math.min(L.h, g.h) * 0.5)) { line = L; break; }
    }
    if (!line) { line = { angle: g.angle, y: g.y, h: g.h, glyphs: [] }; lines.push(line); }
    line.glyphs.push(g);
  }

  // Cells and list markers. The file's own tags say it first (table cell, list label / list body); without tags the
  // borders drawn on the page say it; without those a very wide gap or a bullet followed by a wide gap does.
  {
    const MARK = /^\s*(?:[•◦▪▫■□●○◆◇▶►‣⁃·*]|[-–—]|\(?\d{1,3}\s*[.)\-–]|\(?[A-Za-z]\s*[.)]|\(?[ivxIVX]{1,4}\s*[.)]|[\uF000-\uF0FF])\s*$/;
    const LEADER = /^[\s.…_\-–·]+$/;
    const splitAt = (L, parts) => {
      const at = lines.indexOf(L);
      lines.splice(at, 1, ...parts.map((p) => ({ angle: L.angle, y: L.y, h: L.h, glyphs: p })));
    };
    for (const L of lines.slice()) {
      if (L.angle !== 0 || L.glyphs.length < 2) continue;
      const gs = L.glyphs.slice().sort((p, q) => p.x - q.x);
      const tagged = gs.filter((g) => g.it._grp);
      if (tagged.length) {
        const groups = new Map();
        for (const g of tagged) (groups.get(g.it._grp) || groups.set(g.it._grp, []).get(g.it._grp)).push(g);
        if (groups.size > 1) {
          const ext = [...groups.values()].map((a) => ({ a, x0: Math.min(...a.map((g) => g.x)), x1: Math.max(...a.map((g) => g.x + g.w)) }));
          for (const g of gs) {
            if (g.it._grp) continue;       // spaces and marks join the nearest part
            const c = g.x + g.w / 2;
            let best = null, bd = Infinity;
            for (const e of ext) { const d = c < e.x0 ? e.x0 - c : c > e.x1 ? c - e.x1 : 0; if (d < bd) { bd = d; best = e; } }
            best.a.push(g);
          }
          ext.sort((p, q) => p.x0 - q.x0);
          // a dash / bracket / full stop that the file put in the text but that belongs to the number or letter next to it ("1" + "- text")
          const TAIL = /^[-–—)\]\.:،]$/;
          // right-to-left: a closing bracket typed after the number is drawn mirrored, and fonts that name glyphs by their shape give it as "("
          const TAIL_R = /^[(\[]$/;
          const isLbl = (e) => (e.a.find((g) => g.it._grp)?.it._grp || "")[0] === "m";
          for (let i = 0; i < ext.length - 1; i++) {
            for (const [lab, body, rightSide] of [[ext[i], ext[i + 1], false], [ext[i + 1], ext[i], true]]) {
              if (!isLbl(lab) || isLbl(body)) continue;
              for (;;) {
                const vis = body.a.filter((g) => g.it.str.trim());
                const g = rightSide ? vis.reduce((m, q) => (m && m.x + m.w > q.x + q.w ? m : q), null) : vis.reduce((m, q) => (m && m.x < q.x ? m : q), null);
                if (!g || !(TAIL.test(g.it.str.trim()) || (rightSide && TAIL_R.test(g.it.str.trim()))) || vis.length < 2) break;
                if (Math.abs(rightSide ? (Math.min(...lab.a.map((q) => q.x)) - (g.x + g.w)) : (g.x - Math.max(...lab.a.map((q) => q.x + q.w)))) > g.h * 1.2) break;
                body.a.splice(body.a.indexOf(g), 1); lab.a.push(g);
              }
            }
          }
          // the blank gap between the label and its text stays with the label
          for (let i = 0; i < ext.length - 1; i++) {
            for (const [lab, body, rightSide] of [[ext[i], ext[i + 1], false], [ext[i + 1], ext[i], true]]) {
              if (!isLbl(lab) || isLbl(body)) continue;
              for (;;) {
                const g = body.a.reduce((m, q) => (m && (rightSide ? m.x + m.w >= q.x + q.w : m.x <= q.x) ? m : q), null);
                if (!g || g.it.str.trim() || body.a.length < 2) break;
                body.a.splice(body.a.indexOf(g), 1); lab.a.push(g);
              }
            }
          }
          splitAt(L, ext.map((e) => e.a));
        }
        continue;
      }
      const vis = gs.filter((g) => g.it.str.trim());
      if (vis.length < 2) continue;
      if (vis.every((g) => [...g.it.str.trim()].length <= 2 && g.w < g.h * 0.6)) continue;   // loose letters/marks of one word: never cells
      const cuts = new Set();     // index in gs where a new part starts
      const idxOf = new Map(gs.map((g, i) => [g, i]));
      for (let k = 1; k < vis.length; k++) {
        const prevEnd = Math.max(...vis.slice(0, k).map((q) => q.x + q.w));
        const g = vis[k];
        if (g.x < prevEnd - 0.5) continue;
        const gap = g.x - prevEnd;
        const before = vis[k - 1];
        let cut = false;
        // a drawn border between the two items, crossing the line
        if (items.vlines) cut = items.vlines.some((v) => v.x >= prevEnd - 0.5 && v.x <= g.x + 0.5 && L.y >= v.y0 - 1 && L.y <= v.y1 + 1);
        // a bullet or number followed by a clearly wider gap than a space
        if (!cut && gap >= g.h * 0.55 && k === 1 && MARK.test(vis[0].it.str)) cut = true;
        if (!cut && k === vis.length - 1 && gap >= g.h * 0.55 && MARK.test(g.it.str) && /\p{Script=Arabic}/u.test(before.it.str)) cut = true;
        // two blocks of text far apart on one line (columns)
        if (!cut && gap >= g.h * 1.2 && !LEADER.test(g.it.str) && !LEADER.test(before.it.str)) cut = true;
        if (cut) cuts.add(idxOf.get(g));
      }
      if (!cuts.size) continue;
      const parts = [];
      let cur = [];
      gs.forEach((g, i) => { if (cuts.has(i) && cur.length) { parts.push(cur); cur = []; } cur.push(g); });
      parts.push(cur);
      splitAt(L, parts);
    }
  }

  // Table columns: when text starts at the same x in several rows (and something else sits to its left in that row),
  // that x is a column edge. The cells are separate lines even if the gap is short (a long number next to its title).
  {
    const starts = new Map();   // rounded x -> Set of lines that have a non-first glyph starting there
    for (const L of lines) {
      if (L.angle !== 0 || L.glyphs.length < 2) continue;
      const gs = L.glyphs.slice().sort((p, q) => p.x - q.x);
      for (let k = 1; k < gs.length; k++) {
        const g = gs[k];
        if (!g.it.str.trim() || /^[\s.,:;)\]]+$/.test(g.it.str)) continue;
        const before = gs.slice(0, k).filter((q) => q.it.str.trim());
        if (!before.length || before.some((q) => q.x + q.w > g.x + 0.5)) continue;   // overlapping: not a cell edge
        if (g.x - Math.max(...before.map((q) => q.x + q.w)) < g.h * 0.45) continue;   // an ordinary word gap, not a cell gap
        const key = Math.round(g.x);
        (starts.get(key) || starts.set(key, new Set()).get(key)).add(L);
      }
    }
    const edges = [...starts].filter(([, set]) => set.size >= 3).map(([k]) => k);
    if (edges.length) {
      for (const L of lines.slice()) {
        if (L.angle !== 0 || L.glyphs.length < 2) continue;
        const gs = L.glyphs.slice().sort((p, q) => p.x - q.x);
        const cuts = [];
        for (let k = 1; k < gs.length; k++) {
          const prevEnd = Math.max(...gs.slice(0, k).filter((q) => q.it.str.trim()).map((q) => q.x + q.w), -Infinity);
          if (gs[k].it.str.trim() && !/^[\s.,:;)\]]+$/.test(gs[k].it.str) && edges.includes(Math.round(gs[k].x)) && prevEnd <= gs[k].x + 0.5 && gs[k].x - prevEnd >= gs[k].h * 0.45) cuts.push(k);
        }
        if (!cuts.length) continue;
        const parts = [];
        let from = 0;
        for (const c of [...cuts, gs.length]) { parts.push(gs.slice(from, c)); from = c; }
        const idx = lines.indexOf(L);
        const made = parts.map((p) => ({ angle: L.angle, y: L.y, h: L.h, glyphs: p }));
        lines.splice(idx, 1, ...made);
      }
    }
  }

  // Word draws some Arabic letters raised or lowered (joins done by vertical offsets): such a letter is a lone,
  // narrow item whose baseline is far from the line. Put it back into the line it hangs from.
  // Only Arabic LETTERS can be such floaters (never digits, dashes or Latin, which need their spaces).
  const narrow = (g) => { const st = g.it.str.trim(); return [...st].length <= 2 && g.w < g.h * 0.6 && /^\p{L}+$/u.test(st) && /\p{Script=Arabic}/u.test(st); };
  for (const L of lines.slice()) {
    if (L.glyphs.length > 2 || !L.glyphs.every(narrow) || L.angle !== 0) continue;
    let best = null, bd = Infinity;
    for (const M of lines) {
      if (M === L || M.angle !== 0 || M.glyphs.length < 3) continue;
      const dy = Math.abs(M.y - L.y);
      if (dy >= L.h * 0.95 || dy >= bd) continue;
      const x0 = Math.min(...M.glyphs.map((g) => g.x)) - 2, x1 = Math.max(...M.glyphs.map((g) => g.x + g.w)) + 2;
      if (L.glyphs.every((g) => g.x >= x0 && g.x <= x1)) { best = M; bd = dy; }
    }
    if (best) { best.glyphs.push(...L.glyphs); lines.splice(lines.indexOf(L), 1); }
  }

  let text = "";
  const src = [];
  const outLines = [];
  for (const L of lines) {
    // left to right by right edge (a zero-width letter sits at the edge of the word it joins; the wider item is further left)
    if (L.angle === 0) L.glyphs.sort((p, q) => (p.x + p.w) - (q.x + q.w) || q.w - p.w || p.idx - q.idx);
    else L.glyphs.sort((p, q) => p.idx - q.idx);
    // visual char sequence for the line
    const vis = [];
    const bases = [];   // [entry, x0, x1] of real letters, for attaching marks
    const marks = [];
    let prevEnd = null, prevFloater = false, blank = false, prevK = -1;
    const adapt = L.angle === 0 ? lineGapNeed(L) : null;
    for (const g of L.glyphs) {
      const s = g.it.str;
      // a squeezed space item: not a character of its own, but the file says "a word ends here" (see NOISE above)
      if (/^\s+$/.test(s) && g.w < L.h * 0.15) { blank = true; continue; }
      // a blank item that stretches across a whole gap is pdf.js bridging a jump: the gap check below adds the space
      if (/^\s+$/.test(s) && g.w > L.h * 0.6) continue;
      // diacritics (shadda, tanween, damma…) drawn as their own glyph: attach to their letter later
      // (pdf.js sometimes glues a space to the mark: " ً")
      if (L.angle === 0 && /^\s*\p{M}+\s*$/u.test(s)) { g.markStr = s; marks.push(g); continue; }
      // a floater is a narrow letter drawn off the baseline; one sitting on the baseline is an ordinary letter of its word (ة، ل، ا…)
      const gi = L.glyphs.indexOf(g), pg = L.glyphs[gi - 1], ng = L.glyphs[gi + 1];
      const touches = (a, b2) => a && b2 && /\S/.test(a.it.str) && Math.abs(Math.max(a.x, b2.x) - Math.min(a.x + a.w, b2.x + b2.w)) < g.h * 0.06;
      const floater = narrow(g) && (Math.abs(g.y - L.y) > L.h * 0.12 || !(touches(pg, g) || touches(g, ng)));
      // a multi-character RTL item is already in logical order inside pdf.js → make it visual
      const chars = [...s].map((c, off) => ({ c, src: [g.idx, off], marks: null })).filter((o) => o.c !== "\u200b");
      // a mark that sits right after a space belongs to the letter BEFORE the space (pdf.js places zero-width marks by position)
      if (L.angle === 0 && chars.length > 2) {
        for (let i = 2; i < chars.length; i++) {
          if (isMarkChar(chars[i].c) && chars[i - 1].c.trim() === "" && chars[i - 2].c.trim() !== "" && !isMarkChar(chars[i - 2].c)) {
            let j = i;
            while (j + 1 < chars.length && isMarkChar(chars[j + 1].c)) j++;
            const run = chars.splice(i, j - i + 1);
            chars.splice(i - 1, 0, ...run);
            const sp = i - 1 + run.length;   // the space we jumped over is now here; a second space right after it is a duplicate
            if (sp + 1 < chars.length && chars[sp + 1].c.trim() === "") chars.splice(sp + 1, 1);
            i = j;
          }
        }
      }
      if (g.it.dir === "rtl" && chars.length > 1 && !/^[\p{N}\s]+$/u.test(s)) {
        // the item text is logical; the page shows it in the order the file draws it. When the drawn order is known (pageinfo)
        // and the standard bidi order reproduces it exactly, use that: numbers and Latin words inside the item keep their own
        // direction. Otherwise fall back to reversing the whole item.
        const vo = drawnOrder(chars, g.it._drawn);
        if (vo) chars.splice(0, chars.length, ...vo); else chars.reverse();
      }
      if (L.angle === 0 && prevEnd !== null) {
        const gap = g.x - prevEnd;
        const last = vis[vis.length - 1];
        const first = chars[0];   // the char drawn first (leftmost) – after reversing, not the string's first char
        const arPair = last && first && /\p{Script=Arabic}/u.test(last.c) && /\p{Script=Arabic}/u.test(first.c);
        // next to a raised/lowered letter the gaps are unreliable, so only a clearly wide gap counts as a space;
        // between two Arabic letters even a small clear gap is a word boundary (letters that join touch each other)
        // an Arabic letter next to a digit: the digit's side gap is as small as a word gap, so the same low limit applies
        const arDigit = last && first && ((/\p{Script=Arabic}/u.test(last.c) && /\p{N}/u.test(first.c)) || (/\p{N}/u.test(last.c) && /\p{Script=Arabic}/u.test(first.c)))
          && !/\p{N}/u.test(/\p{Script=Arabic}/u.test(last.c) ? last.c : first.c);
        let need = floater || prevFloater ? 0.4 : arPair || arDigit ? 0.12 : 0.22;
        // the file itself has a space character here (Word writes them as glyphs): it counts however narrow the gap is
        const fileSp = !!(g.it._sp && g.it._sp.includes(prevK));
        if (fileSp) need = 0.02;
        if (!(floater || prevFloater)) { if (adapt !== null && arPair) need = Math.min(need, adapt); if (blank) need = Math.min(need, NOISE); }
        if (gap > g.h * need && last && last.c !== " " && first && first.c !== " ") {
          // marks that end the previous item belong to the letter that follows them on the page (pdf.js moves a mark into the neighbouring item): the space goes before them
          let j = vis.length;
          while (j > 0 && isMarkChar(vis[j - 1].c)) j--;
          if (j > 0) { if (vis[j - 1].c !== " ") vis.splice(j, 0, { c: " ", src: null, fsp: fileSp }); }
          else vis.push({ c: " ", src: null, fsp: fileSp });
        }
      }
      vis.push(...chars);
      blank = false;
      if (chars.length === 1 && chars[0].c !== " ") bases.push([chars[0], g.x, g.x + g.w, g.idx]);
      // pdf.js adds blank "space" items that can stretch over a whole gap: they must not hide real gaps
      if (s.trim()) prevEnd = prevEnd === null ? g.x + g.w : Math.max(prevEnd, g.x + g.w);
      prevFloater = floater; prevK = g.it._k ?? -2;
    }
    {
      // a file space next to a space that is already there (an invisible symbol sits between them) must not double up
      const hid = (v) => /^[\p{Co}\p{Cf}]$/u.test(v.c);
      for (let i = vis.length - 1; i > 0; i--) {
        if (!vis[i].fsp || hid(vis[i])) continue;
        let j = i - 1; while (j >= 0 && hid(vis[j])) j--;
        let k = i + 1; while (k < vis.length && hid(vis[k])) k++;
        if ((j >= 0 && vis[j].c === " ") || (k < vis.length && vis[k].c === " ")) vis.splice(i, 1);
      }
    }
    for (const m of marks) {
      const cx = m.x + Math.max(m.w, 0.01) / 2;
      let best = null, bd = Infinity;
      // Shaping engines write an Arabic mark just BEFORE its letter in drawing order,
      // so the first Arabic letter that follows the mark in the stream owns it.
      for (const [e, x0, x1, idx] of bases) {
        if (idx > m.idx && idx <= m.idx + 3 && charClass(e.c) === "R" && Math.abs(x0 - m.x) < m.h * 1.5) {
          if (!best || idx < best[1]) best = [e, idx];
        }
      }
      if (best) { (best[0].marks ||= []).push(...[...m.markStr].map((c, off) => ({ c, src: [m.idx, off] })).filter((x) => x.c.trim())); continue; }
      best = null;
      for (const [e, x0, x1] of bases) {
        const d = cx < x0 ? x0 - cx : cx > x1 ? cx - x1 : 0;
        if (d < bd) { bd = d; best = e; }
      }
      const mc = [...m.markStr].map((c, off) => ({ c, src: [m.idx, off] })).filter((x) => x.c.trim());
      if (best && bd < m.h) (best.marks ||= []).push(...mc);
      else if (vis.length && L.angle === 0 && L.glyphs.some((g) => !g.markStr && g.it.str.trim())) {
        // no single-letter glyph is under the mark (the line is one long item): put it at the line end it sits at.
        // visual left end = logical last letter; visual right end = logical first letter
        const xs = L.glyphs.filter((g) => !g.markStr && g.it.str.trim());
        const lo = Math.min(...xs.map((g) => g.x)), hi = Math.max(...xs.map((g) => g.x + g.w));
        if (cx < lo + L.h * 0.6) vis.unshift(...mc);
        else if (cx > hi - L.h * 0.6) vis.splice(vis.length - 1, 0, ...mc);
        else vis.push(...mc);
      } else vis.push(...mc);
    }
    const logical = L.angle === 0 ? visualToLogical(vis) : vis;
    const start = text.length;
    const emit = (ch) => {
      // presentation forms → normal letters (لا ligature becomes two letters)
      let n = ch.c.normalize("NFKC");
      // Arabic mark ligatures (shadda+fatha…) decompose to " َّ": the leading space is not a real space
      if (n.length > 1 && /^\s\p{M}+$/u.test(n)) n = n.slice(1);
      for (const nc of n) { text += nc; src.push(ch.src); }
    };
    for (const ch of logical) {
      emit(ch);
      if (ch.marks) ch.marks.forEach(emit);
    }
    // collapse double spaces created by gap detection
    outLines.push({ start, end: text.length, idxs: L.glyphs.map((g) => g.idx), angle: L.angle, y: L.y, h: L.h, dir: logical.dir || null });
    text += "\n"; src.push(null);
  }
  return { text, src, lines: outLines };
}

/** Text of the model restricted to a set of item indices (for copy). */
export function textForItems(model, selected) {
  const parts = [];
  const isMap = selected instanceof Map;
  const inSel = (sr) => selected.has(sr[0]) && (!isMap || (sr[1] >= selected.get(sr[0])[0] && sr[1] < selected.get(sr[0])[1]));
  for (const ln of model.lines) {
    let s = "", any = false;
    for (let i = ln.start; i < ln.end; i++) {
      const sr = model.src[i];
      if (sr === null) { if (any) s += model.text[i]; continue; }
      if (inSel(sr)) { s += model.text[i]; any = true; }
      else if (any) s += "\u0000"; // gap marker
    }
    s = s.replace(/\u0000+/g, " ");
    s = s.replace(/ +/g, " ").trim();
    if (any && s) parts.push(s);
  }
  return parts.join("\n");
}
