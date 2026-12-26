// PDFStudio — Tools mode (the fifth tab).
// A list of tools with a tick box each, the settings and a live preview of the open tool, and a bar of files at the
// bottom. The ticked tools run on every file of the list, one file after the other, always in the same fixed order
// (see tools-engine.js). The results are written to a folder; the originals are never touched.

import * as PL from "../vendor/pdf-lib/pdf-lib.esm.min.js";
import { t, getLang } from "./i18n.js";
import { icon } from "./icons.js";
import { loadDocument } from "./viewer.js";
import * as platform from "./platform.js";
import * as E from "./tools-engine.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

let C = null;
export function init(ctx) { C = ctx; }

// ------------------------------------------------------------------ the tools
const GROUPS = [["tlGPages", ["blank", "crop", "rotate", "merge", "split"]], ["tlGAdd", ["number", "mark"]]];
const ICON = { merge: "merge", blank: "page", crop: "crop", rotate: "rotR", number: "hash", mark: "droplet", split: "splitFile" };
const NAME = { merge: "tlMerge", blank: "tlBlank", crop: "tlCrop", rotate: "tlRotate", number: "tlNumber", mark: "tlMark", split: "tlSplit" };
const DESC = { merge: "tlDescMerge", blank: "tlDescBlank", crop: "tlDescCrop", rotate: "tlDescRotate", number: "tlDescNumber", mark: "tlDescMark", split: "tlDescSplit" };
const HAS_PREVIEW = new Set(["crop", "rotate", "number", "mark"]);
const DEF = {
  merge: {},
  blank: { sens: "normal" },
  crop: { mode: "fixed", top: 0, bottom: 0, left: 0, right: 0, margin: 0.5 },
  rotate: { angle: 90, pages: "all", range: "" },
  number: { preset: "n", pattern: "{n}", pos: "bc", size: 11, color: "#000000", margin: 1.2, start: 1, digits: "latin", style: "sans", bold: false, pages: "all", range: "" },
  mark: { text: "", style: "sans", bold: true, size: 64, color: "#8a8a8a", opacity: 30, angle: 45, layout: "center", pages: "all", range: "" },
  split: { mode: "every", n: 1, ranges: "" },
};
const STYLES = { sans: { ar: "sans", lat: "sans" }, serif: { ar: "naskh", lat: "serif" }, amiri: { ar: "amiri", lat: "serif" } };

let st = null;                       // {on:{}, cfg:{}, sel}
function state() {
  if (st) return st;
  const s = C.settings.tools || {};
  st = { on: s.on || {}, cfg: s.cfg || {}, sel: ["merge", "blank", "crop", "rotate", "number", "mark", "split"].includes(s.sel) ? s.sel : "number" };
  return st;
}
const cfgOf = (k) => { const s = state(); return (s.cfg[k] = { ...DEF[k], ...(s.cfg[k] || {}) }); };
function save() { C.settings.tools = { on: st.on, cfg: st.cfg, sel: st.sel }; C.saveSettings(); }
const enabled = () => E.ORDER.filter((k) => state().on[k]);

/** The settings of tool k in the form the engine wants. */
function runCfg(k) {
  const c = { ...cfgOf(k) };
  if (k === "number") {
    const P = { n: "{n}", dash: "- {n} -", total: "{n} / {total}", word: t("tlWordPattern"), custom: c.pattern || "{n}" };
    c.pattern = P[c.preset] || "{n}";
    c.indic = c.digits === "indic";
  }
  if (k === "number" || k === "mark") Object.assign(c, STYLES[c.style] || STYLES.sans);
  return c;
}
function buildCfg() {
  const cfg = {};
  for (const k of enabled()) cfg[k] = runCfg(k);
  return cfg;
}

// ------------------------------------------------------------------ files
let files = [];                      // {id, name, ref, bytes, size, pages, locked, bad, state, step, msg, outs}
let seq = 0, listOpen = false, busy = false, stopFlag = false, summary = "", lastDir = "";
let pv = null, pvTok = 0, drag = null;
const sel = { id: null };

