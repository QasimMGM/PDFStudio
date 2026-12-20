// PDFStudio — finding and changing pictures in a page's drawing instructions.
//
// A picture is drawn by "/Im1 Do" (or an inline BI … EI) inside whatever transformation is in force:
// the picture fills the unit square, moved/scaled/turned by the current matrix. To move, resize, copy,
// delete or replace a picture we only have to change that one instruction:
//
//   /Im1 Do      →   q <extra matrix> cm /Im1 Do Q        (moved / resized)
//   /Im1 Do      →   (nothing)                              (deleted)
//   /Im1 Do      →   /Im1 Do  q <matrix> cm /Im1 Do Q       (copied)
//
// The extra matrix is worked out so the picture lands exactly where the user put it.

import { parseOps, mul } from "./content-edit.js";

const IDENT = [1, 0, 0, 1, 0, 0];
const n4 = (v) => String(Math.round(v * 10000) / 10000);

/** Inverse of a 2D affine matrix. */
export function inv(m) {
  const d = m[0] * m[3] - m[1] * m[2] || 1e-12;
  return [m[3] / d, -m[1] / d, -m[2] / d, m[0] / d, (m[2] * m[5] - m[3] * m[4]) / d, (m[1] * m[4] - m[0] * m[5]) / d];
}

/**
 * The pictures drawn directly by a content stream, in drawing order.
 * isImageName(name) tells whether a /Name in the XObject resources is a picture (not a form).
 * Returns [{idx, kind:"xobj"|"inline", name, ctm, start, end, rect:{x0,y0,x1,y1}, aligned}] in page space (y up).
 */
export function listImages(src, isImageName) {
  const ops = parseOps(src);
  let ctm = IDENT;
  const stack = [];
  const out = [];
  const add = (r, kind, name) => {
    const c = ctm;
    const xs = [c[4], c[0] + c[4], c[2] + c[4], c[0] + c[2] + c[4]];
    const ys = [c[5], c[1] + c[5], c[3] + c[5], c[1] + c[3] + c[5]];
    const sc = Math.max(Math.hypot(c[0], c[1]), Math.hypot(c[2], c[3]), 1e-9);
    out.push({
      idx: out.length, kind, name, ctm: c, start: r.start, end: r.end,
      rect: { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) },
      aligned: Math.abs(c[1]) < 1e-3 * sc && Math.abs(c[2]) < 1e-3 * sc,
    });
  };
  for (const r of ops) {
    const a = r.args, v = (k) => (a[k] && a[k].t === "num" ? a[k].v : 0);
    if (r.op === "q") stack.push(ctm);
    else if (r.op === "Q") { if (stack.length) ctm = stack.pop(); }
    else if (r.op === "cm") ctm = mul([v(0), v(1), v(2), v(3), v(4), v(5)], ctm);
    else if (r.op === "Do" && a[0] && a[0].t === "name" && isImageName(a[0].v)) add(r, "xobj", a[0].v);
    else if (r.op === "BI") add(r, "inline", null);
  }
  return out;
}

/** Matrix that turns rectangle `from` into rectangle `to` (page space). */
export function rectMap(from, to) {
  const sx = (to.x1 - to.x0) / Math.max(1e-6, from.x1 - from.x0), sy = (to.y1 - to.y0) / Math.max(1e-6, from.y1 - from.y0);
  return [sx, 0, 0, sy, to.x0 - from.x0 * sx, to.y0 - from.y0 * sy];
}

const fmt = (m) => m.map(n4).join(" ");

