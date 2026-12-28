// PDFStudio — Tools: reading the text of scanned pages (OCR).
// The engine (Tesseract in WebAssembly) and the language data are downloaded the first time they are needed, kept by the browser,
// and work without the internet afterwards. The recognised words are added to the page as invisible text, so the page looks
// exactly as before but can be searched and copied. Only pages that are pictures and have no text yet are read.
import * as PL from "../vendor/pdf-lib/pdf-lib.esm.min.js";
import { loadDocument } from "./viewer.js";
import { scanImagePages } from "./tools-enhance.js";
import { FONT_DIR, FAMILIES, fontFile } from "./textwrite.js";

const V = "5.1.1";
const CDN = {
  lib: `https://cdn.jsdelivr.net/npm/tesseract.js@${V}/dist/tesseract.esm.min.js`,
  worker: `https://cdn.jsdelivr.net/npm/tesseract.js@${V}/dist/worker.min.js`,
  core: `https://cdn.jsdelivr.net/npm/tesseract.js-core@${V}`,
  lang: "https://tessdata.projectnaptha.com/4.0.0_best_int",
};
/** Where the engine comes from (a test can put its own address in globalThis.__OCR_SRC). */
const src = () => ({ ...CDN, ...(globalThis.__OCR_SRC || {}) });
export const OCR_LANGS = { "ara+eng": ["ara", "eng"], ara: ["ara"], eng: ["eng"] };

let lib = null;
async function loadLib() { if (!lib) lib = (await import(/* @vite-ignore */ src().lib)).default; return lib; }

/** A running recogniser for the languages (downloads what is missing); status(text, fraction|null) tells the progress. */
async function startWorker(langs, status) {
  const T = await loadLib(), s = src();
  status && status("load", null);
  return T.createWorker(OCR_LANGS[langs] || OCR_LANGS["ara+eng"], 1, {
    workerPath: s.worker, corePath: s.core, langPath: s.lang,
    logger: (m) => { if (status && m && m.status) status(m.status, typeof m.progress === "number" ? m.progress : null); },
  });
}

// ------------------------------------------------------------------ the invisible text
const fontBytes = {};
async function bytesOfFont(file, loadBytes) {
  const url = FONT_DIR + file;
  if (!fontBytes[url]) fontBytes[url] = loadBytes ? await loadBytes(url) : new Uint8Array(await (await fetch(new URL("../" + url, import.meta.url))).arrayBuffer());
  return fontBytes[url];
}
/** No contextual shaping: every letter keeps its own glyph, so the text layer says exactly the letters that were read (it is invisible anyway). */
const NOSHAPE = { ccmp: false, locl: false, init: false, medi: false, fina: false, isol: false, med2: false, fin2: false, fin3: false, rlig: false, liga: false, calt: false, clig: false, rclt: false, mark: false, mkmk: false, curs: false, kern: false };
const isAr = (s) => /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/.test(s);

/** Words of a recognition result: [{text, x0, y0, x1, y1, line}] in pixels; line = {baseline, height} of the line the word is in (a word has the size and baseline of its line). */
function wordsOf(data) {
  const out = [];
  const take = (w, l) => { if (w && w.text && w.bbox && String(w.text).trim()) out.push({ text: String(w.text).trim(), ...w.bbox, line: l }); };
  const lineInfo = (l) => ({ base: l.baseline && l.baseline.has_baseline ? l.baseline : null, height: l.rowAttributes && l.rowAttributes.row_height ? l.rowAttributes.row_height : l.bbox ? l.bbox.y1 - l.bbox.y0 : 0 });
  if (data.lines && data.lines.length) for (const l of data.lines) { const li = lineInfo(l); for (const w of l.words || []) take(w, li); }
  else for (const b of data.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) { const li = lineInfo(l); for (const w of l.words || []) take(w, li); }
  return out;
}

