// PDFStudio — Pages (Organize) mode.
// Every open file is a section of page thumbnails. All changes live in a virtual page list
// (nothing is written to a file until you leave the mode or save); undo/redo works on snapshots
// of that list. Leaving the mode (or saving) builds the new files with pdf-lib and swaps them in.

import * as PL from "../vendor/pdf-lib/pdf-lib.esm.min.js";
import { t } from "./i18n.js";
import { icon } from "./icons.js";
import { isEncrypted } from "./annot-save.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

let C = null;                       // context given by app.js
let secs = [];                      // sections: {id, tab, name, locked, src, pages:[rec]}
let sel = new Set();                // selected page uids
let anchor = null;                  // uid of the last plainly clicked page (for Shift ranges)
let marker = null;                  // {sid, index}: the red insertion line
let activeSid = null;
let clip = [];                      // internal clipboard (page records)
let hist = [], fut = [];
let warned = false;
let busy = false;
let on = false;                     // the view is showing
let alive = false;                  // a page list exists (it survives switching to other modes)
let uidSeq = 0, secSeq = 0, srcSeq = 0;
const dims = new Map();             // "srcId:idx" -> [w, h] of the unrotated page
const bitmaps = new Map();          // "srcId:idx:rot" -> canvas (small cache of rendered thumbnails)
let io = null;
let late = new Set();                 // tabs opened after the page list was built (snapshots made before do not know them)
let known = new Set();                // tabs that were open when the sections were built
let cutTool = false;                // the scissors tool is on: a click between two pages puts a cut mark
let orphans = [];                   // pdf.js documents of closed tabs that are still used by page lists

export function init(ctx) { C = ctx; }
export const isOn = () => on;

// ---------------------------------------------------------------- state helpers
const rec = (src, idx, extra = {}) => ({ uid: ++uidSeq, src, idx, rot: 0, blank: null, ...extra });
const secById = (id) => secs.find((s) => s.id === id);
const allRecs = () => secs.flatMap((s) => s.pages);
const selRecs = () => secs.flatMap((s) => s.pages.filter((p) => sel.has(p.uid)));
const activeSec = () => secById(activeSid) || secs[0] || null;

function cloneState() {
  return { secs: secs.map((s) => ({ ...s, pages: s.pages.slice(), cuts: (s.cuts || []).slice() })), sel: [...sel], activeSid, anchor };
}
function restore(st) {
  secs = st.secs.map((s) => ({ ...s, pages: s.pages.slice(), cuts: (s.cuts || []).slice() }));
  sel = new Set(st.sel); activeSid = st.activeSid; anchor = st.anchor; marker = null;
  for (const tab of late) {
    if (tab.closed || secs.some((x) => x.tab === tab)) continue;
    const src = { id: ++srcSeq, pdf: tab.pdf, bytes: tab.baseBytes, tab, flat: false };
    const sec = { id: ++secSeq, tab, name: tab.name, locked: isEncrypted(tab.baseBytes), src, pages: [] };
    if (!sec.locked) for (let i = 0; i < tab.pdf.numPages; i++) sec.pages.push(rec(src, i));
    secs.push(sec);
  }
}
function snap() { hist.push(cloneState()); if (hist.length > 200) hist.shift(); fut = []; }

function identity(s) {
  if (s.locked) return true;
  if (!s.tab) return false;
  const n = s.tab.pdf.numPages;
  return s.pages.length === n && s.pages.every((p, i) => !p.blank && p.src === s.src && p.idx === i && !p.rot);
}
const changedSec = (s) => !s.locked && !identity(s);
export function hasChanges() {
  if (!alive) return false;
  if (secs.some(changedSec)) return true;
  return [...known].some((x) => !secs.some((s) => s.tab === x) && !x.closed);
}
/** True when this tab has page changes that are not applied yet (used for the unsaved dot / quit dialog). */
export function dirtyTab(x) {
  if (!alive || !secs.length) return false;
  const s = secs.find((q) => q.tab === x);
  return s ? changedSec(s) : known.has(x) && !x.closed;
}

function buildSections() {
  alive = true; secs = []; known = new Set(C.tabs()); late = new Set();
  for (const tab of C.tabs()) {
    const locked = isEncrypted(tab.baseBytes);
    const src = { id: ++srcSeq, pdf: tab.pdf, bytes: tab.baseBytes, tab, flat: false };
    const s = { id: ++secSeq, tab, name: tab.name, locked, src, pages: [] };
    if (!locked) for (let i = 0; i < tab.pdf.numPages; i++) s.pages.push(rec(src, i));
    secs.push(s);
  }
  activeSid = (secs.find((s) => s.tab === C.active()) || secs[0])?.id ?? null;
  sel = new Set(); anchor = null; marker = null; hist = []; fut = []; clip = []; warned = false;
}

// ---------------------------------------------------------------- enter / leave / commit
export function enter() {
  on = true;
  if (!alive) buildSections(); else reconcile();
  const a = secs.find((x) => x.tab && x.tab === C.active()); if (a) activeSid = a.id;
  render();
}
/** Back from another mode: pick up files opened or closed in the meantime; the page list itself is kept. */
function reconcile() {
  secs = secs.filter((x) => !x.tab || !x.tab.closed);
  for (const tab of C.tabs()) {
    if (known.has(tab) || tab.closed) continue;
    known.add(tab); late.add(tab);
    const locked = isEncrypted(tab.baseBytes);
    const src = { id: ++srcSeq, pdf: tab.pdf, bytes: tab.baseBytes, tab, flat: false };
    const sec = { id: ++secSeq, tab, name: tab.name, locked, src, pages: [] };
    if (!locked) for (let i = 0; i < tab.pdf.numPages; i++) sec.pages.push(rec(src, i));
    secs.push(sec);
  }
  if (!secs.some((x) => x.id === activeSid)) activeSid = secs[0]?.id ?? null;
}
export function leave() { on = false; cutTool = false; }
export function reset() { if (on) { buildSections(); render(); } }

function destroyOrphans() { for (const p of orphans) { try { p.destroy(); } catch { /* ignore */ } } orphans = []; }
/** A tab is being closed while the mode is open: keep its pdf.js document if page lists still use it. */
export function tabClosed(tab) {
  if (!alive) return false;
  const used = secs.some((s) => s.tab !== tab && s.pages.some((p) => p.src.tab === tab));
  secs = secs.filter((s) => s.tab !== tab);
  if (!secs.some((s) => s.id === activeSid)) activeSid = secs[0]?.id ?? null;
  if (used) { orphans.push(tab.pdf); }
  if (on) render();
  return used;
}

