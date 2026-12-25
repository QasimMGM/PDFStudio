// PDFStudio — quick tooltips. The web view's own `title` tooltip waits about half a second;
// this one reads the same `title` texts and shows them after ~120 ms.

const DELAY = 120;
let tip = null, timer = 0, cur = null;

function ensure() {
  if (tip) return tip;
  tip = document.createElement("div");
  tip.id = "pvtip"; tip.setAttribute("role", "tooltip"); tip.hidden = true;
  document.body.append(tip);
  return tip;
}
function hide() {
  clearTimeout(timer); timer = 0;
  if (tip) tip.hidden = true;
  if (cur && cur.dataset.tt != null) { if (!cur.hasAttribute("title")) cur.setAttribute("title", cur.dataset.tt); delete cur.dataset.tt; }
  cur = null;
}
function show(el) {
  const text = el.dataset.tt; if (!text) return;
  const t = ensure();
  t.textContent = text; t.hidden = false;
  const r = el.getBoundingClientRect(), tw = t.offsetWidth, th = t.offsetHeight;
  let x = r.left + r.width / 2 - tw / 2;
  x = Math.max(6, Math.min(innerWidth - tw - 6, x));
  let y = r.bottom + 8;
  if (y + th > innerHeight - 6) y = Math.max(6, r.top - th - 8);
  t.style.left = x + "px"; t.style.top = y + "px";
}

export function initTooltips() {
  document.addEventListener("mouseover", (e) => {
    const el = e.target.closest?.("[title], [data-tt]");
    if (!el || el === cur) return;
    hide();
    const text = el.getAttribute("title") ?? el.dataset.tt;
    if (!text || !text.trim()) return;
    cur = el; el.dataset.tt = text; el.removeAttribute("title");     // silence the slow native tooltip
    timer = setTimeout(() => { if (cur === el) show(el); }, DELAY);
  }, true);
  document.addEventListener("mouseout", (e) => { if (cur && !cur.contains(e.relatedTarget)) hide(); }, true);
  for (const ev of ["mousedown", "keydown", "wheel", "dragstart"]) document.addEventListener(ev, hide, true);
  window.addEventListener("blur", hide);
}
