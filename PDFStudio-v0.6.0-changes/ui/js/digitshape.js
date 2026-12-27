// PDFStudio — which DIGIT SHAPE does the page really draw?
//
// Word (and other producers) often store Western digits in the text layer ("4046.856") while the page draws
// Arabic-Indic ones ("٤٠٤٦,٨٥٦"). The embedded font tells the truth: its character table says which glyph is the font's
// ٣ (U+0663), which one is ۳ (U+06F3) and which one is 3 (U+0033). Reading the glyph that is actually drawn gives its shape
// without guessing from the text.
//
// Only Identity-encoded composite (CID) TrueType fonts are read — what Word writes for Arabic text. Anything else
// (simple fonts, other encodings, unreadable fonts) simply gets no answer and behaves as before.
//
// Shape letters: "W" Western, "I" Arabic-Indic (٠١٢…), "P" Persian/extended (۰۱۲…), "S" a glyph the font uses for both
// Arabic-Indic and Persian (the two look the same for that digit).

import { reorder } from "./bidi.js";

/** BaseFont name → Map(glyph id → shape letter), for every readable embedded CID font of the document. */
export async function readDigitFonts(plDoc, PL, fontkit) {
  const out = new Map();
  if (!plDoc || !PL || !fontkit) return out;
  const ctx = plDoc.context, N = PL.PDFName;
  for (const [, obj] of ctx.enumerateIndirectObjects()) {
    try {
      if (!(obj instanceof PL.PDFDict)) continue;
      if (obj.get(N.of("Type"))?.toString() !== "/Font" || obj.get(N.of("Subtype"))?.toString() !== "/Type0") continue;
      if (obj.get(N.of("Encoding"))?.toString() !== "/Identity-H") continue;
      const base = obj.get(N.of("BaseFont"))?.toString().replace(/^\//, "");
      if (!base || out.has(base)) continue;
      const d = ctx.lookup(ctx.lookup(obj.get(N.of("DescendantFonts"))).get(0));
      const map = d.get(N.of("CIDToGIDMap"));
      if (map && map.toString() !== "/Identity") continue;      // a real map: the code is not the glyph id
      const fd = ctx.lookup(d.get(N.of("FontDescriptor")));
      const ff = fd && fd.get(N.of("FontFile2"));
      if (!ff) continue;
      const font = fontkit.create(PL.decodePDFRawStream(ctx.lookup(ff)).decode());
      const gm = new Map();
      const put = (a, b, t) => {
        for (let c = a; c <= b; c++) {
          const id = font.glyphForCodePoint(c).id;
          if (!id) continue;
          const had = gm.get(id);
          gm.set(id, !had || had === t ? t : (had === "W" || t === "W" ? "W" : "S"));
        }
      };
      put(0x30, 0x39, "W"); put(0x660, 0x669, "I"); put(0x6f0, 0x6f9, "P");
      // Arabic percent / decimal / thousands signs (٪ ٫ ٬): drawn in place of % . ,
      // (a font that draws the very same glyph for both has no Arabic sign to speak of: nothing is recorded)
      for (const [cp, t, plain] of [[0x66a, "C", 0x25], [0x66b, "D", 0x2e], [0x66c, "T", 0x2c]]) {
        const id = font.glyphForCodePoint(cp).id;
        if (!id || id === font.glyphForCodePoint(plain).id || gm.has(id)) continue;
        // some fonts (Calibri) draw ٫ and ٬ like an ordinary comma on the baseline, others raise them: the letter is small when the
        // glyph sits low, then a plain comma is what looks like the page
        const bb = font.getGlyph(id).bbox, em = font.unitsPerEm;
        gm.set(id, t !== "C" && bb.minY < 0.15 * em && bb.maxY < 0.45 * em ? t.toLowerCase() : t);
      }
      if (gm.size) out.set(base, gm);
    } catch (_) { /* this font cannot be read: leave it out */ }
  }
  return out;
}

/**
 * For every item of a page that carries glyph info (`_gl`, see pageinfo.js): `item._shape` = array indexed by the character's
 * offset in item.str (code points) holding the shape letter of the digit drawn there, or "" when unknown / not a digit.
 * Items whose drawn glyphs cannot be matched to the text exactly are left without `_shape`.
 */
export function markDigitShapes(items, fonts) {
  for (const it of items) {
    if (it._shape !== undefined || !it._gl || !it._gl.length) continue;
    try { it._shape = shapesOf(it, fonts) || null; } catch (_) { it._shape = null; }
  }
}

function shapesOf(it, fonts) {
  const gl = it._gl;
  if (!gl.some((g) => fonts.has(g.font))) return null;
  const chars = Array.from(it.str);
  // offsets of the non-space characters, in the order the file draws them
  const nonSp = [];
  chars.forEach((c, i) => { if (!/[\s\p{Cf}]/u.test(c)) nonSp.push(i); });
  if (nonSp.length !== gl.length) return null;
  const same = (offs) => offs.every((o, k) => chars[o] === gl[k].u);
  let offs = nonSp;                                             // left-to-right items: drawn in text order
  if (!same(offs)) {
    const ord = reorder(chars.join(""), "rtl").order;           // right-to-left items: drawn in bidi order
    offs = ord.filter((o) => !/[\s\p{Cf}]/u.test(chars[o]));
    if (offs.length !== gl.length || !same(offs)) return null;
  }
  const res = new Array(chars.length).fill("");
  let any = false;
  gl.forEach((g, k) => {
    if (!/^[0-9\u0660-\u0669\u06f0-\u06f9.,%]$/.test(g.u)) return;
    const gm = fonts.get(g.font);
    const s = gm && gm.get(g.code);
    if (!s) return;
    const sep = "CDTdt".includes(s);
    if (sep !== /^[.,%]$/.test(g.u)) return;        // a sign must be drawn by a sign glyph, a digit by a digit glyph
    res[offs[k]] = s; any = true;
  });
  return any ? res : null;
}

/** Shape letters for the characters of a model text (`text`, with `src` = [itemIndex, offset] per char) built from items `g`. */
export function shapesForText(text, src, g) {
  let out = "", any = false;
  for (let i = 0; i < text.length; i++) {
    let c = " ";
    if (/[0-9.,%]/.test(text[i]) && src[i]) {
      const it = g[src[i][0]];
      const s = it && it._shape && it._shape[src[i][1]];
      if (s) { c = s; if (s !== "W") any = true; }
    }
    out += c;
  }
  return any ? out : "";
}

/**
 * Target digit characters for an edited text. `orig`/`shapes` describe the untouched line, `text` is what the user made of it.
 * Digits that survive keep their shape; new digits take the shape of the nearest digit before them (else after, else the line's
 * most common one). Returns an array aligned to the code points of `text`: a replacement character or null.
 * Only Western digits are ever replaced.
 */
export function digitTargets(orig, shapes, text) {
  if (!shapes || !/[IPS]/.test(shapes)) return null;
  const o = Array.from(orig), t = Array.from(text);
  // shapes string is indexed like `orig` in UTF-16 units; digits are BMP, so code point index = unit index for the ASCII range we use
  const sh = Array.from(shapes);
  let pre = 0; while (pre < o.length && pre < t.length && o[pre] === t[pre]) pre++;
  let suf = 0; while (suf < o.length - pre && suf < t.length - pre && o[o.length - 1 - suf] === t[t.length - 1 - suf]) suf++;
  const shapeAt = new Array(t.length).fill("");
  for (let i = 0; i < pre; i++) shapeAt[i] = sh[i] || "";
  for (let k = 1; k <= suf; k++) shapeAt[t.length - k] = sh[o.length - k] || "";
  // the line's dominant letter among the clear ones, shared glyphs decided by it
  const count = { I: 0, P: 0, W: 0 };
  for (const c of sh) if (count[c] !== undefined) count[c]++;
  const lineStyle = count.P > count.I ? "P" : "I";
  const known = (i) => shapeAt[i] !== "";
  const digitIdx = []; t.forEach((c, i) => { if (/[0-9]/.test(c)) digitIdx.push(i); });
  const result = new Array(t.length).fill(null);
  const resolved = new Map();
  for (const i of digitIdx) resolved.set(i, known(i) ? shapeAt[i] : "");      // "" = a new digit, filled below
  // new digits: nearest digit before, then after
  for (let n = 0; n < digitIdx.length; n++) {
    const i = digitIdx[n];
    if (resolved.get(i)) continue;
    let s = "";
    for (let m = n - 1; m >= 0 && !s; m--) { const v = resolved.get(digitIdx[m]); if (v && v !== "S") s = v; }
    for (let m = n + 1; m < digitIdx.length && !s; m++) { const v = resolved.get(digitIdx[m]); if (v && v !== "S") s = v; }
    resolved.set(i, s || lineStyle);
  }
  let any = false;
  const SIGN = { C: "\u066a", D: "\u066b", T: "\u066c", d: ",", t: "," };
  t.forEach((c, i) => { if (/[.,%]/.test(c) && SIGN[shapeAt[i]] && SIGN[shapeAt[i]] !== c) { result[i] = SIGN[shapeAt[i]]; any = true; } });
  for (const i of digitIdx) {
    let s = resolved.get(i);
    if (s === "S") s = lineStyle;
    if (s === "I" || s === "P") { result[i] = String.fromCodePoint((s === "I" ? 0x660 : 0x6f0) + (t[i].charCodeAt(0) - 48)); any = true; }
  }
  return any ? result : null;
}

/** The line as it is drawn: the record's text with its Western digits replaced by the shapes they had on the page. */
export function shownText(e) {
  const m = digitTargets(e.orig, e.digits, e.text);
  return m ? Array.from(e.text).map((c, i) => m[i] || c).join("") : e.text;
}
