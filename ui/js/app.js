// PDFStudio — main application: tabs, modes, sidebar, properties, status bar,
// command palette, settings and keyboard shortcuts.

import { APP } from "./config.js";
import { t, setLang, getLang, applyI18n } from "./i18n.js";
import { applyIcons, icon } from "./icons.js";
import * as platform from "./platform.js";
import { DocView, loadDocument, pdfjsLib } from "./viewer.js";
import { DocSearch } from "./search.js";
import "./strings-annot.js";
import { Annots } from "./annot.js";
import * as AUI from "./annot-ui.js";
import "./strings-edit.js";
import { TextEdits } from "./edit.js";
import { repairForReading } from "./repair.js";
import * as FS from "./fontsrc.js";
import * as EUI from "./edit-ui.js";
import { initFindBar } from "./findbar.js";
import { LinkEdits } from "./link-edit.js";
import { RedactEdits } from "./redact.js";
import * as ORG from "./organize.js";
import * as TL from "./tools.js";
import { initTooltips } from "./tooltip.js";
import { loadLib, replaceLib } from "./stamps.js";
import "./strings-org.js";
import "./strings-office.js";
import "./strings-tools.js";
import { hasOurMarker, isEncrypted, extractOurs, buildPdf } from "./annot-save.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ===================================================================== settings
const DEFAULT_SHORTCUTS = {
  open: "Ctrl+KeyO", goHome: "Alt+KeyH", closeTab: "Ctrl+KeyW", nextTab: "Ctrl+Tab", prevTab: "Ctrl+Shift+Tab",
  find: "Ctrl+KeyF", palette: "Ctrl+KeyK",
  zoomIn: "Equal", zoomOut: "Minus", fitWidth: "Digit0", fitPage: "Digit9", actualSize: "Digit1",
  nextPage: "ArrowRight", prevPage: "ArrowLeft", firstPage: "Home", lastPage: "End",
  rotateView: "Ctrl+KeyR", viewSingle: "", viewContinuous: "", viewSpread: "",
  toggleSidebar: "Ctrl+KeyB", toggleProps: "Ctrl+KeyI", focusMode: "F11",
  toggleTheme: "Ctrl+Shift+KeyL", switchLanguage: "", settings: "Ctrl+Comma", about: "",
  toolSelect: "KeyV", toolHighlight: "KeyH", toolUnderline: "KeyU", toolStrike: "KeyS", toolNote: "KeyN", toolText: "KeyT", toolPen: "KeyP",
  toolRect: "KeyR", toolEllipse: "KeyE", toolPolygon: "Shift+KeyP", toolStar: "Shift+KeyS", toolLine: "KeyL", toolArrow: "KeyA", toolStamp: "KeyM", toolSignature: "KeyG", toolImage: "KeyI",
  undo: "Ctrl+KeyZ", redo: "Ctrl+KeyY", save: "Ctrl+KeyS", print: "Ctrl+KeyP", saveAs: "Ctrl+Shift+KeyS", saveFlat: "", deleteSel: "Delete", duplicateSel: "Ctrl+KeyD",
  toolAddText: "KeyT", toolAddImage: "KeyI", toolLink: "Ctrl+KeyK", toolRedact: "Ctrl+Shift+KeyX", findReplace: "Ctrl+KeyH",
  imgRotL: "BracketLeft", imgRotR: "BracketRight", imgFlipH: "Shift+KeyH", imgFlipV: "Shift+KeyV", imgCrop: "KeyC",
  orgCut: "Ctrl+KeyX", orgCopy: "Ctrl+KeyC", orgPaste: "Ctrl+KeyV", orgSelectAll: "Ctrl+KeyA", orgBlank: "Ctrl+Shift+KeyN", orgAddFile: "Ctrl+Shift+KeyO",
  orgSecUp: "Alt+ArrowUp", orgSecDown: "Alt+ArrowDown", orgMerge: "", orgViewToggle: "", orgCutTool: "", orgSplit: "",
  modeRead: "Alt+Digit1", modeAnnotate: "Alt+Digit2", modeEdit: "Alt+Digit3", modeOrganize: "Alt+Digit4", modeTools: "Alt+Digit5",
};
// extra keys that do the same job (not shown in the settings list)
const ALIASES = {
  zoomIn: ["Shift+Equal", "NumpadAdd", "Ctrl+Equal", "Ctrl+Shift+Equal"], zoomOut: ["NumpadSubtract", "Ctrl+Minus"],
  fitWidth: ["Numpad0", "Ctrl+Digit0"], fitPage: ["Numpad9", "Ctrl+Digit9"], actualSize: ["Numpad1", "Ctrl+Digit1"],
  nextPage: ["PageDown"], prevPage: ["PageUp"],
};
const PAGE_MODES = new Set(["read", "annotate", "edit"]);   // modes in which the document page is shown (hidden areas must show in all of them)
const SKEY = "pdfstudio.settings";
const settings = Object.assign({
  lang: "ar", theme: "light", zoom: "fit-width", view: "continuous", spreadRtl: true, fixLigatures: true,
  shortcuts: {}, sidePanel: "thumbs", sideCollapsed: true, propsCollapsed: true, recent: [], trustedSites: [],
}, (() => { try { return JSON.parse(localStorage.getItem(SKEY)) || {}; } catch { return {}; } })());
delete settings.annot;                 // the comment tools start from their defaults at every start (within a session they keep the last values)
if (settings.tools) {                  // the Tools tab starts clean at every start: no tool ticked, output back to its defaults (the values inside the tools and the output folder stay)
  delete settings.tools.on; delete settings.tools.out;
  for (const c of Object.values(settings.tools.cfg || {})) if (c && typeof c === "object") delete c.keepPdf;
  if (settings.tools.cfg) delete settings.tools.cfg.meta;   // the document information belongs to the files, not to the program
}
function saveSettings() { try { localStorage.setItem(SKEY, JSON.stringify(settings)); } catch { /* ignore */ } }
const shortcutOf = (id) => (id in settings.shortcuts ? settings.shortcuts[id] : DEFAULT_SHORTCUTS[id]) || "";

// ===================================================================== state
const tabs = [];
let active = null;
let mode = "read";
let tabSeq = 0;

// ===================================================================== helpers
function toast(msg, ms = 2600) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toast.tm);
  toast.tm = setTimeout(() => el.classList.remove("show"), ms);
}
function fmtBytes(n) {
  if (!n && n !== 0) return t("unknown");
  const u = ["B", "KB", "MB", "GB"]; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}
function fmtDate(s) {
  if (!s) return t("unknown");
  try {
    const d = pdfjsLib.PDFDateString.toDateObject(s);
    if (!d) return String(s);
    return d.toLocaleString(getLang() === "ar" ? "ar-IQ-u-nu-latn" : "en-GB");
  } catch { return String(s); }
}
const PAPER = [["A3", 297, 420], ["A4", 210, 297], ["A5", 148, 210], ["B5", 176, 250], ["Letter", 215.9, 279.4], ["Legal", 215.9, 355.6], ["Tabloid", 279.4, 431.8]];
function paperName(wmm, hmm) {
  const a = Math.min(wmm, hmm), b = Math.max(wmm, hmm);
  const hit = PAPER.find(([, w, h]) => Math.abs(w - a) < 3 && Math.abs(h - b) < 3);
  return hit ? hit[0] : "";
}

// ===================================================================== theme & language
function applyTheme() {
  let th = settings.theme;
  if (th === "system") th = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  document.documentElement.dataset.theme = th;
}
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { if (settings.theme === "system") applyTheme(); });

/** Quick-tooltip texts (with the current shortcut) for the buttons written in index.html. */
function applyTitles() {
  const tip = (key, id) => t(key) + (shortcutOf(id) ? `  (${comboLabel(shortcutOf(id))})` : "");
  document.querySelectorAll(".modes button").forEach((b) => { const id = { read: "modeRead", annotate: "modeAnnotate", edit: "modeEdit", organize: "modeOrganize", tools: "modeTools" }[b.dataset.mode]; b.title = tip(id, id); });
  $("btnPalette").title = tip("cmdPlaceholder", "palette");
  $("btnOpen").title = tip("open", "open");
  document.querySelectorAll("#viewModes button").forEach((b) => { const id = { single: "viewSingle", continuous: "viewContinuous", spread: "viewSpread" }[b.dataset.view]; b.title = tip(id, id); });
  $("sbZoom").title = t("zoom");
}
function applyLanguage() {
  setLang(settings.lang);
  applyI18n();
  applyTitles();
  FB.relabel(); for (const x of tabs) x.redact?.relabel();
  $("kbdPalette").textContent = comboLabel(shortcutOf("palette")) || "";
  $("kbdPalette").hidden = !shortcutOf("palette");
  renderTabs();
  renderRecent();
  updateToolstrip();
  if (mode === "organize") ORG.render();
  TL.render();
  $("annFilter").innerHTML = "";
  AUI.renderComments(); AUI.renderStamps();
  if (active) { renderProps(); renderOutline(active, true); renderSearchResults(); updateStatus(); }
  updateTitle();
}

// ===================================================================== opening files
async function openDialog() {
  try {
    const refs = await platform.pickPdfFiles();
    if (refs.length) await openRefs(refs);
  } catch (e) { console.error(e); }
}

async function openRefs(refs, again = false) {
  for (const ref of refs) {
    if (ref.path) {
      const dup = tabs.find((x) => x.ref.path && x.ref.path.toLowerCase() === ref.path.toLowerCase());
      if (dup && again && /\.pdf$/i.test(ref.name)) {      // Organize: the same file may be added again — as a new, unsaved copy with its own name
        let bytes; try { bytes = await platform.readBytes(ref); } catch (e) { console.error(e); toast(t("openFailed", { f: ref.name })); continue; }
        const stem = ref.name.replace(/\.pdf$/i, ""), names = new Set(tabs.map((x) => x.ref.name.toLowerCase()));
        let n = 2; while (names.has(`${stem} (${n}).pdf`.toLowerCase())) n++;
        await openOne({ name: `${stem} (${n}).pdf` }, { bytes, orgDirty: true });
        continue;
      }
      if (dup) { activateTab(dup); continue; }
    }
    if (platform.isOfficeName(ref.name)) { await openOffice(ref); continue; }
    if (!/\.pdf$/i.test(ref.name)) { toast(t("notPdf", { f: ref.name })); continue; }
    await openOne(ref);
  }
}

