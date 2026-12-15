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

/** Reverse every multi-letter Arabic entry inside bfchar blocks. Returns the new CMap text or null. */
export function reverseLigatureEntries(text) {
  let changed = false;
  const out = text.replace(/beginbfchar([\s\S]*?)endbfchar/g, (whole, body) => {
    const nb = body.replace(/<([0-9A-Fa-f]{4})>(\s*)<([0-9A-Fa-f]{8,})>/g, (m, src, sp, dst) => {
      if (dst.length % 4) return m;
      const units = dst.match(/.{4}/g).map((h) => parseInt(h, 16));
      if (units.length < 2 || !units.every(isAr)) return m;
      // marks-only entries (shadda + fatha…) are kept as authored by the same rule: reversed too
      changed = true;
      return `<${src}>${sp}<${units.reverse().map((u) => u.toString(16).padStart(4, "0").toUpperCase()).join("")}>`;
    });
    return "beginbfchar" + nb + "endbfchar";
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
