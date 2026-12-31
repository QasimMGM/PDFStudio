// PDFStudio — bridge to the Windows side (Tauri). Falls back to plain browser
// features so the interface can also be tried in a normal browser.

const T = window.__TAURI__;
export const isTauri = !!(T && T.core);

function baseName(p) { return String(p).split(/[\\/]/).pop(); }

/** Word / Excel / PowerPoint files that are converted to PDF by the installed Microsoft Office. */
export const OFFICE_EXT = ["docx", "doc", "rtf", "odt", "xlsx", "xls", "xlsm", "ods", "csv", "pptx", "ppt", "pps", "odp"];
export const isOfficeName = (n) => OFFICE_EXT.includes(String(n).split(".").pop().toLowerCase());
/** Pictures that the tools turn into PDF pages. */
export const IMAGE_EXT = ["jpg", "jpeg", "png", "webp", "bmp", "gif"];
export const isImageName = (n) => IMAGE_EXT.includes(String(n).split(".").pop().toLowerCase());

/** Convert an Office file (by path) to PDF bytes. Rejects with a short code: NO_APP:<name>, PASSWORD, EMPTY, TIMEOUT, UNSUPPORTED, FAILED:<text>. */
export async function convertOffice(path) {
  if (!isTauri) throw "UNSUPPORTED";
  const buf = await T.core.invoke("convert_office", { path });
  return new Uint8Array(buf);
}

/** Ask the user for PDF (or Office) files. Returns [{name, path?, file?}] */
export async function pickPdfFiles(opts = {}) {
  if (isTauri) {
    const res = await T.dialog.open({
      multiple: true,
      directory: false,
      filters: opts.pdfOnly ? [{ name: "PDF", extensions: ["pdf", "PDF"] }] : opts.tools ? [
        { name: "PDF / Office / Images", extensions: ["pdf", ...OFFICE_EXT, ...IMAGE_EXT] },
        { name: "PDF", extensions: ["pdf", "PDF"] },
      ] : [
        { name: "PDF / Office", extensions: ["pdf", ...OFFICE_EXT] },
        { name: "PDF", extensions: ["pdf", "PDF"] },
      ],
    });
    if (!res) return [];
    const list = Array.isArray(res) ? res : [res];
    return list.map((p) => ({ name: baseName(p), path: p }));
  }
  return new Promise((resolve) => {
    const input = document.getElementById("fileInput");
    input.value = "";
    if (!input.dataset.acc) input.dataset.acc = input.accept;
    input.accept = opts.tools ? input.dataset.acc + "," + IMAGE_EXT.map((x) => "." + x).join(",") + ",image/*" : input.dataset.acc;
    input.onchange = () => resolve([...input.files].map((f) => ({ name: f.name, file: f })));
    input.click();
  });
}

/** Read the bytes of a file reference ({path} or {file}). */
export async function readBytes(ref) {
  if (ref.file) return new Uint8Array(await ref.file.arrayBuffer());
  if (isTauri && ref.path) {
    const buf = await T.core.invoke("read_file", { path: ref.path });
    return new Uint8Array(buf);
  }
  throw new Error("No file source");
}

export async function fileInfo(path) {
  if (!isTauri || !path) return null;
  try { return await T.core.invoke("file_info", { path }); } catch { return null; }
}

/** Step 1 of printing: the Windows print dialog. Resolves to the number of pages that will be printed (0 = the user cancelled). */
export async function printBegin(bytes, title, page, printer = "") {
  const headers = { title: encodeURIComponent(title || ""), page: String(page || 1) };
  if (printer) headers.printer = encodeURIComponent(printer);
  return await T.core.invoke("print_begin", bytes, { headers });
}
/** Step 2: sends the chosen job to the printer. */
export async function printRun() { return await T.core.invoke("print_run"); }
/** null = started normally; "" = started by the Print verb (ask in the dialog); a name = started by "printto" for that printer. */
export async function startupPrint() {
  if (!isTauri) return null;
  try { return await T.core.invoke("startup_print"); } catch { return null; }
}

export async function startupFiles() {
  if (!isTauri) return [];
  try {
    const list = await T.core.invoke("startup_files");
    return list.map((p) => ({ name: baseName(p), path: p }));
  } catch { return []; }
}

const WIN_KEY = "pdfstudio.window";
function readWinState() {
  try { return JSON.parse(localStorage.getItem(WIN_KEY)) || {}; } catch { return {}; }
}
function writeWinState(s) {
  try { localStorage.setItem(WIN_KEY, JSON.stringify(s)); } catch { /* ignore */ }
}

/**
 * The window starts hidden (tauri.conf.json: visible=false). Put it back the way the
 * user left it (size, maximized), then show it, so nothing flashes on screen.
 * Always ends by showing the window, even if something above fails.
 */
