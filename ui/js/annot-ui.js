// PDFStudio — Annotate mode interface: tool strip, properties panel,
// comments list, stamp/signature library and its creation dialog.

import { t } from "./i18n.js";
import { icon } from "./icons.js";
import { DEF, FIELDS, MARKUP, PIC, bboxOf } from "./annot.js";
import * as Eye from "./eyedrop.js";
import { PX } from "./viewer.js";
import { loadLib, saveLib, uid, FONTS, finish, removeBackground, guessBackground, renderText, fileToCanvas, fitDensity } from "./stamps.js";

let C = null; // context from app.js
const TOOLS = [
  ["select", "toolSelect", "select"], ["highlight", "toolHighlight", "highlight"], ["underline", "toolUnderline", "underline"],
  ["strike", "toolStrike", "strike"], "|", ["note", "toolNote", "note"], ["textbox", "toolText", "textbox"], ["ink", "toolPen", "pen"], ["line", "toolLine", "line"], ["arrow", "toolArrow", "arrow"],
  ["rect", "toolRect", "rect"], ["ellipse", "toolEllipse", "ellipse"], ["polygon", "toolPolygon", "polygon"], ["star", "toolStar", "star"], "|",
  ["stamp", "toolStamp", "stamp"], ["signature", "toolSignature", "signature"], ["image", "toolImage", "image"],
];
export const TOOL_CMD = { select: "toolSelect", highlight: "toolHighlight", underline: "toolUnderline", strike: "toolStrike", note: "toolNote",
  textbox: "toolText", ink: "toolPen", rect: "toolRect", ellipse: "toolEllipse", polygon: "toolPolygon", star: "toolStar", line: "toolLine", arrow: "toolArrow", stamp: "toolStamp", signature: "toolSignature", image: "toolImage" };
const TYPE_LABEL = { highlight: "typeHighlight", underline: "typeUnderline", strike: "typeStrike", note: "typeNote", textbox: "typeTextbox", ink: "typeInk",
  rect: "typeRect", ellipse: "typeEllipse", polygon: "typePolygon", star: "typeStar", line: "typeLine", arrow: "typeArrow", stamp: "typeStamp", signature: "typeSignature", image: "typeImage" };
const TYPE_ICON = { highlight: "highlight", underline: "underline", strike: "strike", note: "note", textbox: "textbox", ink: "pen", rect: "rect", ellipse: "ellipse", polygon: "polygon", star: "star",
  line: "line", arrow: "arrow", stamp: "stamp", signature: "signature", image: "image" };

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pct = (v) => Math.round(v * 100);

export function init(ctx) {
  C = ctx;
  loadLib();
  $("propsBody").addEventListener("input", onPropInput);
  $("propsBody").addEventListener("change", onPropInput);
  $("propsBody").addEventListener("click", onPropClick);
  $("stampPanel").addEventListener("click", onStampClick);
  $("stampPanel").addEventListener("change", onStampChange);
  $("annList").addEventListener("click", onListClick);
  $("annFilter").addEventListener("change", renderComments);
  $("annSearch").addEventListener("input", renderComments);
}

// ---------------------------------------------------------------- defaults (last used per tool)
export function defaults(tool) {
  const s = C.settings.annot || (C.settings.annot = {});
  return { ...DEF[tool], ...(s[tool] || {}) };
}
function setDefault(tool, patch) {
  const s = C.settings.annot || (C.settings.annot = {});
  s[tool] = { ...(s[tool] || {}), ...patch };
  C.saveSettings();
}

/** The callbacks an Annots engine needs. */
export function hostFor(tab) {
  return {
    onChange: () => { refreshToolstrip(); renderComments(); C.onDirty(tab); },
    onSelect: () => { if (tab === C.active()) { renderProps(); refreshToolstrip(); if (C.mode() === "annotate" && tab.ann.selected) C.showProps?.(); } },
    onTool: () => { refreshToolstrip(); if (tab === C.active() && C.mode() === "annotate" && tab.ann.tool !== "select") C.showProps?.(); },
    defaults, label: (k) => t(k), icon,
    focusComment: () => setTimeout(() => $("propsBody").querySelector("#pComment")?.focus(), 30),
  };
}