async function srcBytes(src) {
  if (!src.flat) {
    src.flat = true;
    if (src.tab && !src.tab.closed) { try { src.bytes = await C.flattenBytes(src.tab); } catch (e) { console.warn(e); } }
  }
  return src.bytes;
}

async function materialize(sec) {
  const out = await PL.PDFDocument.create();
  const docs = new Map(), copies = new Map(), used = new Map();
  const need = new Map();                         // src -> [idx in first-use order]
  for (const p of sec.pages) {
    if (p.blank) continue;
    if (!need.has(p.src)) need.set(p.src, []);
    const a = need.get(p.src);
    if (!a.includes(p.idx)) a.push(p.idx);
  }
  let first = true;
  for (const [src, idxs] of need) {
    const d = await PL.PDFDocument.load(await srcBytes(src), { ignoreEncryption: true, updateMetadata: false });
    docs.set(src, d);
    if (first) { first = false; try { out.setProducer(d.getProducer() || ""); out.setCreator(d.getCreator() || ""); } catch { /* none */ } }
    const pgs = await out.copyPages(d, idxs);
    idxs.forEach((ix, i) => copies.set(src.id + ":" + ix, pgs[i]));
  }
  for (const p of sec.pages) {
    let pg;
    if (p.blank) pg = out.addPage([p.blank.w, p.blank.h]);
    else {
      const key = p.src.id + ":" + p.idx;
      if (!used.has(key)) { used.set(key, true); pg = copies.get(key); }
      else pg = (await out.copyPages(docs.get(p.src), [p.idx]))[0];     // a duplicate needs its own copy
      out.addPage(pg);
    }
    if (p.rot) pg.setRotation(PL.degrees((((pg.getRotation().angle + p.rot) % 360) + 360) % 360));
  }
  return out.save();
}

/** Build every changed file and swap it in for the open tab. Returns true when something was applied. */
export async function commit() {
  if (!alive || busy || !hasChanges()) return false;
  busy = true;
  try {
    C.toast(t("orgApplying"));
    const built = [];
    for (const s of secs) {
      if (s.locked || !changedSec(s)) built.push({ s, bytes: null });
      else built.push({ s, bytes: await materialize(s) });
    }
    const done = [];
    for (const { s, bytes } of built) {
      if (!bytes) { done.push(s.tab); continue; }
      const nt = await C.replaceTab(s.tab, bytes, s.name);
      for (const m of s.mergedFrom || []) m.replacedBy = nt;      // saving a merged-away file now saves the merged one
      done.push(nt);
    }
    for (const x of C.tabs().slice()) { if (known.has(x) && !done.includes(x) && !secs.some((s) => s.tab === x)) C.dropTab(x); }
    C.setTabOrder(done);
    destroyOrphans();
    buildSections();
    if (on) render();
    return true;
  } catch (e) {
    console.error(e); C.toast(t("orgFailed", { e: e.message || e }));
    return false;
  } finally { busy = false; }
}

// ---------------------------------------------------------------- operations
async function confirmFlatten() {
  if (warned) return true;
  const pending = C.tabs().some((x) => C.hasPendingEdits(x));
  if (!pending) { warned = true; return true; }
  return new Promise((resolve) => {
    C.openModal(t("orgWarnTitle"), `<p>${esc(t("orgWarnBody"))}</p>`, [
      { label: t("orgContinue"), cls: "primary", run: () => { C.closeModal(); warned = true; resolve(true); } },
      { label: t("cancel"), cls: "secondary", run: () => { C.closeModal(); resolve(false); } },
    ], () => resolve(false));
  });
}
async function begin() { if (busy) return false; snap(); return true; }
function finish() { for (const s of secs) if (s.cuts?.length) s.cuts = cutIdx(s).map((i) => s.pages[i].uid); syncOrder(); render(); C.afterChange(); }
/** Positions i of the cut marks: the file is cut between page i and page i+1. */
function cutIdx(s) {
  if (!s.cuts?.length) return [];
  const set = new Set(s.cuts);
  return s.pages.map((p, i) => (i < s.pages.length - 1 && set.has(p.uid) ? i : -1)).filter((i) => i >= 0);
}
const hasCuts = () => secs.some((s) => !s.locked && cutIdx(s).length);
function syncOrder() { C.setTabOrder(secs.filter((s) => s.tab).map((s) => s.tab)); }

function dropEmpty(keepSid) {
  secs = secs.filter((s) => s.pages.length || s.locked || s.id === keepSid);
  if (!secs.some((s) => s.id === activeSid)) activeSid = secs[0]?.id ?? null;
}

