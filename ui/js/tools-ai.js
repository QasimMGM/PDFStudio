// PDFStudio — Tools: "smart improve" of scanned pages with a neural network that was trained on document pictures.
//
// The model (a U-Net for removing JPEG / blur / noise artefacts from scanned documents, MIT licence) and the engine that runs it
// (ONNX Runtime Web) are downloaded the first time they are needed, kept by the browser, and work without the internet afterwards.
// The pages never leave this computer: only the model is downloaded, nothing is uploaded.
//
// A page is cut into overlapping tiles, every tile goes through the network, and the tiles are blended back with soft edges.
// What the network expects (grey or colour input, value range, direct or residual output) is detected from the model itself
// on a sample of the page, so the same code works with similar document models.

const ORT_VER = "1.31.1";
const SRC = {
  ort: `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VER}/dist/`,
  model: "https://huggingface.co/jere1882/document-image-denoising/resolve/main/unet_bc64/model_fp32.onnx",
};
/** Where the engine and the model come from (a test can put its own addresses in globalThis.__AI_SRC). */
const src = () => ({ ...SRC, ...(globalThis.__AI_SRC || {}) });
const CACHE = "pdfstudio-ai-v1";
export const AI_MODEL_MB = 31;

const TILE = 512, OVER = 32;

// ------------------------------------------------------------------ download and keep

async function cacheOpen() { try { return "caches" in globalThis ? await caches.open(CACHE) : null; } catch { return null; } }

/** Is the model already on this computer (so that nothing has to be asked or downloaded)? */
export async function modelReady() {
  const c = await cacheOpen();
  try { return !!(c && (await c.match(src().model))); } catch { return false; }
}

/** The bytes of the model: from the kept copy, else downloaded (status("model", fraction) tells the progress). */
async function modelBytes(status) {
  const url = src().model, c = await cacheOpen();
  try { const hit = c && (await c.match(url)); if (hit) return new Uint8Array(await hit.arrayBuffer()); } catch { /* download again */ }
  status && status("model", 0);
  const res = await fetch(url);
  if (!res.ok || /text\/html/i.test(res.headers.get("content-type") || "")) throw new Error("AIDOWNLOAD");
  const total = +res.headers.get("content-length") || AI_MODEL_MB * 1e6, parts = []; let got = 0;
  const rd = res.body && res.body.getReader ? res.body.getReader() : null;
  if (rd) for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); got += value.length; status && status("model", Math.min(1, got / total)); }
  else { const b = new Uint8Array(await res.arrayBuffer()); parts.push(b); got = b.length; }
  const buf = new Uint8Array(got); let o = 0; for (const p of parts) { buf.set(p, o); o += p.length; }
  if (buf.length < 100) throw new Error("AIDOWNLOAD");
  try { if (c) await c.put(url, new Response(buf)); } catch { /* kept only for this run */ }
  return buf;
}

let ortLib = null;
async function loadOrt() {
  if (!ortLib) {
    const base = src().ort, ort = await import(/* @vite-ignore */ base + "ort.min.mjs");
    ort.env.wasm.wasmPaths = base;
    ort.env.wasm.numThreads = globalThis.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;
    ortLib = ort;
  }
  return ortLib;
}

async function openSession(ort, bytes, ep) {
  return ort.InferenceSession.create(bytes, { executionProviders: [ep], graphOptimizationLevel: "all" });
}

// ------------------------------------------------------------------ one tile through the network

/** The state of a run: the session and what the model expects. Call close() at the end. */
export async function startAi(status) {
  const ort = await loadOrt(), bytes = await modelBytes(status);
  status && status("start", null);
  const st = { ort, bytes, ep: "wasm", session: null, ch: 3, mode: "direct", name: "", out: "" };
  const eps = !globalThis.__AI_NOGPU && globalThis.navigator && navigator.gpu ? ["webgpu", "wasm"] : ["wasm"];
  let last = null;
  for (const ep of eps) { try { st.session = await openSession(ort, bytes, ep); st.ep = ep; break; } catch (e) { last = e; } }
  if (!st.session) throw last || new Error("AIENGINE");
  st.name = st.session.inputNames[0]; st.out = st.session.outputNames[0];
  st.close = async () => { try { await st.session.release(); } catch { /* ignore */ } };
  return st;
}