export async function restoreWindow() {
  if (!isTauri) return;
  const w = T.window.getCurrentWindow();
  try {
    const s = readWinState();
    const LS = T.dpi && T.dpi.LogicalSize;
    if (LS && s.w >= 600 && s.h >= 400 && s.w < 10000 && s.h < 10000) {
      try { await w.setSize(new LS(Math.round(s.w), Math.round(s.h))); } catch (e) { console.warn(e); }
      try { await w.center(); } catch (e) { console.warn(e); }
    }
    if (s.max) { try { await w.maximize(); } catch (e) { console.warn(e); } }
  } catch (e) { console.warn(e); }
  try { await w.show(); } catch (e) { console.warn(e); }
}

/** Remember the window size and whether it is maximized. */
export async function watchWindow() {
  if (!isTauri) return;
  const w = T.window.getCurrentWindow();
  let timer = null;
  const save = async () => {
    try {
      const max = await w.isMaximized();
      const s = readWinState();
      s.max = !!max;
      if (!max && !(await w.isMinimized())) {
        const f = await w.scaleFactor();
        const sz = await w.innerSize();
        if (sz.width > 0 && sz.height > 0) { s.w = Math.round(sz.width / f); s.h = Math.round(sz.height / f); }
      }
      writeWinState(s);
    } catch (e) { console.warn(e); }
  };
  const later = () => { clearTimeout(timer); timer = setTimeout(save, 350); };
  try { await w.onResized(later); } catch (e) { console.warn(e); }
}

export async function setWindowTitle(title) {
  document.title = title;
  if (!isTauri) return;
  try { await T.window.getCurrentWindow().setTitle(title); } catch { /* ignore */ }
}

/** Files dropped from Windows Explorer. cb(refs), plus hover enter/leave. */
export function onFileDrop(cb, onHover) {
  if (isTauri && T.event) {
    T.event.listen("tauri://drag-enter", () => onHover(true));
    T.event.listen("tauri://drag-leave", () => onHover(false));
    T.event.listen("tauri://drag-drop", (e) => {
      onHover(false);
      const paths = (e.payload && e.payload.paths) || [];
      cb(paths.map((p) => ({ name: baseName(p), path: p })));
    });
    return;
  }
  let depth = 0;
  window.addEventListener("dragenter", (e) => { e.preventDefault(); depth++; onHover(true); });
  window.addEventListener("dragleave", () => { depth = Math.max(0, depth - 1); if (!depth) onHover(false); });
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => {
    e.preventDefault(); depth = 0; onHover(false);
    const files = [...(e.dataTransfer?.files || [])];
    cb(files.map((f) => ({ name: f.name, file: f })));
  });
}

export function canReopen(ref) { return isTauri && !!ref.path; }

/** Open a web address in the system browser. */
export async function openUrl(url) {
  if (isTauri) { try { await T.core.invoke("open_url", { url }); return; } catch (e) { console.warn(e); } }
  window.open(url, "_blank", "noopener");
}

/** Ask where to save a PDF. Returns a path (Tauri), a name (browser) or null. */
export async function savePdfDialog(defaultName) {
  if (isTauri) {
    const r = await T.dialog.save({ defaultPath: defaultName, filters: [{ name: "PDF", extensions: ["pdf"] }] });
    return r || null;
  }
  return defaultName;
}

/** Ask where to save a backup file (.json). Returns a path (Tauri), a name (browser) or null. */
export async function saveBackupDialog(defaultName) {
  if (isTauri) {
    const r = await T.dialog.save({ defaultPath: defaultName, filters: [{ name: "PDFStudio backup", extensions: ["json"] }] });
    return r || null;
  }
  return defaultName;
}
/** Ask for a backup file; returns its text, or null when nothing was chosen. */
export async function pickBackupText() {
  if (isTauri) {
    const r = await T.dialog.open({ multiple: false, directory: false, filters: [{ name: "PDFStudio backup", extensions: ["json"] }] });
    if (!r) return null;
    const buf = await T.core.invoke("read_file", { path: Array.isArray(r) ? r[0] : r });
    return new TextDecoder().decode(new Uint8Array(buf));
  }
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file"; input.accept = ".json,application/json";
    input.onchange = async () => resolve(input.files[0] ? await input.files[0].text() : null);
    input.addEventListener("cancel", () => resolve(null));
    input.click();
  });
}

/** Write bytes to a path (Tauri) or offer them as a download (browser). Returns the final path/name. */
export async function writeBytes(path, bytes) {
  if (isTauri) {
    await T.core.invoke("write_file", bytes, { headers: { path: encodeURIComponent(path) } });
    return path;
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([bytes], { type: /\.json$/i.test(path) ? "application/json" : "application/pdf" }));
  a.download = path.split(/[\\/]/).pop();
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  return path;
}

