// PDFStudio — Tools: removing and adding PDF protection (everything runs on this computer).
//
//  decryptPdf(bytes, password)   standard security handler V1/V2 (RC4 40–128 bit), V4 (RC4 or AES-128), V5 (AES-256, R5/R6);
//                                opens with the user password (empty = files that only restrict printing/copying/editing)
//  encryptDoc(doc, opts)         AES-128 (V4, R4): user password to open, owner password for the restrictions
//
// No DOM here: only pdf-lib and the Web Crypto API, so it can be tested on its own.

import * as PL from "../vendor/pdf-lib/pdf-lib.esm.min.js";

const N = PL.PDFName.of;
const subtle = globalThis.crypto.subtle;
const PAD = Uint8Array.from([0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08, 0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a]);

const cat = (...a) => { const o = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let p = 0; for (const x of a) { o.set(x, p); p += x.length; } return o; };
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const eq = (a, b, n = a.length) => { for (let i = 0; i < n; i++) if (a[i] !== b[i]) return false; return true; };

// ------------------------------------------------------------------ primitives
export function md5(msg) {
  const K = new Uint32Array(64), S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
  const len = msg.length, n = ((len + 8) >> 6) + 1, w = new Uint32Array(n * 16);
  for (let i = 0; i < len; i++) w[i >> 2] |= msg[i] << ((i & 3) * 8);
  w[len >> 2] |= 0x80 << ((len & 3) * 8);
  w[n * 16 - 2] = (len * 8) >>> 0; w[n * 16 - 1] = Math.floor(len / 536870912);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  for (let o = 0; o < n * 16; o += 16) {
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; } else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) & 15; } else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) & 15; } else { F = C ^ (B | ~D); g = (7 * i) & 15; }
      F = (F + A + K[i] + w[o + g]) >>> 0;
      A = D; D = C; C = B;
      const s = S[(i >> 4) * 4 + (i & 3)];
      B = (B + ((F << s) | (F >>> (32 - s)))) >>> 0;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  const out = new Uint8Array(16);
  [a0, b0, c0, d0].forEach((v, i) => { out[i * 4] = v & 255; out[i * 4 + 1] = (v >>> 8) & 255; out[i * 4 + 2] = (v >>> 16) & 255; out[i * 4 + 3] = (v >>> 24) & 255; });
  return out;
}
export function rc4(key, data) {
  const s = new Uint8Array(256); for (let i = 0; i < 256; i++) s[i] = i;
  for (let i = 0, j = 0; i < 256; i++) { j = (j + s[i] + key[i % key.length]) & 255; const t = s[i]; s[i] = s[j]; s[j] = t; }
  const out = new Uint8Array(data.length);
  for (let k = 0, i = 0, j = 0; k < data.length; k++) { i = (i + 1) & 255; j = (j + s[i]) & 255; const t = s[i]; s[i] = s[j]; s[j] = t; out[k] = data[k] ^ s[(s[i] + s[j]) & 255]; }
  return out;
}
const sha = async (bits, d) => new Uint8Array(await subtle.digest("SHA-" + bits, d));
/** AES-CBC without padding (length a multiple of 16). */
async function aesRaw(key, iv, data, decrypt) {
  const k = await subtle.importKey("raw", key, "AES-CBC", false, ["encrypt", "decrypt"]);
  if (!decrypt) return new Uint8Array(await subtle.encrypt({ name: "AES-CBC", iv }, k, data)).slice(0, data.length);
  // a block that decrypts to the padding is appended, so Web Crypto's padding check finds what it wants
  const padBlock = new Uint8Array(await subtle.encrypt({ name: "AES-CBC", iv: data.slice(data.length - 16) }, k, new Uint8Array(0))).slice(0, 16);
  return new Uint8Array(await subtle.decrypt({ name: "AES-CBC", iv }, k, cat(data, padBlock)));
}
const stripPad = (b) => { const n = b[b.length - 1]; return n >= 1 && n <= 16 && n <= b.length ? b.slice(0, b.length - n) : b; };
async function aesDecryptObj(key, data) {                          // iv + cipher text, PKCS#7
  if (data.length < 32) return new Uint8Array(0);
  const body = data.slice(16, 16 + Math.floor((data.length - 16) / 16) * 16);
  return stripPad(await aesRaw(key, data.slice(0, 16), body, true));
}
async function aesEncryptObj(key, data) {
  const iv = crypto.getRandomValues(new Uint8Array(16)), n = 16 - (data.length % 16);
  const padded = cat(data, new Uint8Array(n).fill(n));
  return cat(iv, await aesRaw(key, iv, padded, false));
}

