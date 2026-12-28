// PDFStudio — Tools: PDF → Word (.docx), made on this computer.
// Two ways: "flow" (paragraphs in reading order, pictures between them; easy to edit) and "page" (every text block and picture sits at the
// place it has on the page, like the PDF). The file is a plain OOXML package written here (no library), stored in a small zip writer.
import { pageBlocks, groupBlocks } from "./tools-relayout.js";
import { coveredByPicture } from "./tools-enhance.js";
import { pdfjsLib } from "./viewer.js";

// ------------------------------------------------------------------ zip (stored, no compression)
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (b) => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

/** files: [{name, data: Uint8Array}] → zip bytes. */
export function zipStore(files) {
  const enc = new TextEncoder(), parts = [], central = [];
  let off = 0;
  for (const f of files) {
    const name = enc.encode(f.name), crc = crc32(f.data), n = f.data.length;
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
    h.setUint16(10, 0, true); h.setUint16(12, 0x21, true); h.setUint32(14, crc, true); h.setUint32(18, n, true); h.setUint32(22, n, true);
    h.setUint16(26, name.length, true); h.setUint16(28, 0, true);
    parts.push(new Uint8Array(h.buffer), name, f.data);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true);
    c.setUint16(12, 0, true); c.setUint16(14, 0x21, true); c.setUint32(16, crc, true); c.setUint32(20, n, true); c.setUint32(24, n, true);
    c.setUint16(28, name.length, true); c.setUint32(42, off, true);
    central.push(new Uint8Array(c.buffer), name);
    off += 30 + name.length + n;
  }
  const csize = central.reduce((a, b) => a + b.length, 0), e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, csize, true); e.setUint32(16, off, true);
  const all = [...parts, ...central, new Uint8Array(e.buffer)], out = new Uint8Array(off + csize + 22);
  let p = 0; for (const a of all) { out.set(a, p); p += a.length; }
  return out;
}

// ------------------------------------------------------------------ helpers
const esc = (s) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const EMU = 12700, tw = (pt) => Math.round(pt * 20);
const hasAr = (s) => /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/.test(s);

/** Pictures drawn on a page: [{x0, y0, x1, y1}] in page space (y up), found by following the transform matrix through the drawing commands. */
export async function pictureRects(page) {
  const ops = await page.getOperatorList(), O = pdfjsLib.OPS, out = [];
  let m = [1, 0, 0, 1, 0, 0]; const st = [];
  const mul = (a, b) => [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];
  for (let i = 0; i < ops.fnArray.length; i++) {
    const f = ops.fnArray[i];
    if (f === O.save) st.push(m.slice());
    else if (f === O.restore) { if (st.length) m = st.pop(); }
    else if (f === O.transform) m = mul(ops.argsArray[i], m);
    else if (f === O.paintImageXObject || f === O.paintInlineImageXObject || f === O.paintImageMaskXObject || f === O.paintJpegXObject) {
      const xs = [0, 1, 1, 0].map((u, k) => m[0] * u + m[2] * [0, 0, 1, 1][k] + m[4]), ys = [0, 1, 1, 0].map((u, k) => m[1] * u + m[3] * [0, 0, 1, 1][k] + m[5]);
      out.push({ x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) });
    }
  }
  return out;
}

/** Reading order of a page's blocks: top to bottom; where there are two columns, the first column is read before the second. */
export function readingOrder(items, width) {
  const mid = width / 2, rtlN = items.filter((b) => b.dir === "rtl").length, rtl = rtlN > items.length / 2;
  const narrow = (b) => b.x1 - b.x0 < 0.55 * width;
  const sorted = items.slice().sort((a, b) => b.top - a.top), out = []; let seg = [];
  const flush = () => {
    if (!seg.length) return;
    const col = (b) => ((b.x0 + b.x1) / 2 < mid ? 0 : 1), l = seg.filter((b) => col(b) === 0), r = seg.filter((b) => col(b) === 1);
    if (l.length && r.length) { const a = rtl ? r : l, b2 = rtl ? l : r; out.push(...a, ...b2); } else out.push(...seg);
    seg = [];
  };
  for (const b of sorted) { if (narrow(b)) seg.push(b); else { flush(); out.push(b); } }
  flush();
  return out;
}

async function renderPage(page, scale) {
  const vp = page.getViewport({ scale }), cv = document.createElement("canvas");
  cv.width = Math.ceil(vp.width); cv.height = Math.ceil(vp.height);
  const cx = cv.getContext("2d"); cx.fillStyle = "#fff"; cx.fillRect(0, 0, cv.width, cv.height);
  await page.render({ canvasContext: cx, viewport: vp, background: "#ffffff" }).promise;
  return { cv, vp };
}
const toBytes = (cv, type, q) => new Promise((res) => cv.toBlob(async (b) => res(new Uint8Array(await b.arrayBuffer())), type, q));

