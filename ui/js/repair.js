// PDFStudio — repairs the text map (ToUnicode) of Arabic fonts so copy / search / edit see the right letters.
//
// Many Arabic PDFs (Word, PDF24, printers…) use ligature glyphs: one picture for two or three letters
// (لا، في، لله…). The font's map says which letters ("لا"), in reading order. pdf.js then reverses the whole
// line to turn drawing order into reading order and, by mistake, reverses those letter groups too, so
// "في" comes out as "يف" and "الإسلامية" as "اإلسالمية". Storing the groups backwards in the copy of the file
// that pdf.js reads cancels the mistake. The original file is never changed.

import * as PL from "../vendor/pdf-lib/pdf-lib.esm.min.js";

const SKIP_PRODUCERS = /skia|chrom|pdfstudio|pdf-lib|cairo/i;
const isAr = (u) => (u >= 0x600 && u <= 0x6ff) || (u >= 0x750 && u <= 0x77f) || (u >= 0xfb50 && u <= 0xfdff) || (u >= 0xfe70 && u <= 0xfeff);

/** Reverse one destination such as "06440627" (two or more Arabic letters). Returns the new hex or null. */
function revDst(dst) {
  if (dst.length < 8 || dst.length % 4) return null;
  const units = dst.match(/.{4}/g).map((h) => parseInt(h, 16));
  if (!units.every(isAr)) return null;
  return units.reverse().map((u) => u.toString(16).padStart(4, "0").toUpperCase()).join("");
}

/**
 * Reverse every multi-letter Arabic entry of a ToUnicode map. Covers the three ways such a map is written:
 *   <src> <dst>                      (bfchar)
 *   <lo> <hi> <dst>                  (bfrange)
 *   <lo> <hi> [<dst> <dst> …]        (bfrange with a list — what Word writes)
 * Returns the new text or null when nothing changed.
 */
export function reverseLigatureEntries(text) {
  let changed = false;
  const fix = (hex) => { const r = revDst(hex); if (r) { changed = true; return r; } return hex; };
  let out = text.replace(/beginbfchar([\s\S]*?)endbfchar/g, (w, body) =>
    "beginbfchar" + body.replace(/(<[0-9A-Fa-f]{4}>\s*)<([0-9A-Fa-f]{8,})>/g, (m, src, dst) => src + "<" + fix(dst) + ">") + "endbfchar");
  // bfrange: read it entry by entry (<lo> <hi> <dst>  or  <lo> <hi> [<dst> <dst> …]) so that every destination is reversed exactly once.
  out = out.replace(/beginbfrange([\s\S]*?)endbfrange/g, (w, body) => {
    const tok = body.match(/<[0-9A-Fa-f]+>|\[|\]/g) || [];
    const parts = [];
    for (let i = 0; i < tok.length;) {
      if (tok[i] === "[" || tok[i] === "]" || i + 2 >= tok.length) { i++; continue; }          // not an entry start: skip
      const lo = tok[i].slice(1, -1), hi = tok[i + 1].slice(1, -1);
      if (tok[i + 2] === "[") {
        let j = i + 3; const list = [];
        while (j < tok.length && tok[j] !== "]") { list.push("<" + fix(tok[j].slice(1, -1)) + ">"); j++; }
        parts.push(`<${lo}> <${hi}> [${list.join(" ")}]`);
        i = j + 1;
      } else {
        const dst = tok[i + 2].slice(1, -1);
        const n = parseInt(hi, 16) - parseInt(lo, 16);
        if (n > 0 && dst.length >= 8 && dst.length % 4 === 0) {
          // a range raises the LAST unit of the destination for each next code (لآ, لأ, …): give every code its own entry, then reverse
          const base = BigInt("0x" + dst), list = [];
          for (let k = 0; k <= n; k++) list.push("<" + fix((base + BigInt(k)).toString(16).toUpperCase().padStart(dst.length, "0")) + ">");
          parts.push(`<${lo}> <${hi}> [${list.join(" ")}]`);
        } else parts.push(`<${lo}> <${hi}> <${fix(dst)}>`);
        i += 3;
      }
    }
    return "beginbfrange\n" + parts.join("\n") + "\nendbfrange";
  });
  return changed ? out : null;
}


// ---- Layer 1: what the embedded font itself says a glyph is ---------------------------------------------------
// Some producers give the wrong letter to a mark in the ToUnicode map (Word: Traditional Arabic's kasra → "م",
// Calibri's shadda → "ر", Times New Roman's marks → a space) while the font's own character table (cmap) says the
// picture is U+0650. Only the Arabic marks (U+064B–U+0652, U+0670) are corrected, and only when the map disagrees
// and the font maps that picture to nothing but marks.