// ---------------------------------------------------------------- tool strip
export function renderToolstrip(el) {
  const sc = (id) => C.shortcutLabel(id);
  const tip = (id) => t(id) + (sc(id) ? `  (${sc(id)})` : "");
  el.innerHTML = `<div class="tools">` +
    TOOLS.map((x) => x === "|" ? '<span class="sep"></span>' : `<button class="tool" data-tool="${x[0]}" title="${esc(tip(TOOL_CMD[x[0]]))}">${icon(x[2])}</button>`).join("") +
    `<span class="sep"></span>
     <button class="tool" data-act="undo" title="${esc(tip("undo"))}">${icon("undo")}</button>
     <button class="tool" data-act="redo" title="${esc(tip("redo"))}">${icon("redo")}</button></div>
     <span class="grow"></span><span id="dirtyMark" class="dirty" hidden>${esc(t("unsaved"))}</span>
     <button class="secondary" data-act="save" title="${esc(tip("save"))}">${icon("save")}<span>${esc(t("save"))}</span></button>
     <button class="secondary" data-act="saveAs" title="${esc(tip("saveAs"))}">${icon("copy")}<span>${esc(t("saveAs").replace("…", ""))}</span></button>
     <button class="secondary" data-act="saveFlat" title="${esc(tip("saveFlat"))}">${esc(t("saveFlat").replace("…", ""))}</button>`;
  el.onclick = (e) => {
    const b = e.target.closest("button"); if (!b) return;
    if (b.dataset.tool) C.run(TOOL_CMD[b.dataset.tool]);
    else if (b.dataset.act) C.run(b.dataset.act);
  };
  refreshToolstrip();
}
export function refreshToolstrip() {
  const el = $("toolstrip"); const tab = C.active();
  if (!tab || C.mode() !== "annotate") return;
  el.querySelectorAll("[data-tool]").forEach((b) => b.classList.toggle("active", tab.ann.tool === b.dataset.tool));
  const u = el.querySelector('[data-act="undo"]'), r = el.querySelector('[data-act="redo"]');
  if (u) u.disabled = !tab.ann.canUndo();
  if (r) r.disabled = !tab.ann.canRedo();
  const d = $("dirtyMark"); if (d) d.hidden = !tab.ann.dirty;
}

// ---------------------------------------------------------------- properties panel
const ctl = {
  color: (id, f, v) => `<input type="color" id="${id}" data-f="${f}" value="${v}"><button class="tg dropper" data-drop="${f}" title="${esc(t("dropper"))}">${icon("dropper")}</button>`,
  range: (f, v, min, max, step, scale = 1) => `<input type="range" data-f="${f}" data-k="num" data-scale="${scale}" min="${min}" max="${max}" step="${step}" value="${v * scale}"><output>${Math.round(v * scale * 10) / 10}</output>`,
};
function fieldRows(kind, v) {
  const rows = [];
  const row = (label, inner) => `<div class="pf"><label>${esc(label)}</label><div class="pc">${inner}</div></div>`;
  const F = FIELDS[kind] || [];
  if (kind === "textbox") {
    rows.push(row(t("font"), `<select data-f="font">${FONTS.map((f) => `<option${f === v.font ? " selected" : ""}>${esc(f)}</option>`).join("")}</select>`));
    rows.push(row(t("fontSize"), `<input type="number" data-f="size" data-k="num" min="6" max="200" step="1" value="${v.size}" class="narrow">
      <button class="tg${v.bold ? " on" : ""}" data-tg="bold" title="${esc(t("bold"))}"><b>B</b></button><button class="tg${v.italic ? " on" : ""}" data-tg="italic" title="${esc(t("italic"))}"><i>I</i></button>`));
    rows.push(row(t("textColor"), ctl.color("", "color", v.color)));
    rows.push(row(t("align"), `<select data-f="align">${[["auto", "alignAuto"], ["left", "alignLeft"], ["right", "alignRight"], ["center", "alignCenter"]].map(([k, l]) => `<option value="${k}"${v.align === k ? " selected" : ""}>${esc(t(l))}</option>`).join("")}</select>`));
  }
  const pctRow = (f, label, dflt) => rows.push(row(label, ctl.range(f, v[f] ?? v.opacity ?? dflt, 0, 100, 1, 100)));
  if (F.includes("color")) rows.push(row(t("colorLabel"), ctl.color("", "color", v.color)));
  if (F.includes("sides")) rows.push(row(t(kind === "star" ? "starPoints" : "polySides"), ctl.range("sides", v.sides ?? 5, 3, 24, 1)));
  if (F.includes("inner")) rows.push(row(t("starInner"), ctl.range("inner", v.inner ?? 0.4, 5, 95, 1, 100)));
  if (F.includes("fill")) rows.push(row(t("fillColor"), `<label class="check"><input type="checkbox" data-f="fillOn" ${v.fillOn ? "" : "checked"} data-inv="1"> ${esc(t("noFill"))}</label>${ctl.color("", "fill", v.fill)}`));
  if (F.includes("fillOpacity")) pctRow("fillOpacity", t("fillOpacity"), 1);
  if (F.includes("stroke")) rows.push(row(t("strokeColor"), ctl.color("", "stroke", v.stroke)));
  if (F.includes("strokeW")) rows.push(row(kind === "underline" || kind === "strike" ? t("thickness") : t("strokeWidth"), ctl.range("strokeW", v.strokeW, kind === "textbox" || kind === "rect" || kind === "ellipse" || kind === "polygon" || kind === "star" ? 0 : 0.5, 20, 0.5)));
  if (F.includes("dash")) rows.push(row(t("strokeStyle"), `<select data-f="dash">${[["solid", "ssSolid"], ["dot", "ssDot"], ["dash", "ssDash"]].map(([k, l]) => `<option value="${k}"${(v.dash || "solid") === k ? " selected" : ""}>${esc(t(l))}</option>`).join("")}</select>`));
  if (F.includes("strokeOpacity")) pctRow("strokeOpacity", t("strokeOpacity"), 1);
  if (F.includes("opacity")) rows.push(row(t("opacity"), ctl.range("opacity", v.opacity ?? 1, 5, 100, 1, 100)));
  return rows.join("");
}

