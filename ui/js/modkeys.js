// PDFStudio — modifier keys that behave the same for the left and the right Alt.
// With an Arabic (or any AltGr) layout on Windows the right Alt is "AltGraph": the system also reports a
// fake Ctrl with it. Here the right Alt counts as a plain Alt, and the fake Ctrl is ignored.

let altGr = false;        // AltGraph is held
let fakeCtrl = false;     // the Ctrl that Windows adds to AltGraph is down
let rightCtrl = false;     // ControlRight is held
let altAt = 0;
let ctrlAt = 0;           // when the last ControlLeft went down

function onKey(e, down) {
  const t = e.timeStamp;
  if (e.code === "ControlRight") { rightCtrl = down; if (down) fakeCtrl = false; }   // the right Ctrl is never the fake one
  if (e.code === "ControlLeft") {
    if (down) {
      if (!e.repeat) { ctrlAt = t; if (altGr && t - altAt > 12) fakeCtrl = false; }   // pressed after AltGr: a real one
    } else fakeCtrl = false;
  }
  if (e.code === "AltRight" || e.key === "AltGraph") {
    if (down) {
      altGr = true; if (!e.repeat) altAt = t;
      // Windows sends ControlLeft immediately before AltRight; a Ctrl that was already held earlier is a real one
      if (ctrlAt && t - ctrlAt < 12 && !e.repeat) fakeCtrl = true;
    } else { altGr = false; fakeCtrl = false; }
  }
  if (!down && e.getModifierState && !e.getModifierState("AltGraph") && e.code !== "AltRight") altGr = false;
}
addEventListener("keydown", (e) => onKey(e, true), true);
addEventListener("keyup", (e) => onKey(e, false), true);
addEventListener("blur", () => { altGr = false; fakeCtrl = false; rightCtrl = false; });

const gr = (e) => altGr || (e.getModifierState && e.getModifierState("AltGraph"));

export const isAlt = (e) => !!(e.altKey || gr(e));
export const isCtrl = (e) => !!((e.ctrlKey && !(gr(e) && fakeCtrl && !rightCtrl)) || e.metaKey);
/** Alt key name for a keydown/keyup event (left or right) */
export const isAltKeyEvent = (e) => e.key === "Alt" || e.key === "AltGraph" || e.code === "AltLeft" || e.code === "AltRight";
