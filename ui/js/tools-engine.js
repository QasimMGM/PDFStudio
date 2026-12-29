// PDFStudio — Tools: the batch engine (no screen code, so it can be tested on its own).
//
// A "job" is the set of tools the user ticked (cfg). Whatever the order they were ticked in, the tools always run
// in the same fixed order (ORDER). Every file is processed in memory, one after the other:
//   merge → blank pages → crop → rotate → page numbers → watermark → split
// Page numbers and watermark are drawn as real vector glyphs shaped with the font's own tables (Arabic joins and
// right-to-left order come out right), inside their own graphics state, on top of the page.

import * as PL from "../vendor/pdf-lib/pdf-lib.esm.min.js";
import { shapeLine, paraDir, FONT_DIR, FAMILIES, fontFile } from "./textwrite.js";

export const ORDER = ["enhance", "blank", "flatten", "crop", "rotate", "resize", "arrange", "mark", "header", "number", "meta", "compress"];
export const PT_CM = 72 / 2.54;
/** A file locked with a password (the /Encrypt entry is in the trailer, near the end). */
export function isEncrypted(bytes) {
  const dec = new TextDecoder("latin1");
  const tail = dec.decode(bytes.subarray(Math.max(0, bytes.length - 4096)));
  const head = dec.decode(bytes.subarray(0, Math.min(bytes.length, 4096)));   // linearized files keep a trailer at the start
  return /\/Encrypt\b/.test(tail) || /\/Encrypt\b/.test(head);
}

const L1 = (s) => { const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 255; return u; };
const n3 = (v) => String(Math.round(v * 1000) / 1000);
const hexRgb = (h) => { const m = /^#?([0-9a-f]{6})$/i.exec(h || "") || [0, "000000"]; const n = parseInt(m[1], 16); return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]; };

// ------------------------------------------------------------------ page selection
/** "1-3, 5, 8-" → [[1,3],[5,5],[8,total]] (1-based, clipped). Throws Error("RANGE") on nonsense. */
export function parseRanges(text, total) {
  const out = [];
  const arabic = String(text || "").replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660)).replace(/[،;؛]/g, ",").replace(/[–—]/g, "-");
  for (const part of arabic.split(",").map((s) => s.trim()).filter(Boolean)) {
    const m = /^(\d*)\s*(-)?\s*(\d*)$/.exec(part);
    if (!m || (!m[1] && !m[3])) throw new Error("RANGE");
    let a = m[1] ? +m[1] : 1, b = m[2] ? (m[3] ? +m[3] : total) : a;
    if (a > b) [a, b] = [b, a];
    a = Math.max(1, a); b = Math.min(total, b);
    if (a <= b) out.push([a, b]);
  }
  if (!out.length) throw new Error("RANGE");
  return out;
}
/** Which pages (0-based) a tool applies to: cfg.pages = all | odd | even | range (+ cfg.range). Numbers are those of the pages at that point. */
export function pickPages(total, cfg) {
  const set = new Set();
  const mode = cfg.pages || "all";
  if (mode === "range") { for (const [a, b] of parseRanges(cfg.range, total)) for (let i = a; i <= b; i++) set.add(i - 1); return set; }
  for (let i = 0; i < total; i++) if (mode === "all" || (mode === "odd" && i % 2 === 0) || (mode === "even" && i % 2 === 1)) set.add(i);
  return set;
}

// ------------------------------------------------------------------ page geometry
const rotOf = (page) => ((page.getRotation().angle % 360) + 360) % 360;
/** The visible page: crop box, rotation, and its size as shown (W × H). */
function visible(page) {
  const b = page.getCropBox(), r = rotOf(page), swap = r === 90 || r === 270;
  return { x0: b.x, y0: b.y, w: b.width, h: b.height, r, W: swap ? b.height : b.width, H: swap ? b.width : b.height };
}
/** Matrix that maps "visible" coordinates (origin bottom-left of what you see, y up) to the page's own space. */
function matrixOf(v) {
  switch (v.r) {
    case 90: return [0, 1, -1, 0, v.x0 + v.w, v.y0];
    case 180: return [-1, 0, 0, -1, v.x0 + v.w, v.y0 + v.h];
    case 270: return [0, -1, 1, 0, v.x0, v.y0 + v.h];
    default: return [1, 0, 0, 1, v.x0, v.y0];
  }
}
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

// ------------------------------------------------------------------ writing onto a page
const wrapped = new WeakSet();
/** q … Q around the page's own content, so what we add afterwards starts from a clean graphics state. */
function isolate(doc, page) {
  if (wrapped.has(page.node)) return;
  wrapped.add(page.node);
  const ctx = doc.context, key = PL.PDFName.of("Contents");
  const looked = page.node.Contents();
  const raw = page.node.get(key);
  const list = looked instanceof PL.PDFArray ? looked.asArray() : raw ? [raw] : [];
  const q = ctx.register(ctx.flateStream(L1("q\n"))), Q = ctx.register(ctx.flateStream(L1("\nQ\n")));
  page.node.set(key, ctx.obj([q, ...list, Q]));
}
function addContent(doc, page, str) {
  isolate(doc, page);
  const ctx = doc.context;
  page.node.get(PL.PDFName.of("Contents")).push(ctx.register(ctx.flateStream(L1(str))));
}

/** Outline of one glyph as path operators (font units → points, placed at tx,ty). */
function glyphOps(path, sc, tx, ty) {
  let s = "", cx = 0, cy = 0;
  const X = (x) => n3(x * sc + tx), Y = (y) => n3(y * sc + ty);
  for (const { command: c, args: a } of path.commands) {
    if (c === "moveTo") { s += `${X(a[0])} ${Y(a[1])} m\n`; cx = a[0]; cy = a[1]; }
    else if (c === "lineTo") { s += `${X(a[0])} ${Y(a[1])} l\n`; cx = a[0]; cy = a[1]; }
    else if (c === "quadraticCurveTo") {
      const [qx, qy, x, y] = a;
      s += `${X(cx + (2 / 3) * (qx - cx))} ${Y(cy + (2 / 3) * (qy - cy))} ${X(x + (2 / 3) * (qx - x))} ${Y(y + (2 / 3) * (qy - y))} ${X(x)} ${Y(y)} c\n`;
      cx = x; cy = y;
    } else if (c === "bezierCurveTo") { s += `${X(a[0])} ${Y(a[1])} ${X(a[2])} ${Y(a[3])} ${X(a[4])} ${Y(a[5])} c\n`; cx = a[4]; cy = a[5]; }
    else if (c === "closePath") s += "h\n";
  }
  return s;
}
/** Operators that fill a shaped line (see textwrite.shapeLine) with its left edge at x and baseline at y. */
function textOps(shaped, x, y) {
  let s = "", pen = x;
  for (const r of shaped.runs) {
    r.glyphs.forEach((g, i) => {
      const p = r.positions[i];
      try { s += glyphOps(g.path, r.scale, pen + (p.xOffset || 0) * r.scale, y + (p.yOffset || 0) * r.scale); } catch { /* a glyph without an outline (space) */ }
      pen += p.xAdvance * r.scale;
    });
  }
  return s ? s + "f\n" : "";
}