async function opRotate(dir) {
  const sr = selRecs(); if (!sr.length) return;
  if (!(await begin())) return;
  for (const s of secs) s.pages = s.pages.map((p) => (sel.has(p.uid) ? { ...p, rot: (((p.rot + 90 * dir) % 360) + 360) % 360 } : p));
  finish();
}
async function opDelete(cut) {
  const sr = selRecs(); if (!sr.length) return;
  for (const s of secs) if (s.pages.length && s.pages.every((p) => sel.has(p.uid))) { C.toast(t("orgNoDeleteAll")); return; }
  if (cut) clip = sr.slice();
  if (!(await begin())) return;
  for (const s of secs) s.pages = s.pages.filter((p) => !sel.has(p.uid));
  sel.clear(); marker = null;
  finish();
}
function opCopy() { const sr = selRecs(); if (!sr.length) return; clip = sr.slice(); C.toast(t("orgCopied", { n: sr.length })); C.afterChange(); }
async function opDuplicate() {
  if (!selRecs().length) return;
  if (!(await begin())) return;
  const ns = new Set();
  for (const s of secs) {
    const out = [];
    for (const p of s.pages) { out.push(p); if (sel.has(p.uid)) { const c = { ...p, uid: ++uidSeq }; out.push(c); ns.add(c.uid); } }
    s.pages = out;
  }
  sel = ns; finish();
}
function insertPoint() {
  const s = activeSec(); if (!s) return null;
  if (marker && marker.sid === s.id) return { s, index: Math.min(marker.index, s.pages.length) };
  const last = s.pages.reduce((m, p, i) => (sel.has(p.uid) ? i : m), -1);
  return { s, index: last >= 0 ? last + 1 : s.pages.length };
}
async function opPaste() {
  if (!clip.length) { C.toast(t("orgClipEmpty")); return; }
  const ip = insertPoint(); if (!ip || ip.s.locked) return;
  if (!(await begin())) return;
  const add = clip.map((p) => ({ ...p, uid: ++uidSeq }));
  ip.s.pages.splice(ip.index, 0, ...add);
  sel = new Set(add.map((p) => p.uid)); marker = { sid: ip.s.id, index: ip.index + add.length };
  finish();
}
async function pageSize(p) {
  if (!p) return [595, 842];
  if (p.blank) return p.rot % 180 ? [p.blank.h, p.blank.w] : [p.blank.w, p.blank.h];
  const k = p.src.id + ":" + p.idx;
  if (!dims.has(k)) { try { const pg = await p.src.pdf.getPage(p.idx + 1); const v = pg.getViewport({ scale: 1 }); dims.set(k, [v.width, v.height]); } catch { return [595, 842]; } }
  const d = dims.get(k); return p.rot % 180 ? [d[1], d[0]] : d;
}
async function opBlank() {
  const ip = insertPoint(); if (!ip || ip.s.locked) return;
  const nb = ip.s.pages[ip.index - 1] || ip.s.pages[ip.index];
  const [w, h] = await pageSize(nb);
  if (!(await begin())) return;
  const r = rec(null, 0, { blank: { w, h } });
  ip.s.pages.splice(ip.index, 0, r);
  sel = new Set([r.uid]); marker = { sid: ip.s.id, index: ip.index + 1 };
  finish();
}
async function opMerge() {
  const live = secs.filter((s) => !s.locked);
  if (live.length < 2) { C.toast(t("orgMergeNeed")); return; }
  if (!(await begin())) return;
  const first = live[0];
  const merged = { id: ++secSeq, tab: null, name: first.name, locked: false, src: null, pages: live.flatMap((s) => s.pages), mergedFrom: live.map((s) => s.tab).filter(Boolean) };
  const at = secs.indexOf(first);
  secs = secs.filter((s) => s.locked);
  secs.splice(Math.min(at, secs.length), 0, merged);
  activeSid = merged.id; sel.clear(); marker = null;
  finish();
}
async function toggleCut(se, x, y) {
  const s = secById(+se.dataset.sid); if (!s || s.locked || busy) return;
  const g = nearestGap(se, x, y); if (g <= 0 || g >= s.pages.length) return;       // never before the first or after the last page
  const uid = s.pages[g - 1].uid;
  snap();
  const cur = s.cuts || [];
  s.cuts = cur.includes(uid) ? cur.filter((u) => u !== uid) : [...cur, uid];
  activeSid = s.id; paintSel(); paintCuts(); refreshToolstrip(); C.afterChange();
}
/** Cut marks are drawn by adding/removing one small element on the page before the cut (the thumbnails are never rebuilt). */
function paintCuts() {
  const host = $("orgView"); if (!host) return;
  host.querySelectorAll(".org-sec").forEach((se) => {
    const s = secById(+se.dataset.sid); if (!s) return;
    const want = new Set(cutIdx(s).map((i) => s.pages[i].uid));
    se.querySelectorAll(".org-pg").forEach((el) => {
      const has = want.has(+el.dataset.uid), m = el.querySelector(":scope > .org-cut");
      if (has && !m) el.insertAdjacentHTML("beforeend", `<span class="org-cut">${icon("cutMark")}</span>`);
      else if (!has && m) m.remove();
    });
  });
}
function setCutTool(v) {
  cutTool = !!v; $("orgView")?.classList.toggle("cutting", cutTool); refreshToolstrip(); C.afterChange();
}
async function opSplit() {
  if (!hasCuts()) return;
  if (!(await begin())) return;
  const out = []; let first = null;
  for (const s of secs) {
    const ci = s.locked ? [] : cutIdx(s);
    if (!ci.length) { out.push(s); continue; }
    const base = s.name.replace(/\.pdf$/i, "");
    const b = [0, ...ci.map((i) => i + 1), s.pages.length];
    for (let k = 0; k < b.length - 1; k++) {
      const part = { id: ++secSeq, tab: null, name: `${base} - ${t("orgPart")} ${k + 1}.pdf`, locked: false, src: null, pages: s.pages.slice(b[k], b[k + 1]) };
      if (k === 0) part.mergedFrom = [...(s.mergedFrom || []), s.tab].filter(Boolean);     // the original is not kept: saving it saves the first part
      out.push(part); first ||= part;
    }
  }
  secs = out; activeSid = first.id; sel.clear(); marker = null;
  finish();
  scrollToSec(first.id);
}
async function opMoveSection(dir) {
  const s = activeSec(); if (!s) return;
  const i = secs.indexOf(s), j = i + dir;
  if (j < 0 || j >= secs.length) return;
  if (!(await begin())) return;
  [secs[i], secs[j]] = [secs[j], secs[i]];
  finish();
  scrollToSec(s.id);
}
function opSelectAll() { const s = activeSec(); if (!s) return; sel = new Set(s.pages.map((p) => p.uid)); anchor = s.pages[0]?.uid ?? null; paintSel(); C.afterChange(); }
function opPick(secId, text) {
  const s = secById(secId); if (!s) return;
  const digits = text.replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d)).replace(/[،;؛]/g, ",");
  const ns = new Set(); const n = s.pages.length;
  for (const part of digits.split(",")) {
    const m = part.trim().match(/^(\d+)?\s*(?:[-–—]\s*(\d+)?)?$/);
    if (!m || (!m[1] && !m[2])) continue;
    const dash = /[-–—]/.test(part);
    let a = m[1] ? +m[1] : 1, b = dash ? (m[2] ? +m[2] : n) : a;
    if (a > b) [a, b] = [b, a];
    for (let k = Math.max(1, a); k <= Math.min(n, b); k++) ns.add(s.pages[k - 1].uid);
  }
  sel = ns; activeSid = s.id; anchor = null; paintSel(); C.afterChange();
}

