// PDFStudio — Tools mode (the fifth tab).
// Three parts: the files (each with its own choice of pages and, from it, its own splitting) beside the preview, then
// the row of tools with the options of the open tool, then the output options and the buttons. The ticked tools run on
// the output of every file; the originals are never touched. The whole job is described in tools-engine.js (runJob).

import * as PL from "../vendor/pdf-lib/pdf-lib.esm.min.js";
import { t, getLang } from "./i18n.js";
import { icon } from "./icons.js";
import { loadDocument } from "./viewer.js";
import * as platform from "./platform.js";
import * as E from "./tools-engine.js";
import * as FS from "./fontsrc.js";
import { exportExtras, textOf } from "./tools-export.js";
import { repairForReading } from "./repair.js";
import { ocrDoc } from "./tools-ocr.js";
import { compareText, textReportHtml, compareVisual } from "./tools-compare.js";
import { LANGS } from "./tools-translate.js";
import { enhanceDoc, scanImagePages } from "./tools-enhance.js";
import { modelReady, AI_MODEL_MB, prepareAi, releaseAi, forgetAi } from "./tools-ai.js";
import { encryptDoc, decryptPdf } from "./tools-crypt.js";
import { compressDoc } from "./tools-compress.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

let C = null;
export function init(ctx) { C = ctx; }

// ------------------------------------------------------------------ the tools
const KEYS = ["blank", "crop", "rotate", "number", "mark", "flatten", "resize", "arrange", "header", "meta", "fromPdf", "extract", "etext", "ebg", "eweight", "edeskew", "einvert", "eai", "protect", "unprotect", "ocr", "translate", "compText", "compVis"];
/** The two comparison tools: they work on two files together and run on their own. */
const CMP = ["compText", "compVis"];
/** The two protection tools: not page steps, the engine gets them as hooks. */
const PROT = ["protect", "unprotect"];
/** Passwords live in memory only (never saved with the settings). */
const secrets = { user: "", owner: "", pass: "" };
/** The picture-improving tools (one engine step, "enhance"). They only touch pages that are pictures. */
const ENH = ["etext", "ebg", "eweight", "edeskew", "einvert", "eai"];
/** Tools that make other files (pictures, text) from the finished PDF instead of changing it. */
const EXPORTS = ["fromPdf", "extract", "translate"];
const DEF_TOPDF = { size: "fit" };
const DEF = {
  blank: { sens: "normal" },
  crop: { mode: "fixed", top: 0, bottom: 0, left: 0, right: 0, margin: 0.5 },
  rotate: { angle: 90 },
  number: { preset: "n", pattern: "{n}", pos: "bc", size: 11, color: "#000000", marginV: 1.2, marginH: 1.2, start: 1, digits: "latin", style: "sans", font: "", bold: false, italic: false },
  mark: { kind: "text", imgName: "", imgSize: 40, text: "", style: "sans", font: "", italic: false, bold: true, size: 64, color: "#8a8a8a", opacity: 30, angle: 45, layout: "center" },
  flatten: {},
  resize: { size: "a4", ori: "auto", fit: "fit" },
  arrange: { mode: "reverse", rtl: true, border: false, rev: true },
  header: {},                      // two independent parts, h (header) and f (footer): see HF

  meta: { title: "", author: "", subject: "", keywords: "" },
  ocr: { lang: "ara+eng" },
  translate: { from: "auto", to: "en", fmt: "layout", keepPdf: false },
  compText: { marks: true, nocase: true },
  compVis: { sens: "normal" },
  protect: { print: true, copy: true, edit: true, annot: true },
  unprotect: {},
  etext: { level: 3 }, ebg: { level: 3 }, eweight: { level: 1 }, edeskew: {}, einvert: {}, eai: { strength: 70 },
  fromPdf: { fmt: "png", wmode: "flow", dpi: 150, keepPdf: false },
  extract: { fmt: "png", min: 50, keepPdf: false },
  toPdf: DEF_TOPDF,
};
const DEF_OUT = { merge: false, alt: false, rev: true, cmp: "none", cq: 70, cdpi: 150, cmode: "color", naming: { mode: "suffix", start: 1 } };
const HF = { text: "", align: "c", size: 10, color: "#555555", marginV: 1, marginH: 1.5, digits: "latin", style: "sans", font: "", bold: false, italic: false };
const STYLES = { sans: { ar: "sans", lat: "sans" }, serif: { ar: "naskh", lat: "serif" }, amiri: { ar: "amiri", lat: "serif" } };

let markImg = null;                  // the watermark picture {name, bytes, type:"png"|"jpg"} (kept in memory only)
let st = null;                       // {on:{}, cfg:{}, sel, out}
function state() {
  if (st) return st;
  const s = C.settings.tools || {};
  const out = s.out || {};
  st = { on: s.on || {}, cfg: s.cfg || {}, sel: KEYS.includes(s.sel) ? s.sel : "rotate", group: ["file", "pages", "page", "content", "improve", "compare", "out"].includes(s.group) ? s.group : "pages", out: { ...DEF_OUT, ...out, merge: !!out.merge, alt: !!out.merge && !!out.alt, naming: { ...DEF_OUT.naming, ...(out.naming || {}) } } };
  if (st.out.alt) {                                   // interleaving used to be an output type; it is now a mode of the arrange tool
    st.on.arrange = true; st.cfg.arrange = { ...(st.cfg.arrange || {}), mode: "alt", rev: st.out.rev !== false };
    st.out.alt = false; st.out.merge = false;
  }
  return st;
}
/** Interleaving the files is the arrange tool's "alt" mode; it always makes one file. */
const altOn = () => !!state().on.arrange && cfgOf("arrange").mode === "alt";
const mergeOn = () => state().out.merge || altOn();
const cfgOf = (k) => {
  const s = state(), c = (s.cfg[k] = { ...DEF[k], ...(s.cfg[k] || {}) });
  if (k === "header") {                                    // header and footer have each their own settings (older saves had one shared set)
    const old = c.head !== undefined || c.foot !== undefined || c.headAlign !== undefined;
    const shared = {}; for (const f of Object.keys(HF)) if (f !== "text" && f !== "align" && c[f] !== undefined && !c.h) shared[f] = c[f];
    c.h = { ...HF, ...shared, ...(c.h || {}), ...(old && !c.h ? { text: c.head || "", align: c.headAlign || "c" } : {}) };
    c.f = { ...HF, ...shared, ...(c.f || {}), ...(old && !c.f ? { text: c.foot || "", align: c.footAlign || "c" } : {}) };
    for (const f of ["head", "headAlign", "foot", "footAlign", ...Object.keys(HF).filter((x) => x !== "text" && x !== "align")]) delete c[f];
    return c;
  }
  if ((k === "number") && c.margin != null) { if (s.cfg[k].marginV == null || s.cfg[k].marginV === DEF.number.marginV) { c.marginV = c.marginH = c.margin; } delete c.margin; delete s.cfg[k].margin; }
  if (k === "toPdf") c.size = c.size === "a4" ? "a4p" : c.size === "letter" ? "lp" : c.size;
  return c;
};
function save() { C.settings.tools = { on: st.on, cfg: st.cfg, sel: st.sel, group: st.group, out: st.out }; C.saveSettings(); renderOps(); }
const enabled = () => [...ENH, ...PROT, ...CMP, "ocr", ...E.ORDER, ...EXPORTS].filter((k) => state().on[k]);

/** The settings of tool k in the form the engine wants (every tool works on all the pages of what comes out). */
function runCfg(k) {
  const c = { ...cfgOf(k), pages: "all", range: "" };
  if (k === "header") { const part = (x) => ({ ...x, indic: x.digits === "indic", ...(STYLES[x.style] || STYLES.sans) }); return { h: part(c.h), f: part(c.f), pages: "all", range: "" }; }
  if (k === "number") {
    const P = { n: "{n}", dash: "- {n} -", total: "{n} / {total}", word: t("tlWordPattern"), custom: c.pattern || "{n}" };
    c.pattern = P[c.preset] || "{n}";
    c.indic = c.digits === "indic";
  }
  if (k === "number" || k === "mark") Object.assign(c, STYLES[c.style] || STYLES.sans);
  if (k === "mark" && c.kind === "image") c.img = markImg;
  return c;
}
function buildCfg() {
  const cfg = {};
  for (const k of enabled()) if (!(k === "arrange" && altOn()) && !EXPORTS.includes(k) && !ENH.includes(k) && !PROT.includes(k) && !CMP.includes(k) && k !== "ocr") cfg[k] = runCfg(k);
  if (state().on.ocr) cfg.ocr = { lang: cfgOf("ocr").lang };
  if (state().on.protect) { const c = cfgOf("protect"); cfg.protect = { user: secrets.user, owner: secrets.owner, print: !!c.print, copy: !!c.copy, edit: !!c.edit, annot: !!c.annot }; }
  const en = enhCfg(); if (en) cfg.enhance = en;
  const o = state().out; if (o.cmp && o.cmp !== "none") cfg.compress = { quality: +o.cq, dpi: +o.cdpi, mode: o.cmode };
  return cfg;
}
/** The picture improvements that are ticked, as one set of levels for the engine (null when none). */
function enhCfg() {
  const on = state().on;
  if (!ENH.some((k) => on[k])) return null;
  return { ai: !!on.eai, aiStrength: on.eai ? Math.max(0.1, Math.min(1, (+cfgOf("eai").strength || 70) / 100)) : 1, text: on.etext ? +cfgOf("etext").level : 0, bg: on.ebg ? +cfgOf("ebg").level : 0, weight: on.eweight ? +cfgOf("eweight").level : 0, deskew: !!on.edeskew, invert: !!on.einvert };
}
/** The ticked export tools with their settings, or null. */
function exportsOn() {
  const on = state().on, o = {};
  for (const k of EXPORTS) if (on[k]) o[k] = { ...cfgOf(k) };
  return Object.keys(o).length ? o : null;
}
/** Does the PDF itself still come out? Not when only export tools are ticked (and nothing else changes the files). */
function pdfWanted(list) {
  const ex = exportsOn();
  if (!ex) return true;
  return E.ORDER.some((k) => state().on[k]) || state().on.ocr || ENH.some((k) => state().on[k]) || mergeOn() || Object.values(ex).some((c) => c.keepPdf) || list.some((f) => f.sel && f.sel.mode && f.sel.mode !== "all");
}

// ------------------------------------------------------------------ files
let files = [];                      // {id, name, ref, bytes, size, pages, locked, bad, hasOutline, sel:{mode,n,level,range}, state, step, pct, msg, bad2}
let seq = 0, busy = false, stopFlag = false, summary = "", lastDir = "";
let pv = null, pvTok = 0, zoom = 1;
/** What each file's preview looked like when another file was chosen (zoom, page, scrolling): kept for the session, restored on return. */
const views = new Map();
let pendingScroll = null, aiPrep = null, aiWant = null;
function saveView() {
  const it = previewItem(); if (!it) return;
  const sc = $("tlScroll");
  views.set(it.id, { zoom, page: pv && pv.id === it.id ? pv.page : (views.get(it.id) || {}).page || 0, sx: sc ? sc.scrollLeft : 0, sy: sc ? sc.scrollTop : 0 });
}
function showView(id) {
  const v = views.get(id);
  zoom = v ? v.zoom : 1; pendingScroll = v && (v.sx || v.sy) ? { x: v.sx, y: v.sy } : null;
}
const sel = { id: null };

