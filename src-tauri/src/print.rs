//! Native printing, the way the other PDF programs do it: the Windows print dialog (printer, its own properties,
//! page range, copies) and PDFium sending the pages to the printer's device context as vector output (text stays text).
//! The PDF given here is the one the UI built (with the annotations, stamps and edits not yet saved).

use std::ffi::{c_char, c_int, c_ulong, c_void};
use std::sync::Mutex;

use libloading::{Library, Symbol};

/// pdfium.dll is put inside the program by the build (see .github/workflows/build.yml), so the installer and the portable exe both have it.
#[cfg(windows)]
static PDFIUM_DLL: &[u8] = include_bytes!("../resources/pdfium.dll");
#[cfg(not(windows))]
static PDFIUM_DLL: &[u8] = &[];

static LIB: Mutex<Option<Library>> = Mutex::new(None);

struct Job {
    bytes: Vec<u8>,
    hdc: usize,
    pages: Vec<usize>, // 0-based
    title: String,
}
static JOB: Mutex<Option<Job>> = Mutex::new(None);

type FnInit = unsafe extern "C" fn();
type FnLoadMem = unsafe extern "C" fn(*const c_void, c_int, *const c_char) -> *mut c_void;
type FnCount = unsafe extern "C" fn(*mut c_void) -> c_int;
type FnLoadPage = unsafe extern "C" fn(*mut c_void, c_int) -> *mut c_void;
type FnSize = unsafe extern "C" fn(*mut c_void) -> f32;
type FnClose = unsafe extern "C" fn(*mut c_void);
type FnLastError = unsafe extern "C" fn() -> c_ulong;
#[cfg(any(windows, feature = "wincheck"))]
type FnRender = unsafe extern "C" fn(*mut c_void, *mut c_void, c_int, c_int, c_int, c_int, c_int, c_int);

const FPDF_ANNOT: c_int = 0x01;
const FPDF_PRINTING: c_int = 0x800;

fn sym<'a, T>(lib: &'a Library, name: &[u8]) -> Result<Symbol<'a, T>, String> {
    unsafe { lib.get::<T>(name) }.map_err(|e| format!("{}: {}", String::from_utf8_lossy(name), e))
}

/// Loads PDFium once (the dll is written to the temp folder the first time).
fn with_lib<R>(f: impl FnOnce(&Library) -> Result<R, String>) -> Result<R, String> {
    let mut g = LIB.lock().map_err(|_| "lock".to_string())?;
    if g.is_none() {
        let path = match std::env::var_os("PDFSTUDIO_PDFIUM") {
            Some(p) => std::path::PathBuf::from(p),
            None => {
                if PDFIUM_DLL.is_empty() { return Err("pdfium is not included in this build".into()); }
                let dir = std::env::temp_dir().join("PDFStudio");
                std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
                let p = dir.join(format!("pdfium-{}.dll", PDFIUM_DLL.len()));
                let same = std::fs::metadata(&p).map(|m| m.len() == PDFIUM_DLL.len() as u64).unwrap_or(false);
                if !same {
                    let tmp = dir.join(format!("pdfium-{}.tmp{}", PDFIUM_DLL.len(), std::process::id()));
                    std::fs::write(&tmp, PDFIUM_DLL).map_err(|e| e.to_string())?;
                    if std::fs::rename(&tmp, &p).is_err() { let _ = std::fs::remove_file(&tmp); }   // another instance wrote it first
                }
                p
            }
        };
        let lib = unsafe { Library::new(&path) }.map_err(|e| format!("{}: {}", path.display(), e))?;
        unsafe { (sym::<FnInit>(&lib, b"FPDF_InitLibrary")?)(); }
        *g = Some(lib);
    }
    f(g.as_ref().unwrap())
}

fn open_doc(lib: &Library, bytes: &[u8]) -> Result<*mut c_void, String> {
    let load = sym::<FnLoadMem>(lib, b"FPDF_LoadMemDocument")?;
    let doc = unsafe { load(bytes.as_ptr() as *const c_void, bytes.len() as c_int, std::ptr::null()) };
    if doc.is_null() {
        let err = unsafe { sym::<FnLastError>(lib, b"FPDF_GetLastError").map(|f| f()).unwrap_or(0) };
        return Err(if err == 4 { "password".into() } else { format!("pdfium cannot open the file (error {})", err) });
    }
    Ok(doc)
}