/** Word / Excel / PowerPoint file: the installed Microsoft Office turns it into a PDF in the background; it opens as a new, unsaved file. */
async function openOffice(ref) {
  if (!platform.isTauri || !ref.path) { toast(t("officeNeedsApp", { f: ref.name }), 4000); return; }
  toast(t("officeConverting", { f: ref.name }), 600000);
  try {
    const bytes = await platform.convertOffice(ref.path);
    $("toast").classList.remove("show");
    await openOne({ name: ref.name.replace(/\.[^.]+$/, "") + ".pdf" }, { bytes, orgDirty: true });
  } catch (err) {
    const e = String(err?.message || err || "");
    const f = ref.name;
    let msg;
    if (e.startsWith("NO_APP:")) msg = t("officeNoApp", { f, app: e.slice(7) });
    else if (e === "PASSWORD") msg = t("officePassword", { f });
    else if (e === "EMPTY") msg = t("officeEmpty", { f });
    else if (e === "TIMEOUT") msg = t("officeTimeout", { f });
    else if (e === "UNSUPPORTED") msg = t("officeNeedsApp", { f });
    else msg = t("officeFailed", { f, e: e.replace(/^FAILED:/, "") });
    toast(msg, 7000);
  }
}

function askPassword(name, wrong) {
  return new Promise((resolve) => {
    const body = `
      <p style="margin:0 0 12px">${esc(t("passwordText", { f: name }))}</p>
      ${wrong ? `<p style="margin:0 0 12px;color:var(--danger)">${esc(t("passwordWrong"))}</p>` : ""}
      <div class="form-row"><label for="pwIn">${esc(t("password"))}</label><input id="pwIn" type="password" autocomplete="off"></div>`;
    openModal(t("passwordTitle"), body, [
      { label: t("cancel"), cls: "secondary", run: () => { closeModal(); resolve(null); } },
      { label: t("ok"), cls: "primary", run: () => { const v = $("pwIn").value; closeModal(); resolve(v); } },
    ], () => resolve(null));
    const inp = $("pwIn");
    inp.focus();
    inp.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); const v = inp.value; closeModal(); resolve(v); } });
  });
}

async function openOne(ref, o = {}) {
  let bytes = o.bytes;
  if (!bytes) {
    try { bytes = await platform.readBytes(ref); }
    catch (e) { console.error(e); toast(t("openFailed", { f: ref.name })); return; }
  }
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 1024));
  if (!head.includes("%PDF")) { toast(t("notPdf", { f: ref.name })); return; }
  const size = bytes.length;
  let ours = null;
  if (hasOurMarker(bytes) && !isEncrypted(bytes)) {
    try { ours = await extractOurs(bytes); } catch (e) { console.warn(e); toast(t("annotLoadFail")); }
  }
  const baseBytes = ours ? ours.base : bytes;

  // Arabic ligature letters can come out reversed ("في" → "يف"): read a repaired copy, keep the original for saving
  let viewBytes = baseBytes;
  if (settings.fixLigatures !== false) { try { viewBytes = (await repairForReading(baseBytes)) || baseBytes; } catch (e) { console.warn(e); } }
  const task = loadDocument(viewBytes.slice(), async (update, reason) => {
    const pw = await askPassword(ref.name, reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD);
    if (pw === null) task.destroy(); else update(pw);
  });
  let pdf;
  try { pdf = await task.promise; }
  catch (e) {
    if (!(e && /destroy/i.test(String(e.message)))) { console.error(e); toast(t("openFailed", { f: ref.name })); }
    return;
  }

  const tab = { id: ++tabSeq, ref, name: ref.name, size, pdf, meta: null, outline: undefined, search: null, baseBytes, savedBytes: null, readPdf: null, readFor: null };
  tab.view = new DocView($("viewerHost"), pdf, {
    zoom: settings.zoom, view: settings.view, spreadRtl: settings.spreadRtl,
    onPageChange: (n) => { if (tab === active) onPageChanged(n); },
    onZoomChange: () => { if (tab === active) updateZoomUi(); },
    onTextLayer: (p) => onTextLayer(tab, p),
    onOpenLink: (url) => askOpenUrl(url),
    onPage: (p) => { tab.ann.attach(p); tab.edits.attach(p); tab.links?.attach(p); tab.redact?.attach(p); },
  });
  tab.ann = new Annots(tab.view, AUI.hostFor(tab));
  tab.edits = new TextEdits(tab.view, EUI.hostFor(tab));
  tab.view.linkProvider = (n) => tab.links.readLinks(n);
  tab.links = new LinkEdits(tab.view, {
    onChange: () => { renderTabs(); EUI.refreshToolstrip(); },
    onToggle: () => EUI.refreshToolstrip(),
    toast: (m) => toast(m),
    segBoxAt: (num, x, y) => tab.edits.segBoxAt(num, x, y),
  });
  tab.redact = new RedactEdits(tab.view, {
    barHost: $("viewerHost"),
    onChange: () => { tab.lastHist = "redact"; renderTabs(); EUI.refreshToolstrip(); },
    onToggle: () => EUI.refreshToolstrip(),
    toast: (m) => toast(m),
    segBoxAt: (num, x, y) => tab.edits.segBoxAt(num, x, y),
  });
  if (ours) tab.ann.load(ours.items, ours.imgs);
  tab.search = new DocSearch(pdf, (n) => tab.view.modelOf(n));
  tab.view.el.hidden = true;
  if (o.replace) {
    const at = tabs.indexOf(o.replace);
    tab.orgDirty = !!o.orgDirty; tab.mode = o.replace.mode;
    const wasActive = active === o.replace;
    disposeTab(o.replace); o.replace.replacedBy = tab;
    if (at < 0) tabs.push(tab); else tabs.splice(at, 1, tab);
    if (wasActive) active = null;
  } else { if (o.orgDirty) tab.orgDirty = true; tab.mode = mode; tabs.push(tab); }
  await tab.view.init().catch((e) => console.error(e));
  pdf.getMetadata().then((m) => { tab.meta = m; if (tab === active) renderProps(); }).catch(() => {});
  if (!o.bytes) addRecent(ref);
  if (o.replace || o.quiet) { if (!active && o.replace) activateTab(tab); else renderTabs(); return tab; }
  activateTab(tab);
  // a new file opens in the mode you are in now (Read also folds both side panels: a wide, clean page)
  if (mode === "read") { setSideCollapsed(true); setPropsCollapsed(true); }
  else if (mode === "organize") ORG.enter();
  return tab;
}

/** A link in the PDF: only web and mail addresses, and only after the user agrees. */
function askOpenUrl(url) {
  let u;
  try { u = new URL(url); } catch { toast(t("linkBlocked")); return; }
  if (!["http:", "https:", "mailto:"].includes(u.protocol)) { toast(t("linkBlocked")); return; }
  const site = u.protocol === "mailto:" ? "" : u.hostname.toLowerCase();
  if (site && (settings.trustedSites || []).includes(site)) { platform.openUrl(url); return; }
  openModal(t("linkAskTitle"), `<p>${esc(t("linkAskBody"))}</p><p dir="ltr" style="overflow-wrap:anywhere;background:var(--bg-2, rgba(0,0,0,.05));padding:8px;border-radius:6px;font-size:13px">${esc(url)}</p>${site ? `<label style="display:flex;gap:6px;align-items:center;font-size:13px"><input type="checkbox" id="linkTrust"><span>${esc(t("linkTrust", { s: site }))}</span></label>` : ""}`, [
    { label: t("linkOpen"), cls: "primary", run: () => {
      if (site && $("linkTrust")?.checked) { settings.trustedSites = [...new Set([...(settings.trustedSites || []), site])]; saveSettings(); }
      closeModal(); platform.openUrl(url);
    } },
    { label: t("cancel"), cls: "secondary", run: () => closeModal() },
  ]);
}

function addRecent(ref) {
  if (!platform.canReopen(ref)) return;
  settings.recent = [{ name: ref.name, path: ref.path }, ...settings.recent.filter((r) => r.path.toLowerCase() !== ref.path.toLowerCase())].slice(0, 10);
  saveSettings();
  renderRecent();
}
function renderRecent() {
  const list = settings.recent || [];
  $("recentWrap").hidden = !list.length || !platform.isTauri;
  $("recentList").innerHTML = list.map((r, i) => `
    <div class="recent-item" data-i="${i}">
      ${icon("page")}
      <button class="ri-text" style="border:none;background:none;text-align:start;padding:0" data-open="${i}">
        <div class="ri-name">${esc(r.name)}</div><div class="ri-path">${esc(r.path)}</div>
      </button>
      <button class="icon-btn small ri-del" data-del="${i}" title="${esc(t("removeRecent"))}" aria-label="${esc(t("removeRecent"))}">${icon("close")}</button>
    </div>`).join("");
}
$("recentList").addEventListener("click", (e) => {
  const del = e.target.closest("[data-del]");
  if (del) { settings.recent.splice(+del.dataset.del, 1); saveSettings(); renderRecent(); return; }
  const op = e.target.closest("[data-open]");
  if (op) { const r = settings.recent[+op.dataset.open]; openRefs([{ name: r.name, path: r.path }]); }
});

// ===================================================================== tabs
let homeOpen = false;   // the "Home" tab (the welcome screen) sits first in the tab bar once opened
const hasPendingEdits = (x) => !!(x.ann?.dirty || x.edits?.dirty || x.links?.dirty || x.redact?.dirty);
const isDirtyTab = (x) => hasPendingEdits(x) || !!x.orgDirty || ORG.dirtyTab(x);
function renderTabs() {
  platform.setDirty(tabs.some(isDirtyTab));
  $("brand").classList.toggle("active", !active);
  $("tabs").innerHTML = tabs.map((x) => `
    <div class="tab${x === active ? " active" : ""}" role="tab" aria-selected="${x === active}" data-id="${x.id}" title="${esc(x.ref.path || x.name)}">
      <span class="tab-name">${isDirtyTab(x) ? "• " : ""}${esc(x.name)}</span>
      <button class="tab-close" data-close="${x.id}" aria-label="${esc(t("closeTab"))}" title="${esc(t("closeTab"))}">${icon("close")}</button>
    </div>`).join("");
}
$("tabs").addEventListener("click", (e) => {
  const c = e.target.closest("[data-close]");
  if (c) { closeTab(tabs.find((x) => x.id === +c.dataset.close)); return; }
  const tb = e.target.closest(".tab");
  if (tb) switchTab(tabs.find((x) => x.id === +tb.dataset.id));
});
$("tabs").addEventListener("auxclick", (e) => {
  const tb = e.target.closest(".tab");
  if (tb && e.button === 1) closeTab(tabs.find((x) => x.id === +tb.dataset.id));
});

/** Go to another file: it comes back in the mode it was last used in (read, annotate, edit or organize); a new file takes the mode you are in. */
function switchTab(tab) {
  if (!tab || tab === active) return;
  activateTab(tab);
  const m = tab.mode || "read";
  if (m !== mode) setMode(m); else if (mode === "organize") ORG.enter();
}

