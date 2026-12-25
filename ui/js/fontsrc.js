// PDFStudio — where the fonts for edited text come from.
//
// A font "key" is one of
//   naskh | sans | amiri | serif | mono   a font bundled with the program (ui/fonts)
//   fam:<Family>                          a font installed in Windows (bold/italic picked from the same family)
//   usr:<path>|<index>                    a font file the user chose by hand
//   mem:<name>                            a font file chosen in a plain browser (testing only)
// For the original font of a line the program first looks for the same font in Windows,
// then for a choice the user made earlier for that font name, and only then uses a bundled one.

import { FAMILIES, fontFile } from "./textwrite.js";
import * as platform from "./platform.js";

const MAP_KEY = "pdfstudio.fontmap", USER_KEY = "pdfstudio.userfonts", DIRS_KEY = "pdfstudio.fontdirs";
const MAX_EMBED = 12 * 1024 * 1024;

let faces = [];                       // installed faces
const byFamily = new Map();           // family -> faces[]
const userFaces = new Map();          // usr:/mem: key -> face
const memBytes = new Map();           // mem: key -> bytes
const listeners = new Set();
let started = null;

const jget = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const jset = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } };
const ping = () => listeners.forEach((f) => { try { f(); } catch (e) { console.warn(e); } });
export const onFontsChanged = (f) => { listeners.add(f); return () => listeners.delete(f); };

export const isExt = (key) => typeof key === "string" && key.includes(":");

// ------------------------------------------------------------------ index
export function setInstalledFaces(list) {
  faces = list || [];
  byFamily.clear();
  for (const f of faces) { if (!byFamily.has(f.family)) byFamily.set(f.family, []); byFamily.get(f.family).push(f); }
  ping();
}

/** Start reading the installed fonts once (in the background). */
export function initFonts() {
  if (!started) {
    for (const f of jget(USER_KEY, [])) userFaces.set(f.key, f);
    started = platform.listSystemFonts(fontDirs()).then((l) => { setInstalledFaces(l); platform.warmFonts(); });
  }
  return started;
}
export const installedFamilies = () => [...byFamily.entries()].filter(([, l]) => l.some((f) => !f.extra)).map(([k]) => k);
/** Families that come only from the user's extra font folders. */
export const folderFamilies = () => [...byFamily.entries()].filter(([, l]) => l.every((f) => f.extra)).map(([k]) => k);
export const fontDirs = () => jget(DIRS_KEY, []);
export const folderFaceCount = () => faces.filter((f) => f.extra).length;
/** Change the extra font folders: re-reads the fonts and forgets earlier shape matches. */
export async function setFontDirs(dirs) {
  jset(DIRS_KEY, dirs);
  shapeCache.clear();
  const l = await platform.listSystemFonts(dirs);
  setInstalledFaces(l);
  platform.warmFonts();
  return folderFaceCount();
}
export async function addFontDir() {
  const d = await platform.pickFolder(); if (!d) return null;
  const cur = fontDirs(); if (!cur.includes(d)) cur.push(d);
  return setFontDirs(cur);
}
export const myFontFiles = () => [...userFaces.values()];

// ------------------------------------------------------------------ matching
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9؀-ۿ]/g, "");
const STYLE_TAIL = /(mt|ps|bold|italic|oblique|regular|light|medium|semibold|demibold|black|heavy|roman|book|condensed)+$/;
const baseOf = (raw) => { let n = norm(String(raw).replace(/^[A-Z]{6}\+/, "")); for (let i = 0; i < 3; i++) { const m = n.replace(STYLE_TAIL, ""); if (m === n || m.length < 3) break; n = m; } return n; };
const nameOnly = (raw) => String(raw || "").replace(/^[A-Z]{6}\+/, "");

/** Pick the face of a family for the wanted style. `hint` = original font name ("Lotus-Light"). */
export function pickFace(list, bold, italic, hint = "") {
  if (!list || !list.length) return null;
  const h = norm(hint);
  let c = list.filter((f) => f.bold === !!bold && f.italic === !!italic);
  if (!c.length) c = list.filter((f) => f.bold === !!bold);
  if (!c.length) c = list;
  const REG = /^(regular|normal|book|roman)$/;
  const tok = c.find((f) => { const st = norm(f.style); return st.length >= 4 && !REG.test(st) && h.includes(st); });
  if (tok) return tok;
  return c.find((f) => /^(regular|normal|book|roman)$/.test(norm(f.style))) || c[0];
}

