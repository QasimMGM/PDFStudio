// PDFStudio — writes real, correctly shaped text into a PDF page.
//
// What it solves: a PDF font is just a table of glyph pictures. Arabic letters change shape
// depending on their neighbours (start / middle / end of a word), words run right-to-left,
// numbers and English words run left-to-right inside an Arabic line, and little marks (dots,
// fatha, shadda) sit on top of letters. Here we
//   1. split the line into direction runs (bidi),
//   2. shape every run with the font's own tables (fontkit),
//   3. place every glyph exactly where the font says (including marks),
//   4. wrap it with /ActualText so readers still copy/search the real, logical text.

import { charClass } from "./textmodel.js";
import { reorder, mirrorChar } from "./bidi.js";

// Word draws only these as mirrored glyphs in right-to-left text; signs such as ≥ ≤ ∈ stay as they are on the page
const GLYPH_MIRROR = new Set(["(", ")", "[", "]", "{", "}", "<", ">", "«", "»"]);
const glyphMirror = (ch) => (GLYPH_MIRROR.has(ch) ? mirrorChar(ch) : ch);

/** Bundled fonts (ui/fonts). Latin ones come in 4 styles, Arabic in 2. */
export const FONT_DIR = "fonts/";
export const FAMILIES = {
  ar: { naskh: "NotoNaskhArabic", sans: "NotoSansArabic", amiri: "Amiri" },
  lat: { sans: "Arimo", serif: "Tinos", mono: "Cousine" },
};
export const fontFile = (family, bold, italic) =>
  `${family}-${bold ? 700 : 400}-${italic ? "italic" : "normal"}.ttf`;
export const AR_NAMES = { naskh: "Noto Naskh Arabic", sans: "Noto Sans Arabic", amiri: "Amiri" };
export const LAT_NAMES = { sans: "Arimo (Arial)", serif: "Tinos (Times)", mono: "Cousine (Courier)" };

export const isArabicCp = (cp) =>
  (cp >= 0x600 && cp <= 0x6ff) || (cp >= 0x750 && cp <= 0x77f) || (cp >= 0x8a0 && cp <= 0x8ff) ||
  (cp >= 0xfb50 && cp <= 0xfdff) || (cp >= 0xfe70 && cp <= 0xfeff);


/** Guess the style family from a PDF font name such as "ABCDEF+Arial-BoldMT". */
export function describeFont(rawName = "", flags = {}) {
  const n = String(rawName).replace(/^[A-Z]{6}\+/, "");
  const low = n.toLowerCase();
  const bold = flags.bold ?? /bold|black|heavy|demi|semibold/.test(low);
  const italic = flags.italic ?? /italic|oblique/.test(low);
  let lat = "sans";
  if (/courier|mono|consolas|cousine|typewriter|code/.test(low) || flags.mono) lat = "mono";
  else if (/times|serif(?!.*sans)|georgia|garamond|palatino|book|cambria|minion|tinos|roman|amiri|naskh|traditional|scheherazade|lateef/.test(low) && !/sans/.test(low)) lat = "serif";
  if (flags.serif === true && lat === "sans" && !/sans|arial|helvet/.test(low)) lat = "serif";
  let ar = "sans";
  if (/amiri|times|traditional|scheherazade|lateef|serif|simplified|book|roman/.test(low) && !/sans/.test(low)) ar = "amiri";
  else if (/naskh|arabic typesetting|geeza|tahoma|lotus|lateef|ruqaa/.test(low)) ar = "naskh";
  else if (/cairo|tajawal|sans|arial|segoe|calibri|helvetica|plex|dubai|almarai|kufi/.test(low)) ar = "sans";
  else if (lat === "serif") ar = "amiri";
  return { name: n, bold, italic, lat, ar };
}

// ------------------------------------------------------------------ bidi runs
/**
 * Split `text` into direction runs by the Unicode Bidirectional Algorithm (the same rules the browser and Word follow,
 * see bidi.js). Returns [{text, dir:"rtl"|"ltr"}] in VISUAL order (left to right on the page); inside a run the text
 * is still in logical order. Mirrored brackets are already applied. Invisible direction controls draw nothing.
 */
function visualRuns(text, base, map) {
  const chars = Array.from(text);
  const { order, levels, mirrored } = reorder(text, base);
  if (!order.length) return [];
  // one group = characters that follow each other in the text on the same level (they stay together on the page)
  const inOrder = new Set(order);
  const group = new Array(chars.length).fill(-1);
  let g = -1, prev = -1;
  for (let i = 0; i < chars.length; i++) {
    if (!inOrder.has(i)) continue;
    if (prev < 0 || levels[i] !== levels[prev]) g++;
    group[i] = g; prev = i;
  }
  const runs = [];
  let cur = -1;
  for (const i of order) {
    if (group[i] !== cur) { cur = group[i]; runs.push({ idx: [], dir: levels[i] & 1 ? "rtl" : "ltr" }); }
    runs[runs.length - 1].idx.push(i);
  }
  return runs.map((r) => {
    const idx = r.idx.sort((a, b) => a - b);
    const plain = idx.map((i) => (mirrored[i] ? glyphMirror(chars[i]) : chars[i]));
    // `shown`: what is drawn (digits may take another shape); `text`: what the line says (copied / searched)
    return { dir: r.dir, text: plain.join(""), shown: map ? idx.map((i, k) => map[i] || plain[k]).join("") : null };
  });
}

/** Paragraph direction: "rtl" when the first strong letter is Arabic/Hebrew. */
export function paraDir(text) {
  for (const c of text) { const k = charClass(c); if (k === "R") return "rtl"; if (k === "L" && /\p{L}/u.test(c)) return "ltr"; }
  return "ltr";
}