// ------------------------------------------------------------------ fonts
/** Installed TrueType fonts: [{family, style, full, ps, path, index, bold, italic}] (empty in a browser). */
export async function listSystemFonts(dirs = []) {
  if (!isTauri) return [];
  try { await T.core.invoke("set_font_dirs", { dirs }); } catch (e) { console.warn(e); }
  try { return await T.core.invoke("list_fonts"); } catch (e) { console.warn(e); return []; }
}

/** Ask for a font file. Returns [{...face}] read from it (path-based), or null if cancelled. */
export async function pickFontFile() {
  if (!isTauri) return null;
  const res = await T.dialog.open({ multiple: false, directory: false, filters: [{ name: "TrueType", extensions: ["ttf", "ttc", "TTF", "TTC"] }] });
  if (!res) return null;
  const path = Array.isArray(res) ? res[0] : res;
  try { return await T.core.invoke("font_file_faces", { path }); } catch (e) { console.warn(e); return []; }
}

/** Start reading the shape fingerprints of installed fonts in the background. */
export async function warmFonts() {
  if (!isTauri) return;
  try { await T.core.invoke("warm_fonts"); } catch (e) { console.warn(e); }
}

/** Which installed fonts look most like this font file: [{family, style, score 0..1}] best first. */
export async function matchFontByShape(bytes, ar) {
  if (!isTauri || !bytes || !bytes.length) return [];
  try { return await T.core.invoke("match_font", bytes, { headers: { "x-ar": ar ? "1" : "0" } }); } catch (e) { console.warn(e); return []; }
}

/** Ask for a folder. Returns its path, or null if cancelled. */
export async function pickFolder() {
  if (!isTauri) return null;
  const res = await T.dialog.open({ multiple: false, directory: true });
  if (!res) return null;
  return Array.isArray(res) ? res[0] : res;
}

/** The PDF files directly inside a folder (sorted by name). */
export async function listPdfs(dir) {
  if (!isTauri) return [];
  try { return await T.core.invoke("list_pdfs", { dir }); } catch (e) { console.warn(e); return []; }
}
/** Show a folder in Windows Explorer. */
export async function openFolder(dir) {
  if (!isTauri || !dir) return;
  try { await T.core.invoke("open_folder", { path: dir }); } catch (e) { console.warn(e); }
}

// ---- closing the program with unsaved changes
let lastDirty = false;
/** Tell the Windows side (or the browser) whether anything is unsaved. */
export function setDirty(d) {
  d = !!d;
  if (d === lastDirty) return;
  lastDirty = d;
  if (isTauri) T.core.invoke("set_dirty", { dirty: d }).catch(() => {});
  else window.onbeforeunload = d ? (e) => { e.preventDefault(); e.returnValue = ""; return ""; } : null;
}
/** cb() runs when the user tries to close the program while something is unsaved. */
export async function onCloseRequest(cb) {
  if (!isTauri || !T.event) return;
  try {
    await T.event.listen("close-requested", async () => {
      try { await T.core.invoke("ack_close"); } catch { /* ignore */ }
      cb();
    });
  } catch (e) { console.warn(e); }
}
export async function quitApp() {
  if (isTauri) { try { await T.core.invoke("quit_app"); } catch (e) { console.warn(e); } }
  else { lastDirty = false; window.onbeforeunload = null; window.close(); }
}

/** Window buttons of our own title bar (the Windows one is switched off). Close goes through the normal close request, so unsaved work is still asked about. */
export async function initWindowControls(maxTitle, restoreTitle) {
  if (!isTauri) return;
  const w = T.window.getCurrentWindow(), box = document.getElementById("winctl");
  if (!box) return;
  box.hidden = false;
  const maxBtn = document.getElementById("wcMax");
  const ICON_MAX = maxBtn.innerHTML;
  const ICON_RES = '<svg viewBox="0 0 12 12" width="12" height="12"><path d="M3.6 3.6V2.2h6.2v6.2H8.4M2.2 3.6h6.2v6.2H2.2z" stroke="currentColor" stroke-width="1.2" fill="none"/></svg>';
  const sync = async () => {
    try { const m = await w.isMaximized(); maxBtn.innerHTML = m ? ICON_RES : ICON_MAX; maxBtn.title = m ? restoreTitle() : maxTitle(); document.body.classList.toggle("max", m); } catch { /* ignore */ }
  };
  document.getElementById("wcMin").onclick = () => w.minimize().catch(console.warn);
  maxBtn.onclick = () => w.toggleMaximize().then(sync).catch(console.warn);
  document.getElementById("wcClose").onclick = () => w.close().catch(console.warn);
  try { await w.onResized(() => { clearTimeout(initWindowControls._t); initWindowControls._t = setTimeout(sync, 120); }); } catch { /* ignore */ }
  sync();
}
