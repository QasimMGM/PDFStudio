// PDFStudio — applies redactions to the PDF: the text and picture pixels inside the marked areas are really removed,
// then a solid box (optionally with a short label) is drawn over each area.

import * as PL from "../vendor/pdf-lib/pdf-lib.esm.min.js";
import { cutTextInForms, applyEdits, pageContent, fromL1 } from "./edit-save.js";
import { redactText } from "./content-redact.js";
import { listImages } from "./image-edit.js";

const { PDFName, PDFDict, PDFArray, PDFRef, PDFRawStream, PDFStream, PDFNumber, decodePDFRawStream, rgb } = PL;

const hexRgb = (h) => { const m = /^#?([0-9a-f]{6})$/i.exec(h || "") || [0, "000000"]; const n = parseInt(m[1], 16); return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]; };
const lum = (h) => { const [r, g, b] = hexRgb(h); return 0.299 * r + 0.587 * g + 0.114 * b; };
const hits = (a, b) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;

/** Box (page space, y up) of a pdf.js text item. */
export function itemBox(it) {
  const tr = it.transform, size = Math.hypot(tr[2], tr[3]) || 10;
  return { x0: tr[4], x1: tr[4] + it.width, y0: tr[5] - size * 0.28, y1: tr[5] + size * 0.9, size };
}
/** Does the item sit inside the mark? (a tall enough slice of it, not just the touching line above or below) */
export function itemInMark(it, m) {
  if (!it.str || !it.str.trim() || !(it.width > 0)) return false;
  const b = itemBox(it);
  const ox = Math.min(b.x1, m.x1) - Math.max(b.x0, m.x0), oy = Math.min(b.y1, m.y1) - Math.max(b.y0, m.y0);
  return ox > 0.4 && oy > (b.y1 - b.y0) * 0.3;
}

/** Width reader of a font resource, or null when it cannot be read. */
function fontReader(doc, fdict) {
  const ctx = doc.context;
  const L = (o) => (o instanceof PDFRef ? ctx.lookup(o) : o);
  try {
    const sub = L(fdict.get(PDFName.of("Subtype")));
    if (sub && sub.toString() === "/Type0") {
      const enc = L(fdict.get(PDFName.of("Encoding")));
      if (!enc || !/^\/Identity-H$/.test(enc.toString())) return null;
      const desc = L(L(fdict.get(PDFName.of("DescendantFonts"))).get(0));
      const dwo = L(desc.get(PDFName.of("DW"))); const dw = dwo instanceof PDFNumber ? dwo.asNumber() : 1000;
      const W = L(desc.get(PDFName.of("W"))), map = new Map(), ranges = [];
      if (W instanceof PDFArray) {
        const a = W.asArray().map(L); let i = 0;
        while (i < a.length) {
          const c0 = a[i].asNumber(); const nx = a[i + 1];
          if (nx instanceof PDFArray) { nx.asArray().forEach((w, k) => map.set(c0 + k, L(w).asNumber())); i += 2; }
          else { ranges.push([c0, nx.asNumber(), a[i + 2].asNumber()]); i += 3; }
        }
      }
      return { bytes: 2, width: (c) => { if (map.has(c)) return map.get(c); for (const r of ranges) if (c >= r[0] && c <= r[1]) return r[2]; return dw; } };
    }
    if (sub && (sub.toString() === "/Type3")) return null;
    const first = L(fdict.get(PDFName.of("FirstChar"))), widths = L(fdict.get(PDFName.of("Widths")));
    if (!(first instanceof PDFNumber) || !(widths instanceof PDFArray)) return null;
    const f0 = first.asNumber(), ws = widths.asArray().map((w) => { const n = L(w); return n instanceof PDFNumber ? n.asNumber() : 0; });
    const fd = L(fdict.get(PDFName.of("FontDescriptor"))); let miss = 0;
    if (fd instanceof PDFDict) { const m = L(fd.get(PDFName.of("MissingWidth"))); if (m instanceof PDFNumber) miss = m.asNumber(); }
    return { bytes: 1, width: (c) => (c >= f0 && c - f0 < ws.length ? ws[c - f0] : miss) };
  } catch { return null; }
}

const num = (o) => (o instanceof PDFNumber ? o.asNumber() : NaN);

/** Paint the pixels of a picture that fall inside the marks. Returns "wiped" | reason string. */
async function wipeImage(doc, ref, img, marks) {
  const ctx = doc.context;
  const st = ctx.lookup(ref);
  if (!(st instanceof PDFRawStream) && !(st instanceof PDFStream)) return "not a stream";
  const d = st.dict;
  const W = num(d.lookup(PDFName.of("Width"))), H = num(d.lookup(PDFName.of("Height")));
  if (!(W > 0 && H > 0) || W * H > 60e6) return "size";
  if (d.lookup(PDFName.of("ImageMask")) && d.lookup(PDFName.of("ImageMask")).toString() === "true") return "mask";
  let filt = d.lookup(PDFName.of("Filter"));
  const fl = filt instanceof PDFArray ? filt.asArray().map((x) => x.toString()) : filt ? [filt.toString()] : [];
  const cs = d.lookup(PDFName.of("ColorSpace"));
  const csn = cs && cs.toString();
  const c = img.ctm;
  const det = c[0] * c[3] - c[1] * c[2];
  if (Math.abs(det) < 1e-9) return "matrix";
  const test = (u, v) => {                       // pixel centre (u,v in the unit square) → inside any mark?
    const x = c[0] * u + c[2] * v + c[4], y = c[1] * u + c[3] * v + c[5];
    for (const m of marks) if (x >= m.x0 && x <= m.x1 && y >= m.y0 && y <= m.y1) return true;
    return false;
  };
  // pixel columns/rows worth testing: bounding box of the marks in unit-square space
  let u0 = 1, u1 = 0, v0 = 1, v1 = 0;
  const id = (x, y) => [((x - c[4]) * c[3] - (y - c[5]) * c[2]) / det, (-(x - c[4]) * c[1] + (y - c[5]) * c[0]) / det];
  for (const m of marks) for (const [x, y] of [[m.x0, m.y0], [m.x1, m.y0], [m.x0, m.y1], [m.x1, m.y1]]) { const [u, v] = id(x, y); u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v); }
  const px0 = Math.max(0, Math.floor(u0 * W) - 1), px1 = Math.min(W - 1, Math.ceil(u1 * W) + 1);
  const py0 = Math.max(0, Math.floor((1 - v1) * H) - 1), py1 = Math.min(H - 1, Math.ceil((1 - v0) * H) + 1);

  let comps, data, kind;
  if (fl.length === 1 && fl[0] === "/DCTDecode") {
    if (typeof createImageBitmap !== "function" || typeof document === "undefined") return "no decoder";
    const raw = st instanceof PDFRawStream ? st.contents : st.getContents();
    let bmp;
    try { bmp = await createImageBitmap(new Blob([raw], { type: "image/jpeg" })); } catch { return "jpeg"; }
    const cv = document.createElement("canvas"); cv.width = bmp.width; cv.height = bmp.height;
    const g = cv.getContext("2d", { willReadFrequently: true });
    g.drawImage(bmp, 0, 0);
    const id2 = g.getImageData(0, 0, cv.width, cv.height);
    const sx = cv.width / W, sy = cv.height / H;
    for (let y = Math.floor(py0 * sy); y <= Math.min(cv.height - 1, Math.ceil((py1 + 1) * sy)); y++)
      for (let x = Math.floor(px0 * sx); x <= Math.min(cv.width - 1, Math.ceil((px1 + 1) * sx)); x++)
        if (test((x + 0.5) / cv.width, 1 - (y + 0.5) / cv.height)) { const k = (y * cv.width + x) * 4; id2.data[k] = id2.data[k + 1] = id2.data[k + 2] = 0; id2.data[k + 3] = 255; }
    g.putImageData(id2, 0, 0);
    const blob = await new Promise((r) => cv.toBlob(r, "image/jpeg", 0.92));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const nd = d.clone(ctx);
    nd.set(PDFName.of("Width"), ctx.obj(cv.width)); nd.set(PDFName.of("Height"), ctx.obj(cv.height));
    nd.set(PDFName.of("ColorSpace"), PDFName.of("DeviceRGB")); nd.set(PDFName.of("BitsPerComponent"), ctx.obj(8));
    nd.set(PDFName.of("Filter"), PDFName.of("DCTDecode")); nd.delete(PDFName.of("DecodeParms")); nd.delete(PDFName.of("Decode"));
    nd.set(PDFName.of("Length"), ctx.obj(bytes.length));
    ctx.assign(ref, PDFRawStream.of(nd, bytes));
    return "wiped";
  }
  if (fl.length > 1 || (fl.length === 1 && fl[0] !== "/FlateDecode")) return "filter " + fl.join("");
  if (csn === "/DeviceRGB") comps = 3; else if (csn === "/DeviceGray") comps = 1; else return "colour space";
  if (num(d.lookup(PDFName.of("BitsPerComponent"))) !== 8) return "bits";
  try { data = st instanceof PDFRawStream ? decodePDFRawStream(st).decode() : st.getContents(); } catch { return "decode"; }
  if (data.length < W * H * comps) return "length";
  data = Uint8Array.from(data.subarray(0, W * H * comps));
  for (let y = py0; y <= py1; y++) for (let x = px0; x <= px1; x++)
    if (test((x + 0.5) / W, 1 - (y + 0.5) / H)) { const k = (y * W + x) * comps; for (let j = 0; j < comps; j++) data[k + j] = 0; }
  const nd = d.clone(ctx);
  nd.delete(PDFName.of("Filter")); nd.delete(PDFName.of("DecodeParms"));
  const z = ctx.flateStream(data);
  for (const [k, v] of nd.entries()) if (!["Length", "Filter", "DecodeParms"].includes(k.asString().slice(1))) z.dict.set(k, v);
  ctx.assign(ref, z);
  return "wiped";
}