/** Family key of the installed font that matches a PDF font name, or null. */
export function matchInstalled(rawName) {
  if (!faces.length || !rawName) return null;
  const full = norm(nameOnly(rawName));
  const exact = faces.find((f) => norm(f.ps) === full || norm(f.full) === full);
  if (exact) return "fam:" + exact.family;
  const b = baseOf(rawName);
  if (b.length < 3) return null;
  let hit = null, diff = 1e9;
  for (const fam of byFamily.keys()) {
    const n = baseOf(fam);
    if (n === b) return "fam:" + fam;
    if (b.length >= 4 && n.length >= 4 && (n.startsWith(b) || b.startsWith(n))) {
      const d = Math.abs(n.length - b.length); if (d < diff) { diff = d; hit = fam; }
    }
  }
  return hit ? "fam:" + hit : null;
}

const shapeCache = new Map();         // original font name -> Promise<family key | null>
const MIN_SHAPE = 0.15;               // below this nothing really resembles the font: keep the built-in guess

/**
 * What to use for the font of a line: {ar?, lat?, sys?}.
 *  1. a font the user chose earlier for this font name (ar / lat)
 *  2. the installed font with the same name
 *  3. otherwise the installed font whose letter shapes are closest to the font inside the PDF
 */
export async function matchFont(rawName, fontData, ar) {
  const out = {};
  let mine = jget(MAP_KEY, {})[baseOf(rawName)];
  // a choice made while the original font was not installed gives way once it is installed
  if (mine && mine.exact !== true && matchInstalled(rawName)) mine = null;
  if (mine) { if (mine.ar && keyKnown(mine.ar)) out.ar = mine.ar; if (mine.lat && keyKnown(mine.lat)) out.lat = mine.lat; }
  const s = matchInstalled(rawName);
  if (s) out.sys = s;
  else if (fontData && fontData.length && platform.isTauri) {
    const ck = (baseOf(rawName) || String(rawName)) + (ar ? "|ar" : "");
    if (!shapeCache.has(ck)) {
      shapeCache.set(ck, platform.matchFontByShape(fontData, ar).then((r) => {
        const top = (r || []).find((m) => byFamily.has(m.family));
        return top && top.score >= MIN_SHAPE ? "fam:" + top.family : null;
      }));
    }
    const k = await shapeCache.get(ck);
    if (k) out.sys = k;
  }
  return out;
}
export function rememberFor(rawName, role, key) {
  const b = baseOf(rawName); if (!b) return;
  const m = jget(MAP_KEY, {}); m[b] = Object.assign(m[b] || {}, { [role]: key, exact: !!matchInstalled(rawName) }); jset(MAP_KEY, m);
}
function keyKnown(k) {
  if (!isExt(k)) return true;
  if (k.startsWith("fam:")) return byFamily.has(k.slice(4));
  return userFaces.has(k);
}

// ------------------------------------------------------------------ resolving a key to a face
function faceFor(key, bold, italic, hint) {
  if (key.startsWith("fam:")) return pickFace(byFamily.get(key.slice(4)), bold, italic, hint);
  return userFaces.get(key) || null;
}
export const labelOf = (key) => key.startsWith("fam:") ? key.slice(4) : (userFaces.get(key)?.family || key);

const fileCache = new Map();
async function faceBytes(face) {
  const id = face.path + "|" + face.index;
  if (!fileCache.has(id)) {
    fileCache.set(id, (async () => {
      let bytes = face.bytes || memBytes.get(face.key);
      if (!bytes) bytes = await platform.readBytes({ path: face.path });
      return extractFace(bytes, face.index || 0);
    })());
  }
  return fileCache.get(id);
}

/** A .ttc holds several fonts: copy one of them out as a normal font file. */
export function extractFace(bytes, index) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0) !== 0x74746366) return bytes;
  const off = dv.getUint32(12 + index * 4);
  const n = dv.getUint16(off + 4);
  const recs = [];
  let total = 12 + n * 16;
  for (let i = 0; i < n; i++) {
    const o = off + 12 + i * 16;
    const r = { tag: dv.getUint32(o), sum: dv.getUint32(o + 4), off: dv.getUint32(o + 8), len: dv.getUint32(o + 12) };
    recs.push(r); total += (r.len + 3) & ~3;
  }
  const out = new Uint8Array(total), od = new DataView(out.buffer);
  od.setUint32(0, dv.getUint32(off)); od.setUint16(4, n);
  const p = Math.pow(2, Math.floor(Math.log2(n)));
  od.setUint16(6, p * 16); od.setUint16(8, Math.floor(Math.log2(n))); od.setUint16(10, n * 16 - p * 16);
  let pos = 12 + n * 16;
  recs.forEach((r, i) => {
    const o = 12 + i * 16;
    od.setUint32(o, r.tag); od.setUint32(o + 4, r.sum); od.setUint32(o + 8, pos); od.setUint32(o + 12, r.len);
    out.set(bytes.subarray(r.off, r.off + r.len), pos); pos += (r.len + 3) & ~3;
  });
  return out;
}

