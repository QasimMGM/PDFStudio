// PDFStudio — reads and writes annotations in the PDF file with pdf-lib.
// Annotations are real PDF annotations (Highlight, Underline, StrikeOut, Text,
// FreeText, Square, Circle, Line, Ink, Stamp) with their own appearance, so any
// PDF reader shows them. A hidden /PDFStudio entry keeps our model so they can
// be edited again when the file is reopened here.

import * as PL from "../vendor/pdf-lib/pdf-lib.esm.min.js";
import { arrowHead, dashPattern, inkPathD, NOTE_SIZE, polyPoints, tfApply, visBox } from "./annot.js";
import { applyRedactions } from "./redact-save.js";
import { rasterTextbox } from "./raster.js";
import { applyEdits } from "./edit-save.js";
import { applyLinks } from "./link-save.js";
import { resolveFont } from "./fontsrc.js";

const { PDFDocument, PDFName, PDFDict, PDFArray, PDFHexString, PDFString, PDFRef, PDFRawStream, PDFStream, decodePDFRawStream,
  pushGraphicsState, popGraphicsState, drawObject } = PL;

const enc = new TextEncoder(), dec = new TextDecoder();
const num = (v) => String(Math.round(v * 1000) / 1000);
const hex = (h) => { const m = /^#?([0-9a-f]{6})$/i.exec(h || "") || [0, "000000"]; const n = parseInt(m[1], 16); return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]; };
const rgbOp = (h, stroke) => hex(h).map(num).join(" ") + (stroke ? " RG" : " rg");
const pdfDate = () => { const d = new Date(), p = (n) => String(n).padStart(2, "0"); return `D:${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`; };

/** Quick scan: does the file carry our hidden entry? */
export function hasOurMarker(bytes) {
  const pat = enc.encode("/PDFStudio");
  const n = bytes.length - pat.length;
  outer: for (let i = 0; i <= n; i++) {
    if (bytes[i] !== 47) continue;
    for (let j = 1; j < pat.length; j++) if (bytes[i + j] !== pat[j]) continue outer;
    return true;
  }
  return false;
}
export function isEncrypted(bytes) {
  // the trailer sits at the end, but in "fast web view" (linearized) files the first trailer is at the start
  const tail = dec.decode(bytes.subarray(Math.max(0, bytes.length - 4096)));
  const head = dec.decode(bytes.subarray(0, Math.min(bytes.length, 4096)));
  return /\/Encrypt\b/.test(tail) || /\/Encrypt\b/.test(head);
}

function pageMapper(page) {
  const b = page.getCropBox();
  const rot = ((page.getRotation().angle % 360) + 360) % 360;
  const { x: x0, y: y0, width: w, height: h } = b;
  return (X, Y) => {
    let u, v;
    switch (rot) {
      case 90: u = Y; v = X; break;
      case 180: u = w - X; v = Y; break;
      case 270: u = w - Y; v = h - X; break;
      default: u = X; v = h - Y;
    }
    return [x0 + u, y0 + v];
  };
}
const boxOf = (pts, pad = 0) => {
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  return [Math.min(...xs) - pad, Math.min(...ys) - pad, Math.max(...xs) + pad, Math.max(...ys) + pad];
};

// ------------------------------------------------------------------ reading
/** Pull our annotations out of a file. Returns null when there are none. */
export async function extractOurs(bytes) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const ctx = doc.context;
  const items = [];
  const kill = new Set();
  const collect = (obj, seen) => {
    if (obj instanceof PDFRef) { if (seen.has(obj)) return; seen.add(obj); collect(ctx.lookup(obj), seen); return; }
    if (obj instanceof PDFDict) { for (const [, v] of obj.entries()) collect(v, seen); return; }
    if (obj instanceof PDFArray) { for (let i = 0; i < obj.size(); i++) collect(obj.get(i), seen); return; }
    if (obj instanceof PDFStream) collect(obj.dict, seen);
  };
  doc.getPages().forEach((page, pi) => {
    const arr = page.node.Annots();
    if (!arr) return;
    for (let k = arr.size() - 1; k >= 0; k--) {
      const ref = arr.get(k);
      const d = ctx.lookupMaybe(ref, PDFDict);
      const j = d && d.get(PDFName.of("PDFStudio"));
      if (!j) continue;
      try {
        const st = ctx.lookup(j);
        const raw = st instanceof PDFRawStream ? decodePDFRawStream(st).decode() : st.getContents();
        const it = JSON.parse(dec.decode(raw)); it.page = pi + 1; items.push(it);
      } catch { continue; }
      arr.remove(k);
      collect(ref, kill);
    }
  });
  if (!items.length) return null;
  items.sort((a, b) => (a.z ?? 0) - (b.z ?? 0));
  const imgs = new Map();
  const cat = doc.catalog;
  const im = cat.lookupMaybe(PDFName.of("PDFStudioImages"), PDFDict);
  if (im) {
    for (const [k, v] of im.entries()) {
      try {
        const st = ctx.lookup(v);
        const raw = st instanceof PDFRawStream ? decodePDFRawStream(st).decode() : st.getContents();
        imgs.set(k.decodeText(), "data:image/png;base64," + b64(raw));
      } catch { /* skip */ }
    }
    collect(cat.get(PDFName.of("PDFStudioImages")), kill);
    cat.delete(PDFName.of("PDFStudioImages"));
  }
  for (const r of kill) ctx.delete(r);
  for (const it of items) delete it.z;
  const base = await doc.save({ updateFieldAppearances: false });
  return { base, items, imgs };
}

