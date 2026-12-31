# PDF → EPUB

A high-quality PDF to EPUB converter that runs entirely in the browser, so the file never leaves your device. It can
also **enhance an existing EPUB**: OCR for pages that are only pictures, plus new colours, text size and font.

**Use it online:** https://0gring.github.io/pdf-to-epub-converter/. Drop in a `.pdf` or `.epub`, check the live
preview, and press **Download EPUB**.

To run it locally, serve the folder over HTTP (pdf.js is an ES module, which browsers won't load from `file://`):

```sh
npx serve .        # or: python3 -m http.server
```

## What it does

A PDF stores lines of text at fixed positions. The converter rebuilds the book behind those positions, so the
EPUB has real reflowable text:

- **Paragraphs** are reassembled from lines. It uses first-line indents, short last lines, line spacing and font
  changes to tell where paragraphs end.
- **Multi-column pages:** each line is measured against its own column, so two-column text doesn't fall apart.
- **Words hyphenated at line ends** are re-joined ("thir‐ teen" → "thirteen").
- **Running headers, footers and page numbers** are removed, because the EPUB pages are different.
- **Headings and chapters** come from the PDF's bookmarks and from font sizes. They become a nested table of
  contents, and the book is split into one file per chapter.
- **Bold, italic, superscript and subscript** text keeps its styling, so footnote numbers stay superscript.
- **Pictures** are kept as sharp images, cropped from a high-resolution render of the page. Page 1 becomes the cover.
- **Right-to-left PDFs** (Hebrew, Arabic) come out in correct reading order, with RTL page progression.
- Rotated pages and password-protected PDFs work.
- **Scanned PDFs are read with OCR** (see below), so they also become real, reflowable text.

## Text recognition (OCR)

Scanned pages have no text layer, only a picture of the page. The converter reads them with
[Tesseract](https://github.com/tesseract-ocr/tesseract) (via Tesseract.js, running in the browser), at about 300 dpi:

- **Scanned pages only** (default) reads only pages without a text layer. **All pages** ignores the PDF's own text,
  which helps with PDFs whose text layer is garbled. **Off** keeps scanned pages as pictures.
- **Languages:** tick the languages the book uses: English, Hebrew, Arabic, Russian, Ukrainian, French, German,
  Spanish, Italian, Portuguese, Dutch, Polish, Turkish, Greek, Yiddish, Hindi, Chinese, Japanese and Korean. The
  default follows your browser's language. Each language model (1–15 MB) downloads once from jsDelivr and is then
  cached. The PDF itself never leaves your device.
- **Hebrew is read with this project's own model** ([`models/tesseract-heb`](models/tesseract-heb/README.md), 0.6 MB):
  Tesseract's Hebrew model, trained further on printed book pages photographed with a phone, with their pointed
  names, slanted words and blur. Tick Hebrew alone for a Hebrew book: with English ticked as well, some Hebrew words
  of a photographed page come out in Latin letters.
- **Pages of an open book are made flat first.** Near the spine the paper bends: lines curl up or down, and letters
  are photographed too narrow. The converter finds the letters, chains them into lines, fits one smooth surface to all
  the lines of the page, and redraws the page with the bend taken out and the narrow letters widened. A page blurred
  because the camera moved gets its broken letters joined again.
- **Doubtful Hebrew lines are read twice**, once within the page and once alone, and both readings of a doubtful word
  are candidates for the context correction below.
- **How well it reads:** on a 651-page Hebrew novel photographed with a phone, 36 pages were copied out by eye (8,510
  words, niqqud not counted) and compared with the finished EPUB: 35 words were wrong or missing (99.6% right), against
  335 (96.1%) with Tesseract's standard model and the earlier pipeline. About half of the 35 are on one badly blurred
  page. The model was trained on other pages of the same book, so expect a little less on a book it has never seen.
- Recognised pages go through the same rebuilding as text PDFs: paragraphs, headings, chapters, header and footer
  removal, and re-joined hyphenation. **Columns** are detected even when the gutter is narrow, and Tesseract on its
  own would mix them. **Pictures** on scanned pages are found and cropped, and stray "text" read inside them is
  dropped.
- The app shows how many pages were read with OCR and the average confidence. Low confidence usually means the
  wrong languages are ticked or the scan is low resolution.
- **Context correction (Hebrew):** for each word OCR was unsure about, the candidates are the letters OCR itself
  considered (Tesseract's per-letter alternatives) and, for unsure words, look-alike letters. Only real words are
  candidates. A Hebrew language model ([DictaBERT-tiny](https://huggingface.co/dicta-il/dictabert-tiny) by DICTA,
  CC BY 4.0) scores how well each candidate fits the sentence, and a word changes only when a candidate is clearly
  better on the model and the OCR evidence together. The book itself has the last word: a word it uses again and
  again, or next to the same neighbour elsewhere, is not replaced by one it never uses.
  - It runs locally (ONNX Runtime Web). The model (85 MB) downloads once and is cached by the browser.
  - It adds a few minutes for a 350-page book on a computer. Switch it off with *Fix words from their context*.
- **Book dictionary:** OCR mixes up look-alike letters at random places (Hebrew ו/נ, ב/כ, ח/ת, ד/ר, נ/ג; Latin
  rn/m, cl/d…). The correct spelling of a word appears many more times in the same book, so a rare word that becomes
  one of the book's frequent words by fixing one look-alike letter is corrected. Words read with high confidence,
  and pairs that are both common (אחד/אחר), are left alone. You can switch it off with *Fix look-alike letters…*.
- **Running headers and footers** are removed even when they alternate (book title and chapter title) or OCR misreads
  them. The app recognises them by the page number they carry, by fuzzy matching of repeated text at the top or
  bottom edge, and by how they stand apart from the text. A header that OCR glued onto the first line of text is
  separated first.
- **Scans that already have a hidden text layer** (made by another OCR program when the book was scanned, which is
  common in scanned books) are detected. With *Scanned pages only*, that text is used and corrected with the book
  dictionary, and the app says so. If it still has many errors, choose *All pages* to read the pages again with this
  app's OCR.
- Words split at a line end with a Hebrew maqaf (מכסה־ / המנוע) are joined, even when OCR read the maqaf as ך.
- **Diagnostic report** (button under the book details): for a page you choose, it lists what the converter found at
  the top and bottom of that page and the neighbouring ones, and why each line was kept or removed. It's short enough to
  paste into a bug report.
- For Hebrew or Arabic books, tick only that language. Adding English makes look-alike letters worse, and the app
  points this out.
- OCR does not detect bold or italic, and the quality depends on the scan. 300 dpi scans work best.

## Enhancing an existing EPUB

Open an `.epub` instead of a PDF:

- **Pages that are pictures of text** are read with OCR and replaced by real, reflowable text. This covers scanned
  books, image-only and fixed-layout EPUBs. The text goes through the same paragraph, heading, header/footer and
  hyphenation clean-up as a PDF, and illustrations on those pages are kept. A fixed-layout book becomes
  reflowable, and the old page-positioning styles are removed from the pages that were replaced.
- **Everything else is kept**: chapters, real text, the cover, the table of contents, fonts and file names.
- **Appearance:** inverted, dark, sepia or custom colours, text size, font, line spacing and justification are added
  as one extra stylesheet, which wins over the book's own styles. The title and author can be changed.
- OCR modes for EPUBs: *Scanned pages only* replaces pages that are essentially a picture. *All pages* reads every
  picture in the book, and a picture without text stays a picture.
- Command line: `node cli.mjs book.epub --invert --lang heb` writes `book-enhanced.epub`.

## Inverted colours and reflowing zoom

- **Colours:** Original, **Inverted** (white text on black), dark grey, sepia, or your own text and background colours.
  Pictures keep their real colours unless you tick *Invert pictures too*.
- **Text zoom (50–400%):** the text reflows, so the lines re-wrap to the screen and the book spreads over more pages
  instead of being cropped. The preview keeps your place in the book while you zoom. Use the slider, `A−`/`A+`, the
  `+`/`−` keys, Ctrl/⌘ + scroll, a trackpad pinch, or a two-finger pinch on touch screens.
- The preview is paginated like an e-reader screen (phone, 6″/7″ e-reader, tablet, or paper sizes).
- With *Save colours, text size and font into the EPUB* ticked, the chosen theme, text size, font, line spacing and
  justification are written into the EPUB's stylesheet. Readers that apply their own themes (Kindle, Apple Books)
  may override the colours; their night mode does the same inversion.
- Keyboard: `←`/`→` turn pages, `I` toggles inverted colours.

## Command line

The same engine runs in headless Chromium:

```sh
npm install && npx playwright install chromium
node cli.mjs book.pdf -o book.epub --invert --text-size 120%
```

OCR options: `--ocr auto|all|off` and `--lang heb+eng`. For fully offline use, put `<lang>.traineddata.gz` files
in a folder and pass `--lang-dir <folder>`; they are available from the `@tesseract.js-data/<lang>` npm packages,
in the `4.0.0_best_int` folder.

Run `node cli.mjs --help` for every option.

## Files

| File | |
|---|---|
| `pdf-extract.js` | reads the PDF with pdf.js (lines with positions, sizes and styles; pictures; bookmarks), and runs OCR on scanned pages |
| `structure.js` | rebuilds paragraphs, headings and chapters, and removes headers and footers (no DOM, so it re-runs instantly) |
| `context-correct.js` | Hebrew context correction: WordPiece tokenizer, candidates from OCR alternatives, scoring with the language model |
| `models/tesseract-heb/` | the Hebrew text recognition model (Apache-2.0, see its README) |
| `models/dictabert-tiny/` | DictaBERT-tiny converted to ONNX and quantised (CC BY 4.0, see its README) |
| `vendor/ort/` | [ONNX Runtime Web](https://onnxruntime.ai/) 1.31.1 (MIT) |
| `epub-enhance.js` | enhances an existing EPUB: OCR of page pictures, appearance stylesheet, title and author |
| `epub-build.js` | writes the EPUB 3 file (with an EPUB 2 NCX table of contents for older readers) |
| `reader.js` | the paginated EPUB preview (colour themes, reflowing zoom) |
| `app.js`, `index.html`, `style.css` | the web app |
| `cli.mjs`, `engine.html` | the command-line converter |
| `vendor/tesseract/` | [Tesseract.js](https://tesseract.projectnaptha.com/) 6.0.1 + core 6.0.0 (Apache-2.0) for OCR. One fix in `worker.min.js`: languages given as `{ code, data }` are initialised by `code` |
| `vendor/pdfjs/` | [pdf.js](https://mozilla.github.io/pdf.js/) 4.10.38 (Apache-2.0) |
| `vendor/jszip.min.js` | [JSZip](https://stuk.github.io/jszip/) 3.10.1 (MIT) |
| `.github/workflows/pages.yml` | publishes the app to GitHub Pages on every push to `main` |
