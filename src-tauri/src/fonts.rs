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
    #[serde(default)]
    pub extra: bool,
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
        family, style, full, ps: best[6].1.clone(), path: path.to_string(), index, extra: false,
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

/// Extra folders chosen by the user (set from the settings page).
static EXTRA: std::sync::Mutex<Vec<PathBuf>> = std::sync::Mutex::new(Vec::new());

pub fn set_extra_dirs(dirs: Vec<String>) {
    let v: Vec<PathBuf> = dirs.into_iter().filter(|d| !d.trim().is_empty()).map(PathBuf::from).collect();
    if let Ok(mut g) = EXTRA.lock() { *g = v; }
}
fn extra_dirs() -> Vec<PathBuf> { EXTRA.lock().map(|g| g.clone()).unwrap_or_default() }

/// Windows fonts + the user's extra folders (searched inside sub-folders too).
pub fn list_installed() -> Vec<FontFace> {
    let mut all = list_in(&font_dirs());
    all.extend(list_extra(&extra_dirs()));
    sort_faces(&mut all);
    all
}

fn sort_faces(all: &mut Vec<FontFace>) {
    all.sort_by(|a, b| a.family.to_lowercase().cmp(&b.family.to_lowercase()).then(a.style.cmp(&b.style)));
}

fn walk(dir: &Path, depth: u32, budget: &mut u32, out: &mut Vec<FontFace>, extra: bool) {
    let rd = match std::fs::read_dir(dir) { Ok(r) => r, Err(_) => return };
    for e in rd.flatten() {
        if *budget == 0 { return; }
        let p = e.path();
        let ft = match e.file_type() { Ok(t) => t, Err(_) => continue };
        if ft.is_dir() {
            if depth > 0 { walk(&p, depth - 1, budget, out, extra); }
        } else {
            let ext = p.extension().and_then(|x| x.to_str()).map(|x| x.to_lowercase()).unwrap_or_default();
            if ext == "ttf" || ext == "ttc" {
                *budget -= 1;
                for mut f in parse_file(&p) { f.extra = extra; out.push(f); }
            }
        }
    }
}

/// Fonts found in folders chosen by the user (up to 6 levels deep, at most 30000 files).
pub fn list_extra(dirs: &[PathBuf]) -> Vec<FontFace> {
    let mut out = Vec::new();
    let mut budget = 30000u32;
    for d in dirs { walk(d, 6, &mut budget, &mut out, true); }
    sort_faces(&mut out);
    out
}

pub fn list_in(dirs: &[PathBuf]) -> Vec<FontFace> {
    let mut all = Vec::new();
    let mut budget = 30000u32;
    for d in dirs { walk(d, 0, &mut budget, &mut all, false); }
    sort_faces(&mut all);
    all
}

/// Faces of a font file the user picked by hand.
pub fn list_file(path: &str) -> Vec<FontFace> { parse_file(Path::new(path)) }

// ---------------------------------------------------------------------------------------------
// Finding the installed font that looks most like a font found inside a PDF.
// Every glyph gets a small fingerprint (its box and width, relative to the em). For each glyph of
// the PDF's font we look for the closest glyph in a candidate font; two copies of the same font give
// a perfect score, similar fonts a high one. Only the glyph headers are read, so it is quick.

type Desc = [f32; 5];

fn describe(data: &[u8], index: u32, cap: u16) -> Vec<Desc> {
    let face = match ttf_parser::Face::parse(data, index) { Ok(f) => f, Err(_) => return Vec::new() };
    let upem = face.units_per_em() as f32;
    if upem <= 0.0 { return Vec::new(); }
    let n = face.number_of_glyphs().min(cap);
    let mut out = Vec::new();
    for g in 1..n {
        let id = ttf_parser::GlyphId(g);
        if let Some(b) = face.glyph_bounding_box(id) {
            let adv = face.glyph_hor_advance(id).unwrap_or(0) as f32;
            out.push([b.x_min as f32 / upem, b.y_min as f32 / upem, b.x_max as f32 / upem, b.y_max as f32 / upem, adv / upem]);
        }
    }
    out
}

#[derive(serde::Serialize, Clone, Debug)]
pub struct Match {
    pub family: String,
    pub style: String,
    pub score: f32,
}

type Entry = (FontFace, Vec<Desc>, bool);

