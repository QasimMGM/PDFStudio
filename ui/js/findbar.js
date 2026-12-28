// PDFStudio — Find & Replace bar of the Edit mode (Ctrl+H).
// Searches the text of the lines as they would be saved and replaces through ordinary edit records
// (same font/size/colour as the line, one undo step per action).

import { t } from "./i18n.js";
import { makeDraggable } from "./dragbar.js";

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

export function initFindBar({ host, getTab, isEdit, toast, goToPage }) {
  const bar = document.createElement("div");
  bar.id = "findbar"; bar.hidden = true;
  bar.innerHTML = `
    <div class="fb-row">
      <input id="fbFind" type="text" spellcheck="false" data-i18n-ph="fbFind">
      <button class="fb-btn" id="fbPrev">‹</button>
      <button class="fb-btn" id="fbNext">›</button>
      <span id="fbCount" class="fb-count"></span>
      <button class="fb-btn" id="fbClose">✕</button>
    </div>
    <div class="fb-row">
      <input id="fbRepl" type="text" spellcheck="false" data-i18n-ph="fbReplace">
      <button class="fb-txt" id="fbOne"></button>
      <button class="fb-txt" id="fbAll"></button>
    </div>
    <div class="fb-row fb-opts">
      <label><input type="checkbox" id="fbLoose" checked><span id="fbLooseT"></span></label>
    </div>
    <div id="fbSnip" class="fb-snip"></div>`;
  host.append(bar);
  makeDraggable(bar, "find");
  const $ = (id) => bar.querySelector("#" + id);
  const st = { hits: [], i: -1, tab: null, run: 0 };

  function labels() {
    $("fbFind").placeholder = t("fbFind"); $("fbRepl").placeholder = t("fbReplace");
    $("fbOne").textContent = t("fbReplaceOne"); $("fbAll").textContent = t("fbReplaceAll");
    $("fbLooseT").textContent = t("fbLoose");
    $("fbPrev").title = t("fbPrev"); $("fbNext").title = t("fbNext"); $("fbClose").title = t("fbClose");
  }

  function show() {
    const tab = getTab(); if (!tab || !isEdit()) return;
    labels(); bar.hidden = false; st.tab = tab;
    const f = $("fbFind"); f.focus(); f.select();
    if (f.value) refresh();
  }
  function hide() {
    if (bar.contains(document.activeElement)) document.activeElement.blur();
    bar.hidden = true;
    st.run++;
    const tab = st.tab || getTab(); tab?.edits.clearHits();
    st.hits = []; st.i = -1;
  }

  async function paint(go) {
    const tab = getTab(); if (!tab) return;
    const cur = st.hits[st.i];
    $("fbCount").textContent = st.hits.length ? `${st.i + 1} / ${st.hits.length}` : ($("fbFind").value ? t("searchNone") : "");
    $("fbSnip").innerHTML = cur ? `${esc(cur.before)}<mark>${esc(cur.match)}</mark>${esc(cur.after)}` : "";
    $("fbOne").disabled = !cur; $("fbAll").disabled = !st.hits.length;
    if (go && cur) {
      // first bring the page up, wait for its layout, then centre the line that holds the result
      if (!tab.edits.hitVisible(cur)) {
        goToPage(cur.page);
        const id = st.run; await new Promise((r) => setTimeout(r, 160));
        if (id !== st.run || st.hits[st.i] !== cur) return;
      }
    }
    tab.edits.setHits(st.hits, cur);
  }

  async function refresh(keepAfter) {
    const tab = getTab(); if (!tab) return;
    st.tab = tab;
    const id = ++st.run;
    const q = $("fbFind").value;
    if (!q.trim()) { st.hits = []; st.i = -1; paint(false); return; }
    $("fbCount").textContent = t("searching", { p: 0 });
    const hits = await tab.edits.findText(q, $("fbLoose").checked);
    if (id !== st.run) return;
    st.hits = hits;
    if (!hits.length) st.i = -1;
    else if (keepAfter !== undefined) st.i = Math.min(Math.max(0, keepAfter), hits.length - 1);
    else { const cp = tab.view.current; const j = hits.findIndex((h) => h.page >= cp); st.i = j < 0 ? 0 : j; }
    paint(true);
  }

  function step(d) {
    if (!st.hits.length) return;
    st.i = (st.i + d + st.hits.length) % st.hits.length;
    paint(true);
  }

  async function replaceOne() {
    const tab = getTab(); const cur = st.hits[st.i]; if (!tab || !cur) return;
    const repl = $("fbRepl").value;
    const before = st.i;
    // matches that lie inside the new text are skipped (no endless loop for "a" → "aa")
    await tab.edits.replaceHits([cur], repl);
    const q = $("fbFind").value;
    const hits = await tab.edits.findText(q, $("fbLoose").checked);
    st.hits = hits;
    let inside = 0;
    for (const h of hits) if (h.key === cur.key && h.start >= cur.start && h.start < cur.start + repl.length) inside++;
    st.i = hits.length ? Math.min(before + inside, hits.length - 1) : -1;
    paint(true);
  }

  async function replaceAll() {
    const tab = getTab(); if (!tab || !st.hits.length) return;
    const n = await tab.edits.replaceHits(st.hits, $("fbRepl").value);
    toast(t("fbDone", { n }));
    st.hits = []; st.i = -1;
    await refresh();
  }

  $("fbFind").addEventListener("input", () => { clearTimeout(initFindBar.tm); initFindBar.tm = setTimeout(() => refresh(), 250); });
  $("fbLoose").addEventListener("change", () => refresh());
  $("fbNext").addEventListener("click", () => step(1));
  $("fbPrev").addEventListener("click", () => step(-1));
  $("fbOne").addEventListener("click", replaceOne);
  $("fbAll").addEventListener("click", replaceAll);
  $("fbClose").addEventListener("click", hide);
  bar.addEventListener("keydown", (e) => {
    if (e.target.matches("input[type=text]") && !(e.ctrlKey && e.code === "KeyH")) e.stopPropagation();
    if (e.key === "Escape") { e.preventDefault(); hide(); }
    else if (e.key === "Enter") {
      e.preventDefault();
      if (e.target.id === "fbRepl") replaceOne();
      else if (e.target.id === "fbFind") { clearTimeout(initFindBar.tm); if (st.run && !st.hits.length) refresh(); else step(e.shiftKey ? -1 : 1); }
    }
  });
  return { show, hide, refresh, get open() { return !bar.hidden; }, relabel: labels };
}