/** A picture cut out of the rendered page: {bytes, ext, w, h (pt)} */
async function crop(cv, vp, r, scale) {
  const [ax, ay] = vp.convertToViewportPoint(r.x0, r.y1), [bx, by] = vp.convertToViewportPoint(r.x1, r.y0);
  const x = Math.max(0, Math.floor(Math.min(ax, bx))), y = Math.max(0, Math.floor(Math.min(ay, by)));
  const w = Math.min(cv.width - x, Math.ceil(Math.abs(bx - ax))), h = Math.min(cv.height - y, Math.ceil(Math.abs(by - ay)));
  if (w < 2 || h < 2) return null;
  const c = document.createElement("canvas"); c.width = w; c.height = h;
  c.getContext("2d").drawImage(cv, x, y, w, h, 0, 0, w, h);
  const bytes = await toBytes(c, "image/jpeg", 0.88); c.width = c.height = 0;
  return { bytes, ext: "jpeg", w: w / scale, h: h / scale };
}

// ------------------------------------------------------------------ XML pieces
const FONT = (rtl) => `<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="${rtl ? "Arial" : "Calibri"}"/>`;
function run(text, size, rtl, bold) {
  const hs = Math.max(2, Math.round(size * 2));
  return `<w:r><w:rPr>${FONT(rtl)}${bold ? "<w:b/><w:bCs/>" : ""}${rtl ? "<w:rtl/>" : ""}<w:sz w:val="${hs}"/><w:szCs w:val="${hs}"/></w:rPr><w:t xml:space="preserve">${esc(text)}</w:t></w:r>`;
}
const dirOf = (b) => (b.dir === "rtl" || (b.dir !== "ltr" && hasAr(b.text)) ? "rtl" : "ltr");

function drawing(id, rid, w, h, anchor) {
  const cx = Math.round(w * EMU), cy = Math.round(h * EMU);
  const pic = `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${id}" name="Picture ${id}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic>`;
  if (!anchor) return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${id}" name="Picture ${id}"/>${pic}</wp:inline></w:drawing></w:r>`;
  return `<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${id}" behindDoc="1" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>${Math.round(anchor.x * EMU)}</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>${Math.round(anchor.y * EMU)}</wp:posOffset></wp:positionV><wp:extent cx="${cx}" cy="${cy}"/><wp:wrapNone/><wp:docPr id="${id}" name="Picture ${id}"/>${pic.replace("<a:graphic ", "<a:graphic ")}</wp:anchor></w:drawing></w:r>`;
}

/**
 * Builds the .docx of `pdf` (a pdf.js document). mode: "flow" | "page". env = {stop(), onProgress(i, n)}.
 * Returns {bytes} or {noText: true} (no text and no pictures at all).
 */
