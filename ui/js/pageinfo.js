// PDFStudio — extra facts about a page's text that the plain text list from pdf.js does not carry:
//   1. real SPACE characters (pdf.js drops most of them; Word writes them as glyphs)         → item._sp
//   2. the structure tags Word writes (table cells, list label / list body)                   → item._grp
//   3. vertical cell borders that are drawn on the page                                       → items.vlines
// Every step is optional: when something does not line up, the page simply gets no extra facts and the
// text model falls back to measuring gaps, exactly as before.

const stripRe = /[\s\p{Cf}]+/gu;

/** Number each item and attach what the file knows. `tc` is the page's text content (with marked content). */
export async function enrichItems(page, tc, items, OPS) {
  items.forEach((it, i) => { it._k = i; });
  let ol = null;
  try { ol = await page.getOperatorList(); } catch (_) { /* no operator list: skip spaces and borders */ }
  if (ol) {
    try { markSpaces(items, ol, OPS, page); } catch (_) { /* keep going */ }
    try { items.vlines = verticalLines(ol, OPS); } catch (_) { items.vlines = []; }
  }
  try { await markStructure(page, tc, items); } catch (_) { /* untagged file */ }
}

/** Space glyphs between two neighbouring text items. */
function markSpaces(items, ol, OPS, page) {
  const gs = [];
  let font = null;       // name of the font the next glyphs are drawn with (as the file names it)
  // where every glyph starts, in em of the font size: the gap to the glyph drawn before it (null = another line)
  let x = 0, y = 0, fs = 1, sc = 1, prevEnd = null, prevY = 0, tj = 0;
  for (let k = 0; k < ol.fnArray.length; k++) {
    const fn = ol.fnArray[k], ar = ol.argsArray[k];
    if (fn === OPS.setFont) {
      font = null; fs = +ar[1] || 1;
      try { const id = ar[0]; if (page.commonObjs.has(id)) font = page.commonObjs.get(id)?.name || null; } catch (_) { /* name unknown */ }
      continue;
    }
    if (fn === OPS.beginText) { x = 0; y = 0; sc = 1; continue; }
    if (fn === OPS.setTextMatrix) { const m = ar[0]; if (m) { x = m[4]; y = m[5]; sc = Math.abs(m[0]) || 1; } continue; }
    if (fn === OPS.moveText || fn === OPS.setLeadingMoveText) { x += ar[0] * sc; y += ar[1] * sc; continue; }
    if (fn !== OPS.showText) continue;
    let cx = x, first = true;
    const gapNext = prevEnd !== null && Math.abs(y - prevY) < 0.6 * fs * sc ? (x - prevEnd) / (fs * sc) : null;
    tj = 0;
    for (const g of ar[0]) {
      if (typeof g === "number") { cx -= g / 1000 * fs * sc; tj += g; continue; }
      if (g && g.unicode !== undefined) {
        gs.push({ u: g.unicode.replace(stripRe, ""), sp: !!g.isSpace || /^\s+$/.test(g.unicode), code: g.originalCharCode, font, w: g.width, gap: first ? gapNext : -tj / 1000 });
        first = false; tj = 0; cx += (g.width || 0) / 1000 * fs * sc;
      }
    }
    prevEnd = cx; prevY = y;
  }
  const pairs = [], drawn = [];
  let gp = 0, last = -1, spFlag = false, skipped = 0;
  for (let i = 0; i < items.length; i++) {
    let need = items[i].str.replace(stripRe, "").length;
    if (!need) continue;
    let started = false, seq = "";
    const used = [], every = [];
    while (need > 0) {
      if (gp >= gs.length) return;           // the two lists do not line up: trust nothing on this page
      const g = gs[gp++];
      if (g.sp) { spFlag = true; skipped++; if (started) every.push(g); continue; }
      if (!started) { if (last >= 0 && spFlag) pairs.push([last, i]); spFlag = false; started = true; }
      need -= g.u.length;
      seq += g.u;
      used.push({ ...g, sb: skipped }); skipped = 0;
      every.push(g);
    }
    if (need < 0) return;
    drawn.push([i, seq, used, every]);
    spFlag = false;
    last = i;
  }
  // the characters of every item in the order the file DRAWS them (left to right) — used to read mixed Arabic/number items exactly
  for (const [i, seq, used, every] of drawn) { items[i]._drawn = seq; items[i]._gl = used; items[i]._gx = every; dropFalseSpaces(items[i], used); }
  for (const [a, b] of pairs) {
    (items[a]._sp ||= []).push(items[b]._k);
    (items[b]._sp ||= []).push(items[a]._k);
  }
}

/** Table cells and list markers from the structure tree: items of one cell (or one marker / body) share `_grp`. */
async function markStructure(page, tc, items) {
  const tree = await page.getStructTree();
  if (!tree) return;
  const groupOf = new Map();    // marked-content id → group
  let n = 0;
  const walk = (node, cell, lbl) => {
    if (!node) return;
    let c = cell, l = lbl;
    if (node.role === "TD" || node.role === "TH") c = "c" + (++n);
    if (node.role === "LI") l = { li: ++n, part: null };
    else if (l && (node.role === "Lbl" || node.role === "LBody")) l = { li: l.li, part: node.role === "Lbl" ? "m" : "b" };
    if (node.type === "content" && node.id) {
      const g = c || (l && l.part ? l.part + l.li : null);
      if (g) groupOf.set(node.id, g);
    }
    for (const ch of node.children || []) walk(ch, c, l);
  };
  walk(tree, null, null);
  if (!groupOf.size) return;
  const stack = [];
  let ii = 0;
  for (const it of tc.items) {
    if (it.type === "beginMarkedContentProps" || it.type === "beginMarkedContent") { stack.push(it.id); continue; }
    if (it.type === "endMarkedContent") { stack.pop(); continue; }
    if (it.str === undefined) continue;
    const item = items[ii++];
    if (!item || item.str !== it.str) return;     // lists do not line up
    for (let s = stack.length - 1; s >= 0; s--) {
      const g = stack[s] && groupOf.get(stack[s]);
      if (g) { item._grp = g; break; }
    }
  }
}

