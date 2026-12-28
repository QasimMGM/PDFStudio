// PDFStudio — Tools: translating the text of a PDF through a free online translation service.
// This is the only tool that needs the internet: the TEXT (never the file) is sent to the service, in small pieces.
// Services, in this order: Google Translate's public endpoint, then MyMemory. Both are free and need no account;
// they have limits, so a very long document may be refused part-way (the error says so).

/** Target / source languages offered: code → name in its own language. */
export const LANGS = {
  ar: "العربية", en: "English", fr: "Français", de: "Deutsch", es: "Español", it: "Italiano", tr: "Türkçe", fa: "فارسی", ur: "اردو",
  ru: "Русский", pt: "Português", nl: "Nederlands", "zh-CN": "中文", ja: "日本語", ko: "한국어", hi: "हिन्दी", he: "עברית", el: "Ελληνικά", sv: "Svenska", pl: "Polski",
};
const MYMEMORY = { "zh-CN": "zh-CN" };

/** Pieces of at most `max` characters, cut between paragraphs when possible, then between sentences, then between words. */
export function chunkText(text, max = 1200) {
  const paras = String(text || "").split(/\n+/).map((s) => s.trim()).filter(Boolean), out = [];
  let cur = "";
  const push = () => { if (cur) out.push(cur); cur = ""; };
  for (const p of paras) {
    if (p.length > max) {
      push();
      let rest = p;
      while (rest.length > max) {
        let cut = Math.max(rest.lastIndexOf(". ", max), rest.lastIndexOf("؟ ", max), rest.lastIndexOf("? ", max), rest.lastIndexOf("۔ ", max));
        if (cut < max * 0.4) cut = rest.lastIndexOf(" ", max);
        if (cut < max * 0.2) cut = max;
        out.push(rest.slice(0, cut + 1).trim()); rest = rest.slice(cut + 1).trim();
      }
      cur = rest;
    } else if ((cur ? cur.length + 1 : 0) + p.length > max) { push(); cur = p; }
    else cur = cur ? cur + "\n" + p : p;
  }
  push();
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hasArabic = (s) => /[\u0600-\u06FF]/.test(s);

async function viaGoogle(q, from, to, f) {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(from)}&tl=${encodeURIComponent(to)}&dt=t&q=${encodeURIComponent(q)}`;
  const r = await f(url);
  if (!r.ok) throw new Error("HTTP " + r.status);
  const j = await r.json();
  if (!Array.isArray(j) || !Array.isArray(j[0])) throw new Error("FORMAT");
  return j[0].map((s) => (s && s[0]) || "").join("");
}
async function viaMyMemory(q, from, to, f) {
  const src = from === "auto" ? (hasArabic(q) ? "ar" : "en") : from;
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(q)}&langpair=${encodeURIComponent((MYMEMORY[src] || src) + "|" + (MYMEMORY[to] || to))}`;
  const r = await f(url);
  if (!r.ok) throw new Error("HTTP " + r.status);
  const j = await r.json();
  if (!j || !j.responseData || typeof j.responseData.translatedText !== "string" || (j.responseStatus && +j.responseStatus !== 200)) throw new Error("FORMAT");
  return j.responseData.translatedText;
}

/**
 * Translates `text`. o = {from: "auto" | code, to: code}; env = {fetch, stop(), onProgress(done, total)}.
 * Returns {text, service}. Throws "NETWORK" (no connection / refused) or "TRANSLATE" (the services answered with nonsense).
 */
export async function translateText(text, o, env = {}) {
  const f = env.fetch || ((u) => fetch(u));
  const from = o.from || "auto", to = o.to;
  const parts = chunkText(text, 1200), res = [];
  let service = "google", failedNet = false;
  for (let i = 0; i < parts.length; i++) {
    if (env.stop && env.stop()) throw new Error("STOPPED");
    env.onProgress && env.onProgress(i, parts.length);
    let out = null, lastErr = null;
    for (let tryNo = 0; tryNo < 3 && out == null; tryNo++) {
      try { out = service === "google" ? await viaGoogle(parts[i], from, to, f) : null; if (service === "google") break; } catch (e) { lastErr = e; await sleep(400 * (tryNo + 1)); }
    }
    if (out == null) {
      // the second service takes small pieces only
      service = "mymemory";
      const small = chunkText(parts[i], 450), got = [];
      try { for (const s of small) { if (env.stop && env.stop()) throw new Error("STOPPED"); got.push(await viaMyMemory(s, from, to, f)); } out = got.join("\n"); }
      catch (e) { if (e && e.message === "STOPPED") throw e; failedNet = !(e && /^(FORMAT|HTTP 4|HTTP 5)/.test(String(e.message))) || (lastErr && !/^FORMAT/.test(String(lastErr.message))); throw new Error(failedNet ? "NETWORK" : "TRANSLATE"); }
    }
    res.push(out);
  }
  env.onProgress && env.onProgress(parts.length, parts.length);
  return { text: res.join("\n"), service };
}

/** Pages of text → pages of translated text (empty pages stay empty). */
export async function translatePages(pages, o, env = {}) {
  const out = [], total = pages.filter((p) => String(p || "").trim()).length;
  let done = 0, service = "google";
  for (const p of pages) {
    if (!String(p || "").trim()) { out.push(""); continue; }
    const r = await translateText(p, o, { ...env, onProgress: (a, b) => env.onProgress && env.onProgress(done + a / Math.max(1, b), total) });
    service = r.service; out.push(r.text); done++;
  }
  return { pages: out, service };
}