const IBTN = (act, label, ic, dis = false) => `<button class="secondary ibtn" data-act="${act}" title="${esc(t(label))}"${dis ? " disabled" : ""}>${icon(ic)}</button>`;
function arrangeHtml(n) {
  return `<div class="prop-group"><h3>${esc(t("arrangeTitle"))}</h3><div class="ibtns">
      ${IBTN("ord:front", "toFront", "front")}${IBTN("ord:forward", "forwardOne", "fwd")}${IBTN("ord:backward", "backwardOne", "bwd")}${IBTN("ord:back", "toBack", "back")}</div></div>
    <div class="prop-group"><h3>${esc(t("alignTitle"))}</h3><div class="ibtns">
      ${IBTN("al:l", "alL", "alL")}${IBTN("al:hc", "alHC", "alHC")}${IBTN("al:r", "alR", "alR")}${IBTN("al:t", "alT", "alT")}${IBTN("al:vc", "alVC", "alVC")}${IBTN("al:b", "alB", "alB")}</div>
      <div class="sub">${esc(t(n > 1 ? "alignRelSel" : "alignRelPage"))}</div></div>
    <div class="prop-group"><h3>${esc(t("distTitle"))}</h3><div class="ibtns">
      ${IBTN("dist:h", "distH", "distH", n < 3)}${IBTN("dist:v", "distV", "distV", n < 3)}</div>
      ${n < 3 ? `<div class="sub">${esc(t("distNeed3"))}</div>` : ""}</div>`;
}

export function renderProps() {
  Eye.stop();
  const body = $("propsBody"); const tab = C.active();
  if (!tab) { body.innerHTML = ""; return; }
  const ann = tab.ann, it = ann.selected, n = ann.selIds.length;
  if (n > 1) {
    body.innerHTML = `<div class="prop-group"><h3>${esc(t("selectedN", { n }))}</h3><div class="sub">${esc(t("multiHint"))}</div></div>` + arrangeHtml(n);
    return;
  }
  const kind = it ? it.type : ann.tool !== "select" ? ann.tool : null;
  if (!kind) { body.innerHTML = `<div class="empty-note">${esc(t("noSelection"))}</div>`; return; }
  const v = it || defaults(kind);
  let h = `<div class="prop-group"><h3>${esc(t(it ? "elementSettings" : "toolSettings"))} — ${esc(t(TYPE_LABEL[kind]))}</h3>${fieldRows(kind, v)}</div>`;
  if (it && !MARKUP.has(kind) && kind !== "note") h += placementHtml(tab, it);
  if (it) h += arrangeHtml(1);
  body.innerHTML = h;
}

function placementHtml(tab, it) {
  return `<div class="prop-group"><h3>${esc(t("placement"))}</h3>
    <div class="inl">${it.type !== "ink" ? `<button class="secondary" data-act="lock">${esc(t("lockSize"))}</button>` : ""}
    <label class="check merge" title="${esc(t("mergeHint"))}"><input type="checkbox" data-f="merge" ${it.merge ? "checked" : ""}> ${esc(t("mergeIntoPage"))}</label></div>
    <div class="sub">${esc(t("repeatOn"))}</div>
    <div class="inl">${[["none", "repeatNone"], ["all", "repeatAll"], ["sel", "repeatSel"]].map(([k, l]) => `<label class="check"><input type="radio" name="rp" value="${k}" ${k === "none" ? "checked" : ""}> ${esc(t(l))}</label>`).join("")}</div>
    <div class="inl"><input id="pRange" dir="ltr" placeholder="${esc(t("repeatPh"))}" disabled><button class="secondary" data-act="repeat">${esc(t("applyRepeat"))}</button></div></div>`;
}