/** Read mode shows the saved file (once there is one); Edit and Annotate work on the original with the pending changes. */
async function syncDoc(tab) {
  if (!tab) return;
  const want = mode === "read" && tab.savedBytes ? await readPdfOf(tab) : tab.pdf;
  if (want && tab === active || want === tab.pdf) tab.view.swapDocument(want || tab.pdf);
}
async function readPdfOf(tab) {
  if (tab.readPdf && tab.readFor === tab.savedBytes) return tab.readPdf;
  const bytes = tab.savedBytes;
  const mine = (() => { try { return hasOurMarker(bytes) && !isEncrypted(bytes); } catch { return false; } })();
  let view = bytes;
  if (mine) { try { view = (await extractOurs(bytes)).base; } catch (e) { console.warn(e); } }   // our own comments are drawn by the comment layer
  if (settings.fixLigatures !== false) { try { view = (await repairForReading(view)) || view; } catch (e) { console.warn(e); } }
  let pdf;
  try { pdf = await loadDocument(view.slice()).promise; } catch (e) { console.warn(e); return null; }
  if (tab.readPdf) { try { tab.readPdf.destroy(); } catch { /* ignore */ } }
  tab.readPdf = pdf; tab.readFor = bytes;
  return pdf;
}

function activateTab(tab) {
  if (!tab) return;
  if (active && active !== tab) { FB.hide(); active.redact?.setActive(false); active.links?.setActive(false); }
  active = tab;
  for (const x of tabs) x.view.el.hidden = x !== tab;
  tab.view.show(true);
  if (mode === "organize" || mode === "tools") applyOrgView();
  for (const x of tabs) x.redact?.setShown(PAGE_MODES.has(mode) && x === tab);
  syncDoc(tab);
  tab.ann.setActive(mode === "annotate");
  tab.edits.setActive(mode === "edit");
  $("welcome").hidden = true;
  renderTabs();
  buildThumbs(tab);
  renderOutline(tab);
  $("searchInput").value = tab.search.query || "";
  renderSearchResults();
  renderProps();
  AUI.renderComments();
  if (mode === "annotate" || mode === "edit") updateToolstrip();
  updateStatus();
  updateZoomUi();
  updateTitle();
  tab.view.el.focus({ preventScroll: true });
}

/** Free everything a tab holds (does not touch the tabs array). */
function disposeTab(tab, keepPdf) {
  tab.ann?.destroy();
  tab.edits?.destroy();
  tab.search.cancel();
  tab.thumbsEl?.remove();
  tab.thumbIo?.disconnect();
  tab.view.destroy();
  if (!keepPdf) { try { tab.pdf.destroy(); } catch { /* ignore */ } }
  try { tab.readPdf?.destroy(); } catch { /* ignore */ }
}

function closeTab(tab, force) {
  if (!tab) return;
  if (!force && isDirtyTab(tab)) {
    openModal(t("unsaved"), esc(t("closeUnsaved", { f: tab.name })), [
      { label: t("closeSave"), cls: "primary", run: async () => {
        closeModal();
        const ok = await saveTab(tab, {});
        let x = tab; while (x.replacedBy) x = x.replacedBy;
        if (ok === true && !x.closed) closeTab(x, true);
      } },
      { label: t("closeNoSave"), run: () => { closeModal(); closeTab(tab, true); } },
      { label: t("cancel"), cls: "secondary", run: () => closeModal() },
    ]);
    return;
  }
  const i = tabs.indexOf(tab);
  const keepPdf = ORG.tabClosed(tab);
  disposeTab(tab, keepPdf);
  tab.closed = true;
  tabs.splice(i, 1);
  if (active === tab) {
    active = null;
    const next = tabs[i] || tabs[i - 1];
    if (next) { activateTab(next); if (mode !== "organize" && mode !== "tools" && (next.mode || "read") !== mode) setMode(next.mode || "read"); }
    else showWelcome();
  } else renderTabs();
}

/** Open the Home tab (once) at the start of the tab bar, or just switch to it if it is already open. Files stay open. */
function goHome() {
  homeOpen = true;
  $("orgView").hidden = true; $("toolsView").hidden = true;
  if (!active) { renderTabs(); $("welcome").hidden = false; return; }
  for (const x of tabs) x.view.el.hidden = true;
  active = null;
  showWelcome();
}
function closeHome() {
  homeOpen = false;
  if (active) { renderTabs(); return; }
  if (tabs.length) activateTab(tabs[0]); else showWelcome();
}

function showWelcome() {
  $("orgView").hidden = true; $("toolsView").hidden = true;
  $("welcome").hidden = false;
  renderTabs();
  $("sidePageCount").textContent = "";
  $("outline").innerHTML = "";
  $("searchResults").innerHTML = "";
  $("searchSummary").textContent = "";
  renderProps();
  updateStatus();
  updateTitle();
}

function updateTitle() {
  const app = `${APP.name} v${APP.version}`;
  platform.setWindowTitle(active ? `${active.name} — ${app}` : app);
}

// ===================================================================== thumbnails
function buildThumbs(tab) {
  const host = $("thumbs");
  for (const x of tabs) if (x.thumbsEl) x.thumbsEl.hidden = x !== tab;
  $("sidePageCount").textContent = "· " + tab.pdf.numPages;
  if (tab.thumbsEl) { markThumb(tab); return; }
  const wrap = document.createElement("div");
  wrap.style.cssText = "display:flex;flex-direction:column;align-items:center;gap:14px";
  const W = 110;
  tab.thumbs = [];
  tab.thumbIo = new IntersectionObserver((entries) => {
    for (const en of entries) if (en.isIntersecting) renderThumb(tab, +en.target.dataset.page);
  }, { root: host, rootMargin: "400px 0px" });
  tab.view.pages.forEach((p) => {
    const b = document.createElement("button");
    b.className = "thumb";
    b.dataset.page = p.num;
    const h = Math.round(W * p.baseH / p.baseW);
    b.innerHTML = `<div class="thumb-img" style="width:${W}px;height:${h}px"></div><div class="thumb-num">${p.num}</div>`;
    b.addEventListener("click", () => tab.view.goTo(p.num));
    wrap.append(b);
    tab.thumbs.push({ el: b, done: false });
    tab.thumbIo.observe(b);
  });
  host.append(wrap);
  tab.thumbsEl = wrap;
  markThumb(tab);
}

async function renderThumb(tab, num) {
  const th = tab.thumbs[num - 1];
  if (!th || th.done) return;
  th.done = true;
  try {
    const page = await tab.pdf.getPage(num);
    const box = th.el.querySelector(".thumb-img");
    const vp1 = page.getViewport({ scale: 1 });
    const W = 110, dpr = Math.min(2, window.devicePixelRatio || 1);
    const scale = (W * dpr) / vp1.width;
    const vp = page.getViewport({ scale });
    box.style.height = Math.round(W * vp1.height / vp1.width) + "px";
    const c = document.createElement("canvas");
    c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
    await page.render({ canvasContext: c.getContext("2d", { alpha: false }), viewport: vp }).promise;
    box.append(c);
  } catch { th.done = false; }
}

function markThumb(tab) {
  if (!tab.thumbs) return;
  const cur = tab.view.current;
  tab.thumbs.forEach((th, i) => th.el.classList.toggle("active", i + 1 === cur));
  const el = tab.thumbs[cur - 1]?.el;
  if (el && !$("sidebar").classList.contains("collapsed")) {
    const host = $("thumbs");
    const r = el.getBoundingClientRect(), hr = host.getBoundingClientRect();
    if (r.top < hr.top || r.bottom > hr.bottom) el.scrollIntoView({ block: "nearest" });
  }
}

// ===================================================================== outline
async function renderOutline(tab, force) {
  if (tab !== active) return;
  const host = $("outline");
  if (tab.outline === undefined) {
    host.innerHTML = `<div class="empty-note">${esc(t("loading"))}</div>`;
    try { tab.outline = await tab.pdf.getOutline(); } catch { tab.outline = null; }
    if (tab !== active) return;
  } else if (!force && host.dataset.tab === String(tab.id)) return;
  host.dataset.tab = tab.id;
  if (!tab.outline || !tab.outline.length) { host.innerHTML = `<div class="empty-note">${esc(t("noOutline"))}</div>`; return; }
  const build = (items, depth) => items.map((it, i) => {
    const kids = it.items && it.items.length;
    const open = depth === 0;
    const style = (it.bold ? "font-weight:600;" : "") + (it.italic ? "font-style:italic;" : "");
    return `<div class="outline-node">
      <div class="outline-item">
        ${kids ? `<button class="outline-toggle${open ? "" : " closed"}" aria-expanded="${open}">${icon("down")}</button>` : `<span style="width:22px;flex:none"></span>`}
        <button class="outline-link" style="${style}" data-path="${depth}:${i}">${esc(it.title)}</button>
      </div>
      ${kids ? `<div class="outline-children"${open ? "" : " hidden"}>${build(it.items, depth + 1)}</div>` : ""}
    </div>`;
  }).join("");
  host.innerHTML = build(tab.outline, 0);
  // map each link button back to its item
  const flat = [];
  const walk = (items) => items.forEach((it) => { flat.push(it); if (it.items) walk(it.items); });
  walk(tab.outline);
  host.querySelectorAll(".outline-link").forEach((b, i) => { b._item = flat[i]; });
}
$("outline").addEventListener("click", (e) => {
  const tg = e.target.closest(".outline-toggle");
  if (tg) {
    const kids = tg.closest(".outline-node").querySelector(":scope > .outline-children");
    const open = kids.hidden;
    kids.hidden = !open; tg.classList.toggle("closed", !open); tg.setAttribute("aria-expanded", open);
    return;
  }
  const ln = e.target.closest(".outline-link");
  if (ln && ln._item && active) {
    if (ln._item.dest) active.view.goToDest(ln._item.dest);
    else if (ln._item.url) toast(ln._item.url);
  }
});

// ===================================================================== search
let searchTimer = 0;
$("searchInput").addEventListener("input", () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 300); });
$("searchInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); clearTimeout(searchTimer); if (active && active.search.query !== $("searchInput").value) runSearch(); else stepResult(e.shiftKey ? -1 : 1); }
});
$("searchLoose").addEventListener("change", runSearch);
$("searchNext").addEventListener("click", () => stepResult(1));
$("searchPrev").addEventListener("click", () => stepResult(-1));

async function runSearch() {
  if (!active) return;
  const tab = active;
  const q = $("searchInput").value.trim();
  const res = await tab.search.run(q, $("searchLoose").checked, (p) => {
    if (tab === active) $("searchSummary").textContent = p < 1 ? t("searching", { p: Math.round(p * 100) }) : "";
  });
  if (res === null || tab !== active) return;
  if (res.length) tab.search.index = Math.max(0, res.findIndex((r) => r.page >= tab.view.current));
  renderSearchResults();
  refreshHighlights(tab);
  if (res.length) focusResult(tab, true);
}