/** Runs one tile: x = Float32Array [ch, h, w] in 0..1; returns the cleaned tile in the same form. The tile is padded to a multiple of 8. */
async function runTile(st, x, w, h, ch = st.ch, mode = st.mode) {
  const pw = Math.ceil(w / 8) * 8, ph = Math.ceil(h / 8) * 8, inp = new Float32Array(ch * ph * pw);
  const neg = mode === "neg1";
  for (let c = 0; c < ch; c++) for (let y = 0; y < ph; y++) {
    const sy = Math.min(h - 1, y);
    for (let xx = 0; xx < pw; xx++) { const v = x[(c * h + sy) * w + Math.min(w - 1, xx)]; inp[(c * ph + y) * pw + xx] = neg ? v * 2 - 1 : v; }
  }
  const feeds = { [st.name]: new st.ort.Tensor("float32", inp, [1, ch, ph, pw]) };
  let res;
  try { res = await st.session.run(feeds); }
  catch (e) {
    if (st.ep !== "webgpu") throw e;                                       // the graphics card could not run it: the processor does
    try { await st.session.release(); } catch { /* ignore */ }
    st.session = await openSession(st.ort, st.bytes, "wasm"); st.ep = "wasm";
    res = await st.session.run(feeds);
  }
  const o = res[st.out].data, out = new Float32Array(ch * h * w);
  for (let c = 0; c < ch; c++) for (let y = 0; y < h; y++) for (let xx = 0; xx < w; xx++) {
    const raw = o[(c * ph + y) * pw + xx], orig = x[(c * h + y) * w + xx];
    let v = mode === "residual" ? orig - raw : mode === "neg1" ? (raw + 1) / 2 : raw;
    out[(c * h + y) * w + xx] = v < 0 ? 0 : v > 1 ? 1 : v;
  }
  return out;
}

/** The planes of a region of the picture: ch = 3 → R, G, B; ch = 1 → luminance. */
function planes(d, W, x0, y0, w, h, ch) {
  const a = new Float32Array(ch * w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = ((y0 + y) * W + x0 + x) * 4, i = y * w + x;
    if (ch === 3) { a[i] = d[p] / 255; a[w * h + i] = d[p + 1] / 255; a[2 * w * h + i] = d[p + 2] / 255; }
    else a[i] = (d[p] * 77 + d[p + 1] * 150 + d[p + 2] * 29) / 65280;
  }
  return a;
}

/** Finds out what the model wants (colour or grey input, range, direct or residual) from a busy sample of the page. */
async function calibrate(st, d, W, H) {
  const S = Math.min(128, W, H); let best = null, bv = -1;
  for (let gy = 0; gy + S <= H; gy += Math.max(S, Math.floor(H / 6))) for (let gx = 0; gx + S <= W; gx += Math.max(S, Math.floor(W / 6))) {
    const a = planes(d, W, gx, gy, S, S, 1); let m = 0, v = 0; for (const t of a) m += t; m /= a.length; for (const t of a) v += (t - m) * (t - m);
    if (v > bv) { bv = v; best = [gx, gy]; }
  }
  const [bx, by] = best || [0, 0];
  let lastErr = null;
  for (const ch of [3, 1]) {
    const x = planes(d, W, bx, by, S, S, ch); let pick = null;
    for (const mode of ["direct", "neg1", "residual"]) {
      try {
        const y = await runTile(st, x, S, S, ch, mode); let diff = 0; for (let i = 0; i < y.length; i++) diff += Math.abs(y[i] - x[i]); diff /= y.length;
        if (!pick || diff < pick.diff) pick = { mode, diff };
      } catch (e) { lastErr = e; pick = null; break; }
    }
    if (pick) { st.ch = ch; st.mode = pick.mode; return pick; }
  }
  throw lastErr || new Error("AIMODEL");
}

// ------------------------------------------------------------------ a whole picture

/**
 * What the network makes of the canvas: RGBA pixels of the whole picture (the canvas itself is not changed).
 * progress(done, total) after every tile, stop() tells to give up. Grey models change only the lightness of the page
 * (the colours stay); colour models change all three channels.
 */
