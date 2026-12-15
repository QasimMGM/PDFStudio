// PDFStudio - lists the TrueType fonts installed in Windows without loading them whole.
// Only the small "name" table of every font file is read, so even hundreds of fonts take a moment.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

#[derive(serde::Serialize, Clone, Debug)]
pub struct FontFace {
    pub family: String,
    pub style: String,
    pub full: String,
    pub ps: String,
    pub path: String,
    pub index: u32,
    pub bold: bool,
    pub italic: bool,
}

fn u16be(b: &[u8], o: usize) -> Option<u16> { b.get(o..o + 2).map(|x| u16::from_be_bytes([x[0], x[1]])) }
fn u32be(b: &[u8], o: usize) -> Option<u32> { b.get(o..o + 4).map(|x| u32::from_be_bytes([x[0], x[1], x[2], x[3]])) }

fn read_at(f: &mut File, off: u64, len: usize) -> Option<Vec<u8>> {
    f.seek(SeekFrom::Start(off)).ok()?;
    let mut v = vec![0u8; len];
    f.read_exact(&mut v).ok()?;
    Some(v)
}

fn decode_name(platform: u16, raw: &[u8]) -> String {
    if platform == 3 || platform == 0 {
        let u: Vec<u16> = raw.chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect();
        String::from_utf16_lossy(&u)
    } else {
        raw.iter().map(|&c| c as char).collect()
    }
}

/// Parse one sfnt starting at `base` (0 for a plain font, the member offset inside a .ttc).
fn parse_face(f: &mut File, base: u64, path: &str, index: u32) -> Option<FontFace> {
    let head = read_at(f, base, 12)?;
    let tag = u32be(&head, 0)?;
    // 0x00010000 and 'true' = TrueType outlines (the only ones that can be embedded); 'OTTO' = CFF, skipped
    if tag != 0x0001_0000 && tag != 0x7472_7565 { return None; }
    let n = u16be(&head, 4)? as usize;
    let dir = read_at(f, base + 12, n * 16)?;
    let (mut name_off, mut name_len) = (0u64, 0usize);
    for i in 0..n {
        let r = &dir[i * 16..i * 16 + 16];
        if &r[0..4] == b"name" {
            name_off = u32be(r, 8)? as u64;
            name_len = u32be(r, 12)? as usize;
        }
    }
    if name_off == 0 || name_len < 6 || name_len > 1 << 20 { return None; }
    let nt = read_at(f, name_off, name_len)?;
    let count = u16be(&nt, 2)? as usize;
    let str_off = u16be(&nt, 4)? as usize;
    // best[id] = (score, text): prefer English Windows names, then any Windows name, then Mac
    let mut best: [(i32, String); 20] = Default::default();
    for i in 0..count {
        let o = 6 + i * 12;
        let (plat, lang, id, len, off) = (
            u16be(&nt, o)?, u16be(&nt, o + 4)?, u16be(&nt, o + 6)? as usize,
            u16be(&nt, o + 8)? as usize, u16be(&nt, o + 10)? as usize,
        );
        if id >= 20 || !(id <= 6 || id == 16 || id == 17) { continue; }
        let raw = match nt.get(str_off + off..str_off + off + len) { Some(r) => r, None => continue };
        let score = match (plat, lang) { (3, 0x409) => 3, (3, _) => 2, (1, 0) => 1, _ => 0 };
        if score > best[id].0 {
            let s = decode_name(plat, raw);
            if !s.trim().is_empty() { best[id] = (score, s); }
        }
    }
    let pick = |a: usize, b: usize| -> String {
        if !best[a].1.is_empty() { best[a].1.clone() } else { best[b].1.clone() }
    };
    let family = pick(16, 1);
    let style = pick(17, 2);
    if family.is_empty() { return None; }
    let st = style.to_lowercase();
    let full = best[4].1.clone();
    Some(FontFace {
        bold: st.contains("bold") || st.contains("black") || st.contains("heavy"),
        italic: st.contains("italic") || st.contains("oblique"),
        family, style, full, ps: best[6].1.clone(), path: path.to_string(), index,
    })
}

fn parse_file(path: &Path) -> Vec<FontFace> {
    let mut out = Vec::new();
    let ps = path.to_string_lossy().to_string();
    let mut f = match File::open(path) { Ok(f) => f, Err(_) => return out };
    let head = match read_at(&mut f, 0, 12) { Some(h) => h, None => return out };
    if &head[0..4] == b"ttcf" {
        let n = u32be(&head, 8).unwrap_or(0).min(32) as usize;
        if let Some(offs) = read_at(&mut f, 12, n * 4) {
            for i in 0..n {
                if let Some(o) = u32be(&offs, i * 4) {
                    if let Some(face) = parse_face(&mut f, o as u64, &ps, i as u32) { out.push(face); }
                }
            }
        }
    } else if let Some(face) = parse_face(&mut f, 0, &ps, 0) {
        out.push(face);
    }
    out
}

fn font_dirs() -> Vec<PathBuf> {
    let mut v = Vec::new();
    if let Ok(w) = std::env::var("WINDIR") { v.push(PathBuf::from(w).join("Fonts")); }
    else { v.push(PathBuf::from(r"C:\Windows\Fonts")); }
    if let Ok(l) = std::env::var("LOCALAPPDATA") { v.push(PathBuf::from(l).join(r"Microsoft\Windows\Fonts")); }
    v
}

pub fn list_installed() -> Vec<FontFace> {
    let mut all = Vec::new();
    for d in font_dirs() {
        let rd = match std::fs::read_dir(&d) { Ok(r) => r, Err(_) => continue };
        for e in rd.flatten() {
            let p = e.path();
            let ext = p.extension().and_then(|x| x.to_str()).map(|x| x.to_lowercase()).unwrap_or_default();
            if ext == "ttf" || ext == "ttc" { all.extend(parse_file(&p)); }
        }
    }
    all.sort_by(|a, b| a.family.to_lowercase().cmp(&b.family.to_lowercase()).then(a.style.cmp(&b.style)));
    all
}

/// Faces of a font file the user picked by hand.
pub fn list_file(path: &str) -> Vec<FontFace> { parse_file(Path::new(path)) }