function renderSearchResults() {
  const host = $("searchResults");
  if (!active || !active.search.query) { host.innerHTML = ""; $("searchSummary").textContent = ""; return; }
  const s = active.search, res = s.results;
  $("searchSummary").textContent = res.length ? `${s.index + 1} / ${t("searchCount", { n: res.length })}` : t("searchNone");
  const MAX = 500;
  host.innerHTML = res.slice(0, MAX).map((r, i) => {
    const sn = s.snippet(r);
    return `<button class="result${i === s.index ? " current" : ""}" data-i="${i}" dir="auto">
      <span class="result-page">${esc(t("page"))} ${r.page}</span>${esc(sn.before)}<mark>${esc(sn.match)}</mark>${esc(sn.after)}</button>`;
  }).join("");
}
$("searchResults").addEventListener("click", (e) => {
  const b = e.target.closest(".result");
  if (!b || !active) return;
  active.search.index = +b.dataset.i;
  focusResult(active, false);
});

function stepResult(d) {
  if (!active || !active.search.results.length) return;
  const s = active.search;
  s.index = (s.index + d + s.results.length) % s.results.length;
  focusResult(active, false);
}

function focusResult(tab, fromRun) {
  const s = tab.search, r = s.results[s.index];
  if (!r) return;
  $("searchResults").querySelectorAll(".result").forEach((b) => b.classList.toggle("current", +b.dataset.i === s.index));
  $("searchResults").querySelector(".result.current")?.scrollIntoView({ block: "nearest" });
  $("searchSummary").textContent = `${s.index + 1} / ${t("searchCount", { n: s.results.length })}`;
  tab.pendingScroll = true;
  if (tab.view.current !== r.page || fromRun) tab.view.goTo(r.page);
  refreshHighlights(tab);
}

function refreshHighlights(tab) {
  tab.view.pages.forEach((p) => { if (p.textDiv) onTextLayer(tab, p); });
}

function onTextLayer(tab, p) {
  if (tab.redact && tab.view.pdf === tab.pdf) tab.redact.maskPage(p.num);   // hidden areas: their text leaves the program
  if (!tab.search) return;
  const marks = tab.search.highlight(p);
  if (marks.length && tab.pendingScroll) {
    tab.pendingScroll = false;
    marks[0].scrollIntoView({ block: "center", inline: "nearest" });
  }
}

// ===================================================================== properties panel
function renderProps() {
  if (mode === "annotate") { AUI.renderProps(); return; }
  if (mode === "edit") { EUI.renderProps(); return; }
  if (mode === "tools") { TL.renderSide($("propsBody")); return; }
  const body = $("propsBody");
  if (!active) { body.innerHTML = `<div class="empty-note">${esc(t("noDoc"))}</div>`; return; }
  const tab = active;
  const info = tab.meta?.info || {};
  const row = (k, v, ltr) => v ? `<div class="prop-row"><span class="k">${esc(t(k))}</span><span class="v"${ltr ? ' dir="ltr"' : ' dir="auto"'}>${esc(v)}</span></div>` : "";
  body.innerHTML = `
    <div class="prop-group"><h3>${esc(t("fileInfo"))}</h3>
      ${row("fileName", tab.name)}
      ${row("filePath", tab.ref.path, true)}
      ${row("fileSize", fmtBytes(tab.size), true)}
      ${row("pageCount", String(tab.pdf.numPages))}
      ${row("pdfVersion", info.PDFFormatVersion, true)}
    </div>
    <div class="prop-group"><h3>${esc(t("docInfo"))}</h3>
      ${row("title", info.Title)}${row("author", info.Author)}${row("subject", info.Subject)}${row("keywords", info.Keywords)}
      ${row("creator", info.Creator)}${row("producer", info.Producer)}
      ${row("created", info.CreationDate ? fmtDate(info.CreationDate) : "")}${row("modified", info.ModDate ? fmtDate(info.ModDate) : "")}
    </div>
    <div class="prop-group" id="pageProps"><h3>${esc(t("pageInfo"))}</h3></div>`;
  renderPageProps();
}

async function renderPageProps() {
  const tab = active; if (!tab) return;
  const num = tab.view.current;
  const host = $("pageProps"); if (!host) return;
  try {
    const page = await tab.pdf.getPage(num);
    const vp = page.getViewport({ scale: 1 });
    const wmm = vp.width * 25.4 / 72, hmm = vp.height * 25.4 / 72;
    const tc = await page.getTextContent();
    if (tab !== active || tab.view.current !== num) return;
    const hasText = tc.items.some((it) => it.str && it.str.trim());
    const pn = paperName(wmm, hmm);
    host.innerHTML = `<h3>${esc(t("pageInfo"))} — ${num}</h3>
      <div class="prop-row"><span class="k">${esc(t("pageSize"))}</span><span class="v" dir="ltr">${pn ? pn + " · " : ""}${wmm.toFixed(0)} × ${hmm.toFixed(0)} mm</span></div>
      <div class="prop-row"><span class="k">${esc(t("orientation"))}</span><span class="v">${esc(t(vp.width > vp.height ? "landscape" : "portrait"))}</span></div>
      <div class="prop-row"><span class="k">${esc(t("textLayerInfo"))}</span><span class="v">${esc(t(hasText ? "hasText" : "noText"))}</span></div>`;
  } catch { /* ignore */ }
}

// ===================================================================== status bar / zoom
function onPageChanged() {
  updateStatus();
  markThumb(active);
  clearTimeout(onPageChanged.tm);
  onPageChanged.tm = setTimeout(renderPageProps, 150);
}
function updateStatus() {
  const has = !!active;
  $("sbPage").value = has ? active.view.current : "–";
  $("sbCount").textContent = has ? active.pdf.numPages : "–";
  ["sbPrev", "sbNext", "sbRotate", "sbZoomIn", "sbZoomOut", "sbPage", "sbZoom"].forEach((id) => { $(id).disabled = !has; });
  $("viewModes").querySelectorAll("button").forEach((b) => { b.disabled = !has; b.classList.toggle("active", has ? b.dataset.view === active.view.view : b.dataset.view === settings.view); });
}
function updateZoomUi() {
  if (!active) return;
  const v = active.view, sel = $("sbZoom");
  const custom = sel.querySelector('option[value="custom"]');
  if (typeof v.zoomMode === "string") { sel.value = v.zoomMode; custom.hidden = true; }
  else {
    const match = [...sel.options].find((o) => o.value !== "custom" && !o.value.startsWith("fit") && Math.abs(+o.value - v.scale) < 0.001);
    if (match) { sel.value = match.value; custom.hidden = true; }
    else { custom.hidden = false; custom.textContent = Math.round(v.scale * 100) + "%"; sel.value = "custom"; }
  }
}
$("sbZoom").addEventListener("change", (e) => {
  if (!active) return;
  const v = e.target.value;
  if (v === "custom") return;
  active.view.setZoom(v.startsWith("fit") ? v : +v);
});
$("sbZoomIn").addEventListener("click", () => run("zoomIn"));
$("sbZoomOut").addEventListener("click", () => run("zoomOut"));
$("sbPrev").addEventListener("click", () => run("prevPage"));
$("sbNext").addEventListener("click", () => run("nextPage"));
$("sbRotate").addEventListener("click", () => run("rotateView"));
$("sbPage").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && active) {
    const n = parseInt(e.target.value.replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d)), 10);
    if (n) active.view.goTo(n);
    active.view.el.focus({ preventScroll: true });
  }
});
$("sbPage").addEventListener("focus", (e) => e.target.select());
$("viewModes").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-view]");
  if (b) run("view" + b.dataset.view[0].toUpperCase() + b.dataset.view.slice(1));
});

// ===================================================================== modes
let FBar = null;
const FB = { show: () => (FBar ||= mkFindBar()).show(), hide: () => FBar && FBar.hide(), relabel: () => FBar && FBar.relabel() };
function mkFindBar() { return initFindBar({ host: $("viewerHost"), getTab: () => active, isEdit: () => mode === "edit", toast: (m) => toast(m), goToPage: (n) => active?.view.goTo(n) }); }
function setMode(m) {
  setModeNow(m);
}
function applyOrgView() {
  const org = mode === "organize", tl = mode === "tools";
  $("orgView").hidden = !org;
  $("toolsView").hidden = !tl;
  if (org || tl) { for (const x of tabs) x.view.el.hidden = true; $("welcome").hidden = true; }
  else if (active) { for (const x of tabs) x.view.el.hidden = x !== active; }
}
function setModeNow(m) {
  const prev = mode;
  if (active) active.mode = m;
  if (prev === "organize" && m !== "organize") ORG.leave();
  if (m !== "edit") { FB.hide(); for (const x of tabs) { x.links?.setActive(false); x.redact?.setActive(false); } }
  mode = m;
  // both side panels were opened for the previous mode's tools: a new mode starts with them closed (its own tools reopen the properties)
  if (m !== prev) { setSideCollapsed(true); setPropsCollapsed(m !== "tools"); }   // the tools mode needs the panel (preview and operations)
  applyPropsW();
  for (const x of tabs) x.redact?.setShown(PAGE_MODES.has(m) && x === active);
  if (m !== "edit" && active?.links?.dirty) active.view.refreshLinks();
  syncDoc(active);
  for (const x of tabs) { x.ann.setActive(m === "annotate" && x === active); if (m !== "annotate") x.ann.setTool("select"); x.edits.setActive(m === "edit" && x === active); }
  document.querySelectorAll(".modes button").forEach((b) => b.classList.toggle("active", b.dataset.mode === m));
  applyOrgView();
  if (m === "organize" && prev !== "organize") { FB.hide(); ORG.enter(); }
  if (m === "tools") { FB.hide(); TL.enter(); }
  updateToolstrip();
  renderProps();
}
function updateToolstrip() {
  const ts = $("toolstrip");
  if (mode === "read" || mode === "tools") { ts.hidden = true; ts.innerHTML = ""; return; }
  if (mode === "annotate") { ts.hidden = false; AUI.renderToolstrip(ts); return; }
  if (mode === "edit") { ts.hidden = false; EUI.renderToolstrip(ts); return; }
  if (mode === "organize") { ts.hidden = false; ORG.renderToolstrip(ts); return; }
  ts.hidden = false;
  ts.innerHTML = `<span class="notice">${icon(mode === "annotate" ? "highlight" : mode === "edit" ? "edit" : "grid")}<b>${esc(t("modeSoonTitle"))}</b> ${esc(t("modeSoon"))}</span>`;
}
document.querySelector(".modes").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-mode]");
  if (b) setMode(b.dataset.mode);
});