function parsePages(str, n) {
  const out = new Set();
  for (const part of String(str).split(/[,،;\s]+/)) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part.trim()); if (!m) continue;
    let a = +m[1], b = m[2] ? +m[2] : a; if (a > b) [a, b] = [b, a];
    for (let i = Math.max(1, a); i <= Math.min(n, b); i++) out.add(i);
  }
  return [...out];
}

function applyField(f, v) {
  const tab = C.active(); if (!tab) return;
  const ann = tab.ann, it = ann.selected;
  if (it) {
    ann.update(it.id, { [f]: v }, "p" + f);
    if (f !== "merge") setDefault(it.type, { [f]: v });
  } else if (ann.tool !== "select") setDefault(ann.tool, { [f]: v });
}

function onPropInput(e) {
  const tab = C.active(); if (!tab) return;
  const el = e.target, ann = tab.ann;
  if (el.id === "pComment") { const it = ann.selected; if (it) ann.update(it.id, { comment: el.value }, "cm" + it.id); return; }
  if (el.name === "rp") { const r = $("pRange"); if (r) { r.disabled = el.value !== "sel"; if (el.value === "sel") r.focus(); } return; }
  const f = el.dataset.f; if (!f) return;
  let v;
  if (el.type === "checkbox") v = el.dataset.inv ? !el.checked : el.checked;
  else if (el.dataset.k === "num") v = (+el.value) / (+el.dataset.scale || 1);
  else v = el.value;
  if (el.tagName === "INPUT" && el.type === "range") { const o = el.nextElementSibling; if (o) o.textContent = Math.round(+el.value * 10) / 10; }
  if (e.type === "input" && (el.type === "checkbox" || el.tagName === "SELECT")) return; // those fire "change"
  applyField(f, v);
}

function onPropClick(e) {
  const tab = C.active(); if (!tab) return;
  const ann = tab.ann, it = ann.selected;
  const dr = e.target.closest("[data-drop]");
  if (dr) {
    if (Eye.activeButton() === dr) { Eye.stop(); return; }
    const inp = dr.previousElementSibling, f = dr.dataset.drop;
    Eye.start(dr, (hex) => { if (inp) inp.value = hex.toLowerCase(); applyField(f, hex.toLowerCase()); });
    return;
  }
  const tg = e.target.closest("[data-tg]");
  if (tg) {
    const f = tg.dataset.tg, cur = it ? !!it[f] : !!defaults(ann.tool)[f];
    if (it) { ann.update(it.id, { [f]: !cur }, "p" + f); setDefault(it.type, { [f]: !cur }); } else setDefault(ann.tool, { [f]: !cur });
    renderProps(); return;
  }
  const b = e.target.closest("[data-act]"); if (!b) return;
  const act = b.dataset.act;
  if (act.startsWith("ord:")) { ann.orderSel(act.slice(4)); return; }
  if (act.startsWith("al:")) { ann.alignSel(act.slice(3)); return; }
  if (act.startsWith("dist:")) { ann.distributeSel(act.slice(5)); return; }
  if (!it) return;
  switch (act) {
    case "del": ann.removeSelected(); break;
    case "dup": ann.duplicate(it.id); break;
    case "front": ann.order(it.id, true); break;
    case "back": ann.order(it.id, false); break;
    case "reply": {
      const inp = $("pReply"); const txt = inp.value.trim(); if (!txt) return;
      ann.update(it.id, { replies: [...(it.replies || []), { text: txt, date: new Date().toISOString() }] });
      renderProps(); renderComments(); break;
    }
    case "repeat": {
      const mode = document.querySelector('input[name="rp"]:checked')?.value || "none";
      const n = tab.pdf.numPages;
      if (mode === "none") break;
      const pages = mode === "all" ? Array.from({ length: n }, (_, i) => i + 1) : parsePages($("pRange").value, n);
      const k = ann.repeat(it.id, pages);
      C.toast(t("repeatDone", { n: k })); renderProps(); break;
    }
    case "lock": {
      if (it.libId) { const li = findLib(it.type, it.libId); if (li) { li.defW = it.w; li.defH = it.h; saveLib(); } }
      else if (it.type === "line" || it.type === "arrow") setDefault(it.type, { defLen: Math.hypot(it.x2 - it.x1, it.y2 - it.y1) });
      else if (it.type === "image") setDefault("image", { defW: it.w });
      else setDefault(it.type, { defW: it.w, defH: it.h });
      C.toast(t("lockSizeDone")); renderStamps();
      break;
    }
  }
}