/**
 * Shape a whole line.
 * fk(role, cp) -> fontkit font for "ar" | "lat"
 * Returns {runs:[{role, text, glyphs, positions, scale, width, logical}], width}
 * with runs in VISUAL order (left to right on the page) and widths in points.
 */
/** Word spacing (in em) that makes a line of natural width `nat` fill `target`; falls back to `wsp0` when the change is too big. */
export function fitWsp(nat, target, n, size, wsp0 = 0, force = false) {
  if (!(target > 0) || !n) return wsp0;
  // forced (the user asked to keep the line length): whatever it takes, only absurd values are cut
  if (force) return Math.max(-0.6, Math.min(6, (target - nat) / (n * size)));
  if (nat < target * 0.8 || nat > target * 1.25) return wsp0;
  return Math.max(-0.1, Math.min(0.5, (target - nat) / (n * size)));
}
/** How an edited line keeps its width: "force" when the user ticked the option, "auto" for a detected justified line, else null. */
export function keepMode(e) {
  if (e.isNew) return null;
  if (e.keep === true) return "force";
  if (e.keep === false) return null;
  return e.flush ? "auto" : null;
}

export function shapeLine(text, base, size, fk, wsp = 0, map = null) {
  const visual = visualRuns(text, base, map);
  const shapedRuns = [];
  for (const r of visual) {
    // split a direction run by font (Arabic letters use the Arabic font, the rest the Latin one)
    const parts = [];
    let prevRole = null;
    const said = Array.from(r.text);
    Array.from(r.shown || r.text).forEach((c, ci) => {
      const cp = c.codePointAt(0);
      let role = isArabicCp(cp) ? "ar" : "lat";
      const neutral = /[\s\p{P}\p{S}]/u.test(c) && !isArabicCp(cp);
      if (neutral && prevRole) role = prevRole;           // keep spaces/punctuation with the word they follow
      if (!fk(role).hasGlyphForCodePoint(cp)) role = role === "ar" ? "lat" : "ar";
      const last = parts[parts.length - 1];
      if (last && last.role === role) { last.text += c; last.said += said[ci]; } else parts.push({ role, text: c, said: said[ci] });
      if (!neutral) prevRole = role;
    });
    const lay = parts.map((p) => {
      const f = fk(p.role);
      const lr = f.layout(p.text);
      let glyphs = lr.glyphs, positions = lr.positions;
      // the font's shaper orders glyphs by the script (Arabic: right-to-left). When the run's direction
      // is different (spaces/dashes inside an Arabic run, Arabic-Indic digits inside English), flip it.
      if (lr.direction && lr.direction !== r.dir) { glyphs = glyphs.slice().reverse(); positions = positions.slice().reverse(); }
      const scale = size / f.unitsPerEm;
      if (wsp) {   // keep the original word spacing: every space gets extra advance
        positions = positions.map((q, i) => (glyphs[i].codePoints || []).includes(32) || (glyphs[i].codePoints || []).includes(160) ? { ...q, xAdvance: q.xAdvance + wsp * f.unitsPerEm } : q);
      }
      const width = positions.reduce((s, q) => s + q.xAdvance, 0) * scale;
      return { role: p.role, logical: p.said, glyphs, positions, scale, width, dir: r.dir };
    });
    // inside a right-to-left run the parts follow each other from right to left
    shapedRuns.push({ dir: r.dir, parts: r.dir === "rtl" ? lay.reverse() : lay });
  }
  const runs = shapedRuns.flatMap((r) => r.parts);
  return { runs, width: runs.reduce((s, r) => s + r.width, 0) };
}

const n3 = (v) => String(Math.round(v * 1000) / 1000);
const hex4 = (v) => v.toString(16).padStart(4, "0");
const utf16hex = (s) => "FEFF" + [...s].map((c) => { const cp = c.codePointAt(0); return cp > 0xffff ? hex4(0xd800 + ((cp - 0x10000) >> 10)) + hex4(0xdc00 + ((cp - 0x10000) & 0x3ff)) : hex4(cp); }).join("");

/**
 * Content-stream text for a shaped line.
 * xStart: left edge of the line, y: baseline, fontName(role) -> resource name, rgb: [r,g,b] 0..1.
 */
/** Line spacing of a new multi-line text, as a multiple of the font size. */
export const LINE_H = 1.2;

export function lineOps(shaped, xStart, y, size, rgb, fontName, styleOf) {
  const col = rgb.map(n3).join(" ");
  let s = "q\n" + col + " rg\n" + col + " RG\n";
  let x = xStart;
  for (const r of shaped.runs) {
    if (r.glyphs.length) {
      const st = (styleOf && styleOf(r.role)) || {};
      const shear = st.si ? 0.2126 : 0;                    // 12° slant when the font has no italic
      s += `/Span <</ActualText <${utf16hex(r.logical)}>>> BDC\nBT\n/${fontName(r.role)} ${n3(size)} Tf\n`;
      if (st.sb) s += `2 Tr\n${n3(size * 0.028)} w\n`;   // fill + thin outline when the font has no bold
      let pen = x;
      const placed = r.glyphs.map((g, i) => {
        const p = r.positions[i];
        const o = [g.id, pen + (p.xOffset || 0) * r.scale, y + (p.yOffset || 0) * r.scale];
        pen += p.xAdvance * r.scale;
        return o;
      });
      // Like browsers do: glyphs are written in reading (logical) order, each at its own place,
      // so right-to-left words come out in the right order when the text is copied.
      if (r.dir === "rtl") placed.reverse();
      for (const [id, gx, gy] of placed) s += `1 0 ${shear} 1 ${n3(gx)} ${n3(gy)} Tm <${hex4(id)}> Tj\n`;
      s += "ET\nEMC\n";
    }
    x += r.width;
  }
  return s + "Q\n";
}