const isMark = (u) => (u >= 0x64b && u <= 0x652) || u === 0x670;

/** Which characters a TrueType font program maps to each glyph ("cmap" table, formats 4 and 12). Returns Map(gid → [codepoints]) or null. */
export function glyphCharsOf(font) {
  try {
    const dv = new DataView(font.buffer, font.byteOffset, font.byteLength);
    const n = dv.getUint16(4);
    let cm = null;
    for (let i = 0; i < n; i++) {
      const o = 12 + i * 16;
      if (String.fromCharCode(font[o], font[o + 1], font[o + 2], font[o + 3]) === "cmap") cm = dv.getUint32(o + 8);
    }
    if (cm === null) return null;
    const tn = dv.getUint16(cm + 2), by = new Map();
    const add = (cp, g) => { if (g) { if (!by.has(g)) by.set(g, []); by.get(g).push(cp); } };
    for (let t = 0; t < tn; t++) {
      const off = cm + dv.getUint32(cm + 4 + t * 8 + 4), fmt = dv.getUint16(off);
      if (fmt === 4) {
        const sc = dv.getUint16(off + 6) / 2, endO = off + 14, startO = endO + sc * 2 + 2, deltaO = startO + sc * 2, rangeO = deltaO + sc * 2;
        for (let s = 0; s < sc; s++) {
          const end = dv.getUint16(endO + s * 2), start = dv.getUint16(startO + s * 2), delta = dv.getInt16(deltaO + s * 2), ro = dv.getUint16(rangeO + s * 2);
          if (start === 0xffff || end - start > 0x2000) continue;
          for (let c = start; c <= end; c++) {
            let g;
            if (ro === 0) g = (c + delta) & 0xffff;
            else { g = dv.getUint16(rangeO + s * 2 + ro + (c - start) * 2); if (g) g = (g + delta) & 0xffff; }
            add(c, g);
          }
        }
      } else if (fmt === 12) {
        const ng = dv.getUint32(off + 12);
        for (let k = 0; k < ng && k < 5000; k++) {
          const st = dv.getUint32(off + 16 + k * 12), en = dv.getUint32(off + 20 + k * 12), g0 = dv.getUint32(off + 24 + k * 12);
          if (en - st > 0x2000) continue;
          for (let c = st; c <= en; c++) add(c, g0 + c - st);
        }
      }
    }
    return by;
  } catch { return null; }
}

const BRACKET_MIRROR = { "(": ")", ")": "(", "[": "]", "]": "[", "{": "}", "}": "{", "«": "»", "»": "«" };
/** Corrected map entries for a Type0 / Identity-H / TrueType font: "<code> <dst>" lines, or null. */
function nameFixes(doc, fontDict, toUnicodeText) {
  const sub = fontDict.get(PL.PDFName.of("Subtype"));
  const enc = fontDict.get(PL.PDFName.of("Encoding"));
  if (String(sub) !== "/Type0" || String(enc) !== "/Identity-H") return null;
  const desc = doc.context.lookup(fontDict.get(PL.PDFName.of("DescendantFonts")), PL.PDFArray)?.lookup(0, PL.PDFDict);
  const fd = desc && doc.context.lookup(desc.get(PL.PDFName.of("FontDescriptor")), PL.PDFDict);
  const ff = fd && doc.context.lookup(fd.get(PL.PDFName.of("FontFile2")));
  if (!ff) return null;
  const c2g = desc.get(PL.PDFName.of("CIDToGIDMap"));
  if (c2g && String(c2g) !== "/Identity") return null;
  let font;
  try { font = ff instanceof PL.PDFRawStream ? PL.decodePDFRawStream(ff).decode() : ff.getContents(); } catch { return null; }
  const chars = glyphCharsOf(font);
  if (!chars) return null;
  const map = readToUnicode(toUnicodeText);
  const fixes = [];
  for (const [code, dst] of map) {
    const cps0 = chars.get(code);
    if (!cps0) continue;
    const cps = [...new Set(cps0)];
    const hasMark = [...dst].some((c) => isMark(c.codePointAt(0)));
    if (cps.length === 1 && BRACKET_MIRROR[String.fromCodePoint(cps[0])] === dst) {
      // a bracket the map names by its mirror image (Word's right-to-left copy of a font): the file draws the shape the font has
      fixes.push([code, String.fromCodePoint(cps[0])]);
    } else if (cps.every(isMark)) {
      // a mark that the map calls a letter (a space is left alone: it costs nothing today)
      const want = String.fromCharCode(cps[0]);
      if (dst !== want && /\p{L}/u.test(dst)) fixes.push([code, want]);
    } else if (hasMark && cps.length === 1) {
      // a ligature picture (لم، لج…) that the map writes with a mark instead of its second letter
      const exp = String.fromCodePoint(cps[0]).normalize("NFKC");
      if ([...exp].length >= 2 && [...exp].every((c) => /\p{L}/u.test(c)) &&true) fixes.push([code, [...exp].reverse().join("")]);
    }
  }
  return fixes.length ? fixes : null;
}

