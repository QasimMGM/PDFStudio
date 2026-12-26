// PDFStudio — applies text edits to a PDF with pdf-lib.
// For every edit: (1) the original text is cut out of the page's drawing instructions,
// (2) the new text is written as real text with the right font, direction and shaping.
// When the original cannot be cut out (text inside an odd structure), the old text is
// covered with the page's background colour instead and the edit is reported as "covered".

import * as PL from "../vendor/pdf-lib/pdf-lib.esm.min.js";
import { stripText, mul } from "./content-edit.js";
import { shapeLine, lineOps, paraDir, LINE_H, fitWsp, keepMode } from "./textwrite.js";
import { digitTargets } from "./digitshape.js";
import { listImages, rewrite, newImageOps } from "./image-edit.js";

const { PDFName, PDFArray, PDFDict, PDFRawStream, PDFStream, PDFRef, decodePDFRawStream } = PL;

export const L1 = (u8) => { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return s; };
export const fromL1 = (s) => { const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 255; return u; };
const hexRgb = (h) => { const m = /^#?([0-9a-f]{6})$/i.exec(h || "") || [0, "000000"]; const n = parseInt(m[1], 16); return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]; };
const n3 = (v) => String(Math.round(v * 1000) / 1000);

export function decodeStream(doc, obj) {
  const st = obj instanceof PDFRef ? doc.context.lookup(obj) : obj;
  if (st instanceof PDFRawStream) return decodePDFRawStream(st).decode();
  if (st instanceof PDFStream) return typeof st.getUnencodedContents === "function" ? st.getUnencodedContents() : st.getContents();
  return new Uint8Array(0);
}

/** All of a page's content as one latin1 string. */
export function pageContent(doc, page) {
  const c = page.node.Contents();
  if (!c) return "";
  const list = c instanceof PDFArray ? c.asArray() : [c];
  return list.map((r) => L1(decodeStream(doc, r))).join("\n");
}

/** Strip regions from a form XObject (recursively). Returns replacement stream or null. */
export function stripForm(doc, formRef, regions, ctm, removedAll, depth, parentRes) {
  if (depth > 4) return null;
  const form = doc.context.lookup(formRef);
  if (!(form instanceof PDFStream) || !form.dict) return null;
  const sub = form.dict.get(PDFName.of("Subtype"));
  if (!sub || sub.toString() !== "/Form") return null;
  const mArr = form.dict.lookup(PDFName.of("Matrix"));
  const m = mArr instanceof PDFArray ? mArr.asArray().map((x) => x.asNumber()) : [1, 0, 0, 1, 0, 0];
  const base = mul(m, ctm);
  const src = L1(decodeStream(doc, formRef));
  const r = stripText(src, regions, { baseCtm: base });
  let text = r.out, changed = r.removed.size > 0;
  for (const [id, n] of r.removed) removedAll.set(id, (removedAll.get(id) || 0) + n);
  const res = form.dict.lookup(PDFName.of("Resources")) || parentRes;
  const xo = res instanceof PDFDict ? res.lookup(PDFName.of("XObject")) : null;
  if (xo instanceof PDFDict) {
    const newXo = xo.clone(doc.context); let xoChanged = false;
    for (const f of r.forms) {
      const ref = xo.get(PDFName.of(f.name));
      if (!ref) continue;
      const rep = stripForm(doc, ref, regions, f.ctm, removedAll, depth + 1, res);
      if (rep) { newXo.set(PDFName.of(f.name), doc.context.register(rep)); xoChanged = true; }
    }
    if (xoChanged) { changed = true; }
    if (changed) {
      const dict = form.dict.clone(doc.context);
      dict.delete(PDFName.of("Filter")); dict.delete(PDFName.of("DecodeParms")); dict.delete(PDFName.of("Length"));
      if (xoChanged) {
        const nr = res.clone(doc.context); nr.set(PDFName.of("XObject"), newXo); dict.set(PDFName.of("Resources"), nr);
      }
      return doc.context.flateStream(fromL1(text), Object.fromEntries([...dict.entries()].map(([k, v]) => [k.decodeText?.() ?? k.asString().slice(1), v])));
    }
    return null;
  }
  if (!changed) return null;
  const dict = form.dict.clone(doc.context);
  dict.delete(PDFName.of("Filter")); dict.delete(PDFName.of("DecodeParms")); dict.delete(PDFName.of("Length"));
  return doc.context.flateStream(fromL1(text), Object.fromEntries([...dict.entries()].map(([k, v]) => [k.decodeText?.() ?? k.asString().slice(1), v])));
}

const u16 = (cp) => cp > 0xffff
  ? (0xd800 + ((cp - 0x10000) >> 10)).toString(16).padStart(4, "0") + (0xdc00 + ((cp - 0x10000) & 0x3ff)).toString(16).padStart(4, "0")
  : cp.toString(16).padStart(4, "0");

/** glyph id -> text, from the font's own tables (cmap + glyph names such as "uni0645.fina"). */
function baseUnicodeMap(fk) {
  const map = new Map();
  try {
    for (const cp of fk.characterSet) {
      const g = fk.glyphForCodePoint(cp);
      if (g && g.id && !map.has(g.id)) map.set(g.id, [cp]);
    }
  } catch { /* ignore */ }
  for (let id = 1; id < fk.numGlyphs; id++) {
    if (map.has(id)) continue;
    let name = "";
    try { name = fk.getGlyph(id).name || ""; } catch { continue; }
    const base = name.split(".")[0];
    const cps = [];
    for (const part of base.split("_")) {
      const m = /^uni([0-9A-Fa-f]{4,})$/.exec(part) || /^u([0-9A-Fa-f]{4,6})$/.exec(part);
      if (m) { for (let k = 0; k + 4 <= m[1].length; k += 4) cps.push(parseInt(m[1].slice(k, k + 4), 16)); }
    }
    if (cps.length) map.set(id, cps);
  }
  return map;
}

/** Replace the font's glyph→Unicode table with a clean one (blocks of ≤100, spaced) that every reader parses. */
function patchToUnicode(doc, font) {
  const map = baseUnicodeMap(font.fk);
  for (const [id, cps] of font.uni) map.set(id, cps);   // glyphs we really wrote: exact text from the shaper
  for (const id of font.blank) if (!font.uni.has(id)) map.set(id, [0x200b]);   // pure shape pieces carry no text (zero-width mark)
  const lines = [...map.entries()].sort((a, b) => a[0] - b[0])
    .map(([id, cps]) => `<${id.toString(16).padStart(4, "0").toUpperCase()}> <${cps.map(u16).join("").toUpperCase()}>`);
  let cmap = "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n";
  for (let i = 0; i < lines.length; i += 100) {
    const part = lines.slice(i, i + 100);
    cmap += `${part.length} beginbfchar\n${part.join("\n")}\nendbfchar\n`;
  }
  cmap += "endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n";
  const dict = doc.context.lookup(font.pdf.ref);
  if (dict && dict.set) dict.set(PDFName.of("ToUnicode"), doc.context.register(doc.context.flateStream(fromL1(cmap))));
}

/** Write the real advance width of every glyph, so readers measure (select, copy, search) our text correctly. */
function patchWidths(doc, font) {
  const fk = font.fk, upm = fk.unitsPerEm || 1000;
  const w = [];
  for (let id = 0; id < fk.numGlyphs; id++) {
    let a = 0;
    try { a = fk.getGlyph(id).advanceWidth || 0; } catch { /* ignore */ }
    if (font.adv.has(id)) a = font.adv.get(id);
    w.push(Math.round((a * 1000) / upm));
  }
  const dict = doc.context.lookup(font.pdf.ref);
  const desc = dict && dict.lookup(PDFName.of("DescendantFonts"));
  const cid = desc && desc.lookup(0);
  if (cid && cid.set) {
    cid.set(PDFName.of("W"), doc.context.obj([0, w]));
    cid.set(PDFName.of("DW"), doc.context.obj(0));
  }
}

/**
 * edits: [{id, page, text, dir, x0, x1, baseline, size, color, bold, italic, ar, lat, align, regions:[{id?,x0,y0,x1,y1,items}], bg}]
 * resolveFont(role, key, bold, italic, hint) -> Promise<{id, bytes, ext, note?}>  (see fontsrc.js)
 * Returns a report: [{id, removed:boolean, covered:boolean}]
 */
/** The pictures a page draws directly (for the editor): [{idx, kind, rect, aligned, …}] in page space. */
export function pageImages(doc, page) {
  const src = pageContent(doc, page);
  const res = page.node.Resources();
  const xo = res ? res.lookup(PDFName.of("XObject")) : null;
  const isImg = (name) => {
    const o = xo instanceof PDFDict ? xo.lookup(PDFName.of(name)) : null;
    const st = o instanceof PDFStream ? o.dict.lookup(PDFName.of("Subtype")) : null;
    return !!st && st.toString() === "/Image";
  };
  return listImages(src, isImg);
}

/**
 * Picture changes: move / resize / copy / delete / replace pictures that are already on the page,
 * and draw brand-new ones. recs: [{page, idx, srcIdx, isCopy, deleted, x0,y0,x1,y1, repl}] (page space, y up),
 * data: Map(replId → {bytes, mime, w, h}).
 */
async function applyImages(doc, pages, recs, data) {
  const byPage = new Map();
  for (const r of recs) { if (!byPage.has(r.page)) byPage.set(r.page, []); byPage.get(r.page).push(r); }
  const embedded = new Map();
  const report = { images: 0 };
  for (const [pn, list] of byPage) {
    const page = pages[pn - 1]; if (!page) continue;
    const src = pageContent(doc, page);
    const res = page.node.Resources();
    const xo = res ? res.lookup(PDFName.of("XObject")) : null;
    const isImg = (name) => {
      const o = xo instanceof PDFDict ? xo.lookup(PDFName.of(name)) : null;
      const st = o instanceof PDFStream ? o.dict.lookup(PDFName.of("Subtype")) : null;
      return !!st && st.toString() === "/Image";
    };
    const found = listImages(src, isImg);
    const names = new Map();
    const replOf = async (id) => {
      const d = data.get(id); if (!d) return null;
      if (!embedded.has(id)) embedded.set(id, d.mime === "image/jpeg" ? await doc.embedJpg(d.bytes) : await doc.embedPng(d.bytes));
      const img = embedded.get(id);
      const k = pn + ":" + id;
      if (!names.has(k)) names.set(k, page.node.newXObject("PSImg", img.ref).decodeText());
      return { name: names.get(k), w: img.width, h: img.height };
    };
    const rect = (r) => ({ x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1 });
    const plan = new Map();
    const get = (i) => { if (!plan.has(i)) plan.set(i, { copies: [] }); return plan.get(i); };
    let extra = "";
    for (const r of list) {
      if (r.srcIdx === -1) {                                   // a brand-new picture
        if (r.deleted) continue;
        const rp = await replOf(r.repl); if (!rp) continue;
        extra += newImageOps(rp.name, rect(r), r.ori, r.crop); report.images++;
      } else if (r.isCopy) {
        if (r.deleted || !found[r.srcIdx]) continue;
        get(r.srcIdx).copies.push({ rect: rect(r), repl: r.repl ? await replOf(r.repl) : null, ori: r.ori, crop: r.crop }); report.images++;
      } else {
        if (!found[r.idx]) continue;
        const p = get(r.idx);
        p.deleted = !!r.deleted; p.rect = rect(r); p.repl = r.repl ? await replOf(r.repl) : null; p.ori = r.ori; p.crop = r.crop; report.images++;
      }
    }
    const text = rewrite(src, found, plan);
    const ctx = doc.context;
    const stream = ctx.register(ctx.flateStream(fromL1("q\n" + text + "\nQ\n" + extra)));
    page.node.set(PDFName.of("Contents"), ctx.obj([stream]));
  }
  return report;
}

export async function applyEdits(doc, edits, resolveFont, fontkit, maxBytes = 12 * 1024 * 1024, imageEdits = null) {
  doc.registerFontkit(fontkit);
  const pages = doc.getPages();
  if (imageEdits && imageEdits.recs.length) await applyImages(doc, pages, imageEdits.recs, imageEdits.data);
  const fontCache = new Map();        // font id -> embedded font
  const choice = new Map();           // role|key|style -> embedded font
  const notes = new Set();
  const embed = async (spec) => {
    if (!fontCache.has(spec.id)) {
      const fk = fontkit.create(spec.bytes);
      const pdf = await doc.embedFont(spec.bytes, { subset: false });
      await pdf.embed();                       // write the font now so its glyph→text map can be replaced
      fontCache.set(spec.id, { fk, pdf, name: "PSE" + fontCache.size, uni: new Map(), adv: new Map(), blank: new Set() });
    }
    return fontCache.get(spec.id);
  };
  // a font may only be written into the file when its licence allows embedding and it is not huge
  const allowed = (spec) => {
    if (!spec.ext) return true;
    if (spec.bytes.length > maxBytes) return false;
    try { const t = fontkit.create(spec.bytes)["OS/2"]; return !(t && (t.fsType & 0x0002)); } catch { return false; }
  };
  const getFont = async (role, key, bold, italic, hint) => {
    const ck = [role, key, bold, italic, hint].join("|");
    if (!choice.has(ck)) {
      let spec = await resolveFont(role, key, bold, italic, hint);
      if (spec.note) notes.add(spec.note);
      if (!allowed(spec)) { notes.add(spec.label || key); spec = await resolveFont(role, role === "ar" ? "sans" : "sans", bold, italic, ""); }
      const ent = await embed(spec);
      // a missing bold / italic face is imitated: slanted text matrix, thickened outline
      const has = spec.has || { bold: true, italic: true };
      choice.set(ck, Object.assign(Object.create(ent), { sb: !!bold && !has.bold, si: !!italic && !has.italic }));
    }
    return choice.get(ck);
  };
  const report = [];
  const byPage = new Map();
  for (const e of edits) { if (!byPage.has(e.page)) byPage.set(e.page, []); byPage.get(e.page).push(e); }

  for (const [pn, list] of byPage) {
    const page = pages[pn - 1]; if (!page) continue;
    const regions = [];
    list.forEach((e) => (e.regions || []).forEach((r, i) => regions.push({ ...r, id: e.id + ":" + i })));
    const src = pageContent(doc, page);
    const r = stripText(src, regions);
    const removedAll = new Map(r.removed);
    // text drawn through form XObjects
    const res = page.node.Resources();
    const xo = res ? res.lookup(PDFName.of("XObject")) : null;
    let newRes = null;
    if (xo instanceof PDFDict && r.forms.length) {
      const newXo = xo.clone(doc.context); let any = false;
      for (const f of r.forms) {
        const ref = xo.get(PDFName.of(f.name)); if (!ref) continue;
        const rep = stripForm(doc, ref, regions, f.ctm, removedAll, 1, res);
        if (rep) { newXo.set(PDFName.of(f.name), doc.context.register(rep)); any = true; }
      }
      if (any) { newRes = res.clone(doc.context); newRes.set(PDFName.of("XObject"), newXo); }
    }
    if (newRes) page.node.set(PDFName.of("Resources"), newRes);

    let ops = "";
    for (const e of list) {
      const got = (e.regions || []).some((_, i) => removedAll.get(e.id + ":" + i));
      const hasOld = !!(e.regions && e.regions.length);       // a new text has nothing to remove
      const covered = hasOld && !got;
      report.push({ id: e.id, removed: got, covered });
      if (covered && e.regions && e.regions.length) {
        // could not cut the old text out: paint over it with the background colour
        const bb = e.box || [e.x0, e.baseline - e.size * 0.3, e.x1, e.baseline + e.size];
        ops += `q ${hexRgb(e.bg || "#ffffff").map(n3).join(" ")} rg ${n3(bb[0] - 1)} ${n3(bb[1] - 1)} ${n3(bb[2] - bb[0] + 2)} ${n3(bb[3] - bb[1] + 2)} re f Q\n`;
      }
    }
    for (const e of list) {
      if (!e.text || !e.text.trim()) continue;
      const base = e.dir || paraDir(e.text);
      const bold = !!e.bold, italic = !!e.italic;
      const arF = await getFont("ar", e.ar || "sans", bold, italic, e.detected);
      const latF = await getFont("lat", e.lat || "sans", bold, italic, e.detected);
      const fk = (role) => (role === "ar" ? arF : latF).fk;
      const rgb = hexRgb(e.color);
      const align = e.align || (base === "rtl" ? "end" : "start");
      // a new text may hold several lines (Shift+Enter); each is shaped and aligned on its own
      const targets = e.isNew ? null : digitTargets(e.orig, e.digits, String(e.text));   // digit shapes of the old line, kept
      let lineStart = 0;
      for (const [li, line] of String(e.text).split("\n").entries()) {
        const from = lineStart; lineStart += Array.from(line).length + 1;
        if (!line.trim()) continue;
        const map = targets ? targets.slice(from, from + Array.from(line).length) : null;
        let wsp = e.wsp || 0;
        const mode = keepMode(e);
        if (mode && !String(e.text).includes("\n")) {     // justified line, or the user asked to keep the width
          const nsp = (line.match(/[ \u00a0]/g) || []).length;
          if (nsp) wsp = fitWsp(shapeLine(line, base, e.size, fk, 0, map).width, e.x1 - e.x0, nsp, e.size, wsp, mode === "force");
        }
        const shaped = shapeLine(line, base, e.size, fk, wsp, map);
        for (const run of shaped.runs) {
          const f = run.role === "ar" ? arF : latF;
          run.glyphs.forEach((g, i) => {
            if (g.codePoints && g.codePoints.length) f.uni.set(g.id, g.codePoints); else f.blank.add(g.id);
            // the shaper may change a glyph's advance (marks: 0, joined letters: shifted): readers should measure the same
            { const q = run.positions[i]; f.adv.set(g.id, q.xAdvance > 0 ? q.xAdvance - (q.xOffset || 0) : 0); }
          });
        }
        let x = e.x0;
        if (align === "end") x = e.x1 - shaped.width;
        else if (align === "center") x = (e.x0 + e.x1) / 2 - shaped.width / 2;
        ops += lineOps(shaped, x, e.baseline - li * e.size * LINE_H, e.size, rgb, (role) => (role === "ar" ? arF : latF).name, (role) => (role === "ar" ? arF : latF));
      }
      page.node.setFontDictionary(PDFName.of(arF.name), arF.pdf.ref);
      page.node.setFontDictionary(PDFName.of(latF.name), latF.pdf.ref);
    }

    // rebuild the page content: q <original, text removed> Q <new text>
    const ctx = doc.context;
    const q = ctx.register(ctx.flateStream(fromL1("q\n")));
    const orig = ctx.register(ctx.flateStream(fromL1(r.out)));
    const Q = ctx.register(ctx.flateStream(fromL1("\nQ\n")));
    const add = ctx.register(ctx.flateStream(fromL1(ops)));
    page.node.set(PDFName.of("Contents"), ctx.obj([q, orig, Q, add]));
  }
  for (const f of fontCache.values()) { patchToUnicode(doc, f); patchWidths(doc, f); }
  report.fallbacks = [...notes];
  return report;
}

/** Cut the show-text instructions that start inside `regions` out of a page (and out of the forms it draws).
 *  regions: [{id,x0,y0,x1,y1,items}] in page space. Returns Map(regionId → count of removed instructions). */
export function cutTextFromPage(doc, page, regions) {
  const ctx = doc.context;
  const src = pageContent(doc, page);
  const r = stripText(src, regions);
  const removedAll = new Map(r.removed);
  const res = page.node.Resources();
  const xo = res ? res.lookup(PDFName.of("XObject")) : null;
  if (xo instanceof PDFDict && r.forms.length) {
    const newXo = xo.clone(ctx); let any = false;
    for (const f of r.forms) {
      const ref = xo.get(PDFName.of(f.name)); if (!ref) continue;
      const rep = stripForm(doc, ref, regions, f.ctm, removedAll, 1, res);
      if (rep) { newXo.set(PDFName.of(f.name), ctx.register(rep)); any = true; }
    }
    if (any) { const nr = res.clone(ctx); nr.set(PDFName.of("XObject"), newXo); page.node.set(PDFName.of("Resources"), nr); }
  }
  if (r.out !== src) {
    const q = ctx.register(ctx.flateStream(fromL1("q\n")));
    const orig = ctx.register(ctx.flateStream(fromL1(r.out)));
    const Q = ctx.register(ctx.flateStream(fromL1("\nQ\n")));
    page.node.set(PDFName.of("Contents"), ctx.obj([q, orig, Q]));
  }
  return removedAll;
}

/** Like cutTextFromPage, but only for the form XObjects the page draws (the page's own text is handled elsewhere). Returns the number of removed instructions. */
export function cutTextInForms(doc, page, regions) {
  const ctx = doc.context;
  const r = stripText(pageContent(doc, page), []);
  const res = page.node.Resources();
  const xo = res ? res.lookup(PDFName.of("XObject")) : null;
  const removedAll = new Map();
  if (xo instanceof PDFDict && r.forms.length) {
    const newXo = xo.clone(ctx); let any = false;
    for (const f of r.forms) {
      const ref = xo.get(PDFName.of(f.name)); if (!ref) continue;
      const rep = stripForm(doc, ref, regions, f.ctm, removedAll, 1, res);
      if (rep) { newXo.set(PDFName.of(f.name), ctx.register(rep)); any = true; }
    }
    if (any) { const nr = res.clone(ctx); nr.set(PDFName.of("XObject"), newXo); page.node.set(PDFName.of("Resources"), nr); }
  }
  let n = 0; for (const v of removedAll.values()) n += v;
  return n;
}