fn build_index_from(faces: Vec<FontFace>) -> Vec<Entry> {
    let mut v = Vec::new();
    for f in faces {
        let len = std::fs::metadata(&f.path).map(|m| m.len()).unwrap_or(0);
        if len == 0 || len > 25 * 1024 * 1024 { continue; }
        if let Ok(data) = std::fs::read(&f.path) {
            let d = describe(&data, f.index, 8000);
            let ar = ttf_parser::Face::parse(&data, f.index).map(|face| [0x0627u32, 0x0644, 0x0645, 0x064A].iter().all(|c| char::from_u32(*c).and_then(|ch| face.glyph_index(ch)).is_some())).unwrap_or(false);
            if d.len() >= 30 { v.push((f, d, ar)); }
        }
    }
    v
}

fn build_index(dirs: &[PathBuf]) -> Vec<Entry> { build_index_from(list_in(dirs)) }

// the index is rebuilt only when the set of folders changes
static INDEX: std::sync::Mutex<Option<(Vec<PathBuf>, std::sync::Arc<Vec<Entry>>)>> = std::sync::Mutex::new(None);

fn current_index() -> std::sync::Arc<Vec<Entry>> {
    let extra = extra_dirs();
    if let Ok(g) = INDEX.lock() {
        if let Some((k, v)) = g.as_ref() { if *k == extra { return v.clone(); } }
    }
    let mut faces = list_in(&font_dirs());
    faces.extend(list_extra(&extra));
    let built = std::sync::Arc::new(build_index_from(faces));
    if let Ok(mut g) = INDEX.lock() { *g = Some((extra, built.clone())); }
    built
}

/// Read the fingerprints of all installed fonts (once per set of folders; later calls return at once).
pub fn warm() { let _ = current_index(); }

fn score_against(sample: &[Desc], cand: &[Desc]) -> f32 {
    let mut total = 0.0;
    for s in sample {
        let mut best = f32::MAX;
        for c in cand {
            let d = (s[0] - c[0]).abs() + (s[1] - c[1]).abs() + (s[2] - c[2]).abs() + (s[3] - c[3]).abs() + (s[4] - c[4]).abs();
            if d < best { best = d; if d < 0.0005 { break; } }
        }
        total += 1.0 / (1.0 + 20.0 * best);
    }
    total / sample.len() as f32
}

fn rank(all_index: &[(FontFace, Vec<Desc>, bool)], embedded: &[u8], arabic: bool) -> Vec<Match> {
    let filtered: Vec<&(FontFace, Vec<Desc>, bool)> = all_index.iter().filter(|e| !arabic || e.2).collect();
    let index: Vec<(FontFace, Vec<Desc>, bool)> = if filtered.is_empty() { all_index.to_vec() } else { filtered.into_iter().cloned().collect() };
    let index = &index[..];
    let all = describe(embedded, 0, 8000);
    if all.len() < 8 { return Vec::new(); }
    let step = (all.len() as f32 / 150.0).max(1.0);
    let sample: Vec<Desc> = (0..all.len().min(150)).map(|i| all[((i as f32) * step) as usize]).collect();
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2).min(8);
    let chunk = (index.len() / threads).max(1);
    let mut scores: Vec<(usize, f32)> = Vec::new();
    std::thread::scope(|sc| {
        let hs: Vec<_> = index.chunks(chunk).enumerate().map(|(ci, part)| {
            let sample = &sample;
            sc.spawn(move || part.iter().enumerate().map(|(i, (_, d, _))| (ci * chunk + i, score_against(sample, d))).collect::<Vec<_>>())
        }).collect();
        for h in hs { if let Ok(v) = h.join() { scores.extend(v); } }
    });
    scores.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    let mut out: Vec<Match> = Vec::new();
    for (i, s) in scores {
        let f = &index[i].0;
        if out.iter().any(|m| m.family == f.family) { continue; }
        out.push(Match { family: f.family.clone(), style: f.style.clone(), score: s });
        if out.len() >= 5 { break; }
    }
    out
}

/// Best matches among the installed fonts for a font file taken from a PDF.
pub fn match_embedded(embedded: &[u8], arabic: bool) -> Vec<Match> {
    warm();
    rank(&current_index(), embedded, arabic)
}

/// Same, over the fonts of given folders (used by tests).
pub fn match_in(dirs: &[PathBuf], embedded: &[u8], arabic: bool) -> Vec<Match> { rank(&build_index(dirs), embedded, arabic) }