/// How many pages the PDF has (used by the print dialog).
pub fn page_count(bytes: &[u8]) -> Result<u32, String> {
    with_lib(|lib| {
        let doc = open_doc(lib, bytes)?;
        let n = unsafe { (sym::<FnCount>(lib, b"FPDF_GetPageCount")?)(doc) };
        unsafe { (sym::<FnClose>(lib, b"FPDF_CloseDocument")?)(doc) };
        Ok(n.max(0) as u32)
    })
}

#[cfg(any(windows, feature = "wincheck"))]
mod win {
    use super::*;
    use windows_sys::Win32::Foundation::GlobalFree;
    use windows_sys::Win32::Graphics::Gdi::{CreateDCW, DeleteDC, GetDeviceCaps, HORZRES, LOGPIXELSX, LOGPIXELSY, VERTRES};
    use windows_sys::Win32::Storage::Xps::{AbortDoc, EndDoc, EndPage, StartDocW, StartPage, DOCINFOW};
    use windows_sys::Win32::UI::Controls::Dialogs::{
        PrintDlgExW, PD_CURRENTPAGE, PD_NOSELECTION, PD_PAGENUMS, PD_RESULT_PRINT, PD_RETURNDC, PD_USEDEVMODECOPIESANDCOLLATE,
        PRINTDLGEXW, PRINTPAGERANGE, START_PAGE_GENERAL,
    };

