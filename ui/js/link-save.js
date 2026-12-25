// PDFStudio — writes the link changes into the PDF (real Link annotations).
import * as PL from "../vendor/pdf-lib/pdf-lib.esm.min.js";
const { PDFName, PDFString, PDFArray, PDFDict, PDFNumber } = PL;

const near = (a, b) => a.length === 4 && b.length === 4 && a.every((v, i) => Math.abs(v - b[i]) < 0.75);
const norm = (r) => [Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])];

export function applyLinks(doc, changes) {
  const pages = doc.getPages(), ctx = doc.context;
  for (const c of changes) {
    const page = pages[c.page - 1]; if (!page) continue;
    if (c.origRect) {
      const annots = page.node.Annots();
      if (annots) {
        const want = norm(c.origRect);
        for (let i = annots.size() - 1; i >= 0; i--) {
          const d = ctx.lookupMaybe(annots.get(i), PDFDict); if (!d) continue;
          const st = d.get(PDFName.of("Subtype")); if (!st || String(st) !== "/Link") continue;
          const r = d.lookupMaybe(PDFName.of("Rect"), PDFArray); if (!r) continue;
          const nums = []; for (let j = 0; j < 4; j++) { const v = r.lookupMaybe(j, PDFNumber); nums.push(v ? v.asNumber() : NaN); }
          if (near(norm(nums), want)) { annots.remove(i); break; }
        }
      }
    }
    if (c.deleted) continue;
    let action;
    if (c.url) action = ctx.obj({ S: "URI", URI: PDFString.of(c.url) });
    else {
      const target = pages[(c.destPage || 1) - 1] || pages[0];
      action = ctx.obj({ S: "GoTo", D: [target.ref, PDFName.of("Fit")] });
    }
    const ref = ctx.register(ctx.obj({ Type: "Annot", Subtype: "Link", Rect: norm(c.rect), Border: [0, 0, 0], F: 4, A: action }));
    page.node.addAnnot(ref);
  }
}