/** Move (or copy) the selected pages into a section at `index`, or into a brand-new file when `target.kind === "new"`. */
async function opDrop(target, copy) {
  const sr = selRecs(); if (!sr.length || !target) return;
  if (target.kind === "sec" && secById(target.sid)?.locked) return;
  if (!(await begin())) return;
  let moved = sr, tsec;
  if (copy) moved = sr.map((p) => ({ ...p, uid: ++uidSeq }));
  if (target.kind === "new") {
    tsec = { id: ++secSeq, tab: null, name: newName(), locked: false, src: null, pages: [] };
    if (!copy) for (const s of secs) s.pages = s.pages.filter((p) => !sel.has(p.uid));
    tsec.pages = moved; secs.push(tsec);
  } else {
    tsec = secById(target.sid);
    let idx = target.index;
    if (!copy) {
      const before = tsec.pages.slice(0, idx).filter((p) => sel.has(p.uid)).length;
      idx -= before;
      for (const s of secs) s.pages = s.pages.filter((p) => !sel.has(p.uid));
    }
    tsec.pages.splice(Math.max(0, idx), 0, ...moved);
    marker = { sid: tsec.id, index: Math.max(0, idx) + moved.length };
  }
  sel = new Set(moved.map((p) => p.uid)); activeSid = tsec.id;
  dropEmpty(tsec.id);
  finish();
  scrollToSec(tsec.id);
}
function newName() {
  const base = t("orgNewName");
  let n = 1; const names = new Set(secs.map((s) => s.name));
  while (names.has(`${base} ${n}.pdf`)) n++;
  return `${base} ${n}.pdf`;
}

export function undo() {
  if (!hist.length) return;
  fut.push(cloneState()); restore(hist.pop()); syncOrder(); render(); C.afterChange();
}
export function redo() {
  if (!fut.length) return;
  hist.push(cloneState()); restore(fut.pop()); syncOrder(); render(); C.afterChange();
}

// ---------------------------------------------------------------- commands (from app.js)
export function cmd(id) {
  if (!on) return;
  switch (id) {
    case "rotL": return opRotate(-1);
    case "rotR": return opRotate(1);
    case "delete": return opDelete(false);
    case "cut": return opDelete(true);
    case "copy": return opCopy();
    case "paste": return opPaste();
    case "dup": return opDuplicate();
    case "blank": return opBlank();
    case "merge": return opMerge();
    case "cutTool": return setCutTool(!cutTool);
    case "split": return opSplit();
    case "secUp": return opMoveSection(-1);
    case "secDown": return opMoveSection(1);
    case "all": return opSelectAll();
    case "addFile": return addFile();
    case "viewStrip": C.settings.orgView = "strip"; C.saveSettings(); render(); C.afterChange(); return;
    case "viewGrid": C.settings.orgView = "grid"; C.saveSettings(); render(); C.afterChange(); return;
    case "view": C.settings.orgView = C.settings.orgView === "grid" ? "strip" : "grid"; C.saveSettings(); render(); C.afterChange(); return;
    case "undo": return undo();
    case "redo": return redo();
    case "esc": if (cutTool) { setCutTool(false); return; } sel.clear(); marker = null; paintSel(); C.afterChange(); return;
  }
}
async function addFile() {
  if (await commit() === false && hasChanges()) return;
  await C.addFiles();
}
export function hasSel() { return sel.size > 0; }
export const canUndo = () => hist.length > 0;
export const canRedo = () => fut.length > 0;

// ---------------------------------------------------------------- toolstrip
export function renderToolstrip(el) {
  const tip = (id, key) => t(key) + (C.shortcutLabel(id) ? `  (${C.shortcutLabel(id)})` : "");
  const b = (act, ic, key, id) => `<button class="tool" data-oact="${act}" title="${esc(tip(id || "", key))}">${icon(ic)}</button>`;
  el.innerHTML = `<div class="tools">
      ${b("addFile", "folderplus", "orgAddFile", "orgAddFile")}${b("blank", "pageplus", "orgBlank", "orgBlank")}
      <span class="sep"></span>
      ${b("rotL", "rotL", "orgRotL", "imgRotL")}${b("rotR", "rotR", "orgRotR", "imgRotR")}${b("delete", "trash", "orgDelete", "deleteSel")}${b("dup", "front", "orgDup", "duplicateSel")}
      <span class="sep"></span>
      ${b("cut", "cut", "orgCut", "orgCut")}${b("copy", "copy", "orgCopy", "orgCopy")}${b("paste", "paste", "orgPaste", "orgPaste")}${b("all", "grid", "orgSelectAll", "orgSelectAll")}
      <span class="sep"></span>
      ${b("secUp", "up", "orgSecUp", "orgSecUp")}${b("secDown", "down", "orgSecDown", "orgSecDown")}${b("merge", "merge", "orgMerge", "orgMerge")}${b("cutTool", "cutTool", "orgCutTool", "orgCutTool")}${b("split", "splitFile", "orgSplit", "orgSplit")}
      <span class="sep"></span>
      ${b("undo", "undo", "undo", "undo")}${b("redo", "redo", "redo", "redo")}
      <span class="sep"></span>
      <span class="org-seg"><button data-oact="viewStrip" title="${esc(t("orgViewStrip"))}">${esc(t("orgViewStrip"))}</button><button data-oact="viewGrid" title="${esc(t("orgViewGrid"))}">${esc(t("orgViewGrid"))}</button></span>
      <input id="orgSize" type="range" min="40" max="240" step="5" title="${esc(t("orgSize"))}" aria-label="${esc(t("orgSize"))}">
    </div>
    <span class="grow"></span><span id="dirtyMark" class="dirty" hidden>${esc(t("unsaved"))}</span>
    <button class="secondary" data-oact="saveAll" title="${esc(tip("save", "save"))}">${icon("save")}<span>${esc(t("save"))}</span></button>`;
  el.onclick = (e) => { const x = e.target.closest("button"); if (!x || !x.dataset.oact) return; if (x.dataset.oact === "saveAll") saveSection(activeSec()); else cmd(x.dataset.oact); };
  const sz = el.querySelector("#orgSize");
  sz.value = C.settings.orgSize || 130;
  let szT = 0;
  sz.oninput = () => {
    C.settings.orgSize = +sz.value; C.saveSettings(); $("orgView").style.setProperty("--pgw", sz.value + "px");
    clearTimeout(szT); szT = setTimeout(() => render(), 350);          // sharper thumbnails for the new size
  };
  refreshToolstrip();
}
export function refreshToolstrip() {
  const el = $("toolstrip"); if (!on || !el) return;
  const set = (a, dis) => { const x = el.querySelector(`[data-oact="${a}"]`); if (x) x.disabled = !!dis; };
  const hs = sel.size > 0;
  for (const a of ["rotL", "rotR", "delete", "dup", "cut", "copy"]) set(a, !hs);
  set("paste", !clip.length); set("undo", !hist.length); set("redo", !fut.length);
  set("secUp", secs.indexOf(activeSec()) <= 0); set("secDown", secs.indexOf(activeSec()) >= secs.length - 1);
  set("merge", secs.filter((s) => !s.locked).length < 2);
  const hc = hasCuts(); set("split", !hc);
  el.querySelector('[data-oact="split"]')?.classList.toggle("go", hc);
  el.querySelector('[data-oact="cutTool"]')?.classList.toggle("cutting", cutTool);
  const gm = C.settings.orgView === "grid";
  el.querySelector('[data-oact="viewStrip"]')?.classList.toggle("active", !gm); el.querySelector('[data-oact="viewGrid"]')?.classList.toggle("active", gm);
  const dm = el.querySelector("#dirtyMark"); if (dm) dm.hidden = !(hasChanges() || C.tabs().some((x) => x.orgDirty));
}