const baseName = (p) => String(p).split(/[\\/]/).pop();
const fmtSize = (n) => "\u2066" + (n >= 1048576 ? (n / 1048576).toFixed(n >= 10485760 ? 0 : 1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB") + "\u2069";
function filesWord(n) {
  if (getLang() === "ar") return t(n === 1 ? "tlFiles1" : n === 2 ? "tlFiles2" : n >= 3 && n <= 10 ? "tlFilesFew" : "tlFiles", { n });
  return t(n === 1 ? "tlFiles1" : "tlFiles", { n });
}
function pagesWord(n) {
  if (getLang() === "ar") return t(n === 1 ? "tlPages1" : n === 2 ? "tlPages2" : n >= 3 && n <= 10 ? "tlPagesFew" : "tlPages", { n });
  return t(n === 1 ? "tlPages1" : "tlPages", { n });
}

const kindOf = (n) => (/\.pdf$/i.test(n) ? "pdf" : platform.isOfficeName(n) ? "office" : platform.isImageName(n) ? "image" : "");
const stemOf = (n) => String(n).replace(/\.[^.\\/]+$/, "");

// ---- pictures and Office files become PDF first (the first step of every run)
function exifOrientation(b) {
  if (b[0] !== 0xff || b[1] !== 0xd8) return 1;
  let i = 2;
  while (i + 4 < b.length) {
    if (b[i] !== 0xff) return 1;
    const mk = b[i + 1], len = (b[i + 2] << 8) | b[i + 3];
    if (mk === 0xe1 && b[i + 4] === 0x45 && b[i + 5] === 0x78 && b[i + 6] === 0x69 && b[i + 7] === 0x66) {
      const o = i + 10, le = b[o] === 0x49;
      const u16 = (p) => (le ? b[p] | (b[p + 1] << 8) : (b[p] << 8) | b[p + 1]);
      const u32 = (p) => (le ? (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0 : ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0);
      let ifd = o + u32(o + 4);
      const n = u16(ifd); ifd += 2;
      for (let q = 0; q < n; q++) { const e = ifd + q * 12; if (u16(e) === 0x0112) return u16(e + 8) || 1; }
      return 1;
    }
    if (mk === 0xda) return 1;
    i += 2 + len;
  }
  return 1;
}
/** "a4p" → [595.28, 841.89] (width, height in points); "fit" → null. Old settings "a4" / "letter" mean the portrait page. */
const SIZES = { a4: [595.28, 841.89], a5: [419.53, 595.28], l: [612, 792] };
function pageSizeOf(key) {
  const m = /^(a4|a5|l)([pl])$/.exec(key === "a4" ? "a4p" : key === "letter" ? "lp" : String(key));
  if (!m) return null;
  const [a, b] = SIZES[m[1]];
  return m[2] === "p" ? [a, b] : [b, a];
}
/** One picture → a one-page PDF. size: "fit" (the page is the picture), "a4" or "letter" (the picture is fitted into the page). */
async function imageToPdf(src, size) {
  const doc = await PL.PDFDocument.create();
  const isJpg = src[0] === 0xff && src[1] === 0xd8, isPng = src[0] === 0x89 && src[1] === 0x50 && src[2] === 0x4e;
  let img;
  if (isJpg && exifOrientation(src) === 1) img = await doc.embedJpg(src);
  else if (isPng) img = await doc.embedPng(src);
  else {
    // other formats, and photos stored turned: the browser decodes them (and applies the turn)
    const bmp = await createImageBitmap(new Blob([src]), { imageOrientation: "from-image" });
    const cv = document.createElement("canvas"); cv.width = bmp.width; cv.height = bmp.height;
    cv.getContext("2d").drawImage(bmp, 0, 0); bmp.close && bmp.close();
    const blob = await new Promise((r) => cv.toBlob(r, isJpg ? "image/jpeg" : "image/png", 0.95));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    img = isJpg ? await doc.embedJpg(bytes) : await doc.embedPng(bytes);
  }
  const iw = img.width, ih = img.height;
  let pw, ph, x = 0, y = 0, w, h;
  const PS = pageSizeOf(size);
  if (PS) {
    [pw, ph] = PS;
    const m = 28, k = Math.min((pw - 2 * m) / iw, (ph - 2 * m) / ih);
    w = iw * k; h = ih * k; x = (pw - w) / 2; y = (ph - h) / 2;
  } else {
    const k = Math.min(0.75, 1500 / Math.max(iw, ih));       // 96 pixels per inch, the longest side at most about 21 inches
    pw = w = iw * k; ph = h = ih * k;
  }
  const page = doc.addPage([pw, ph]);
  page.drawImage(img, { x, y, width: w, height: h });
  return await doc.save();
}
async function convertedBytes(f) {
  if (f.kind === "image") {
    const key = cfgOf("toPdf").size;
    if (f.cb && f.ck === key) return f.cb;
    const src = f.bytes || await platform.readBytes(f.ref);
    try { f.cb = await imageToPdf(src, key); } catch (e) { console.warn(e); throw new Error("CONV:IMAGE"); }
    f.ck = key; return f.cb;
  }
  if (f.cb) return f.cb;
  if (!platform.isTauri || !(f.ref && f.ref.path)) throw new Error("CONV:UNSUPPORTED");
  try { f.cb = await platform.convertOffice(f.ref.path); } catch (e) { throw new Error("CONV:" + String((e && e.message) || e || "")); }
  return f.cb;
}
/** The words for a failed conversion (null when the error is not one). */
function convMsg(e, name) {
  const m = String((e && e.message) || e);
  if (!m.startsWith("CONV:")) return null;
  const c = m.slice(5), f = name;
  if (c.startsWith("NO_APP:")) return t("officeNoApp", { f, app: c.slice(7) });
  if (c === "PASSWORD") return t("officePassword", { f });
  if (c === "EMPTY") return t("officeEmpty", { f });
  if (c === "TIMEOUT") return t("officeTimeout", { f });
  if (c === "UNSUPPORTED") return t("officeNeedsApp", { f });
  if (c === "IMAGE") return t("tlErrImage", { f });
  return t("officeFailed", { f, e: c.replace(/^FAILED:/, "") });
}
async function bytesOf(f) {
  if (f.kind === "image" || f.kind === "office") return convertedBytes(f);
  if (f.bytes) return f.bytes;
  return platform.readBytes(f.ref);
}
/** The bytes of a file as the tools can read them: a protected file is opened here when "remove protection" is ticked. */
async function readable(f) {
  const bytes = await bytesOf(f);
  if (!E.isEncrypted(bytes)) return bytes;
  f.enc = true;
  if (!state().on.unprotect) return bytes;
  if (f.plain && f.plainKey === secrets.pass) return f.plain;
  f.plain = await decryptPdf(bytes, secrets.pass); f.plainKey = secrets.pass;
  return f.plain;
}
/** The protection tool changed (ticked, password typed): protected files are looked at again. */
let relockTimer = 0;
function relock() {
  clearTimeout(relockTimer);
  relockTimer = setTimeout(() => {
    let any = false;
    for (const f of files) if (f.enc) { f.locked = false; f.pages = null; f.msg = ""; f.plain = null; any = true; }
    if (any) { pv = null; renderFiles(); countPages(); schedulePreview(0); }
  }, 450);
}
async function addItems(list) {
  let added = 0;
  for (const x of list) {
    let size = x.size ?? 0;
    if (!size && x.ref && x.ref.path) size = (await platform.fileInfo(x.ref.path))?.size || 0;
    else if (!size && x.ref && x.ref.file) size = x.ref.file.size;
    else if (!size && x.bytes) size = x.bytes.length;
    const kind = kindOf(x.name) || "pdf";
    const f = { id: ++seq, kind, name: kind !== "pdf" || /\.pdf$/i.test(x.name) ? x.name : x.name + ".pdf", outName: kind !== "pdf" ? stemOf(x.name) + ".pdf" : null, ref: x.ref || null, bytes: x.bytes || null, size, pages: null, locked: false, bad: false, hasOutline: false, sel: { mode: "all", n: 10, level: 1, range: "" }, state: "wait", step: "", pct: null, msg: "" };
    files.push(f); added++;
  }
  if (added) { summary = ""; renderFiles(); countPages(); schedulePreview(); }
  return added;
}
export async function addRefs(refs) {
  const pdfs = refs.filter((r) => kindOf(r.name));
  if (pdfs.length < refs.length) C.toast(t("tlIgnored", { n: refs.length - pdfs.length }));
  if (!pdfs.length) return;
  await addItems(pdfs.map((r) => ({ name: r.name, ref: r.path ? { path: r.path, name: r.name } : { file: r.file, name: r.name } })));
}
let counting = false;
async function countPages() {
  if (counting) return;
  counting = true;
  try {
    for (const f of files) {
      if (f.pages != null || f.bad || f.locked) continue;
      try {
        if (f.kind !== "pdf" && !f.cb) { f.state = "run"; f.step = t("tlConverting"); f.pct = null; renderFiles(); }
        let bytes = await bytesOf(f), wrong = false;
        if (f.state === "run") { f.state = "wait"; f.step = ""; }
        if (E.isEncrypted(bytes)) {
          f.enc = true;
          try { bytes = await readable(f); if (E.isEncrypted(bytes)) { wrong = true; f.locked = true; f.msg = t("tlErrEncrypted"); } } catch (e) { wrong = true; f.locked = true; f.msg = t(cryptMsg(e)); }
        }
        if (wrong) { /* stays locked */ }
        else { const d = await PL.PDFDocument.load(bytes, { updateMetadata: false }); f.pages = d.getPageCount(); f.hasOutline = d.catalog.has(PL.PDFName.of("Outlines")); }
        if (!f.size) f.size = bytes.length;
      } catch (e) { console.warn(e); f.bad = true; if (f.state === "run") { f.state = "wait"; f.step = ""; } f.msg = convMsg(e, f.name) || t("tlUnsupported"); }
      renderFiles();
      await new Promise((r) => setTimeout(r, 0));
    }
  } finally { counting = false; }
  schedulePreview(); renderFoot();
}

// ------------------------------------------------------------------ page analysis (blank pages, content box)
/** Draw every page small and measure: share of dark pixels (ink) and the box that holds them. [{ink, bbox:[x0,y0,x1,y1] as fractions}] */
async function analyze(bytes, opts = {}) {
  const task = loadDocument(bytes.slice());
  const pdf = await task.promise;
  const out = [];
  try {
    const canvas = document.createElement("canvas");      // one per call: a preview scan and a running job may overlap
    for (let i = 1; i <= pdf.numPages; i++) {
      if (opts.stop && opts.stop()) throw new Error("STOPPED");
      if (opts.pages && !opts.pages.includes(i - 1)) { out.push(null); continue; }
      const page = await pdf.getPage(i);
      const v0 = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: 260 / v0.width });
      const w = Math.max(1, Math.ceil(vp.width)), h = Math.max(1, Math.ceil(vp.height));
      canvas.width = w; canvas.height = h;
      const cx = canvas.getContext("2d", { willReadFrequently: true });
      cx.fillStyle = "#fff"; cx.fillRect(0, 0, w, h);
      await page.render({ canvasContext: cx, viewport: vp, background: "#ffffff" }).promise;
      const d = cx.getImageData(0, 0, w, h).data;
      const rows = new Uint16Array(h), cols = new Uint16Array(w);
      let ink = 0;
      for (let y = 0, p = 0; y < h; y++) for (let x = 0; x < w; x++, p += 4) {
        if (d[p + 3] && 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2] < 215) { ink++; rows[y]++; cols[x]++; }
      }
      let bbox = null;
      if (ink && opts.bbox) {
        let y0 = 0, y1 = h - 1, x0 = 0, x1 = w - 1;
        while (y0 < h && rows[y0] < 2) y0++; while (y1 > y0 && rows[y1] < 2) y1--;
        while (x0 < w && cols[x0] < 2) x0++; while (x1 > x0 && cols[x1] < 2) x1--;
        if (y0 <= y1 && x0 <= x1) bbox = [x0 / w, y0 / h, (x1 + 1) / w, (y1 + 1) / h];
      }
      out.push({ ink: ink / (w * h), bbox });
      page.cleanup();
      if (opts.onPage) opts.onPage(i, pdf.numPages);
      if (i % 4 === 0) await new Promise((r) => setTimeout(r, 0));
    }
  } finally { try { await pdf.destroy(); } catch { /* ignore */ } }
  return out;
}
export { analyze };
/** The bookmarks of one level of a file: [{page (0-based), title}] — read with pdf.js, which resolves the destinations. */
async function outlineOf(bytes, level) {
  const task = loadDocument(bytes.slice());
  const pdf = await task.promise;
  const out = [];
  try {
    const tree = (await pdf.getOutline()) || [];
    const walk = async (items, lv) => {
      for (const it of items) {
        if (lv === level) {
          try {
            let dest = it.dest;
            if (typeof dest === "string") dest = await pdf.getDestination(dest);
            if (Array.isArray(dest) && dest[0] != null) {
              const page = typeof dest[0] === "object" ? await pdf.getPageIndex(dest[0]) : +dest[0];
              if (Number.isFinite(page)) out.push({ page, title: it.title });
            }
          } catch { /* a bookmark that points nowhere is skipped */ }
        } else if (lv < level && it.items && it.items.length) await walk(it.items, lv + 1);
      }
    };
    await walk(tree, 1);
  } finally { try { await pdf.destroy(); } catch { /* ignore */ } }
  return out;
}
const words = () => ({ split: t("tlSufSplit") });
const hooks = (extra = {}) => ({ ocr(b, o) { return ocrDoc(b, o, { stop: this.stop, onPage: this.onPage, status: (w) => { if (w !== "recognizing text" && this.onStep) this.onStep("ocrload"); }, fontkit: globalThis.fontkit }).then((r) => { if (this.ocrDone) this.ocrDone(r); return r.bytes; }); }, protect(doc, o) { return encryptDoc(doc, o); }, unprotect: state().on.unprotect ? (b) => decryptPdf(b, secrets.pass) : undefined, compress(doc, o) { return compressDoc(doc, o, { stop: this.stop }); }, enhance(b, o, ids) { return enhanceDoc(b, o, { stop: this.stop, aiShared: this.aiShared, aiKey: this.aiKey, aiStop: this.aiStop, aiIds: ids, onPage: this.onPage, status: (w, f) => { if (w === "model") { if (this.onStep) this.onStep("aiload"); if (this.onPage) this.onPage(Math.round((f || 0) * 100), 100); } else if (w === "start" && this.onStep) this.onStep("enhance"); }, onTile: (n, a, b2) => { if (this.onAiTile) this.onAiTile(a, b2); else if (this.onPage) this.onPage(a, b2); } }); }, dateText: new Date().toLocaleDateString(getLang() === "ar" ? "ar-IQ" : "en-GB"), resolveFont: FS.resolveFont, analyze, outline: outlineOf, words: words(), fontkit: globalThis.fontkit, stop: () => stopFlag, ...extra });