// ------------------------------------------------------------------ fonts
const fontCache = new Map();
const mkFk = (hooks) => hooks.fontkit || globalThis.fontkit;
async function loadFont(hooks, role, key, bold) {
  const fam = FAMILIES[role === "ar" ? "ar" : "lat"][key] || Object.values(FAMILIES[role === "ar" ? "ar" : "lat"])[0];
  const url = FONT_DIR + fontFile(fam, bold, false);
  const ck = url;
  if (!fontCache.has(ck)) {
    const bytes = hooks.loadBytes ? await hooks.loadBytes(url) : new Uint8Array(await (await fetch(new URL("../" + url, import.meta.url))).arrayBuffer());
    fontCache.set(ck, mkFk(hooks).create(bytes));
  }
  return fontCache.get(ck);
}
/** A font the user picked (installed family, font file…) through hooks.resolveFont(role, key, bold, italic) → {id, bytes, has:{bold,italic}}. */
async function loadChosen(hooks, role, key, bold, italic) {
  const r = await hooks.resolveFont(role, key, bold, italic);
  const ck = "x:" + r.id;
  if (!fontCache.has(ck)) fontCache.set(ck, mkFk(hooks).create(r.bytes));
  return { font: fontCache.get(ck), has: r.has || {} };
}
/**
 * The pair of fonts for a text tool. cfg.font (installed/own font) wins over the bundled style cfg.ar/cfg.lat;
 * a role the chosen font cannot write at all (e.g. Arabic letters in a Latin-only font) falls back to the bundled font,
 * and a single missing character falls to the other role's font (see shapeLine). fk.fakeBold / fk.fakeItalic say what the
 * chosen face lacks, so the drawing imitates it.
 */
async function fontPair(hooks, cfg) {
  const bold = !!cfg.bold, italic = !!cfg.italic;
  let ar = null, lat = null, fakeB = false, fakeI = italic;
  if (cfg.font && hooks.resolveFont) {
    try {
      const a = await loadChosen(hooks, "ar", cfg.font, bold, italic);
      const l = await loadChosen(hooks, "lat", cfg.font, bold, italic);
      if (a.font.hasGlyphForCodePoint(0x628)) ar = a.font;
      if (l.font.hasGlyphForCodePoint(0x41)) lat = l.font;
      const have = (ar ? a : l).has;
      fakeB = bold && !have.bold; fakeI = italic && !have.italic;
    } catch (e) { console.warn(e); ar = lat = null; fakeB = false; fakeI = italic; }
  }
  if (!ar) ar = await loadFont(hooks, "ar", cfg.ar || "naskh", bold);
  if (!lat) lat = await loadFont(hooks, "lat", cfg.lat || "sans", bold);
  const fk = (role) => (role === "ar" ? ar : lat);
  fk.fakeBold = fakeB; fk.fakeItalic = fakeI;
  return fk;
}
/** Wraps text operators: slanted when italic is imitated, with an outline when bold is imitated. */
function styled(ops, fk, size, x, y, rgb) {
  if (!ops) return ops;
  let o = ops;
  if (fk.fakeBold) o = `${rgb[0]} ${rgb[1]} ${rgb[2]} RG ${n3(size * 0.035)} w 1 j\n` + o.replace(/f\n$/, "B\n");
  if (fk.fakeItalic) return `q 1 0 0.22 1 ${n3(x)} ${n3(y)} cm\n${o}Q\n`;
  return o;
}
const indic = (s) => s.replace(/[0-9]/g, (d) => String.fromCharCode(0x660 + +d));

// ------------------------------------------------------------------ the tools, page by page
/** The number printed on page i (0-based). With a page range the first page of the range gets "start"; otherwise every page gets its true place (+ start − 1). */
export function numberAt(i, sel, cfg) {
  const start = Math.max(0, Math.floor(+cfg.start || 1));
  if ((cfg.pages || "all") === "range" && sel.size) return start + (i - Math.min(...sel));
  return start + i;
}
/** What {total} stands for: the page count, or (for a range) the number printed on its last page. */
export function numberTotal(sel, cfg, total) {
  if ((cfg.pages || "all") === "range" && sel.size) return numberAt(Math.max(...sel), sel, cfg);
  return total;
}
/** One line of text in a corner / edge position (pos = "tl" "tc" "tr" "bl" "bc" "br") of the visible page. */
function placeText(doc, page, text, cfg, fk, pos) {
  const size = Math.max(4, +cfg.size || 11);
  const shaped = shapeLine(text, paraDir(text), size, fk);
  const v = visible(page), mv = (cfg.marginV ?? cfg.margin ?? 1.2) * PT_CM, mh = (cfg.marginH ?? cfg.margin ?? 1.2) * PT_CM;
  const x = pos[1] === "l" ? mh : pos[1] === "r" ? v.W - mh - shaped.width : (v.W - shaped.width) / 2;
  const y = pos[0] === "b" ? mv : v.H - mv - size * 0.72;
  const [r, g, b] = hexRgb(cfg.color || "#000000").map(n3);
  const sk = fk.fakeItalic;
  const ops = styled(textOps(shaped, sk ? 0 : x, sk ? 0 : y), fk, size, x, y, [r, g, b]);
  if (!ops) return;
  addContent(doc, page, `q ${matrixOf(v).map(n3).join(" ")} cm\n${r} ${g} ${b} rg\n${ops}Q\n`);
}
/** Page numbers. `info`: {n: number to print, total}. */
export async function numberPage(doc, page, cfg, info, hooks, fk) {
  let text = String(cfg.pattern || "{n}").replace(/\{n\}/g, String(info.n)).replace(/\{total\}/g, String(info.total));
  if (cfg.indic) text = indic(text);
  placeText(doc, page, text, cfg, fk, cfg.pos || "bc");
}
/** The two parts of a header/footer setting: {h: header, f: footer}, each with its own text, alignment, font, size, colour, margins. (An older single set is split.) */
function headerParts(cfg) {
  if (cfg.h || cfg.f) return [cfg.h && { ...cfg.h, at: "t" }, cfg.f && { ...cfg.f, at: "b" }].filter(Boolean);
  return [{ ...cfg, text: cfg.head, align: cfg.headAlign, at: "t" }, { ...cfg, text: cfg.foot, align: cfg.footAlign, at: "b" }];
}
/** The fonts of the two parts: {t: …, b: …}. */
export async function headerFonts(hooks, cfg) {
  const out = {};
  for (const p of headerParts(cfg)) if (String(p.text || "").trim()) out[p.at] = await fontPair(hooks, p);
  return out;
}
/** Header and footer: each is one line aligned right, centre or left; {n} {total} {file} {date} are replaced. */
export function headerPage(doc, page, cfg, info, hooks, fk) {
  const al = { l: "l", c: "c", r: "r" };
  for (const p of headerParts(cfg)) {
    if (!String(p.text || "").trim()) continue;
    const o = String(p.text).replace(/\{n\}/g, String(info.n)).replace(/\{total\}/g, String(info.total)).replace(/\{file\}/g, info.file || "").replace(/\{date\}/g, info.date || "");
    placeText(doc, page, p.indic ? indic(o) : o, p, fk[p.at], p.at + (al[p.align] || "c"));
  }
}