// ---------------------------------------------------------------- saving from the mode
async function saveSection(s) {
  if (!s) return;
  const old = s.tab;
  await commit();
  let tab = old; while (tab && tab.replacedBy) tab = tab.replacedBy;
  if (!old) {            // a new file: it became the tab with the same name
    tab = C.tabs().find((x) => x.name === s.name && x.orgDirty) || null;
  }
  if (tab && !tab.closed) await C.saveTab(tab);
  render(); C.afterChange();
}

function askClose(s) {
  return new Promise((resolve) => {
    C.openModal(t("unsaved"), `<p dir="auto">${esc(t("closeUnsaved", { f: s.name }))}</p>`, [
      { label: t("closeSave"), cls: "primary", run: () => { C.closeModal(); resolve("save"); } },
      { label: t("closeNoSave"), run: () => { C.closeModal(); resolve("discard"); } },
      { label: t("cancel"), cls: "secondary", run: () => { C.closeModal(); resolve("cancel"); } },
    ], () => resolve("cancel"));
  });
}
async function closeSection(s) {
  if (!s) return;
  const unsaved = !s.tab || changedSec(s) || (s.tab && (s.tab.orgDirty || C.hasPendingEdits(s.tab)));
  if (unsaved) {
    const a = await askClose(s);
    if (a === "cancel") return;
    if (a === "save") {
      await saveSection(s);
      let tab = s.tab; while (tab && tab.replacedBy) tab = tab.replacedBy;
      if (!tab) tab = C.tabs().find((x) => x.name === s.name && !x.orgDirty) || null;
      if (tab && !tab.closed && !C.isDirty(tab)) C.closeTab(tab);
      render(); C.afterChange();
      return;
    }
    // discard
    if (!s.tab) { snap(); secs = secs.filter((x) => x !== s); if (!secs.some((x) => x.id === activeSid)) activeSid = secs[0]?.id ?? null; sel = new Set([...sel].filter((u) => allRecs().some((p) => p.uid === u))); finish(); return; }
    C.closeTab(s.tab, true);
    return;
  }
  C.closeTab(s.tab);
}
/** Names of new files (made by dragging pages out) that are not yet saved: they have no tab, so the quit dialog needs them separately. */
export function newNames() { return alive ? secs.filter((s) => !s.tab && s.pages.length).map((s) => s.name) : []; }

// ---------------------------------------------------------------- rendering
function ratioOf(p) {
  if (p.blank) { const [w, h] = p.rot % 180 ? [p.blank.h, p.blank.w] : [p.blank.w, p.blank.h]; return w / h; }
  const d = dims.get(p.src.id + ":" + p.idx);
  if (!d) return 0.707;
  return p.rot % 180 ? d[1] / d[0] : d[0] / d[1];
}

export function render() {
  const host = $("orgView"); if (!host || !on) return;
  const grid = C.settings.orgView === "grid";
  host.style.setProperty("--pgw", (C.settings.orgSize || 130) + "px");
  host.classList.toggle("grid", grid); host.classList.toggle("cutting", cutTool);
  const body = host.querySelector(".org-body") || (() => { const d = document.createElement("div"); d.className = "org-body"; d.id = "orgBody"; host.append(d); return d; })();
  const keepScroll = body.scrollTop;
  const keepX = new Map([...body.querySelectorAll(".org-sec")].map((el) => [el.dataset.sid, el.querySelector(".org-pages")?.scrollLeft || 0]));
  if (!secs.length) { body.innerHTML = `<div class="org-empty">${esc(t("orgEmpty"))}</div>`; refreshToolstrip(); return; }
  const mk = marker && secById(marker.sid) ? marker : null;
  body.innerHTML = secs.map((s) => {
    const act = s.id === activeSid;
    const dirty = changedSec(s) || !s.tab || s.tab.orgDirty || C.hasPendingEdits(s.tab);
    const pages = s.locked ? `<div class="org-locked">${esc(t("orgLocked"))}</div>` : s.pages.map((p, i) => {
      const cls = ["org-pg", sel.has(p.uid) ? "sel" : "", mk && mk.sid === s.id && mk.index === i ? "mk-before" : "", mk && mk.sid === s.id && mk.index === s.pages.length && i === s.pages.length - 1 ? "mk-after" : ""].join(" ");
      return `<div class="${cls}" data-uid="${p.uid}"><div class="org-box${p.blank ? " blank" : ""}" style="aspect-ratio:${ratioOf(p).toFixed(4)}"></div><div class="org-num">${i + 1}</div></div>`;
    }).join("");
    return `<section class="org-sec${act ? " active" : ""}${s.locked ? " locked" : ""}" data-sid="${s.id}">
      <header class="org-head">
        <span class="org-grip" title="${esc(t("orgDragFile"))}">${icon("grip")}</span>
        <b class="org-name" dir="auto">${dirty && !s.locked ? "• " : ""}${esc(s.name)}</b>
        <span class="org-count">${esc(t("orgPages", { n: s.pages.length }))}</span>
        <label class="org-pickw">${esc(t("orgPick"))} <input class="org-pick" dir="ltr" placeholder="1-5, 9" aria-label="${esc(t("orgPick"))}"></label>
        <span class="grow"></span>
        <button class="icon-btn small" data-hact="save" title="${esc(t("save"))}">${icon("save")}</button>
        <button class="icon-btn small" data-hact="close" title="${esc(t("closeTab"))}">${icon("close")}</button>
      </header>
      <div class="org-pages${mk && mk.sid === s.id && !s.pages.length ? " mk-empty" : ""}"${grid && s.maxH ? ` style="max-height:${s.maxH}px"` : ""}>${pages}</div>
      <div class="org-resize" data-sid="${s.id}" title="${esc(t("orgResize"))}"></div>
    </section>`;
  }).join("") + `<div class="org-newzone">${esc(t("orgNewZone"))}</div>`;
  body.scrollTop = keepScroll;
  body.querySelectorAll(".org-sec").forEach((el) => { const x = keepX.get(el.dataset.sid); if (x) el.querySelector(".org-pages").scrollLeft = x; });
  // thumbnails
  io?.disconnect();
  io = new IntersectionObserver((es) => {
    for (const en of es) if (en.isIntersecting) { io.unobserve(en.target); paintThumb(en.target); }
  }, { rootMargin: "700px" });
  const byUid = new Map(allRecs().map((p) => [p.uid, p]));
  host._byUid = byUid;
  body.querySelectorAll(".org-pg").forEach((el) => { if (!byUid.get(+el.dataset.uid)?.blank) io.observe(el); });
  paintCuts();
  refreshToolstrip();
}

