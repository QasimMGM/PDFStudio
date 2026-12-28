// PDFStudio — stamp / signature library: storage and the pictures it holds.
// Items are transparent PNGs made from an image (with optional background
// removal), typed text (any font and colour) or a pen drawing.

import { loadDocument } from "./viewer.js";

const KEY = "pdfstudio.library";
const blank = () => ({ cur: "g1", groups: [{ id: "g1", name: "", items: [] }] });
let lib = null;

export function loadLib() {
  if (lib) return lib;
  try { lib = JSON.parse(localStorage.getItem(KEY)); } catch { lib = null; }
  if (!lib || !lib.stamp || !lib.signature) lib = { stamp: blank(), signature: blank() };
  return lib;
}
export function saveLib() {
  try { localStorage.setItem(KEY, JSON.stringify(lib)); return true; } catch { return false; }
}
/** Replace the whole library by one read from a backup. Returns false (and changes nothing) when it is not a library or cannot be stored. */
export function replaceLib(next) {
  const okKind = (k) => k && Array.isArray(k.groups) && k.groups.length && k.groups.every((g) => g && Array.isArray(g.items) && g.items.every((i) => i && typeof i.png === "string" && i.w > 0 && i.h > 0));
  if (!next || !okKind(next.stamp) || !okKind(next.signature)) return false;
  const keep = lib;
  lib = { stamp: { ...next.stamp, cur: next.stamp.groups.some((g) => g.id === next.stamp.cur) ? next.stamp.cur : next.stamp.groups[0].id },
          signature: { ...next.signature, cur: next.signature.groups.some((g) => g.id === next.signature.cur) ? next.signature.cur : next.signature.groups[0].id } };
  if (!saveLib()) { lib = keep; return false; }
  return true;
}
export const uid = () => "L" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

export const FONTS = ["Segoe UI", "Tahoma", "Arial", "Times New Roman", "Traditional Arabic", "Sakkal Majalla", "Simplified Arabic",
  "Calibri", "Courier New", "Segoe Script", "Ink Free", "Brush Script MT", "Lucida Handwriting"];
const ARABIC = /[؀-ۿݐ-ݿﭐ-﷿ﹰ-﻿]/;

// ---------------------------------------------------------------- pictures
/** Trim transparent borders, limit the size, return {png, w, h}. */
export function finish(canvas, maxDim = 700) {
  const w = canvas.width, h = canvas.height;
  const data = canvas.getContext("2d").getImageData(0, 0, w, h).data;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (data[(y * w + x) * 4 + 3] > 8) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0) return null;
  const pad = 3;
  x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(w - 1, x1 + pad); y1 = Math.min(h - 1, y1 + pad);
  const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
  const k = Math.min(1, maxDim / Math.max(cw, ch));
  const out = document.createElement("canvas");
  out.width = Math.max(1, Math.round(cw * k)); out.height = Math.max(1, Math.round(ch * k));
  out.getContext("2d").drawImage(canvas, x0, y0, cw, ch, 0, 0, out.width, out.height);
  return { png: out.toDataURL("image/png"), w: out.width, h: out.height };
}

/**
 * Keeps a stored picture no denser than `dpi` at the size it will have on the page (widthPt points wide). Only a picture denser than that is
 * made smaller (PNG stays lossless); anything at or below it is returned untouched.
 */
export async function fitDensity(res, widthPt, dpi = 600) {
  const want = Math.round(widthPt / 72 * dpi);
  if (!res || !(want >= 16) || res.w <= want * 1.02) return res;
  const img = new Image();
  await new Promise((ok, no) => { img.onload = ok; img.onerror = no; img.src = res.png; });
  const k = want / res.w, c = document.createElement("canvas");
  c.width = want; c.height = Math.max(1, Math.round(res.h * k));
  const x = c.getContext("2d"); x.imageSmoothingEnabled = true; x.imageSmoothingQuality = "high";
  x.drawImage(img, 0, 0, c.width, c.height);
  const png = c.toDataURL("image/png");
  return png.length < res.png.length ? { png, w: c.width, h: c.height } : res;
}

/** Make the background colour transparent. bg = [r,g,b]; strength 0-100.
 *  edgeOnly: only the background that touches the picture's border is removed
 *  (same colours inside the drawing are kept). Works on a copy. */