/**
 * doc: PDFDocument. data: {marks:[{id,page,x0,y0,x1,y1,fill,label}], items: Map(page → pdf.js text items)}.
 * Returns {text, expanded, pics, picsLeft, annots, notCut, labels}.
 */
export async function applyRedactions(doc, data, resolveFont, fontkit) {
  const pages = doc.getPages(), ctx = doc.context;
  const rep = { text: 0, whole: 0, pics: 0, picsLeft: 0, annots: 0 };
  const byPage = new Map();
  for (const m of data.marks) { if (!byPage.has(m.page)) byPage.set(m.page, []); byPage.get(m.page).push(m); }
  const fills = new Map();   // page → [{x0,y0,x1,y1,fill}]
  const exact = [], exactN = new Map();
  for (const [pn, marks] of byPage) {
    const page = pages[pn - 1]; if (!page) continue;
    const fl = fills.get(pn) || []; fills.set(pn, fl);
    const marksById = marks;
    // 1) text: single letters are cut out of the lines, the rest stays where it was
    {
      const res = page.node.Resources();
      const fonts = res ? res.lookup(PDFName.of("Font")) : null;
      const cache = new Map();
      const fontOf = (name) => {
        if (!cache.has(name)) { const fd = fonts instanceof PDFDict ? fonts.lookup(PDFName.of(name)) : null; cache.set(name, fd instanceof PDFDict ? fontReader(doc, fd) : null); }
        return cache.get(name);
      };
      const src = pageContent(doc, page);
      const r = redactText(src, marks, fontOf);
      if (r.out !== src) {
        const q = ctx.register(ctx.flateStream(fromL1("q\n"))), orig = ctx.register(ctx.flateStream(fromL1(r.out))), Q = ctx.register(ctx.flateStream(fromL1("\nQ\n")));
        page.node.set(PDFName.of("Contents"), ctx.obj([q, orig, Q]));
      }
      rep.text += r.changed; rep.whole += r.whole;
      // marks made from searched words are painted exactly over the cut letters
      for (const f of r.fills) exact.push(f);
      for (const [id, n] of r.exactDone) exactN.set(id, n);
      const regions = []; let k = 0;
      for (const it of data.items.get(pn) || []) {
        const m = marks.find((q) => itemInMark(it, q)); if (!m) continue;
        const b = itemBox(it), tr = it.transform;
        regions.push({ id: "r" + (k++), x0: tr[4] - 1.2, x1: tr[4] + 1.2, y0: tr[5] - b.size * 0.3, y1: tr[5] + b.size * 0.3, items: [{ x: tr[4], w: it.width }] });
      }
      if (regions.length && r.forms.length) rep.text += cutTextInForms(doc, page, regions);
    }
    // the boxes: exact ones for searched words, the drawn rectangle for everything else
    for (const m of marks) {
      const full = m.parts && m.parts.length && m.parts.every((p) => p.exact) && exactN.get(m.id) === m.parts.length;
      if (full) { for (const f of exact) if (f.id === m.id) fl.push({ x0: f.x0 - 0.3, x1: f.x1 + 0.3, y0: f.y0, y1: f.y1, fill: m.fill }); }
      else fl.push({ x0: m.x0, y0: m.y0, x1: m.x1, y1: m.y1, fill: m.fill });
    }
    // 2) pictures
    const res = page.node.Resources();
    const xo = res ? res.lookup(PDFName.of("XObject")) : null;
    const isImg = (name) => { const o = xo instanceof PDFDict ? xo.lookup(PDFName.of(name)) : null; const s = o instanceof PDFStream ? o.dict.lookup(PDFName.of("Subtype")) : null; return !!s && s.toString() === "/Image"; };
    const imgs = listImages(pageContent(doc, page), isImg);
    const done = new Set();
    for (const im of imgs) {
      if (!marks.some((m) => hits(im.rect, m))) continue;
      if (im.kind !== "xobj") { rep.picsLeft++; continue; }
      if (done.has(im.name)) continue;
      done.add(im.name);
      const draws = imgs.filter((q) => q.name === im.name);
      const ref = xo.get(PDFName.of(im.name));
      if (draws.length > 1 || !(ref instanceof PDFRef)) { rep.picsLeft++; continue; }
      let r = "fail";
      try { r = await wipeImage(doc, ref, im, marks); } catch (e) { console.warn(e); }
      if (r === "wiped") rep.pics++; else { rep.picsLeft++; console.warn("picture not wiped:", r); }
    }
    // 3) annotations (links, comments, …) that lie under a mark
    const an = page.node.Annots();
    if (an) {
      for (let i = an.size() - 1; i >= 0; i--) {
        const dct = ctx.lookupMaybe(an.get(i), PDFDict); if (!dct) continue;
        const r = dct.lookupMaybe(PDFName.of("Rect"), PDFArray); if (!r) continue;
        const v = []; for (let j = 0; j < 4; j++) { const n = r.lookupMaybe(j, PDFNumber); v.push(n ? n.asNumber() : NaN); }
        const a = { x0: Math.min(v[0], v[2]), x1: Math.max(v[0], v[2]), y0: Math.min(v[1], v[3]), y1: Math.max(v[1], v[3]) };
        if (marks.some((m) => hits(a, m))) { an.remove(i); rep.annots++; }
      }
    }
  }
  // 4) the boxes
  for (const [pn, list] of fills) {
    const page = pages[pn - 1];
    for (const f of list) {
      const [r, g, b] = hexRgb(f.fill);
      page.drawRectangle({ x: f.x0, y: f.y0, width: f.x1 - f.x0, height: f.y1 - f.y0, color: rgb(r, g, b), borderWidth: 0 });
    }
  }
  // 5) labels (drawn as ordinary new text so Arabic is shaped properly)
  const labels = [];
  for (const m of data.marks) {
    if (!m.label || !m.label.trim()) continue;
    const h = m.y1 - m.y0, w = m.x1 - m.x0;
    const size = Math.max(5, Math.min(14, h * 0.6, w / Math.max(3, m.label.length * 0.6)));
    labels.push({ id: "redlabel:" + m.id, key: "redlabel:" + m.id, page: m.page, text: m.label, x0: m.x0 + 2, x1: m.x1 - 2, baseline: m.y0 + (h - size * 0.7) / 2, size,
      color: lum(m.fill) > 0.5 ? "#000000" : "#ffffff", bold: false, italic: false, ar: "sans", lat: "sans", align: "center", regions: [], isNew: true, bg: "transparent", wsp: 0 });
  }
  if (labels.length) await applyEdits(doc, labels, resolveFont, fontkit);
  rep.labels = labels.length;
  return rep;
}