// ------------------------------------------------------------------ the handler
const legacyPwd = (s) => { const b = new Uint8Array(Math.min(32, s.length)); for (let i = 0; i < b.length; i++) b[i] = s.charCodeAt(i) & 255; return cat(b, PAD).slice(0, 32); };
const utf8Pwd = (s) => new TextEncoder().encode(s).slice(0, 127);
const strBytes = (o) => (o && o.asBytes ? o.asBytes() : new Uint8Array(0));

async function hash2B(pwd, salt, udata, r6) {
  let K = await sha(256, cat(pwd, salt, udata));
  if (!r6) return K;
  let i = 0, E = null;
  while (i < 64 || E[E.length - 1] > i - 32) {
    const one = cat(pwd, K, udata), K1 = new Uint8Array(one.length * 64);
    for (let j = 0; j < 64; j++) K1.set(one, j * one.length);
    E = await aesRaw(K.slice(0, 16), K.slice(16, 32), K1, false);
    let sum = 0; for (let j = 0; j < 16; j++) sum += E[j];
    K = await sha([256, 384, 512][sum % 3], E);
    i++;
  }
  return K.slice(0, 32);
}
function fileKeyLegacy(pwd, o, p, id0, r, n, encMeta) {
  const pb = Uint8Array.of(p & 255, (p >> 8) & 255, (p >> 16) & 255, (p >> 24) & 255);
  let h = md5(cat(pwd, o.slice(0, 32), pb, id0, r >= 4 && !encMeta ? Uint8Array.of(255, 255, 255, 255) : new Uint8Array(0)));
  if (r >= 3) for (let i = 0; i < 50; i++) h = md5(h.slice(0, n));
  return h.slice(0, n);
}
function makeU(key, id0, r) {
  if (r === 2) return rc4(key, PAD);
  let h = rc4(key, md5(cat(PAD, id0)));
  for (let i = 1; i <= 19; i++) h = rc4(key.map((x) => x ^ i), h);
  return h;
}
const objKey = (key, num, gen, aes) => {
  const ext = Uint8Array.of(num & 255, (num >> 8) & 255, (num >> 16) & 255, gen & 255, (gen >> 8) & 255);
  return md5(cat(key, ext, aes ? Uint8Array.of(0x73, 0x41, 0x6c, 0x54) : new Uint8Array(0))).slice(0, Math.min(key.length + 5, 16));
};