// ===================================================================== sidebar & properties toggles
function setSidePanel(name) {
  settings.sidePanel = name;
  document.querySelectorAll(".rail-btn[data-panel]").forEach((b) => b.classList.toggle("active", b.dataset.panel === name));
  document.querySelectorAll(".side-panel").forEach((s) => { s.hidden = s.dataset.panel !== name; });
  saveSettings();
}
function setSideCollapsed(v) {
  settings.sideCollapsed = v;
  $("sidebar").classList.toggle("collapsed", v);
  saveSettings();
}
document.querySelector(".side-rail").addEventListener("click", (e) => {
  const b = e.target.closest(".rail-btn[data-panel]");
  if (!b) return;
  if (b.dataset.panel === settings.sidePanel && !settings.sideCollapsed) setSideCollapsed(true);
  else { setSideCollapsed(false); setSidePanel(b.dataset.panel); }
  if (b.dataset.panel === "search" && !settings.sideCollapsed) $("searchInput").focus();
  if (b.dataset.panel === "thumbs" && active) markThumb(active);
});
$("btnSideCollapse").addEventListener("click", () => setSideCollapsed(!settings.sideCollapsed));
// the width of the properties panel: dragged from its inner edge, double-click puts it back to the default of the mode
const propsKey = () => (mode === "tools" ? "tools" : "std");
const propsDefW = () => (mode === "tools" ? 340 : 280);
function applyPropsW() { const w = settings.propsW && settings.propsW[propsKey()]; $("props").style.flexBasis = (w || propsDefW()) + "px"; }
(() => {
  const grip = $("propsGrip"); let drag = null;
  const widthAt = (x) => { const r = $("props").getBoundingClientRect(), rtl = getComputedStyle(document.documentElement).direction === "rtl"; return rtl ? x - r.left : r.right - x; };
  grip.addEventListener("pointerdown", (e) => { if (e.button !== 0) return; drag = e.pointerId; grip.setPointerCapture(e.pointerId); document.body.classList.add("props-sizing"); e.preventDefault(); });
  grip.addEventListener("pointermove", (e) => {
    if (drag !== e.pointerId) return;
    const max = Math.max(300, Math.min(760, Math.round($("props").parentElement.clientWidth * 0.6)));
    const w = Math.max(240, Math.min(max, Math.round(widthAt(e.clientX))));
    (settings.propsW ||= {})[propsKey()] = w; applyPropsW();
  });
  const end = (e) => { if (drag !== e.pointerId) return; drag = null; document.body.classList.remove("props-sizing"); saveSettings(); };
  grip.addEventListener("pointerup", end); grip.addEventListener("pointercancel", end);
  grip.addEventListener("dblclick", () => { if (settings.propsW) delete settings.propsW[propsKey()]; applyPropsW(); saveSettings(); });
})();
function setPropsCollapsed(v) {
  settings.propsCollapsed = v;
  $("props").classList.toggle("collapsed", v);
  $("propsExpand").hidden = !v;
  saveSettings();
}
$("btnPropsCollapse").addEventListener("click", () => setPropsCollapsed(true));
$("propsExpand").addEventListener("click", () => setPropsCollapsed(false));

// ===================================================================== commands
const COMMANDS = {
  open: openDialog,
  closeTab: () => active && closeTab(active),
  goHome: () => goHome(),
  nextTab: () => { if (tabs.length > 1) switchTab(tabs[(tabs.indexOf(active) + 1) % tabs.length]); },
  prevTab: () => { if (tabs.length > 1) switchTab(tabs[(tabs.indexOf(active) - 1 + tabs.length) % tabs.length]); },
  find: () => { setSideCollapsed(false); setSidePanel("search"); $("searchInput").focus(); $("searchInput").select(); },
  palette: () => openPalette(),
  zoomIn: () => active?.view.zoomBy(1.25),
  zoomOut: () => active?.view.zoomBy(0.8),
  fitWidth: () => active?.view.setZoom("fit-width"),
  fitPage: () => active?.view.setZoom("fit-page"),
  actualSize: () => active?.view.setZoom(1),
  nextPage: () => active?.view.next(),
  prevPage: () => active?.view.prev(),
  firstPage: () => active?.view.goTo(1),
  lastPage: () => active?.view.goTo(active.pdf.numPages),
  rotateView: () => active?.view.rotate(),
  viewSingle: () => setView("single"),
  viewContinuous: () => setView("continuous"),
  viewSpread: () => setView("spread"),
  toggleSidebar: () => setSideCollapsed(!settings.sideCollapsed),
  toggleProps: () => setPropsCollapsed(!settings.propsCollapsed),
  focusMode: () => toggleFocus(),
  toggleTheme: () => {
    const cur = document.documentElement.dataset.theme;
    settings.theme = cur === "dark" ? "light" : "dark"; saveSettings(); applyTheme();
  },
  switchLanguage: () => { settings.lang = settings.lang === "ar" ? "en" : "ar"; saveSettings(); applyLanguage(); },
  settings: () => openSettings(),
  about: () => openAbout(),
  findReplace: () => { if (active && mode === "edit") FB.show(); },
  toolAddText: () => { if (active && mode === "edit") { FB.hide(); active.edits.toggleAdding(); } },
  toolLink: () => { if (active && mode === "edit") { FB.hide(); active.redact.setActive(false); active.links.setActive(!active.links.active); } },
  toolRedact: () => { if (active && mode === "edit") { FB.hide(); active.links.setActive(false); active.redact.setActive(!active.redact.active); } },
  toolAddImage: () => { if (active && mode === "edit") { FB.hide(); EUI.pickImageFor(active, false); } },
  imgRotL: () => (mode === "organize" ? ORG.cmd("rotL") : active?.edits.rotateImage(-1)), imgRotR: () => (mode === "organize" ? ORG.cmd("rotR") : active?.edits.rotateImage(1)),
  orgCut: () => ORG.cmd("cut"), orgCopy: () => ORG.cmd("copy"), orgPaste: () => ORG.cmd("paste"), orgSelectAll: () => ORG.cmd("all"), orgBlank: () => ORG.cmd("blank"), orgAddFile: () => ORG.cmd("addFile"),
  orgSecUp: () => ORG.cmd("secUp"), orgSecDown: () => ORG.cmd("secDown"), orgMerge: () => ORG.cmd("merge"), orgViewToggle: () => ORG.cmd("view"), orgCutTool: () => ORG.cmd("cutTool"), orgSplit: () => ORG.cmd("split"),
  imgFlipH: () => active?.edits.flipImage("h"), imgFlipV: () => active?.edits.flipImage("v"), imgCrop: () => active?.edits.toggleCrop(),
  ...Object.fromEntries(Object.entries(AUI.TOOL_CMD).map(([tool, id]) => [id, () => toolCmd(tool)])),
  undo: () => (mode === "organize" ? ORG.undo() : mode === "edit" ? histStep(active, "undo") : active?.ann.undo()), redo: () => (mode === "organize" ? ORG.redo() : mode === "edit" ? histStep(active, "redo") : active?.ann.redo()),
  save: () => saveTab(active, {}), print: () => printTab(active), saveAs: () => saveTab(active, { as: true }), saveFlat: () => saveTab(active, { flat: true }),
  deleteSel: () => (mode === "organize" ? ORG.cmd("delete") : mode === "edit" ? active?.edits.removeSelected() : active?.ann.removeSelected()),
  duplicateSel: () => (mode === "organize" ? ORG.cmd("dup") : mode === "edit" ? active?.edits.duplicateSelected() : active?.ann.selected && active.ann.duplicate(active.ann.sel)),
  modeRead: () => setMode("read"), modeAnnotate: () => setMode("annotate"), modeEdit: () => setMode("edit"), modeOrganize: () => setMode("organize"), modeTools: () => setMode("tools"),
};
const ORG_ONLY = new Set(["orgCut", "orgCopy", "orgPaste", "orgSelectAll", "orgBlank", "orgAddFile", "orgSecUp", "orgSecDown", "orgMerge", "orgViewToggle", "orgCutTool", "orgSplit"]);
const EDIT_ONLY = new Set(["toolLink", "toolRedact", "findReplace", "toolAddText", "toolAddImage", "imgRotL", "imgRotR", "imgFlipH", "imgFlipV", "imgCrop"]);
const ANNOT_ONLY = new Set([...Object.values(AUI.TOOL_CMD), "undo", "redo", "deleteSel", "duplicateSel"]);
const NATIVE_IN_FIELD = new Set([...ORG_ONLY, "toolLink", "toolRedact", "findReplace", "toolAddText", "toolAddImage", "imgRotL", "imgRotR", "imgFlipH", "imgFlipV", "imgCrop", ...Object.values(AUI.TOOL_CMD), "undo", "redo", "deleteSel", "duplicateSel"]);
const NEEDS_DOC = new Set(["toolLink", "toolRedact", "findReplace", "toolAddText", "toolAddImage", "imgRotL", "imgRotR", "imgFlipH", "imgFlipV", "imgCrop", "save", "saveAs", "saveFlat", ...ANNOT_ONLY, "closeTab", "zoomIn", "zoomOut", "fitWidth", "fitPage", "actualSize", "nextPage", "prevPage", "firstPage", "lastPage", "rotateView", "find"]);
const CMD_ICON = { open: "folder", find: "search", settings: "settings", rotateView: "rotate", toggleTheme: "sun", switchLanguage: "globe", about: "info", focusMode: "focus", zoomIn: "plus", zoomOut: "minus", toggleSidebar: "sidebar" };

function toolCmd(tool) {
  if (!active) return;
  if (mode !== "annotate") setMode("annotate");
  if (tool === "image") { AUI.pickImage(); return; }
  if (tool === "stamp" || tool === "signature") { AUI.showLibrary(tool); active.ann.setTool(tool, active.ann.toolArg && active.ann.tool === tool ? active.ann.toolArg : null); }
  else active.ann.setTool(tool);
}

/** The file with every pending change of the tab written in (used when pages are rearranged). */
async function flattenBytes(tab) {
  const has = tab.ann.items.length || hasPendingEdits(tab) || tab.redact.count();
  if (!has) return tab.baseBytes;
  let edits = tab.edits.list();
  const redactEdits = tab.redact.count() ? await tab.redact.data() : null;
  if (redactEdits) edits = edits.filter((e) => !redactEdits.marks.some((m) => m.page === e.page && e.x0 < m.x1 && e.x1 > m.x0 && (e.baseline - e.size * 0.3) < m.y1 && (e.baseline + e.size) > m.y0));
  return buildPdf(tab.baseBytes, tab.ann.items, tab.ann.imgs, { flattenAll: false, edits, imageEdits: tab.edits.imageEdits(), linkEdits: tab.links.changes(), redactEdits });
}

