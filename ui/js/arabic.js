// PDFStudio — Arabic text helpers.
// PDFs often store Arabic as "presentation forms" (pre-joined letter shapes),
// with diacritics, or even in reversed (visual) order. These helpers turn any
// of that into a plain comparable form so searching works on all of them.

const TASHKEEL = /[ؐ-ًؚ-ٰٟۖ-ۭـ]/; // diacritics + tatweel
const AR_DIGITS = "٠١٢٣٤٥٦٧٨٩";
const FA_DIGITS = "۰۱۲۳۴۵۶۷۸۹";

/** Normalize one character → string (may be "" or several chars). */
function normChar(c, loose) {
  let s = c.normalize("NFKC"); // presentation forms → base letters, لا ligature → ل + ا
  let out = "";
  for (const ch of s) {
    if (TASHKEEL.test(ch)) continue;
    let x = ch;
    const d1 = AR_DIGITS.indexOf(x); if (d1 >= 0) x = String(d1);
    const d2 = FA_DIGITS.indexOf(x); if (d2 >= 0) x = String(d2);
    if (loose) {
      if ("أإآٱ".includes(x)) x = "ا";
      else if (x === "ى") x = "ي";
      else if (x === "ئ") x = "ي";
      else if (x === "ؤ") x = "و";
      else if (x === "ة") x = "ه";
      else if (x === "ک") x = "ك";
      else if (x === "ی") x = "ي";
    }
    if (/\s/.test(x)) x = " ";
    out += x.toLowerCase();
  }
  return out;
}

/**
 * Normalize a string and keep a map from each normalized char to the index
 * of the original char, so matches can be traced back to the original text.
 */
export function normalizeWithMap(str, loose = true) {
  let text = "";
  const map = [];
  let prevSpace = false;
  for (let i = 0; i < str.length; i++) {
    const n = normChar(str[i], loose);
    for (const ch of n) {
      if (ch === " ") { if (prevSpace) continue; prevSpace = true; } else prevSpace = false;
      text += ch;
      map.push(i);
    }
  }
  return { text, map };
}

export function normalize(str, loose = true) { return normalizeWithMap(str, loose).text.trim(); }

export function hasArabic(s) { return /[؀-ۿݐ-ݿﭐ-﷿ﹰ-﻿]/.test(s); }

/** Reverse a string by characters (for PDFs that store Arabic in visual order). */
export function reverseStr(s) { return [...s].reverse().join(""); }

/** Find all occurrences of needle in haystack (both already normalized). */
export function findAll(hay, needle) {
  const out = [];
  if (!needle) return out;
  let i = hay.indexOf(needle);
  while (i >= 0) { out.push(i); i = hay.indexOf(needle, i + needle.length); }
  return out;
}