/** The security handler of a loaded (not decrypted) document: {key, v, stm, str, encMeta, encRef} or null when it is not encrypted. */
async function openHandler(doc, password, info) {
  const ctx = doc.context, encRef = info.encRef;
  if (!encRef) return null;
  const enc = ctx.lookup(encRef, PL.PDFDict);
  const filter = enc.lookupMaybe(N("Filter"), PL.PDFName);
  if (!filter || filter.decodeText() !== "Standard") throw new Error("ENCUNSUP");
  const num = (k, d) => enc.lookupMaybe(N(k), PL.PDFNumber)?.asNumber() ?? d;
  const v = num("V", 0), r = num("R", 2), p = num("P", 0) | 0, encMeta = enc.lookupMaybe(N("EncryptMetadata"), PL.PDFBool) !== PL.PDFBool.False;
  const o = strBytes(enc.lookup(N("O"))), u = strBytes(enc.lookup(N("U")));
  const id0 = info.id0 || new Uint8Array(0);
  // which crypt method strings and streams use
  const method = (name) => {
    if (v < 4) return "RC4";
    const cf = enc.lookupMaybe(N("CF"), PL.PDFDict), nm = enc.lookupMaybe(N(name), PL.PDFName)?.decodeText() || "Identity";
    if (nm === "Identity") return "None";
    const f = cf && cf.lookupMaybe(N(nm), PL.PDFDict), m = f && f.lookupMaybe(N("CFM"), PL.PDFName)?.decodeText();
    return m === "V2" ? "RC4" : m === "AESV2" ? "AES" : m === "AESV3" ? "AES256" : "None";
  };
  const stm = method("StmF"), str = method("StrF");
  if (v === 5 || r >= 5) {
    const pwd = utf8Pwd(password || ""), r6 = r >= 6;
    if (u.length < 48) throw new Error("ENCUNSUP");
    const ue = strBytes(enc.lookup(N("UE")));
    if (!eq(await hash2B(pwd, u.slice(32, 40), new Uint8Array(0), r6), u, 32)) throw new Error("PASSWORD");
    const ik = await hash2B(pwd, u.slice(40, 48), new Uint8Array(0), r6);
    const key = await aesRaw(ik, new Uint8Array(16), ue.slice(0, 32), true);
    return { key, v: 5, stm, str, encMeta, encRef };
  }
  if (v > 4 || v < 1) throw new Error("ENCUNSUP");
  const n = v === 1 ? 5 : Math.max(5, Math.min(16, (num("Length", 40) / 8) | 0)), nn = v === 4 ? 16 : n;
  const key = fileKeyLegacy(legacyPwd(password || ""), o, p, id0, r, nn, encMeta);
  const chk = makeU(key, id0, r);
  if (!eq(chk, u, r === 2 ? 32 : 16)) throw new Error("PASSWORD");
  return { key, v, stm, str, encMeta, encRef };
}

const isStr = (x) => x instanceof PL.PDFString || x instanceof PL.PDFHexString;
async function mapStrings(obj, fn) {
  if (obj instanceof PL.PDFStream) obj = obj.dict;
  if (obj instanceof PL.PDFDict) {
    for (const [k, v] of Array.from(obj.entries())) { if (isStr(v)) obj.set(k, PL.PDFHexString.of(hex(await fn(v.asBytes())))); else if (v instanceof PL.PDFDict || v instanceof PL.PDFArray) await mapStrings(v, fn); }
  } else if (obj instanceof PL.PDFArray) {
    for (let i = 0; i < obj.size(); i++) { const v = obj.get(i); if (isStr(v)) obj.set(i, PL.PDFHexString.of(hex(await fn(v.asBytes())))); else if (v instanceof PL.PDFDict || v instanceof PL.PDFArray) await mapStrings(v, fn); }
  }
}
const streamKind = (st) => {
  const d = st.dict, type = d.lookupMaybe(N("Type"), PL.PDFName)?.decodeText();
  return { xref: type === "XRef", meta: type === "Metadata", objstm: type === "ObjStm" || type === "XObjStm" };
};
function hasIdentityCrypt(dict) {
  const f = dict.lookup(N("Filter"));
  const first = f instanceof PL.PDFArray ? f.lookup(0) : f;
  return first instanceof PL.PDFName && first.decodeText() === "Crypt";
}

