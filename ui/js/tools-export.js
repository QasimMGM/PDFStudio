// PDFStudio — Tools: the tools that make other kinds of files from a PDF
//   "from PDF": every page as a picture (PNG / JPG) or all the text as one text file
//   "extract images": the pictures inside the pages, each saved as its own file
// They work on the finished PDF of a file (after the page tools), through pdf.js, and hand every result to save().

import { loadDocument, pdfjsLib } from "./viewer.js";
import { repairForReading } from "./repair.js";
import { enrichItems } from "./pageinfo.js";
import { buildModel, textForItems } from "./textmodel.js";
import { translatePages } from "./tools-translate.js";
import { translateLayout } from "./tools-relayout.js";
import { buildDocx } from "./tools-docx.js";
import { textDocument } from "./tools-engine.js";

const pad = (n, w) => String(n).padStart(w, "0");
const toBlob = (cv, type, q) => new Promise((r) => cv.toBlob(r, type, q));
const blobBytes = async (b) => new Uint8Array(await b.arrayBuffer());

/** The text of every page (reading order, Arabic in logical order), pages separated by an empty line. */
export async function textOf(pdf, stop) {
  const out = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    if (stop()) throw new Error("STOPPED");
    const page = await pdf.getPage(n);
    const tc = await page.getTextContent({ includeMarkedContent: true, disableNormalization: true });
    const items = tc.items.filter((it) => it.str !== undefined);
    await enrichItems(page, tc, items, pdfjsLib.OPS);
    const model = buildModel(items);
    out.push(textForItems(model, new Set(items.map((_, i) => i))));
  }
  return out;
}

async function pageImages(pdf, o, save, stem, word, step, stop) {
  const w = String(pdf.numPages).length < 2 ? 2 : String(pdf.numPages).length;
  const jpg = o.fmt === "jpg", dpi = Math.max(36, Math.min(600, +o.dpi || 150));
  let size = 0;
  for (let n = 1; n <= pdf.numPages; n++) {
    if (stop()) throw new Error("STOPPED");
    step(n, pdf.numPages);
    const page = await pdf.getPage(n);
    const v0 = page.getViewport({ scale: 1 });
    const k = Math.min(dpi / 72, 8000 / Math.max(v0.width, v0.height));
    const vp = page.getViewport({ scale: k });
    const cv = document.createElement("canvas"); cv.width = Math.ceil(vp.width); cv.height = Math.ceil(vp.height);
    const cx = cv.getContext("2d");
    if (jpg) { cx.fillStyle = "#fff"; cx.fillRect(0, 0, cv.width, cv.height); }
    await page.render({ canvasContext: cx, viewport: vp, background: jpg ? "#fff" : "rgba(255,255,255,1)" }).promise;
    const bytes = await blobBytes(await toBlob(cv, jpg ? "image/jpeg" : "image/png", 0.92));
    cv.width = cv.height = 0;
    await save(`${stem} - ${word} ${pad(n, w)}`, jpg ? "jpg" : "png", bytes);
    size += bytes.length;
  }
  return { files: pdf.numPages, size };
}

/** The picture objects of a page → canvas, or null when pdf.js has nothing usable. */
function imageToCanvas(img) {
  const w = img.width, h = img.height;
  if (!w || !h) return null;
  const cv = document.createElement("canvas"); cv.width = w; cv.height = h;
  const cx = cv.getContext("2d");
  if (img.bitmap) { cx.drawImage(img.bitmap, 0, 0); return cv; }
  if (!img.data) return null;
  const rgba = new Uint8ClampedArray(w * h * 4), d = img.data;
  if (img.kind === 3 || d.length === w * h * 4) rgba.set(d.subarray ? d.subarray(0, rgba.length) : d);
  else if (img.kind === 2 || d.length === w * h * 3) { for (let i = 0, j = 0; i < w * h; i++, j += 3) { rgba[i * 4] = d[j]; rgba[i * 4 + 1] = d[j + 1]; rgba[i * 4 + 2] = d[j + 2]; rgba[i * 4 + 3] = 255; } }
  else if (img.kind === 1) {                                         // one bit per pixel, rows padded to whole bytes
    const rb = (w + 7) >> 3;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const v = d[y * rb + (x >> 3)] & (128 >> (x & 7)) ? 255 : 0; const i = (y * w + x) * 4; rgba[i] = rgba[i + 1] = rgba[i + 2] = v; rgba[i + 3] = 255; }
  } else return null;
  cx.putImageData(new ImageData(rgba, w, h), 0, 0);
  return cv;
}