function b64(u8) { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); }
function fromB64(dataUrl) { const s = atob(dataUrl.slice(dataUrl.indexOf(",") + 1)); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; }

// ------------------------------------------------------------------ writing
/**
 * Build the final PDF: base file + every annotation.
 * flattenAll: draw everything into the pages (no annotations left).
 */
export async function buildPdf(baseBytes, items, imgs, { flattenAll = false, edits = [], imageEdits = null, linkEdits = [], redactEdits = null } = {}) {
  const doc = await PDFDocument.load(baseBytes, { updateMetadata: false });
  const ctx = doc.context;
  const pages = doc.getPages();
  // text edits first: they rewrite the page content, annotations are added on top afterwards
  let editReport = [];
  if (edits.length || (imageEdits && imageEdits.recs.length)) editReport = await applyEdits(doc, edits, resolveFont, globalThis.fontkit, undefined, imageEdits);
  if (linkEdits.length) applyLinks(doc, linkEdits);
  const imgCache = new Map();
  const embed = async (id) => {
    if (!imgCache.has(id)) imgCache.set(id, await doc.embedPng(fromB64(imgs.get(id))));
    return imgCache.get(id);
  };
  const keepImgs = new Set();

  // comments lying under a redaction mark are left out of the file (they would show or reveal what is hidden)
  const rm = redactEdits && redactEdits.marks.length ? redactEdits.marks : null;
  const underMark = (it, page, map) => {
    if (!rm) return false;
    const b = visBox(it), p1 = map(b.x, b.y), p2 = map(b.x + b.w, b.y + b.h);
    const r = { x0: Math.min(p1[0], p2[0]), x1: Math.max(p1[0], p2[0]), y0: Math.min(p1[1], p2[1]), y1: Math.max(p1[1], p2[1]) };
    return rm.some((m) => m.page === it.page && r.x0 < m.x1 && r.x1 > m.x0 && r.y0 < m.y1 && r.y1 > m.y0);
  };
  let z = 0;
  for (const it of items) {
    const page = pages[it.page - 1]; if (!page) continue;
    const map = pageMapper(page);
    if (underMark(it, page, map)) continue;
    const built = await buildItem(it, map, embed, ctx, doc);
    if (!built) continue;
    const form = ctx.register(ctx.flateStream(built.content, {
      Type: "XObject", Subtype: "Form", BBox: built.rect, Resources: built.resources,
    }));
    const flat = flattenAll || it.merge;
    if (flat) {
      const name = page.node.newXObject("PSF", form);
      page.pushOperators(pushGraphicsState(), drawObject(name), popGraphicsState());
      continue;
    }
    const json = { ...it, z: z++ }; delete json.page;
    if (it.imgId) keepImgs.add(it.imgId);
    const jref = ctx.register(ctx.flateStream(enc.encode(JSON.stringify(json))));
    const annot = {
      Type: "Annot", Subtype: built.subtype, Rect: built.rect, F: 4,
      NM: PDFString.of(it.id), M: PDFString.of(pdfDate()),
      AP: { N: form }, PDFStudio: jref, ...built.extra,
    };
    if (it.comment) annot.Contents = PDFHexString.fromText(it.comment);
    else if (it.type === "textbox" && it.text) annot.Contents = PDFHexString.fromText(it.text);
    page.node.addAnnot(ctx.register(ctx.obj(annot)));
  }
  let redactReport = null;
  if (redactEdits && redactEdits.marks.length) redactReport = await applyRedactions(doc, redactEdits, resolveFont, globalThis.fontkit);
  if (keepImgs.size) {
    const d = {};
    for (const id of keepImgs) if (imgs.get(id)) d[id] = ctx.register(ctx.stream(fromB64(imgs.get(id))));
    doc.catalog.set(PDFName.of("PDFStudioImages"), ctx.obj(d));
  }
  const bytes = await doc.save({ useObjectStreams: false, updateFieldAppearances: false });
  bytes.editReport = editReport;
  bytes.redactReport = redactReport;
  return bytes;
}

