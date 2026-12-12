// PDFStudio — bridge to the Windows side (Tauri). Falls back to plain browser
// features so the interface can also be tried in a normal browser.

const T = window.__TAURI__;
export const isTauri = !!(T && T.core);

function baseName(p) { return String(p).split(/[\\/]/).pop(); }

/** Ask the user for PDF files. Returns [{name, path?, file?}] */
export async function pickPdfFiles() {
  if (isTauri) {
    const res = await T.dialog.open({
      multiple: true,
      directory: false,
      filters: [{ name: "PDF", extensions: ["pdf", "PDF"] }],
    });
    if (!res) return [];
    const list = Array.isArray(res) ? res : [res];
    return list.map((p) => ({ name: baseName(p), path: p }));
  }
  return new Promise((resolve) => {
    const input = document.getElementById("fileInput");
    input.value = "";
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

export async function startupFiles() {
  if (!isTauri) return [];
  try {
    const list = await T.core.invoke("startup_files");
    return list.map((p) => ({ name: baseName(p), path: p }));
  } catch { return []; }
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
