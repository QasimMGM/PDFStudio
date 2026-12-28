// PDFStudio — Tools: compression of the pictures inside a PDF (runs on this computer).
//
// For every picture that is drawn on a page: when it has more pixels than the chosen resolution needs at the size it is
// drawn, it is scaled down; it is re-encoded with the chosen JPEG quality (or as grey / black-and-white when asked).
// A picture is replaced only when the new one is clearly smaller. Text, fonts and vector drawings are not touched.
// Left alone: masks, pictures with colour-key masks or a /Decode array, CMYK, 16-bit, and pictures that are only used
// inside embedded forms.

import * as PL from "../vendor/pdf-lib/pdf-lib.esm.min.js";

const N = PL.PDFName.of;
const mulM = (m, c) => [m[0] * c[0] + m[1] * c[2], m[0] * c[1] + m[1] * c[3], m[2] * c[0] + m[3] * c[2], m[2] * c[1] + m[3] * c[3], m[4] * c[0] + m[5] * c[2] + c[4], m[4] * c[1] + m[5] * c[3] + c[5]];
const toBlob = (cv, type, q) => new Promise((r) => cv.toBlob(r, type, q));

/** name → widest width (points) at which the page draws the XObject of that name. */
export function placements(src) {
  const out = new Map(), stack = []; let ctm = [1, 0, 0, 1, 0, 0], nums = [], last = null, i = 0;
  const n = src.length, ws = (c) => c === " " || c === "\n" || c === "\r" || c === "\t" || c === "\f" || c === "\0";
  const delim = (c) => "()<>[]{}/%".includes(c);
  while (i < n) {
    const c = src[i];
    if (ws(c)) { i++; continue; }
    if (c === "%") { while (i < n && src[i] !== "\n" && src[i] !== "\r") i++; continue; }
    if (c === "(") { let d = 1; i++; while (i < n && d) { const x = src[i]; if (x === "\\") i++; else if (x === "(") d++; else if (x === ")") d--; i++; } continue; }
    if (c === "<") { if (src[i + 1] === "<") { i += 2; continue; } while (i < n && src[i] !== ">") i++; i++; continue; }
    if (c === ">" || c === "[" || c === "]" || c === "{" || c === "}") { i++; continue; }
    if (c === "/") { let j = i + 1; while (j < n && !ws(src[j]) && !delim(src[j])) j++; last = src.slice(i + 1, j); i = j; continue; }
    let j = i; while (j < n && !ws(src[j]) && !delim(src[j])) j++;
    const tok = src.slice(i, j); i = j;
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(tok)) { nums.push(parseFloat(tok)); continue; }
    if (tok === "q") stack.push(ctm);
    else if (tok === "Q") ctm = stack.pop() || ctm;
    else if (tok === "cm" && nums.length >= 6) ctm = mulM(nums.slice(-6), ctm);
    else if (tok === "Do" && last !== null) { const w = Math.hypot(ctm[0], ctm[1]); if (w > (out.get(last) || 0)) out.set(last, w); }
    else if (tok === "BI") { const m = /\sEI(?=[\s]|$)/.exec(src.slice(i)); i = m ? i + m.index + m[0].length : n; }
    nums = []; last = null;
  }
  return out;
}

function pageText(doc, page) {
  const c = page.node.normalizedEntries().Contents, parts = [];
  const one = (s) => { if (!s) return; if (s instanceof PL.PDFRawStream) parts.push(PL.decodePDFRawStream(s).decode()); else if (s.getContents) parts.push(s.getContents()); };
  if (c instanceof PL.PDFArray) for (let k = 0; k < c.size(); k++) one(doc.context.lookup(c.get(k))); else one(c);
  let s = ""; for (const p of parts) { for (let k = 0; k < p.length; k += 8192) s += String.fromCharCode.apply(null, p.subarray(k, k + 8192)); s += "\n"; }
  return s;
}

