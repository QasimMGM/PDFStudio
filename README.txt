# PDFStudio

PDFStudio is a free PDF reader and annotator for Windows with first-class Arabic support. It is built with Rust and Tauri, with a fast, clean interface in Arabic and English (light and dark themes).

Official page: https://github.com/QasimMGM/PDFStudio

Downloads: https://github.com/QasimMGM/PDFStudio/releases

## Features

- Reading: tabs, thumbnails, outline, continuous / single / spread view, zoom and fit modes, rotation, and fast search that understands Arabic (ignores diacritics and tatweel, unifies hamza forms).
- Correct Arabic text: copied text keeps the right letter order and joining, and only the selected words are copied.
- Annotating: highlight / underline / strikeout, notes, text boxes (Arabic and English), freehand pen, rectangles, ellipses, lines, arrows, and inserted images.
  Every element has fill color, outline color, outline width and opacity.
- Stamps and signatures: organized in groups; create from an image (with background removal), a PDF file, typed text in any font and color, or a pen drawing. Repeat on other pages, lock the size, or merge into the page.
- Comments are saved as real PDF annotations that any PDF reader displays, and stay editable when the file is reopened. A flattened copy can also be saved.
- Customizable keyboard shortcuts that work with any keyboard layout, comments list with search and replies, undo / redo, and a command palette.

## License and credits: © QasimMGM.

Built automatically with GitHub Actions on Windows (Tauri v2). PDF rendering uses pdf.js and PDF writing uses pdf-lib.
