// PDFStudio — interface texts (Arabic / English).
// Every visible string lives here so both languages always stay in step.

const STR = {
  ar: {
    appName: "PDFStudio",
    open: "فتح", openFile: "فتح ملف PDF", close: "إغلاق", settings: "الإعدادات", about: "حول البرنامج",
    modeRead: "قراءة", modeAnnotate: "تعليق", modeEdit: "تحرير", modeOrganize: "تنظيم الصفحات",
    modeSoon: "هذا الوضع قيد الإنشاء وسيأتي في المراحل القادمة. يمكنك الآن القراءة والبحث والتنقل.",
    modeSoonTitle: "قيد الإنشاء:",
    cmdPlaceholder: "ابحث عن أمر أو اكتب رقم صفحة…",
    paletteHint: "اكتب اسم الأمر، أو رقم صفحة للانتقال إليها",
    paletteEmpty: "لا توجد أوامر مطابقة",
    goToPageN: "الانتقال إلى الصفحة {n}",
    pages: "الصفحات", outline: "الإشارات المرجعية", search: "بحث", properties: "الخصائص",
    toggleSidebar: "إظهار/إخفاء الشريط الجانبي", toggleProps: "إظهار/إخفاء لوحة الخصائص",
    searchPlaceholder: "ابحث في المستند…",
    searchLoose: "تجاهل التشكيل والهمزات والتاء المربوطة",
    prevResult: "النتيجة السابقة", nextResult: "النتيجة التالية",
    searchCount: "{n} نتيجة", searchNone: "لا توجد نتائج", searching: "جارٍ البحث… {p}٪",
    page: "الصفحة", of: "من", prevPage: "الصفحة السابقة", nextPage: "الصفحة التالية",
    firstPage: "الصفحة الأولى", lastPage: "الصفحة الأخيرة",
    viewSingle: "صفحة واحدة", viewContinuous: "تمرير مستمر", viewSpread: "صفحتان",
    rotateView: "تدوير العرض", zoom: "التكبير", zoomIn: "تكبير", zoomOut: "تصغير",
    fitWidth: "ملاءمة العرض", fitPage: "ملاءمة الصفحة", actualSize: "الحجم الفعلي",
    welcomeText: "افتح ملف PDF للقراءة والبحث. وضع التعليق جاهز؛ أوضاع التحرير وتنظيم الصفحات تأتي في المراحل القادمة.",
    dropHint: "أو اسحب ملفات PDF وأفلتها هنا",
    dropHere: "أفلت ملفات PDF هنا لفتحها",
    recent: "الملفات الأخيرة", removeRecent: "إزالة من القائمة",
    noOutline: "لا يحتوي هذا المستند على إشارات مرجعية.",
    noDoc: "لا يوجد مستند مفتوح.",
    docInfo: "المستند", fileInfo: "الملف", pageInfo: "الصفحة الحالية",
    fileName: "الاسم", filePath: "المسار", fileSize: "الحجم", pageCount: "عدد الصفحات",
    title: "العنوان", author: "المؤلف", subject: "الموضوع", keywords: "الكلمات المفتاحية",
    creator: "التطبيق المنشئ", producer: "المُنتِج", created: "تاريخ الإنشاء", modified: "تاريخ التعديل",
    pdfVersion: "إصدار PDF", pageSize: "المقاس", orientation: "الاتجاه",
    portrait: "عمودي", landscape: "أفقي", textLayerInfo: "النص", hasText: "يحتوي على نص قابل للتحديد",
    noText: "صورة فقط (ممسوح ضوئياً)", unknown: "—",
    loading: "جارٍ التحميل…",
    openFailed: "تعذّر فتح الملف: {f}",
    notPdf: "الملف ليس بصيغة PDF: {f}",
    passwordTitle: "ملف محمي بكلمة مرور", passwordText: "أدخل كلمة المرور لفتح «{f}»",
    passwordWrong: "كلمة المرور غير صحيحة، حاول مرة أخرى.", password: "كلمة المرور", ok: "موافق", cancel: "إلغاء",
    general: "عام", shortcuts: "اختصارات لوحة المفاتيح",
    language: "اللغة", theme: "المظهر", themeLight: "فاتح", themeDark: "داكن", themeSystem: "حسب النظام",
    defaultZoom: "التكبير الافتراضي", spreadOrder: "ترتيب الصفحتين المتقابلتين",
    spreadRtl: "من اليمين إلى اليسار (كتب عربية)", spreadLtr: "من اليسار إلى اليمين",
    fixLigatures: "إصلاح الحروف المركّبة في النص العربي", fixLigaturesHint: "يصحّح ظهور (في، لا، الإسلامية) معكوسة عند النسخ والبحث والتحرير في ملفات Word وPDF24. يُطبَّق عند فتح الملف.", on: "مفعّل", off: "معطّل",
    fontFolders: "مجلدات خطوط إضافية", fontFoldersHint: "الخطوط الموجودة في هذه المجلدات (وفي مجلداتها الفرعية) تظهر في قائمة الخط وتُستعمل في المطابقة التلقائية للخط الأصلي، دون الحاجة إلى تثبيتها في ويندوز.", addFolder: "إضافة مجلد", removeFolder: "إزالة", fontFoldersCount: "عدد الخطوط المقروءة من مجلداتك: {n}", fontFoldersNone: "لا توجد مجلدات مضافة", fontFoldersDesktop: "هذه الميزة تعمل في تطبيق سطح المكتب فقط.",
    defaultView: "طريقة العرض الافتراضية",
    shortcutHint: "انقر على المربع ثم اضغط الاختصار الجديد. Esc للإلغاء، Backspace للحذف. تعمل الاختصارات بأي لغة كتابة.",
    linkAskTitle: "فتح رابط", linkAskBody: "هذا الملف يريد فتح الرابط التالي في المتصفح. افتحه فقط إن كنت تثق بالملف.", linkOpen: "فتح", linkTrust: "لا تسأل مرة أخرى لموقع {s}", linkBlocked: "رابط غير مسموح به (يُسمح بروابط المواقع والبريد فقط).", trustedSites: "مواقع لا تُسأل عنها عند فتح روابطها", trustedNone: "لا توجد مواقع بعد.",
    quitTitle: "تغييرات غير محفوظة", quitBody: "توجد تغييرات غير محفوظة في {n} ملف. هل تريد حفظها قبل إغلاق البرنامج؟", saveAllQuit: "حفظ الكل وإغلاق", quitNoSave: "إغلاق دون حفظ", quitSaveFailed: "تعذّر حفظ بعض الملفات، لذلك بقي البرنامج مفتوحًا.",
    pressKeys: "اضغط الاختصار…", resetShortcuts: "استعادة الاختصارات الافتراضية", conflict: "مستخدم في: {a}",
    none: "بلا",
    focusMode: "وضع القراءة المركّزة", exitFocus: "اضغط Esc أو F11 للخروج من وضع القراءة المركّزة",
    closeTab: "إغلاق التبويب", winMin: "تصغير", winMax: "تكبير", winRestore: "استعادة", winClose: "إغلاق", goHome: "الصفحة الرئيسية", homeTab: "الرئيسية", nextTab: "التبويب التالي", prevTab: "التبويب السابق", find: "بحث في المستند",
    palette: "لوحة الأوامر", toggleTheme: "تبديل المظهر الفاتح/الداكن", switchLanguage: "English — تبديل اللغة",
    copied: "تم النسخ", version: "الإصدار", aboutText: "قارئ ومحرر ملفات PDF يدعم العربية والإنجليزية.",
    website: "الموقع",
  },
  en: {
    appName: "PDFStudio",
    open: "Open", openFile: "Open PDF file", close: "Close", settings: "Settings", about: "About",
    modeRead: "Read", modeAnnotate: "Annotate", modeEdit: "Edit", modeOrganize: "Organize pages",
    modeSoon: "This mode is under construction and comes in the next stages. You can read, search and navigate now.",
    modeSoonTitle: "Coming soon:",
    cmdPlaceholder: "Search commands or type a page number…",
    paletteHint: "Type a command name, or a page number to jump to it",
    paletteEmpty: "No matching commands",
    goToPageN: "Go to page {n}",
    pages: "Pages", outline: "Bookmarks", search: "Search", properties: "Properties",
    toggleSidebar: "Show/hide sidebar", toggleProps: "Show/hide properties panel",
    searchPlaceholder: "Search the document…",
    searchLoose: "Ignore diacritics, hamza and taa marbuta",
    prevResult: "Previous result", nextResult: "Next result",
    searchCount: "{n} results", searchNone: "No results", searching: "Searching… {p}%",
    page: "Page", of: "of", prevPage: "Previous page", nextPage: "Next page",
    firstPage: "First page", lastPage: "Last page",
    viewSingle: "Single page", viewContinuous: "Continuous", viewSpread: "Two pages",
    rotateView: "Rotate view", zoom: "Zoom", zoomIn: "Zoom in", zoomOut: "Zoom out",
    fitWidth: "Fit width", fitPage: "Fit page", actualSize: "Actual size",
    welcomeText: "Open a PDF file to read and search it. Annotate mode is ready; Edit and Organize modes come in the next stages.",
    dropHint: "or drag and drop PDF files here",
    dropHere: "Drop PDF files here to open them",
    recent: "Recent files", removeRecent: "Remove from list",
    noOutline: "This document has no bookmarks.",
    noDoc: "No document is open.",
    docInfo: "Document", fileInfo: "File", pageInfo: "Current page",
    fileName: "Name", filePath: "Path", fileSize: "Size", pageCount: "Pages",
    title: "Title", author: "Author", subject: "Subject", keywords: "Keywords",
    creator: "Creator", producer: "Producer", created: "Created", modified: "Modified",
    pdfVersion: "PDF version", pageSize: "Size", orientation: "Orientation",
    portrait: "Portrait", landscape: "Landscape", textLayerInfo: "Text", hasText: "Has selectable text",
    noText: "Image only (scanned)", unknown: "—",
    loading: "Loading…",
    openFailed: "Could not open the file: {f}",
    notPdf: "Not a PDF file: {f}",
    passwordTitle: "Password-protected file", passwordText: "Enter the password to open “{f}”",
    passwordWrong: "Wrong password, try again.", password: "Password", ok: "OK", cancel: "Cancel",
    general: "General", shortcuts: "Keyboard shortcuts",
    language: "Language", theme: "Theme", themeLight: "Light", themeDark: "Dark", themeSystem: "System",
    defaultZoom: "Default zoom", spreadOrder: "Two-page order",
    spreadRtl: "Right to left (Arabic books)", spreadLtr: "Left to right",
    fixLigatures: "Fix Arabic ligature letters", fixLigaturesHint: "Fixes letters such as \"في\" or \"لا\" appearing reversed when copying, searching and editing files made by Word or PDF24. Applied when a file is opened.", on: "On", off: "Off",
    fontFolders: "Extra font folders", fontFoldersHint: "Fonts in these folders (and their sub-folders) appear in the font list and are used when matching the original font automatically, without installing them in Windows.", addFolder: "Add folder", removeFolder: "Remove", fontFoldersCount: "Fonts read from your folders: {n}", fontFoldersNone: "No folders added", fontFoldersDesktop: "This feature works in the desktop app only.",
    defaultView: "Default view",
    shortcutHint: "Click a box, then press the new shortcut. Esc cancels, Backspace clears. Shortcuts work in any keyboard language.",
    linkAskTitle: "Open link", linkAskBody: "This file wants to open the following link in your browser. Open it only if you trust the file.", linkOpen: "Open", linkTrust: "Do not ask again for {s}", linkBlocked: "Link not allowed (only web and e-mail links are allowed).", trustedSites: "Sites that open without asking", trustedNone: "No sites yet.",
    quitTitle: "Unsaved changes", quitBody: "{n} file(s) have unsaved changes. Save them before closing the program?", saveAllQuit: "Save all and close", quitNoSave: "Close without saving", quitSaveFailed: "Some files could not be saved, so the program stays open.",
    pressKeys: "Press keys…", resetShortcuts: "Restore default shortcuts", conflict: "Used by: {a}",
    none: "None",
    focusMode: "Focus reading mode", exitFocus: "Press Esc or F11 to leave focus reading mode",
    closeTab: "Close tab", winMin: "Minimize", winMax: "Maximize", winRestore: "Restore", winClose: "Close", goHome: "Home page", homeTab: "Home", nextTab: "Next tab", prevTab: "Previous tab", find: "Find in document",
    palette: "Command palette", toggleTheme: "Toggle light/dark theme", switchLanguage: "العربية — Switch language",
    copied: "Copied", version: "Version", aboutText: "A PDF reader and editor with Arabic and English support.",
    website: "Website",
  },
};