const bucket = () => Math.min(520, Math.max(128, Math.ceil(((C.settings.orgSize || 130) * Math.min(2, window.devicePixelRatio || 1) * 1.25) / 64) * 64));
const inflight = new Map();         // key -> promise of the rendered bitmap (one render per page/rotation at a time)
async function bitmapFor(p) {
  const bw = bucket();
  const key = `${p.src.id}:${p.idx}:${p.rot}:${bw}`;
  if (bitmaps.has(key)) return bitmaps.get(key);
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const page = await p.src.pdf.getPage(p.idx + 1);
        const rot = (page.rotate + p.rot) % 360;
        const v0 = page.getViewport({ scale: 1, rotation: rot });
        if (!dims.has(p.src.id + ":" + p.idx)) { const u = page.getViewport({ scale: 1 }); dims.set(p.src.id + ":" + p.idx, [u.width, u.height]); }
        const vp = page.getViewport({ scale: bw / v0.width, rotation: rot });
        const bmp = document.createElement("canvas");
        bmp.width = Math.floor(vp.width); bmp.height = Math.floor(vp.height);
        const ctx = bmp.getContext("2d", { alpha: false }); ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, bmp.width, bmp.height);
        await page.render({ canvasContext: ctx, viewport: vp }).promise;
        if (bitmaps.size > 500) bitmaps.clear();
        bitmaps.set(key, bmp);
        return bmp;
      } catch (e) { lastErr = e; await new Promise((r) => setTimeout(r, 150 * (attempt + 1))); }
    }
    console.warn(lastErr);
    return null;
  })();
  inflight.set(key, job);
  try { return await job; } finally { inflight.delete(key); }
}

async function paintThumb(el) {
  const host = $("orgView");
  const p = host._byUid?.get(+el.dataset.uid); if (!p || p.blank) return;
  const box = el.querySelector(".org-box"); if (!box || box.firstChild) return;
  const bmp = await bitmapFor(p);
  if (!bmp) { setTimeout(() => { if (el.isConnected && !box.firstChild) io?.observe(el); }, 1500); return; }
  if (!el.isConnected || box.firstChild) return;
  const c = document.createElement("canvas"); c.width = bmp.width; c.height = bmp.height;
  c.getContext("2d").drawImage(bmp, 0, 0);
  box.style.aspectRatio = (bmp.width / bmp.height).toFixed(4);
  box.append(c);
}

function scrollToSec(id) { $("orgView")?.querySelector(`.org-sec[data-sid="${id}"]`)?.scrollIntoView({ block: "nearest" }); }

// ---------------------------------------------------------------- mouse: selection, markers, dragging
function nearestGap(secEl, x, y) {
  const pages = [...secEl.querySelectorAll(".org-pg")];
  if (!pages.length) return 0;
  const rtl = getComputedStyle(secEl.querySelector(".org-pages")).direction === "rtl";
  let best = 0, bd = Infinity, bx = 0;
  pages.forEach((el, i) => {
    const r = el.getBoundingClientRect();
    const dx = Math.max(r.left - x, 0, x - r.right), dy = Math.max(r.top - y, 0, y - r.bottom);
    const d = dx * dx + dy * dy * 4;
    if (d < bd) { bd = d; best = i; bx = (r.left + r.right) / 2; }
  });
  const before = rtl ? x > bx : x < bx;
  return before ? best : best + 1;
}
function targetAt(x, y) {
  const el = document.elementFromPoint(x, y);
  if (!el) return null;
  if (el.closest(".org-newzone")) return { kind: "new" };
  const se = el.closest(".org-sec");
  if (se) return { kind: "sec", sid: +se.dataset.sid, index: nearestGap(se, x, y) };
  if (el.closest(".org-body")) return { kind: "new" };
  return null;
}
function showDrop(tg) {
  const host = $("orgView");
  host.querySelectorAll(".drop-before,.drop-after,.drop-sec,.drop-new").forEach((e) => e.classList.remove("drop-before", "drop-after", "drop-sec", "drop-new"));
  if (!tg) return;
  if (tg.kind === "new") { host.querySelector(".org-newzone")?.classList.add("drop-new"); return; }
  const se = host.querySelector(`.org-sec[data-sid="${tg.sid}"]`); if (!se) return;
  se.classList.add("drop-sec");
  const pgs = se.querySelectorAll(".org-pg");
  if (!pgs.length) return;
  if (tg.index < pgs.length) pgs[tg.index].classList.add("drop-before"); else pgs[pgs.length - 1].classList.add("drop-after");
}