// ---------------------------------------------------------------- comments list
export function renderComments() {
  const host = $("annList"); const tab = C.active();
  if (!tab) { host.innerHTML = ""; return; }
  const q = $("annSearch").value.trim().toLowerCase(), f = $("annFilter").value;
  const sel = $("annFilter");
  if (sel.options.length !== Object.keys(TYPE_LABEL).length + 1) {
    sel.innerHTML = `<option value="">${esc(t("filterAll"))}</option>` + Object.keys(TYPE_LABEL).map((k) => `<option value="${k}">${esc(t(TYPE_LABEL[k]))}</option>`).join("");
    sel.value = f;
  }
  const list = tab.ann.items.filter((i) => (!f || i.type === f) && (!q || (i.comment || "").toLowerCase().includes(q) || (i.text || "").toLowerCase().includes(q) || (i.replies || []).some((r) => r.text.toLowerCase().includes(q))))
    .sort((a, b) => a.page - b.page || bboxOf(a).y - bboxOf(b).y);
  if (!list.length) { host.innerHTML = `<div class="empty-note">${esc(t("noAnnots"))}</div>`; return; }
  host.innerHTML = list.map((i) => `<button class="ann-row${tab.ann.sel === i.id ? " active" : ""}" data-id="${i.id}">
    <span class="ai">${icon(TYPE_ICON[i.type])}</span>
    <span class="at"><b>${esc(t(TYPE_LABEL[i.type]))}</b> <small>${esc(t("pageShort", { n: i.page }))}</small>
    <span class="ac" dir="auto">${esc(i.comment || (i.type === "textbox" ? i.text : "") || "")}</span>
    ${i.replies?.length ? `<small>↩ ${i.replies.length}</small>` : ""}</span></button>`).join("");
}
function onListClick(e) {
  const b = e.target.closest(".ann-row"); const tab = C.active(); if (!b || !tab) return;
  const it = tab.ann.find(b.dataset.id); if (!it) return;
  if (C.mode() !== "annotate") C.run("modeAnnotate");
  tab.ann.setTool("select");
  tab.view.goTo(it.page, Math.max(0, bboxOf(it).y * tab.view.scale * PX - 60));
  tab.ann.select(it.id);
  renderComments();
}

// ---------------------------------------------------------------- stamp / signature library
let libKind = "stamp";
const findLib = (kind, id) => { for (const g of loadLib()[kind].groups) for (const i of g.items) if (i.id === id) return i; return null; };
export function showLibrary(kind) { libKind = kind; C.openLibraryPanel(); renderStamps(); }

export function renderStamps() {
  const host = $("stampPanel");
  const L = loadLib()[libKind];
  const gname = (g) => g.name || t("defaultGroup");
  const grp = L.groups.find((g) => g.id === L.cur) || L.groups[0];
  host.innerHTML = `
    <div class="seg lib-kind"><button data-kind="stamp" class="${libKind === "stamp" ? "active" : ""}">${esc(t("libStamps"))}</button><button data-kind="signature" class="${libKind === "signature" ? "active" : ""}">${esc(t("libSignatures"))}</button></div>
    <div class="lib-groups"><select id="libGroup" aria-label="${esc(t("group"))}">${L.groups.map((g) => `<option value="${g.id}"${g.id === grp.id ? " selected" : ""}>${esc(gname(g))}</option>`).join("")}</select>
      <button class="icon-btn small" data-lib="newGroup" title="${esc(t("newGroup"))}">${icon("folderplus")}</button>
      <button class="icon-btn small" data-lib="renameGroup" title="${esc(t("renameGroup"))}">${icon("edit")}</button>
      <button class="icon-btn small" data-lib="delGroup" title="${esc(t("deleteGroup"))}">${icon("trash")}</button></div>
    <button class="primary wide" data-lib="add">${icon("plus")}<span>${esc(t("addItem"))}</span></button>
    <div class="lib-grid">${grp.items.length ? grp.items.map((i) => `<div class="lib-item${C.active()?.ann.toolArg?.id === i.id ? " active" : ""}" data-item="${i.id}" title="${esc(i.name)}">
      <div class="thumb"><img src="${i.png}" alt=""></div><div class="nm" dir="auto">${esc(i.name)}</div>
      <button class="icon-btn small x" data-lib="delItem" data-item="${i.id}" title="${esc(t("deleteItem"))}">${icon("close")}</button></div>`).join("") : `<div class="empty-note">${esc(t("libEmpty"))}</div>`}</div>`;
}

function curGroup() { const L = loadLib()[libKind]; return L.groups.find((g) => g.id === L.cur) || L.groups[0]; }

function askText(title, label, value) {
  return new Promise((res) => {
    C.openModal(title, `<div class="form-row"><label>${esc(label)}</label><input type="text" id="askIn" value="${esc(value)}" dir="auto"></div>`, [
      { label: t("cancel"), run: () => { C.closeModal(); res(null); } },
      { label: t("ok"), cls: "primary", run: () => { const v = $("askIn").value.trim(); C.closeModal(); res(v); } },
    ], () => res(null));
    setTimeout(() => $("askIn")?.focus(), 30);
  });
}