async function aiPixels(st, cv, progress, stop) {
  const W = cv.width, H = cv.height, cx = cv.getContext("2d", { willReadFrequently: true }), d = cx.getImageData(0, 0, W, H).data;
  const res = new Uint8ClampedArray(d.length);
  if (!st.calibrated) { await calibrate(st, d, W, H); st.calibrated = true; }
  const ch = st.ch, acc = new Float32Array(ch * W * H), wsum = new Float32Array(W * H);
  const step = TILE - OVER, xs = [], ys = [];
  for (let x = 0; x < W; x += step) { xs.push(x); if (x + TILE >= W) break; }
  for (let y = 0; y < H; y += step) { ys.push(y); if (y + TILE >= H) break; }
  let done = 0; const total = xs.length * ys.length;
  for (const y0 of ys) for (const x0 of xs) {
    if (stop && stop()) throw new Error("STOPPED");
    const w = Math.min(TILE, W - x0), h = Math.min(TILE, H - y0);
    const out = await runTile(st, planes(d, W, x0, y0, w, h, ch), w, h);
    for (let y = 0; y < h; y++) {
      const wy = Math.min(1, (y + 1) / OVER, (h - y) / OVER), fy = y0 === 0 && y < OVER ? 1 : y0 + h >= H && h - y <= OVER ? 1 : wy;
      for (let x = 0; x < w; x++) {
        const wx = Math.min(1, (x + 1) / OVER, (w - x) / OVER), fx = x0 === 0 && x < OVER ? 1 : x0 + w >= W && w - x <= OVER ? 1 : wx;
        const wt = Math.max(1e-3, fx * fy), i = (y0 + y) * W + x0 + x;
        for (let c = 0; c < ch; c++) acc[c * W * H + i] += out[(c * h + y) * w + x] * wt;
        wsum[i] += wt;
      }
    }
    progress && progress(++done, total);
    if (done % 2 === 0) await new Promise((r) => setTimeout(r, 0));
  }
  for (let i = 0, p = 0; i < W * H; i++, p += 4) {
    const k = wsum[i] || 1;
    if (ch === 3) { for (let c = 0; c < 3; c++) res[p + c] = Math.round((acc[c * W * H + i] / k) * 255); }
    else {
      const y1 = acc[i] / k, y0 = (d[p] * 77 + d[p + 1] * 150 + d[p + 2] * 29) / 65280, dl = (y1 - y0) * 255;   // the change of lightness goes to all three channels
      for (let c = 0; c < 3; c++) res[p + c] = Math.round(d[p + c] + dl);
    }
    res[p + 3] = 255;
  }
  return res;
}

// What the network made of the last pages (kept, so that the preview does not repeat a slow run when only another setting changed).
const kept = new Map(); const KEEP = 2;
/** Forgets the kept results (when the file they belong to is gone). */
export function forgetAi(prefix) { for (const k of [...kept.keys()]) if (!prefix || k.startsWith(prefix)) kept.delete(k); }

/**
 * The canvas cleaned in place by the network, mixed with the original by `strength` (0..1: 1 = all of the network's work).
 * opt = { ai: async () => session, strength, key (the result is kept under it), progress(done, total), stop() }.
 */
export async function cleanPage(cv, opt) {
  const W = cv.width, H = cv.height, key = opt.key ? `${opt.key}|${W}x${H}` : null;
  let e = key ? kept.get(key) : null;
  for (let tries = 0; tries < 2; tries++) {
    if (!e) {
      e = { progress: opt.progress, stop: opt.stop };
      e.p = (async () => aiPixels(await opt.ai(), cv, (a, b) => e.progress && e.progress(a, b), () => e.stop && e.stop()))();
      if (key) { kept.set(key, e); while (kept.size > KEEP) kept.delete(kept.keys().next().value); e.p.catch(() => { if (kept.get(key) === e) kept.delete(key); }); }
    } else { e.progress = opt.progress; e.stop = opt.stop; }
    try { e.px = await e.p; break; }
    catch (err) {
      if (String(err && err.message) === "STOPPED" && !(opt.stop && opt.stop()) && tries === 0) { e = null; continue; }   // another caller stopped the shared run, this one still wants it
      throw err;
    }
  }
  const cx = cv.getContext("2d", { willReadFrequently: true }), id = cx.getImageData(0, 0, W, H), d = id.data, px = e.px;
  const s = opt.strength == null ? 1 : Math.max(0, Math.min(1, opt.strength));
  for (let p = 0; p < d.length; p += 4) for (let c = 0; c < 3; c++) d[p + c] = s >= 1 ? px[p + c] : Math.round(d[p + c] + (px[p + c] - d[p + c]) * s);
  cx.putImageData(id, 0, 0);
  return cv;
}

// ------------------------------------------------------------------ one session kept for the preview

let shared = null;
/** The session the preview uses: opened once, kept while the tool is ticked (freeing it is releaseAi). */
export function sharedAi(status) {
  if (!shared) shared = startAi(status).catch((e) => { shared = null; throw e; });
  return shared;
}
export async function releaseAi() {
  const s = shared; shared = null;
  if (s) { try { (await s).close(); } catch { /* ignore */ } }
}

/** Downloads the model and the engine now (progress(fraction)); resolves when both are ready. Used when the tool is ticked. */
export async function prepareAi(progress) {
  await loadOrt();
  await modelBytes((w, f) => { if (w === "model" && progress) progress(f || 0); });
}