const baseName = (p) => String(p).split(/[\\/]/).pop();
const fmtSize = (n) => "\u2066" + (n >= 1048576 ? (n / 1048576).toFixed(n >= 10485760 ? 0 : 1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB") + "\u2069";
/** "1 file / 2 files …" with the right Arabic form for the number. */
function filesWord(n) {
  if (getLang() === "ar") return t(n === 1 ? "tlFiles1" : n === 2 ? "tlFiles2" : n >= 3 && n <= 10 ? "tlFilesFew" : "tlFiles", { n });
  return t(n === 1 ? "tlFiles1" : "tlFiles", { n });
}
function pagesWord(n) {
  if (getLang() === "ar") return t(n === 1 ? "tlPages1" : n === 2 ? "tlPages2" : n >= 3 && n <= 10 ? "tlPagesFew" : "tlPages", { n });
  return t(n === 1 ? "tlPages1" : "tlPages", { n });
}
function toolsWord(n) {
  if (getLang() === "ar") return t(n === 1 ? "tlTools1" : n === 2 ? "tlTools2" : n >= 3 && n <= 10 ? "tlToolsFew" : "tlTools", { n });
  return t(n === 1 ? "tlTools1" : "tlTools", { n });
}
const keyOf = (f) => (f.ref && f.ref.path) || `${f.name}|${f.size}`;

async function bytesOf(f) {
  if (f.bytes) return f.bytes;
  return platform.readBytes(f.ref);
}
async function addItems(list) {
  let added = 0;
  for (const x of list) {
    let size = x.size ?? 0;
    if (!size && x.ref && x.ref.path) size = (await platform.fileInfo(x.ref.path))?.size || 0;
    else if (!size && x.ref && x.ref.file) size = x.ref.file.size;
    else if (!size && x.bytes) size = x.bytes.length;
    const f = { id: ++seq, name: /\.pdf$/i.test(x.name) ? x.name : x.name + ".pdf", ref: x.ref || null, bytes: x.bytes || null, size, pages: null, locked: false, bad: false, state: "wait", step: "", msg: "", outs: [] };
    if (files.some((q) => keyOf(q) === keyOf(f))) continue;
    files.push(f); added++;
  }
  if (added) { summary = ""; renderFiles(); countPages(); schedulePreview(); }
  return added;
}
export async function addRefs(refs) {
  const pdfs = refs.filter((r) => /\.pdf$/i.test(r.name));
  if (!pdfs.length) return;
  await addItems(pdfs.map((r) => ({ name: r.name, ref: r.path ? { path: r.path, name: r.name } : { file: r.file, name: r.name } })));
}
let counting = false;
async function countPages() {
  if (counting) return;
  counting = true;
  try {
    for (const f of files) {
      if (f.pages != null || f.bad || f.locked) continue;
      try {
        const bytes = await bytesOf(f);
        if (E.isEncrypted(bytes)) { f.locked = true; f.msg = t("tlErrEncrypted"); }
        else f.pages = (await PL.PDFDocument.load(bytes, { updateMetadata: false })).getPageCount();
        if (!f.size) f.size = bytes.length;
      } catch (e) { console.warn(e); f.bad = true; f.msg = t("tlUnsupported"); }
      renderFiles();
      await new Promise((r) => setTimeout(r, 0));
    }
  } finally { counting = false; }
  schedulePreview();
}

// ------------------------------------------------------------------ page analysis (blank pages, content box)
/** Draw every page small and measure: share of dark pixels (ink) and the box that holds them. [{ink, bbox:[x0,y0,x1,y1] as fractions}] */
async function analyze(bytes, opts = {}) {
  const task = loadDocument(bytes.slice());
  const pdf = await task.promise;
  const out = [];
  try {
    const canvas = document.createElement("canvas");      // one per call: a preview scan and a running job may overlap
    for (let i = 1; i <= pdf.numPages; i++) {
      if (opts.stop && opts.stop()) throw new Error("STOPPED");
      if (opts.pages && !opts.pages.includes(i - 1)) { out.push(null); continue; }
      const page = await pdf.getPage(i);
      const v0 = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: 260 / v0.width });
      const w = Math.max(1, Math.ceil(vp.width)), h = Math.max(1, Math.ceil(vp.height));
      canvas.width = w; canvas.height = h;
      const cx = canvas.getContext("2d", { willReadFrequently: true });
      cx.fillStyle = "#fff"; cx.fillRect(0, 0, w, h);
      await page.render({ canvasContext: cx, viewport: vp, background: "#ffffff" }).promise;
      const d = cx.getImageData(0, 0, w, h).data;
      const rows = new Uint16Array(h), cols = new Uint16Array(w);
      let ink = 0;
      for (let y = 0, p = 0; y < h; y++) for (let x = 0; x < w; x++, p += 4) {
        if (d[p + 3] && 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2] < 215) { ink++; rows[y]++; cols[x]++; }
      }
      let bbox = null;
      if (ink && opts.bbox) {
        let y0 = 0, y1 = h - 1, x0 = 0, x1 = w - 1;
        while (y0 < h && rows[y0] < 2) y0++; while (y1 > y0 && rows[y1] < 2) y1--;
        while (x0 < w && cols[x0] < 2) x0++; while (x1 > x0 && cols[x1] < 2) x1--;
        if (y0 <= y1 && x0 <= x1) bbox = [x0 / w, y0 / h, (x1 + 1) / w, (y1 + 1) / h];
      }
      out.push({ ink: ink / (w * h), bbox });
      page.cleanup();
      if (opts.onPage) opts.onPage(i, pdf.numPages);
      if (i % 4 === 0) await new Promise((r) => setTimeout(r, 0));
    }
  } finally { try { await pdf.destroy(); } catch { /* ignore */ } }
  return out;
}
export { analyze };
const words = () => ({ merge: t("tlSufMerge"), blank: t("tlSufBlank"), crop: t("tlSufCrop"), rotate: t("tlSufRotate"), number: t("tlSufNumber"), mark: t("tlSufMark"), multi: t("tlSufMulti"), split: t("tlSufSplit") });
const hooks = (extra = {}) => ({ analyze, words: words(), fontkit: globalThis.fontkit, stop: () => stopFlag, ...extra });

