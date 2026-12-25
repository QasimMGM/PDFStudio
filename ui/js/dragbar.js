// PDFStudio — makes a floating bar (find / redact) draggable by its top edge, like a Windows window.
// The position is remembered between uses; it is kept inside the area the bar floats in.

export function makeDraggable(bar, id) {
  const grip = document.createElement("div");
  grip.className = "bar-grip";
  bar.prepend(grip);
  const KEY = "pdfstudio.barpos." + id;
  const host = () => bar.offsetParent || bar.parentElement;
  const clamp = (x, y) => {
    const h = host(); if (!h) return [x, y];
    return [Math.min(Math.max(0, x), Math.max(0, h.clientWidth - bar.offsetWidth)), Math.min(Math.max(0, y), Math.max(0, h.clientHeight - 30))];
  };
  const put = (x, y) => { [x, y] = clamp(x, y); bar.style.insetInlineEnd = "auto"; bar.style.left = x + "px"; bar.style.top = y + "px"; return [x, y]; };
  const restore = () => {
    if (bar.hidden) return;
    try { const p = JSON.parse(localStorage.getItem(KEY) || "null"); if (p) put(p[0], p[1]); } catch { /* default place */ }
  };
  new MutationObserver(restore).observe(bar, { attributes: true, attributeFilter: ["hidden"] });
  window.addEventListener("resize", () => { if (!bar.hidden && bar.style.left) put(parseFloat(bar.style.left), parseFloat(bar.style.top)); });
  grip.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    const hb = host().getBoundingClientRect(), bb = bar.getBoundingClientRect();
    const dx = e.clientX - bb.left, dy = e.clientY - bb.top;
    let last = null;
    const move = (ev) => { last = put(ev.clientX - hb.left - dx, ev.clientY - hb.top - dy); };
    const up = () => {
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up);
      if (last) try { localStorage.setItem(KEY, JSON.stringify(last)); } catch { /* ignore */ }
    };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
  });
  grip.addEventListener("dblclick", () => {            // double-click the edge: back to the default place
    bar.style.left = ""; bar.style.top = ""; bar.style.insetInlineEnd = "";
    try { localStorage.removeItem(KEY); } catch { /* ignore */ }
  });
}