// ------------------------------------------------------------------ page size, arranging, flattening
export const PAGE_SIZES = { a3: [841.89, 1190.55], a4: [595.28, 841.89], a5: [419.53, 595.28], letter: [612, 792], legal: [612, 1008] };
const inv = (m) => [m[3], -m[1], -m[2], m[0], m[2] * m[5] - m[3] * m[4], m[1] * m[4] - m[0] * m[5]];
/** An embedded copy of the visible part of a page, with the operators that draw it into the box [x, y, w, h] of another page (aspect kept unless stretch). */
async function pagePlacer(doc, page) {
  const v = visible(page);
  const emb = await doc.embedPage(page, { left: v.x0, bottom: v.y0, right: v.x0 + v.w, top: v.y0 + v.h });
  return { v, ref: emb.ref, ops(name, x, y, w, h, stretch) {
    const sx = w / v.W, sy = h / v.H, k = Math.min(sx, sy);
    const [a, d] = stretch ? [sx, sy] : [k, k];
    const ox = x + (w - v.W * a) / 2, oy = y + (h - v.H * d) / 2;
    return `q ${n3(a)} 0 0 ${n3(d)} ${n3(ox)} ${n3(oy)} cm ${inv(matrixOf(v)).map(n3).join(" ")} cm ${name} Do Q\n`;
  } };
}
function putForms(newPage, list) {
  let body = "";
  for (const [i, pl, x, y, w, h, stretch] of list) { const nm = newPage.node.newXObject("PSp" + i, pl.ref).toString(); body += pl.ops(nm, x, y, w, h, stretch); }
  return body;
}
/** Resize: every page becomes the chosen size (cfg.size, cfg.ori "auto"|"p"|"l", cfg.fit "fit"|"stretch"). */
export async function resizeAll(doc, infos, cfg) {
  const base = PAGE_SIZES[cfg.size] || PAGE_SIZES.a4;
  for (let i = 0; i < infos.length; i++) {
    const old = infos[i].page, v = visible(old);
    const wide = cfg.ori === "l" ? true : cfg.ori === "p" ? false : v.W > v.H;
    const [W, H] = wide ? [base[1], base[0]] : base;
    const pl = await pagePlacer(doc, old);
    const idx = doc.getPages().indexOf(old);
    const np = doc.insertPage(idx, [W, H]);
    addContent(doc, np, putForms(np, [[0, pl, 0, 0, W, H, cfg.fit === "stretch"]]));
    doc.removePage(idx + 1);
    infos[i] = { ...infos[i], page: np };
  }
}
/** Arrange: reverse the order, 2 or 4 pages on a sheet, or a booklet (two pages on a folded sheet). cfg.mode, cfg.rtl, cfg.border. */
/** How the arranged pages follow each other: `per` places on a sheet, and the page (a position 0..m-1, or null = empty place) of every place in turn. */
export function arrangeSeq(mode, m) {
  if (mode === "reverse") return { per: 1, seq: Array.from({ length: m }, (_, i) => m - 1 - i) };
  const a = Array.from({ length: m }, (_, i) => i);
  if (mode === "booklet") {
    const n = Math.ceil(m / 4) * 4;
    while (a.length < n) a.push(null);
    const seq = [];
    for (let s = 0; s < n / 2; s += 2) seq.push(a[n - 1 - s], a[s], a[s + 1], a[n - 2 - s]);
    return { per: 2, seq };
  }
  const per = mode === "nup4" ? 4 : 2;
  while (a.length % per) a.push(null);
  return { per, seq: a };
}
/** How many pages come out of m pages. */
export function arrangeCount(mode, m) { const { per, seq } = arrangeSeq(mode, m); return Math.ceil(seq.length / per); }
export async function arrangeAll(doc, infos, cfg) {
  const mode = cfg.mode || "reverse";
  const old = infos.map((f) => f.page);
  if (mode === "reverse") {
    const order = old.slice().reverse();
    for (let i = old.length - 1; i >= 0; i--) doc.removePage(i);
    order.forEach((p) => doc.addPage(p));
    const out = order.map((p) => infos.find((f) => f.page === p));
    infos.length = 0; infos.push(...out);
    return;
  }
  const rtl = !!cfg.rtl;
  // the sequence of pages (null = a blank place) and how many go on a sheet
  const plan = arrangeSeq(mode, old.length), per = plan.per;
  const seq = (cfg.seqIdx || plan.seq).map((i) => (i == null ? null : old[i]));
  const [pw, ph] = PAGE_SIZES.a4;
  const [W, H] = per === 2 ? [ph, pw] : [pw, ph];
  const cols = 2, rows = per / 2, gap = 14, cw = (W - gap * (cols + 1)) / cols, ch = (H - gap * (rows + 1)) / rows;
  const cache = new Map(), made = [];
  for (let s = 0; s < seq.length; s += per) {
    const np = doc.addPage([W, H]);
    const list = [];
    for (let j = 0; j < per; j++) {
      const p = seq[s + j]; if (!p) continue;
      if (!cache.has(p)) cache.set(p, await pagePlacer(doc, p));
      let col = j % cols; if (rtl) col = cols - 1 - col;
      const row = Math.floor(j / cols);
      list.push([s + j, cache.get(p), gap + col * (cw + gap), H - gap - (row + 1) * ch - row * gap, cw, ch, false]);
    }
    let body = putForms(np, list);
    if (cfg.border) for (const [, , x, y, w, h] of list) body += `q 0.6 G 0.5 w ${n3(x)} ${n3(y)} ${n3(w)} ${n3(h)} re S Q\n`;
    addContent(doc, np, body);
    made.push({ page: np, an: null });
  }
  for (let i = old.length - 1; i >= 0; i--) doc.removePage(i);
  infos.length = 0; infos.push(...made);
}
/** Flatten: the appearance of every annotation and form field is drawn into the page, then the annotations are removed (links stay). */
export function flattenAll(doc, infos) {
  const N = PL.PDFName.of;
  for (const { page } of infos) {
    const annots = page.node.lookupMaybe(N("Annots"), PL.PDFArray);
    if (!annots) continue;
    const keep = [], ctx = doc.context;
    let body = "", n = 0;
    for (let i = 0; i < annots.size(); i++) {
      const ref = annots.get(i), a = annots.lookupMaybe(i, PL.PDFDict);
      if (!a) continue;
      const sub = a.lookupMaybe(N("Subtype"), PL.PDFName), subn = sub ? sub.decodeText() : "";
      if (subn === "Link") { keep.push(ref); continue; }
      const flags = a.lookupMaybe(N("F"), PL.PDFNumber)?.asNumber() || 0;
      if (subn === "Popup" || (flags & 2) || (flags & 32)) continue;               // hidden: simply dropped
      let sref = a.lookupMaybe(N("AP"), PL.PDFDict)?.get(N("N"));
      let strm = sref ? ctx.lookup(sref) : null;
      if (strm instanceof PL.PDFDict && !(strm instanceof PL.PDFStream)) {              // states (check boxes): the one named in /AS
        const as = a.lookupMaybe(N("AS"), PL.PDFName); sref = as ? strm.get(as) : null; strm = sref ? ctx.lookup(sref) : null;
      }
      const rect = a.lookupMaybe(N("Rect"), PL.PDFArray)?.asRectangle();
      if (!(strm instanceof PL.PDFRawStream || strm instanceof PL.PDFContentStream) || !rect) continue;
      const bb = strm.dict.lookupMaybe(N("BBox"), PL.PDFArray)?.asRectangle() || { x: 0, y: 0, width: rect.width, height: rect.height };
      const mArr = strm.dict.lookupMaybe(N("Matrix"), PL.PDFArray);
      const m = mArr ? mArr.asArray().map((x) => x.asNumber()) : [1, 0, 0, 1, 0, 0];
      const pts = [[bb.x, bb.y], [bb.x + bb.width, bb.y], [bb.x, bb.y + bb.height], [bb.x + bb.width, bb.y + bb.height]].map(([x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]);
      const x0 = Math.min(...pts.map((q) => q[0])), x1 = Math.max(...pts.map((q) => q[0])), y0 = Math.min(...pts.map((q) => q[1])), y1 = Math.max(...pts.map((q) => q[1]));
      const sx = x1 - x0 ? rect.width / (x1 - x0) : 1, sy = y1 - y0 ? rect.height / (y1 - y0) : 1;
      if (!(sref instanceof PL.PDFRef)) continue;
      const nm = page.node.newXObject("PSa" + n++, sref).toString();
      body += `q ${n3(sx)} 0 0 ${n3(sy)} ${n3(rect.x - x0 * sx)} ${n3(rect.y - y0 * sy)} cm ${nm} Do Q\n`;
    }
    if (body) addContent(doc, page, body);
    if (keep.length) page.node.set(N("Annots"), ctx.obj(keep)); else page.node.delete(N("Annots"));
  }
  try { doc.catalog.delete(N("AcroForm")); } catch { /* none */ }
}
/** The document information of a file, as text: {title, author, subject, keywords}. */
export async function readMeta(bytes) {
  const d = await PL.PDFDocument.load(bytes, { updateMetadata: false, ignoreEncryption: true });
  return { title: d.getTitle() || "", author: d.getAuthor() || "", subject: d.getSubject() || "", keywords: d.getKeywords() || "" };
}
/**
 * Document information. cfg.touched lists the fields the user changed: a touched field is set to its text, or removed from the file when it was emptied;
 * a field that was not touched keeps what each file has. (Without cfg.touched only the filled fields are set.)
 */
export function metaApply(doc, cfg) {
  const f = (x) => String(x || "").trim();
  const T = cfg.touched, N = PL.PDFName.of;
  const on = (k) => (T ? !!T[k] : !!f(cfg[k]));
  const drop = (name) => { try { doc.getInfoDict().delete(N(name)); } catch { /* none */ } };
  if (on("title")) f(cfg.title) ? doc.setTitle(f(cfg.title)) : drop("Title");
  if (on("author")) f(cfg.author) ? doc.setAuthor(f(cfg.author)) : drop("Author");
  if (on("subject")) f(cfg.subject) ? doc.setSubject(f(cfg.subject)) : drop("Subject");
  if (on("keywords")) f(cfg.keywords) ? doc.setKeywords(f(cfg.keywords).split(/[,،;؛]/).map((x) => x.trim()).filter(Boolean)) : drop("Keywords");
  doc.setModificationDate(new Date());
}

/** Text watermark: one shared form per document, placed once (centre) or as a tiled pattern. */
export async function markPage(doc, page, cfg, st, hooks, fk) {
  if (!st.form) {
    const ctx = doc.context;
    const op = Math.min(1, Math.max(0.02, (+cfg.opacity || 30) / 100));
    if (cfg.kind === "image") {
      if (!cfg.img || !cfg.img.bytes) throw new Error("NOIMAGE");
      const im = cfg.img.type === "jpg" ? await doc.embedJpg(cfg.img.bytes) : await doc.embedPng(cfg.img.bytes);
      const w = Math.max(10, visible(page).W * Math.min(100, Math.max(2, +cfg.imgSize || 40)) / 100), h = w * im.height / im.width;
      const form = ctx.register(ctx.flateStream(L1(`${n3(w)} 0 0 ${n3(h)} ${n3(-w / 2)} ${n3(-h / 2)} cm /Im Do\n`), {
        Type: "XObject", Subtype: "Form", BBox: [-w / 2, -h / 2, w / 2, h / 2], Resources: { XObject: { Im: im.ref } },
      }));
      st.form = form; st.gs = ctx.register(ctx.obj({ Type: "ExtGState", ca: op, CA: op })); st.w = w; st.size = h / 2; st.image = true;
    } else {
      const text = String(cfg.text || "").trim();
      if (!text) throw new Error("NOTEXT");
      const size = Math.max(6, +cfg.size || 60);
      const shaped = shapeLine(text, paraDir(text), size, fk);
      const rgb0 = hexRgb(cfg.color || "#888888").map(n3);
      const ops = styled(textOps(shaped, -shaped.width / 2, -size * 0.3), fk, size, 0, 0, rgb0);
      if (!ops) throw new Error("NOTEXT");
      const form = ctx.register(ctx.flateStream(L1(ops), {
        Type: "XObject", Subtype: "Form", BBox: [-shaped.width / 2 - 4 - size, -size, shaped.width / 2 + 4 + size, size], Resources: {},
      }));
      st.form = form; st.gs = ctx.register(ctx.obj({ Type: "ExtGState", ca: op, CA: op })); st.w = shaped.width; st.size = size;
    }
  }
  const v = visible(page);
  const ang = ((+cfg.angle || 0) * Math.PI) / 180, co = Math.cos(ang), si = Math.sin(ang);
  const [r, g, b] = hexRgb(cfg.color || "#888888").map(n3);
  const xo = page.node.newXObject("PSw", st.form).toString();
  const go = page.node.newExtGState("PSg", st.gs).toString();
  let body = "";
  const place = (cx, cy) => { body += `q ${n3(co)} ${n3(si)} ${n3(-si)} ${n3(co)} ${n3(cx)} ${n3(cy)} cm ${xo} Do Q\n`; };
  if (cfg.layout === "tile") {
    const dx = st.w + st.size * 1.2, dy = st.size * 2.6, R = Math.hypot(v.W, v.H) / 2 + st.w, mx = v.W / 2, my = v.H / 2;
    let count = 0;
    for (let j = -Math.ceil(R / dy); j <= Math.ceil(R / dy) && count < 400; j++) {
      for (let i = -Math.ceil(R / dx); i <= Math.ceil(R / dx) && count < 400; i++) {
        const lx = i * dx + (j % 2 ? dx / 2 : 0), ly = j * dy;
        const cx = mx + lx * co - ly * si, cy = my + lx * si + ly * co;
        if (cx < -st.w || cx > v.W + st.w || cy < -st.size * 2 || cy > v.H + st.size * 2) continue;
        place(cx, cy); count++;
      }
    }
  } else place(v.W / 2, v.H / 2);
  addContent(doc, page, `q ${matrixOf(v).map(n3).join(" ")} cm\n${go} gs\n${r} ${g} ${b} rg\n${body}Q\n`);
}

/** Crop box from fixed margins (cm, as you see the page) or from the page's real content (an = {bbox:[x0,y0,x1,y1] as fractions, top-left origin}). Returns false when it does not apply. */
export function cropPage(page, cfg, an) {
  const v = visible(page);
  let L, B, R, T;
  if (cfg.mode === "auto") {
    if (!an || !an.bbox) return false;
    const pad = (cfg.margin ?? 0.5) * PT_CM, b = an.bbox;
    L = b[0] * v.W - pad; R = b[2] * v.W + pad; T = v.H - b[1] * v.H + pad; B = v.H - b[3] * v.H - pad;
  } else {
    L = (+cfg.left || 0) * PT_CM; R = v.W - (+cfg.right || 0) * PT_CM; B = (+cfg.bottom || 0) * PT_CM; T = v.H - (+cfg.top || 0) * PT_CM;
  }
  L = Math.max(0, L); B = Math.max(0, B); R = Math.min(v.W, R); T = Math.min(v.H, T);
  if (R - L < 20 || T - B < 20) return false;
  const m = matrixOf(v), p = apply(m, L, B), q = apply(m, R, T);
  page.setCropBox(Math.min(p[0], q[0]), Math.min(p[1], q[1]), Math.abs(q[0] - p[0]), Math.abs(q[1] - p[1]));
  return true;
}

// ------------------------------------------------------------------ whole documents
/** Pages whose share of dark pixels (measured at 260 px wide) is below the limit are blank: strict = any mark keeps the page, normal = ignores dust and specks, loose = also ignores a page number or footer. */
export const BLANK_LIMIT = { strict: 0.00001, normal: 0.000036, loose: 0.0008 };

async function applyPageSteps(doc, infos, cfg, hooks, onStep) {
  if (cfg.flatten) { onStep && onStep("flatten"); flattenAll(doc, infos); }
  if (cfg.crop) {
    onStep && onStep("crop");
    for (const f of infos) { try { cropPage(f.page, cfg.crop, f.an); } catch (e) { console.warn(e); } }
  }
  if (cfg.rotate) {
    onStep && onStep("rotate");
    const sel = pickPages(infos.length, cfg.rotate), a = +cfg.rotate.angle || 90;
    infos.forEach((f, i) => { if (sel.has(i)) f.page.setRotation(PL.degrees((rotOf(f.page) + a + 720) % 360)); });
  }
  if (cfg.resize) { onStep && onStep("resize"); await resizeAll(doc, infos, cfg.resize); }
  if (cfg.arrange) { onStep && onStep("arrange"); await arrangeAll(doc, infos, cfg.arrange); }
  const total = infos.length;
  if (cfg.mark) {
    onStep && onStep("mark");
    const sel = pickPages(total, cfg.mark), st = {};
    const fk = await fontPair(hooks, cfg.mark);
    for (let i = 0; i < total; i++) if (sel.has(i)) await markPage(doc, infos[i].page, cfg.mark, st, hooks, fk);
  }
  if (cfg.header) {
    onStep && onStep("header");
    const fk = await headerFonts(hooks, cfg.header), date = hooks.dateText || new Date().toISOString().slice(0, 10);
    for (let i = 0; i < total; i++) headerPage(doc, infos[i].page, cfg.header, { n: i + 1, total, file: hooks.file || "", date }, hooks, fk);
  }
  if (cfg.number) {
    onStep && onStep("number");
    const sel = pickPages(total, cfg.number);
    const fk = await fontPair(hooks, cfg.number);
    const tot = numberTotal(sel, cfg.number, total);
    for (const i of [...sel].sort((a, b) => a - b)) await numberPage(doc, infos[i].page, cfg.number, { n: numberAt(i, sel, cfg.number), total: tot }, hooks, fk);
  }
  if (cfg.meta) { onStep && onStep("meta"); metaApply(doc, cfg.meta); }
}

/** The name of one output: "name" / "word - name" / "name - word" / "01 - name", then " - part 02" (or the bookmark's title) when a file gives several. */
export function outName(stem, naming, seqIndex, part, words) {
  const nm = naming || {}, txt = String(nm.text || "").trim();
  let base = String(stem).replace(/\.pdf$/i, "");
  if (nm.mode === "prefix" && txt) base = `${txt} - ${base}`;
  else if (nm.mode === "suffix" && txt) base = `${base} - ${txt}`;
  else if (nm.mode === "seq") base = `${String(Math.max(0, Math.floor(+nm.start || 0)) + seqIndex).padStart(2, "0")} - ${base}`;
  if (part && part.n > 1) base += part.label ? ` - ${part.label}` : ` - ${(words && words.split) || "part"} ${String(part.i + 1).padStart(String(part.n).length, "0")}`;
  return base;
}

/**
 * The page groups one file gives, from its own "pages" choice:
 * all / odd / even / range → one group; single → a group per page; every → groups of N pages;
 * bookmarks → one group per bookmark of the chosen level (marks = [{page, title}], pages before the first bookmark join the first group).
 * Returns [{pages:[0-based…], label?}] and flags whole = the group is the entire file in its own order.
 */
export function partsOf(total, sel, marks) {
  const mode = (sel && sel.mode) || "all";
  const all = Array.from({ length: total }, (_, i) => i);
  if (mode === "all") return [{ pages: all, whole: true }];
  if (mode === "odd") return [{ pages: all.filter((i) => i % 2 === 0) }];
  if (mode === "even") return [{ pages: all.filter((i) => i % 2 === 1) }];
  if (mode === "range") { const pages = []; for (const [a, b] of parseRanges(sel.range, total)) for (let i = a; i <= b; i++) pages.push(i - 1); return [{ pages }]; }
  if (mode === "single") return all.map((i) => ({ pages: [i] }));
  if (mode === "every") { const n = Math.max(1, Math.floor(+sel.n || 1)), out = []; for (let i = 0; i < total; i += n) out.push({ pages: all.slice(i, i + n) }); return out; }
  if (mode === "bookmarks") {
    const ms = [...new Map((marks || []).filter((m) => m.page >= 0 && m.page < total).sort((x, y) => x.page - y.page).map((m) => [m.page, m])).values()];
    if (!ms.length) throw new Error("NOBOOKMARKS");
    return ms.map((m, k) => ({ pages: all.slice(k === 0 ? 0 : m.page, k + 1 < ms.length ? ms[k + 1].page : total), label: String(m.title || "").trim() || undefined }));
  }
  throw new Error("RANGE");
}

/** A new document made of pages copied from others keeps the maker's name of the first of them (the reader repairs the text of a file by who made it; a new document would say "pdf-lib" and lose that). */
export function inheritMaker(out, src) {
  try {
    out.setProducer(src.getProducer() || "");
    out.setCreator(src.getCreator() || "");
  } catch { /* no information */ }
}
/** The pages of a source document, in the order given, as a new document (bytes). */
async function unitBytes(src, pages) {
  const out = await PL.PDFDocument.create();
  inheritMaker(out, src);
  const copied = await out.copyPages(src, pages);
  copied.forEach((p) => out.addPage(p));
  return out.save();
}
async function loadSrc(input, hooks) {
  if (isEncrypted(input.bytes)) {
    if (!hooks || !hooks.unprotect) throw Object.assign(new Error("ENCRYPTED"), { file: input.name });
    try { input.bytes = await hooks.unprotect(input.bytes); } catch (e) { throw Object.assign(e, { file: input.name }); }
  }
  try { return await PL.PDFDocument.load(input.bytes, { updateMetadata: false }); } catch (e) { throw Object.assign(new Error("BADFILE"), { file: input.name }); }
}
/** Page groups of one input: [{bytes, pages, label?, i, n}] — the original bytes when the group is the whole file. */
export async function unitsOf(input, hooks) {
  if (!input.bytes && input.load) input.bytes = await input.load();
  const src = await loadSrc(input, hooks);
  const total = src.getPageCount();
  let marks = null;
  if (input.sel && input.sel.mode === "bookmarks") marks = await hooks.outline(input.bytes, +input.sel.level || 1);
  const parts = partsOf(total, input.sel, marks);
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    out.push({ bytes: p.whole ? input.bytes : await unitBytes(src, p.pages), pages: p.pages.length, label: p.label, i, n: parts.length });
    if (hooks.stop && hooks.stop()) throw new Error("STOPPED");
  }
  return out;
}
/** Join several documents (bytes) into one. */
export async function joinBytes(list) {
  const out = await PL.PDFDocument.create();
  let first = true;
  for (const b of list) {
    const src = await PL.PDFDocument.load(b, { updateMetadata: false });
    if (first) { inheritMaker(out, src); first = false; }
    (await out.copyPages(src, src.getPageIndices())).forEach((p) => out.addPage(p));
  }
  return out.save();
}

