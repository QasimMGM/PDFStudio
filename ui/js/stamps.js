// PDFStudio — stamp / signature library: storage and the pictures it holds.
// Items are transparent PNGs made from an image (with optional background
// removal), typed text (any font and colour) or a pen drawing.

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

/** Make a colour transparent. bg = [r,g,b]; strength 0-100. Works on a copy. */
export function removeBackground(srcCanvas, bg, strength) {
  const c = document.createElement("canvas");
  c.width = srcCanvas.width; c.height = srcCanvas.height;
  const ctx = c.getContext("2d");
  ctx.drawImage(srcCanvas, 0, 0);
  const im = ctx.getImageData(0, 0, c.width, c.height), d = im.data;
  const thr = Math.max(2, (strength / 100) * 160), t0 = thr * 0.55;
  for (let i = 0; i < d.length; i += 4) {
    const dist = Math.hypot(d[i] - bg[0], d[i + 1] - bg[1], d[i + 2] - bg[2]);
    if (dist <= t0) d[i + 3] = 0;
    else if (dist < thr) d[i + 3] = Math.round(d[i + 3] * (dist - t0) / (thr - t0));
  }
  ctx.putImageData(im, 0, 0);
  return c;
}

/** Most common colour along the four corners (average of small patches). */
export function guessBackground(canvas) {
  const ctx = canvas.getContext("2d"), w = canvas.width, h = canvas.height, s = Math.max(1, Math.min(6, w >> 3, h >> 3));
  let r = 0, g = 0, b = 0, n = 0;
  for (const [x, y] of [[0, 0], [w - s, 0], [0, h - s], [w - s, h - s]]) {
    const d = ctx.getImageData(x, y, s, s).data;
    for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; n++; }
  }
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
