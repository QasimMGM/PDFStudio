// PDFStudio — turns a text box into a transparent PNG (used when saving).
// The browser draws the text, so Arabic letters are joined and run right-to-left
// exactly as they look on screen.
import { textboxDiv } from "./annot.js";

export async function rasterTextbox(it, maxScale = 4) {
  const W = Math.max(1, Math.ceil(it.w)), H = Math.max(1, Math.ceil(it.h));
  let scale = maxScale;
  while (W * H * scale * scale > 12_000_000 && scale > 1) scale -= 0.5;
  const html = new XMLSerializer().serializeToString(textboxDiv({ ...it, w: W, h: H }));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W * scale}" height="${H * scale}" viewBox="0 0 ${W} ${H}">` +
    `<foreignObject x="0" y="0" width="${W}" height="${H}">${html}</foreignObject></svg>`;
  const img = new Image();
  img.decoding = "sync";
  await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error("raster")); img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg); });
  const c = document.createElement("canvas");
  c.width = Math.round(W * scale); c.height = Math.round(H * scale);
  c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
  const blob = await new Promise((r) => c.toBlob(r, "image/png"));
  return new Uint8Array(await blob.arrayBuffer());
}