// ---- turning, flipping and cropping
// A picture's orientation is "flip left-right first (f), then turn clockwise r quarter-turns".
// The crop (l,t,r,b) is the fraction of the WHOLE picture hidden on each side (as seen on the page).
const O_CW = [0, -1, 1, 0, 0, 1];   // quarter turn clockwise inside the unit square
export function orientM(o) {
  let m = o && o.f ? [-1, 0, 0, 1, 1, 0] : IDENT;
  for (let i = 0; i < ((o && o.r) || 0); i++) m = mul(m, O_CW);
  return m;
}
export const hasCrop = (c) => !!c && (c.l > 1e-4 || c.t > 1e-4 || c.r > 1e-4 || c.b > 1e-4);
export const hasShape = (o, c) => !!(o && (o.r || o.f)) || hasCrop(c);
/** The whole picture's rectangle, from the visible part and the crop. */
export function fullRect(v, c) {
  if (!hasCrop(c)) return { x0: v.x0, y0: v.y0, x1: v.x1, y1: v.y1 };
  const W = (v.x1 - v.x0) / Math.max(0.01, 1 - c.l - c.r), H = (v.y1 - v.y0) / Math.max(0.01, 1 - c.t - c.b);
  const x0 = v.x0 - c.l * W, y1 = v.y1 + c.t * H;
  return { x0, x1: x0 + W, y1, y0: y1 - H };
}
/** Draw operations for a picture that is turned, flipped and/or cropped; `inner` is the draw instruction itself. */
export function shapedDraw(ctm, vis, crop, ori, inner, fit, F = IDENT) {
  const full = fullRect(vis, crop);
  const odd = ori && ori.r % 2 === 1;
  const R = fit ? fitRect(full, odd ? fit.h : fit.w, odd ? fit.w : fit.h) : full;
  const D = [R.x1 - R.x0, 0, 0, R.y1 - R.y0, R.x0, R.y0];
  const Fm = mul(mul(F, orientM(ori)), D);
  const clip = hasCrop(crop) ? `${n4(vis.x0)} ${n4(vis.y0)} ${n4(vis.x1 - vis.x0)} ${n4(vis.y1 - vis.y0)} re W n ` : "";
  return `q ${fmt(inv(ctm))} cm ${clip}${fmt(Fm)} cm ${inner} Q`;
}
/** Flips already in the picture's own matrix (negative scale). */
export const flipsOf = (c) => [c[0] < 0 ? -1 : 1, 0, 0, c[3] < 0 ? -1 : 1, c[0] < 0 ? 1 : 0, c[3] < 0 ? 1 : 0];


/** Extra matrix (applied just before the picture is drawn) that makes the picture move from `from` to `to`. */
export function moveMatrix(ctm, from, to) {
  return mul(mul(ctm, rectMap(from, to)), inv(ctm));
}

/** Fit a picture of w×h pixels inside rect (keeps proportions, centred). */
export function fitRect(rect, w, h) {
  const rw = rect.x1 - rect.x0, rh = rect.y1 - rect.y0;
  const f = Math.min(rw / Math.max(1, w), rh / Math.max(1, h));
  const dw = w * f, dh = h * f;
  const cx = (rect.x0 + rect.x1) / 2, cy = (rect.y0 + rect.y1) / 2;
  return { x0: cx - dw / 2, x1: cx + dw / 2, y0: cy - dh / 2, y1: cy + dh / 2 };
}

/**
 * Rebuild a content stream with the picture changes.
 * found: listImages() result.
 * plan: Map(idx → {deleted, rect, repl:{name,w,h}|null, copies:[{rect, repl}]})
 *   rect = where the picture should be now (page space); repl = a new picture to draw instead (name in resources).
 * Returns the new stream text.
 */
export function rewrite(src, found, plan) {
  let out = "", pos = 0;
  for (const im of found) {
    const p = plan.get(im.idx); if (!p) continue;
    const orig = src.slice(im.start, im.end);
    const draw = (rect, repl, ori, crop) => {
      if (hasShape(ori, crop)) {
        return repl ? shapedDraw(im.ctm, rect, crop, ori, `/${repl.name} Do`, { w: repl.w, h: repl.h })
          : shapedDraw(im.ctm, rect, crop, ori, orig, null, flipsOf(im.ctm));
      }
      if (repl) {
        const t = fitRect(rect, repl.w, repl.h);
        const T = [t.x1 - t.x0, 0, 0, t.y1 - t.y0, t.x0, t.y0];
        return `q ${fmt(mul(T, inv(im.ctm)))} cm /${repl.name} Do Q`;
      }
      return `q ${fmt(moveMatrix(im.ctm, im.rect, rect))} cm ${orig} Q`;
    };
    let text = "";
    if (!p.deleted) text += p.rect || p.repl ? draw(p.rect || im.rect, p.repl, p.ori, p.crop) : orig;
    for (const c of p.copies || []) text += "\n" + draw(c.rect, c.repl, c.ori, c.crop);
    out += src.slice(pos, im.start) + text;
    pos = im.end;
  }
  return out + src.slice(pos);
}

/** Draw a brand-new picture on a page (page space rect). */
export function newImageOps(name, rect, ori, crop, w, h) {
  if (hasShape(ori, crop)) return shapedDraw(IDENT, rect, crop, ori, `/${name} Do`, null) + "\n";
  return `q ${fmt([rect.x1 - rect.x0, 0, 0, rect.y1 - rect.y0, rect.x0, rect.y0])} cm /${name} Do Q\n`;
}