/** Colour samples of an image object as RGBA, or null when it is a kind we leave alone. */
async function decodeImage(ctx, stream, dict) {
  const W = dict.lookup(N("Width"), PL.PDFNumber).asNumber(), H = dict.lookup(N("Height"), PL.PDFNumber).asNumber();
  if (dict.get(N("ImageMask")) === PL.PDFBool.True || dict.has(N("Mask")) || dict.has(N("Decode"))) return null;
  const bpc = dict.lookupMaybe(N("BitsPerComponent"), PL.PDFNumber)?.asNumber() || 8;
  let filt = dict.lookup(N("Filter"));
  if (filt instanceof PL.PDFArray) { if (filt.size() !== 1) return null; filt = filt.lookup(0); }
  const fname = filt instanceof PL.PDFName ? filt.decodeText() : "";
  let cs = dict.lookup(N("ColorSpace")), comps = 0, pal = null;
  const csName = (x) => (x instanceof PL.PDFName ? x.decodeText() : "");
  let base = csName(cs);
  if (cs instanceof PL.PDFArray) {
    const k = csName(cs.lookup(0));
    if (k === "ICCBased") { const icc = cs.lookup(1); comps = icc.dict.lookup(N("N"), PL.PDFNumber).asNumber(); base = comps === 1 ? "DeviceGray" : comps === 3 ? "DeviceRGB" : "x"; }
    else if (k === "CalRGB") base = "DeviceRGB"; else if (k === "CalGray") base = "DeviceGray";
    else if (k === "Indexed" || k === "I") {
      const b = cs.lookup(1), bn = b instanceof PL.PDFArray ? (csName(b.lookup(0)) === "ICCBased" ? (b.lookup(1).dict.lookup(N("N"), PL.PDFNumber).asNumber() === 1 ? "DeviceGray" : "DeviceRGB") : csName(b.lookup(0))) : csName(b);
      const hival = cs.lookup(2, PL.PDFNumber).asNumber(), tab = cs.lookup(3);
      let bytes = tab instanceof PL.PDFRawStream ? PL.decodePDFRawStream(tab).decode() : tab && tab.asBytes ? tab.asBytes() : null;
      if (!bytes || (bn !== "DeviceRGB" && bn !== "DeviceGray" && bn !== "RGB" && bn !== "G")) return null;
      pal = { bytes, gray: bn === "DeviceGray" || bn === "G", hival }; base = "Indexed";
    }
  }
  if (base === "RGB") base = "DeviceRGB"; if (base === "G") base = "DeviceGray";
  if (!["DeviceRGB", "DeviceGray", "Indexed"].includes(base)) return null;
  const cv = document.createElement("canvas"); cv.width = W; cv.height = H;
  const cx = cv.getContext("2d", { willReadFrequently: true });
  let lossy = false;
  if (fname === "DCTDecode") {
    if (bpc !== 8) return null;
    const bm = await createImageBitmap(new Blob([stream.getContents()], { type: "image/jpeg" }));
    cx.drawImage(bm, 0, 0); bm.close && bm.close(); lossy = true;
  } else if (fname === "FlateDecode" || fname === "") {
    if (bpc !== 8 && !(base === "Indexed" && bpc <= 8)) return null;
    const raw = fname ? PL.decodePDFRawStream(stream).decode() : stream.getContents();
    const id = cx.createImageData(W, H), d = id.data;
    if (base === "DeviceRGB") { if (raw.length < W * H * 3) return null; for (let i = 0, p = 0, q = 0; i < W * H; i++, p += 3, q += 4) { d[q] = raw[p]; d[q + 1] = raw[p + 1]; d[q + 2] = raw[p + 2]; d[q + 3] = 255; } }
    else if (base === "DeviceGray") { if (raw.length < W * H) return null; for (let i = 0, q = 0; i < W * H; i++, q += 4) { d[q] = d[q + 1] = d[q + 2] = raw[i]; d[q + 3] = 255; } }
    else {
      const per = 8 / bpc, rb = Math.ceil((W * bpc) / 8), mask = (1 << bpc) - 1;
      if (raw.length < rb * H) return null;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const byte = raw[y * rb + ((x * bpc) >> 3)], v = (byte >> (8 - bpc - ((x * bpc) & 7))) & mask, q = (y * W + x) * 4;
        if (pal.gray) d[q] = d[q + 1] = d[q + 2] = pal.bytes[Math.min(v, pal.hival)]; else { const k = Math.min(v, pal.hival) * 3; d[q] = pal.bytes[k]; d[q + 1] = pal.bytes[k + 1]; d[q + 2] = pal.bytes[k + 2]; }
        d[q + 3] = 255;
      }
      void per;
    }
    cx.putImageData(id, 0, 0);
  } else return null;
  return { cv, W, H, lossy, few: base === "Indexed" };
}

/** Otsu threshold of a grey histogram. */
function otsu(hist, total) {
  let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
  let wB = 0, sB = 0, best = -1, th = 128;
  for (let t = 0; t < 256; t++) { wB += hist[t]; if (!wB) continue; const wF = total - wB; if (!wF) break; sB += t * hist[t]; const v = wB * wF * (sB / wB - (sum - sB) / wF) ** 2; if (v > best) { best = v; th = t; } }
  return th;
}

/**
 * Compress the pictures of a pdf-lib document in place.
 * o = {quality: 10..95, dpi: 36..600, mode: "color"|"gray"|"bw"}. Returns {images, saved}.
 */