async function saveTab(tab, { as = false, flat = false } = {}) {
  if (!tab) return;
  if (ORG.hasChanges()) { await ORG.commit(); }     // page changes are applied first (they may replace this tab)
  while (tab.replacedBy) tab = tab.replacedBy;
  if (tab.closed) return true;
  if (isEncrypted(tab.baseBytes)) { toast(t("saveEncrypted")); return; }
  if (!flat && !as && !tab.ann.dirty && !tab.edits.dirty && !tab.links.dirty && !tab.redact.dirty && !tab.orgDirty && tab.ref.path) { toast(t("nothingChanged")); return; }
  try {
    const base = tab.name.replace(/\.pdf$/i, "");
    let path = null;
    if (!flat && !as && tab.ref.path) path = tab.ref.path;
    else {
      path = await platform.savePdfDialog(flat ? (tab.ref.path || tab.name) : tab.name);
      if (!path) return false;
    }
    let edits = tab.edits.list();
    const redactEdits = tab.redact.count() && !flat ? await tab.redact.data() : null;
    let droppedEdits = 0;
    if (redactEdits) {     // text written inside a hidden area must not survive: such edits are not written (the area wins)
      const inside = (e) => redactEdits.marks.some((m) => m.page === e.page && e.x0 < m.x1 && e.x1 > m.x0 && (e.baseline - e.size * 0.3) < m.y1 && (e.baseline + e.size) > m.y0);
      const keep = edits.filter((e) => !inside(e)); droppedEdits = edits.length - keep.length; edits = keep;
    }
    const out = await buildPdf(tab.baseBytes, tab.ann.items, tab.ann.imgs, { flattenAll: flat, edits, imageEdits: tab.edits.imageEdits(), linkEdits: tab.links.changes(), redactEdits });
    const covered = (out.editReport || []).filter((r) => r.covered).length;
    const fb = (out.editReport && out.editReport.fallbacks) || [];
    const where = await platform.writeBytes(path, out);
    if (flat) { toast(t("flatDone")); return true; }
    tab.ann.dirty = false; tab.edits.dirty = false; tab.links.markSaved(); tab.redact.markSaved(); tab.orgDirty = false;
    if (droppedEdits) setTimeout(() => toast(t("redactEditDropped", { n: droppedEdits })), 600);
    tab.savedBytes = out; syncDoc(tab);                 // Read mode now shows what was saved
    if (tab.redact.pending()) setTimeout(() => toast(t("redPendingWarn", { n: tab.redact.pending() })), 1200);
    if (as && platform.isTauri) {
      tab.ref = { name: where.split(/[\\/]/).pop(), path: where }; tab.name = tab.ref.name; updateTitle();
    }
    renderTabs(); AUI.refreshToolstrip(); EUI.refreshToolstrip();
    toast(t("saved", { f: where.split(/[\\/]/).pop() }));
    if (covered) setTimeout(() => toast(t("editCovered", { n: covered })), 1800);
    if (redactEdits) {
      const rr = out.redactReport || {};
      let left = 0; try { left = await tab.redact.verify(out); } catch (e) { console.warn(e); left = -1; }
      setTimeout(() => toast(left > 0 ? t("redactLeak", { n: left }) : t("redactDone", { t: rr.text || 0, p: rr.pics || 0 }) + (rr.picsLeft ? " " + t("redactPics", { n: rr.picsLeft }) : "") + (left < 0 ? " " + t("redactNoCheck") : "")), 900);
    }
    if (fb.length) setTimeout(() => toast(t("editFontFallback", { f: fb.join("، ") })), covered ? 4200 : 1800);
  } catch (e) { console.error(e); toast(t("saveFailed", { e: e.message || e })); return false; }
  return true;
}

/** The file as it would be saved now (annotations, stamps, edits, hidden areas), for printing. */
async function buildPrintBytes(tab) {
  const clean = !tab.ann.dirty && !tab.edits.dirty && !tab.links.dirty && !tab.redact.dirty && !tab.orgDirty;
  if (clean) return tab.savedBytes || tab.baseBytes;
  let edits = tab.edits.list();
  const redactEdits = tab.redact.count() ? await tab.redact.data() : null;
  if (redactEdits) edits = edits.filter((e) => !redactEdits.marks.some((m) => m.page === e.page && e.x0 < m.x1 && e.x1 > m.x0 && (e.baseline - e.size * 0.3) < m.y1 && (e.baseline + e.size) > m.y0));
  return buildPdf(tab.baseBytes, tab.ann.items, tab.ann.imgs, { flattenAll: false, edits, imageEdits: tab.edits.imageEdits(), linkEdits: tab.links.changes(), redactEdits });
}

/** Printing, the way other PDF programs do it: the Windows print dialog, then the pages go to the printer as vector output (Rust + PDFium).
 *  printer = "" asks in the dialog; a name prints to that printer without asking. Returns true when something was sent. */
async function printTab(tab, printer = "") {
  if (!tab) { toast(t("printNoDoc")); return false; }
  if (!platform.isTauri) { toast(t("printOnlyApp")); return false; }
  try {
    if (ORG.hasChanges()) await ORG.commit();
    while (tab.replacedBy) tab = tab.replacedBy;
    if (isEncrypted(tab.baseBytes)) { toast(t("printEncrypted")); return false; }
    const bytes = await buildPrintBytes(tab);
    const n = await platform.printBegin(bytes, tab.name, tab.view.current, printer);
    if (!n) return false;                         // cancelled in the dialog
    toast(t("printSending", { n }));
    await platform.printRun();
    toast(t("printDone", { n }));
    return true;
  } catch (e) { console.error(e); toast(t("printFailed", { e: e.message || e })); return false; }
}

/** Edit mode keeps two histories (text/pictures and redactions): undo goes to the one that changed last. */
function histStep(tab, what) {
  if (!tab) return;
  const order = tab.lastHist === "redact" ? ["redact", "edits"] : ["edits", "redact"];
  for (const k of order) { if ((k === "redact" ? tab.redact : tab.edits)[what]()) { tab.lastHist = k; return; } }
}

// closing the whole program while something is unsaved: ask first
platform.onCloseRequest(() => {
  const dirty = tabs.filter(isDirtyTab);
  const fresh = ORG.newNames();
  if (!dirty.length && !fresh.length) { platform.quitApp(); return; }
  if (!$("modal").hidden) closeModal();
  openModal(t("quitTitle"), `<p>${esc(t("quitBody", { n: dirty.length + fresh.length }))}</p><ul class="quit-list">${[...dirty.map((x) => x.name), ...fresh].map((n) => `<li dir="auto">${esc(n)}</li>`).join("")}</ul>`, [
    { label: t("saveAllQuit"), cls: "primary", run: async () => {
      closeModal();
      if (ORG.hasChanges()) await ORG.commit();
      for (const x of tabs.filter(isDirtyTab)) { await saveTab(x, {}); }
      if (tabs.some(isDirtyTab)) { toast(t("quitSaveFailed")); return; }   // something did not save: stay open
      platform.quitApp();
    } },
    { label: t("quitNoSave"), run: () => { closeModal(); platform.quitApp(); } },
    { label: t("cancel"), cls: "secondary", run: () => closeModal() },
  ]);
});

function run(id) { const f = COMMANDS[id]; if (f) f(); }

function setView(v) {
  settings.view = v; saveSettings();
  if (active) active.view.setView(v);
  updateStatus();
}

function toggleFocus(force) {
  const on = force ?? !document.body.classList.contains("focus");
  document.body.classList.toggle("focus", on);
  if (on) toast(t("exitFocus"));
}

// ===================================================================== keyboard
const CODE_LABEL = { Equal: "=", Minus: "-", Comma: ",", Period: ".", Slash: "/", Backslash: "\\", BracketLeft: "[", BracketRight: "]", Semicolon: ";", Quote: "'", Backquote: "`",
  PageDown: "PgDn", PageUp: "PgUp", ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→", Escape: "Esc", Space: "Space", Delete: "Del" };
function comboFromEvent(e) {
  let code = e.code;
  if (["ControlLeft", "ControlRight", "ShiftLeft", "ShiftRight", "AltLeft", "AltRight", "MetaLeft", "MetaRight"].includes(code)) return "";
  if (code === "NumpadAdd") code = "Equal";
  if (code === "NumpadSubtract") code = "Minus";
  if (/^Numpad\d$/.test(code)) code = "Digit" + code.slice(6);
  const parts = [];
  if (e.ctrlKey || e.metaKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  parts.push(code);
  return parts.join("+");
}
function comboLabel(c) {
  if (!c) return "";
  return c.split("+").map((p) => p.startsWith("Key") ? p.slice(3) : p.startsWith("Digit") ? p.slice(5) : CODE_LABEL[p] || p).join(" + ");
}

let capturing = null; // shortcut-capture state in settings
document.addEventListener("keydown", (e) => {
  if (capturing) { capturing(e); return; }
  if (!$("modal").hidden) { if (e.key === "Escape") closeModal(true); return; }
  if (!$("palette").hidden) return; // palette handles its own keys
  if (e.key === "Escape" && document.body.classList.contains("focus")) { toggleFocus(false); e.preventDefault(); return; }
  const combo = comboFromEvent(e);
  if (!combo) return;
  if (mode === "edit" && active && !e.target.matches("input, textarea, select, [contenteditable]") && active.edits.hasSelectedNew()) {
    const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.code];
    if (d && !e.ctrlKey && !e.altKey) { const m = e.shiftKey ? 10 : 1; e.preventDefault(); active.edits.nudge(d[0] * m, d[1] * m); return; }
    if (combo === "Enter") { e.preventDefault(); active.edits.editSelected(); return; }
    if (combo === "Escape") { e.preventDefault(); active.edits.deselect(); return; }
  }
  if (mode === "annotate" && active && !e.target.matches("input, textarea, select, [contenteditable]")) {
    const a = active.ann;
    if (combo === "Ctrl+Shift+KeyZ") { e.preventDefault(); a.redo(); return; }
    if (combo === "Escape" || combo === "Escape") { if (a.tool !== "select") a.setTool("select"); else if (a.sel) { a.select(null); } return; }
    const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.code];
    if (step && a.selected) { e.preventDefault(); a.nudge(step[0], step[1]); return; }
    const sstep = { "Shift+ArrowLeft": [-10, 0], "Shift+ArrowRight": [10, 0], "Shift+ArrowUp": [0, -10], "Shift+ArrowDown": [0, 10] }[combo];
    if (sstep && a.selected) { e.preventDefault(); a.nudge(sstep[0], sstep[1]); return; }
  }
  const inField = e.target.matches("input, textarea, select, [contenteditable]");
  if (mode === "organize" && !inField && combo === "Escape") { ORG.cmd("esc"); return; }
  for (const id of Object.keys(DEFAULT_SHORTCUTS)) {
    if (shortcutOf(id) !== combo && !(ALIASES[id] || []).includes(combo)) continue;
    if (inField && (NATIVE_IN_FIELD.has(id) || !/^(Ctrl|Alt)\+|^F\d+$/.test(combo))) return;
    if (ORG_ONLY.has(id) && mode !== "organize") continue;
    if (EDIT_ONLY.has(id) && (mode !== "edit" || !active) && !(mode === "organize" && (id === "imgRotL" || id === "imgRotR"))) continue;
    if (ANNOT_ONLY.has(id) && (mode !== "annotate" || !active) && !((mode === "edit" || mode === "organize") && active && ["undo", "redo", "deleteSel", "duplicateSel"].includes(id))) continue;
    if (NEEDS_DOC.has(id) && !active) return;
    e.preventDefault();
    run(id);
    return;
  }
});
// Ctrl+wheel anywhere should never zoom the whole window
window.addEventListener("wheel", (e) => { if (e.ctrlKey) e.preventDefault(); }, { passive: false });
// stop the webview's own context menu on the interface (keep it in text fields)
document.addEventListener("contextmenu", (e) => { if (!e.target.closest("input, textarea")) e.preventDefault(); });