function confirmBox(title, msg) {
  return new Promise((res) => {
    C.openModal(title, esc(msg), [
      { label: t("cancel"), run: () => { C.closeModal(); res(false); } },
      { label: t("deleteIt"), cls: "primary", run: () => { C.closeModal(); res(true); } },
    ], () => res(false));
  });
}

async function onStampClick(e) {
  const tab = C.active();
  const k = e.target.closest("[data-kind]");
  if (k) { libKind = k.dataset.kind; renderStamps(); return; }
  const b = e.target.closest("[data-lib]");
  const L = loadLib()[libKind];
  if (b) {
    e.stopPropagation();
    switch (b.dataset.lib) {
      case "newGroup": { const n = await askText(t("newGroup"), t("groupName"), ""); if (n) { const g = { id: uid(), name: n, items: [] }; L.groups.push(g); L.cur = g.id; saveLib(); renderStamps(); } break; }
      case "renameGroup": { const g = curGroup(); const n = await askText(t("renameGroup"), t("groupName"), g.name || t("defaultGroup")); if (n) { g.name = n; saveLib(); renderStamps(); } break; }
      case "delGroup": { if (!(await confirmBox(t("deleteGroup"), t("confirmDelGroup", { n: curGroup().name || t("defaultGroup") })))) break; if (L.groups.length > 1) { L.groups = L.groups.filter((g) => g !== curGroup()); L.cur = L.groups[0].id; saveLib(); renderStamps(); } else { curGroup().items = []; saveLib(); renderStamps(); } break; }
      case "delItem": { const g = curGroup(); const it0 = g.items.find((i) => i.id === b.dataset.item); if (!(await confirmBox(t("deleteItem"), t("confirmDelItem", { n: it0?.name || "" })))) break; g.items = g.items.filter((i) => i.id !== b.dataset.item); saveLib(); renderStamps(); break; }
      case "add": openCreate(); break;
    }
    return;
  }
  const it = e.target.closest(".lib-item");
  if (it && tab) {
    const item = curGroup().items.find((i) => i.id === it.dataset.item); if (!item) return;
    activateItem(item);
  }
}
/** Make a library item the active tool: the next click on a page places it. */
function activateItem(item) {
  const tab = C.active(); if (!tab) return;
  if (C.mode() !== "annotate") { C.run("modeAnnotate"); C.openLibraryPanel(); }      // the mode change closes the side panels: the library stays open
  const imgId = tab.ann.addImage(item.png);
  tab.ann.setTool(libKind, { id: item.id, name: item.name, imgId, w: item.w, h: item.h, defW: item.defW, defH: item.defH });
  C.toast(t("useItem"));
  renderStamps();
}
function onStampChange(e) {
  if (e.target.id === "libGroup") { const L = loadLib()[libKind]; L.cur = e.target.value; saveLib(); renderStamps(); }
}