/** Pages taken in turn from every document (1st of A, 1st of B, 2nd of A, 2nd of B…); a document that runs out is skipped. revSecond: the second document is read backwards (double-sided scans). */
export async function interleaveBytes(list, revSecond) {
  const out = await PL.PDFDocument.create(), docs = [];
  for (const b of list) docs.push(await PL.PDFDocument.load(b, { updateMetadata: false }));
  if (docs.length) inheritMaker(out, docs[0]);
  const idx = docs.map((d, k) => { const a = d.getPageIndices(); return revSecond && k === 1 ? a.reverse() : a; });
  const most = Math.max(...idx.map((a) => a.length));
  for (let r = 0; r < most; r++) for (let k = 0; k < docs.length; k++) if (r < idx[k].length) { const [p] = await out.copyPages(docs[k], [idx[k][r]]); out.addPage(p); }
  return out.save();
}

/**
 * The ticked page tools on one document (bytes). Returns {bytes, pages}; with no tool ticked the bytes come back untouched.
 * hooks: {analyze(bytes, {bbox, pages}) → [{ink, bbox}], onStep(key), fontkit, stop()}
 */
export async function applyTools(bytes, cfg, hooks) {
  if (isEncrypted(bytes)) throw new Error("ENCRYPTED");
  const stop = () => { if (hooks.stop && hooks.stop()) throw new Error("STOPPED"); };
  const any = ORDER.some((k) => cfg[k]) || !!cfg.protect || !!cfg.ocr;
  if (!any) { const d = await PL.PDFDocument.load(bytes, { updateMetadata: false }); return { bytes, pages: d.getPageCount() }; }
  if (cfg.enhance && hooks.enhance) { hooks.onStep && hooks.onStep("enhance"); bytes = await hooks.enhance(bytes, cfg.enhance); stop(); }
  if (cfg.ocr && hooks.ocr) { hooks.onStep && hooks.onStep("ocr"); bytes = await hooks.ocr(bytes, cfg.ocr); stop(); }
  const autoCrop = cfg.crop && cfg.crop.mode === "auto";
  let an = null;
  if (cfg.blank || autoCrop) { hooks.onStep && hooks.onStep("scan"); an = await hooks.analyze(bytes, { bbox: !!autoCrop, stop: hooks.stop, onPage: hooks.onPage }); stop(); }
  let doc;
  try { doc = await PL.PDFDocument.load(bytes, { updateMetadata: false }); } catch (e) { throw new Error("BADFILE"); }
  let infos = doc.getPages().map((page, i) => ({ page, an: an ? an[i] : null }));
  if (an && an.length !== infos.length) throw new Error("MISMATCH");
  if (cfg.blank) {
    hooks.onStep && hooks.onStep("blank");
    const lim = BLANK_LIMIT[cfg.blank.sens] ?? BLANK_LIMIT.normal;
    const keep = infos.filter((f) => !f.an || f.an.ink >= lim);
    if (!keep.length) throw new Error("ALLBLANK");
    for (let i = infos.length - 1; i >= 0; i--) if (!keep.includes(infos[i])) doc.removePage(i);
    infos = keep;
  }
  stop();
  await applyPageSteps(doc, infos, cfg, hooks, hooks.onStep);
  stop();
  if (cfg.compress && hooks.compress) { hooks.onStep && hooks.onStep("compress"); await hooks.compress(doc, cfg.compress); stop(); }
  if (cfg.protect && hooks.protect) { hooks.onStep && hooks.onStep("protect"); return { bytes: await hooks.protect(doc, cfg.protect), pages: infos.length }; }
  return { bytes: await doc.save(), pages: infos.length };
}

