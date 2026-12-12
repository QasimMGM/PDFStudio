// PDFStudio - Rust side.
// The UI (ui/) does the rendering with pdf.js; Rust gives it access to files.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::PathBuf;

/// Read a whole file and hand it to the UI as raw bytes (ArrayBuffer in JS).
#[tauri::command]
fn read_file(path: String) -> Result<tauri::ipc::Response, String> {
    std::fs::read(&path)
        .map(tauri::ipc::Response::new)
        .map_err(|e| format!("{}: {}", path, e))
}

/// Write bytes to a file. Writes to a temporary file first, then replaces the
/// target, so a failed save never leaves a half-written PDF behind.
#[tauri::command]
fn write_file(path: String, data: Vec<u8>) -> Result<(), String> {
    let target = PathBuf::from(&path);
    let tmp = target.with_extension("pdfstudio-tmp");
    std::fs::write(&tmp, &data).map_err(|e| format!("{}: {}", path, e))?;
    std::fs::rename(&tmp, &target).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("{}: {}", path, e)
    })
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

/// PDF files passed on the command line (double-click / "Open with").
#[tauri::command]
fn startup_files() -> Vec<String> {
    std::env::args()
        .skip(1)
        .filter(|a| !a.starts_with('-'))
        .filter(|a| a.to_lowercase().ends_with(".pdf"))
        .collect()
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            read_file,
            write_file,
            file_info,
            startup_files
        ])
        .run(tauri::generate_context!())
        .expect("error while running PDFStudio");
}