// ---------------------------------------------------------------- creation dialog
function openCreate() {
  let source = "image";          // image | text | draw
  let result = null;             // {png,w,h}
  const kind = libKind;
  const body = `
    <div class="tabs-mini" id="crTabs"><button data-s="image" class="active">${esc(t("srcImage"))}</button><button data-s="text">${esc(t("srcText"))}</button><button data-s="draw">${esc(t("srcDraw"))}</button></div>
    <div class="form-row"><label>${esc(t("itemName"))}</label><input type="text" id="crName" dir="auto"></div>
    <div class="form-row cr-size"><label>${esc(t("itemSize"))}</label>
      <span class="cr-line"><span>${esc(t("sizeW"))}</span><input type="number" id="crW" min="1" max="500" step="0.5" class="narrow" placeholder="${esc(t("sizeAuto"))}">
      <span>${esc(t("sizeH"))}</span><input type="number" id="crH" min="1" max="500" step="0.5" class="narrow" placeholder="${esc(t("sizeAuto"))}">
      <span class="unit">${esc(t("sizeMm"))}</span>
      <label class="check"><input type="checkbox" id="crLock" checked> ${esc(t("sizeLock"))}</label></span></div>
    <div id="crImage" class="cr-pane">
      <div class="cr-line"><button class="secondary" id="crPick">${icon("image")}<span>${esc(t("chooseImage"))}</span></button><input type="file" id="crFile" accept="image/*,.pdf,application/pdf" hidden>
        <label id="crPageL" hidden>${esc(t("pdfPage"))} <input type="number" id="crPage" min="1" value="1" class="narrow"></label></div>
      <label class="check"><input type="checkbox" id="crBg" checked> ${esc(t("removeBg"))}</label>
      <label class="check"><input type="checkbox" id="crEdge" checked> ${esc(t("edgeOnly"))}</label>
      <div class="cr-line"><label>${esc(t("bgTolerance"))}</label><input type="range" id="crTol" min="2" max="100" value="30"><button class="secondary" id="crAuto">${esc(t("bgAuto"))}</button></div>
      <div class="hint">${esc(t("bgPick"))}</div>
      <div class="checker cr-prev"><canvas id="crCanvas" width="10" height="10"></canvas></div></div>
    <div id="crText" class="cr-pane" hidden>
      <textarea id="crTxt" rows="2" dir="auto" placeholder="${esc(t("typeHere"))}"></textarea>
      <div class="cr-line"><label>${esc(t("fontFamily"))}</label><select id="crFont">${FONTS.map((f) => `<option>${esc(f)}</option>`).join("")}</select>
        <label>${esc(t("textColorLbl"))}</label><input type="color" id="crColor" value="${kind === "signature" ? "#12307A" : "#C0392B"}"></div>
      <div class="checker cr-prev"><canvas id="crTextCanvas" width="10" height="10"></canvas></div></div>
    <div id="crDraw" class="cr-pane" hidden>
      <div class="cr-line"><label>${esc(t("textColorLbl"))}</label><input type="color" id="crPen" value="#12307A"><label>${esc(t("penThickness"))}</label><input type="range" id="crPenW" min="1" max="14" value="4"><button class="secondary" id="crClear">${esc(t("clearPad"))}</button></div>
      <div class="checker pad"><canvas id="crPad" width="720" height="260"></canvas></div><div class="hint">${esc(t("drawHere"))}</div></div>`;
  C.openModal(t("createItem"), body, [
    { label: t("cancel"), run: () => C.closeModal() },
    { label: t("addItem"), cls: "primary", run: save },
  ]);
  const q = (id) => $(id);
  q("modalBody").classList.add("wide");
  q("crName").value = "";
  q("crTabs").addEventListener("click", (e) => {
    const b = e.target.closest("[data-s]"); if (!b) return;
    source = b.dataset.s;
    q("crTabs").querySelectorAll("button").forEach((x) => x.classList.toggle("active", x === b));
    q("crImage").hidden = source !== "image"; q("crText").hidden = source !== "text"; q("crDraw").hidden = source !== "draw";
    if (source === "text") drawText();
  });

  // ---- image
  let srcCanvas = null, bg = [255, 255, 255];
  const cv = q("crCanvas");
  const refreshImage = () => {
    if (!srcCanvas) return;
    const out = q("crBg").checked ? removeBackground(srcCanvas, bg, +q("crTol").value, q("crEdge").checked) : srcCanvas;
    cv.width = out.width; cv.height = out.height;
    cv.getContext("2d").drawImage(out, 0, 0);
    cv.style.maxWidth = "100%"; cv.style.maxHeight = "220px";
  };
  q("crPick").addEventListener("click", () => q("crFile").click());
  const loadFile = async () => {
    const f = q("crFile").files[0]; if (!f) return;
    try {
      const r = await fileToCanvas(f, +q("crPage").value || 1);
      srcCanvas = r.canvas;
      q("crPageL").hidden = !r.pdf;
      if (r.pdf) q("crPage").max = r.pages;
      bg = guessBackground(srcCanvas);
      q("crBg").checked = !!bg;
    } catch (e) { console.warn(e); C.toast(t("imgFail")); return; }
    if (!q("crName").value) q("crName").value = f.name.replace(/\.[^.]+$/, "");
    refreshImage();
  };
  q("crFile").addEventListener("change", loadFile);
  q("crPage").addEventListener("change", loadFile);
  q("crEdge").addEventListener("change", refreshImage);
  q("crBg").addEventListener("change", refreshImage);
  q("crTol").addEventListener("input", refreshImage);
  q("crAuto").addEventListener("click", () => { if (srcCanvas) { bg = guessBackground(srcCanvas) || [255, 255, 255]; q("crBg").checked = true; refreshImage(); } });
  cv.addEventListener("click", (e) => {
    if (!srcCanvas) return;
    const r = cv.getBoundingClientRect();
    const x = Math.floor((e.clientX - r.left) / r.width * srcCanvas.width), y = Math.floor((e.clientY - r.top) / r.height * srcCanvas.height);
    const d = srcCanvas.getContext("2d").getImageData(Math.max(0, x), Math.max(0, y), 1, 1).data;
    bg = [d[0], d[1], d[2]]; q("crBg").checked = true; refreshImage();
  });

  // ---- text
  const drawText = () => {
    const txt = q("crTxt").value;
    const tc = q("crTextCanvas");
    const r = txt.trim() ? renderText(txt, q("crFont").value, q("crColor").value, 90) : null;
    if (!r) { tc.width = 10; tc.height = 10; tc.getContext("2d").clearRect(0, 0, 10, 10); result = null; return; }
    const im = new Image();
    im.onload = () => { tc.width = im.width; tc.height = im.height; tc.getContext("2d").drawImage(im, 0, 0); tc.style.maxWidth = "100%"; tc.style.maxHeight = "160px"; };
    im.src = r.png;
  };
  ["input", "change"].forEach((ev) => { q("crTxt").addEventListener(ev, drawText); q("crFont").addEventListener(ev, drawText); q("crColor").addEventListener(ev, drawText); });
  if (kind === "signature") q("crFont").value = "Segoe Script";

  // ---- draw
  const pad = q("crPad"), px = pad.getContext("2d");
  let down = false;
  const at = (e) => { const r = pad.getBoundingClientRect(); return [(e.clientX - r.left) * pad.width / r.width, (e.clientY - r.top) * pad.height / r.height]; };
  pad.addEventListener("pointerdown", (e) => { down = true; pad.setPointerCapture(e.pointerId); const [x, y] = at(e); px.strokeStyle = q("crPen").value; px.lineWidth = +q("crPenW").value; px.lineCap = px.lineJoin = "round"; px.beginPath(); px.moveTo(x, y); px.lineTo(x + 0.01, y); px.stroke(); });
  pad.addEventListener("pointermove", (e) => { if (!down) return; const [x, y] = at(e); px.lineTo(x, y); px.stroke(); px.beginPath(); px.moveTo(x, y); });
  const end = () => { down = false; };
  pad.addEventListener("pointerup", end); pad.addEventListener("pointercancel", end);
  q("crClear").addEventListener("click", () => px.clearRect(0, 0, pad.width, pad.height));

  // ---- size (mm): the size the item has when it is added to a page
  const peek = () => {
    if (source === "image") return srcCanvas ? finish(cv) : null;
    if (source === "text") { const txt = q("crTxt").value; return txt.trim() ? renderText(txt, q("crFont").value, q("crColor").value) : null; }
    return finish(pad);
  };
  const sizeSync = (from) => {
    if (!q("crLock").checked) return;
    const r = peek(); if (!r) return;
    const ratio = r.w / r.h, v = parseFloat(q(from === "W" ? "crW" : "crH").value);
    const other = q(from === "W" ? "crH" : "crW");
    other.value = v > 0 ? (from === "W" ? v / ratio : v * ratio).toFixed(1) : "";
  };
  q("crW").addEventListener("input", () => sizeSync("W"));
  q("crH").addEventListener("input", () => sizeSync("H"));
  q("crLock").addEventListener("change", () => { if (q("crLock").checked) sizeSync(q("crW").value ? "W" : "H"); });

  async function save() {
    let r = peek();
    if (!r) { C.toast(t("nothingToSave")); return; }
    const MM = 72 / 25.4, wv = parseFloat(q("crW").value), hv = parseFloat(q("crH").value), lock = q("crLock").checked, ratio = r.w / r.h;
    let defW, defH;
    if (wv > 0 && hv > 0 && !lock) { defW = wv * MM; defH = hv * MM; }
    else if (wv > 0) defW = wv * MM;
    else if (hv > 0) defW = hv * MM * ratio;
    try { r = await fitDensity(r, defW || 170); } catch { /* keep the picture as it is */ }
    const name = q("crName").value.trim() || (source === "text" ? q("crTxt").value.trim().split("\n")[0].slice(0, 24) : "") || t(kind === "stamp" ? "typeStamp" : "typeSignature");
    const item = { id: uid(), name, png: r.png, w: r.w, h: r.h, ...(defW ? { defW } : {}), ...(defH ? { defH } : {}) };
    curGroup().items.push(item);
    if (!saveLib()) { curGroup().items.pop(); C.toast(t("libSaveFail")); return; }
    C.closeModal(); renderStamps();
    if (C.active()) activateItem(item); else C.toast(t("itemAdded"));      // a new item is ready to place at once
  }
}

/** "Insert image" tool: choose a picture, then click on the page to place it. */
export function pickImage() {
  const tab = C.active(); if (!tab) return;
  const inp = document.createElement("input");
  inp.type = "file"; inp.accept = "image/*";
  inp.addEventListener("change", async () => {
    const f = inp.files[0]; if (!f) return;
    try {
      const { canvas } = await fileToCanvas(f);
      const png = canvas.toDataURL("image/png");
      const imgId = tab.ann.addImage(png);
      tab.ann.setTool("image", { id: null, name: f.name, imgId, w: canvas.width, h: canvas.height });
      C.toast(t("useItem"));
    } catch (e) { console.warn(e); C.toast(t("imgFail")); }
  });
  inp.click();
}
