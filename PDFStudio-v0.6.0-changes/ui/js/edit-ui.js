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
  const pb = $("propsBody");
  pb.addEventListener("focusin", (e) => { const b = e.target.closest(".fcombo"); if (b && e.target.matches(".fc-in")) fcOpen(b, true); });
  pb.addEventListener("focusout", (e) => { const b = e.target.closest(".fcombo"); if (b && !(e.relatedTarget && b.contains(e.relatedTarget))) setTimeout(() => { if (b.isConnected) fcClose(b); }, 0); });
  pb.addEventListener("input", (e) => { const b = e.target.closest(".fcombo"); if (b && e.target.matches(".fc-in")) { b.querySelector(".fc-list").hidden = false; fcFilter(b); e.stopPropagation(); } }, true);
  pb.addEventListener("keydown", onFcKey);
  pb.addEventListener("pointerdown", (e) => { const i = e.target.closest(".fc-item"); if (i) { e.preventDefault(); fcPick(i.closest(".fcombo"), i.dataset.v); } });
  // keep the text editor focused while a button in the panel is pressed
  $("propsBody").addEventListener("pointerdown", (e) => { if (C.mode() === "edit" && e.target.closest("button")) e.preventDefault(); });
}

export function hostFor(tab) {
  return {
    onChange: () => { tab.lastHist = "edits"; refreshToolstrip(); C.onDirty(tab); },
    onSelect: () => { if (tab === C.active() && C.mode() === "edit") { renderProps(); refreshToolstrip(); if (tab.edits.cur || tab.edits.curImg || tab.edits.adding) C.showProps?.(); } },
    toast: (k) => C.toast(t(k)),
    bytes: () => tab.baseBytes,
    pickImage: (replace) => pickImageFor(tab, !!replace),
  };
}

export function renderToolstrip(el) {
  const tip = (id) => t(id) + (C.shortcutLabel(id) ? `  (${C.shortcutLabel(id)})` : "");
  el.innerHTML = `<div class="tools">
      <button class="tool" data-act="toolAddText" title="${esc(tip("toolAddText"))}">${icon("textbox")}</button>
      <button class="tool" data-act="findReplace" title="${esc(tip("findReplace"))}">${icon("search")}</button>
      <button class="tool" data-act="toolAddImage" title="${esc(tip("toolAddImage"))}">${icon("image")}</button>
      <button class="tool" data-act="toolLink" title="${esc(tip("toolLink"))}">${icon("link")}</button>
      <button class="tool" data-act="toolRedact" title="${esc(tip("toolRedact"))}">${icon("redact")}</button>
      <span class="sep"></span>
      <button class="tool" data-act="undo" title="${esc(tip("undo"))}">${icon("undo")}</button>
      <button class="tool" data-act="redo" title="${esc(tip("redo"))}">${icon("redo")}</button></div>
     <span class="grow"></span><span id="dirtyMark" class="dirty" hidden>${esc(t("unsaved"))}</span>
     <button class="secondary" data-act="save" title="${esc(tip("save"))}">${icon("save")}<span>${esc(t("save"))}</span></button>
     <button class="secondary" data-act="saveAs" title="${esc(tip("saveAs"))}">${icon("copy")}<span>${esc(t("saveAs").replace("…", ""))}</span></button>
     <button class="secondary" data-act="saveFlat" title="${esc(tip("saveFlat"))}">${esc(t("saveFlat").replace("…", ""))}</button>`;
  el.onclick = (e) => { const b = e.target.closest("button"); if (b && b.dataset.act) C.run(b.dataset.act); };
  refreshToolstrip();
}

export function refreshToolstrip() {
  const el = $("toolstrip"); const tab = C.active();
  if (!tab || C.mode() !== "edit") return;
  const u = el.querySelector('[data-act="undo"]'), r = el.querySelector('[data-act="redo"]');
  if (u) u.disabled = !(tab.edits.canUndo() || tab.redact?.canUndo());
  if (r) r.disabled = !(tab.edits.canRedo() || tab.redact?.canRedo());
  const rd = el.querySelector('[data-act="toolRedact"]'); if (rd) rd.classList.toggle("active", !!tab.redact?.active);
  const lk = el.querySelector('[data-act="toolLink"]'); if (lk) lk.classList.toggle("active", !!tab.links?.active);
  const ad = el.querySelector('[data-act="toolAddText"]'); if (ad) ad.classList.toggle("active", tab.edits.adding);
  const hint = el.querySelector(".edit-hint span"); if (hint) hint.textContent = t(tab.edits.adding ? "editAddHint" : "editHint");
  const d = $("dirtyMark"); if (d) d.hidden = !(tab.edits.dirty || tab.ann.dirty || tab.links?.dirty || tab.redact?.dirty);
}

