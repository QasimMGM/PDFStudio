// PDFStudio - converts Office files to PDF by asking the installed Microsoft Office program
// (Word, Excel or PowerPoint) to export them, through PowerShell and COM. Windows only.
// Nothing here changes the original file: Office opens it read-only and the PDF goes to a temp file.

use std::path::Path;

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Word,
    Excel,
    PowerPoint,
}

fn kind_of(path: &str) -> Option<Kind> {
    let ext = Path::new(path).extension()?.to_str()?.to_lowercase();
    match ext.as_str() {
        "docx" | "doc" | "rtf" | "odt" => Some(Kind::Word),
        "xlsx" | "xls" | "xlsm" | "ods" | "csv" => Some(Kind::Excel),
        "pptx" | "ppt" | "pps" | "odp" => Some(Kind::PowerPoint),
        _ => None,
    }
}

// Exit codes of the PowerShell scripts: 0 done, 2 program not installed, 3 password, 4 nothing to convert, 1 other error.
const COMMON: &str = r#"
$ErrorActionPreference = 'Stop'
$in = $env:PDFS_IN
$out = $env:PDFS_OUT
$code = 1
$app = $null
"#;

const WORD: &str = r#"
try { $app = New-Object -ComObject Word.Application } catch { exit 2 }
$busy = $false
try {
  $busy = ($app.Documents.Count -gt 0)
  if (-not $busy) { $app.Visible = $false }
  $app.DisplayAlerts = 0
  # a dummy password means a protected file fails at once instead of waiting for someone to type it
  $doc = $app.Documents.Open($in, $false, $true, $false, 'pdfstudio-dummy')
  # PDF, whole document, optimized for print, include doc properties, one bookmark (outline entry) per Word heading, structure tags
  $doc.ExportAsFixedFormat($out, 17, $false, 0, 0, 1, 1, 0, $true, $true, 1, $true, $true, $false)
  $doc.Close($false)
  $code = 0
} catch {
  if ($_.Exception.Message -match 'password|passwort|mot de passe|contrase|كلمة') { $code = 3 } else { [Console]::Out.WriteLine($_.Exception.Message); $code = 1 }
} finally {
  try { if ($app.Documents.Count -eq 0) { $app.Quit() } } catch {}
  try { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($app) } catch {}
}
exit $code
"#;

const EXCEL: &str = r#"
try { $app = New-Object -ComObject Excel.Application } catch { exit 2 }
try {
  $busy = ($app.Workbooks.Count -gt 0)
  if (-not $busy) { $app.Visible = $false }
  $app.DisplayAlerts = $false
  $wb = $app.Workbooks.Open($in, 0, $true, [Type]::Missing, 'pdfstudio-dummy')
  $has = $false
  foreach ($ws in $wb.Worksheets) {
    if ($ws.Visible -eq -1 -and $app.WorksheetFunction.CountA($ws.UsedRange) -gt 0) { $has = $true }
  }
  if (-not $has) { $wb.Close($false); $code = 4 }
  else { $wb.ExportAsFixedFormat(0, $out); $wb.Close($false); $code = 0 }
} catch {
  if ($_.Exception.Message -match 'password|passwort|mot de passe|contrase|كلمة') { $code = 3 } else { [Console]::Out.WriteLine($_.Exception.Message); $code = 1 }
} finally {
  try { if ($app.Workbooks.Count -eq 0) { $app.Quit() } } catch {}
  try { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($app) } catch {}
}
exit $code
"#;

const POWERPOINT: &str = r#"
try { $app = New-Object -ComObject PowerPoint.Application } catch { exit 2 }
try {
  # read-only, no window
  $pres = $app.Presentations.Open($in, -1, 0, 0)
  $pres.SaveAs($out, 32)
  $pres.Close()
  $code = 0
} catch {
  [Console]::Out.WriteLine($_.Exception.Message); $code = 1
} finally {
  try { if ($app.Presentations.Count -eq 0) { $app.Quit() } } catch {}
  try { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($app) } catch {}
}
exit $code
"#;

/// Files made with a password (new Office formats) are not a zip but an OLE container: refuse them before starting Office.
fn is_encrypted_ooxml(path: &str) -> bool {
    let ext = Path::new(path).extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
    if !matches!(ext.as_str(), "docx" | "xlsx" | "xlsm" | "pptx") {
        return false;
    }
    match std::fs::File::open(path) {
        Ok(mut f) => {
            use std::io::Read;
            let mut h = [0u8; 4];
            f.read_exact(&mut h).is_ok() && h == [0xD0, 0xCF, 0x11, 0xE0]
        }
        Err(_) => false,
    }
}

#[cfg(windows)]
fn run_script(kind: Kind, input: &str, output: &str) -> Result<(i32, String), String> {
    use std::io::Read;
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    let body = match kind {
        Kind::Word => WORD,
        Kind::Excel => EXCEL,
        Kind::PowerPoint => POWERPOINT,
    };
    let script = format!("{}{}", COMMON, body);
    let mut child = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", &script])
        .env("PDFS_IN", input)
        .env("PDFS_OUT", output)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .stdin(Stdio::null())
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .spawn()
        .map_err(|e| format!("FAILED:{}", e))?;
    let started = std::time::Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) => {
                if started.elapsed().as_secs() > 180 {
                    let _ = child.kill();
                    return Err("TIMEOUT".to_string());
                }
                std::thread::sleep(std::time::Duration::from_millis(200));
            }
            Err(e) => return Err(format!("FAILED:{}", e)),
        }
    };
    let mut text = String::new();
    if let Some(mut so) = child.stdout.take() {
        let mut buf = Vec::new();
        let _ = so.read_to_end(&mut buf);
        text = String::from_utf8_lossy(&buf).trim().to_string();
    }
    Ok((status.code().unwrap_or(1), text))
}

#[cfg(not(windows))]
fn run_script(_kind: Kind, _input: &str, _output: &str) -> Result<(i32, String), String> {
    Err("UNSUPPORTED".to_string())
}

/// Convert an Office file to PDF bytes. Errors are short codes the UI turns into messages:
/// NO_APP:<Word|Excel|PowerPoint>, PASSWORD, EMPTY, TIMEOUT, UNSUPPORTED, FAILED:<text>.
pub fn convert(path: &str) -> Result<Vec<u8>, String> {
    let kind = kind_of(path).ok_or_else(|| "FAILED:unsupported type".to_string())?;
    let name = match kind {
        Kind::Word => "Word",
        Kind::Excel => "Excel",
        Kind::PowerPoint => "PowerPoint",
    };
    if !Path::new(path).is_file() {
        return Err(format!("FAILED:{}: not found", path));
    }
    if is_encrypted_ooxml(path) {
        return Err("PASSWORD".to_string());
    }
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let out = std::env::temp_dir().join(format!("pdfstudio-conv-{}-{}.pdf", std::process::id(), nanos));
    let out_s = out.to_string_lossy().to_string();
    let res = run_script(kind, path, &out_s);
    let bytes = std::fs::read(&out);
    let _ = std::fs::remove_file(&out);
    match res {
        Err(e) => Err(e),
        Ok((0, _)) => bytes.map_err(|e| format!("FAILED:{}", e)),
        Ok((2, _)) => Err(format!("NO_APP:{}", name)),
        Ok((3, _)) => Err("PASSWORD".to_string()),
        Ok((4, _)) => Err("EMPTY".to_string()),
        Ok((_, msg)) => Err(format!("FAILED:{}", if msg.is_empty() { "unknown error".to_string() } else { msg })),
    }
}