export async function compressDoc(doc, o, hooks = {}) {
  const q = Math.min(95, Math.max(10, +o.quality || 70)) / 100, dpi = Math.min(600, Math.max(36, +o.dpi || 150)), mode = o.mode || "color";
  const ctx = doc.context, imgs = new Map();
  const pages = doc.getPages();
  for (let pi = 0; pi < pages.length; pi++) {
    if (hooks.stop && hooks.stop()) throw new Error("STOPPED");
    const page = pages[pi], res = page.node.normalizedEntries().Resources;
    const xo = res && res.lookupMaybe(N("XObject"), PL.PDFDict);
    if (!xo) continue;
    let pl; try { pl = placements(pageText(doc, page)); } catch { pl = new Map(); }
    for (const [name, w] of pl) {
      const ref = xo.get(N(name));
      if (!(ref instanceof PL.PDFRef)) continue;
      const e = imgs.get(ref.tag) || { ref, w: 0 };
      e.w = Math.max(e.w, w); imgs.set(ref.tag, e);
    }
    if (hooks.onPage) hooks.onPage(pi + 1, pages.length);
  }
  let count = 0, saved = 0, k = 0;
  for (const { ref, w } of imgs.values()) {
    if (hooks.stop && hooks.stop()) throw new Error("STOPPED");
    if (++k % 3 === 0) await new Promise((r) => setTimeout(r, 0));
    const stream = ctx.lookup(ref);
    if (!(stream instanceof PL.PDFRawStream)) continue;
    const dict = stream.dict;
    if (dict.lookupMaybe(N("Subtype"), PL.PDFName)?.decodeText() !== "Image") continue;
    let dec = null;
    try { dec = await decodeImage(ctx, stream, dict); } catch (e) { console.warn("image skipped", e); }
    if (!dec) continue;
    const { cv, W, H, lossy, few } = dec;
    const wantW = (w / 72) * dpi, f = wantW > 0 && W > wantW * 1.1 ? Math.max(0.05, wantW / W) : 1;
    const nw = Math.max(1, Math.round(W * f)), nh = Math.max(1, Math.round(H * f));
    const out = document.createElement("canvas"); out.width = nw; out.height = nh;
    const ox = out.getContext("2d", { willReadFrequently: true }); ox.imageSmoothingQuality = "high"; ox.drawImage(cv, 0, 0, nw, nh);
    const old = stream.getContentsSize();
    let contents, extra;
    const id = ox.getImageData(0, 0, nw, nh), d = id.data;
    if (mode === "bw") {
      const hist = new Uint32Array(256); const g = new Uint8Array(nw * nh);
      for (let i = 0, p = 0; i < g.length; i++, p += 4) { const v = (d[p] * 77 + d[p + 1] * 150 + d[p + 2] * 29) >> 8; g[i] = v; hist[v]++; }
      const th = otsu(hist, g.length), rb = Math.ceil(nw / 8), bits = new Uint8Array(rb * nh);
      for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) if (g[y * nw + x] > th) bits[y * rb + (x >> 3)] |= 128 >> (x & 7);
      contents = bits; extra = { cs: "DeviceGray", bpc: 1, flate: true };
    } else if (f < 1 && few && mode === "color") {                     // few colours (graphics): keep it lossless, only smaller
      const rgb = new Uint8Array(nw * nh * 3); for (let i = 0, p = 0, s = 0; i < nw * nh; i++, p += 4, s += 3) { rgb[s] = d[p]; rgb[s + 1] = d[p + 1]; rgb[s + 2] = d[p + 2]; }
      contents = rgb; extra = { cs: "DeviceRGB", bpc: 8, flate: true };
    } else if (!lossy && few) continue;                                  // a palette picture at its own size: nothing to win
    else {
      if (mode === "gray") for (let p = 0; p < d.length; p += 4) { const v = (d[p] * 77 + d[p + 1] * 150 + d[p + 2] * 29) >> 8; d[p] = d[p + 1] = d[p + 2] = v; }
      if (mode === "gray") ox.putImageData(id, 0, 0);
      const fill = document.createElement("canvas"); fill.width = nw; fill.height = nh;
      const fx = fill.getContext("2d"); fx.fillStyle = "#fff"; fx.fillRect(0, 0, nw, nh); fx.drawImage(out, 0, 0);
      contents = new Uint8Array(await (await toBlob(fill, "image/jpeg", q)).arrayBuffer()); extra = { cs: "DeviceRGB", bpc: 8, flate: false };
      fill.width = fill.height = 0;
    }
    cv.width = cv.height = 0; out.width = out.height = 0;
    const nd = { Type: "XObject", Subtype: "Image", Width: nw, Height: nh, ColorSpace: extra.cs, BitsPerComponent: extra.bpc };
    const sm = dict.get(N("SMask")); if (sm) nd.SMask = sm;
    const ns = extra.flate ? ctx.flateStream(contents, nd) : ctx.stream(contents, { ...nd, Filter: "DCTDecode", Length: contents.length });
    const nsz = extra.flate ? ns.getContentsSize() : contents.length;
    if (nsz < old * 0.95) { ctx.assign(ref, ns); count++; saved += old - nsz; }
  }
  return { images: count, saved };
}
