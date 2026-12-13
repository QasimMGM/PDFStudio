// PDFStudio — eyedropper: dropper-shaped cursor plus a magnifier ring that shows
// the pixels under the pointer. It stays active after each pick and ends when the
// dropper button is pressed again, with a right click, or with Esc.

const SVG = (stroke, w) => `<path d='M14 6l4 4M5 19l1-4 9-9 3 3-9 9zM16 4l1-1a2.1 2.1 0 0 1 3 3l-1 1' fill='none' stroke='${stroke}' stroke-width='${w}' stroke-linecap='round' stroke-linejoin='round'/>`;
const CURSOR = "data:image/svg+xml;utf8," + encodeURIComponent(
  `<svg xmlns='http://www.w3.org/2000/svg' width='28' height='28' viewBox='0 0 24 24'>${SVG("white", 4.5)}${SVG("black", 2)}</svg>`);

let st = null;   // { onPick, btn, loupe, ctx, last }
const R = 5;     // loupe shows (2R+1)² pixels
const CELL = 12;

function ensureStyle() {
  if (document.getElementById("eyedropStyle")) return;
  const s = document.createElement("style");
  s.id = "eyedropStyle";
  s.textContent = `body.eyedropping, body.eyedropping * { cursor: url("${CURSOR}") 3 25, crosshair !important; user-select: none !important; }
  .eyeloupe { position: fixed; z-index: 10000; pointer-events: none; width: ${(2 * R + 1) * CELL}px; border-radius: 50%; overflow: visible; }
  .eyeloupe canvas { display: block; border-radius: 50%; border: 3px solid #fff; box-shadow: 0 0 0 1.5px #333, 0 6px 18px rgba(0,0,0,.35); }
  .eyeloupe .hex { position: absolute; left: 50%; bottom: -26px; transform: translateX(-50%); background: #222; color: #fff; font: 12px/1 ui-monospace, Consolas, monospace; padding: 4px 7px; border-radius: 6px; white-space: nowrap; direction: ltr; }
  .dropper.on { background: var(--accent-soft); color: var(--accent); border-color: var(--accent); }`;
  document.head.append(s);
}

export function isActive() { return !!st; }
export function activeButton() { return st?.btn || null; }

export function start(btn, onPick) {
  stop();
  ensureStyle();
  const loupe = document.createElement("div");
  loupe.className = "eyeloupe";
  const cv = document.createElement("canvas");
  cv.width = cv.height = (2 * R + 1) * CELL;
  const hex = document.createElement("div"); hex.className = "hex";
  loupe.append(cv, hex);
  loupe.hidden = true;
  document.body.append(loupe);
  document.body.classList.add("eyedropping");
  btn?.classList.add("on");
  st = { btn, onPick, loupe, cv, hex, ctx: cv.getContext("2d"), last: null };
  document.addEventListener("mousemove", onMove, true);
  document.addEventListener("pointerdown", swallow, true);
  document.addEventListener("mousedown", swallow, true);
  document.addEventListener("click", onClick, true);
  document.addEventListener("contextmenu", onCtx, true);
  document.addEventListener("keydown", onKey, true);
}

export function stop() {
  if (!st) return;
  document.removeEventListener("mousemove", onMove, true);
  document.removeEventListener("pointerdown", swallow, true);
  document.removeEventListener("mousedown", swallow, true);
  document.removeEventListener("click", onClick, true);
  document.removeEventListener("contextmenu", onCtx, true);
  document.removeEventListener("keydown", onKey, true);
  document.body.classList.remove("eyedropping");
  st.loupe.remove();
  st.btn?.classList.remove("on");
  st = null;
}

const isDropBtn = (e) => e.target.closest?.("[data-drop]");

function swallow(e) { if (isDropBtn(e)) return; e.preventDefault(); e.stopPropagation(); }
function onCtx(e) { e.preventDefault(); e.stopPropagation(); stop(); }
function onKey(e) { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); stop(); } }

/** Pixel colour under a screen point, taken from the page pictures. */
function sample(x, y) {
  for (const el of document.elementsFromPoint(x, y)) {
    if (el.tagName !== "CANVAS" || !el.closest(".page")) continue;
    const r = el.getBoundingClientRect();
    const sx = Math.floor((x - r.left) * el.width / r.width), sy = Math.floor((y - r.top) * el.height / r.height);
    return { cv: el, sx, sy };
  }
  return null;
}
const hx = (d) => "#" + [d[0], d[1], d[2]].map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase();

function onMove(e) {
  if (!st) return;
  const l = st.loupe;
  const s = sample(e.clientX, e.clientY);
  if (!s) { l.hidden = true; st.last = null; return; }
  l.hidden = false;
  const size = (2 * R + 1);
  let data;
  try { data = s.cv.getContext("2d").getImageData(s.sx - R, s.sy - R, size, size).data; } catch { l.hidden = true; return; }
  const c = st.ctx;
  c.save();
  c.clearRect(0, 0, size * CELL, size * CELL);
  c.beginPath(); c.arc(size * CELL / 2, size * CELL / 2, size * CELL / 2, 0, Math.PI * 2); c.clip();
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    const k = (j * size + i) * 4;
    c.fillStyle = `rgb(${data[k]},${data[k + 1]},${data[k + 2]})`;
    c.fillRect(i * CELL, j * CELL, CELL, CELL);
  }
  c.restore();
  c.strokeStyle = "#000"; c.lineWidth = 2; c.strokeRect(R * CELL + 1, R * CELL + 1, CELL - 2, CELL - 2);
  c.strokeStyle = "#fff"; c.lineWidth = 1; c.strokeRect(R * CELL + 2.5, R * CELL + 2.5, CELL - 5, CELL - 5);
  const k = (R * size + R) * 4;
  st.last = hx([data[k], data[k + 1], data[k + 2]]);
  st.hex.textContent = st.last;
  const w = (2 * R + 1) * CELL;
  let lx = e.clientX + 22, ly = e.clientY + 22;
  if (lx + w > innerWidth) lx = e.clientX - w - 14;
  if (ly + w + 30 > innerHeight) ly = e.clientY - w - 14;
  l.style.left = lx + "px"; l.style.top = ly + "px";
}

function onClick(e) {
  if (!st) return;
  if (isDropBtn(e)) { e.preventDefault(); e.stopPropagation(); stop(); return; }
  e.preventDefault(); e.stopPropagation();
  onMove(e);
  if (st.last) st.onPick(st.last);
}