export function removeBackground(srcCanvas, bg, strength, edgeOnly = true) {
  const c = document.createElement("canvas");
  c.width = srcCanvas.width; c.height = srcCanvas.height;
  const ctx = c.getContext("2d");
  ctx.drawImage(srcCanvas, 0, 0);
  if (!bg) return c;
  const im = ctx.getImageData(0, 0, c.width, c.height), d = im.data;
  const W = c.width, H = c.height;
  const thr = Math.max(2, (strength / 100) * 160), t0 = thr * 0.55;
  const dist = (i) => Math.hypot(d[i] - bg[0], d[i + 1] - bg[1], d[i + 2] - bg[2]);
  let mask = null;
  if (edgeOnly) {
    mask = new Uint8Array(W * H);
    const stack = [];
    const push = (x, y) => { const k = y * W + x; if (!mask[k] && dist(k * 4) < thr) { mask[k] = 1; stack.push(k); } };
    for (let x = 0; x < W; x++) { push(x, 0); push(x, H - 1); }
    for (let y = 0; y < H; y++) { push(0, y); push(W - 1, y); }
    while (stack.length) {
      const k = stack.pop(), x = k % W, y = (k - x) / W;
      if (x > 0) push(x - 1, y); if (x < W - 1) push(x + 1, y);
      if (y > 0) push(x, y - 1); if (y < H - 1) push(x, y + 1);
    }
  }
  for (let k = 0; k < W * H; k++) {
    if (mask && !mask[k]) continue;
    const i = k * 4, dd = dist(i);
    if (dd <= t0) d[i + 3] = 0;
    else if (dd < thr) d[i + 3] = Math.round(d[i + 3] * (dd - t0) / (thr - t0));
  }
  ctx.putImageData(im, 0, 0);
  return c;
}

/** Most common colour along the four corners (average of small patches). */
export function guessBackground(canvas) {
  const ctx = canvas.getContext("2d"), w = canvas.width, h = canvas.height, s = Math.max(1, Math.min(6, w >> 3, h >> 3));
  let r = 0, g = 0, b = 0, n = 0, clear = 0;
  for (const [x, y] of [[0, 0], [w - s, 0], [0, h - s], [w - s, h - s]]) {
    const d = ctx.getImageData(x, y, s, s).data;
    for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; n++; if (d[i + 3] < 20) clear++; }
  }
  if (clear > n / 2) return null; // already transparent
  return [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
}

export function renderText(text, font, color, size = 110) {
  const lines = text.replace(/\r/g, "").split("\n");
  const c = document.createElement("canvas");
  const ctx = c.getContext("2d");
  const f = `${size}px "${font}", "Segoe UI", Tahoma, sans-serif`;
  ctx.font = f;
  const widths = lines.map((l) => ctx.measureText(l).width);
  const lh = size * 1.35;
  c.width = Math.ceil(Math.max(...widths, 10) + size); c.height = Math.ceil(lh * lines.length + size * 0.6);
  const x = c.getContext("2d");
  x.font = f; x.fillStyle = color; x.textBaseline = "alphabetic";
  lines.forEach((l, i) => {
    x.direction = ARABIC.test(l) ? "rtl" : "ltr";
    x.textAlign = "center";
    x.fillText(l, c.width / 2, size * 0.3 + lh * (i + 0.8));
  });
  return finish(c);
}

/** Read an image file or one page of a PDF into a canvas (transparent where the page is empty). */
export async function fileToCanvas(file, pageNum = 1) {
  const isPdf = /\.pdf$/i.test(file.name) || file.type === "application/pdf";
  if (!isPdf) {
    const url = URL.createObjectURL(file);
    const img = new Image();
    await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error("image")); img.src = url; });
    const k = Math.min(1, 1800 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(img.naturalWidth * k)); c.height = Math.max(1, Math.round(img.naturalHeight * k));
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    URL.revokeObjectURL(url);
    return { canvas: c, pdf: false };
  }
  const pdf = await loadDocument(new Uint8Array(await file.arrayBuffer())).promise;
  try {
    const page = await pdf.getPage(Math.min(Math.max(1, pageNum), pdf.numPages));
    const base = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: Math.min(3, 1800 / Math.max(base.width, base.height)) });
    const c = document.createElement("canvas");
    c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
    await page.render({ canvasContext: c.getContext("2d"), viewport: vp, background: "rgba(0,0,0,0)" }).promise;
    return { canvas: c, pdf: true, pages: pdf.numPages };
  } finally { try { pdf.destroy(); } catch { /* ignore */ } }
}