// ------------------------------------------------------------------ the screen
let built = false;
export function bind() {
  const v = $("toolsView");
  v.innerHTML = `
    <aside class="tl-side" id="tlSide"></aside>
    <section class="tl-main">
      <div class="tl-top">
        <div class="tl-set" id="tlSet"></div>
        <div class="tl-prev" id="tlPrev">
          <div class="tl-stage"><canvas id="tlCanvas"></canvas><div class="tl-info" id="tlInfo"></div></div>
          <div class="tl-nav" id="tlNav"></div>
        </div>
      </div>
      <div class="tl-files" id="tlFiles"></div>
    </section>`;
  built = true;
  $("tlSide").addEventListener("click", onSideClick);
  $("tlSide").addEventListener("change", onSideChange);
  const set = $("tlSet");
  set.addEventListener("input", onField);
  set.addEventListener("change", onField);
  set.addEventListener("click", onSegClick);
  $("tlNav").addEventListener("click", onNav);
  const fb = $("tlFiles");
  fb.addEventListener("click", onFilesClick);
  fb.addEventListener("dragstart", (e) => { const r = e.target.closest(".tl-row[data-id]"); if (!r || busy) return; drag = +r.dataset.id; e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", "x"); });
  fb.addEventListener("dragover", (e) => { if (drag == null) return; e.preventDefault(); const r = e.target.closest(".tl-row[data-id]"); fb.querySelectorAll(".drop-before").forEach((x) => x.classList.remove("drop-before")); if (r) r.classList.add("drop-before"); });
  fb.addEventListener("dragend", () => { drag = null; fb.querySelectorAll(".drop-before").forEach((x) => x.classList.remove("drop-before")); });
  fb.addEventListener("drop", (e) => {
    if (drag == null) return; e.preventDefault();
    const r = e.target.closest(".tl-row[data-id]");
    const from = files.findIndex((f) => f.id === drag); drag = null;
    if (from < 0) return;
    const [it] = files.splice(from, 1);
    let to = r ? files.findIndex((f) => f.id === +r.dataset.id) : files.length;
    if (to < 0) to = files.length;
    files.splice(to, 0, it);
    renderFiles();
  });
}
export function enter() { if (!built) bind(); render(); schedulePreview(); }
export const isBusy = () => busy;
export function render() { if (!built) return; renderSide(); renderForm(); renderFiles(); }

// ---- the list of tools
function renderSide() {
  const s = state();
  $("tlSide").innerHTML = GROUPS.map(([g, keys]) => `<div class="tl-group">${esc(t(g))}</div>` + keys.map((k) => `
    <div class="tl-item${s.sel === k ? " sel" : ""}" data-tool="${k}">
      <input type="checkbox" data-on="${k}" ${s.on[k] ? "checked" : ""} title="${esc(t("tlToggle"))}" aria-label="${esc(t("tlToggle"))}">
      ${icon(ICON[k])}<span class="nm">${esc(t(NAME[k]))}</span>
    </div>`).join("")).join("");
}
function onSideClick(e) {
  if (e.target.matches("input")) return;
  const it = e.target.closest(".tl-item[data-tool]");
  if (!it) return;
  state().sel = it.dataset.tool; save(); renderSide(); renderForm(); schedulePreview();
}
function onSideChange(e) {
  const cb = e.target.closest("input[data-on]");
  if (!cb || busy) { if (cb) cb.checked = !cb.checked; return; }
  const k = cb.dataset.on, s = state();
  s.on[k] = cb.checked;
  if (cb.checked) {
    for (const pair of E.EXCLUSIVE) if (pair.includes(k)) for (const o of pair) if (o !== k && s.on[o]) { s.on[o] = false; C.toast(t("tlConflict", { n: t(NAME[o]) })); }
    s.sel = k;
  }
  save(); renderSide(); renderForm(); renderFiles(); schedulePreview();
}

// ---- the settings of the open tool
const row = (label, inner, cls = "") => `<div class="tl-fr ${cls}"><span class="tl-lbl">${esc(label)}</span><div class="tl-in">${inner}</div></div>`;
function formHtml(k) {
  const c = cfgOf(k);
  const num = (f, min, max, step = 1, unit = "") => `<input type="number" data-f="${f}" data-t="n" min="${min}" max="${max}" step="${step}" value="${esc(c[f])}">${unit ? `<span class="tl-unit">${esc(unit)}</span>` : ""}`;
  const select = (f, opts, re = true) => `<select data-f="${f}" ${re ? 'data-re="1"' : ""}>${opts.map(([v, l]) => `<option value="${esc(v)}" ${String(c[f]) === String(v) ? "selected" : ""}>${esc(l)}</option>`).join("")}</select>`;
  const seg = (f, opts) => `<div class="tl-seg" data-f="${f}">${opts.map(([v, l]) => `<button type="button" data-v="${esc(v)}" class="${String(c[f]) === String(v) ? "active" : ""}">${esc(l)}</button>`).join("")}</div>`;
  const text = (f, ph = "") => `<input type="text" data-f="${f}" placeholder="${esc(ph)}" value="${esc(c[f])}" dir="auto">`;
  const color = (f) => `<input type="color" data-f="${f}" value="${esc(c[f])}">`;
  const scope = () => row(t("tlPagesOf"), select("pages", [["all", t("tlAll")], ["odd", t("tlOdd")], ["even", t("tlEven")], ["range", t("tlRangeOpt")]]) + (c.pages === "range" ? `<input type="text" data-f="range" placeholder="${esc(t("tlRangeHint"))}" value="${esc(c.range)}" dir="ltr">` : ""));
  const fontRows = () => row(t("tlFontStyle"), select("style", [["sans", t("tlFsSans")], ["serif", t("tlFsSerif")], ["amiri", t("tlFsAmiri")]], false) + `<label class="tl-chk"><input type="checkbox" data-f="bold" data-t="b" ${c.bold ? "checked" : ""}>${esc(t("tlBold"))}</label>`);
  let body = "";
  if (k === "merge") body = "";
  else if (k === "blank") body = row(t("tlSens"), select("sens", [["strict", t("tlSensStrict")], ["normal", t("tlSensNormal")], ["loose", t("tlSensLoose")]]));
  else if (k === "crop") {
    body = row(t("tlCropMode"), seg("mode", [["fixed", t("tlCropFixed")], ["auto", t("tlCropAuto")]]).replace('class="tl-seg"', 'class="tl-seg" data-re="1"'));
    body += c.mode === "auto" ? row(t("tlKeep"), num("margin", 0, 5, 0.1, t("tlCm")))
      : row(t("tlTop"), num("top", 0, 30, 0.1, t("tlCm"))) + row(t("tlBottom"), num("bottom", 0, 30, 0.1, t("tlCm"))) + row(t("tlLeft"), num("left", 0, 30, 0.1, t("tlCm"))) + row(t("tlRight"), num("right", 0, 30, 0.1, t("tlCm")));
  } else if (k === "rotate") {
    body = row(t("tlAngle"), select("angle", [[90, t("tlRotR")], [-90, t("tlRotL")], [180, t("tlRot180")]], false)) + scope();
  } else if (k === "number") {
    const grid = ["tl", "tc", "tr", "bl", "bc", "br"].map((p) => `<button type="button" data-v="${p}" class="${c.pos === p ? "active" : ""}"></button>`).join("");
    body = row(t("tlPattern"), select("preset", [["n", t("tlPatN")], ["dash", t("tlPatDash")], ["total", t("tlPatTotal")], ["word", t("tlPatWord")], ["custom", t("tlPatCustom")]]))
      + (c.preset === "custom" ? row(t("tlPatCustom"), `<input type="text" data-f="pattern" value="${esc(c.pattern)}" dir="auto" placeholder="${esc(t("tlPatCustomHint"))}">`) : "")
      + row(t("tlPosition"), `<div class="tl-pos tl-seg" data-f="pos" dir="ltr">${grid}</div>`)
      + row(t("tlSize"), num("size", 5, 72, 1)) + row(t("tlColor"), color("color")) + row(t("tlMargin"), num("margin", 0, 10, 0.1, t("tlCm")))
      + row(t("tlStart"), num("start", 0, 99999, 1)) + row(t("tlDigits"), select("digits", [["latin", t("tlDigLatin")], ["indic", t("tlDigIndic")]], false)) + fontRows() + scope();
  } else if (k === "mark") {
    body = row(t("tlText"), text("text", t("tlTextHint")))
      + fontRows() + row(t("tlSize"), num("size", 8, 400, 1)) + row(t("tlColor"), color("color"))
      + row(t("tlOpacity"), `<input type="range" data-f="opacity" data-t="n" min="5" max="100" step="5" value="${esc(c.opacity)}"><span class="tl-unit" id="tlOpV">${esc(c.opacity)}%</span>`)
      + row(t("tlAngleDeg"), num("angle", -180, 180, 5)) + row(t("tlLayout"), seg("layout", [["center", t("tlLayCenter")], ["tile", t("tlLayTile")]])) + scope();
  } else if (k === "split") {
    body = row(t("tlSplitMode"), select("mode", [["every", t("tlSplitEvery")], ["ranges", t("tlSplitRanges")], ["each", t("tlSplitEach")]]))
      + (c.mode === "every" ? row(t("tlEveryN"), num("n", 1, 9999, 1)) : c.mode === "ranges" ? row(t("tlRanges"), `<input type="text" data-f="ranges" value="${esc(c.ranges)}" placeholder="${esc(t("tlRangeHint"))}" dir="ltr">`) : "");
  }
  return `<div class="tl-title">${icon(ICON[k])}<span>${esc(t(NAME[k]))}</span><label class="tl-on"><input type="checkbox" data-top="${k}" ${state().on[k] ? "checked" : ""}>${esc(t("tlToggle"))}</label></div>
    <p class="tl-desc">${esc(t(DESC[k]))}</p>${body}`;
}
function renderForm() { if (built) $("tlSet").innerHTML = formHtml(state().sel); }
function onField(e) {
  const top = e.target.closest("input[data-top]");
  if (top) { if (e.type === "change") { const cb = document.querySelector(`#tlSide input[data-on="${top.dataset.top}"]`); if (cb) { cb.checked = top.checked; onSideChange({ target: cb }); } } return; }
  const el = e.target.closest("[data-f]");
  if (!el || el.classList.contains("tl-seg")) return;
  const k = state().sel, c = cfgOf(k), f = el.dataset.f;
  let v = el.type === "checkbox" ? el.checked : el.value;
  if (el.dataset.t === "n") { v = parseFloat(v); if (!Number.isFinite(v)) return; }
  c[f] = v;
  if (f === "opacity") { const o = $("tlOpV"); if (o) o.textContent = v + "%"; }
  const isText = el.type === "text" || el.type === "number" || el.type === "range" || el.type === "color";
  if (e.type === "change" || isText) save();
  if (e.type === "change" && el.dataset.re) renderForm();
  if (e.type === "change" || isText) schedulePreview(isText && e.type === "input" ? 220 : 60);
}
function onSegClick(e) {
  const b = e.target.closest(".tl-seg button[data-v]");
  if (!b) return;
  const seg = b.closest(".tl-seg"), k = state().sel;
  cfgOf(k)[seg.dataset.f] = b.dataset.v;
  save();
  if (seg.dataset.re) renderForm(); else { seg.querySelectorAll("button").forEach((x) => x.classList.toggle("active", x === b)); }
  schedulePreview(60);
}

// ---- the preview of the open tool
let pvTimer = 0;
function schedulePreview(ms = 120) { clearTimeout(pvTimer); pvTimer = setTimeout(drawPreview, ms); }
const previewItem = () => files.find((f) => f.id === sel.id && !f.locked && !f.bad) || files.find((f) => !f.locked && !f.bad) || null;
async function ensurePv(item) {
  if (pv && pv.id === item.id) return pv;
  const bytes = await bytesOf(item);
  if (E.isEncrypted(bytes)) throw new Error("ENCRYPTED");
  const doc = await PL.PDFDocument.load(bytes, { updateMetadata: false });
  pv = { id: item.id, bytes, doc, n: doc.getPageCount(), page: 0, an: null };
  return pv;
}
function setInfo(text, showCanvas) {
  const cv = $("tlCanvas"), info = $("tlInfo");
  if (!cv) return;
  cv.style.visibility = showCanvas ? "visible" : "hidden";
  info.textContent = text || "";
  info.hidden = !text;
}
async function paintBytes(bytes, tok) {
  const cv = $("tlCanvas"), stage = cv.parentElement;
  const task = loadDocument(bytes.slice());
  const pdf = await task.promise;
  try {
    const page = await pdf.getPage(1);
    const v0 = page.getViewport({ scale: 1 });
    const bw = Math.max(80, stage.clientWidth - 24), bh = Math.max(80, stage.clientHeight - 24);
    const css = Math.min(bw / v0.width, bh / v0.height), dpr = window.devicePixelRatio || 1;
    const vp = page.getViewport({ scale: css * dpr });
    if (tok !== pvTok) return;
    const off = document.createElement("canvas");
    off.width = Math.ceil(vp.width); off.height = Math.ceil(vp.height);
    await page.render({ canvasContext: off.getContext("2d"), viewport: vp }).promise;
    if (tok !== pvTok) return;
    cv.width = off.width; cv.height = off.height;
    cv.style.width = Math.round(vp.width / dpr) + "px"; cv.style.height = Math.round(vp.height / dpr) + "px";
    cv.getContext("2d").drawImage(off, 0, 0);
  } finally { try { await pdf.destroy(); } catch { /* ignore */ } }
}
async function drawPreview() {
  if (!built || !$("toolsView") || $("toolsView").hidden) return;
  const tok = ++pvTok, k = state().sel, nav = $("tlNav");
  const item = previewItem();
  if (!item) { setInfo(t("tlPrevEmpty"), false); nav.innerHTML = ""; return; }
  try {
    const p = await ensurePv(item);
    if (tok !== pvTok) return;
    if (k === "blank") {
      nav.innerHTML = `<span class="tl-pn">${esc(item.name)}</span>`;
      setInfo(t("tlBlankScan"), false);
      p.an ||= await analyze(p.bytes, {});
      if (tok !== pvTok) return;
      const lim = E.BLANK_LIMIT[cfgOf("blank").sens] ?? E.BLANK_LIMIT.normal;
      const list = p.an.map((a, i) => (a && a.ink < lim ? i + 1 : 0)).filter(Boolean);
      setInfo(list.length ? t("tlBlankFound", { p: list.join(t("tlSep")), n: p.n }) : t("tlBlankNone"), false);
      return;
    }
    if (k === "split") {
      nav.innerHTML = `<span class="tl-pn">${esc(item.name)}</span>`;
      let msg = "";
      try { msg = t("tlSplitInfo", { k: E.splitParts(p.n, cfgOf("split")).length }); } catch { msg = t("tlErrRange"); }
      setInfo(msg, false); return;
    }
    if (k === "merge") {
      nav.innerHTML = "";
      const ok = files.filter((f) => !f.locked && !f.bad);
      setInfo(ok.length < 2 ? t("tlNeedFiles") : t("tlMergeInfo", { n: ok.length, p: ok.reduce((s, f) => s + (f.pages || 0), 0) }), false); return;
    }
    p.page = Math.max(0, Math.min(p.page, p.n - 1));
    const out = await E.previewPage(p.doc, p.bytes, p.page, { [k]: runCfg(k) }, hooks());
    if (tok !== pvTok) return;
    await paintBytes(out, tok);
    if (tok !== pvTok) return;
    setInfo("", true);
    nav.innerHTML = `<button data-n="-1" title="${esc(t("tlPrevPrev"))}" ${p.page <= 0 ? "disabled" : ""}>${icon("next")}</button><span class="tl-pn">${esc(t("tlPrevPage", { p: p.page + 1, n: p.n }))} · ${esc(item.name)}</span><button data-n="1" title="${esc(t("tlPrevNext"))}" ${p.page >= p.n - 1 ? "disabled" : ""}>${icon("prev")}</button>`;
  } catch (e) {
    if (tok !== pvTok) return;
    const m = String(e && e.message || e);
    setInfo(m === "NOTEXT" ? t("tlTextMissing") : m === "ENCRYPTED" ? t("tlErrEncrypted") : m === "RANGE" ? t("tlErrRange") : t("tlPrevBad"), false);
    if (!/NOTEXT|RANGE|ENCRYPTED/.test(m)) console.warn(e);
  }
}
function onNav(e) {
  const b = e.target.closest("button[data-n]");
  if (!b || !pv) return;
  pv.page += +b.dataset.n; schedulePreview(0);
}

// ---- the bar of files
function totalSize() { return files.reduce((s, f) => s + (f.size || 0), 0); }
function statusHtml(f) {
  if (f.state === "run") return `<span class="tl-st run"><span class="tl-bar"><i></i></span>${esc(f.step || t("tlRunning"))}</span>`;
  if (f.state === "done") return `<span class="tl-st ok">${icon("checkc")}${esc(f.msg || t("tlDone"))}</span>`;
  if (f.state === "fail") return `<span class="tl-st bad" title="${esc(f.msg)}">${icon("warn")}${esc(f.msg || t("tlFail"))}</span>`;
  if (f.locked || f.bad) return `<span class="tl-st bad" title="${esc(f.msg)}">${icon("warn")}${esc(f.msg)}</span>`;
  if (f.state === "skip") return `<span class="tl-st">${esc(t("tlSkipped"))}</span>`;
  return `<span class="tl-st">${esc(t("tlWait"))}</span>`;
}
let rafId = 0;
function renderFiles() { if (!built) return; if (busy) { touch(); return; } if (rafId) return; rafId = requestAnimationFrame(() => { rafId = 0; paintFiles(); }); }
function progHtml() {
  const n = files.length, tauri = platform.isTauri;
  const done = files.filter((f) => f.state === "done").length, bad = files.filter((f) => f.state === "fail").length;
  if (busy) {
    const cur = files.find((f) => f.state === "run"), finished = done + bad;
    return `<div class="tl-prog"><div class="tl-pbar"><i style="width:${n ? Math.round((finished / n) * 100) : 0}%"></i></div><span>${esc(t("tlProgress", { i: Math.min(n, finished + 1), n, step: cur ? cur.step || t("tlRunning") : "" }))}</span></div>`;
  }
  return summary ? `<div class="tl-prog sum"><span>${esc(summary)}</span>${lastDir && tauri ? `<button class="secondary small" data-a="openDir">${esc(t("tlOpenFolder"))}</button>` : ""}</div>` : `<div class="tl-prog"></div>`;
}
/** While a job runs only the changing parts are redrawn (rows, progress), so the Stop button is never replaced under the mouse. */
function touch() {
  const box = $("tlFiles"); if (!box) return;
  for (const f of files) {
    const r = box.querySelector(`.tl-row[data-id="${f.id}"]`); if (!r) continue;
    r.classList.toggle("run", f.state === "run");
    const st = r.querySelector(".tl-st"); if (st) st.outerHTML = statusHtml(f);
  }
  const pr = box.querySelector(".tl-prog"); if (pr) pr.outerHTML = progHtml();
}
function paintFiles() {
  const box = $("tlFiles"); if (!box) return;
  const n = files.length, on = enabled();
  const chips = files.slice(0, 2).map((f) => `<span class="tl-chip" dir="auto">${esc(f.name)}</span>`).join("") + (n > 2 ? `<span class="tl-chip" dir="ltr">+${n - 2}</span>` : "");
  const total = files.reduce((s, f) => s + (f.pages || 0), 0);
  const tauri = platform.isTauri;
  const dirNote = tauri ? (C.settings.toolsOut ? `<span class="tl-dir" dir="ltr" title="${esc(C.settings.toolsOut)}">${esc(C.settings.toolsOut)}</span>` : `<span class="tl-dir none">${esc(t("tlNoFolder"))}</span>`) : `<span class="tl-dir none">${esc(t("tlBrowserOut"))}</span>`;
  const done = files.filter((f) => f.state === "done").length, bad = files.filter((f) => f.state === "fail").length;
  const prog = progHtml();
  box.classList.toggle("open", listOpen);
  box.innerHTML = `
    <div class="tl-fhead">
      ${icon("files")}<b>${esc(filesWord(n))}</b><span class="tl-sub">${n ? esc(fmtSize(totalSize())) + (total ? " · " + esc(pagesWord(total)) : "") : ""}</span>
      <span class="tl-chips">${chips}</span>
      <span class="tl-add">
        <button class="secondary small" data-a="addFiles" ${busy ? "disabled" : ""}>${icon("plus")}<span>${esc(t("tlAddFiles"))}</span></button>
        ${tauri ? `<button class="secondary small" data-a="addDir" ${busy ? "disabled" : ""}>${icon("folder")}<span>${esc(t("tlAddFolder"))}</span></button>` : ""}
        <button class="secondary small" data-a="addOpen" ${busy ? "disabled" : ""}>${icon("file")}<span>${esc(t("tlFromOpen"))}</span></button>
        <button class="secondary small" data-a="clear" ${busy || !n ? "disabled" : ""}>${icon("trash")}<span>${esc(t("tlClear"))}</span></button>
      </span>
      <button class="secondary small" data-a="toggle">${icon(listOpen ? "chevdown" : "chevup")}<span>${esc(t(listOpen ? "tlHideList" : "tlShowList"))}</span></button>
    </div>
    ${listOpen ? `<div class="tl-list">${n ? files.map((f) => `
      <div class="tl-row${f.id === (previewItem() || {}).id ? " cur" : ""}${f.state === "run" ? " run" : ""}" data-id="${f.id}" draggable="${busy ? "false" : "true"}" title="${esc(t("tlDrag"))}">
        <span class="tl-grip">${icon("grip")}</span>
        <span class="tl-name" dir="auto">${esc(f.name)}</span>
        <span class="tl-meta">${f.pages != null ? esc(pagesWord(f.pages)) : f.locked || f.bad ? "" : esc(t("tlCounting"))}</span>
        <span class="tl-meta">${f.size ? esc(fmtSize(f.size)) : ""}</span>
        ${statusHtml(f)}
        <button class="icon-btn small" data-a="rm" title="${esc(t("tlRemove"))}" ${busy ? "disabled" : ""}>${icon("close")}</button>
      </div>`).join("") : `<div class="tl-empty">${esc(t("tlEmptyList"))}</div>`}</div>` : ""}
    <div class="tl-fbot">
      <span class="tl-out">${icon("folder")}<span class="tl-lbl2">${esc(t("tlOutFolder"))}:</span>${dirNote}${tauri ? `<button class="secondary small" data-a="pickOut" ${busy ? "disabled" : ""}>${esc(t("tlChange"))}</button>` : ""}</span>
      ${prog}
      ${busy ? `<button class="secondary" data-a="stop">${icon("stop")}<span>${esc(t("tlStop"))}</span></button>`
        : `<button class="primary" data-a="run" ${on.length && n ? "" : "disabled"}>${icon("play")}<span>${esc(on.length && n ? t("tlRunSum", { t: toolsWord(on.length), n: filesWord(n) }) : t("tlRun"))}</span></button>`}
    </div>`;
}
async function onFilesClick(e) {
  const b = e.target.closest("[data-a]");
  const rowEl = e.target.closest(".tl-row[data-id]");
  if (!b) { if (rowEl && !busy) { sel.id = +rowEl.dataset.id; pv = pv && pv.id === sel.id ? pv : null; renderFiles(); schedulePreview(0); } return; }
  const a = b.dataset.a;
  if (a === "toggle") { listOpen = !listOpen; paintFiles(); }
  else if (a === "addFiles") { const refs = await platform.pickPdfFiles({ pdfOnly: true }); if (refs && refs.length) await addRefs(refs); }
  else if (a === "addDir") await addFolder();
  else if (a === "addOpen") addFromOpen();
  else if (a === "clear") { files = []; pv = null; summary = ""; renderFiles(); schedulePreview(0); }
  else if (a === "rm") { files = files.filter((f) => f.id !== +rowEl.dataset.id); if (pv && !files.some((f) => f.id === pv.id)) pv = null; renderFiles(); schedulePreview(0); }
  else if (a === "pickOut") { const d = await platform.pickFolder(); if (d) { C.settings.toolsOut = d; C.saveSettings(); renderFiles(); } }
  else if (a === "openDir") platform.openFolder(lastDir);
  else if (a === "run") run();
  else if (a === "stop") { stopFlag = true; }
}
async function addFolder() {
  const dir = await platform.pickFolder();
  if (!dir) return;
  const paths = await platform.listPdfs(dir);
  if (!paths.length) { C.toast(t("tlNoPdfs")); return; }
  await addItems(paths.map((p) => ({ name: baseName(p), ref: { path: p, name: baseName(p) } })));
}
function addFromOpen() {
  const tabs = C.tabs().filter((x) => !x.closed);
  const body = tabs.length ? `<div class="tl-open">${tabs.map((x, i) => `<label class="tl-openrow"><input type="checkbox" data-i="${i}" checked><span dir="auto">${esc(x.name)}</span></label>`).join("")}</div><p class="tl-note">${esc(t("tlOpenNote"))}</p>` : `<p>${esc(t("tlOpenNone"))}</p>`;
  C.openModal(t("tlOpenTitle"), body, [
    ...(tabs.length ? [{ label: t("tlAddSel"), cls: "primary", run: async () => {
      const picked = [...document.querySelectorAll("#modalBody input[data-i]")].filter((c) => c.checked).map((c) => tabs[+c.dataset.i]);
      C.closeModal();
      await addItems(picked.map((x) => {
        const r = x.ref || {};
        return r.path || r.file ? { name: x.name, ref: { path: r.path, file: r.file, name: x.name } } : { name: x.name, bytes: x.baseBytes, size: x.baseBytes.length };
      }));
    } }] : []),
    { label: t("cancel"), cls: "secondary", run: () => C.closeModal() },
  ]);
}

// ------------------------------------------------------------------ running
const STEP = { read: "tlStepRead", scan: "tlStepScan", merge: "tlStepMerge", blank: "tlStepBlank", crop: "tlStepCrop", rotate: "tlStepRotate", number: "tlStepNumber", mark: "tlStepMark", split: "tlStepSplit", save: "tlStepSave" };
function errText(e) {
  const m = String((e && e.message) || e);
  const map = { ENCRYPTED: "tlErrEncrypted", BADFILE: "tlErrBad", ALLBLANK: "tlErrAllBlank", RANGE: "tlErrRange", NOTEXT: "tlErrNoText", MISMATCH: "tlErrMismatch" };
  if (map[m]) return t(map[m]);
  return t("tlErrOther", { e: m.slice(0, 120) });
}
function validate() {
  const on = enabled();
  if (!on.length) { C.toast(t("tlNothingOn")); return false; }
  if (!files.length) { C.toast(t("tlNoFiles")); return false; }
  const bad = (k) => { state().sel = k; save(); renderSide(); renderForm(); };
  for (const k of on) {
    const c = cfgOf(k);
    if (k === "mark" && !String(c.text).trim()) { bad(k); C.toast(t("tlTextMissing")); return false; }
    if (c.pages === "range" || (k === "split" && c.mode === "ranges")) {
      try { E.parseRanges(k === "split" ? c.ranges : c.range, 99999); } catch { bad(k); C.toast(t("tlRangeBad", { n: t(NAME[k]) })); return false; }
    }
  }
  if (state().on.merge && files.filter((f) => !f.locked && !f.bad).length < 2) { C.toast(t("tlNeedFiles")); return false; }
  return true;
}
const safeName = (s) => String(s).replace(/[\\/:*?"<>|]+/g, "_").replace(/\s+/g, " ").trim().slice(0, 150) || "file";
async function freePath(dir, name) {
  const sep = dir.includes("\\") ? "\\" : "/", base = dir.replace(/[\\/]+$/, "");
  for (let k = 0; k < 500; k++) {
    const p = `${base}${sep}${safeName(name)}${k ? ` (${k + 1})` : ""}.pdf`;
    const fi = await platform.fileInfo(p);
    if (!fi || !fi.exists) return p;
  }
  throw new Error("name");
}
async function saveOuts(dir, outs) {
  const names = [];
  for (const o of outs) {
    if (platform.isTauri) { const p = await freePath(dir, o.name); await platform.writeBytes(p, o.bytes); names.push(baseName(p)); }
    else { await platform.writeBytes(safeName(o.name) + ".pdf", o.bytes); names.push(o.name + ".pdf"); }
  }
  return names;
}
async function run() {
  if (busy || !validate()) return;
  let dir = C.settings.toolsOut || "";
  if (platform.isTauri && !dir) { dir = (await platform.pickFolder()) || ""; if (!dir) return; C.settings.toolsOut = dir; C.saveSettings(); }
  const cfg = buildCfg();
  busy = true; stopFlag = false; summary = ""; lastDir = dir; listOpen = true;
  for (const f of files) { f.state = f.locked || f.bad ? "fail" : "wait"; f.step = ""; f.outs = []; if (f.locked || f.bad) f.msg = f.locked ? t("tlErrEncrypted") : t("tlUnsupported"); else f.msg = ""; }
  paintFiles();
  const step = (f) => (k) => { f.step = t(STEP[k] || "tlRunning"); touch(); };
  const tick = (f) => { let last = 0; return (i, n) => { const now = Date.now(); if (now - last < 200 && i < n) return; last = now; f.step = `${t("tlStepScan")} ${i}/${n}`; touch(); }; };
  try {
    if (cfg.merge) {
      const group = files.filter((f) => f.state === "wait");
      for (const f of group) { f.state = "run"; f.step = t("tlStepRead"); }
      renderFiles();
      const inputs = [];
      for (const f of group) { inputs.push({ name: f.name, bytes: await bytesOf(f) }); if (stopFlag) throw new Error("STOPPED"); }
      group[0].step = t("tlStepMerge"); renderFiles();
      const merged = await E.mergeInputs(inputs);
      const outs = await E.processOne(merged, cfg, hooks({ onStep: step(group[0]), onPage: tick(group[0]) }));
      group[0].step = t("tlStepSave"); renderFiles();
      const names = await saveOuts(dir, outs);
      for (const f of group) { f.state = "done"; f.msg = f === group[0] ? pagesWord(outs.reduce((s, o) => s + o.pages, 0)) + " · " + fmtSize(outs.reduce((s, o) => s + o.bytes.length, 0)) : t("tlDone"); }
      void names;
    } else {
      for (const f of files) {
        if (f.state !== "wait") continue;
        if (stopFlag) { f.state = "skip"; continue; }
        f.state = "run"; f.step = t("tlStepRead"); renderFiles();
        try {
          const bytes = await bytesOf(f);
          const outs = await E.processOne({ name: f.name, bytes }, cfg, hooks({ onStep: step(f), onPage: tick(f) }));
          f.step = t("tlStepSave"); renderFiles();
          const names = await saveOuts(dir, outs);
          f.outs = names; f.state = "done";
          f.msg = outs.length > 1 ? filesWord(outs.length) : pagesWord(outs[0].pages) + " · " + fmtSize(outs[0].bytes.length);
        } catch (e) {
          if (String(e && e.message) === "STOPPED") { f.state = "skip"; stopFlag = true; }
          else { console.warn(e); f.state = "fail"; f.msg = errText(e); }
        }
        renderFiles();
        await new Promise((r) => setTimeout(r, 0));
      }
    }
  } catch (e) {
    const m = String(e && e.message);
    if (m !== "STOPPED") { console.warn(e); for (const f of files) if (f.state === "run") { f.state = "fail"; f.msg = e.file ? `${e.file}: ${errText(e)}` : errText(e); } }
    else for (const f of files) if (f.state === "run" || f.state === "wait") f.state = "skip";
  }
  busy = false;
  const ok = files.filter((f) => f.state === "done").length, bad = files.filter((f) => f.state === "fail" && !f.locked && !f.bad).length;
  summary = stopFlag ? t("tlStopped") + (ok ? " · " + t("tlFinishedOk", { ok: filesWord(ok) }) : "") : bad ? t("tlFinished", { ok, bad }) : t("tlFinishedOk", { ok: filesWord(ok) });
  stopFlag = false;
  paintFiles();
  C.toast(summary);
}
