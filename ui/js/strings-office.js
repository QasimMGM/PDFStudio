// PDFStudio - texts of the Office -> PDF conversion (Arabic / English).
import { addStrings } from "./i18n.js";

addStrings({
  officeConverting: "جارٍ تحويل {f} إلى PDF… قد يستغرق ذلك بضع ثوانٍ",
  officeNoApp: "لا يمكن تحويل {f}: يلزم تثبيت Microsoft {app} على هذا الجهاز.",
  officePassword: "لا يمكن تحويل {f}: الملف محمي بكلمة مرور.",
  officeEmpty: "لا يوجد في {f} شيء لتحويله.",
  officeTimeout: "استغرق تحويل {f} وقتًا طويلًا فتوقّف.",
  officeNeedsApp: "تحويل ملفات Office يعمل في تطبيق سطح المكتب فقط: {f}",
  officeFailed: "تعذّر تحويل {f}: {e}",
}, {
  officeConverting: "Converting {f} to PDF… this may take a few seconds",
  officeNoApp: "Cannot convert {f}: Microsoft {app} must be installed on this computer.",
  officePassword: "Cannot convert {f}: the file is password-protected.",
  officeEmpty: "There is nothing to convert in {f}.",
  officeTimeout: "Converting {f} took too long and was stopped.",
  officeNeedsApp: "Office files can only be converted in the desktop app: {f}",
  officeFailed: "Could not convert {f}: {e}",
});
