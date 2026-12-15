// PDFStudio — Edit mode interface: tool strip and properties panel.

import { t } from "./i18n.js";
import { icon } from "./icons.js";
import { AR_NAMES, LAT_NAMES } from "./textwrite.js";
import * as FS from "./fontsrc.js";

let C = null;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export function init(ctx) {
  C = ctx;
  $("propsBody").addEventListener("input", onProp);
  $("propsBody").addEventListener("change", onProp);
  $("propsBody").addEventListener("click", onClick);
  // keep the text editor focused while a button in the panel is pressed
  $("propsBody").addEventListener("pointerdown", (e) => { if (C.mode() === "edit" && e.target.closest("button")) e.preventDefault(); });
}

export function hostFor(tab) {
  return {
    onChange: () => { refreshToolstrip(); C.onDirty(tab); },
    onSelect: () => { if (tab === C.active() && C.mode() === "edit") { renderProps(); refreshToolstrip(); } },
    toast: (k) => C.toast(t(k)),
  };
}

export function renderToolstrip(el) {
  const tip = (id) => t(id) + (C.shortcutLabel(id) ? `  (${C.shortcutLabel(id)})` : "");
  el.innerHTML = `<div class="tools">
      <button class="tool" data-act="undo" title="${esc(tip("undo"))}">${icon("undo")}</button>
      <button class="tool" data-act="redo" title="${esc(tip("redo"))}">${icon("redo")}</button></div>
     <span class="notice edit-hint">${icon("edit")}<span>${esc(t("editHint"))}</span></span>
     <span class="grow"></span><span id="dirtyMark" class="dirty" hidden>${esc(t("unsaved"))}</span>
     <button class="secondary" data-act="save">${icon("save")}<span>${esc(t("save"))}</span></button>
     <button class="secondary" data-act="saveAs" title="${esc(tip("saveAs"))}">${icon("copy")}<span>${esc(t("saveAs").replace("…", ""))}</span></button>
     <button class="secondary" data-act="saveFlat" title="${esc(tip("saveFlat"))}">${esc(t("saveFlat").replace("…", ""))}</button>`;
  el.onclick = (e) => { const b = e.target.closest("button"); if (b && b.dataset.act) C.run(b.dataset.act); };
  refreshToolstrip();
}

export function refreshToolstrip() {
  const el = $("toolstrip"); const tab = C.active();
  if (!tab || C.mode() !== "edit") return;
  const u = el.querySelector('[data-act="undo"]'), r = el.querySelector('[data-act="redo"]');
  if (u) u.disabled = !tab.edits.canUndo();
  if (r) r.disabled = !tab.edits.canRedo();
  const d = $("dirtyMark"); if (d) d.hidden = !(tab.edits.dirty || tab.ann.dirty);
}

const sel = (f, opts, v) => `<select data-f="${f}">${Object.entries(opts).map(([k, n]) => `<option value="${k}"${k === v ? " selected" : ""}>${esc(n)}</option>`).join("")}</select>`;

/** Font menu: built-in fonts, fonts the user picked, installed Windows fonts, and "choose a file". */
function fontSel(role, names, cur) {
  const op = (v, n) => `<option value="${esc(v)}"${v === cur ? " selected" : ""}>${esc(n)}</option>`;
  const mine = FS.myFontFiles(), fams = FS.installedFamilies();
  let h = `<optgroup label="${esc(t("editFontsBundled"))}">${Object.entries(names).map(([k, n]) => op(k, n)).join("")}</optgroup>`;
  if (mine.length) h += `<optgroup label="${esc(t("editFontsMine"))}">${mine.map((f) => op(f.key, f.family + (f.style && !/^regular$/i.test(f.style) ? " " + f.style : ""))).join("")}</optgroup>`;
  if (FS.isExt(cur) && !mine.some((f) => f.key === cur) && !fams.includes(cur.slice(4))) h = op(cur, FS.labelOf(cur)) + h;
  if (fams.length) h += `<optgroup label="${esc(t("editFontsInstalled"))}">${fams.map((f) => op("fam:" + f, f)).join("")}</optgroup>`;
  h += `<option value="__file">${esc(t("editFontFile"))}</option>`;
  return `<select data-f="${role}" data-font="1">${h}</select>`;
}

