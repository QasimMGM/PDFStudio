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
    const fixed = reverseLigatureEntries(txt);
    if (!fixed) continue;
    const u = new Uint8Array(fixed.length);
    for (let i = 0; i < fixed.length; i++) u[i] = fixed.charCodeAt(i) & 255;
    obj.set(PL.PDFName.of("ToUnicode"), doc.context.register(doc.context.flateStream(u)));
    n++;
  }
  if (!n) return null;
  return await doc.save({ useObjectStreams: false, updateFieldAppearances: false });
}