// ===================================================================== command palette
let palItems = [], palSel = 0;
function openPalette() {
  $("palette").hidden = false;
  const inp = $("paletteInput");
  inp.value = "";
  renderPalette();
  inp.focus();
}
function closePalette() { $("palette").hidden = true; active?.view.el.focus({ preventScroll: true }); }
function renderPalette() {
  const q = $("paletteInput").value.trim().toLowerCase();
  const items = [];
  const digits = q.replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d));
  if (/^\d+$/.test(digits) && active) items.push({ id: "__goto", label: t("goToPageN", { n: digits }), run: () => active.view.goTo(+digits) });
  for (const id of Object.keys(COMMANDS)) {
    if (id === "palette") continue;
    const label = t(id);
    const other = (getLang() === "ar" ? (() => { const s = getLang(); setLang("en"); const v = t(id); setLang(s); return v; })() : "");
    if (q && !label.toLowerCase().includes(q) && !other.toLowerCase().includes(q) && !id.toLowerCase().includes(q)) continue;
    if (NEEDS_DOC.has(id) && !active) continue;
    items.push({ id, label, sc: comboLabel(shortcutOf(id)), run: () => run(id) });
  }
  palItems = items; palSel = 0;
  $("paletteList").innerHTML = items.length ? items.map((it, i) => `
    <button class="pal-item${i === 0 ? " sel" : ""}" data-i="${i}" role="option">
      ${icon(CMD_ICON[it.id] || (it.id === "__goto" ? "page" : "next"))}
      <span class="pal-label">${esc(it.label)}</span>${it.sc ? `<kbd>${esc(it.sc)}</kbd>` : ""}
    </button>`).join("") : `<div class="pal-empty">${esc(t("paletteEmpty"))}</div>`;
}
function palMove(d) {
  if (!palItems.length) return;
  palSel = (palSel + d + palItems.length) % palItems.length;
  $("paletteList").querySelectorAll(".pal-item").forEach((b, i) => b.classList.toggle("sel", i === palSel));
  $("paletteList").querySelector(".pal-item.sel")?.scrollIntoView({ block: "nearest" });
}
function palRun(i) { const it = palItems[i]; closePalette(); if (it) it.run(); }
$("paletteInput").addEventListener("input", renderPalette);
$("paletteInput").addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown") { e.preventDefault(); palMove(1); }
  else if (e.key === "ArrowUp") { e.preventDefault(); palMove(-1); }
  else if (e.key === "Enter") { e.preventDefault(); palRun(palSel); }
  else if (e.key === "Escape" || comboFromEvent(e) === shortcutOf("palette")) { e.preventDefault(); closePalette(); }
});
$("paletteList").addEventListener("click", (e) => { const b = e.target.closest(".pal-item"); if (b) palRun(+b.dataset.i); });
$("palette").addEventListener("mousedown", (e) => { if (e.target === $("palette")) closePalette(); });

// ===================================================================== modal / settings / about
let modalOnClose = null;
function openModal(title, bodyHtml, buttons = [], onClose = null) {
  // a dialog that has its own Cancel / Close button does not also get the X in the title bar
  $("modalClose").hidden = buttons.some((b) => [t("cancel"), t("close"), t("keepOpen")].includes(b.label));
  $("modalTitle").textContent = title;
  $("modalBody").innerHTML = bodyHtml;
  const foot = $("modalFoot");
  foot.innerHTML = "";
  for (const b of buttons) {
    const el = document.createElement("button");
    el.className = b.cls || "secondary";
    el.textContent = b.label;
    el.addEventListener("click", b.run);
    foot.append(el);
  }
  modalOnClose = onClose;
  $("modal").hidden = false;
}
function closeModal(fromUser) {
  $("modal").hidden = true;
  capturing = null;
  const cb = modalOnClose; modalOnClose = null;
  if (fromUser && cb) cb();
}
$("modalClose").addEventListener("click", () => closeModal(true));
$("modal").addEventListener("mousedown", (e) => { if (e.target === $("modal")) closeModal(true); });

// ---- backup: the settings and the stamp / signature library in one file (passwords are never part of it)
async function saveBackup() {
  try {
    const st = { ...settings }; delete st.recent; delete st.annot;
    const data = { app: "PDFStudio", kind: "backup", v: 1, made: new Date().toISOString(), settings: st, fontDirs: FS.fontDirs(), library: loadLib() };
    const path = await platform.saveBackupDialog("PDFStudio-backup.json"); if (!path) return;
    await platform.writeBytes(path, new TextEncoder().encode(JSON.stringify(data)));
    toast(t("bkSaved"));
  } catch (e) { console.warn(e); toast(t("bkSaveFail")); }
}
async function restoreBackup() {
  let text = null;
  try { text = await platform.pickBackupText(); } catch (e) { console.warn(e); }
  if (text == null) return;
  let d = null; try { d = JSON.parse(text); } catch { /* not JSON */ }
  const s = d && d.settings;
  if (!d || d.app !== "PDFStudio" || d.kind !== "backup" || !s || typeof s !== "object" || !d.library || (s.shortcuts && typeof s.shortcuts !== "object")) { toast(t("bkBad")); return; }
  const yes = await new Promise((res) => openModal(t("bkRestore"), `<p>${esc(t("bkConfirm"))}</p>`, [
    { label: t("cancel"), run: () => { closeModal(); res(false); } },
    { label: t("ok"), cls: "primary", run: () => { closeModal(); res(true); } },
  ]));
  if (!yes) { openSettings("general"); return; }
  if (!replaceLib(d.library)) { toast(t("bkLibFail")); openSettings("general"); return; }
  const keep = settings.recent;
  Object.assign(settings, s);
  delete settings.annot; settings.recent = keep;
  if (!settings.shortcuts || typeof settings.shortcuts !== "object") settings.shortcuts = {};
  if (!Array.isArray(settings.trustedSites)) settings.trustedSites = [];
  saveSettings(); applyTheme(); applyLanguage();
  tabs.forEach((x) => x.view.setSpreadRtl(settings.spreadRtl));
  if (Array.isArray(d.fontDirs) && platform.isTauri) { try { await FS.setFontDirs(d.fontDirs.filter((x) => typeof x === "string")); } catch (e) { console.warn(e); } }
  toast(t("bkDone"));
  openSettings("general");
}