const sel = (f, opts, v) => `<select data-f="${f}">${Object.entries(opts).map(([k, n]) => `<option value="${k}"${k === v ? " selected" : ""}>${esc(n)}</option>`).join("")}</select>`;

/** Font box with search: type to narrow the list of fonts as you type. */
function fontSel(role, names, cur) {
  const item = (v, n, g) => `<div class="fc-item${v === cur ? " cur" : ""}" data-v="${esc(v)}" data-s="${esc(n.toLowerCase())}">${esc(n)}</div>`;
  const group = (label, items) => items.length ? `<div class="fc-grp" data-g="1">${esc(label)}</div>${items.join("")}` : "";
  const mine = FS.myFontFiles(), fams = FS.installedFamilies(), ffams = FS.folderFamilies();
  const mineN = mine.map((f) => [f.key, f.family + (f.style && !/^regular$/i.test(f.style) ? " " + f.style : "")]);
  let label = names[cur] || (FS.isExt(cur) ? (mineN.find((x) => x[0] === cur)?.[1] || FS.labelOf(cur)) : cur);
  let html = group(t("editFontsBundled"), Object.entries(names).map(([k, n]) => item(k, n)));
  html += group(t("editFontsMine"), mineN.map(([k, n]) => item(k, n)));
  if (FS.isExt(cur) && cur.startsWith("fam:") && !fams.includes(cur.slice(4)) && !ffams.includes(cur.slice(4))) html = group(t("editFontsMine"), [item(cur, label)]) + html;
  html += group(t("editFontsFolders"), ffams.map((f) => item("fam:" + f, f)));
  html += group(t("editFontsInstalled"), fams.map((f) => item("fam:" + f, f)));
  html += `<div class="fc-item fc-file" data-v="__file" data-keep="1">${esc(t("editFontFile"))}</div>`;
  return `<div class="fcombo" data-role="${role}" data-cur="${esc(cur)}" data-label="${esc(label)}">
    <input class="fc-in" type="text" dir="ltr" spellcheck="false" autocomplete="off" value="${esc(label)}" placeholder="${esc(t("editFontSearch"))}">
    <div class="fc-list" hidden>${html}</div></div>`;
}

function fcFilter(box) {
  const q = box.querySelector(".fc-in").value.trim().toLowerCase();
  const items = [...box.querySelectorAll(".fc-item")];
  items.forEach((i) => { i.hidden = !(i.dataset.keep || !q || i.dataset.s.includes(q)); i.classList.remove("hl"); });
  box.querySelectorAll(".fc-grp").forEach((g) => { let n = g.nextElementSibling, any = false; while (n && !n.classList.contains("fc-grp")) { if (!n.hidden && !n.dataset.keep) any = true; n = n.nextElementSibling; } g.hidden = !any; });
  const first = items.find((i) => !i.hidden && !i.dataset.keep); if (first && q) first.classList.add("hl");
}
function fcOpen(box, all) {
  const list = box.querySelector(".fc-list"); list.hidden = false;
  if (all) { box.querySelector(".fc-in").select(); box.querySelector(".fc-in").value = box.dataset.label; box.querySelectorAll(".fc-item,.fc-grp").forEach((i) => (i.hidden = false)); box.querySelectorAll(".fc-item").forEach((i) => i.classList.remove("hl")); }
  const cur = list.querySelector(".fc-item.cur"); if (cur) cur.scrollIntoView({ block: "center" });
}
function fcClose(box) { box.querySelector(".fc-list").hidden = true; box.querySelector(".fc-in").value = box.dataset.label; }
function fcPick(box, v) {
  const tab = C.active(); if (!tab || C.mode() !== "edit") return;
  box.querySelector(".fc-list").hidden = true;
  onFontChoice({ dataset: { f: box.dataset.role }, value: v }, tab);
}
function onFcKey(ev) {
  const box = ev.target.closest(".fcombo"); if (!box || !ev.target.matches(".fc-in")) return;
  const vis = [...box.querySelectorAll(".fc-item")].filter((i) => !i.hidden);
  const cur = vis.findIndex((i) => i.classList.contains("hl"));
  if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
    ev.preventDefault();
    if (box.querySelector(".fc-list").hidden) fcOpen(box, false);
    const n = vis.length ? (cur + (ev.key === "ArrowDown" ? 1 : -1) + vis.length) % vis.length : -1;
    vis.forEach((i) => i.classList.remove("hl")); if (n >= 0) { vis[n].classList.add("hl"); vis[n].scrollIntoView({ block: "nearest" }); }
  } else if (ev.key === "Enter") {
    ev.preventDefault();
    const pick = vis[cur] || vis.find((i) => !i.dataset.keep);
    if (pick) fcPick(box, pick.dataset.v);
  } else if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); fcClose(box); ev.target.blur(); }
  ev.stopPropagation();
}