export function renderProps() {
  const body = $("propsBody"); const tab = C.active();
  if (!tab) { body.innerHTML = `<div class="empty-note">${esc(t("noDoc"))}</div>`; return; }
  const e = tab.edits.cur;
  const n = tab.edits.count();
  if (!e) {
    body.innerHTML = `<div class="empty-note">${esc(t("editNone"))}</div>` +
      (n ? `<div class="prop-group"><div class="hint">${esc(t("editCount", { n }))}</div></div>` : "") +
      `<div class="prop-group"><div class="hint">${esc(t("editNoteFonts"))}</div></div>`;
    return;
  }
  const dirOpts = { rtl: t("editDirRtl"), ltr: t("editDirLtr") };
  const alignOpts = { start: t("alignStart"), center: t("alignCenter"), end: t("alignEnd") };
  const row = (label, inner) => `<div class="pf"><label>${esc(label)}</label><div class="pc">${inner}</div></div>`;
  body.innerHTML = `
    <div class="prop-group"><h3>${esc(t("editLine"))}</h3>
      <div class="hint">${esc(t("editDetected"))}: <b dir="ltr">${esc(e.detected || t("editUnknownFont"))}</b> · ${e.detectedSize} pt</div>
      <div class="hint">${esc(t("editOrigText"))}: <span dir="auto">${esc(e.orig.length > 60 ? e.orig.slice(0, 60) + "…" : e.orig)}</span></div>
    </div>
    <div class="prop-group"><h3>${esc(t("editFontsSection"))}</h3>
      ${row(t("editArFont"), fontSel("ar", AR_NAMES, e.ar))}
      ${row(t("editLatFont"), fontSel("lat", LAT_NAMES, e.lat))}
    </div>
    <div class="prop-group"><h3>${esc(t("editTextSection"))}</h3>
      ${row(t("editSize"), `<input type="number" data-f="size" data-k="num" min="2" max="300" step="0.5" value="${e.size}" class="narrow">`)}
      ${row(t("editColor"), `<input type="color" data-f="color" value="${e.color}">`)}
      ${row("", `<label class="check"><input type="checkbox" data-f="bold" data-k="bool"${e.bold ? " checked" : ""}> ${esc(t("editBold"))}</label>
        <label class="check"><input type="checkbox" data-f="italic" data-k="bool"${e.italic ? " checked" : ""}> ${esc(t("editItalic"))}</label>`)}
      ${row(t("editDir"), sel("dir", dirOpts, e.dir))}
      ${row(t("editAlign"), sel("align", alignOpts, e.align || (e.dir === "rtl" ? "end" : "start")))}
    </div>
    <div class="prop-group">
      <button class="secondary wide" data-act="editRevert">${esc(t("editRevert"))}</button>
      <button class="secondary wide" data-act="editDelete">${esc(t("editDelete"))}</button>
      <div class="hint">${esc(t("editNoteFonts"))}</div>
    </div>`;
}

async function onFontChoice(el, tab) {
  const f = el.dataset.f;
  let v = el.value;
  if (v === "__file") {
    const key = await FS.chooseFontFile();
    if (!key) { renderProps(); return; }
    v = key;
  }
  const rec = tab.edits.cur;
  tab.edits.setProp({ [f]: v });
  if (rec && rec.detected) FS.rememberFor(rec.detected, f, v);   // next time the same original font gets this font
  renderProps();
}

function onProp(ev) {
  const el = ev.target.closest("[data-f]"); const tab = C.active();
  if (!el || !tab || C.mode() !== "edit") return;
  if (el.dataset.font) { onFontChoice(el, tab); return; }
  const f = el.dataset.f;
  let v = el.value;
  if (el.dataset.k === "num") { v = parseFloat(v); if (!(v > 0)) return; }
  if (el.dataset.k === "bool") v = el.checked;
  tab.edits.setProp({ [f]: v });
}

function onClick(ev) {
  const b = ev.target.closest("[data-act]"); const tab = C.active();
  if (!b || !tab || C.mode() !== "edit") return;
  if (b.dataset.act === "editRevert") tab.edits.revert();
  else if (b.dataset.act === "editDelete") tab.edits.deleteText();
}
