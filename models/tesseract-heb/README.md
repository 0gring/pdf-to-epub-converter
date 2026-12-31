# hebbook1: a Tesseract model for photographed Hebrew books

`hebbook1.traineddata.gz` is the Hebrew model the converter reads with. It is Tesseract's own `heb` model from
[tessdata_best](https://github.com/tesseract-ocr/tessdata_best) (Apache-2.0), trained further for what this
converter gets: pages of printed Hebrew books photographed with a phone. Same network, same character set, same size
and speed; the weights are 8-bit integers, as in the standard download. License: Apache-2.0.

## What it was trained on
- **Made-up lines** (about 14,000). Sentences from Hebrew Wikipedia (CC BY-SA), set in Hebrew book typefaces (Frank
  Ruhl Libre, the Culmus fonts, David Libre, Noto Serif Hebrew, Tinos), with what novels have and Wikipedia does not:
  dialogue, dashes and ellipses, pointed foreign names in unpointed text (מוּדי, סִיריוּס), words in slanted type.
  Each line is then "photographed": narrowed towards the spine, bent, blurred, made noisy, compressed, and put
  through a scanner app's contrast.
- **Real lines** (about 5,400, each used three times, twice with extra blur and noise) from photographed book pages.
  Their text was not typed in: it is where several models agreed on every word. Lines they disagreed on were left out.
  All of them come from one book; the pages the converter is measured on were kept out.
  The models did not agree on niqqud, so the points of the names were set by hand from the printed page.

Points (niqqud) outside the model's character set (holam, tsere, qubuts, shin dots) are printed in the training lines
but left out of their text, so וֹ reads as ו.

## Use
The file name is the language code the converter gives Tesseract.js (`OWN_MODELS` in `pdf-extract.js`), and the
browser caches models by that code: a retrained model needs a new name. To use it elsewhere, unpack it into a
`tessdata` folder and run `tesseract page.png out -l hebbook1`.
