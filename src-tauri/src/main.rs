// PDFStudio - Rust side.
// The UI (ui/) does the rendering with pdf.js; Rust gives it access to files.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod fonts;
mod office;
mod print;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};

/// The UI tells us whether any open file has unsaved changes. Closing the window then asks the UI first.
static DIRTY: AtomicBool = AtomicBool::new(false);
/// Set by the UI as soon as it has seen a close request (so a stuck UI can never keep the program open).
static ACKED: AtomicBool = AtomicBool::new(false);

#[tauri::command]
fn set_dirty(dirty: bool) {
    DIRTY.store(dirty, Ordering::SeqCst);
}

#[tauri::command]
fn ack_close() {
    ACKED.store(true, Ordering::SeqCst);
}

/// Really quit (after the user answered the question).
#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    app.exit(0);
}

/// Read a whole file and hand it to the UI as raw bytes (ArrayBuffer in JS).
#[tauri::command]
fn read_file(path: String) -> Result<tauri::ipc::Response, String> {
    std::fs::read(&path)
        .map(tauri::ipc::Response::new)
        .map_err(|e| format!("{}: {}", path, e))
}

/// Write bytes to a file. The bytes arrive as the raw request body and the
/// target path (percent-encoded) in the `path` header. Writes to a temporary
/// file first, then replaces the target, so a failed save never leaves a
/// half-written PDF behind.
#[tauri::command]
fn write_file(request: tauri::ipc::Request) -> Result<(), String> {
    let data = match request.body() {
        tauri::ipc::InvokeBody::Raw(d) => d,
        _ => return Err("expected raw bytes".to_string()),
    };
    let encoded = request
        .headers()
        .get("path")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| "missing path".to_string())?;
    let path = percent_decode(encoded);
    let target = PathBuf::from(&path);
    if let Some(parent) = target.parent() {
        // a folder that is not there yet is made (the pictures of a file go into a folder named like the file)
        std::fs::create_dir_all(parent).map_err(|e| format!("{}: {}", parent.display(), e))?;
    }
    let tmp = target.with_extension("pdfstudio-tmp");
    std::fs::write(&tmp, data).map_err(|e| format!("{}: {}", path, e))?;
    std::fs::rename(&tmp, &target).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("{}: {}", path, e)
    })
}

/// Open a web or mail address in the default program (anything else is refused).
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    // only web and mail addresses; nothing a PDF could use to start a program or open a local file
    let low = url.to_lowercase();
    let ok = low.starts_with("https://") || low.starts_with("http://") || low.starts_with("mailto:");
    if !ok || url.len() > 4000 || url.chars().any(|c| c.is_control() || c == '"' || c == '<' || c == '>' || c == '|' || c == '^') {
        return Err("blocked".to_string());
    }
    std::process::Command::new("explorer")
        .arg(&url)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 3 <= b.len() {
            let h = std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|x| u8::from_str_radix(x, 16).ok());
            if let Some(v) = h {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Basic information about a file (size in bytes, modified time in ms).
#[derive(serde::Serialize)]
struct FileInfo {
    size: u64,
    modified: u64,
    exists: bool,
}

#[tauri::command]
fn file_info(path: String) -> FileInfo {
    match std::fs::metadata(&path) {
        Ok(m) => FileInfo {
            size: m.len(),
            modified: m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0),
            exists: true,
        },
        Err(_) => FileInfo { size: 0, modified: 0, exists: false },
    }
}

/// The PDF files directly inside a folder, sorted by name (used by the Tools tab to add a whole folder).
#[tauri::command]
fn list_pdfs(dir: String) -> Result<Vec<String>, String> {
    let rd = std::fs::read_dir(&dir).map_err(|e| format!("{}: {}", dir, e))?;
    let mut out: Vec<String> = rd
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| {
            p.is_file()
                && p.extension()
                    .map(|x| x.to_string_lossy().to_lowercase() == "pdf")
                    .unwrap_or(false)
        })
        .map(|p| p.to_string_lossy().into_owned())
        .collect();
    out.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()));
    Ok(out)
}