function gs(ctx, op, extra = {}) {
  return ctx.obj({ Type: "ExtGState", ca: op, CA: op, ...extra });
}

async function buildItem(it, map, embed, ctx, doc) {
  const op = it.type === "textbox" ? 1 : (it.opacity ?? 1);
  const fOp = it.fillOpacity ?? it.opacity ?? 1, sOp = it.strokeOpacity ?? it.opacity ?? 1;
  const M = it.tf ? (x, y) => { const q = tfApply(it.tf, x, y); return map(q[0], q[1]); } : (x, y) => map(x, y);
  const res = {};
  const withGs = (extra) => { res.ExtGState = { GS: gs(ctx, op, extra) }; return "/GS gs\n"; };
  let c = "", subtype = "", extra = {}, rect;

  const imageItem = async (png, x, y, w, h) => {
    const img = png;
    const P00 = M(x, y + h), P10 = M(x + w, y + h), P01 = M(x, y);
    res.XObject = { Im: img.ref };
    c = "q\n" + withGs() + [P10[0] - P00[0], P10[1] - P00[1], P01[0] - P00[0], P01[1] - P00[1], P00[0], P00[1]].map(num).join(" ") + " cm\n/Im Do\nQ\n";
    rect = boxOf([M(x, y), M(x + w, y), M(x, y + h), M(x + w, y + h)]);
  };
  const quadPts = (q) => [M(q.x, q.y), M(q.x + q.w, q.y), M(q.x, q.y + q.h), M(q.x + q.w, q.y + q.h)];
  const dashOps = (d) => { const a = d && dashPattern(d); return a ? `[${a.map(num).join(" ")}] 0 d\n` : ""; };
  const strokeStyle = (w, col, d) => `${num(w)} w\n${rgbOp(col, true)}\n${d && dashPattern(d) ? "0 J" : "1 J"} 1 j\n` + dashOps(d);
  const bs = (it) => { const a = dashPattern(it); return a ? { W: it.strokeW, S: "D", D: a } : { W: it.strokeW, S: "S" }; };

  switch (it.type) {
    case "highlight": {
      subtype = "Highlight";
      const all = [];
      c = "q\n" + withGs({ BM: "Multiply" }) + rgbOp(it.color) + "\n";
      for (const q of it.quads) {
        const [tl, tr, bl, br] = quadPts(q); all.push(tl, tr, bl, br);
        c += `${num(tl[0])} ${num(tl[1])} m ${num(tr[0])} ${num(tr[1])} l ${num(br[0])} ${num(br[1])} l ${num(bl[0])} ${num(bl[1])} l h f\n`;
      }
      c += "Q\n";
      rect = boxOf(all);
      extra = { C: hex(it.color), CA: op, QuadPoints: all.length ? it.quads.flatMap((q) => quadPts(q).flat()) : [] };
      break;
    }
    case "underline": case "strike": {
      subtype = it.type === "underline" ? "Underline" : "StrikeOut";
      const all = [];
      c = "q\n" + withGs() + strokeStyle(it.strokeW, it.color);
      for (const q of it.quads) {
        all.push(...quadPts(q));
        const y = it.type === "underline" ? q.y + q.h - it.strokeW : q.y + q.h * 0.52;
        const a = M(q.x, y), b = M(q.x + q.w, y);
        c += `${num(a[0])} ${num(a[1])} m ${num(b[0])} ${num(b[1])} l S\n`;
      }
      c += "Q\n";
      rect = boxOf(all);
      extra = { C: hex(it.color), CA: op, QuadPoints: it.quads.flatMap((q) => quadPts(q).flat()) };
      break;
    }
    case "note": {
      subtype = "Text";
      const x = it.x, y = it.y;
      const K = NOTE_SIZE / 22;
      const P = [[0, 0], [22, 0], [22, 16], [10, 16], [4, 21], [4, 16], [0, 16]].map(([dx, dy]) => M(x + dx * K, y + dy * K));
      c = "q\n" + withGs() + rgbOp(it.color) + "\n" + rgbOp("#555555", true) + "\n0.6 w 1 j\n";
      c += P.map((p, i) => `${num(p[0])} ${num(p[1])} ${i ? "l" : "m"}`).join(" ") + " h B\n";
      const l1 = [M(x + 5 * K, y + 5 * K), M(x + 17 * K, y + 5 * K)], l2 = [M(x + 5 * K, y + 10 * K), M(x + 13 * K, y + 10 * K)];
      c += "0.35 g\n0.35 G\n0.8 w 1 J\n" + [l1, l2].map(([a, b]) => `${num(a[0])} ${num(a[1])} m ${num(b[0])} ${num(b[1])} l S`).join("\n") + "\nQ\n";
      rect = boxOf(P, 1);
      extra = { C: hex(it.color), CA: op, Name: "Comment", Open: false };
      break;
    }
    case "textbox": {
      subtype = "FreeText";
      const png = await doc.embedPng(await rasterTextbox(it));
      await imageItem(png, it.x, it.y, it.w, it.h);
      extra = { DA: PDFString.of("/Helv 12 Tf 0 g"), CA: op };
      break;
    }
    case "stamp": case "signature": case "image": {
      subtype = "Stamp";
      await imageItem(await embed(it.imgId), it.x, it.y, it.w, it.h);
      extra = { Name: "PDFStudio", CA: op };
      break;
    }
    case "ink": {
      subtype = "Ink";
      const pts = it.points;
      const mapped = pts.map(([x, y]) => M(x, y));
      c = "q\n" + withGs() + strokeStyle(it.strokeW, it.stroke, it) + inkOps(pts, M) + "S\nQ\n";
      rect = boxOf(mapped, it.strokeW / 2 + 1);
      extra = { C: hex(it.stroke), CA: op, BS: bs(it), InkList: [mapped.flat()] };
      break;
    }
    case "rect": case "ellipse": {
      subtype = it.type === "rect" ? "Square" : "Circle";
      const { x, y, w, h } = it;
      const corners = [M(x, y), M(x + w, y), M(x, y + h), M(x + w, y + h)];
      res.ExtGState = { GS: ctx.obj({ Type: "ExtGState", ca: fOp, CA: sOp }) };
      c = "q\n/GS gs\n";
      if (it.fillOn) c += rgbOp(it.fill) + "\n";
      if (it.strokeW > 0) c += strokeStyle(it.strokeW, it.stroke, it);
      c += it.type === "rect" ? shapeRect(x, y, w, h, M) : shapeEllipse(x, y, w, h, M);
      c += it.fillOn && it.strokeW > 0 ? "B\n" : it.fillOn ? "f\n" : it.strokeW > 0 ? "S\n" : "n\n";
      c += "Q\n";
      rect = boxOf(corners, it.strokeW / 2 + 0.5);
      extra = { C: hex(it.stroke), CA: it.fillOn ? fOp : sOp, BS: bs(it) };
      if (it.fillOn) extra.IC = hex(it.fill);
      break;
    }
    case "polygon": case "star": {
      subtype = "Polygon";
      const vs = polyPoints(it).map(([x, y]) => M(x, y));
      res.ExtGState = { GS: ctx.obj({ Type: "ExtGState", ca: fOp, CA: sOp }) };
      c = "q\n/GS gs\n";
      if (it.fillOn) c += rgbOp(it.fill) + "\n";
      if (it.strokeW > 0) c += strokeStyle(it.strokeW, it.stroke, it) + "0 j\n";
      c += vs.map((q, i) => `${num(q[0])} ${num(q[1])} ${i ? "l" : "m"}`).join(" ") + " h\n";
      c += it.fillOn && it.strokeW > 0 ? "B\n" : it.fillOn ? "f\n" : it.strokeW > 0 ? "S\n" : "n\n";
      c += "Q\n";
      rect = boxOf(vs, it.strokeW * 1.5 + 0.5);
      extra = { C: hex(it.stroke), CA: it.fillOn ? fOp : sOp, BS: bs(it), Vertices: vs.flat() };
      if (it.fillOn) extra.IC = hex(it.fill);
      break;
    }
    case "line": case "arrow": {
      subtype = "Line";
      const a = M(it.x1, it.y1), b = M(it.x2, it.y2);
      c = "q\n" + withGs() + strokeStyle(it.strokeW, it.stroke, it);
      const pts = [a, b];
      if (it.type === "arrow") {
        const h = arrowHead(it), base = M(...h.base), tip = M(...h.tip), p1 = M(...h.a), p2 = M(...h.b);
        c += `${num(a[0])} ${num(a[1])} m ${num(base[0])} ${num(base[1])} l S\n[] 0 d\n${rgbOp(it.stroke)}\n`;
        c += `${num(tip[0])} ${num(tip[1])} m ${num(p1[0])} ${num(p1[1])} l ${num(p2[0])} ${num(p2[1])} l h f\n`;
        pts.push(tip, p1, p2);
      } else c += `${num(a[0])} ${num(a[1])} m ${num(b[0])} ${num(b[1])} l S\n`;
      c += "Q\n";
      rect = boxOf(pts, it.strokeW / 2 + 1);
      extra = { C: hex(it.stroke), CA: op, L: [a[0], a[1], b[0], b[1]], BS: bs(it), LE: ["None", it.type === "arrow" ? "ClosedArrow" : "None"] };
      break;
    }
    default: return null;
  }
  return { subtype, rect, content: c, resources: res, extra };
}