function openSettings(tabName = "general") {
  const opt = (v, cur, label) => `<option value="${v}"${String(v) === String(cur) ? " selected" : ""}>${esc(label)}</option>`;
  const general = `
    <div class="form-row"><label for="setLang">${esc(t("language"))}</label>
      <select id="setLang">${opt("ar", settings.lang, "العربية")}${opt("en", settings.lang, "English")}</select></div>
    <div class="form-row"><label for="setTheme">${esc(t("theme"))}</label>
      <select id="setTheme">${opt("light", settings.theme, t("themeLight"))}${opt("dark", settings.theme, t("themeDark"))}${opt("system", settings.theme, t("themeSystem"))}</select></div>
    <div class="form-row"><label for="setZoom">${esc(t("defaultZoom"))}</label>
      <select id="setZoom">${opt("fit-width", settings.zoom, t("fitWidth"))}${opt("fit-page", settings.zoom, t("fitPage"))}${opt(1, settings.zoom, "100%")}</select></div>
    <div class="form-row"><label for="setView">${esc(t("defaultView"))}</label>
      <select id="setView">${opt("continuous", settings.view, t("viewContinuous"))}${opt("single", settings.view, t("viewSingle"))}${opt("spread", settings.view, t("viewSpread"))}</select></div>
    <div class="form-row"><label for="setSpread">${esc(t("spreadOrder"))}</label>
      <select id="setSpread">${opt("rtl", settings.spreadRtl ? "rtl" : "ltr", t("spreadRtl"))}${opt("ltr", settings.spreadRtl ? "rtl" : "ltr", t("spreadLtr"))}</select></div>
    <div class="form-row"><label for="setLig">${esc(t("fixLigatures"))}</label>
      <select id="setLig">${opt("1", settings.fixLigatures !== false ? "1" : "0", t("on"))}${opt("0", settings.fixLigatures !== false ? "1" : "0", t("off"))}</select></div>
    <p style="margin:0;color:var(--muted);font-size:12px">${esc(t("fixLigaturesHint"))}</p>
    <div class="form-row" style="margin-top:8px"><label>${esc(t("fontFolders"))}</label>
      <button class="secondary" id="fdAdd"${platform.isTauri ? "" : " disabled"}>${esc(t("addFolder"))}</button></div>
    <div id="fdList">${FS.fontDirs().length ? FS.fontDirs().map((d, i) => `<div class="sc-row"><span dir="ltr" style="overflow-wrap:anywhere;font-size:12px">${esc(d)}</span><button class="secondary" data-fd="${i}">${esc(t("removeFolder"))}</button></div>`).join("") : `<div style="color:var(--muted);font-size:12px">${esc(platform.isTauri ? t("fontFoldersNone") : t("fontFoldersDesktop"))}</div>`}</div>
    ${FS.fontDirs().length ? `<p style="margin:6px 0 0;color:var(--muted);font-size:12px">${esc(t("fontFoldersCount", { n: FS.folderFaceCount() }))}</p>` : ""}
    <p style="margin:6px 0 0;color:var(--muted);font-size:12px">${esc(t("fontFoldersHint"))}</p>
    <div class="form-row" style="margin-top:12px"><label>${esc(t("trustedSites"))}</label></div>
    <div id="tsList">${(settings.trustedSites || []).length ? settings.trustedSites.map((d, i) => `<div class="sc-row"><span dir="ltr" style="font-size:12px">${esc(d)}</span><button class="secondary" data-ts="${i}">${esc(t("removeFolder"))}</button></div>`).join("") : `<div style="color:var(--muted);font-size:12px">${esc(t("trustedNone"))}</div>`}</div>
    <div class="form-row" style="margin-top:14px"><label>${esc(t("bkTitle"))}</label>
      <span style="display:flex;gap:8px;flex-wrap:wrap"><button class="secondary" id="bkSave">${esc(t("bkSave"))}</button><button class="secondary" id="bkRestore">${esc(t("bkRestore"))}</button></span></div>
    <p style="margin:6px 0 0;color:var(--muted);font-size:12px">${esc(t("bkHint"))}</p>`;
  const shortcuts = `
    <p style="margin:0 0 10px;color:var(--muted);font-size:13px;line-height:1.6">${esc(t("shortcutHint"))}</p>
    <div id="scList">${Object.keys(DEFAULT_SHORTCUTS).map((id) => `
      <div class="sc-row"><span>${esc(t(id))}</span>
        <button class="sc-key" data-sc="${id}">${esc(comboLabel(shortcutOf(id)) || t("none"))}</button></div>`).join("")}
    </div>
    <div style="margin-top:12px"><button class="secondary" id="scReset">${esc(t("resetShortcuts"))}</button></div>`;
  const body = `
    <div class="tabs-mini"><button data-st="general" class="${tabName === "general" ? "active" : ""}">${esc(t("general"))}</button>
      <button data-st="shortcuts" class="${tabName === "shortcuts" ? "active" : ""}">${esc(t("shortcuts"))}</button></div>
    <div id="stGeneral"${tabName === "general" ? "" : " hidden"}>${general}</div>
    <div id="stShortcuts"${tabName === "shortcuts" ? "" : " hidden"}>${shortcuts}</div>`;
  openModal(t("settings"), body, [{ label: t("close"), cls: "primary", run: () => closeModal() }]);

  const mb = $("modalBody");
  mb.querySelector(".tabs-mini").addEventListener("click", (e) => {
    const b = e.target.closest("[data-st]"); if (!b) return;
    openSettings(b.dataset.st);
  });
  if (tabName === "general") {
    $("setLang").addEventListener("change", (e) => { settings.lang = e.target.value; saveSettings(); applyLanguage(); openSettings("general"); });
    $("setTheme").addEventListener("change", (e) => { settings.theme = e.target.value; saveSettings(); applyTheme(); });
    $("setZoom").addEventListener("change", (e) => { const v = e.target.value; settings.zoom = v.startsWith("fit") ? v : +v; saveSettings(); });
    $("setView").addEventListener("change", (e) => { settings.view = e.target.value; saveSettings(); });
    $("fdAdd").addEventListener("click", async () => { await FS.addFontDir(); openSettings("general"); });
    $("fdList").addEventListener("click", async (e) => {
      const b = e.target.closest("[data-fd]"); if (!b) return;
      const cur = FS.fontDirs(); cur.splice(+b.dataset.fd, 1);
      await FS.setFontDirs(cur); openSettings("general");
    });
    $("tsList").addEventListener("click", (e) => {
      const b = e.target.closest("[data-ts]"); if (!b) return;
      settings.trustedSites.splice(+b.dataset.ts, 1); saveSettings(); openSettings("general");
    });
    $("bkSave").addEventListener("click", saveBackup);
    $("bkRestore").addEventListener("click", restoreBackup);
    $("setLig").addEventListener("change", (e) => { settings.fixLigatures = e.target.value === "1"; saveSettings(); });
    $("setSpread").addEventListener("change", (e) => {
      settings.spreadRtl = e.target.value === "rtl"; saveSettings();
      tabs.forEach((x) => x.view.setSpreadRtl(settings.spreadRtl));
    });
  } else {
    $("scReset").addEventListener("click", () => { settings.shortcuts = {}; saveSettings(); applyLanguage(); openSettings("shortcuts"); });
    $("scList").addEventListener("click", (e) => {
      const b = e.target.closest(".sc-key"); if (!b) return;
      mb.querySelectorAll(".sc-key.capturing").forEach((x) => x.classList.remove("capturing"));
      b.classList.add("capturing");
      b.textContent = t("pressKeys");
      const id = b.dataset.sc;
      capturing = (ev) => {
        ev.preventDefault(); ev.stopPropagation();
        if (ev.key === "Escape") { capturing = null; openSettings("shortcuts"); return; }
        if (ev.key === "Backspace" || ev.key === "Delete") { settings.shortcuts[id] = ""; }
        else {
          const c = comboFromEvent(ev);
          if (!c) return;
          const clash = Object.keys(DEFAULT_SHORTCUTS).find((o) => o !== id && shortcutOf(o) === c);
          if (clash) { settings.shortcuts[clash] = ""; toast(t("conflict", { a: t(clash) }) + " → " + t("none")); }
          settings.shortcuts[id] = c;
        }
        capturing = null;
        saveSettings();
        applyLanguage();
        openSettings("shortcuts");
      };
    });
  }
}

function cmpVer(a, b) {
  const pa = String(a).replace(/^v/i, "").split(".").map((x) => parseInt(x, 10) || 0), pb = String(b).replace(/^v/i, "").split(".").map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0); }
  return 0;
}

async function checkUpdates(out) {
  out.textContent = t("updChecking");
  try {
    const r = await fetch("https://api.github.com/repos/QasimMGM/PDFStudio/releases/latest", { headers: { Accept: "application/vnd.github+json" } });
    if (r.status === 404) { out.textContent = t("updNone"); return; }
    if (!r.ok) throw new Error(String(r.status));
    const j = await r.json();
    const tag = String(j.tag_name || "").replace(/^v/i, "");
    if (tag && cmpVer(tag, APP.version) > 0) {
      out.innerHTML = `${esc(t("updNew", { v: tag }))} <a data-url="${esc(j.html_url || APP.website + "/releases")}">${esc(t("updOpen"))}</a>`;
    } else out.textContent = t("updLatest");
  } catch (e) { console.warn(e); out.textContent = t("updFail"); }
}

function openHelp(tabName = "about") {
  const secs = ["read", "annot", "lib", "save", "keys", "tips"];
  openModal(t("help"), `<div class="tabs-mini" id="hTabs"><button data-h="about">${esc(t("about"))}</button><button data-h="help">${esc(t("help"))}</button></div>
    <div id="hAbout" class="about">
      <img src="img/logo.png" alt=""><h2 style="margin:6px 0">${APP.name}</h2>
      <div>${esc(t("version"))} <span dir="ltr">${APP.version}</span></div>
      <p style="color:var(--muted)">${esc(t("aboutText"))}</p>
      <div dir="ltr" style="font-size:13px"><a data-url="${APP.website}">${esc(APP.website)}</a></div>
      <div style="margin-top:12px"><button class="secondary" id="hUpd">${esc(t("updCheck"))}</button></div>
      <div class="upd" id="hUpdOut"></div>
      <p style="color:var(--muted);font-size:12px">PDF rendering: pdf.js (Apache-2.0) · PDF writing: pdf-lib (MIT)</p></div>
    <div id="hHelp" class="help-body" hidden>${secs.map((x) => `<h4>${esc(t("h_" + x + "_t"))}</h4><p>${t("h_" + x)}</p>`).join("")}</div>`,
  [{ label: t("close"), cls: "primary", run: () => closeModal() }]);
  const show = (k) => {
    $("hAbout").hidden = k !== "about"; $("hHelp").hidden = k !== "help";
    $("hTabs").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.h === k));
  };
  show(tabName);
  $("hTabs").addEventListener("click", (e) => { const b = e.target.closest("[data-h]"); if (b) show(b.dataset.h); });
  $("hUpd").addEventListener("click", () => checkUpdates($("hUpdOut")));
  $("modal").addEventListener("click", (e) => { const a = e.target.closest("[data-url]"); if (a) platform.openUrl(a.dataset.url); });
}
const openAbout = () => openHelp("about");

// ===================================================================== wiring
$("btnOpen").addEventListener("click", openDialog);
$("btnNewTab").addEventListener("click", openDialog);
$("welcomeOpen").addEventListener("click", openDialog);
$("brand").addEventListener("click", goHome);
$("btnPalette").addEventListener("click", openPalette);
$("btnSettings").addEventListener("click", () => openSettings());
$("btnHelp").addEventListener("click", () => openHelp());
platform.onFileDrop((refs) => { if (!refs.length) return; if (mode === "tools" && $("welcome").hidden) TL.addRefs(refs); else openRefs(refs); }, (on) => { $("dropOverlay").hidden = !on; });

// ===================================================================== start
(async function start() {
  platform.watchWindow();
  platform.restoreWindow();
  platform.initWindowControls(() => t("winMax"), () => t("winRestore"));
  const ctx = {
    settings, saveSettings, toast, active: () => active, mode: () => mode, openModal, closeModal, run,
    shortcutLabel: (id) => comboLabel(shortcutOf(id)),
    onDirty: () => renderTabs(),
    openLibraryPanel: () => { setSideCollapsed(false); setSidePanel("stamps"); },
    showProps: () => { if (settings.propsCollapsed) setPropsCollapsed(false); },
  };
  AUI.init(ctx);
  EUI.init(ctx);
  ORG.init({
    settings, saveSettings, toast, openModal, closeModal,
    shortcutLabel: ctx.shortcutLabel, tabs: () => tabs, active: () => active,
    afterChange: () => { renderTabs(); ORG.refreshToolstrip(); },
    hasPendingEdits, isDirty: isDirtyTab,
    flattenBytes,
    replaceTab: (old, bytes, name) => openOne(old ? { ...old.ref, name } : { name }, { bytes, replace: old || undefined, quiet: !old, orgDirty: true }),
    dropTab: (x) => { disposeTab(x); x.closed = true; const i = tabs.indexOf(x); if (i >= 0) tabs.splice(i, 1); if (active === x) active = null; },
    setTabOrder: (list) => { const idx = (x) => { const i = list.indexOf(x); return i < 0 ? 1e6 : i; }; tabs.sort((a, b) => idx(a) - idx(b)); if (!active && tabs.length) activateTab(tabs[0]); else renderTabs(); },
    addFiles: async () => { const refs = await platform.pickPdfFiles(); if (refs && refs.length) await openRefs(refs, true); },
    saveTab: (x) => saveTab(x, {}), closeTab: (x, force) => closeTab(x, force),
  });
  ORG.bind();
  TL.init({ settings, saveSettings, toast, openModal, closeModal, tabs: () => tabs });
  TL.bind();
  initTooltips();
  applyIcons();
  applyTheme();
  applyLanguage();
  setSidePanel(settings.sidePanel || "thumbs");
  setSideCollapsed(!!settings.sideCollapsed);
  setPropsCollapsed(!!settings.propsCollapsed);
  applyPropsW();
  updateStatus();
  renderProps();
  const files = await platform.startupFiles();
  if (files.length) {
    await openRefs(files);
    const pr = await platform.startupPrint();                     // started by the right-click "Print" of Explorer
    if (pr !== null) {
      for (let i = 0; i < 50 && !active; i++) await new Promise((r) => setTimeout(r, 100));
      const sent = await printTab(active, pr);
      if (pr && sent) platform.quitApp();                         // "printto" is a silent job: the program closes when it is done
    }
  }
  window.PDFStudio = { openRefs, get active() { return active; }, run, tabs }; // for testing
})();