let lang = "ar";

/** Let other modules register their own texts (both languages). */
export function addStrings(ar, en) { Object.assign(STR.ar, ar); Object.assign(STR.en, en); }

export function setLang(l) { lang = STR[l] ? l : "ar"; }
export function getLang() { return lang; }

export function t(key, vars) {
  let s = (STR[lang] && STR[lang][key]) ?? STR.en[key] ?? key;
  if (vars) for (const k in vars) s = s.replaceAll("{" + k + "}", vars[k]);
  return s;
}

/** Apply translations to every element carrying data-i18n* attributes. */
export function applyI18n(root = document) {
  document.documentElement.lang = lang;
  document.documentElement.dir = lang === "ar" ? "rtl" : "ltr";
  root.querySelectorAll("[data-i18n]").forEach((el) => { el.textContent = t(el.dataset.i18n); });
  root.querySelectorAll("[data-i18n-title]").forEach((el) => {
    el.title = t(el.dataset.i18nTitle);
    if (!el.textContent.trim()) el.setAttribute("aria-label", t(el.dataset.i18nTitle));
  });
  root.querySelectorAll("[data-i18n-ph]").forEach((el) => { el.placeholder = t(el.dataset.i18nPh); });
  root.querySelectorAll("[data-i18n-aria]").forEach((el) => { el.setAttribute("aria-label", t(el.dataset.i18nAria)); });
}

/** Format numbers with Western digits in both languages (clearer for page numbers). */
export function num(n) { return String(n); }