/** Vertical lines drawn on the page (cell borders): [{x, y0, y1}] in page units. */
function verticalLines(ol, OPS) {
  const out = [];
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [];
  const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
  const paint = new Set([OPS.stroke, OPS.closeStroke, OPS.fill, OPS.eoFill, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke].filter((v) => v !== undefined));
  const P = (x, y) => [ctm[0] * x + ctm[2] * y + ctm[4], ctm[1] * x + ctm[3] * y + ctm[5]];
  for (let k = 0; k < ol.fnArray.length; k++) {
    const fn = ol.fnArray[k], args = ol.argsArray[k];
    if (fn === OPS.save) stack.push(ctm);
    else if (fn === OPS.restore) ctm = stack.pop() || ctm;
    else if (fn === OPS.transform) ctm = mul(ctm, args);
    else if (fn === OPS.constructPath && paint.has(args[0])) {
      const d = args[1] && args[1][0];
      if (!d) continue;
      const a = Array.from({ length: Object.keys(d).length }, (_, i) => d[i]);
      const pts = [];       // sub-paths as point lists
      let cur = null;
      for (let i = 0; i < a.length;) {
        const c = a[i];
        if (c === 0) { cur = [P(a[i + 1], a[i + 2])]; pts.push(cur); i += 3; }
        else if (c === 1) { if (cur) cur.push(P(a[i + 1], a[i + 2])); i += 3; }
        else if (c === 2) { if (cur) cur.push(P(a[i + 5], a[i + 6])); i += 7; }
        else if (c === 3) { if (cur) cur.push(P(a[i + 3], a[i + 4])); i += 5; }
        else i += 1;
      }
      for (const sp of pts) {
        // a thin filled rectangle is a line too
        const xs = sp.map((q) => q[0]), ys = sp.map((q) => q[1]);
        const w = Math.max(...xs) - Math.min(...xs), h = Math.max(...ys) - Math.min(...ys);
        if (sp.length >= 4 && w < 2 && h >= 6) out.push({ x: (Math.max(...xs) + Math.min(...xs)) / 2, y0: Math.min(...ys), y1: Math.max(...ys) });
        else if (sp.length === 2 && Math.abs(sp[0][0] - sp[1][0]) < 0.6 && Math.abs(sp[0][1] - sp[1][1]) >= 6) out.push({ x: (sp[0][0] + sp[1][0]) / 2, y0: Math.min(sp[0][1], sp[1][1]), y1: Math.max(sp[0][1], sp[1][1]) });
      }
    }
  }
  return out;
}

/**
 * pdf.js puts a space into the text where a glyph starts away from the end of the one drawn before it. Word draws some
 * Arabic letters as zero-width pieces (a piece is placed ahead, the next letter steps back): the net distance between
 * the two real neighbours is then about zero or negative, the letters touch on the page — and no space glyph is there.
 * Such a space is removed — only for pieces that are letters (marks sit on their letter and say nothing about the gap after it). Only items whose letters can be matched one to one with the drawn glyphs are touched.
 */
function dropFalseSpaces(it, used) {
  const str = it.str;
  if (!str || !/[\u0600-\u06FF]/.test(str) || !/\S\s+\S/.test(str.trim())) return;
  const R = used.slice().reverse();                       // logical order of a right-to-left item
  const logical = str.replace(stripRe, "");
  if (R.map((g) => g.u).join("") !== logical) return;
  if (!R.some((g) => g.w === 0)) return;
  const bounds = [];                                      // character count before each glyph boundary → glyph index
  let n = 0;
  R.forEach((g, j) => { n += g.u.length; bounds[n] = j; });
  const chars = [...str], out = [];
  let seen = 0, drop = false;
  const lead = str.length - str.trimStart().length, end = str.trimEnd().length;
  let pos = 0;
  for (const c of chars) {
    const isSp = /\s/.test(c), inner = pos >= lead && pos < end;
    pos += c.length;
    if (!isSp) { if (!/\p{Cf}/u.test(c)) seen++; out.push(c); continue; }
    if (inner && c === " " && bounds[seen] !== undefined && seen > 0 && seen < n) {
      const j = bounds[seen];                             // boundary between R[j] and R[j+1]
      const a = R[j + 1], b = R[j];                       // a is drawn first, b after it
      if (b.sb === 0 && b.gap !== null && b.gap !== undefined) {
        let net = null;
        if (b.w === 0 && /^\p{L}+$/u.test(b.u)) { const nx = R[j - 1]; if (nx && nx.gap != null && !nx.sb) net = b.gap + nx.gap; }
        else if (a.w === 0 && /^\p{L}+$/u.test(a.u) && a.gap != null) net = a.gap + b.gap;
        if (net !== null && net < 0.15) { drop = true; continue; }
      }
    }
    out.push(c);
  }
  if (drop) it.str = out.join("");
}