    fn wide(s: &str) -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() }

    /// Shows the Windows print dialog (or, with a printer name, prints to that printer without asking) and remembers the job.
    /// Returns how many pages will be printed; 0 when the user cancelled.
    pub fn begin(hwnd: usize, bytes: Vec<u8>, title: String, current: u32, printer: Option<String>) -> Result<u32, String> {
        let total = page_count(&bytes)?;
        if total == 0 { return Err("empty".into()); }
        let (hdc, pages): (usize, Vec<usize>);
        if let Some(name) = printer.filter(|p| !p.is_empty()) {
            let n = wide(&name);
            let dev = wide("WINSPOOL");
            let dc = unsafe { CreateDCW(dev.as_ptr(), n.as_ptr(), std::ptr::null(), std::ptr::null()) };
            if dc.is_null() { return Err(format!("printer: {}", name)); }
            hdc = dc as usize;
            pages = (0..total as usize).collect();
        } else {
            let mut ranges = vec![PRINTPAGERANGE { nFromPage: 1, nToPage: total }];
            ranges.resize(20, PRINTPAGERANGE { nFromPage: 0, nToPage: 0 });
            let mut pd: PRINTDLGEXW = unsafe { std::mem::zeroed() };
            pd.lStructSize = std::mem::size_of::<PRINTDLGEXW>() as u32;
            pd.hwndOwner = hwnd as *mut c_void;
            pd.Flags = PD_RETURNDC | PD_USEDEVMODECOPIESANDCOLLATE | PD_NOSELECTION;
            pd.nPageRanges = 1;
            pd.nMaxPageRanges = ranges.len() as u32;
            pd.lpPageRanges = ranges.as_mut_ptr();
            pd.nMinPage = 1;
            pd.nMaxPage = total;
            pd.nCopies = 1;
            pd.nStartPage = START_PAGE_GENERAL;
            let hr = unsafe { PrintDlgExW(&mut pd) };
            if hr < 0 { return Err(format!("print dialog (0x{:08X})", hr as u32)); }
            if pd.dwResultAction != PD_RESULT_PRINT {
                if !pd.hDC.is_null() { unsafe { DeleteDC(pd.hDC); } }
                free_devmode(&pd);
                return Ok(0);
            }
            if pd.hDC.is_null() { free_devmode(&pd); return Err("printer".into()); }
            hdc = pd.hDC as usize;
            pages = if pd.Flags & PD_CURRENTPAGE != 0 {
                vec![(current.clamp(1, total) - 1) as usize]
            } else if pd.Flags & PD_PAGENUMS != 0 {
                let mut v = Vec::new();
                for r in ranges.iter().take(pd.nPageRanges as usize) {
                    let (a, b) = (r.nFromPage.min(r.nToPage).max(1), r.nFromPage.max(r.nToPage).min(total));
                    for p in a..=b { v.push((p - 1) as usize); }
                }
                v
            } else { (0..total as usize).collect() };
            free_devmode(&pd);
        }
        if pages.is_empty() { unsafe { DeleteDC(hdc as *mut c_void); } return Ok(0); }
        let n = pages.len() as u32;
        *JOB.lock().map_err(|_| "lock".to_string())? = Some(Job { bytes, hdc, pages, title });
        Ok(n)
    }

    fn free_devmode(pd: &PRINTDLGEXW) {
        unsafe {
            if !pd.hDevMode.is_null() { GlobalFree(pd.hDevMode); }
            if !pd.hDevNames.is_null() { GlobalFree(pd.hDevNames); }
        }
    }

    /// Prints the remembered job (on a worker thread, so the window stays alive).
    pub fn run() -> Result<(), String> {
        let job = JOB.lock().map_err(|_| "lock".to_string())?.take().ok_or_else(|| "no print job".to_string())?;
        let hdc = job.hdc as *mut c_void;
        let res = print_pages(hdc, &job);
        unsafe { DeleteDC(hdc); }
        res
    }

    fn print_pages(hdc: *mut c_void, job: &Job) -> Result<(), String> {
        with_lib(|lib| {
            let doc = open_doc(lib, &job.bytes)?;
            let load_page = sym::<FnLoadPage>(lib, b"FPDF_LoadPage")?;
            let get_w = sym::<FnSize>(lib, b"FPDF_GetPageWidthF")?;
            let get_h = sym::<FnSize>(lib, b"FPDF_GetPageHeightF")?;
            let close_page = sym::<FnClose>(lib, b"FPDF_ClosePage")?;
            let close_doc = sym::<FnClose>(lib, b"FPDF_CloseDocument")?;
            let render = sym::<FnRender>(lib, b"FPDF_RenderPage")?;
            let (horz, vert) = unsafe { (GetDeviceCaps(hdc, HORZRES as i32), GetDeviceCaps(hdc, VERTRES as i32)) };
            let (dpx, dpy) = unsafe { (GetDeviceCaps(hdc, LOGPIXELSX as i32).max(1), GetDeviceCaps(hdc, LOGPIXELSY as i32).max(1)) };
            let name = wide(&job.title);
            let di = DOCINFOW { cbSize: std::mem::size_of::<DOCINFOW>() as i32, lpszDocName: name.as_ptr(), lpszOutput: std::ptr::null(), lpszDatatype: std::ptr::null(), fwType: 0 };
            if unsafe { StartDocW(hdc, &di) } <= 0 { unsafe { close_doc(doc) }; return Err("StartDoc".into()); }
            let mut failed: Option<String> = None;
            for &p in &job.pages {
                let page = unsafe { load_page(doc, p as c_int) };
                if page.is_null() { failed = Some(format!("page {}", p + 1)); break; }
                let (w, h) = unsafe { (get_w(page), get_h(page)) };
                // a landscape page on portrait paper (or the other way round) is turned
                let rotate = if (w > h) != (horz > vert) { 1 } else { 0 };
                let (pw, ph) = if rotate == 1 { (h, w) } else { (w, h) };
                let (fx, fy) = (pw as f64 / 72.0 * dpx as f64, ph as f64 / 72.0 * dpy as f64);
                let scale = (horz as f64 / fx).min(vert as f64 / fy).min(1.0);       // bigger than the printable area: shrunk to fit; never enlarged
                let (sw, sh) = ((fx * scale).round() as c_int, (fy * scale).round() as c_int);
                let (x, y) = ((horz - sw) / 2, (vert - sh) / 2);
                if unsafe { StartPage(hdc) } <= 0 { unsafe { close_page(page) }; failed = Some("StartPage".into()); break; }
                unsafe { render(hdc, page, x, y, sw, sh, rotate, FPDF_ANNOT | FPDF_PRINTING); }
                let ok = unsafe { EndPage(hdc) } > 0;
                unsafe { close_page(page) };
                if !ok { failed = Some("EndPage".into()); break; }
            }
            unsafe { close_doc(doc) };
            match failed {
                Some(e) => { unsafe { AbortDoc(hdc); } Err(e) }
                None => { unsafe { EndDoc(hdc); } Ok(()) }
            }
        })
    }
}

#[cfg(any(windows, feature = "wincheck"))]
pub use win::{begin, run};

#[cfg(not(any(windows, feature = "wincheck")))]
pub fn begin(_hwnd: usize, _bytes: Vec<u8>, _title: String, _current: u32, _printer: Option<String>) -> Result<u32, String> { Err("printing is only available on Windows".into()) }
#[cfg(not(any(windows, feature = "wincheck")))]
pub fn run() -> Result<(), String> { Err("printing is only available on Windows".into()) }