export function bind() {
  const host = $("orgView");
  host.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const grip = e.target.closest(".org-grip");
    if (grip) { startSecDrag(e, +grip.closest(".org-sec").dataset.sid); return; }
    if (e.target.closest("button, input, label, select")) return;
    const rh = e.target.closest(".org-resize");
    if (rh) { startResize(e, +rh.dataset.sid); return; }
    const onBar = (el) => {                        // a press on an element's own scroll bar must only scroll
      const r = el.getBoundingClientRect(), ox = e.clientX - r.left, oy = e.clientY - r.top;
      return ox < el.clientLeft || ox > el.clientLeft + el.clientWidth || oy < el.clientTop || oy > el.clientTop + el.clientHeight;
    };
    const rowEl = e.target.closest(".org-pages");
    if (rowEl && e.target === rowEl && onBar(rowEl)) return;
    const bodyEl = e.target.closest(".org-body");
    if (bodyEl && e.target === bodyEl && onBar(bodyEl)) return;
    if (e.target.closest(".org-head")) {          // the bar of a file: just select the file (no page, no insertion line)
      const he = e.target.closest(".org-sec");
      activeSid = +he.dataset.sid; sel = new Set(); marker = null; paintSel(); C.afterChange();
      return;
    }
    const pg = e.target.closest(".org-pg");
    const se = e.target.closest(".org-sec");
    if (cutTool && se && e.target.closest(".org-pages")) { toggleCut(se, e.clientX, e.clientY); return; }
    if (se) activeSid = +se.dataset.sid;
    if (pg) { startPageDown(e, +pg.dataset.uid, se); return; }
    if (e.target.closest(".org-body")) startBand(e, se);
  });
  host.addEventListener("dblclick", (e) => {
    const rh = e.target.closest(".org-resize"); if (!rh) return;
    const s = secById(+rh.dataset.sid); if (s) { s.maxH = 0; rh.parentElement.querySelector(".org-pages").style.maxHeight = ""; }
  });
  host.addEventListener("click", (e) => {
    const hb = e.target.closest("[data-hact]");
    if (!hb) return;
    const s = secById(+hb.closest(".org-sec").dataset.sid);
    if (hb.dataset.hact === "save") saveSection(s); else closeSection(s);
  });
  host.addEventListener("keydown", (e) => {
    if (e.target.classList?.contains("org-pick") && e.key === "Enter") { e.preventDefault(); opPick(+e.target.closest(".org-sec").dataset.sid, e.target.value); }
  });
  host.addEventListener("focusin", (e) => { const se = e.target.closest?.(".org-sec"); if (se && +se.dataset.sid !== activeSid) { activeSid = +se.dataset.sid; host.querySelectorAll(".org-sec").forEach((x) => x.classList.toggle("active", x === se)); C.afterChange(); } });
}

/** While dragging, the view scrolls by itself when the pointer nears an edge (whole view, the file's row, or the file's inner list). */
function makeAuto(tick) {
  let raf = 0, x = 0, y = 0;
  const zone = 60;
  const frame = () => {
    raf = requestAnimationFrame(frame);
    const body = $("orgBody"); if (!body) return;
    let moved = false;
    const br = body.getBoundingClientRect();
    const speed = (d) => Math.ceil(Math.min(1, (zone - d) / zone) * 26);
    if (y > br.bottom - zone && y <= br.bottom + 40) { const b0 = body.scrollTop; body.scrollTop += speed(Math.max(0, br.bottom - y)); moved ||= body.scrollTop !== b0; }
    else if (y < br.top + zone && y >= br.top - 40) { const b0 = body.scrollTop; body.scrollTop -= speed(Math.max(0, y - br.top)); moved ||= body.scrollTop !== b0; }
    const el = document.elementFromPoint(x, y)?.closest(".org-pages");
    if (el) {
      const r = el.getBoundingClientRect();
      if (el.scrollWidth > el.clientWidth) {
        if (x < r.left + zone) { const b0 = el.scrollLeft; el.scrollLeft -= speed(Math.max(0, x - r.left)); moved ||= el.scrollLeft !== b0; }
        else if (x > r.right - zone) { const b0 = el.scrollLeft; el.scrollLeft += speed(Math.max(0, r.right - x)); moved ||= el.scrollLeft !== b0; }
      }
      if (el.scrollHeight > el.clientHeight + 2 && getComputedStyle(el).overflowY !== "visible") {
        if (y < r.top + 30) { const b0 = el.scrollTop; el.scrollTop -= speed(Math.max(0, y - r.top) * 2); moved ||= el.scrollTop !== b0; }
        else if (y > r.bottom - 30) { const b0 = el.scrollTop; el.scrollTop += speed(Math.max(0, r.bottom - y) * 2); moved ||= el.scrollTop !== b0; }
      }
    }
    if (moved) tick(x, y);
  };
  return { set(nx, ny) { x = nx; y = ny; }, start() { if (!raf) raf = requestAnimationFrame(frame); }, stop() { cancelAnimationFrame(raf); raf = 0; } };
}