/** code → text of a ToUnicode map (bfchar, bfrange, bfrange with a list). */
export function readToUnicode(txt) {
  const out = new Map();
  const str = (h) => { let s = ""; for (let i = 0; i + 3 < h.length + 0; i += 4) s += String.fromCharCode(parseInt(h.slice(i, i + 4), 16)); return s; };
  for (const b of txt.matchAll(/beginbfchar([\s\S]*?)endbfchar/g))
    for (const m of b[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>/g)) out.set(parseInt(m[1], 16), str(m[2]));
  for (const b of txt.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    const tok = b[1].match(/<[0-9A-Fa-f]+>|\[|\]/g) || [];
    for (let i = 0; i < tok.length;) {
      if (tok[i] === "[" || tok[i] === "]" || i + 2 >= tok.length) { i++; continue; }
      const lo = parseInt(tok[i].slice(1, -1), 16), hi = parseInt(tok[i + 1].slice(1, -1), 16);
      if (tok[i + 2] === "[") { let j = i + 3, k = lo; while (j < tok.length && tok[j] !== "]") { out.set(k++, str(tok[j].slice(1, -1))); j++; } i = j + 1; }
      else { const d = tok[i + 2].slice(1, -1), base = parseInt(d, 16); for (let k = lo; k <= hi && k - lo < 65536; k++) out.set(k, str((base + k - lo).toString(16).toUpperCase().padStart(d.length, "0"))); i += 3; }
    }
  }
  return out;
}

/** Returns repaired bytes for reading, or null when nothing needs repair. */
export async function repairForReading(bytes) {
  if (bytes.length > 60 * 1024 * 1024) return null;
  let doc;
  try { doc = await PL.PDFDocument.load(bytes, { ignoreEncryption: false, updateMetadata: false, throwOnInvalidObject: false }); }
  catch { return null; }                                            // encrypted or damaged: leave it alone
  const prod = (doc.getProducer() || "") + " " + (doc.getCreator() || "");
  if (SKIP_PRODUCERS.test(prod)) return null;
  let n = 0;
  const seen = new Set();
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PL.PDFDict)) continue;
    const tu = obj.get(PL.PDFName.of("ToUnicode"));
    if (!tu || seen.has(String(tu))) continue;
    seen.add(String(tu));
    const st = doc.context.lookup(tu);
    if (!(st instanceof PL.PDFRawStream) && !(st instanceof PL.PDFStream)) continue;
    let raw;
    try { raw = st instanceof PL.PDFRawStream ? PL.decodePDFRawStream(st).decode() : st.getContents(); } catch { continue; }
    const txt = new TextDecoder("latin1").decode(raw);
    let fixed = reverseLigatureEntries(txt);
    const nf = nameFixes(doc, obj, fixed || txt);
    if (nf) {                                                         // later entries replace earlier ones
      const add = "1 beginbfchar\n".replace("1", String(nf.length)) + nf.map(([c, w]) => "<" + c.toString(16).toUpperCase().padStart(4, "0") + "> <" + [...w].map((ch) => ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")).join("") + ">").join("\n") + "\nendbfchar\n";
      const base = fixed || txt;
      const at = base.lastIndexOf("endcmap");
      fixed = at >= 0 ? base.slice(0, at) + add + base.slice(at) : base + "\n" + add;
    }
    if (!fixed) continue;
    const u = new Uint8Array(fixed.length);
    for (let i = 0; i < fixed.length; i++) u[i] = fixed.charCodeAt(i) & 255;
    obj.set(PL.PDFName.of("ToUnicode"), doc.context.register(doc.context.flateStream(u)));
    n++;
  }
  if (!n) return null;
  return await doc.save({ useObjectStreams: false, updateFieldAppearances: false });
}