export async function buildDocx(pdf, mode, env = {}) {
  const media = [], rels = [], body = [];
  let nid = 1, any = false, lastSect = "";
  const addMedia = (img) => { const k = media.length + 1; media.push({ name: `image${k}.${img.ext}`, data: img.bytes }); rels.push(`<Relationship Id="rI${k}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image${k}.${img.ext}"/>`); return `rI${k}`; };
  const sizes = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    if (env.stop && env.stop()) throw new Error("STOPPED");
    env.onProgress && env.onProgress(i, pdf.numPages);
    const page = await pdf.getPage(i), vp1 = page.getViewport({ scale: 1 }), W = vp1.width, H = vp1.height;
    const { blocks } = await pageBlocks(page), real = blocks.filter((b) => /\p{L}|\p{N}/u.test(b.text));
    const pics = (await pictureRects(page)).filter((r) => r.x1 - r.x0 > 18 && r.y1 - r.y0 > 18);
    const full = pics.some((r) => (r.x1 - r.x0) * (r.y1 - r.y0) >= 0.8 * W * H);
    const scanned = !real.length && (full || (await coveredByPicture(page)));
    const useful = pics.filter((r) => !(full && real.length && (r.x1 - r.x0) * (r.y1 - r.y0) >= 0.8 * W * H));
    sizes.push([W, H]);
    const scale = 150 / 72, needRender = scanned || useful.length;
    let rc = null;
    if (needRender) rc = await renderPage(page, scale);
    const els = [];
    if (scanned) { const im = await crop(rc.cv, rc.vp, { x0: 0, x1: W, y0: 0, y1: H }, scale); if (im) els.push({ kind: "img", im, top: H, x0: 0, y0: 0, x1: W }); any = true; }
    else {
      for (const r of useful) { const im = await crop(rc.cv, rc.vp, r, scale); if (im) els.push({ kind: "img", im, top: r.y1, x0: r.x0, x1: r.x1, y0: r.y0 }); }
      for (const b of real) els.push({ kind: "txt", b, top: b.top });
      if (els.length) any = true;
    }
    if (rc) rc.cv.width = rc.cv.height = 0;
    const med = real.length ? real.map((b) => b.size).sort((a, b) => a - b)[Math.floor(real.length / 2)] : 11;
    if (mode === "page") {
      const out = [];
      for (const e of els) {
        if (e.kind === "img") {
          const rid = addMedia(e.im), id = ++nid;
          out.push(`<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/></w:pPr>${drawing(id, rid, e.im.w, e.im.h, { x: e.x0, y: H - e.top })}</w:p>`);
        } else {
          const b = e.b, rtl = dirOf(b) === "rtl", slack = Math.max(6, b.size * 1.5), w = b.x1 - b.x0 + slack, x = rtl ? b.x1 + slack * 0.2 - w : b.x0 - slack * 0.2, y = H - b.top;
          const runs = b.lines.map((l, k) => (k ? "<w:r><w:br/></w:r>" : "") + run(l.text, b.size * 0.98, rtl, false)).join("");
          out.push(`<w:p><w:pPr><w:framePr w:w="${tw(w)}" w:h="${tw(b.height)}" w:hRule="atLeast" w:hSpace="0" w:wrap="around" w:vAnchor="page" w:hAnchor="page" w:x="${tw(x)}" w:y="${tw(y)}"/>${rtl ? "<w:bidi/>" : ""}<w:spacing w:before="0" w:after="0" w:line="${Math.round(Math.max(b.pitch, b.size) * 20)}" w:lineRule="exact"/></w:pPr>${runs}</w:p>`);
        }
      }
      const sect = `<w:sectPr><w:pgSz w:w="${tw(W)}" w:h="${tw(H)}"/><w:pgMar w:top="0" w:right="0" w:bottom="0" w:left="0" w:header="0" w:footer="0" w:gutter="0"/></w:sectPr>`;
      out.push(`<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/>${sect}</w:pPr></w:p>`);
      body.push(...out);
    } else {
      const ordered = [], tx = els.filter((e) => e.kind === "txt").map((e) => e.b), ims = els.filter((e) => e.kind === "img");
      const seq = readingOrder(tx, W).map((b) => ({ kind: "txt", b, top: b.top }));
      // pictures go in front of the first text block that starts lower than they do
      for (const im of ims.sort((a, b) => b.top - a.top)) { const k = seq.findIndex((e) => e.top < im.top - 2 && e.kind === "txt"); seq.splice(k < 0 ? seq.length : k, 0, im); }
      ordered.push(...seq);
      const pageTxt = tx.filter((b) => dirOf(b) === "rtl").length > tx.length / 2;
      for (const e of ordered) {
        if (e.kind === "img") {
          const mw = Math.min(e.im.w, 451), s = mw / e.im.w, rid = addMedia(e.im), id = ++nid;
          body.push(`<w:p><w:pPr><w:spacing w:before="60" w:after="60"/><w:jc w:val="center"/></w:pPr>${drawing(id, rid, e.im.w * s, e.im.h * s, null)}</w:p>`);
        } else {
          const b = e.b, rtl = dirOf(b) === "rtl", head = b.size > med * 1.25, narrow = b.x1 - b.x0 < 0.8 * W, centred = narrow && Math.abs((b.x0 + b.x1) / 2 - W / 2) < 0.04 * W && b.lines.length < 3;
          const sz = Math.min(28, Math.max(7, head ? b.size : med * (b.size / med > 0.85 ? 1 : b.size / med)));
          body.push(`<w:p><w:pPr>${rtl ? "<w:bidi/>" : ""}<w:spacing w:before="${head ? 160 : 0}" w:after="${head ? 80 : 120}"/>${centred ? '<w:jc w:val="center"/>' : ""}</w:pPr>${run(b.text, sz, rtl, head)}</w:p>`);
        }
      }
      void pageTxt;
      if (i < pdf.numPages) body.push(`<w:p><w:r><w:br w:type="page"/></w:r></w:p>`);
    }
    page.cleanup();
  }
  if (!any) return { noText: true };
  const [W0, H0] = sizes[0], sectFinal = mode === "page" ? "" : `<w:sectPr><w:pgSz w:w="${tw(W0)}" w:h="${tw(H0)}"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="567" w:footer="567" w:gutter="0"/></w:sectPr>`;
  const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"';
  const enc = new TextEncoder(), X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  const exts = [...new Set(media.map((m) => m.name.split(".").pop()))].map((e) => `<Default Extension="${e}" ContentType="image/${e}"/>`).join("");
  const files = [
    { name: "[Content_Types].xml", data: enc.encode(`${X}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${exts}<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`) },
    { name: "_rels/.rels", data: enc.encode(`${X}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`) },
    { name: "word/_rels/document.xml.rels", data: enc.encode(`${X}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>${rels.join("")}</Relationships>`) },
    { name: "word/styles.xml", data: enc.encode(`${X}<w:styles ${NS}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Arial"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US" w:bidi="ar-SA"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="259" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style></w:styles>`) },
    { name: "word/document.xml", data: enc.encode(`${X}<w:document ${NS}><w:body>${body.join("")}${sectFinal}</w:body></w:document>`) },
    ...media.map((m) => ({ name: "word/media/" + m.name, data: m.data })),
  ];
  return { bytes: zipStore(files), pages: pdf.numPages };
}