/// Show a folder in Windows Explorer (only existing folders).
#[tauri::command]
fn open_folder(path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if !p.is_dir() {
        return Err("not a folder".to_string());
    }
    std::process::Command::new("explorer")
        .arg(&p)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// PDF files passed on the command line (double-click / "Open with").
#[tauri::command]
fn startup_files() -> Vec<String> {
    std::env::args()
        .skip(1)
        .filter(|a| !a.starts_with('-'))
        .filter(|a| a.to_lowercase().ends_with(".pdf"))
        .collect()
}

/// Step 1 of printing: the Windows print dialog. The body is the PDF (with the UI's annotations and edits in it); the headers
/// carry the title, the shown page and, for the "printto" verb, the printer. Returns how many pages will be printed (0 = cancelled).
/// A command that is not async runs on the main thread, which is what the dialog needs.
#[tauri::command]
fn print_begin(window: tauri::WebviewWindow, request: tauri::ipc::Request) -> Result<u32, String> {
    let data = match request.body() {
        tauri::ipc::InvokeBody::Raw(d) => d.clone(),
        _ => return Err("expected raw bytes".to_string()),
    };
    let header = |name: &str| request.headers().get(name).and_then(|v| v.to_str().ok()).map(percent_decode).unwrap_or_default();
    let title = header("title");
    let current: u32 = header("page").parse().unwrap_or(1);
    let printer = header("printer");
    #[cfg(windows)]
    let hwnd = window.hwnd().map(|h| h.0 as usize).unwrap_or(0);
    #[cfg(not(windows))]
    let hwnd = { let _ = &window; 0usize };
    print::begin(hwnd, data, if title.is_empty() { "PDFStudio".to_string() } else { title }, current, if printer.is_empty() { None } else { Some(printer) })
}

/// Step 2: send the job chosen in the dialog to the printer (on a worker thread, so the window keeps working).
#[tauri::command]
async fn print_run() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(print::run).await.map_err(|e| e.to_string())?
}

/// Started by the "print" / "printto" verb of the file association: "" = ask in the dialog, a name = that printer.
#[tauri::command]
fn startup_print() -> Option<String> {
    let args: Vec<String> = std::env::args().collect();
    if let Some(i) = args.iter().position(|a| a.eq_ignore_ascii_case("--printto")) {
        // --printto "file" "printer" ["driver" "port"]
        return Some(args.get(i + 2).cloned().unwrap_or_default());
    }
    if args.iter().any(|a| a.eq_ignore_ascii_case("--print")) { return Some(String::new()); }
    None
}

/// Installed TrueType fonts (Windows font folders). Runs on a worker thread so the window never waits.
#[tauri::command]
async fn list_fonts() -> Result<Vec<fonts::FontFace>, String> {
    tauri::async_runtime::spawn_blocking(fonts::list_installed).await.map_err(|e| e.to_string())
}

/// Extra font folders chosen in the settings.
#[tauri::command]
fn set_font_dirs(dirs: Vec<String>) {
    fonts::set_extra_dirs(dirs);
}

/// Faces inside one font file chosen by the user.
#[tauri::command]
fn font_file_faces(path: String) -> Vec<fonts::FontFace> {
    fonts::list_file(&path)
}

/// Start reading the fingerprints of installed fonts in the background.
#[tauri::command]
async fn warm_fonts() {
    let _ = tauri::async_runtime::spawn_blocking(fonts::warm).await;
}

/// Which installed fonts look most like the font file taken from a PDF (raw bytes in the request body).
#[tauri::command]
async fn match_font(request: tauri::ipc::Request<'_>) -> Result<Vec<fonts::Match>, String> {
    let data = match request.body() {
        tauri::ipc::InvokeBody::Raw(d) => d.clone(),
        _ => return Err("expected raw bytes".to_string()),
    };
    let arabic = request.headers().get("x-ar").map(|v| v.as_bytes() == b"1").unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || fonts::match_embedded(&data, arabic)).await.map_err(|e| e.to_string())
}

/// Convert a Word / Excel / PowerPoint file to PDF with the installed Microsoft Office. Returns the PDF bytes.
#[tauri::command]
async fn convert_office(path: String) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || office::convert(&path))
        .await
        .map_err(|e| e.to_string())?
        .map(tauri::ipc::Response::new)
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if DIRTY.load(Ordering::SeqCst) {
                    use tauri::{Emitter, Manager};
                    api.prevent_close();
                    ACKED.store(false, Ordering::SeqCst);
                    let _ = window.emit("close-requested", ());
                    // if the UI does not answer within 4 seconds, do not trap the user: close
                    let app = window.app_handle().clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_secs(4));
                        if !ACKED.load(Ordering::SeqCst) {
                            app.exit(0);
                        }
                    });
                }
            }
        })
        .setup(|app| {
            // The window starts hidden and the UI shows it once it has restored the saved
            // size. If the UI never does (a script error), show it anyway after 6 seconds.
            use tauri::Manager;
            if let Some(win) = app.get_webview_window("main") {
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(6));
                    let _ = win.show();
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            read_file,
            convert_office,
            write_file,
            open_url,
            file_info,
            list_pdfs,
            open_folder,
            startup_files,
            print_begin,
            print_run,
            startup_print,
            list_fonts,
            font_file_faces,
            warm_fonts,
            match_font,
            set_font_dirs,
            set_dirty,
            ack_close,
            quit_app
        ])
        .run(tauri::generate_context!())
        .expect("error while running PDFStudio");
}