/**
 * One whole job. inputs = [{name, bytes | load(), sel:{mode,n,level,range}}] in list order (load() reads the bytes when the file's turn comes, and they are let go of afterwards).
 * out = {merge:boolean, naming:{mode,text,start}}. Returns [{name, bytes, pages, from:[input index…]}].
 * hooks as applyTools, plus outline(bytes, level) → [{page, title}], words, onFile(i, "start"|"done"), onStep(key, i),
 * onOut(item, i) (each result is handed over as soon as it exists, so it need not be kept), onFileError(i, e).
 */
export async function runJob(inputs, cfg, out, hooks) {
  const words = hooks.words || {};
  const results = [];
  const stepFor = (i) => (key) => hooks.onStep && hooks.onStep(key, i);
  if (out.merge) {
    const all = [], perFile = [];
    for (let i = 0; i < inputs.length; i++) {
      hooks.onFile && hooks.onFile(i, "start"); stepFor(i)("read");
      try {
        const mine = [];
        for (const u of await unitsOf(inputs[i], hooks)) { all.push(u.bytes); mine.push(u.bytes); }
        perFile.push(mine.length === 1 ? mine[0] : await joinBytes(mine));
      } catch (e) { throw Object.assign(e, { index: i }); }
      if (inputs[i].load) inputs[i].bytes = null;
    }
    stepFor(0)("merge");
    const joined = out.alt && perFile.length > 1 ? await interleaveBytes(perFile, !!out.rev) : all.length === 1 ? all[0] : await joinBytes(all);
    const r = await applyTools(joined, cfg, { ...hooks, file: String(inputs[0].name).replace(/\.pdf$/i, ""), onStep: stepFor(0), onPage: hooks.onPage && ((a, b) => hooks.onPage(0, a, b)) });
    const item = { name: outName(inputs[0].name, out.naming, 0, null, words), bytes: r.bytes, pages: r.pages, from: inputs.map((_, i) => i) };
    if (hooks.onOut) await hooks.onOut(item, 0);
    results.push(hooks.onOut ? { ...item, bytes: null } : item);
    inputs.forEach((_, i) => hooks.onFile && hooks.onFile(i, "done", [{ pages: r.pages, bytes: r.bytes }]));
    return results;
  }
  let seq = 0;
  for (let i = 0; i < inputs.length; i++) {
    hooks.onFile && hooks.onFile(i, "start"); stepFor(i)("read");
    try {
      const units = await unitsOf(inputs[i], hooks);
      const mine = [];
      for (const u of units) {
        const r = await applyTools(u.bytes, cfg, { ...hooks, file: String(inputs[i].name).replace(/\.pdf$/i, ""), onStep: stepFor(i), onPage: hooks.onPage && ((a, b) => hooks.onPage(i, a, b)) });
        const item = { name: outName(inputs[i].name, out.naming, seq++, { i: u.i, n: u.n, label: u.label }, words), bytes: r.bytes, pages: r.pages, from: [i] };
        if (hooks.onOut) await hooks.onOut(item, i);
        mine.push(hooks.onOut ? { ...item, bytes: null } : item);
      }
      hooks.onFile && hooks.onFile(i, "done", mine);
      results.push(...mine);
      if (inputs[i].load) inputs[i].bytes = null;
    } catch (e) {
      if (hooks.onFileError && String(e && e.message) !== "STOPPED") { hooks.onFileError(i, e); continue; }
      throw e;
    }
  }
  return results;
}