function startPageDown(e, uid, se) {
  const p = allRecs().find((q) => q.uid === uid); if (!p) return;
  const s = secById(+se.dataset.sid);
  const wasSel = sel.has(uid);
  if (e.shiftKey && anchor != null && s.pages.some((q) => q.uid === anchor)) {
    const a = s.pages.findIndex((q) => q.uid === anchor), b = s.pages.findIndex((q) => q.uid === uid);
    const [lo, hi] = a < b ? [a, b] : [b, a];
    if (!e.ctrlKey) sel = new Set();
    for (let i = lo; i <= hi; i++) sel.add(s.pages[i].uid);
  } else if (e.ctrlKey || e.metaKey) { if (!wasSel) sel.add(uid); anchor = uid; }
  else { if (!wasSel) sel = new Set([uid]); anchor = uid; }
  marker = null;
  paintSel(); C.afterChange();
  const st = { x: e.clientX, y: e.clientY, drag: false, ghost: null, tg: null };
  const auto = makeAuto((x, y) => { st.tg = targetAt(x, y); showDrop(st.tg); });
  const move = (ev) => {
    if (!st.drag) {
      if (Math.hypot(ev.clientX - st.x, ev.clientY - st.y) < 6) return;
      if (!sel.has(uid)) return;
      st.drag = true;
      const g = document.createElement("div"); g.className = "org-ghost"; g.textContent = sel.size > 1 ? String(sel.size) : "1";
      document.body.append(g); st.ghost = g;
      $("orgView").classList.add("dragging"); auto.start();
    }
    auto.set(ev.clientX, ev.clientY);
    st.ghost.style.left = ev.clientX + 12 + "px"; st.ghost.style.top = ev.clientY + 12 + "px";
    st.ghost.classList.toggle("copy", ev.ctrlKey);
    st.tg = targetAt(ev.clientX, ev.clientY);
    showDrop(st.tg);
  };
  const up = (ev) => {
    auto.stop(); window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); window.removeEventListener("keydown", esc2, true);
    if (st.drag) {
      st.ghost.remove(); $("orgView").classList.remove("dragging"); showDrop(null);
      opDrop(st.tg, ev.ctrlKey);
    } else if ((e.ctrlKey || e.metaKey) && wasSel) { sel.delete(uid); paintSel(); C.afterChange(); }
    else if (!e.ctrlKey && !e.shiftKey && wasSel && sel.size > 1) { sel = new Set([uid]); paintSel(); C.afterChange(); }
  };
  const esc2 = (ev) => { if (ev.key === "Escape") { auto.stop(); st.drag = false; st.tg = null; st.ghost?.remove(); $("orgView").classList.remove("dragging"); showDrop(null); window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); window.removeEventListener("keydown", esc2, true); ev.stopPropagation(); } };
  window.addEventListener("pointermove", move); window.addEventListener("pointerup", up); window.addEventListener("keydown", esc2, true);
}
/** Selection, active file and insertion line are shown by toggling classes only: the thumbnails are never rebuilt for them. */
function paintSel() {
  const host = $("orgView");
  host.querySelectorAll(".org-pg").forEach((el) => el.classList.toggle("sel", sel.has(+el.dataset.uid)));
  host.querySelectorAll(".org-sec").forEach((el) => el.classList.toggle("active", +el.dataset.sid === activeSid));
  host.querySelectorAll(".mk-before,.mk-after").forEach((el) => el.classList.remove("mk-before", "mk-after"));
  if (!marker) return;
  const se = host.querySelector(`.org-sec[data-sid="${marker.sid}"]`); if (!se) return;
  const pgs = se.querySelectorAll(".org-pg");
  if (marker.index < pgs.length) pgs[marker.index].classList.add("mk-before");
  else if (pgs.length) pgs[pgs.length - 1].classList.add("mk-after");
}

function startBand(e, se) {
  const host = $("orgView"), body = $("orgBody");
  const st = { x: e.clientX, y: e.clientY, on: false, el: null, px: e.clientX, py: e.clientY, sy: body.scrollTop };
  const base = (e.ctrlKey || e.metaKey) ? new Set(sel) : new Set();
  const draw = () => {
    const ay = st.y - (body.scrollTop - st.sy);             // the start point stays on the same spot of the content
    const l = Math.min(st.x, st.px), tp = Math.min(ay, st.py), r = Math.max(st.x, st.px), b = Math.max(ay, st.py);
    Object.assign(st.el.style, { left: l + "px", top: tp + "px", width: r - l + "px", height: b - tp + "px" });
    const ns = new Set(base);
    host.querySelectorAll(".org-pg").forEach((el) => { const q = el.getBoundingClientRect(); if (q.left < r && q.right > l && q.top < b && q.bottom > tp) ns.add(+el.dataset.uid); });
    sel = ns; paintSel();
  };
  const auto = makeAuto(() => draw());
  const move = (ev) => {
    st.px = ev.clientX; st.py = ev.clientY; auto.set(ev.clientX, ev.clientY);
    if (!st.on) {
      if (Math.hypot(ev.clientX - st.x, ev.clientY - st.y) < 5) return;
      st.on = true; st.el = document.createElement("div"); st.el.className = "org-band"; document.body.append(st.el); auto.start();
    }
    draw();
  };
  const up = (ev) => {
    auto.stop(); window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up);
    if (st.on) { st.el.remove(); C.afterChange(); return; }
    // a plain click on empty space: clear the selection and put the insertion line in the nearest gap
    if (!(e.ctrlKey || e.metaKey)) sel = new Set();
    if (se) { const s = secById(+se.dataset.sid); if (s && !s.locked) marker = { sid: s.id, index: nearestGap(se, ev.clientX, ev.clientY) }; } else marker = null;
    paintSel(); C.afterChange();
  };
  window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
}

/** Drag the bottom edge of a file (grid view): shorter file, its own vertical scroll bar. Double-click = full height again. */
function startResize(e, sid) {
  e.preventDefault();
  const s = secById(sid); if (!s) return;
  const row = $("orgView").querySelector(`.org-sec[data-sid="${sid}"] .org-pages`);
  const y0 = e.clientY, h0 = row.getBoundingClientRect().height;
  const full = row.scrollHeight;
  const move = (ev) => { const h = Math.max(90, Math.min(full, h0 + ev.clientY - y0)); s.maxH = h >= full - 2 ? 0 : Math.round(h); row.style.maxHeight = s.maxH ? s.maxH + "px" : ""; };
  const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
  window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
}

function startSecDrag(e, sid) {
  e.preventDefault();
  activeSid = sid;
  const host = $("orgView");
  host.querySelectorAll(".org-sec").forEach((x) => x.classList.toggle("active", +x.dataset.sid === sid));
  // nothing moves while dragging: only a guide line shows where the file will land; the order changes once, when the button is released
  let to = -1, started = false;
  const els = () => [...host.querySelectorAll(".org-sec")];
  const clear = () => host.querySelectorAll(".sec-before,.sec-end").forEach((x) => x.classList.remove("sec-before", "sec-end"));
  const move = (ev) => {
    started = true; document.body.classList.add("tl-dragging");
    const hr = host.getBoundingClientRect();
    if (ev.clientY < hr.top + 28) host.scrollTop -= 14; else if (ev.clientY > hr.bottom - 28) host.scrollTop += 14;
    const rest = els().filter((el) => +el.dataset.sid !== sid);
    to = rest.length;
    for (let i = 0; i < rest.length; i++) { const r = rest[i].getBoundingClientRect(); if (ev.clientY < r.top + r.height / 2) { to = i; break; } }
    clear();
    if (to < rest.length) rest[to].classList.add("sec-before"); else if (rest.length) rest[rest.length - 1].classList.add("sec-end");
  };
  const up = () => {
    window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up);
    document.body.classList.remove("tl-dragging"); clear();
    if (!started || to < 0) return;
    const cur = secs.findIndex((s) => s.id === sid);
    if (cur < 0 || to === cur) return;
    snap();
    const [s] = secs.splice(cur, 1); secs.splice(to, 0, s);
    syncOrder(); render(); C.afterChange();
  };
  window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
}