const OBJSTM = Array.from("/ObjStm", (c) => c.charCodeAt(0)), XOBJSTM = Array.from("/XObjStm", (c) => c.charCodeAt(0));
/** Every "/ObjStm" name becomes "/XObjStm" (or back), so pdf-lib keeps encrypted object streams as plain streams instead of reading them. */
function renameNames(bytes, from, to) {
  const out = []; let last = 0, n = 0;
  for (let i = 0; i <= bytes.length - from.length; i++) {
    if (bytes[i] !== from[0]) continue;
    let ok = true; for (let k = 1; k < from.length; k++) if (bytes[i + k] !== from[k]) { ok = false; break; }
    const nx = bytes[i + from.length];
    if (ok && !(nx >= 0x30 && nx <= 0x39) && !(nx >= 0x41 && nx <= 0x5a) && !(nx >= 0x61 && nx <= 0x7a)) { out.push(bytes.subarray(last, i), Uint8Array.from(to)); last = i + from.length; i = last - 1; n++; }
  }
  if (!n) return { bytes, n: 0 };
  out.push(bytes.subarray(last));
  return { bytes: cat(...out), n };
}
const latin = (b) => { let s = ""; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192)); return s; };
/** The first string of /ID [ … ] in a piece of file text (hex or literal), or null. */
function readId(text) {
  const m = /\/ID\s*\[\s*([<(])/.exec(text);
  if (!m) return null;
  let i = m.index + m[0].length;
  if (m[1] === "<") { const e = text.indexOf(">", i); const h = text.slice(i, e).replace(/\s+/g, ""); const o = new Uint8Array(h.length >> 1); for (let k = 0; k < o.length; k++) o[k] = parseInt(h.substr(k * 2, 2), 16); return o; }
  const o = []; let d = 1;
  while (i < text.length && d) {
    let c = text[i++];
    if (c === "\\") { c = text[i++]; const sim = { n: 10, r: 13, t: 9, b: 8, f: 12 }[c]; if (sim !== undefined) o.push(sim); else if (c >= "0" && c <= "7") { let v = +c, k = 0; while (k < 2 && text[i] >= "0" && text[i] <= "7") { v = v * 8 + +text[i++]; k++; } o.push(v & 255); } else if (c !== "\n" && c !== "\r") o.push(c.charCodeAt(0)); }
    else if (c === "(") { d++; o.push(40); } else if (c === ")") { d--; if (d) o.push(41); } else o.push(c.charCodeAt(0) & 255);
  }
  return Uint8Array.from(o);
}
/** Where the Encrypt dictionary is and what the first file ID is: from the start and the end of the file (linearized files keep it at the start). */
function trailerOf(bytes, doc) {
  const head = latin(bytes.subarray(0, Math.min(bytes.length, 65536))), tail = latin(bytes.subarray(Math.max(0, bytes.length - 65536)));
  let encRef = null, id0 = null;
  for (const text of [tail, head]) {
    const m = /\/Encrypt\s+(\d+)\s+(\d+)\s+R/.exec(text);
    if (m && !encRef) { encRef = PL.PDFRef.of(+m[1], +m[2]); id0 = readId(text); }
    if (encRef && !id0) id0 = readId(text);
  }
  if (!encRef && doc.context.trailerInfo.Encrypt instanceof PL.PDFRef) encRef = doc.context.trailerInfo.Encrypt;
  return { encRef, id0 };
}

/** A PDF without its protection (the same pages, fonts, pictures). Throws PASSWORD, ENCUNSUP, ENCBAD. */
export async function decryptPdf(bytes, password = "") {
  try { return await decryptWith(bytes, password); } catch (e) {
    if (e && e.message === "PASSWORD" && password) return decryptWith(bytes, "");     // a file with no open password does not mind the typed one
    throw e;
  }
}
async function decryptWith(bytes, password) {
  const first = renameNames(bytes, OBJSTM, XOBJSTM);
  let ctx;
  try { ctx = await PL.PDFParser.forBytesWithOptions(first.bytes, Infinity, false).parseDocument(); } catch (e) { throw new Error("ENCBAD"); }
  const info = trailerOf(bytes, { context: ctx });
  const h = await openHandler({ context: ctx }, password, info);
  if (!h) return bytes;
  const dec = async (method, num, gen, data) => {
    if (method === "None") return data;
    if (method === "AES256") return aesDecryptObj(h.key, data);
    const k = h.v === 5 ? h.key : objKey(h.key, num, gen, method === "AES");
    return method === "AES" ? aesDecryptObj(k, data) : rc4(k, data);
  };
  const encNum = h.encRef.objectNumber, objStreams = [];
  for (const [ref, obj] of Array.from(ctx.enumerateIndirectObjects())) {
    if (ref.objectNumber === encNum) continue;
    const num = ref.objectNumber, gen = ref.generationNumber;
    if (obj instanceof PL.PDFStream) {
      const kind = streamKind(obj);
      if (kind.xref) { ctx.delete(ref); continue; }
      await mapStrings(obj.dict, (b) => dec(h.str, num, gen, b));
      if (!(kind.meta && !h.encMeta) && !hasIdentityCrypt(obj.dict)) {
        const contents = obj instanceof PL.PDFRawStream ? obj.contents : obj.getContents();
        const st = PL.PDFRawStream.of(obj.dict, await dec(h.stm, num, gen, contents));
        ctx.assign(ref, st);
        if (kind.objstm) objStreams.push([ref, st]);
      } else if (kind.objstm) objStreams.push([ref, obj]);
    } else await mapStrings(obj, (b) => dec(h.str, num, gen, b));
  }
  // the objects packed in object streams become ordinary objects (their strings are not encrypted a second time)
  for (const [ref, st] of objStreams) {
    st.dict.set(N("Type"), N("ObjStm"));
    await PL.PDFObjectStreamParser.forStream(st).parseIntoContext();
    ctx.delete(ref);
  }
  ctx.delete(h.encRef);
  ctx.trailerInfo.Encrypt = undefined;
  const raw = PL.PDFWriter.forContext(ctx, Infinity).serializeToBuffer ? await PL.PDFWriter.forContext(ctx, Infinity).serializeToBuffer() : null;
  // read it once more with the normal reader and save it clean (also fixes the cross-reference table)
  const d2 = await PL.PDFDocument.load(raw, { updateMetadata: false });
  return d2.save({ useObjectStreams: false });
}

// ------------------------------------------------------------------ adding protection
const randBytes = (n) => crypto.getRandomValues(new Uint8Array(n));
/** The /P value from the four permissions the screen offers. */
export function permValue({ print = true, copy = true, edit = true, annot = true } = {}) {
  let p = 0xfffff0c0;
  if (print) p |= 4 | 2048; if (edit) p |= 8 | 1024; if (copy) p |= 16 | 512; if (annot) p |= 32 | 256;
  return p | 0;
}
/**
 * Encrypts a pdf-lib document with AES-128 and returns the file's bytes.
 * o = {user, owner, print, copy, edit, annot}; an empty owner password is replaced by a random one.
 */
export async function encryptDoc(doc, o) {
  const ctx = doc.context, user = String(o.user || ""), owner = String(o.owner || "") || hex(randBytes(12));
  const p = permValue(o), id = randBytes(16), n = 16, r = 4;
  // O (algorithm 3), key (algorithm 2), U (algorithm 5)
  let ok = md5(legacyPwd(owner)); for (let i = 0; i < 50; i++) ok = md5(ok);
  ok = ok.slice(0, n);
  let O = rc4(ok, legacyPwd(user)); for (let i = 1; i <= 19; i++) O = rc4(ok.map((x) => x ^ i), O);
  const key = fileKeyLegacy(legacyPwd(user), O, p, id, r, n, true);
  const U = cat(makeU(key, id, r), new Uint8Array(16));
  // every string and stream of every object
  for (const [ref, obj] of Array.from(ctx.enumerateIndirectObjects())) {
    const k = objKey(key, ref.objectNumber, ref.generationNumber, true);
    if (obj instanceof PL.PDFStream) {
      const contents = obj instanceof PL.PDFRawStream ? obj.contents : obj.getContents();
      await mapStrings(obj.dict, (b) => aesEncryptObj(k, b));
      if (streamKind(obj).xref) continue;
      ctx.assign(ref, PL.PDFRawStream.of(obj.dict, await aesEncryptObj(k, contents)));
    } else await mapStrings(obj, (b) => aesEncryptObj(k, b));
  }
  const enc = ctx.obj({
    Filter: "Standard", V: 4, R: 4, Length: 128, P: p, EncryptMetadata: true,
    CF: { StdCF: { CFM: "AESV2", AuthEvent: "DocOpen", Length: 16 } }, StmF: "StdCF", StrF: "StdCF",
    O: PL.PDFHexString.of(hex(O)), U: PL.PDFHexString.of(hex(U)),
  });
  ctx.trailerInfo.Encrypt = ctx.register(enc);
  ctx.trailerInfo.ID = ctx.obj([PL.PDFHexString.of(hex(id)), PL.PDFHexString.of(hex(id))]);
  return doc.save({ useObjectStreams: false });
}
