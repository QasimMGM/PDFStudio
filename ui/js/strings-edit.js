// PDFStudio — texts of the Edit mode (Arabic / English).
import { addStrings } from "./i18n.js";

addStrings({
  editHint: "انقر على أي سطر نص في الصفحة لتحريره. اضغط Enter للتأكيد أو Esc للإلغاء.",
  editNone: "لم يُحدَّد سطر. انقر على نص في الصفحة لتحريره.",
  editLine: "السطر المحدد", editDetected: "الخط الأصلي المكتشف", editUnknownFont: "غير معروف",
  editSize: "الحجم (نقطة)", editColor: "اللون", editBold: "عريض", editItalic: "مائل",
  editArFont: "الخط العربي", editLatFont: "الخط اللاتيني", editDir: "اتجاه الكتابة",
  editDirRtl: "من اليمين لليسار", editDirLtr: "من اليسار لليمين",
  editAlign: "المحاذاة", alignStart: "بداية السطر", alignCenter: "وسط", alignEnd: "نهاية السطر",
  editRevert: "استرجاع النص الأصلي", editDelete: "حذف نص السطر",
  editCount: "{n} تعديل نصي", editNoteFonts: "يُكتب النص الجديد بخط مضمَّن في الملف يطابق أقرب نمط للخط الأصلي. يمكنك تغيير الخط من هنا.",
  editRotated: "تحرير النص في الصفحات المُدارة غير مدعوم بعد.",
  editCovered: "تعذّر حذف النص الأصلي من {n} سطر (بنية غير معتادة)، فتمت تغطيته بلون الصفحة.",
  editOrigText: "النص الأصلي", editFontsSection: "الخط", editTextSection: "التنسيق",
  editUndoHint: "التراجع والإعادة يعملان على تعديلات النص.",
}, {
  editHint: "Click any line of text on the page to edit it. Press Enter to confirm or Esc to cancel.",
  editNone: "No line selected. Click some text on the page to edit it.",
  editLine: "Selected line", editDetected: "Detected original font", editUnknownFont: "unknown",
  editSize: "Size (pt)", editColor: "Colour", editBold: "Bold", editItalic: "Italic",
  editArFont: "Arabic font", editLatFont: "Latin font", editDir: "Text direction",
  editDirRtl: "Right to left", editDirLtr: "Left to right",
  editAlign: "Alignment", alignStart: "Line start", alignCenter: "Center", alignEnd: "Line end",
  editRevert: "Restore original text", editDelete: "Delete the line's text",
  editCount: "{n} text edit(s)", editNoteFonts: "New text is written with an embedded font that matches the closest style of the original font. You can change it here.",
  editRotated: "Editing text on rotated pages is not supported yet.",
  editCovered: "The original text of {n} line(s) could not be removed (unusual structure), so it was covered with the page colour.",
  editOrigText: "Original text", editFontsSection: "Font", editTextSection: "Formatting",
  editUndoHint: "Undo and redo work on text edits.",
});