export function renderProps(force) {
  // do not rebuild the panel under the user's hands while they type in the font search box
  const ae = document.activeElement;
  if (!force && ae && ae.classList && ae.classList.contains("fc-in")) return;
  const body = $("propsBody"); const tab = C.active();
  if (!tab) { body.innerHTML = `<div class="empty-note">${esc(t("noDoc"))}</div>`; return; }
  const e = tab.edits.cur;
  const n = tab.edits.edits.size;
  const im = e ? null : tab.edits.imgCur;
  const tip = (id) => t(id) + (C.shortcutLabel(id) ? `  (${C.shortcutLabel(id)})` : "");
  if (im) {
    const w = Math.round(im.x1 - im.x0), h = Math.round(im.y1 - im.y0);
    body.innerHTML = `<div class="prop-group"><h3>${esc(t("editImage"))}</h3>
        <div class="hint">${esc(t("editImageSize"))}: <b dir="ltr">${w} × ${h} pt</b></div>
        ${im.aligned === false ? "" : `<div class="prop-group"><h3>${esc(t("imgShape"))}</h3>
        <div class="icon-row">
          ${[["imgRotL", "rotL"], ["imgRotR", "rotR"], ["imgFlipH", "flipH"], ["imgFlipV", "flipV"], ["imgCrop", "crop"]].map(([id, ic]) =>
            `<button class="icon-btn${id === "imgCrop" && tab.edits.imageShape.cropping ? " on" : ""}" data-act="${id}" title="${esc(tip(id))}" aria-label="${esc(t(id))}">${icon(ic)}</button>`).join("")}
        </div>
        ${tab.edits.imageShape.shaped ? `<button class="secondary wide small" data-act="imgReset">${esc(t("imgReset"))}</button>` : ""}
        ${tab.edits.imageShape.cropping ? `<div class="hint">${esc(t("imgCropHint"))}</div>` : ""}</div>`}
      <div class="prop-group">
        <div class="btn-row3">
          <button class="secondary" data-act="imgReplace">${esc(t("editImageReplace"))}</button>
          <button class="secondary" data-act="imgDuplicate">${esc(t("editImageDuplicate"))}</button>
          <button class="secondary" data-act="imgDelete">${esc(t("editImageDelete"))}</button>
        </div>
        <div class="hint">${esc(t("editImageHint"))}</div>
      </div>`;
    return;
  }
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
      ${e.isNew ? "" : `<div class="hint">${esc(t("editOrigText"))}: <span dir="auto">${esc(e.orig.length > 60 ? e.orig.slice(0, 60) + "…" : e.orig)}</span></div>`}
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
      ${e.isNew ? "" : row("", `<label class="check"><input type="checkbox" data-f="keep" data-k="bool"${(e.keep ?? !!e.flush) ? " checked" : ""}> ${esc(t("editKeepWidth"))}</label>`)}
    </div>
    <div class="prop-group">
      ${e.isNew ? "" : `<button class="secondary wide" data-act="editRevert">${esc(t("editRevert"))}</button>`}
      <button class="secondary wide" data-act="editDelete">${esc(t("editDelete"))}</button>
      <div class="hint">${esc(t("editNoteFonts"))}</div>
    </div>`;
}

async function onFontChoice(el, tab) {
  const f = el.dataset.f;
  let v = el.value;
  if (v === "__file") {
    const key = await FS.chooseFontFile();
    if (!key) { renderProps(true); return; }
    v = key;
  }
  const rec = tab.edits.cur;
  tab.edits.setProp({ [f]: v });
  if (rec && rec.detected) FS.rememberFor(rec.detected, f, v);   // next time the same original font gets this font
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  renderProps(true);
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
  else if (b.dataset.act === "imgReplace") pickImageFor(tab, true);
  else if (b.dataset.act === "imgDuplicate") tab.edits.duplicateSelected();
  else if (b.dataset.act === "imgRotL") tab.edits.rotateImage(-1);
  else if (b.dataset.act === "imgRotR") tab.edits.rotateImage(1);
  else if (b.dataset.act === "imgFlipH") tab.edits.flipImage("h");
  else if (b.dataset.act === "imgFlipV") tab.edits.flipImage("v");
  else if (b.dataset.act === "imgCrop") tab.edits.toggleCrop();
  else if (b.dataset.act === "imgReset") tab.edits.resetImageShape();
  else if (b.dataset.act === "imgDelete") tab.edits.removeSelected();
}

/** Ask for a picture file: replaces the selected picture, or is added to the current page. */
export function pickImageFor(tab, replace) {
  if (!tab) return;
  const inp = document.createElement("input");
  inp.type = "file"; inp.accept = "image/*";
  inp.addEventListener("change", async () => {
    const f = inp.files[0]; if (!f) return;
    try { await (replace ? tab.edits.replaceSelectedImage(f) : tab.edits.insertImage(f)); }
    catch (err) { console.warn(err); C.toast(t("imgFail")); }
  });
  inp.click();
}