async function embedded(pdf, o, save, stem, word, step, stop) {
  const OPS = pdfjsLib.OPS, jpg = o.fmt === "jpg", min = Math.max(1, +o.min || 50);
  let count = 0, size = 0;
  const seen = new Set();
  for (let n = 1; n <= pdf.numPages; n++) {
    if (stop()) throw new Error("STOPPED");
    step(n, pdf.numPages);
    const page = await pdf.getPage(n);
    const ol = await page.getOperatorList();
    for (let i = 0; i < ol.fnArray.length; i++) {
      const fn = ol.fnArray[i];
      if (fn !== OPS.paintImageXObject && fn !== OPS.paintInlineImageXObject) continue;
      const a = ol.argsArray[i];
      let img = null;
      try {
        if (fn === OPS.paintInlineImageXObject) img = a[0];
        else { const id = a[0]; const store = id.startsWith("g_") ? page.commonObjs : page.objs; img = await new Promise((res) => { store.get(id, res); setTimeout(() => res(null), 5000); }); }
      } catch { img = null; }
      if (!img || Math.min(img.width || 0, img.height || 0) < min) continue;
      const cv = imageToCanvas(img);
      if (!cv) continue;
      const sm = document.createElement("canvas"); sm.width = sm.height = 12;
      sm.getContext("2d").drawImage(cv, 0, 0, 12, 12);
      const sig = cv.width + "x" + cv.height + ":" + Array.from(sm.getContext("2d").getImageData(0, 0, 12, 12).data).join(",");
      if (seen.has(sig)) { cv.width = cv.height = 0; continue; }       // the same picture again (a logo on every page)
      seen.add(sig);
      let out = cv;
      if (jpg) { out = document.createElement("canvas"); out.width = cv.width; out.height = cv.height; const x = out.getContext("2d"); x.fillStyle = "#fff"; x.fillRect(0, 0, out.width, out.height); x.drawImage(cv, 0, 0); }
      const bytes = await blobBytes(await toBlob(out, jpg ? "image/jpeg" : "image/png", 0.95));
      cv.width = cv.height = 0; if (out !== cv) out.width = out.height = 0;
      count++;
      await save(`${stem} - ${word} ${pad(count, 3)}`, jpg ? "jpg" : "png", bytes);
      size += bytes.length;
    }
  }
  return { files: count, size };
}

/**
 * on = {fromPdf?: {fmt: "png"|"jpg"|"txt", dpi}, extract?: {fmt, min}}; save(name, ext, bytes); step(a, b); stop() → boolean.
 * words = {page, image}. Returns {files, size, noText?, noImages?}.
 */
export async function exportExtras(bytes, stem, on, words, save, step, stop, env = {}) {
  let view = bytes;
  try { view = (await repairForReading(bytes)) || bytes; } catch { /* the plain file */ }
  const pdf = await loadDocument(view.slice()).promise;
  const res = { files: 0, size: 0 };
  try {
    if (on.fromPdf) {
      if (on.fromPdf.fmt === "docx") {
        const r = await buildDocx(pdf, on.fromPdf.wmode === "page" ? "page" : "flow", { stop, onProgress: (a, b) => step(a, b) });
        if (r.noText) res.noText = true; else { await save(stem, "docx", r.bytes); res.files++; res.size += r.bytes.length; }
      } else if (on.fromPdf.fmt === "txt") {
        const pages = await textOf(pdf, stop);
        const text = pages.join("\n\n").trim();
        if (!text) res.noText = true;
        else {
          const enc = new TextEncoder().encode(text.replace(/\n/g, "\r\n"));
          const b = new Uint8Array(enc.length + 3); b.set([0xef, 0xbb, 0xbf]); b.set(enc, 3);       // with a BOM, so Notepad knows it is UTF-8
          await save(stem, "txt", b); res.files++; res.size += b.length;
        }
      } else { const r = await pageImages(pdf, on.fromPdf, save, stem, words.page, step, stop); res.files += r.files; res.size += r.size; }
    }
    if (on.translate && on.translate.fmt === "layout") {
      const r = await translateLayout(bytes, pdf, { from: on.translate.from, to: on.translate.to }, { stop, fetch: env.fetch, fontHooks: env.fontHooks, onProgress: (a, b) => step(Math.min(b, Math.floor(a) + 1), b) });
      if (r.noText) res.noText = true;
      else { await save(`${stem} - ${on.translate.to}`, "pdf", r.bytes); res.files++; res.size += r.bytes.length; }
    } else if (on.translate) {
      const pages = await textOf(pdf, stop);
      if (!pages.some((p) => p.trim())) res.noText = true;
      else {
        const r = await translatePages(pages, { from: on.translate.from, to: on.translate.to }, { stop, fetch: env.fetch, onProgress: (a, b) => step(Math.min(b, Math.floor(a) + 1), b) });
        const name = `${stem} - ${on.translate.to}`;
        if (on.translate.fmt === "pdf") {
          const paras = [];
          r.pages.forEach((txt, i) => { if (i) paras.push({ text: "" }); String(txt).split(/\n+/).forEach((l) => paras.push({ text: l, gap: 6 })); });
          const d = await textDocument(paras, { fontSize: 12 }, env.fontHooks || {});
          await save(name, "pdf", d.bytes); res.files++; res.size += d.bytes.length;
        } else {
          const text = r.pages.map((x) => String(x).trim()).filter(Boolean).join("\n\n");
          const enc = new TextEncoder().encode(text.replace(/\n/g, "\r\n")), b = new Uint8Array(enc.length + 3); b.set([0xef, 0xbb, 0xbf]); b.set(enc, 3);
          await save(name, "txt", b); res.files++; res.size += b.length;
        }
      }
    }
    if (on.extract) {
      const r = await embedded(pdf, on.extract, save, stem, words.image, step, stop);
      res.files += r.files; res.size += r.size;
      if (!r.files) res.noImages = true;
    }
  } finally { try { await pdf.destroy(); } catch { /* ignore */ } }
  return res;
}