const bundledLoad = async (file) => {
  const r = await fetch(new URL("../fonts/" + file, import.meta.url));
  if (!r.ok) throw new Error("font " + file);
  return new Uint8Array(await r.arrayBuffer());
};
const DEFAULT_KEY = { ar: "sans", lat: "sans" };

/**
 * Font bytes for saving. role: "ar"|"lat". Returns {id, bytes, ext}.
 * A missing or unreadable font silently becomes the bundled default (`note` says so).
 */
export async function resolveFont(role, key, bold, italic, hint = "") {
  if (isExt(key)) {
    try {
      const face = faceFor(key, bold, italic, hint);
      if (face) { const bytes = await faceBytes(face); return { id: key + "|" + face.path + "|" + face.index, bytes, ext: true, label: labelOf(key), has: { bold: !!face.bold, italic: !!face.italic } }; }
    } catch (e) { console.warn(e); }
    return { ...(await resolveFont(role, DEFAULT_KEY[role], bold, italic)), note: labelOf(key) };
  }
  const file = fontFile(FAMILIES[role][key] || FAMILIES[role][DEFAULT_KEY[role]], bold, role === "lat" && italic);
  return { id: file, bytes: await bundledLoad(file), ext: false, has: { bold: true, italic: role === "lat" } };
}
export const maxEmbedBytes = MAX_EMBED;

// ------------------------------------------------------------------ preview in the page
const cssNames = new Map(), loading = new Map();
let seq = 0;

/** CSS font for the on-screen preview: {family, bold, italic} (what the browser should apply). */
export function preview(role, key, bold, italic, hint = "") {
  const bundled = { family: (role === "ar" ? { sans: "NotoSansArabic", naskh: "NotoNaskhArabic", amiri: "Amiri" } : { sans: "Arimo", serif: "Tinos", mono: "Cousine" })[key] || (role === "ar" ? "NotoSansArabic" : "Arimo"), bold: !!bold, italic: !!italic };
  if (!isExt(key)) return bundled;
  const face = faceFor(key, bold, italic, hint);
  if (!face) return bundled;
  const id = face.path + "|" + face.index;
  if (!cssNames.has(id)) {
    cssNames.set(id, "PSX" + ++seq);
    const name = cssNames.get(id);
    loading.set(id, faceBytes(face).then((b) => { const ff = new FontFace(name, b.slice().buffer); return ff.load(); })
      .then((ff) => { document.fonts.add(ff); ping(); }).catch((e) => console.warn(e)));
  }
  // the family may lack a bold / italic face: let the browser slant or thicken the regular one
  return { family: cssNames.get(id) + '","' + bundled.family, bold: !!bold && !face.bold, italic: !!italic && !face.italic };
}

// ------------------------------------------------------------------ choosing a file by hand
/** Let the user pick a font file. Returns the new key (or null). */
export async function chooseFontFile() {
  let list = null;
  if (platform.isTauri) list = await platform.pickFontFile();
  else list = await pickInBrowser();
  if (!list || !list.length) return null;
  const f = list[0];
  const key = f.key || "usr:" + f.path + "|" + f.index;
  userFaces.set(key, { ...f, key, family: f.family });
  jset(USER_KEY, [...userFaces.values()].filter((x) => !x.key.startsWith("mem:")).map(({ bytes, ...r }) => r));
  ping();
  return key;
}

async function pickInBrowser() {
  return new Promise((resolve) => {
    const inp = document.createElement("input"); inp.type = "file"; inp.accept = ".ttf,.ttc";
    inp.onchange = async () => {
      const file = inp.files[0]; if (!file) return resolve(null);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const fk = globalThis.fontkit.create(extractFace(bytes, 0));
      const key = "mem:" + file.name;
      memBytes.set(key, bytes);
      resolve([{ key, family: fk.familyName || file.name, style: fk.subfamilyName || "", path: file.name, index: 0, bold: /bold/i.test(fk.subfamilyName || ""), italic: /italic|oblique/i.test(fk.subfamilyName || "") }]);
    };
    inp.click();
  });
}