/**
 * Takes the text out of the boxes (the text step of applyRedactions, without the boxes and without touching pictures).
 * marks: [{id, x0, y0, x1, y1}] in page space; items: the pdf.js text items of the page. Returns how many text operations changed.
 */
export function removeTextIn(doc, page, marks, items) {
  const ctx = doc.context;
  const res = page.node.Resources();
  const fonts = res ? res.lookup(PDFName.of("Font")) : null;
  const cache = new Map();
  const fontOf = (name) => {
    if (!cache.has(name)) { const fd = fonts instanceof PDFDict ? fonts.lookup(PDFName.of(name)) : null; cache.set(name, fd instanceof PDFDict ? fontReader(doc, fd) : null); }
    return cache.get(name);
  };
  const src = pageContent(doc, page);
  const r = redactText(src, marks, fontOf);
  if (r.out !== src) {
    const q = ctx.register(ctx.flateStream(fromL1("q\n"))), orig = ctx.register(ctx.flateStream(fromL1(r.out))), Q = ctx.register(ctx.flateStream(fromL1("\nQ\n")));
    page.node.set(PDFName.of("Contents"), ctx.obj([q, orig, Q]));
  }
  let n = r.changed;
  const regions = []; let k = 0;
  for (const it of items || []) {
    const m = marks.find((q) => itemInMark(it, q)); if (!m) continue;
    const b = itemBox(it), tr = it.transform;
    regions.push({ id: "r" + (k++), x0: tr[4] - 1.2, x1: tr[4] + 1.2, y0: tr[5] - b.size * 0.3, y1: tr[5] + b.size * 0.3, items: [{ x: tr[4], w: it.width }] });
  }
  if (regions.length && r.forms.length) n += cutTextInForms(doc, page, regions);
  return n;
}