// ------------------------------------------------------------------ the screen
let built = false;
export function bind() {
  const v = $("toolsView");
  v.innerHTML = `
    <div class="tl-wrap">
      <section class="tl-files" id="tlFiles"></section>
      <section class="tl-tools">
        <div class="tl-sbar"><div class="tl-strip" id="tlStrip"></div></div>
        <div class="tl-body"><div class="tl-set" id="tlSet"></div><div class="tl-outp" id="tlOutp" hidden></div></div>
      </section>
    </div>`;
  built = true;
  FS.onFontsChanged(() => { if (built && !($("tlSet") && $("tlSet").contains(document.activeElement) && document.activeElement.type === "text")) renderTools(); });
  FS.initFonts();                                          // the installed fonts and the extra folders, as in the edit mode
  const strip = $("tlStrip");
  strip.addEventListener("click", onStripClick);
  const set = $("tlSet");
  for (const ev of ["focusin", "focusout", "pointerdown", "keydown"]) set.addEventListener(ev, onFcEvent);
  set.addEventListener("input", (e) => { if (!onFcEvent(e)) onField(e); });
  set.addEventListener("change", (e) => { if (!onTickChange(e)) onField(e); });
  set.addEventListener("click", (e) => {
    if (e.target.closest("[data-ma=pickImg]")) { pickMarkImage(); return; }
    onSegClick(e);
    const r = e.target.closest(".tl-trow[data-k]");
    if (r && KEYS.includes(r.dataset.k) && !e.target.closest("input[data-on]")) touchTool(r.dataset.k);
  });
  const op = $("tlOutp");
  op.addEventListener("input", onOutField);
  op.addEventListener("change", onOutField);
  op.addEventListener("click", (e) => { onFootClick(e); onOutClick(e); });
  const fb = $("tlFiles");
  fb.addEventListener("click", onFilesClick);
  fb.addEventListener("change", onFilesField);
  fb.addEventListener("input", onFilesField);
  // reordering the rows is done with the pointer itself (not the browser's drag-and-drop, which the Windows webview takes over)
  let rd = null;
  const rows = () => [...fb.querySelectorAll(".tl-row[data-id]")];
  const clearMarks = () => fb.querySelectorAll(".drop-before,.drop-end").forEach((x) => x.classList.remove("drop-before", "drop-end"));
  const endRd = () => { if (rd && rd.ghost) rd.ghost.remove(); rd = null; clearMarks(); document.body.classList.remove("tl-dragging"); };
  fb.addEventListener("pointerdown", (e) => {
    const g = e.target.closest(".tl-grip"); if (!g || busy || e.button !== 0) return;
    const r = g.closest(".tl-row"); if (!r) return;
    rd = { id: +r.dataset.id, y: e.clientY, moved: false, ghost: null, to: -1, pid: e.pointerId, row: r };
    try { fb.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    e.preventDefault();
  });
  fb.addEventListener("pointermove", (e) => {
    if (!rd || e.pointerId !== rd.pid) return;
    if (!rd.moved) { if (Math.abs(e.clientY - rd.y) < 4) return; rd.moved = true; document.body.classList.add("tl-dragging"); }
    const list = fb.querySelector(".tl-list"), lr = list.getBoundingClientRect();
    if (e.clientY < lr.top + 24) list.scrollTop -= 14; else if (e.clientY > lr.bottom - 24) list.scrollTop += 14;
    const rs = rows().filter((x) => +x.dataset.id !== rd.id);
    let to = rs.length;
    for (let i = 0; i < rs.length; i++) { const q = rs[i].getBoundingClientRect(); if (e.clientY < q.top + q.height / 2) { to = i; break; } }
    rd.to = to; clearMarks();
    if (to < rs.length) rs[to].classList.add("drop-before"); else if (rs.length) rs[rs.length - 1].classList.add("drop-end");
  });
  const finish = (e, cancel) => {
    if (!rd || (e && e.pointerId !== rd.pid)) return;
    const { id, moved, to } = rd;
    endRd();
    if (cancel || !moved) return;
    const from = files.findIndex((f) => f.id === id);
    if (from < 0 || to < 0) return;
    const [it] = files.splice(from, 1);
    files.splice(Math.min(to, files.length), 0, it);
    renderFiles();
  };
  fb.addEventListener("pointerup", (e) => finish(e, false));
  fb.addEventListener("pointercancel", (e) => finish(e, true));
}
export function enter() { if (!built) bind(); render(); schedulePreview(); }
export const isBusy = () => busy;
export function render() { if (!built) return; renderGroups(); renderTools(); renderFiles(); renderOps(); }


// ---- the properties panel (the side panel of the program) shows the preview of the chosen file and the operations that will run
/** Called by the program when the properties panel is drawn in the tools mode. */
export function renderSide(body) {
  if (!built) bind();
  if (body.querySelector("#tlSide")) { renderOps(); return; }
  body.innerHTML = `<div class="tl-side" id="tlSide">
    <section class="tl-prev" id="tlPrev">
      <div class="tl-stage"><div class="tl-scroll" id="tlScroll" dir="ltr"><canvas id="tlCanvas"></canvas></div><div class="tl-info" id="tlInfo"></div></div>
      <div class="tl-nav" id="tlNav"></div>
    </section>
    <section class="tl-ops" id="tlOps"></section>
  </div>`;
  $("tlNav").addEventListener("click", onNav);
  const sc = $("tlScroll");
  sc.addEventListener("wheel", (e) => {
    e.preventDefault();
    const r = sc.getBoundingClientRect();
    setZoom(zoom * (e.deltaY < 0 ? 1.12 : 1 / 1.12), { x: e.clientX - r.left, y: e.clientY - r.top });
  }, { passive: false });
  let pan = null;
  sc.addEventListener("pointerdown", (e) => { if (e.button !== 0) return; pan = { x: e.clientX, y: e.clientY, l: sc.scrollLeft, t: sc.scrollTop }; sc.setPointerCapture(e.pointerId); sc.classList.add("pan"); e.preventDefault(); });
  sc.addEventListener("pointermove", (e) => { if (!pan) return; sc.scrollLeft = pan.l - (e.clientX - pan.x); sc.scrollTop = pan.t - (e.clientY - pan.y); });
  const endPan = () => { pan = null; sc.classList.remove("pan"); };
  sc.addEventListener("pointerup", endPan); sc.addEventListener("pointercancel", endPan);
  // the panel can be resized: the preview follows its size
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(() => {
    const w = sc.offsetWidth, h = sc.offsetHeight;
    if (w === sc._ow && h === sc._oh) return;                 // a scroll bar coming or going is not a new size
    sc._ow = w; sc._oh = h;
    clearTimeout(rsTimer); rsTimer = setTimeout(() => { if (pv && pv.shown && $("tlCanvas")) repaint(); }, 150);
  }).observe(sc);
  renderOps();
  schedulePreview(0);
}
let rsTimer = 0;
/** One line about the options of tool k, for the list of operations. */
function optsSummary(k) {
  const c = cfgOf(k), cm = t("tlCm");
  if (k === "blank") {
    const base = `${t("tlSens")}: ${t({ strict: "tlSensStrict", normal: "tlSensNormal", loose: "tlSensLoose" }[c.sens] || "tlSensNormal")}`;
    const it = previewItem();
    if (!pv || !it || pv.id !== it.id || !pv.an || !pv.blank) return base;
    return base + " · " + (pv.blank.length ? t("tlBlankDel", { k: pv.blank.length, p: pv.blank.map((x) => x + 1).join(t("tlSep")) }) : t("tlBlankNone"));
  }
  if (k === "rotate") return t({ 90: "tlRotR", "-90": "tlRotL", 180: "tlRot180" }[c.angle] || "tlRotR");
  if (k === "crop") return c.mode === "auto" ? `${t("tlCropAuto")} · ${t("tlKeep")} ${c.margin} ${cm}` : `${t("tlTop")} ${c.top} · ${t("tlBottom")} ${c.bottom} · ${t("tlLeft")} ${c.left} · ${t("tlRight")} ${c.right} ${cm}`;
  if (k === "number") return `${c.font ? FS.labelOf(c.font) + " · " : ""}${t({ n: "tlPatN", dash: "tlPatDash", total: "tlPatTotal", word: "tlPatWord", custom: "tlPatCustom" }[c.preset] || "tlPatN")} · ${t("tlSize")} ${c.size} · ${t("tlStart")} ${c.start}`;
  if (ENH.includes(k)) {
    const lv = k === "etext" || k === "ebg" || k === "eweight" ? `${t("tlLevel")} ${c.level}` : k === "eai" ? `${t("tlAiStrength")} ${c.strength}%` : "";
    const it = previewItem(), pgs = pv && it && pv.id === it.id && pv.imgPages ? pv.imgPages : null;
    const cnt = pgs ? t("tlEnhPages", { k: pgs.filter(Boolean).length, n: pgs.length }) : "";
    return [lv, ENH.find((x) => state().on[x]) === k ? cnt : ""].filter(Boolean).join(" · ") || t("tlEImgOnly");
  }
  if (k === "fromPdf" && c.fmt === "docx") return `${t("tlFmtDocx")} · ${t(c.wmode === "page" ? "tlWmPage" : "tlWmFlow")}`;
  if (k === "fromPdf") return c.fmt === "txt" ? t("tlFmtTxt") : `${t(c.fmt === "jpg" ? "tlFmtJpg" : "tlFmtPng")} · ${c.dpi} DPI`;
  if (k === "extract") return `${c.fmt.toUpperCase()} · ${t("tlMinPx")} ${c.min}`;
  if (k === "flatten") return t("tlFlatNote");
  if (k === "ocr") return t({ "ara+eng": "tlOcrAE", ara: "tlOcrAr", eng: "tlOcrEn" }[c.lang] || "tlOcrAE");
  if (k === "translate") return `${c.from === "auto" ? t("tlTrAuto") : LANGS[c.from]} → ${LANGS[c.to]} · ${c.fmt === "pdf" ? "PDF" : c.fmt === "txt" ? "TXT" : t("tlTrLayoutShort")}`;
  if (k === "compText") return t("tlCmpDescT");
  if (k === "compVis") return t("tlCmpSens") + ": " + t({ low: "tlCmpSLow", normal: "tlCmpSNorm", high: "tlCmpSHigh" }[c.sens] || "tlCmpSNorm");
  if (k === "protect") return [secrets.user ? t("tlPwOpen") : t("tlPwNoOpen"), [c.print || "", c.copy || "", c.edit || "", c.annot || ""].every(Boolean) ? "" : t("tlPermLimited")].filter(Boolean).join(" · ");
  if (k === "unprotect") return secrets.pass ? t("tlPwGiven") : t("tlPwEmpty");
  if (k === "resize") return `${{ a3: "A3", a4: "A4", a5: "A5", letter: "Letter", legal: "Legal" }[c.size]} · ${t({ auto: "tlOriAuto", p: "tlPortrait", l: "tlLandscape" }[c.ori])} · ${t(c.fit === "stretch" ? "tlFitStretch" : "tlFitFit")}`;
  if (k === "arrange") return `${t({ reverse: "tlArrRev", nup2: "tlArrN2", nup4: "tlArrN4", booklet: "tlArrBook", alt: "tlArrAlt" }[c.mode])}${c.mode === "reverse" || c.mode === "alt" ? "" : " · " + t(c.rtl ? "tlDirRtl" : "tlDirLtr")}`;
  if (k === "header") { const a = String(c.h.text || "").trim(), b = String(c.f.text || "").trim(); return [a && `${t("tlHead")}: «${a.slice(0, 20)}»`, b && `${t("tlFoot")}: «${b.slice(0, 20)}»`].filter(Boolean).join(" · ") || t("tlTextMissing"); }
  if (k === "meta") return [["title", "tlMTitle"], ["author", "tlMAuthor"], ["subject", "tlMSubject"], ["keywords", "tlMKeywords"]].filter(([f]) => c.touched && c.touched[f]).map(([f, n]) => `${t(n)}: ${String(c[f] || "").trim().slice(0, 18) || t("tlMRemoved")}`).join(" · ") || t("tlTextMissing");
  if (k === "mark") return `${c.kind === "image" ? (markImg ? markImg.name : t("tlImgMissing")) : String(c.text || "").trim() ? "«" + String(c.text).trim().slice(0, 24) + "»" : t("tlTextMissing")} · ${t(c.layout === "tile" ? "tlLayTile" : "tlLayCenter")} · \u2066${c.opacity}%\u2069`;
  return "";
}
/** The watermark has nothing to draw yet (no text, or no picture). */
const markMissing = () => { const c = cfgOf("mark"); return c.kind === "image" ? !markImg : !String(c.text || "").trim(); };
let opsTimer = 0;
function renderOpsSoon() { clearTimeout(opsTimer); opsTimer = setTimeout(() => renderOps(), 300); }
function renderOps() {
  const box = $("tlOps"); if (!box) return;
  const on = enabled(), s = state();
  const dir = platform.isTauri ? (dirNow() || t("tlNoFolder")) : t("tlBrowserOut");
  const conv = files.filter((f) => f.kind && f.kind !== "pdf");
  const items = [];
  if (conv.length) items.push([t("tlToPdf"), `${filesWord(conv.length)}${conv.some((f) => f.kind === "image") ? " · " + t("tlImgPage") + ": " + sizeLabel(cfgOf("toPdf").size) : ""}`]);
  for (const k of on) items.push([t(TNM[k]), optsSummary(k)]);
  const list = items.length
    ? `<ol class="tl-oplist">${items.map(([n, d], i) => `<li><span class="n">${i + 1}</span><div><b>${esc(n)}</b><span class="d" dir="auto">${esc(d)}</span></div></li>`).join("")}</ol>`
    : `<div class="tl-opnone">${esc(t("tlNoTools"))}</div>`;
  box.innerHTML = `<h3>${esc(t("tlOpsTitle"))}</h3>${list}
    <div class="tl-opout"><b>${esc(t("tlGOut"))}</b><span class="d" dir="auto">${esc(t(mergeOn() ? (altOn() ? "tlOutAltLong" : "tlOutMergeLong") : "tlOutSepLong"))}${s.out.cmp && s.out.cmp !== "none" ? " · " + esc(t("tlCompress")) + ": " + esc(t({ low: "tlCmpLow", mid: "tlCmpMid", high: "tlCmpHigh" }[s.out.cmp])) + " (" + s.out.cq + "% · " + s.out.cdpi + " DPI)" : ""} · ${esc(dir)}</span></div>`;
}

// ---- the five buttons (groups); the tools of the open group are rows below, each with its own tick box and options
const GROUPS = [
  { id: "file", name: "tlGFile", tools: ["toPdf", "flatten", "protect", "unprotect", "meta"] },
  { id: "pages", name: "tlGPages", tools: ["resize", "arrange", "rotate", "blank", "crop"] },
  { id: "page", name: "tlGPage", tools: ["mark", "header", "number"] },
  { id: "content", name: "tlGContent", tools: ["fromPdf", "extract", "ocr", "translate"] },
  { id: "improve", name: "tlGImprove", tools: ENH },
  { id: "compare", name: "tlGCompare", tools: CMP },
  { id: "out", name: "tlGOut", tools: [] },
];
const TNM = { rotate: "tlNmRotate", blank: "tlNmBlank", crop: "tlNmCrop", number: "tlNmNumber", mark: "tlNmMark",
  toPdf: "tlToPdf", flatten: "tlFlatten", protect: "tlProtect", unprotect: "tlUnprotect", meta: "tlMeta", resize: "tlResize", arrange: "tlArrange",
  etext: "tlEText", ebg: "tlEBg", eweight: "tlEWeight", edeskew: "tlEDeskew", einvert: "tlEInvert", eai: "tlEAi", header: "tlHeader", fromPdf: "tlFromPdf", extract: "tlExtract", ocr: "tlOcr", translate: "tlTranslate", compText: "tlCmpText", compVis: "tlCmpVis" };
/** Tools that cannot be ticked together (ticking one unticks the other). */
const EXCL = [["protect", "unprotect"]];
const groupOf = (k) => GROUPS.find((g) => g.tools.includes(k));
function renderGroups() {
  const s = state();
  $("tlStrip").innerHTML = GROUPS.map((g) => `<button type="button" class="tl-gb${g.id === s.group ? " active" : ""}" data-group="${g.id}" aria-pressed="${g.id === s.group}">${esc(t(g.name))}</button>`).join("");
}
function onStripClick(e) {
  if (busy) return;
  const it = e.target.closest("[data-group]");
  if (!it) return;
  const s = state(); s.group = it.dataset.group; save(); renderGroups(); renderTools();
}


// ---- the font box (type to search the built-in, installed and extra-folder fonts)
const BUNDLED = () => ({ sans: t("tlFsSans"), serif: t("tlFsSerif"), amiri: t("tlFsAmiri") });
function fontBox(k, c, sub) {
  const names = BUNDLED(), cur = c.font || "style:" + (names[c.style] ? c.style : "sans");
  const item = (v, n, kw = "") => `<div class="fc-item${v === cur ? " cur" : ""}" data-v="${esc(v)}" data-s="${esc((n + " " + kw).toLowerCase())}">${esc(n)}</div>`;
  const group = (label, items) => items.length ? `<div class="fc-grp" data-g="1">${esc(label)}</div>${items.join("")}` : "";
  const fams = FS.installedFamilies(), ffams = FS.folderFamilies();
  const label = c.font ? FS.labelOf(c.font) : names[c.style] || names.sans;
  let html = group(t("editFontsBundled"), Object.entries(names).map(([v, n]) => item("style:" + v, n, { sans: "sans arimo noto", serif: "serif tinos naskh", amiri: "amiri" }[v])));
  html += group(t("editFontsFolders"), ffams.map((f) => item("fam:" + f, f)));
  html += group(t("editFontsInstalled"), fams.map((f) => item("fam:" + f, f)));
  return `<div class="fcombo" data-k="${k}"${sub ? ` data-sub="${sub}"` : ""} data-cur="${esc(cur)}" data-label="${esc(label)}"><input class="fc-in" type="text" dir="ltr" spellcheck="false" autocomplete="off" value="${esc(label)}" placeholder="${esc(t("editFontSearch"))}"><div class="fc-list" hidden>${html}</div></div>`;
}
function fcFilter(box) {
  const q = box.querySelector(".fc-in").value.trim().toLowerCase();
  const items = [...box.querySelectorAll(".fc-item")];
  items.forEach((i) => { i.hidden = !(!q || i.dataset.s.includes(q)); i.classList.remove("hl"); });
  box.querySelectorAll(".fc-grp").forEach((g) => { let n = g.nextElementSibling, any = false; while (n && !n.classList.contains("fc-grp")) { if (!n.hidden) any = true; n = n.nextElementSibling; } g.hidden = !any; });
  const first = items.find((i) => !i.hidden); if (first && q) first.classList.add("hl");
}
function fcOpen(box, all) {
  const list = box.querySelector(".fc-list"), inp = box.querySelector(".fc-in");
  if (all) { inp.select(); inp.value = box.dataset.label; box.querySelectorAll(".fc-item,.fc-grp").forEach((i) => (i.hidden = false)); box.querySelectorAll(".fc-item").forEach((i) => i.classList.remove("hl")); }
  list.hidden = false;
  const r = inp.getBoundingClientRect(), rtl = document.documentElement.dir === "rtl";
  list.style.position = "fixed"; list.style.top = r.bottom + 2 + "px"; list.style.insetInlineStart = "auto";
  if (rtl) { list.style.right = Math.max(4, innerWidth - r.right) + "px"; list.style.left = "auto"; } else { list.style.left = Math.max(4, r.left) + "px"; list.style.right = "auto"; }
  list.style.maxHeight = Math.max(120, Math.min(260, innerHeight - r.bottom - 12)) + "px";
  const cur = list.querySelector(".fc-item.cur"); if (cur) cur.scrollIntoView({ block: "center" });
}
function fcClose(box) { box.querySelector(".fc-list").hidden = true; box.querySelector(".fc-in").value = box.dataset.label; }
function fcPick(box, v) {
  const k = box.dataset.k, c = box.dataset.sub ? cfgOf(k)[box.dataset.sub] : cfgOf(k);
  if (v.startsWith("style:")) { c.style = v.slice(6); c.font = ""; } else c.font = v;
  save(); touchTool(k); renderRow(k); schedulePreview(60);
}
function onFcEvent(e) {
  const box = e.target.closest && e.target.closest(".fcombo");
  if (!box) return false;
  const inp = box.querySelector(".fc-in");
  if (e.type === "focusin" && e.target === inp) { fcOpen(box, true); return true; }
  if (e.type === "focusout") { if (!(e.relatedTarget && box.contains(e.relatedTarget))) setTimeout(() => { if (box.isConnected) fcClose(box); }, 120); return true; }
  if (e.type === "input" && e.target === inp) { box.querySelector(".fc-list").hidden = false; fcFilter(box); fcOpen(box, false); e.stopPropagation(); return true; }
  if (e.type === "pointerdown") { const i = e.target.closest(".fc-item"); if (i) { e.preventDefault(); fcPick(box, i.dataset.v); return true; } return false; }
  if (e.type === "keydown" && e.target === inp) {
    const vis = [...box.querySelectorAll(".fc-item")].filter((i) => !i.hidden);
    const cur = vis.findIndex((i) => i.classList.contains("hl"));
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (box.querySelector(".fc-list").hidden) fcOpen(box, false);
      const n = vis.length ? (cur + (e.key === "ArrowDown" ? 1 : -1) + vis.length) % vis.length : -1;
      vis.forEach((i) => i.classList.remove("hl")); if (n >= 0) { vis[n].classList.add("hl"); vis[n].scrollIntoView({ block: "nearest" }); }
    } else if (e.key === "Enter") { e.preventDefault(); const pick = vis[cur] || vis[0]; if (pick) fcPick(box, pick.dataset.v); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); fcClose(box); inp.blur(); }
    e.stopPropagation(); return true;
  }
  return false;
}
/** The watermark picture: png and jpg as they are, anything else through the browser's decoder (to png). */
async function loadMarkImage(file) {
  const raw = new Uint8Array(await file.arrayBuffer());
  const jpg = raw[0] === 0xff && raw[1] === 0xd8, png = raw[0] === 0x89 && raw[1] === 0x50;
  if (png || (jpg && exifOrientation(raw) === 1)) return { name: file.name, bytes: raw, type: png ? "png" : "jpg" };
  const bmp = await createImageBitmap(new Blob([raw]), { imageOrientation: "from-image" });
  const cv = document.createElement("canvas"); cv.width = bmp.width; cv.height = bmp.height;
  cv.getContext("2d").drawImage(bmp, 0, 0); bmp.close && bmp.close();
  const blob = await new Promise((r) => cv.toBlob(r, "image/png"));
  return { name: file.name, bytes: new Uint8Array(await blob.arrayBuffer()), type: "png" };
}
function pickMarkImage() {
  const inp = document.createElement("input"); inp.type = "file"; inp.accept = "image/png,image/jpeg,image/webp,image/bmp,image/gif";
  inp.onchange = async () => {
    const f = inp.files && inp.files[0]; if (!f) return;
    try { markImg = await loadMarkImage(f); cfgOf("mark").imgName = f.name; save(); renderRow("mark"); schedulePreview(0); }
    catch (e) { console.warn(e); C.toast(t("tlImgBad")); }
  };
  inp.click();
}
const SIZE_OPTS = () => [["fit", t("tlSizeFit")], ["a4p", "A4 " + t("tlPortrait")], ["a4l", "A4 " + t("tlLandscape")], ["a5p", "A5 " + t("tlPortrait")], ["a5l", "A5 " + t("tlLandscape")], ["lp", "Letter " + t("tlPortrait")], ["ll", "Letter " + t("tlLandscape")]];
const sizeLabel = (k) => (SIZE_OPTS().find(([v]) => v === (k === "a4" ? "a4p" : k === "letter" ? "lp" : k)) || SIZE_OPTS()[0])[1];
const row = (label, inner, cls = "") => `<div class="tl-fr ${cls}"><span class="tl-lbl">${esc(label)}</span><div class="tl-in">${inner}</div></div>`;
const lab = (txt, inner) => (inner.includes("tl-seg") ? `<div class="tl-ol"><span>${esc(txt)}</span>${inner}</div>` : `<label class="tl-ol"><span>${esc(txt)}</span>${inner}</label>`);
/** The options of tool k, in a line (they wrap to more lines when needed). */
function optsHtml(k, sub) {
  const c = sub ? cfgOf(k)[sub] : cfgOf(k), d = `data-k="${k}"${sub ? ` data-sub="${sub}"` : ""}`;
  const num = (f, min, max, step = 1, unit = "", off = false) => `<input type="number" ${d} data-f="${f}" data-t="n" min="${min}" max="${max}" step="${step}" value="${esc(c[f])}"${off ? " disabled" : ""}>${unit ? `<span class="tl-unit">${esc(unit)}</span>` : ""}`;
  const select = (f, opts, re = false) => `<select ${d} data-f="${f}" ${re ? 'data-re="1"' : ""}>${opts.map(([v, l]) => `<option value="${esc(v)}" ${String(c[f]) === String(v) ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>`;
  const seg = (f, opts, re = false) => `<div class="tl-seg" ${d} data-f="${f}" ${re ? 'data-re="1"' : ""}>${opts.map(([v, l]) => `<button type="button" data-v="${esc(v)}" class="${String(c[f]) === String(v) ? "active" : ""}">${esc(l)}</button>`).join("")}</div>`;
  const keepBox = () => `<label class="tl-chk"><input type="checkbox" ${d} data-f="keepPdf" data-t="b" ${c.keepPdf ? "checked" : ""}>${esc(t("tlKeepPdf"))}</label>`;
  const color = (f) => `<input type="color" ${d} data-f="${f}" value="${esc(c[f])}">`;
  const font = () => lab(t("tlFontStyle"), fontBox(k, c, sub)) + `<label class="tl-chk"><input type="checkbox" ${d} data-f="bold" data-t="b" ${c.bold ? "checked" : ""}>${esc(t("tlBold"))}</label><label class="tl-chk"><input type="checkbox" ${d} data-f="italic" data-t="b" ${c.italic ? "checked" : ""}>${esc(t("tlItalic"))}</label>`;
  if (k === "toPdf") return lab(t("tlImgPage"), select("size", SIZE_OPTS().map(([v, l]) => [v, l])));
  if (k === "blank") return lab(t("tlSens"), select("sens", [["strict", t("tlSensStrict")], ["normal", t("tlSensNormal")], ["loose", t("tlSensLoose")]]));
  if (k === "rotate") return lab(t("tlAngle"), select("angle", [[90, t("tlRotR")], [-90, t("tlRotL")], [180, t("tlRot180")]]));
  if (k === "crop") {
    return lab(t("tlCropMode"), seg("mode", [["fixed", t("tlCropFixed")], ["auto", t("tlCropAuto")]], true))
      + (c.mode === "auto" ? lab(t("tlKeep"), num("margin", 0, 5, 0.1, t("tlCm")))
        : lab(t("tlTop"), num("top", 0, 30, 0.1)) + lab(t("tlBottom"), num("bottom", 0, 30, 0.1)) + lab(t("tlLeft"), num("left", 0, 30, 0.1)) + lab(t("tlRight"), num("right", 0, 30, 0.1)) + `<span class="tl-unit">${esc(t("tlCm"))}</span>`);
  }
  if (k === "number") {
    const grid = ["tl", "tc", "tr", "bl", "bc", "br"].map((p) => `<button type="button" data-v="${p}" class="${c.pos === p ? "active" : ""}"></button>`).join("");
    return lab(t("tlPattern"), select("preset", [["n", t("tlPatN")], ["dash", t("tlPatDash")], ["total", t("tlPatTotal")], ["word", t("tlPatWord")], ["custom", t("tlPatCustom")]], true))
      + (c.preset === "custom" ? `<input type="text" ${d} data-f="pattern" value="${esc(c.pattern)}" dir="auto" placeholder="${esc(t("tlPatCustomHint"))}">` : "")
      + lab(t("tlPosition"), `<div class="tl-pos tl-seg" ${d} data-f="pos" data-re="1" dir="ltr">${grid}</div>`)
      + lab(t("tlSize"), num("size", 5, 72, 1)) + lab(t("tlColor"), color("color")) + lab(t("tlMarginV"), num("marginV", 0, 15, 0.1, t("tlCm"))) + lab(t("tlMarginH"), num("marginH", 0, 15, 0.1, t("tlCm"), c.pos[1] === "c"))
      + lab(t("tlStart"), num("start", 0, 99999, 1)) + lab(t("tlDigits"), select("digits", [["latin", t("tlDigLatin")], ["indic", t("tlDigIndic")]])) + font();
  }
  if (k === "mark") {
    const img = c.kind === "image";
    return lab(t("tlMarkKind"), seg("kind", [["text", t("tlKText")], ["image", t("tlKImage")]], true))
      + (img
        ? `<button type="button" class="secondary small" data-ma="pickImg">${esc(t("tlPickImage"))}</button><span class="tl-unit" dir="auto">${esc(markImg ? markImg.name : t("tlImgMissing"))}</span>` + lab(t("tlImgWidth"), num("imgSize", 2, 100, 1, "%"))
        : lab(t("tlText"), `<input type="text" ${d} data-f="text" placeholder="${esc(t("tlTextHint"))}" value="${esc(c.text)}" dir="auto">`) + font() + lab(t("tlSize"), num("size", 8, 400, 1)) + lab(t("tlColor"), color("color")))
      + lab(t("tlOpacity"), `<input type="range" ${d} data-f="opacity" data-t="n" min="5" max="100" step="5" value="${esc(c.opacity)}"><span class="tl-unit">${esc(c.opacity)}%</span>`)
      + lab(t("tlAngleDeg"), num("angle", -180, 180, 5)) + seg("layout", [["center", t("tlLayCenter")], ["tile", t("tlLayTile")]]);
  }
  if (k === "etext" || k === "ebg") return lab(t("tlLevel"), select("level", [1, 2, 3, 4, 5, 6].map((n) => [n, String(n)]))) + `<span class="tl-note">${esc(t(k === "etext" ? "tlETextNote" : "tlEBgNote"))}</span>`;
  if (k === "eweight") return lab(t("tlLevel"), select("level", [1, 2, 3].map((n) => [n, String(n)]))) + `<span class="tl-note">${esc(t("tlEWeightNote"))}</span>`;
  if (k === "eai") return lab(t("tlAiStrength"), select("strength", [30, 40, 50, 60, 70, 80, 90, 100].map((n) => [n, n + "%"]))) + `<span class="tl-note">${esc(t("tlEAiNote", { mb: AI_MODEL_MB }))}</span>`;
  if (k === "edeskew") return `<span class="tl-note">${esc(t("tlEDeskewNote"))}</span>`;
  if (k === "einvert") return `<span class="tl-note">${esc(t("tlEInvertNote"))}</span>`;
  if (k === "fromPdf") return lab(t("tlFmt"), select("fmt", [["docx", t("tlFmtDocx")], ["png", t("tlFmtPng")], ["jpg", t("tlFmtJpg")], ["txt", t("tlFmtTxt")]], true))
    + (c.fmt === "docx" ? lab(t("tlWmode"), select("wmode", [["flow", t("tlWmFlow")], ["page", t("tlWmPage")]])) + `<span class="tl-note">${esc(t("tlDocxNote"))}</span>` : "")
    + (c.fmt === "txt" || c.fmt === "docx" ? "" : lab(t("tlDpi"), select("dpi", [[72, "72"], [150, "150"], [300, "300"]]))) + keepBox();
  if (k === "extract") return lab(t("tlFmt"), select("fmt", [["png", "PNG"], ["jpg", "JPG"]])) + lab(t("tlMinPx"), num("min", 1, 5000, 1, t("tlPx"))) + keepBox();
  if (k === "ocr") return lab(t("tlOcrLang"), select("lang", [["ara+eng", t("tlOcrAE")], ["ara", t("tlOcrAr")], ["eng", t("tlOcrEn")]])) + `<span class="tl-note">${esc(t("tlOcrNote"))}</span>`;
  if (k === "translate") return lab(t("tlTrFrom"), select("from", [["auto", t("tlTrAuto")], ...Object.entries(LANGS)])) + lab(t("tlTrTo"), select("to", Object.entries(LANGS))) + lab(t("tlTrFmt"), select("fmt", [["layout", t("tlTrLayout")], ["txt", t("tlTrTxt")], ["pdf", t("tlTrPdf")]])) + keepBox() + `<span class="tl-note">${esc(t("tlTrNote"))}</span>`;
  if (k === "compText") return `<label class="tl-chk"><input type="checkbox" ${d} data-f="marks" data-t="b" ${c.marks ? "checked" : ""}>${esc(t("tlCmpMarks"))}</label><label class="tl-chk"><input type="checkbox" ${d} data-f="nocase" data-t="b" ${c.nocase ? "checked" : ""}>${esc(t("tlCmpCase"))}</label><span class="tl-note">${esc(t("tlCmpNote"))}</span>`;
  if (k === "compVis") return lab(t("tlCmpSens"), select("sens", [["low", t("tlCmpSLow")], ["normal", t("tlCmpSNorm")], ["high", t("tlCmpSHigh")]])) + `<span class="tl-note">${esc(t("tlCmpNoteV"))}</span>`;
  if (k === "flatten") return `<span class="tl-note">${esc(t("tlFlatNote"))}</span>`;
  if (k === "resize") return lab(t("tlSizeTo"), select("size", [["a3", "A3"], ["a4", "A4"], ["a5", "A5"], ["letter", "Letter"], ["legal", "Legal"]]))
    + lab(t("tlOri"), select("ori", [["auto", t("tlOriAuto")], ["p", t("tlPortrait")], ["l", t("tlLandscape")]]))
    + lab(t("tlFit"), select("fit", [["fit", t("tlFitFit")], ["stretch", t("tlFitStretch")]]));
  if (k === "arrange") return lab(t("tlArrMode"), select("mode", [["reverse", t("tlArrRev")], ["nup2", t("tlArrN2")], ["nup4", t("tlArrN4")], ["booklet", t("tlArrBook")], ["alt", t("tlArrAlt")]], true))
    + (c.mode === "alt" ? `<label class="tl-chk"><input type="checkbox" ${d} data-f="rev" data-t="b" ${c.rev ? "checked" : ""}>${esc(t("tlAltRev"))}</label><span class="tl-note">${esc(files.length < 2 ? t("tlAltNeed") : t("tlAltNote"))}</span>` : "")
    + (c.mode === "reverse" || c.mode === "alt" ? "" : lab(t("tlArrDir"), select("rtl", [["true", t("tlDirRtl")], ["false", t("tlDirLtr")]])) + (c.mode === "booklet" ? "" : `<label class="tl-chk"><input type="checkbox" ${d} data-f="border" data-t="b" ${c.border ? "checked" : ""}>${esc(t("tlBorder"))}</label>`));
  if (k === "header") {
    if (!sub) return `<div class="tl-hf">${esc(t("tlHead"))}</div>${optsHtml(k, "h")}<div class="tl-hf">${esc(t("tlFoot"))}</div>${optsHtml(k, "f")}`;
    const al = (f) => `<div class="tl-seg" ${d} data-f="${f}" dir="ltr">${[["l", t("tlAlL")], ["c", t("tlAlC")], ["r", t("tlAlR")]].map(([v, l]) => `<button type="button" data-v="${v}" class="${c[f] === v ? "active" : ""}">${esc(l)}</button>`).join("")}</div>`;
    const txt = `<input type="text" ${d} data-f="text" value="${esc(c.text)}" dir="auto" placeholder="${esc(t("tlHeadHint"))}">`;
    return lab(t("tlText"), txt) + al("align")
      + lab(t("tlSize"), num("size", 5, 72, 1)) + lab(t("tlColor"), color("color")) + lab(t(sub === "h" ? "tlMarginVTop" : "tlMarginVBot"), num("marginV", 0, 15, 0.1, t("tlCm"))) + lab(t("tlMarginH"), num("marginH", 0, 15, 0.1, t("tlCm")))
      + lab(t("tlDigits"), select("digits", [["latin", t("tlDigLatin")], ["indic", t("tlDigIndic")]])) + font();
  }
  if (k === "protect") {
    const pw = (f, n) => lab(t(n), `<input type="password" ${d} data-f="${f}" data-sec="1" value="${esc(secrets[f])}" dir="ltr" autocomplete="new-password" spellcheck="false">`);
    const cb = (f, n) => `<label class="tl-chk"><input type="checkbox" ${d} data-f="${f}" data-t="b" ${c[f] ? "checked" : ""}>${esc(t(n))}</label>`;
    return pw("user", "tlPwOpen") + pw("owner", "tlPwOwner") + `<span class="tl-note">${esc(t("tlPwAllow"))}</span>` + cb("print", "tlPermPrint") + cb("copy", "tlPermCopy") + cb("edit", "tlPermEdit") + cb("annot", "tlPermAnnot") + `<span class="tl-note">${esc(t("tlProtNote"))}</span>`;
  }
  if (k === "unprotect") return lab(t("tlPwOpen"), `<input type="password" ${d} data-f="pass" data-sec="1" value="${esc(secrets.pass)}" dir="ltr" autocomplete="off" spellcheck="false">`) + `<span class="tl-note">${esc(t("tlUnprotNote"))}</span>`;
  if (k === "meta") {
    const m = metaFor(previewItem()), shown = (key) => (c.touched && c.touched[key] ? c[key] : (m && m[key]) || "");
    const f = (n, key) => lab(t(n), `<input type="text" ${d} data-f="${key}" value="${esc(shown(key))}" dir="auto">`);
    return f("tlMTitle", "title") + f("tlMAuthor", "author") + f("tlMSubject", "subject") + f("tlMKeywords", "keywords") + `<span class="tl-note">${esc(t("tlMetaNote"))}</span>`;
  }
  return "";
}
function rowHtml2(k) {
  const s = state(), name = esc(t(TNM[k]));
  if (k === "toPdf") return `<div class="tl-trow auto" data-k="toPdf"><span class="tl-tcb"><span class="tl-tnm">${name}</span></span><div class="tl-opts"><span class="tl-auto">${esc(t("tlAutoNote"))}</span>${optsHtml("toPdf")}</div></div>`;
  if (!KEYS.includes(k)) return `<div class="tl-trow soon" data-k="${k}"><label class="tl-tcb"><input type="checkbox" disabled><span class="tl-tnm">${name}</span></label><span class="tl-soon">${esc(t("tlSoon"))}</span></div>`;
  return `<div class="tl-trow${s.on[k] ? " on" : ""}${s.sel === k ? " cur" : ""}" data-k="${k}"><label class="tl-tcb"><input type="checkbox" data-on="${k}" ${s.on[k] ? "checked" : ""}><span class="tl-tnm">${name}</span></label><div class="tl-opts">${optsHtml(k)}</div></div>`;
}
/** The document information of a file (read once, kept on the file); null while unknown or for files that have none. */
function metaFor(f) {
  if (!f || f.kind !== "pdf" || f.locked || f.bad) return null;
  if (f.meta === undefined) {
    f.meta = null;
    (async () => { try { f.meta = await E.readMeta(await readable(f)); } catch { f.meta = null; } metaShow(); })();
  }
  return f.meta;
}
/** Show the selected file's information in the boxes (not while the user is typing in them). */
function metaShow() {
  if (!built) return;
  const r = $("tlSet") && $("tlSet").querySelector('.tl-trow[data-k="meta"]');
  if (!r || (document.activeElement && document.activeElement.type === "text" && r.contains(document.activeElement))) return;
  renderRow("meta");
}
function renderTools() {
  if (!built) return;
  const g = GROUPS.find((x) => x.id === state().group) || GROUPS[1];
  const isOut = g.id === "out";
  $("tlSet").hidden = isOut; $("tlOutp").hidden = !isOut;
  if (isOut) { renderOut(); return; }
  $("tlSet").innerHTML = g.tools.length ? g.tools.map(rowHtml2).join("") : `<div class="tl-empty">${esc(t("tlCompareSoon"))}</div>`;
}
function renderRow(k) { const r = $("tlSet").querySelector(`.tl-trow[data-k="${k}"]`); if (r) r.outerHTML = rowHtml2(k); }
function touchTool(k) {
  const s = state();
  if (s.sel === k) return;
  s.sel = k; save();
  $("tlSet").querySelectorAll(".tl-trow").forEach((r) => r.classList.toggle("cur", r.dataset.k === k));
  schedulePreview(60);
}
function onField(e) {
  const el = e.target.closest("[data-f]");
  if (!el || el.classList.contains("tl-seg") || !el.dataset.k) return;
  const k = el.dataset.k, c = el.dataset.sub ? cfgOf(k)[el.dataset.sub] : cfgOf(k), f = el.dataset.f;
  let v = el.type === "checkbox" ? el.checked : el.value;
  if (el.dataset.sec) { secrets[f] = el.value; if (k === "unprotect") relock(); renderOpsSoon(); return; }
  if (f === "rtl") v = v === "true";
  if (el.dataset.t === "n") { v = parseFloat(v); if (!Number.isFinite(v)) return; }
  c[f] = v;
  if (k === "meta") (c.touched = c.touched || {})[f] = true;
  if (k === "toPdf") { if (e.type === "change") { save(); pv = null; schedulePreview(60); } return; }
  if (f === "opacity") { const u = el.parentElement.querySelector(".tl-unit"); if (u) u.textContent = v + "%"; }
  const isText = el.type === "text" || el.type === "number" || el.type === "range" || el.type === "color";
  if (e.type === "change" || isText) save();
  touchTool(k);
  if (e.type === "change" && el.dataset.re) renderRow(k);
  if (e.type === "change" || isText) schedulePreview(isText && e.type === "input" ? 220 : 60);
}
function onSegClick(e) {
  const b = e.target.closest(".tl-seg button[data-v]");
  if (!b) return;
  const seg = b.closest(".tl-seg"), k = seg.dataset.k;
  if (!k) return;
  (seg.dataset.sub ? cfgOf(k)[seg.dataset.sub] : cfgOf(k))[seg.dataset.f] = b.dataset.v;
  save(); touchTool(k);
  if (seg.dataset.re) renderRow(k); else seg.querySelectorAll("button").forEach((x) => x.classList.toggle("active", x === b));
  schedulePreview(60);
}
function onTickChange(e) {
  const el = e.target.closest("input[data-on]");
  if (!el || busy) return false;
  const k = el.dataset.on, s = state();
  s.on[k] = el.checked;
  if (el.checked) {
    for (const pair of EXCL) if (pair.includes(k)) for (const o of pair) if (o !== k && s.on[o]) { s.on[o] = false; renderRow(o); C.toast(t("tlExclusive", { a: t(TNM[k]), b: t(TNM[o]) })); }
  }
  const r = el.closest(".tl-trow"); if (r) r.classList.toggle("on", el.checked);
  s.sel = k; save();
  $("tlSet").querySelectorAll(".tl-trow").forEach((x) => x.classList.toggle("cur", x.dataset.k === k));
  if (k === "unprotect") relock();
  if (k === "eai" && el.checked) aiPrep = aiTick(el).finally(() => { aiPrep = null; });      // the model is asked for and downloaded now, at the tick
  schedulePreview(60);
  return true;
}
/** The smart improvement was ticked: when the model is not on this computer, ask and download it now (declined or failed: the tick goes off). */
async function aiTick(el) {
  const off = (msg) => {
    const s = state(); s.on.eai = false; el.checked = false;
    const r = el.closest(".tl-trow"); if (r) r.classList.remove("on");
    save(); renderOps(); if (msg) C.toast(msg);
  };
  if (!(await askAi())) { off(); return; }
  if (await modelReady()) return;
  setInfo(t("tlAiDl", { p: 0 }), false);
  try { await prepareAi((f) => setInfo(t("tlAiDl", { p: Math.round(f * 100) }), false)); }
  catch (e) { console.warn(e); off(t("tlAiFail")); }
}

// ---- the options of the output
const dirNow = () => C.settings.toolsOut || "";
/** The naming as the engine wants it: a word never typed is the default word of the current language. */
const effNaming = () => { const nm = state().out.naming; return { ...nm, text: nm.text ?? t("tlDefSuffix") }; };
function exampleName() {
  const f = files.find((x) => x.id === sel.id) || files[0];
  const stem = f ? f.outName || f.name : t("tlExampleName");
  return E.outName(stem, effNaming(), 0, null, words()) + ".pdf";
}
function renderOut() {
  if (!built) return;
  const o = state().out, nm = o.naming, tauri = platform.isTauri;
  const NM = [["none", t("tlNmNone")], ["prefix", t("tlNmPrefix")], ["suffix", t("tlNmSuffix")], ["seq", t("tlNmSeq")]];
  $("tlOutp").innerHTML = `<div class="tl-outwrap"><div class="tl-outopts">
    ${row(t("tlOutType"), `<div class="tl-seg" data-o="merge">${[[0, t("tlOutSep")], [1, t("tlOutMerge")]].map(([v, l]) => `<button type="button" data-v="${v}" ${altOn() ? "disabled" : ""} class="${(mergeOn() ? 1 : 0) === v ? "active" : ""}">${esc(l)}</button>`).join("")}</div>`)}
    ${altOn() ? row("", `<span class="tl-note">${esc(t("tlAltFromArr"))}</span>`) : ""}
    ${row(t("tlCompress"), `<div class="tl-seg" data-o="cmp">${[["none", t("tlCmpNone")], ["low", t("tlCmpLow")], ["mid", t("tlCmpMid")], ["high", t("tlCmpHigh")]].map(([v, l]) => `<button type="button" data-v="${v}" class="${o.cmp === v ? "active" : ""}">${esc(l)}</button>`).join("")}</div>`)}
    ${o.cmp !== "none" ? row("", lab(t("tlCQuality"), `<input type="number" data-o="cq" min="10" max="95" step="5" value="${esc(o.cq)}"><span class="tl-unit">%</span>`) + lab(t("tlCDpi"), `<input type="number" data-o="cdpi" min="36" max="600" step="10" value="${esc(o.cdpi)}"><span class="tl-unit">DPI</span>`) + lab(t("tlCMode"), `<select data-o="cmode">${[["color", t("tlCColor")], ["gray", t("tlCGray")], ["bw", t("tlCBw")]].map(([v, l]) => `<option value="${v}" ${o.cmode === v ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>`)) + `<div class="tl-note" style="padding:0 4px 6px">${esc(t("tlCNote"))}</div>` : ""}
    ${row(t("tlNaming"), `<select data-o="nmode">${NM.map(([v, l]) => `<option value="${v}" ${nm.mode === v ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>`
      + (nm.mode === "prefix" || nm.mode === "suffix" ? `<input type="text" data-o="ntext" value="${esc(effNaming().text)}" dir="auto" placeholder="${esc(t("tlNmWord"))}">`
        : nm.mode === "seq" ? `<input type="number" data-o="nstart" min="0" max="99999" step="1" value="${esc(nm.start)}" title="${esc(t("tlNmStart"))}"><span class="tl-unit">${esc(t("tlNmStart"))}</span>` : "") )}
    <div class="tl-ex" id="tlEx" dir="auto">${esc(t("tlExample"))}: <span dir="auto">${esc(exampleName())}</span></div>
    ${row(t("tlOutFolder"), tauri ? `<input type="text" readonly id="tlDirIn" class="tl-dirin" dir="ltr" value="${esc(dirNow())}" placeholder="${esc(t("tlNoFolder"))}" title="${esc(dirNow())}"><button class="secondary small" data-oa="pickOut">${esc(t("tlAddDir"))}</button><button class="secondary small" data-oa="clearOut" ${dirNow() ? "" : "disabled"}>${esc(t("tlDelDir"))}</button>` : `<span class="tl-unit">${esc(t("tlBrowserOut"))}</span>`)}
    </div><div class="tl-foot" id="tlFoot"></div></div>`;
  renderFoot(); renderOps();
}
function updateExample() { const ex = $("tlEx"); if (ex) ex.innerHTML = `${esc(t("tlExample"))}: <span dir="auto">${esc(exampleName())}</span>`; }
function onOutField(e) {
  const el = e.target.closest("[data-o]");
  if (!el || el.classList.contains("tl-seg")) return;
  const o = state().out, nm = o.naming, a = el.dataset.o;
  if (a === "cq" || a === "cdpi") { o[a] = Math.max(a === "cq" ? 10 : 36, Math.min(a === "cq" ? 95 : 600, +el.value || 0)); save(); renderOps(); return; }
  if (a === "cmode") { o.cmode = el.value; save(); renderOps(); return; }
  if (a === "nmode") { nm.mode = el.value; save(); renderOut(); renderFoot(); return; }
  if (a === "ntext") nm.text = el.value;
  else if (a === "nstart") nm.start = Math.max(0, Math.floor(+el.value || 0));
  save();
  updateExample();
}
async function onOutClick(e) {
  const b = e.target.closest(".tl-seg[data-o=merge] button[data-v]");
  const cb = e.target.closest(".tl-seg[data-o=cmp] button[data-v]");
  if (cb) { if (busy) return; const o = state().out, v = cb.dataset.v; o.cmp = v; if (v !== "none") Object.assign(o, { low: { cq: 85, cdpi: 200 }, mid: { cq: 70, cdpi: 150 }, high: { cq: 50, cdpi: 100 } }[v]); save(); renderOut(); renderFoot(); return; }
  if (b) { if (busy) return; const v = +b.dataset.v; state().out.merge = v >= 1; save(); renderOut(); renderFoot(); return; }
  const a = e.target.closest("[data-oa]");
  if (!a || busy) return;
  if (a.dataset.oa === "pickOut") { const d = await platform.pickFolder(); if (d) { C.settings.toolsOut = d; C.saveSettings(); renderOut(); renderFoot(); } }
  else if (a.dataset.oa === "clearOut") { C.settings.toolsOut = ""; C.saveSettings(); renderOut(); renderFoot(); }
}

// ---- the preview
let pvTimer = 0;
function schedulePreview(ms = 120) { clearTimeout(pvTimer); pvTimer = setTimeout(drawPreview, ms); }
const previewItem = () => files.find((f) => f.id === sel.id && !f.locked && !f.bad) || files.find((f) => !f.locked && !f.bad) || null;
async function ensurePv(item) {
  if (pv && pv.id === item.id) return pv;
  const bytes = await readable(item);
  if (E.isEncrypted(bytes)) throw new Error("ENCRYPTED");
  const doc = await PL.PDFDocument.load(bytes, { updateMetadata: false });
  pv = { id: item.id, bytes, doc, n: doc.getPageCount(), page: (views.get(item.id) || {}).page || 0, an: null, shown: null };
  return pv;
}
function setInfo(text, showCanvas) {
  const cv = $("tlCanvas"), info = $("tlInfo");
  if (!cv) return;
  cv.style.visibility = showCanvas ? "visible" : "hidden";
  info.textContent = text || "";
  info.hidden = !text;
}
let zoomAnchor = null, zoomTimer = 0;
/** Zoom to z; with an anchor ({x, y} inside the preview) the point under it stays under it. */
function setZoom(z, anchor) {
  const sc = $("tlScroll"), old = zoom;
  zoom = Math.max(0.5, Math.min(6, Math.round(z * 100) / 100));
  if (zoom === old) return;
  if (sc) zoomAnchor = anchor ? { x: anchor.x, y: anchor.y, fx: (sc.scrollLeft + anchor.x) / Math.max(1, sc.scrollWidth), fy: (sc.scrollTop + anchor.y) / Math.max(1, sc.scrollHeight) } : null;
  updateNavZoom();
  // at once: the picture on screen is stretched to the new size (and the point under the mouse stays), the sharp picture follows when the wheel rests
  const cv = $("tlCanvas");
  if (cv && cv._z0) { cv.style.width = Math.round(cv._w0 * zoom / cv._z0) + "px"; cv.style.height = Math.round(cv._h0 * zoom / cv._z0) + "px"; applyAnchor(); }
  clearTimeout(zoomTimer);
  zoomTimer = setTimeout(() => { if (pv && pv.shown) repaint(); else schedulePreview(0); }, 140);
}
function updateNavZoom() { const z = $("tlZoomV"); if (z) z.textContent = Math.round(zoom * 100) + "%"; }
async function repaint() { const tok = ++pvTok; try { await paintBytes(pv.shown, tok); } catch (e) { console.warn(e); } }
function applyAnchor() {
  const sc = $("tlScroll"), a = zoomAnchor; zoomAnchor = null;
  if (sc && a) { sc.scrollLeft = a.fx * sc.scrollWidth - a.x; sc.scrollTop = a.fy * sc.scrollHeight - a.y; }
}
async function paintBytes(bytes, tok) {
  const cv = $("tlCanvas");
  if (!cv) return;
  const sc = cv.parentElement;
  // the opened page is kept while the same picture is repainted (zoom, panel resize): only the drawing is repeated
  if (!pvDoc || pvDoc.bytes !== bytes) {
    const old = pvDoc; pvDoc = null;
    if (old) { try { old.pdf.destroy(); } catch { /* ignore */ } }
    const pdf0 = await loadDocument(bytes.slice()).promise;
    if (tok !== pvTok) { try { pdf0.destroy(); } catch { /* ignore */ } return; }
    pvDoc = { bytes, pdf: pdf0, page: await pdf0.getPage(1) };
  }
  {
    const page = pvDoc.page;
    const v0 = page.getViewport({ scale: 1 });
    const bw = Math.max(80, sc.offsetWidth - 24), bh = Math.max(80, sc.offsetHeight - 24);     // the whole box: the base size must not change when a scroll bar appears or goes
    const css = Math.min(bw / v0.width, bh / v0.height) * zoom, dpr = window.devicePixelRatio || 1;
    let k = css * dpr;
    const cap = 4096 / Math.max(v0.width, v0.height);
    if (k > cap) k = cap;
    const vp = page.getViewport({ scale: k });
    if (tok !== pvTok) return;
    const off = document.createElement("canvas");
    off.width = Math.ceil(vp.width); off.height = Math.ceil(vp.height);
    await page.render({ canvasContext: off.getContext("2d"), viewport: vp }).promise;
    if (tok !== pvTok) return;
    if (!cv.isConnected) return;
    cv.width = off.width; cv.height = off.height;
    cv.style.width = Math.round(v0.width * css) + "px"; cv.style.height = Math.round(v0.height * css) + "px";
    cv.getContext("2d").drawImage(off, 0, 0);
    cv._z0 = zoom; cv._w0 = Math.round(v0.width * css); cv._h0 = Math.round(v0.height * css);
    applyAnchor();
    if (pendingScroll) { sc.scrollLeft = pendingScroll.x; sc.scrollTop = pendingScroll.y; pendingScroll = null; }
  }
}
let pvDoc = null;
/** The line under the preview: arrows, "page x of y", zoom. info = {label, prev, next} (the arrows are on while the preview can move). */
function navHtml(item, info) {
  const zoomBtns = `<span class="tl-zoom"><button data-z="-1" title="${esc(t("tlZoomOut"))}" aria-label="${esc(t("tlZoomOut"))}">${icon("minus")}</button><span id="tlZoomV">${Math.round(zoom * 100)}%</span><button data-z="1" title="${esc(t("tlZoomIn"))}" aria-label="${esc(t("tlZoomIn"))}">${icon("plus")}</button><button data-z="0" class="txt" title="${esc(t("tlZoomFit"))}">${esc(t("tlZoomFit"))}</button></span>`;
  if (!info) return `<span class="tl-pn"></span>${zoomBtns}`;
  return `<button data-n="-1" title="${esc(t("tlPrevPrev"))}" ${info.prev ? "" : "disabled"}>${icon("next")}</button><span class="tl-pn" title="${esc(info.label)}">${esc(info.label)}</span><button data-n="1" title="${esc(t("tlPrevNext"))}" ${info.next ? "" : "disabled"}>${icon("prev")}</button>${zoomBtns}`;
}
/** Blank pages of the shown file (0-based) under the chosen sensitivity, and the pages that stay. */
function blankSplit(p) {
  const lim = E.BLANK_LIMIT[cfgOf("blank").sens] ?? E.BLANK_LIMIT.normal;
  const blank = [], kept = [];
  p.an.forEach((a, i) => (a && a.ink < lim ? blank : kept).push(i));
  return { blank, kept };
}
const setNav = (h) => { const n = $("tlNav"); if (n) n.innerHTML = h; };
async function drawPreview() {
  if (!built || !$("toolsView") || $("toolsView").hidden) return;
  if (aiPrep) { try { await aiPrep; } catch { /* the tick was undone */ } }          // the model is being downloaded: nothing to show before it is here
  const nav = $("tlNav");
  if (!nav) return;                                   // the properties panel is not showing the preview
  const tok = ++pvTok;
  // the preview shows what the tools that are switched on do to the page (the watermark waits for its text)
  const act = enabled(), blankOn = act.includes("blank"), cfgs = {};
  const arrOn = act.includes("arrange") && !altOn();          // "arrange" changes how many pages there are: the preview then shows the result
  for (const x of act) if (x !== "blank" && !EXPORTS.includes(x) && !ENH.includes(x) && !(x === "mark" && markMissing()) && !(x === "arrange" && altOn())) cfgs[x] = runCfg(x);
  const enh = enhCfg(); if (enh && (enh.ai || enh.text || enh.bg || enh.weight || enh.deskew || enh.invert)) cfgs.enhance = enh;
  const item = previewItem();
  if (pv) pv.shown = null;
  if (!item) { setInfo(t("tlPrevEmpty"), false); setNav(""); return; }
  try {
    const p = await ensurePv(item);
    if (tok !== pvTok) return;
    let src = null, info = null, list = null;
    if (blankOn) {
      if (!p.an) {
        setNav(navHtml(item, null));
        setInfo(t("tlBlankScan"), false);
        p.anP ||= analyze(p.bytes, { stop: () => pv !== p, onPage: (i, n) => { if (pv === p && pvTok === p.scanTok && i % 8 === 0) setInfo(`${t("tlBlankScan")} ${i}/${n}`, false); } });
        p.scanTok = tok;
        try { p.an = await p.anP; } catch (e) { p.anP = null; if (String(e && e.message) === "STOPPED") return; throw e; }
        if (tok !== pvTok) return;
      }
      const { blank, kept } = blankSplit(p);
      p.kept = kept;
      if (p.blankKey !== blank.join(",")) { p.blankKey = blank.join(","); p.blank = blank; renderOps(); }
      if (!kept.length) { setNav(navHtml(item, null)); setInfo(t("tlErrAllBlank"), false); return; }
      if (!arrOn && !kept.includes(p.page)) p.page = kept.find((x) => x >= p.page) ?? kept[kept.length - 1];
      const pos = arrOn ? 0 : kept.indexOf(p.page);
      const note = blank.length ? t("tlBlankNav", { k: blank.length, p: blank.map((x) => x + 1).join(t("tlSep")) }) : t("tlBlankNone");
      src = p.page;
      info = { label: `${t("tlPrevPage", { p: pos + 1, n: kept.length })} · ${note}`, prev: pos > 0, next: pos < kept.length - 1 };
      if (arrOn) {                                                       // arranged: the pages that stay are arranged, the preview moves through the result
        const nres = E.arrangeCount(cfgs.arrange.mode, kept.length);
        p.kept = null; p.page = Math.max(0, Math.min(p.page, nres - 1)); src = p.page; list = kept;
        info = { label: `${t("tlPrevPage", { p: p.page + 1, n: nres })} · ${note}`, prev: p.page > 0, next: p.page < nres - 1 };
      }
    } else {
      p.kept = null;
      p.page = Math.max(0, Math.min(p.page, p.n - 1));
      src = p.page;
      info = { label: t("tlPrevPage", { p: p.page + 1, n: p.n }), prev: p.page > 0, next: p.page < p.n - 1 };
      if (arrOn) {
        const nres = E.arrangeCount(cfgs.arrange.mode, p.n);
        p.page = Math.max(0, Math.min(p.page, nres - 1)); src = p.page; list = Array.from({ length: p.n }, (_, i) => i);
        info = { label: t("tlPrevPage", { p: p.page + 1, n: nres }), prev: p.page > 0, next: p.page < nres - 1 };
      }
    }
    if (altOn() && info) info = { ...info, label: `${info.label} · ${t("tlPrevNoAlt")}` };       // interleaving is between files: the preview shows the file as it is
    if (enh && !p.imgPages && !p.imgP) {                          // which pages are pictures: counted once per file, for the operations list
      p.imgP = scanImagePages(p.bytes, () => pv !== p).then((r) => { if (pv === p) { p.imgPages = r; renderOps(); } }).catch(() => { p.imgP = null; });
    }
    // the neural network: slow, so it works on the shown page only, in the background, and what it made is kept for this page
    const want = enh && enh.ai ? `${item.id}:${p.bytes.length}:${arrOn ? "a" : ""}:${src}` : null;
    aiWant = want;
    if (!want) releaseAi();                                     // the engine is not needed: its memory goes back
    let aiTimer = 0;
    if (want) aiTimer = setTimeout(() => { if (tok === pvTok) setInfo(t("tlAiPrev", { p: 0 }), false); }, 500);
    let out;
    try {
      out = await E.previewPage(p.doc, p.bytes, src, cfgs, hooks(want ? {
        stop: () => tok !== pvTok, aiShared: true, aiKey: want, aiStop: () => aiWant !== want,
        onAiTile: (a, b) => { if (tok === pvTok) setInfo(t("tlAiPrev", { p: Math.round((a / Math.max(1, b)) * 100) }), false); },
      } : {}), arrOn ? { list } : null);
    } finally { clearTimeout(aiTimer); }
    if (tok !== pvTok) return;
    await paintBytes(out, tok);
    if (tok !== pvTok) return;
    p.shown = out;
    setInfo("", true);
    setNav(navHtml(item, info));
  } catch (e) {
    if (tok !== pvTok) return;
    const m = String(e && e.message || e);
    setInfo(/AIDOWNLOAD|AIENGINE|AIMODEL/.test(m) ? t("tlAiFail") : m === "NOTEXT" ? t("tlTextMissing") : m === "ENCRYPTED" ? t("tlErrEncrypted") : m === "RANGE" ? t("tlErrRange") : t("tlPrevBad"), false);
    if (!/NOTEXT|RANGE|ENCRYPTED/.test(m)) console.warn(e);
  }
}
function onNav(e) {
  const z = e.target.closest("button[data-z]");
  if (z) { const d = +z.dataset.z; setZoom(d === 0 ? 1 : d > 0 ? zoom * 1.25 : zoom / 1.25); return; }
  const b = e.target.closest("button[data-n]");
  if (!b || !pv) return;
  const d = +b.dataset.n;
  if (pv.kept && enabled().includes("blank")) { const pos = pv.kept.indexOf(pv.page); pv.page = pv.kept[Math.max(0, Math.min(pv.kept.length - 1, pos + d))]; }
  else pv.page += d;
  schedulePreview(0);
}

// ---- the files
function totalSize() { return files.reduce((s, f) => s + (f.size || 0), 0); }
/** null when the file's choice of pages fits it, else the reason. */
function selProblem(f) {
  if (f.pages == null) return null;
  if (f.sel.mode === "bookmarks" && !f.hasOutline) return "NOBOOKMARKS";
  try { if (f.sel.mode !== "bookmarks") E.partsOf(f.pages, f.sel, []); } catch (e) { return String(e.message); }
  return null;
}
function statusHtml(f) {
  if (f.state === "run") return `<span class="tl-st run"><span class="tl-bar${f.pct != null ? " det" : ""}"><i${f.pct != null ? ` style="width:${Math.round(f.pct)}%"` : ""}></i></span><span class="tx">${esc(f.step || t("tlRunning"))}</span></span>`;
  if (f.state === "done") return `<span class="tl-st ok">${icon("checkc")}<span class="tx">${esc(f.msg || t("tlDone"))}</span></span>`;
  if (f.state === "fail") return `<span class="tl-st bad" title="${esc(f.msg)}">${icon("warn")}<span class="tx">${esc(f.msg || t("tlFail"))}</span></span>`;
  if (f.locked || f.bad) return `<span class="tl-st bad" title="${esc(f.msg)}">${icon("warn")}<span class="tx">${esc(f.msg)}</span></span>`;
  if (f.state === "skip") return `<span class="tl-st"><span class="tx">${esc(t("tlSkipped"))}</span></span>`;
  if (f.kind && f.kind !== "pdf") return `<span class="tl-st conv" title="${esc(t("tlWillConvertTip"))}"><span class="tx">${esc(t("tlWillConvert"))}</span></span>`;
  return `<span class="tl-st"></span>`;
}
function pgHtml(f) {
  const m = f.sel.mode;
  const O = [["all", t("tlPgAll")], ["single", t("tlPgSingle")], ["odd", t("tlPgOdd")], ["even", t("tlPgEven")], ["every", t("tlPgEvery")], ["bookmarks", t("tlPgBook")], ["range", t("tlPgRange")]];
  const dis = busy || f.locked || f.bad ? "disabled" : "";
  const bad = selProblem(f) ? " bad" : "";
  let x = "";
  if (m === "every") x = `<input type="number" data-pg="n" min="1" max="9999" step="1" value="${esc(f.sel.n)}" ${dis} title="${esc(t("tlPgEveryN"))}">`;
  else if (m === "bookmarks") x = `<select data-pg="level" ${dis} title="${esc(t("tlPgLevel"))}">${[1, 2, 3, 4].map((l) => `<option value="${l}" ${+f.sel.level === l ? "selected" : ""}>${esc(t("tlPgLevelN", { n: l }))}</option>`).join("")}</select>`;
  else if (m === "range") x = `<input type="text" data-pg="range" dir="ltr" value="${esc(f.sel.range)}" placeholder="${esc(t("tlRangeHint"))}" ${dis}>`;
  return `<span class="tl-pg${bad}"><select data-pg="mode" ${dis}>${O.map(([v, l]) => `<option value="${v}" ${m === v ? "selected" : ""} ${v === "bookmarks" && !f.hasOutline && f.pages != null ? "disabled" : ""}>${esc(l)}</option>`).join("")}</select>${x}</span>`;
}
function rowHtml(f) {
  const cur = f.id === (previewItem() || {}).id;
  const i = files.indexOf(f);
  return `<div class="tl-row${cur ? " cur" : ""}${f.state === "run" ? " run" : ""}" data-id="${f.id}" >
    <span class="tl-grip" title="${esc(t("tlDrag"))}">${icon("grip")}</span>
    <span class="tl-name" title="${esc(f.name)}">${esc(f.name)}</span>
    <span class="tl-meta">${f.pages != null ? esc(pagesWord(f.pages)) : f.locked || f.bad ? "" : esc(t("tlCounting"))}</span>
    <span class="tl-meta">${f.size ? esc(fmtSize(f.size)) : ""}</span>
    ${pgHtml(f)}
    ${statusHtml(f)}
    <button class="icon-btn small" data-a="up" title="${esc(t("tlMoveUp"))}" aria-label="${esc(t("tlMoveUp"))}" ${busy || i === 0 ? "disabled" : ""}>${icon("up")}</button>
    <button class="icon-btn small" data-a="down" title="${esc(t("tlMoveDown"))}" aria-label="${esc(t("tlMoveDown"))}" ${busy || i === files.length - 1 ? "disabled" : ""}>${icon("down")}</button>
    <button class="icon-btn small" data-a="rm" title="${esc(t("tlRemove"))}" aria-label="${esc(t("tlRemove"))}" ${busy ? "disabled" : ""}>${icon("close")}</button>
  </div>`;
}
let rafId = 0;
function renderFiles() { if (!built) return; if (busy) { touch(); return; } if (rafId) return; rafId = requestAnimationFrame(() => { rafId = 0; paintFiles(); metaShow(); }); }
/** While a job runs only the changing parts are redrawn, so nothing is replaced under the mouse. */
function touch() {
  const box = $("tlFiles"); if (!box) return;
  for (const f of files) {
    const r = box.querySelector(`.tl-row[data-id="${f.id}"]`); if (!r) continue;
    r.classList.toggle("run", f.state === "run");
    const s = r.querySelector(".tl-st"); if (s) s.outerHTML = statusHtml(f);
  }
  renderFoot();
}
function paintFiles() {
  const box = $("tlFiles"); if (!box) return;
  const n = files.length, tauri = platform.isTauri;
  const total = files.reduce((s, f) => s + (f.pages || 0), 0);
  const keep = box.querySelector(".tl-list"), top = keep ? keep.scrollTop : 0;
  box.innerHTML = `
    <div class="tl-fhead">
      <span class="tl-add">
        <button class="secondary small" data-a="addFiles" ${busy ? "disabled" : ""}>${icon("plus")}<span>${esc(t("tlAddFiles"))}</span></button>
        ${tauri ? `<button class="secondary small" data-a="addDir" ${busy ? "disabled" : ""}>${icon("folder")}<span>${esc(t("tlAddFolder"))}</span></button>` : ""}
        <button class="secondary small" data-a="addOpen" ${busy ? "disabled" : ""}>${icon("file")}<span>${esc(t("tlFromOpen"))}</span></button>
        <button class="secondary small" data-a="clear" ${busy || !n ? "disabled" : ""}>${icon("trash")}<span>${esc(t("tlClear"))}</span></button>
      </span>
      <span class="tl-sub">${n ? esc(filesWord(n)) + " · " + esc(fmtSize(totalSize())) + (total ? " · " + esc(pagesWord(total)) : "") : ""}</span>
    </div>
    <div class="tl-list">${n ? files.map(rowHtml).join("") : `<div class="tl-empty">${esc(t("tlEmptyList"))}</div>`}</div>`;
  const l = box.querySelector(".tl-list"); if (l) l.scrollTop = top;
  updateExample();
  renderFoot();
  renderOps();
}
async function onFilesClick(e) {
  const b = e.target.closest("[data-a]");
  const rowEl = e.target.closest(".tl-row[data-id]");
  if (!b) {
    if (rowEl && !busy && !e.target.closest("select, input")) {
      const nid = +rowEl.dataset.id;
      if (nid !== (previewItem() || {}).id) { saveView(); sel.id = nid; showView(nid); }
      sel.id = nid; pv = pv && pv.id === sel.id ? pv : null;
      $("tlFiles").querySelectorAll(".tl-row").forEach((x) => x.classList.toggle("cur", x === rowEl));
      schedulePreview(0); updateExample(); metaShow();
    }
    return;
  }
  const a = b.dataset.a;
  if (a === "addFiles") { const refs = await platform.pickPdfFiles({ tools: true }); if (refs && refs.length) await addRefs(refs); }
  else if (a === "addDir") await addFolder();
  else if (a === "addOpen") addFromOpen();
  else if (a === "clear") { files = []; pv = null; views.clear(); forgetAi(); summary = ""; renderFiles(); schedulePreview(0); }
  else if (a === "rm") { views.delete(+rowEl.dataset.id); forgetAi(rowEl.dataset.id + ":"); files = files.filter((f) => f.id !== +rowEl.dataset.id); if (pv && !files.some((f) => f.id === pv.id)) pv = null; renderFiles(); schedulePreview(0); }
  else if (a === "up" || a === "down") {
    const i = files.findIndex((f) => f.id === +rowEl.dataset.id), j = a === "up" ? i - 1 : i + 1;
    if (i >= 0 && j >= 0 && j < files.length) { [files[i], files[j]] = [files[j], files[i]]; renderFiles(); }
  }
}
function onFilesField(e) {
  const el = e.target.closest("[data-pg]");
  const rowEl = e.target.closest(".tl-row[data-id]");
  if (!el || !rowEl || busy) return;
  const f = files.find((x) => x.id === +rowEl.dataset.id); if (!f) return;
  const k = el.dataset.pg;
  if (k === "mode") { if (e.type !== "change") return; f.sel.mode = el.value; renderFiles(); return; }
  f.sel[k] = k === "range" ? el.value : Math.max(1, Math.floor(+el.value || 1));
  const w = rowEl.querySelector(".tl-pg"); if (w) w.classList.toggle("bad", !!selProblem(f));
  renderFoot();
}
async function addFolder() {
  const dir = await platform.pickFolder();
  if (!dir) return;
  const paths = await platform.listPdfs(dir);
  if (!paths.length) { C.toast(t("tlNoPdfs")); return; }
  await addItems(paths.map((p) => ({ name: baseName(p), ref: { path: p, name: baseName(p) } })));
}
function addFromOpen() {
  const tabs = C.tabs().filter((x) => !x.closed);
  const body = tabs.length ? `<div class="tl-open">${tabs.map((x, i) => `<label class="tl-openrow"><input type="checkbox" data-i="${i}" checked><span dir="auto">${esc(x.name)}</span></label>`).join("")}</div><p class="tl-note">${esc(t("tlOpenNote"))}</p>` : `<p>${esc(t("tlOpenNone"))}</p>`;
  C.openModal(t("tlOpenTitle"), body, [
    ...(tabs.length ? [{ label: t("tlAddSel"), cls: "primary", run: async () => {
      const picked = [...document.querySelectorAll("#modalBody input[data-i]")].filter((c) => c.checked).map((c) => tabs[+c.dataset.i]);
      C.closeModal();
      await addItems(picked.map((x) => {
        const r = x.ref || {};
        return r.path || r.file ? { name: x.name, ref: { path: r.path, file: r.file, name: x.name } } : { name: x.name, bytes: x.baseBytes, size: x.baseBytes.length };
      }));
    } }] : []),
    { label: t("cancel"), cls: "secondary", run: () => C.closeModal() },
  ]);
}


// ---- the summary and the buttons at the bottom
function sumLine() {
  const s = state(), on = enabled();
  if (!files.length) return t("tlSumNone");
  const tools = on.length ? on.map((k) => t(TNM[k])).join(" + ") : t("tlNoTools");
  const dir = platform.isTauri ? (dirNow() || t("tlNoFolder")) : t("tlBrowserOut");
  return t("tlSumLine", { tools, files: filesWord(files.length), mode: t(mergeOn() ? (altOn() ? "tlOutAltLong" : "tlOutMergeLong") : "tlOutSepLong"), dir });
}
function progText() {
  const n = files.length, done = files.filter((f) => f.state === "done").length, bad = files.filter((f) => f.state === "fail").length;
  const cur = files.find((f) => f.state === "run");
  const finished = done + bad;
  return { pct: n ? Math.round((finished / n) * 100) : 0, text: t("tlProgress", { i: Math.min(n, finished + 1), n, step: cur ? cur.step || t("tlRunning") : "" }) };
}
/** The progress / result text is changed in place; the buttons are only rebuilt when they really change (so a click on one is never lost to a redraw). */
function renderFoot() {
  const box = $("tlFoot"); if (!box) return;
  const n = files.length;
  let mid = "", cls = "tl-prog";
  if (busy) { const p = progText(); mid = `<div class="tl-pbar"><i style="width:${p.pct}%"></i></div><span>${esc(p.text)}</span>`; }
  else if (summary) mid = `<span>${esc(summary)}</span>${lastDir && platform.isTauri ? `<button class="secondary small" data-a="openDir">${esc(t("tlOpenFolder"))}</button>` : ""}`;
  else mid = `<span>${esc(files.length ? "" : t("tlSumNone"))}</span>`;
  const key = `${busy ? 1 : 0}|${n ? 1 : 0}|${getLang()}`;
  if (box.dataset.key !== key) {
    box.dataset.key = key;
    box.innerHTML = `<div class="${cls}"></div><span class="tl-btns">${busy
      ? `<button class="secondary" data-a="stop">${icon("stop")}<span>${esc(t("tlStop"))}</span></button>`
      : `<button class="primary" data-a="runOne" ${n ? "" : "disabled"} title="${esc(t("tlRunOneTip"))}">${icon("play")}<span>${esc(t("tlRun"))}</span></button>
       <button class="secondary" data-a="runAll" ${n ? "" : "disabled"} title="${esc(t("tlRunAllTip"))}"><span>${esc(t("tlRunAll"))}</span></button>
       <button class="secondary" data-a="restore" title="${esc(t("tlRestoreTip"))}">${icon("undo")}<span>${esc(t("tlRestore"))}</span></button>`}</span>`;
  }
  const pr = box.querySelector(".tl-prog");
  if (pr) { pr.className = cls; if (pr.dataset.h !== mid) { pr.innerHTML = mid; pr.dataset.h = mid; } }
}
function onFootClick(e) {
  const b = e.target.closest("[data-a]"); if (!b) return;
  const a = b.dataset.a;
  if (a === "runOne") run("one");
  else if (a === "runAll") run("all");
  else if (a === "stop") stopFlag = true;
  else if (a === "openDir") platform.openFolder(lastDir);
  else if (a === "restore") { if (busy) return; state().on = {}; save(); renderTools(); schedulePreview(0); C.toast(t("tlAllOff")); }
}

// ------------------------------------------------------------------ running
const STEP = { read: "tlStepRead", scan: "tlStepScan", merge: "tlStepMerge", blank: "tlStepBlank", crop: "tlStepCrop", rotate: "tlStepRotate", number: "tlStepNumber", mark: "tlStepMark", flatten: "tlStepFlatten", compress: "tlStepCompress", protect: "tlStepProtect", ocr: "tlStepOcr", ocrload: "tlStepOcrLoad", enhance: "tlStepEnhance", aiload: "tlStepAiLoad", export: "tlStepExport", resize: "tlStepResize", arrange: "tlStepArrange", header: "tlStepHeader", meta: "tlStepMeta", save: "tlStepSave" };
/** The text key of a failed opening (wrong password, unsupported kind of protection…). */
function cryptMsg(e) {
  const m = String(e && e.message);
  return m === "PASSWORD" ? "tlErrPassword" : m === "ENCUNSUP" ? "tlErrEncUnsup" : m === "ENCBAD" ? "tlErrBad" : "tlErrEncrypted";
}
function errText(e) {
  const m = String((e && e.message) || e);
  if (m.startsWith("CONV:")) return convMsg(e, "");
  const map = { NETWORK: "tlErrNet", TRANSLATE: "tlErrTranslate", OCRLOAD: "tlErrOcrLoad", PASSWORD: "tlErrPassword", ENCUNSUP: "tlErrEncUnsup", ENCBAD: "tlErrBad", ENCRYPTED: "tlErrEncrypted", BADFILE: "tlErrBad", ALLBLANK: "tlErrAllBlank", RANGE: "tlErrRange", NOTEXT: "tlErrNoText", MISMATCH: "tlErrMismatch", NOBOOKMARKS: "tlErrNoBookmarks" };
  if (map[m]) return t(map[m]);
  return t("tlErrOther", { e: m.slice(0, 120) });
}
function validate(list) {
  const on = enabled(), s = state();
  if (!list.length) { C.toast(t("tlNoFiles")); return false; }
  for (const f of list) {
    const pr = selProblem(f);
    if (pr) { sel.id = f.id; pv = null; renderFiles(); schedulePreview(0); C.toast(t("tlPgBad", { n: f.name, e: errText({ message: pr }) })); return false; }
  }
  if (altOn() && list.length < 2) { C.toast(t("tlAltNeed")); return false; }
  if (!on.length && !mergeOn() && (!s.out.cmp || s.out.cmp === "none") && list.every((f) => f.sel.mode === "all" && f.kind === "pdf")) { C.toast(t("tlNothingToDo")); return false; }
  if (on.includes("header") && !String(cfgOf("header").h.text || "").trim() && !String(cfgOf("header").f.text || "").trim()) { s.group = "page"; s.sel = "header"; save(); renderGroups(); renderTools(); C.toast(t("tlHeaderMissing")); return false; }
  if (on.includes("meta") && !["title", "author", "subject", "keywords"].some((f) => (cfgOf("meta").touched || {})[f])) { s.group = "file"; s.sel = "meta"; save(); renderGroups(); renderTools(); C.toast(t("tlMetaMissing")); return false; }
  if (on.includes("protect") && !secrets.user && !secrets.owner) { s.group = "file"; s.sel = "protect"; save(); renderGroups(); renderTools(); C.toast(t("tlProtMissing")); return false; }
  if (on.includes("protect") && on.some((k) => EXPORTS.includes(k))) { C.toast(t("tlProtExport")); return false; }
  const cmpOn = on.filter((k) => CMP.includes(k));
  if (cmpOn.length) {
    if (on.length > cmpOn.length) { C.toast(t("tlCmpAlone")); return false; }
    if (list.length !== 2) { C.toast(t("tlCmpNeed2")); return false; }
  }
  if (on.includes("mark") && markMissing()) { s.group = "page"; s.sel = "mark"; save(); renderGroups(); renderTools(); C.toast(t(cfgOf("mark").kind === "image" ? "tlImgMissing" : "tlTextMissing")); return false; }
  return true;
}
const safeName = (s) => String(s).replace(/[\\/:*?"<>|]+/g, "_").replace(/\s+/g, " ").trim().slice(0, 150) || "file";
async function freePath(dir, name, ext = "pdf") {
  const sep = dir.includes("\\") ? "\\" : "/", base = dir.replace(/[\\/]+$/, "");
  for (let k = 0; k < 500; k++) {
    const p = `${base}${sep}${safeName(name)}${k ? ` (${k + 1})` : ""}.${ext}`;
    const fi = await platform.fileInfo(p);
    if (!fi || !fi.exists) return p;
  }
  throw new Error("name");
}
/** A new folder name inside dir for the pictures of one file: the file's name, or "name (2)" … when that exists. Nothing is created here (the first write makes it). */
async function freeDir(dir, name) {
  const sep = dir.includes("\\") ? "\\" : "/", base = dir.replace(/[\\/]+$/, "");
  for (let k = 0; k < 500; k++) {
    const p = `${base}${sep}${safeName(name)}${k ? ` (${k + 1})` : ""}`;
    const fi = await platform.fileInfo(p);
    if (!fi || !fi.exists) return p;
  }
  throw new Error("name");
}
async function saveOut(dir, o, ext = "pdf") {
  if (platform.isTauri) { const p = await freePath(dir, o.name, ext); await platform.writeBytes(p, o.bytes); return baseName(p); }
  await platform.writeBytes(safeName(o.name) + "." + ext, o.bytes); return o.name + "." + ext;
}
/** Translation sends text over the internet: ask once per session. */
let netOk = false;
let aiOk = false;
/** Before the first use of the smart improvement: the model has to be downloaded once (asked only when it is not on this computer yet). */
async function askAi() {
  if (aiOk || (await modelReady())) return true;
  return new Promise((resolve) => {
    let done = false;
    const end = (v) => { if (done) return; done = true; if (v) aiOk = true; C.closeModal(); resolve(v); };
    C.openModal(t("tlAiTitle"), `<p dir="auto">${esc(t("tlAiAsk", { mb: AI_MODEL_MB }))}</p>`, [{ label: t("cancel"), run: () => end(false) }, { label: t("tlAiGo"), cls: "primary", run: () => end(true) }], () => end(false));
  });
}
function askNet() {
  if (netOk) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const end = (v) => { if (done) return; done = true; if (v) netOk = true; C.closeModal(); resolve(v); };
    C.openModal(t("tlTrTitle"), `<p dir="auto">${esc(t("tlTrAsk"))}</p>`, [{ label: t("cancel"), run: () => end(false) }, { label: t("tlTrSend"), cls: "primary", run: () => end(true) }], () => end(false));
  });
}
/** The words of the comparison reports, in the language of the screen. */
const reportWords = () => ({ title: t("tlRpTitle"), first: t("tlRpFirst"), second: t("tlRpSecond"), changed: t("tlRpChanged"), pages: t("tlRpPages"), identical: t("tlRpIdentical"), removedKey: t("tlRpRemoved"), addedKey: t("tlRpAdded"), onlyA: t("tlRpOnlyA"), onlyB: t("tlRpOnlyB"), same: t("tlRpSame"), empty: t("tlRpEmpty"), page: t("tlRpPage") });
/** The PDF report of the visual comparison: a cover page, then every page that differs with the differences coloured. */
async function visualReport(res, names) {
  const w = reportWords(), changed = res.pages.filter((p) => !p.same);
  const paras = [{ text: t("tlRpVisTitle"), size: 18, bold: true, gap: 10 }, { text: `${w.first}: ${names[0]} (${res.pagesA})` }, { text: `${w.second}: ${names[1]} (${res.pagesB})` }, { text: "" },
    { text: changed.length ? t("tlRpVisChanged", { n: changed.length }) : t("tlRpVisNone"), bold: true }];
  if (changed.length) {
    paras.push({ text: `${w.pages}: ${changed.map((p) => p.n).join("، ")}` }, { text: t("tlRpVisKey") });
    const sz = changed.filter((p) => p.sizeDiffers).map((p) => p.n);
    if (sz.length) paras.push({ text: t("tlRpSizeDiff", { p: sz.join("، ") }) });
    const miss = changed.filter((p) => p.missing).map((p) => p.n);
    if (miss.length) paras.push({ text: t("tlRpVisMissing", { p: miss.join("، ") }) });
    paras.push({ text: t("tlRpVisOrder") });
  }
  const cover = await E.textDocument(paras, { fontSize: 12 }, hooks());
  const doc = await PL.PDFDocument.load(cover.bytes, { updateMetadata: false });
  for (const p of changed) {
    if (!p.png) continue;
    const img = await doc.embedPng(p.png), pg = doc.addPage([p.size[0], p.size[1]]);
    pg.drawImage(img, { x: 0, y: 0, width: p.size[0], height: p.size[1] });
  }
  return doc.save();
}
/** The two comparison tools: the first file of the list against the second. */
async function runCompare(list, dir) {
  const on = state().on, [fa, fb] = list;
  busy = true; stopFlag = false; summary = ""; lastDir = dir;
  for (const f of files) { f.state = f.locked || f.bad ? "fail" : "wait"; f.step = ""; f.pct = null; f.msg = f.locked ? t("tlErrEncrypted") : f.bad ? t("tlUnsupported") : ""; f.nOut = 0; f.nExtra = 0; f.warn = ""; }
  for (const f of list) { f.state = "run"; f.step = t("tlStepRead"); }
  paintFiles();
  const stop = () => stopFlag, parts = [];
  let pdfA = null, pdfB = null, made = 0;
  try {
    const open = async (b) => { let v = b; try { v = (await repairForReading(b)) || b; } catch { /* the plain file */ } return loadDocument(v.slice()).promise; };
    pdfA = await open(await readable(fa)); pdfB = await open(await readable(fb));
    const names = [stemOf(fa.outName || fa.name), stemOf(fb.outName || fb.name)];
    const base = `${names[0]} - ${names[1]}`, step = (txt, pct) => { for (const f of list) { f.step = txt; f.pct = pct; } renderFiles(); };
    if (on.compText) {
      step(t("tlStepCmpText"), null);
      const A = await textOf(pdfA, stop), B = await textOf(pdfB, stop);
      if (!A.some((x) => x.trim()) && !B.some((x) => x.trim())) fa.warn = t("tlNoText");
      const res = compareText(A, B, cfgOf("compText"));
      const html = textReportHtml(res, names, reportWords(), getLang() === "ar");
      await saveOut(dir, { name: `${base} - ${t("tlCmpRepText")}`, bytes: new TextEncoder().encode(html) }, "html"); made++;
      parts.push(res.changedPages.length ? t("tlCmpDoneText", { n: res.changedPages.length }) : t("tlCmpSameText"));
    }
    if (on.compVis) {
      step(t("tlStepCmpVis"), 0);
      const res = await compareVisual(pdfA, pdfB, { sens: cfgOf("compVis").sens }, { stop, onPage: (a, b) => { for (const f of list) { f.step = `${t("tlStepCmpVis")} ${a}/${b}`; f.pct = (a / b) * 100; } renderFiles(); } });
      await saveOut(dir, { name: `${base} - ${t("tlCmpRepVis")}`, bytes: await visualReport(res, names) }, "pdf"); made++;
      parts.push(res.changed.length ? t("tlCmpDoneVis", { n: res.changed.length }) : t("tlCmpSameVis"));
    }
    for (const f of list) { f.state = "done"; f.msg = parts.join(" · "); }
    summary = t("tlCmpDone", { t: parts.join(" · ") }) + " · " + t("tlOutCount", { n: filesWord(made) });
  } catch (e) {
    if (String(e && e.message) === "STOPPED") { for (const f of list) f.state = "skip"; summary = t("tlStopped"); }
    else { console.warn(e); for (const f of list) { f.state = "fail"; f.msg = errText(e); } summary = t("tlFinished", { ok: 0, bad: list.length }); }
  } finally { for (const p of [pdfA, pdfB]) { try { p && await p.destroy(); } catch { /* ignore */ } } }
  busy = false; stopFlag = false; paintFiles(); C.toast(summary);
}
async function run(scope) {
  if (busy) return;
  const list = (scope === "one" ? [previewItem()].filter(Boolean) : files).filter((f) => !f.locked && !f.bad);
  if (!validate(list)) return;
  let dir = dirNow();
  if (platform.isTauri && !dir) { dir = (await platform.pickFolder()) || ""; if (!dir) return; C.settings.toolsOut = dir; C.saveSettings(); renderOut(); }
  if (state().on.translate && !(await askNet())) return;
  if (state().on.eai && !(await askAi())) return;
  aiWant = null; releaseAi();                                        // the run opens its own engine
  if (CMP.some((k) => state().on[k])) return runCompare(list, dir);
  const cfg = buildCfg(), out = { merge: mergeOn(), alt: altOn(), rev: cfgOf("arrange").rev !== false, naming: effNaming() };
  const ex = exportsOn(), wantPdf = pdfWanted(list);
  busy = true; stopFlag = false; summary = ""; lastDir = dir;
  for (const f of files) { f.state = f.locked || f.bad ? "fail" : "wait"; f.step = ""; f.pct = null; f.msg = f.locked ? t("tlErrEncrypted") : f.bad ? t("tlUnsupported") : ""; f.nOut = 0; f.outPages = 0; f.outSize = 0; f.nExtra = 0; f.warn = ""; }
  paintFiles();
  const inputs = list.map((f) => ({ name: f.outName || f.name, sel: { ...f.sel }, load: () => bytesOf(f) }));
  let outCount = 0;
  const h = hooks({
    onFile: (i, what, mine) => {
      const f = list[i];
      if (what === "start") { f.state = "run"; f.step = t("tlStepRead"); f.pct = null; }
      else if (what === "done") {
        f.state = "done";
        if (out.merge) f.msg = i === 0 ? `${pagesWord(f.outPages)} · ${fmtSize(f.outSize)}` : t("tlDone");
        else f.msg = f.nOut > 1 ? `${filesWord(f.nOut)} · ${pagesWord(f.outPages)}` : `${pagesWord(f.outPages)} · ${fmtSize(f.outSize)}`;
        if (f.nExtra) f.msg += " · " + t("tlExtraFiles", { n: filesWord(f.nExtra) });
        if (f.warn) f.msg += " · " + f.warn;
      }
      renderFiles();
    },
    onStep: (key, i) => { const f = list[i]; if (!f) return; f.stepKey = key; f.step = t(STEP[key] || "tlRunning"); if (key !== "scan") f.pct = null; renderFiles(); },
    onPage: (i, a, b) => { const f = list[i]; if (!f) return; f.step = `${t(f.stepKey === "ocr" || f.stepKey === "ocrload" ? "tlStepOcr" : f.stepKey === "aiload" ? "tlStepAiLoad" : f.stepKey === "enhance" ? "tlStepEnhance" : "tlStepScan")} ${a}/${b}`; f.pct = (a / b) * 100; renderFiles(); },
    onOut: async (item, i) => {
      const f = list[i];
      f.step = t("tlStepSave"); renderFiles();
      if (wantPdf) { await saveOut(dir, item); outCount++; f.nOut++; f.outPages += item.pages; f.outSize += item.bytes.length; }
      if (ex) {
        let picDir = null;                                  // the pictures of a file go into a folder of their own, named like the file
        const r = await exportExtras(item.bytes, item.name, ex, { page: t("tlPageWord"), image: t("tlImageWord") },
          async (name, ext, bytes) => {
            if (platform.isTauri && (ext === "png" || ext === "jpg")) { picDir = picDir || await freeDir(dir, stemOf(f.outName || f.name)); return saveOut(picDir, { name, bytes }, ext); }
            return saveOut(dir, { name, bytes }, ext);
          },
          (a, b) => { f.step = `${t("tlStepExport")} ${a}/${b}`; f.pct = (a / b) * 100; renderFiles(); }, () => stopFlag, { fontHooks: hooks() });
        f.nExtra = (f.nExtra || 0) + r.files;
        if (r.noText) f.warn = t("tlNoText"); else if (r.noImages) f.warn = t("tlNoImages");
        if (!wantPdf) { outCount++; f.nOut++; f.outPages += item.pages; f.outSize += r.size; }
      }
    },
    onFileError: (i, e) => { const f = list[i]; console.warn(e); f.state = "fail"; f.msg = errText(e); renderFiles(); },
  });
  try {
    await E.runJob(inputs, cfg, out, h);
  } catch (e) {
    const m = String(e && e.message);
    if (m !== "STOPPED") {
      console.warn(e);
      const bad = e && e.index != null ? [list[e.index]] : list.filter((f) => f.state === "run");
      for (const f of bad) { f.state = "fail"; f.msg = errText(e); }
      for (const f of list) if (f.state === "run") f.state = "fail", f.msg ||= errText(e);
    }
  }
  for (const f of files) if (f.state === "run" || (stopFlag && f.state === "wait" && list.includes(f))) f.state = "skip";
  busy = false;
  const ok = list.filter((f) => f.state === "done").length, bad = list.filter((f) => f.state === "fail").length;
  summary = stopFlag ? t("tlStopped") + (ok ? " · " + t("tlFinishedOk", { ok: filesWord(ok) }) : "") : bad ? t("tlFinished", { ok, bad }) : t("tlFinishedOk", { ok: filesWord(ok) });
  if (outCount && !stopFlag) summary += " · " + t("tlOutCount", { n: filesWord(outCount) });
  stopFlag = false;
  paintFiles();
  C.toast(summary);
}