function inkOps(pts, M) {
  const P = (x, y) => { const m = M(x, y); return num(m[0]) + " " + num(m[1]); };
  if (pts.length === 1) { return `${P(pts[0][0], pts[0][1])} m ${P(pts[0][0] + 0.01, pts[0][1])} l `; }
  let s = `${P(...pts[0])} m `;
  if (pts.length === 2) return s + `${P(...pts[1])} l `;
  let cur = pts[0];
  for (let i = 1; i < pts.length - 1; i++) {
    const q = pts[i], m = [(pts[i][0] + pts[i + 1][0]) / 2, (pts[i][1] + pts[i + 1][1]) / 2];
    const c1 = [cur[0] + (2 / 3) * (q[0] - cur[0]), cur[1] + (2 / 3) * (q[1] - cur[1])];
    const c2 = [m[0] + (2 / 3) * (q[0] - m[0]), m[1] + (2 / 3) * (q[1] - m[1])];
    s += `${P(...c1)} ${P(...c2)} ${P(...m)} c `;
    cur = m;
  }
  return s + `${P(...pts[pts.length - 1])} l `;
}
function shapeRect(x, y, w, h, M) {
  const p = [M(x, y), M(x + w, y), M(x + w, y + h), M(x, y + h)];
  return p.map((q, i) => `${num(q[0])} ${num(q[1])} ${i ? "l" : "m"}`).join(" ") + " h\n";
}
function shapeEllipse(x, y, w, h, M) {
  const cx = x + w / 2, cy = y + h / 2, rx = w / 2, ry = h / 2, k = 0.5523;
  const P = (a, b) => { const m = M(a, b); return num(m[0]) + " " + num(m[1]); };
  return `${P(cx + rx, cy)} m ` +
    `${P(cx + rx, cy + k * ry)} ${P(cx + k * rx, cy + ry)} ${P(cx, cy + ry)} c ` +
    `${P(cx - k * rx, cy + ry)} ${P(cx - rx, cy + k * ry)} ${P(cx - rx, cy)} c ` +
    `${P(cx - rx, cy - k * ry)} ${P(cx - k * rx, cy - ry)} ${P(cx, cy - ry)} c ` +
    `${P(cx + k * rx, cy - ry)} ${P(cx + rx, cy - k * ry)} ${P(cx + rx, cy)} c h\n`;
}