/** One page of a file with the visible tools (crop, rotate, numbers, watermark) applied: the preview. Returns PDF bytes. */
export async function previewPage(srcDoc, bytes, index, cfg, hooks, opts) {
  const src = srcDoc || (await PL.PDFDocument.load(bytes, { updateMetadata: false }));
  const total = src.getPageCount();
  let doc = await PL.PDFDocument.create();
  inheritMaker(doc, src);
  const small = { ...cfg };
  // the pages that are turned into the one shown: the page itself, or (with "arrange") those that go onto the shown sheet; `list` = the pages the arranging sees
  const arr = small.arrange && opts && opts.list ? small.arrange : null, list = arr ? opts.list : null;
  let need = [index], plan = null;
  if (arr) {
    plan = arrangeSeq(arr.mode || "reverse", list.length);
    const sheet = plan.seq.slice(index * plan.per, index * plan.per + plan.per);
    need = [...new Set(sheet.filter((x) => x != null))];
    plan.sheet = sheet;
  }
  const srcIdx = arr ? need.map((x) => list[x]) : [Math.min(index, total - 1)];
  for (const p of await doc.copyPages(src, srcIdx)) doc.addPage(p);
  if (cfg.enhance && hooks.enhance) {                       // the pages as a small file through the picture improvements
    const one = await doc.save(), better = await hooks.enhance(one, cfg.enhance, srcIdx);
    if (better !== one) doc = await PL.PDFDocument.load(better, { updateMetadata: false });
  }
  const T = arr ? list.length : total;                      // the file the tools see
  const pos = arr ? need : [index];                          // the place of each shown page in that file
  const sel = (c, at) => !c || !c.pages || c.pages === "all" || pickPages(T, c).has(at);
  const info = [];
  for (let i = 0; i < srcIdx.length; i++) {
    const an = cfg.crop && cfg.crop.mode === "auto" && hooks.analyze ? (await hooks.analyze(bytes, { bbox: true, pages: [srcIdx[i]] }))[srcIdx[i]] : null;
    info.push({ page: doc.getPage(i), an });
  }
  if (small.flatten) flattenAll(doc, info);
  if (small.crop) for (const f of info) cropPage(f.page, small.crop, f.an);
  if (small.rotate) info.forEach((f, i) => { if (sel(small.rotate, pos[i])) f.page.setRotation(PL.degrees((rotOf(f.page) + (+small.rotate.angle || 90) + 720) % 360)); });
  if (small.resize) await resizeAll(doc, info, small.resize);
  let at = index, count = total;
  if (arr) {
    if ((arr.mode || "reverse") !== "reverse") await arrangeAll(doc, info, { ...arr, seqIdx: plan.sheet.map((x) => (x == null ? null : need.indexOf(x))) });
    count = Math.ceil(plan.seq.length / plan.per);
  }
  const pg = info[0].page, tot = count;
  const selC = (c, k) => !c || !c.pages || c.pages === "all" || pickPages(count, c).has(k);
  if (small.mark && selC(small.mark, at)) { const fk = await fontPair(hooks, small.mark); await markPage(doc, pg, small.mark, {}, hooks, fk); }
  if (small.header) { const fk = await headerFonts(hooks, small.header); headerPage(doc, pg, small.header, { n: at + 1, total: tot, file: hooks.file || "", date: hooks.dateText || "" }, hooks, fk); }
  if (small.number && selC(small.number, at)) {
    const fk = await fontPair(hooks, small.number);
    const ns = pickPages(count, small.number);
    await numberPage(doc, pg, small.number, { n: numberAt(at, ns, small.number), total: numberTotal(ns, small.number, count) }, hooks, fk);
  }
  return doc.save();
}