/** Adds the words to page `pg` of a pdf-lib document; vp = the pdf.js viewport (scale k) the picture was read at. Returns how many words. */
function addWords(doc, pg, words, vp, fonts) {
  const ptPerPx = 1 / vp.scale;
  let n = 0;
  const keyOf = new Map();
  const key = (f) => { if (!keyOf.has(f)) { pg.setFont(f); keyOf.set(f, pg.fontKey); } return keyOf.get(f); };
  const ops = [PL.pushGraphicsState(), PL.beginText(), PL.setTextRenderingMode(PL.TextRenderingMode.Invisible)];
  for (const w of words) {
    const ar = isAr(w.text), f = ar ? fonts.ar : fonts.lat, set = f.getCharacterSet ? new Set(f.getCharacterSet()) : null;
    let text = w.text.normalize("NFC");
    if (set) text = Array.from(text).filter((c) => set.has(c.codePointAt(0))).join("");
    if (!text) continue;
    const lh = Math.max(w.y1 - w.y0, (w.line && w.line.height) || 0, 1);
    const size = Math.max(2, Math.min(200, lh * ptPerPx * 0.82));
    const bl = w.line && w.line.base, db = bl && bl.x1 > bl.x0 ? (bl.y1 - bl.y0) / (bl.x1 - bl.x0) : 0;
    const yb = bl ? bl.y0 + db * (w.x0 - bl.x0) : w.y1 - (w.y1 - w.y0) * 0.18;
    const ye = bl ? bl.y0 + db * (w.x1 - bl.x0) : yb;
    let nat;
    try { nat = f.widthOfTextAtSize(text, size); } catch { continue; }
    if (!(nat > 0)) continue;
    const p0 = vp.convertToPdfPoint(w.x0, yb), p1 = vp.convertToPdfPoint(w.x1, ye);
    const dx = p1[0] - p0[0], dy = p1[1] - p0[1], len = Math.hypot(dx, dy) || 1;
    const sq = Math.max(5, Math.min(900, (len / nat) * 100));
    try {
      ops.push(PL.setFontAndSize(key(f), size), PL.setCharacterSqueeze(sq), PL.setTextMatrix(dx / len, dy / len, -dy / len, dx / len, p0[0], p0[1]), PL.showText(f.encodeText(text)));
      n++;
    } catch { /* a word the font cannot write */ }
  }
  ops.push(PL.endText(), PL.popGraphicsState());
  if (n) pg.pushOperators(...ops);
  return n;
}

/**
 * Reads the picture pages of a PDF without text and adds invisible text to them.
 * o = {lang: "ara+eng"|"ara"|"eng", dpi?}; env = {stop(), onPage(a, b), status(what, fraction), fontkit, loadBytes}.
 * Returns {bytes, pages: [n…] (pages that got text), words, skipped (pages that were not pictures)}.
 */
export async function ocrDoc(bytes, o, env = {}) {
  const flags = await scanImagePages(bytes, env.stop);
  const todo = flags.map((f, i) => (f ? i : -1)).filter((i) => i >= 0);
  if (!todo.length) return { bytes, pages: [], words: 0, skipped: flags.length };
  let worker;
  try { worker = await startWorker(o.lang, env.status); } catch (e) { console.warn(e); throw new Error("OCRLOAD"); }
  const pdf = await loadDocument(bytes.slice()).promise;
  let doc = null, words = 0;
  const done = [];
  try {
    doc = await PL.PDFDocument.load(bytes, { updateMetadata: false });
    doc.registerFontkit(env.fontkit || globalThis.fontkit);
    const fonts = {
      ar: await doc.embedFont(await bytesOfFont(fontFile(FAMILIES.ar.naskh, false, false), env.loadBytes), { subset: true, features: NOSHAPE }),
      lat: await doc.embedFont(await bytesOfFont(fontFile(FAMILIES.lat.sans, false, false), env.loadBytes), { subset: true, features: NOSHAPE }),
    };
    for (let t = 0; t < todo.length; t++) {
      if (env.stop && env.stop()) throw new Error("STOPPED");
      env.onPage && env.onPage(t + 1, todo.length);
      const n = todo[t], page = await pdf.getPage(n + 1);
      const v0 = page.getViewport({ scale: 1 }), k = Math.min((o.dpi || 300) / 72, 4600 / Math.max(v0.width, v0.height));
      const vp = page.getViewport({ scale: k });
      const cv = document.createElement("canvas"); cv.width = Math.ceil(vp.width); cv.height = Math.ceil(vp.height);
      const cx = cv.getContext("2d"); cx.fillStyle = "#fff"; cx.fillRect(0, 0, cv.width, cv.height);
      await page.render({ canvasContext: cx, viewport: vp, background: "#ffffff" }).promise;
      const { data } = await worker.recognize(cv, {}, { blocks: true });
      cv.width = cv.height = 0; page.cleanup();
      const w = wordsOf(data);
      const added = addWords(doc, doc.getPage(n), w, vp, fonts);
      if (added) { words += added; done.push(n + 1); }
    }
  } finally {
    try { await worker.terminate(); } catch { /* ignore */ }
    try { await pdf.destroy(); } catch { /* ignore */ }
  }
  return { bytes: done.length ? await doc.save() : bytes, pages: done, words, skipped: flags.length - todo.length };
}
