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
  for (let k = 0; k < ol.fnArray.length; k++) {
    if (ol.fnArray[k] === OPS.setFont) {
      font = null;
      try { const id = ol.argsArray[k][0]; if (page.commonObjs.has(id)) font = page.commonObjs.get(id)?.name || null; } catch (_) { /* name unknown */ }
      continue;
    }
    if (ol.fnArray[k] !== OPS.showText) continue;
    for (const g of ol.argsArray[k][0]) {
      if (g && g.unicode !== undefined) gs.push({ u: g.unicode.replace(stripRe, ""), sp: !!g.isSpace || /^\s+$/.test(g.unicode), code: g.originalCharCode, font });
    }
  }
  const pairs = [], drawn = [];
  let gp = 0, last = -1, spFlag = false;
  for (let i = 0; i < items.length; i++) {
    let need = items[i].str.replace(stripRe, "").length;
    if (!need) continue;
    let started = false, seq = "";
    const used = [];
    while (need > 0) {
      if (gp >= gs.length) return;           // the two lists do not line up: trust nothing on this page
      const g = gs[gp++];
      if (g.sp) { spFlag = true; continue; }
      if (!started) { if (last >= 0 && spFlag) pairs.push([last, i]); spFlag = false; started = true; }
      need -= g.u.length;
      seq += g.u;
      used.push(g);
    }
    if (need < 0) return;
    drawn.push([i, seq, used]);
    spFlag = false;
    last = i;
  }
  // the characters of every item in the order the file DRAWS them (left to right) — used to read mixed Arabic/number items exactly
  for (const [i, seq, used] of drawn) { items[i]._drawn = seq; items[i]._gl = used; }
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