/** Greedy line breaking of `text` (words separated by spaces) into lines no wider than `width` points. */
export function wrapText(text, dir, size, f, width) {
  const words = String(text).split(" "), lines = [];
  let cur = "";
  for (const w of words) {
    const cand = cur ? cur + " " + w : w;
    if (cur && shapeLine(cand, dir, size, f).width > width) { lines.push(cur); cur = w; } else cur = cand;
  }
  if (cur) lines.push(cur);
  return lines;
}
/**
 * Writes translated blocks onto a page of a pdf-lib document, each in the box of the text it replaces.
 * blocks: [{text, x0, x1, top, height, size, pitch, light?, fill?: "#rrggbb"}] in page space (y up): top = top edge of the first line,
 * height = the old block's height, size = old font size, pitch = old line distance. The text shrinks (to 55 %) until it fits the box;
 * Arabic is right-aligned at x1, other text left-aligned at x0. Returns how many blocks were written.
 */
export async function drawTranslated(doc, page, blocks, hooks) {
  const fk = await fontPair(hooks, { ar: "naskh", lat: "sans" });
  let buf = "", n = 0;
  for (const b of blocks) {
    const text = String(b.text || "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const dir = paraDir(text), W = Math.max(8, b.x1 - b.x0);
    let s = b.size, lines, lh;
    for (let k = 0; k < 14; k++) {
      lines = wrapText(text, dir, s, fk, W);
      lh = Math.min(1.6 * s, Math.max(1.2 * s, (b.pitch || b.size * 1.3) * s / b.size));
      if (s <= b.size * 0.55 || (lines.length - 1) * lh + s <= b.height * 1.1 + 1) break;
      s *= 0.93;
    }
    if (b.fill) {
      const [r, g, bl] = hexRgb(b.fill).map(n3);
      buf += `q ${r} ${g} ${bl} rg ${n3(b.x0 - 1)} ${n3(b.top - b.height - 1)} ${n3(W + 2)} ${n3(b.height + 2)} re f Q\n`;
    }
    const col = b.light ? "1 1 1" : "0 0 0";
    lines.forEach((line, i) => {
      const shaped = shapeLine(line, dir, s, fk), x = dir === "rtl" ? b.x1 - shaped.width : b.x0, y = b.top - s * 0.82 - i * lh;
      const ops = textOps(shaped, x, y);
      if (ops) buf += `q ${col} rg\n${ops}Q\n`;
    });
    n++;
  }
  if (buf) addContent(doc, page, buf);
  return n;
}

/**
 * A new PDF made of paragraphs: paras = [{text, size?, bold?, gap?, color?}] ("" = a blank line), o = {size: [w, h], margin (cm), fontSize}.
 * Arabic and English are shaped and ordered like every other text this program writes (the letters are drawn as outlines).
 * Returns {bytes, pages}.
 */
export async function textDocument(paras, o, hooks) {
  const doc = await PL.PDFDocument.create();
  const [W, H] = (o && o.size) || PAGE_SIZES.a4, M = ((o && o.margin) ?? 2) * PT_CM, base = (o && o.fontSize) || 12;
  const fk = await fontPair(hooks, { ar: "naskh", lat: "sans" }), fkB = await fontPair(hooks, { ar: "naskh", lat: "sans", bold: true });
  const ctx = doc.context;
  let page = null, y = 0, buf = "", count = 0;
  const flush = () => { if (page && buf) page.node.set(PL.PDFName.of("Contents"), ctx.register(ctx.flateStream(L1(buf)))); buf = ""; };
  const fresh = () => { flush(); page = doc.addPage([W, H]); count++; y = H - M - base; };
  for (const p of paras) {
    const text = String(p.text || "").replace(/\s+/g, " ").trim();
    const sz = p.size || base, f = p.bold ? fkB : fk;
    if (!text) { y -= sz * 0.9; continue; }
    const dir = paraDir(text), lines = wrapText(text, dir, sz, f, W - 2 * M);
    for (const line of lines) {
      if (!page || y < M) fresh();
      const shaped = shapeLine(line, dir, sz, f), x = dir === "rtl" ? W - M - shaped.width : M;
      const rgb = hexRgb(p.color || "#000000").map(n3);
      const ops = textOps(shaped, x, y);
      if (ops) buf += `q ${rgb.join(" ")} rg\n${ops}Q\n`;
      y -= sz * 1.55;
    }
    y -= p.gap ?? sz * 0.5;
  }
  if (!page) fresh();
  flush();
  return { bytes: await doc.save(), pages: count };
}
