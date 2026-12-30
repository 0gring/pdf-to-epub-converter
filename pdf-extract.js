// PDF -> text lines and pictures, using pdf.js.
// A PDF only knows where each piece of text sits on the page. This file turns those pieces into lines with
// positions, font sizes, bold/italic/superscript runs and writing direction, and captures the pictures as
// images. structure.js then rebuilds paragraphs, headings and chapters from these lines.
(function (global) {
  'use strict';

  const BASE = new URL('.', (document.currentScript && document.currentScript.src) || location.href).href;
  let pdfjsPromise = null;
  function loadPdfjs() {
    if (!pdfjsPromise) {
      pdfjsPromise = import(`${BASE}vendor/pdfjs/pdf.min.mjs`).then((lib) => {
        lib.GlobalWorkerOptions.workerSrc = `${BASE}vendor/pdfjs/pdf.worker.min.mjs`;
        return lib;
      });
    }
    return pdfjsPromise;
  }

  const RTL_CHARS = /[֐-ࣿיִ-﷿ﹰ-﻿]/g;
  const LTR_CHARS = /[A-Za-zÀ-ɏͰ-ϿЀ-ӿ]/g;
  const count = (s, re) => (s.match(re) || []).length;

  // A title that is really a file name ("2026_12_09_Book name.pdf", which "Print to PDF" writes) is cleaned up.
  // scanner apps write their own name (and a date) as the title and author: that is not the book's
  const SCANNER = /^(camscanner|adobe scan|microsoft lens|office lens|genius scan|scanbot|tiny ?scanner|clear ?scan|notebloc|scanned (document|image)|scan|untitled|document|new document)\b/i;
  function fromScanner(t) { return SCANNER.test(String(t || '').trim()); }

  function cleanTitle(t) {
    let s = String(t || '').trim();
    if (fromScanner(s)) return '';
    if (!/\.(pdf|docx?|epub|txt|html?)$/i.test(s) && !/^\d{4}[_-]\d{2}[_-]\d{2}/.test(s)) return s;
    s = s.replace(/\.(pdf|docx?|epub|txt|html?)$/i, '').replace(/^\d{4}[_-]\d{2}[_-]\d{2}[_\s-]*/, '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
    return s;
  }

  // ---------------------------------------------------------------------------------------------------------
  async function extractPdf(data, options) {
    const o = Object.assign({ imageScale: 2.5, keepImages: true, password: undefined, onProgress: () => {} }, options);
    const pdfjs = await loadPdfjs();
    const task = pdfjs.getDocument({
      data,
      password: o.password,
      isEvalSupported: false,
      cMapUrl: `${BASE}vendor/pdfjs/cmaps/`,
      cMapPacked: true,
      standardFontDataUrl: `${BASE}vendor/pdfjs/standard_fonts/`,
    });
    const pdf = await task.promise;

    let info = {};
    try { info = (await pdf.getMetadata()).info || {}; } catch (_) { /* no metadata */ }

    const pages = [];
    try {
      for (let n = 1; n <= pdf.numPages; n++) {
        o.onProgress((n - 1) / pdf.numPages, `Reading page ${n} of ${pdf.numPages}`);
        o.pageLabel = { n, total: pdf.numPages };
        const page = await pdf.getPage(n);
        pages.push(await extractPage(pdfjs, page, o));
        page.cleanup();
      }
    } finally {
      if (o.ocrWorker) { try { (await o.ocrWorker).terminate(); } catch (_) { /* never started */ } }
    }

    const outline = await readOutline(pdf, pages);
    let cover = null;
    try {
      const first = await pdf.getPage(1);
      cover = await renderToDataUrl(first, 1.6, null, 0.9);
    } catch (_) { /* no cover */ }
    o.onProgress(1, 'Done');
    const result = {
      title: cleanTitle(info.Title),
      author: fromScanner(info.Author) ? '' : (info.Author || '').trim(),
      language: (info.Language || '').trim(),
      numPages: pdf.numPages,
      pages,
      outline,
      cover,
    };
    await pdf.destroy();
    return result;
  }

  // ---------------------------------------------------------------------------------------------------------
  async function extractPage(pdfjs, page, o) {
    const opList = await page.getOperatorList(); // also loads the fonts, so their names (Bold/Italic) are known
    const tc = await page.getTextContent({ disableNormalization: false });

    // Read the page in the orientation that makes most of its text horizontal. That is usually the page's own
    // rotation, but some PDFs rotate the page without rotating the text (or scan sideways).
    let vp = page.getViewport({ scale: 1 });
    let best = -1;
    for (const rot of [page.rotate, 0, 90, 180, 270]) {
      const v = page.getViewport({ scale: 1, rotation: rot });
      let score = 0;
      for (const it of tc.items) {
        if (!it.str || !it.transform) continue;
        const m = pdfjs.Util.transform(v.transform, it.transform);
        if (m[0] > 0 && Math.abs(m[1]) < m[0] * 0.2) score += it.str.length;
      }
      if (score > best) { best = score; vp = v; }
    }
    const rotation = vp.rotation;

    const fontCache = new Map();
    const fontInfo = (name) => {
      if (fontCache.has(name)) return fontCache.get(name);
      let f = null;
      try { f = page.commonObjs.get(name); } catch (_) { /* not loaded */ }
      const style = (tc.styles && tc.styles[name]) || {};
      const fullName = `${(f && f.name) || ''} ${style.fontFamily || ''}`;
      const res = {
        bold: !!(f && (f.bold || f.black)) || /bold|black|heavy|semibold|demi|\bw[6-9]\b/i.test(fullName),
        italic: !!(f && f.italic) || /italic|oblique|\bit\b/i.test(fullName),
        mono: /mono|courier|consol/i.test(fullName),
      };
      fontCache.set(name, res);
      return res;
    };

    // 1. text pieces in page coordinates (top-left origin, CSS-like)
    const pieces = [];
    for (const it of tc.items) {
      if (typeof it.str !== 'string') continue;
      // measured after the page's own rotation, so landscape / rotated pages read normally
      const [a, b, c, d, x, y] = pdfjs.Util.transform(vp.transform, it.transform);
      const size = Math.hypot(c, d) || Math.hypot(a, b) || it.height || 10;
      if (Math.abs(b) > Math.abs(a) * 0.2) continue; // rotated text (margin notes, watermarks)
      const width = it.width;
      if (!it.str && !it.hasEOL) continue;
      pieces.push({ text: it.str, x, base: y, w: width, size, dir: it.dir, font: fontInfo(it.fontName), eol: it.hasEOL });
    }

    // 2. lines: pieces that share a baseline, in content-stream order (which follows columns in most PDFs)
    const lines = [];
    let cur = null;
    for (const p of pieces) {
      if (!p.text.trim()) {
        if (cur && p.text) cur.pieces.push(p);
        continue;
      }
      const sameLine = cur &&
        Math.abs(p.base - cur.base) < Math.max(p.size, cur.size) * 0.55 &&
        p.x < cur.right + cur.size * 3 && p.x + p.w > cur.left - cur.size * 3;
      if (!sameLine) {
        cur = { pieces: [], base: p.base, size: p.size, left: p.x, right: p.x + p.w };
        lines.push(cur);
      }
      cur.pieces.push(p);
      cur.left = Math.min(cur.left, p.x);
      cur.right = Math.max(cur.right, p.x + p.w);
      if (p.size > cur.size * 1.05 && p.text.trim().length > 1) { cur.size = p.size; cur.base = p.base; }
    }

    const outLines = [];
    for (const l of lines) {
      const text = l.pieces.map((p) => p.text).join('');
      const rtl = count(text, RTL_CHARS) > count(text, LTR_CHARS);
      const words = l.pieces.filter((p) => p.text.trim());
      words.sort((p, q) => (rtl ? (q.x + q.w) - (p.x + p.w) : p.x - q.x));
      // body size of the line = size covering most characters
      const sizes = new Map();
      for (const p of words) { const k = Math.round(p.size * 2) / 2; sizes.set(k, (sizes.get(k) || 0) + p.text.length); }
      const lineSize = [...sizes.entries()].sort((x, y) => y[1] - x[1])[0][0];
      const mainBase = (words.find((p) => Math.abs(p.size - lineSize) < 0.6) || words[0]).base;

      const runs = [];
      let prev = null;
      for (const p of words) {
        let t = p.text;
        if (prev) {
          const gap = rtl ? prev.x - (p.x + p.w) : p.x - (prev.x + prev.w);
          if (gap > Math.min(p.size, prev.size) * 0.18 && !/\s$/.test(prev.text) && !/^\s/.test(t)) runs[runs.length - 1].text += ' ';
        }
        const sup = p.size < lineSize * 0.85 && p.base < mainBase - lineSize * 0.15;
        const sub = p.size < lineSize * 0.85 && p.base > mainBase + lineSize * 0.1;
        const style = { b: p.font.bold, i: p.font.italic, m: p.font.mono, sup, sub };
        const last = runs[runs.length - 1];
        if (last && last.b === style.b && last.i === style.i && last.m === style.m && last.sup === style.sup && last.sub === style.sub) last.text += t;
        else runs.push(Object.assign({ text: t }, style));
        prev = p;
      }
      runs.forEach((r) => { r.text = r.text.replace(/\s+/g, ' '); });
      if (runs.length) { runs[0].text = runs[0].text.replace(/^\s+/, ''); runs[runs.length - 1].text = runs[runs.length - 1].text.replace(/\s+$/, ''); }
      const lineText = runs.map((r) => r.text).join('');
      if (!lineText) continue;
      outLines.push({
        runs,
        text: lineText,
        size: lineSize,
        base: mainBase,
        top: mainBase - lineSize * 0.8,
        bottom: mainBase + lineSize * 0.25,
        left: l.left,
        right: l.right,
        rtl,
      });
    }

    // 3. pictures: follow the drawing operations to find where each image is painted
    const images = [];
    const textChars = outLines.reduce((s, l) => s + l.text.length, 0);
    const OPS = pdfjs.OPS;
    const Util = pdfjs.Util;
    let ctm = vp.transform.slice();
    const stack = [];
    for (let i = 0; i < opList.fnArray.length; i++) {
      const fn = opList.fnArray[i];
      const args = opList.argsArray[i];
      if (fn === OPS.save) stack.push(ctm);
      else if (fn === OPS.restore) ctm = stack.pop() || ctm;
      else if (fn === OPS.transform) ctm = Util.transform(ctm, args);
      else if (fn === OPS.paintFormXObjectBegin) { stack.push(ctm); if (args && args[0]) ctm = Util.transform(ctm, args[0]); }
      else if (fn === OPS.paintFormXObjectEnd) ctm = stack.pop() || ctm;
      else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject || fn === OPS.paintImageXObjectRepeat || fn === OPS.paintImageMaskXObject) {
        const pts = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([px, py]) => Util.applyTransform([px, py], ctm));
        const xs = pts.map((p) => p[0]);
        const ys = pts.map((p) => p[1]);
        const box = {
          left: Math.max(0, Math.min(...xs)), right: Math.min(vp.width, Math.max(...xs)),
          top: Math.max(0, Math.min(...ys)), bottom: Math.min(vp.height, Math.max(...ys)),
        };
        if (box.right - box.left < 16 || box.bottom - box.top < 16) continue; // bullets, rules, specks
        images.push(box);
      }
    }

    // merge overlapping boxes (pictures made of tiles)
    const merged = [];
    for (const b of images.sort((p, q) => p.top - q.top)) {
      const m = merged.find((x) => b.left < x.right + 2 && b.right > x.left - 2 && b.top < x.bottom + 2 && b.bottom > x.top - 2);
      if (m) { m.left = Math.min(m.left, b.left); m.right = Math.max(m.right, b.right); m.top = Math.min(m.top, b.top); m.bottom = Math.max(m.bottom, b.bottom); } else merged.push(Object.assign({}, b));
    }

    const pageArea = vp.width * vp.height;
    const scanned = textChars < 20;
    // A page picture under real text: a scan whose text layer was made by some other OCR program. That text
    // is kept (fast), but it may contain OCR errors, so it is marked for the book dictionary.
    const hiddenTextLayer = !scanned && merged.some((b) => (b.right - b.left) * (b.bottom - b.top) >= pageArea * 0.8);
    if (hiddenTextLayer) for (const l of outLines) l.ocrish = true;
    let pics = merged.filter((b) => {
      const area = (b.right - b.left) * (b.bottom - b.top);
      // a picture covering the whole page behind real text is a background (or a scan with a text layer)
      return scanned || area < pageArea * 0.8;
    });
    if (!o.keepImages) pics = [];

    // Text recognition (OCR): scanned pages (or every page) are read from their picture.
    const ocrMode = (o.ocr && o.ocr.mode) || 'off';
    if (ocrMode === 'all' || (ocrMode === 'auto' && scanned)) {
      const res = await ocrPage(page, rotation, vp, o);
      if (res && (res.lines.length || ocrMode === 'all')) {
        return {
          width: res.width, height: vp.height, rotation, lines: res.lines,
          images: o.keepImages ? res.images : [], scanned: false, ocr: true, ocrConfidence: res.confidence,
        };
      }
    }

    if (scanned && (pics.length || textChars === 0)) {
      // a page without text (a scan or a full-page illustration): keep the whole page as one picture
      pics = [{ left: 0, top: 0, right: vp.width, bottom: vp.height, fullPage: true }];
    }

    if (pics.length) {
      const canvas = await renderPage(page, o.imageScale, rotation);
      for (const b of pics) {
        b.src = cropToDataUrl(canvas, b, o.imageScale);
        b.width = Math.round((b.right - b.left) * o.imageScale);
        b.height = Math.round((b.bottom - b.top) * o.imageScale);
      }
      canvas.width = canvas.height = 0;
    }

    return { width: vp.width, height: vp.height, rotation, lines: outLines, images: pics, scanned, hiddenTextLayer };
  }

  // ---------------------------------------------------------------------------------------------------------
  // OCR with Tesseract.js (bundled in vendor/tesseract; language models are downloaded once, then cached).
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = src;
      el.onload = resolve;
      el.onerror = () => reject(new Error(`Could not load ${src}`));
      document.head.appendChild(el);
    });
  }

  // Languages read with this project's own model instead of the standard one. The code is part of the cache key: a
  // new model needs a new one.
  const OWN_MODELS = { heb: { code: 'hebbook1', url: `${BASE}models/tesseract-heb/hebbook1.traineddata.gz` } };

  // What to give Tesseract for a language: its code, or the code and the data of our own model.
  async function languageModel(lang, o) {
    const own = OWN_MODELS[lang];
    if (!own || o.ocr.ownModels === false) return lang;
    try {
      let cache = null;
      try { cache = await caches.open('p2e-models-v1'); } catch (_) { /* no Cache Storage (private mode, file://) */ }
      let res = cache && await cache.match(own.url);
      if (!res) {
        res = await fetch(own.url);
        if (!res.ok) return lang;
        if (cache) { try { await cache.put(own.url, res.clone()); } catch (_) { /* quota */ } }
      }
      return { code: own.code, data: new Uint8Array(await res.arrayBuffer()) };
    } catch (_) {
      return lang; // the standard model reads Hebrew too
    }
  }

  async function getOcrWorker(o) {
    if (!o.ocrWorker) {
      o.ocrWorker = (async () => {
        if (!global.Tesseract) await loadScript(`${BASE}vendor/tesseract/tesseract.min.js`);
        const langs = (o.ocr.langs || 'eng').split('+').filter(Boolean);
        // Tesseract.js never settles createWorker() when a language model fails to load; it only calls
        // errorHandler. Turn that into a rejection so the app can tell the reader instead of waiting forever.
        let failed;
        const failure = new Promise((_, reject) => { failed = reject; });
        const describe = (e) => {
          const msg = String((e && e.message) || e || 'unknown error');
          return /fetch|network|404|traineddata/i.test(msg)
            ? `Could not download the text recognition model for ${langs.join(' + ')}. Check the internet connection (it is needed once per language).`
            : `Text recognition failed: ${msg}`;
        };
        const models = await Promise.all(langs.map((l) => languageModel(l, o)));
        return Promise.race([failure, global.Tesseract.createWorker(models, 1 /* LSTM */, {
          errorHandler: (e) => failed(new Error(describe(e))),
          workerPath: `${BASE}vendor/tesseract/worker.min.js`,
          corePath: `${BASE}vendor/tesseract/`,
          ...(o.ocr.langPath ? { langPath: o.ocr.langPath } : {}), // default: jsDelivr, cached in the browser
          ...(o.ocr.workerOptions || {}),
          logger: (m) => {
            const pl = o.pageLabel || { n: 1, total: 1 };
            if (/recogniz/.test(m.status)) {
              o.onProgress((pl.n - 1 + m.progress) / pl.total, `Recognising text on page ${pl.n} of ${pl.total}`);
            } else if (/load|initializ/.test(m.status)) {
              o.onProgress((pl.n - 1) / pl.total, `Loading text recognition (${langs.join(', ')})… first time only`);
            }
          },
        })]);
      })();
      // a failed start must not stay cached
      o.ocrWorker.catch(() => { o.ocrWorker = null; });
      // ask the LSTM for its alternatives per character (used to correct look-alike letters from context)
      // page segmentation: 3 = full layout analysis. (Tesseract.js defaults to 6, "one uniform block", which merges
      // lines of curved or slightly tilted book pages.)
      o.ocrWorker = o.ocrWorker.then(async (w) => {
        try { await w.setParameters({ lstm_choice_mode: '2', tessedit_pageseg_mode: String(o.ocr.psm || 3) }); } catch (_) { /* older core */ }
        return w;
      });
    }
    return o.ocrWorker;
  }

  // A second opinion on doubtful words. Within a page Tesseract fits each line's height and baseline to what it finds
  // there; read alone, as one raw line, the same line comes out with different mistakes. Lines with a word it was
  // not sure of are read again that way, and each such word keeps the other reading (`other`) to choose from later.
  const DOUBT = 80;
  async function rereadDoubtful(canvas, raw, worker, o) {
    const heb = (t) => t.replace(/[^\u05D0-\u05EA]/g, '');
    const doubtful = (w) => w.conf < DOUBT && (heb(w.text).length > 0 || /^\d{1,2}$/.test(w.text));
    const lines = raw.filter((l) => l.words.some(doubtful)).slice(0, 60);
    if (!lines.length) return;
    const crop = document.createElement('canvas');
    try {
      await worker.setParameters({ tessedit_pageseg_mode: '13' });
      for (const l of lines) {
        const x0 = Math.max(0, Math.min(...l.words.map((w) => w.x0)) - 14);
        const x1 = Math.min(canvas.width, Math.max(...l.words.map((w) => w.x1)) + 18);
        const y0 = Math.max(0, Math.min(...l.words.map((w) => w.y0)) - 6);
        const y1 = Math.min(canvas.height, Math.max(...l.words.map((w) => w.y1)) + 6);
        if (x1 - x0 < 20 || y1 - y0 < 12) continue;
        crop.width = x1 - x0;
        crop.height = y1 - y0;
        crop.getContext('2d').drawImage(canvas, x0, y0, x1 - x0, y1 - y0, 0, 0, x1 - x0, y1 - y0);
        const { data } = await worker.recognize(crop, {}, { blocks: true, text: false });
        const again = (data.blocks || []).flatMap((b) => (b.paragraphs || []).flatMap((p) => (p.lines || []).flatMap((q) => q.words || [])))
          .map((w) => ({ text: (w.text || '').replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '').trim(), x0: w.bbox.x0 + x0, x1: w.bbox.x1 + x0, conf: w.confidence }))
          .filter((w) => w.text);
        const lap = (a, w) => Math.min(a.x1, w.x1) - Math.max(a.x0, w.x0);
        const sure = (ws) => ws.reduce((n, w) => n + w.conf, 0) / ws.length;
        const size = (ws) => ws.reduce((n, w) => n + heb(w.text).length, 0);
        for (const w of [...l.words]) {
          if (!doubtful(w) || !l.words.includes(w)) continue;
          const v = again.find((a) => lap(a, w) > 0.6 * Math.max(a.x1 - a.x0, w.x1 - w.x0));
          if (v) { w.other = { text: v.text, conf: v.conf }; continue; }
          // the words are divided differently there ("מאמיני 2" and "מאמינים שהוא"): that reading is taken when it
          // has more letters and is surer of them
          let fresh = again.filter((a) => lap(a, w) > 0.3 * Math.min(a.x1 - a.x0, w.x1 - w.x0));
          const over = l.words.filter((q) => fresh.some((a) => lap(a, q) > 0.3 * Math.min(a.x1 - a.x0, q.x1 - q.x0)));
          fresh = again.filter((a) => over.some((q) => lap(a, q) > 0.3 * Math.min(a.x1 - a.x0, q.x1 - q.x0)));
          if (!fresh.length || size(fresh) <= size(over) || sure(fresh) < Math.max(60, sure(over) + 8) || !fresh.every((a) => heb(a.text))) continue;
          l.words.splice(l.words.indexOf(over[0]), 0, ...fresh.map((a) => ({ ...a, y0: over[0].y0, y1: over[0].y1 })));
          l.words = l.words.filter((q) => !over.includes(q));
        }
      }
    } finally {
      await worker.setParameters({ tessedit_pageseg_mode: String(o.ocr.psm || 3) });
      crop.width = crop.height = 0;
    }
  }

  // Tesseract sometimes drops a line, or the start of one, on curved or tilted book pages (which lines it drops
  // changes with tiny differences in the image). Find text rows on the page (rows with ink) that no recognised
  // line covers, or covers only partly, read just that strip again as a single line, and keep the fuller reading.
  async function fillMissedLines(canvas, raw, worker, o) {
    if (raw.length < 3) return;
    const words = raw.flatMap((l) => l.words);
    const hs = raw.map((l) => l.y1 - l.y0).sort((a, b) => a - b);
    const lineH = hs[Math.floor(hs.length / 2)];
    const xs0 = words.map((w) => w.x0).sort((a, b) => a - b);
    const xs1 = words.map((w) => w.x1).sort((a, b) => a - b);
    const bx0 = xs0[Math.floor(xs0.length * 0.02)];
    const bx1 = xs1[Math.floor(xs1.length * 0.98)];
    if (!(bx1 > bx0)) return;
    const f = 4; // work on a quarter-size image
    const W = Math.ceil(canvas.width / f);
    const H = Math.ceil(canvas.height / f);
    const small = document.createElement('canvas');
    small.width = W;
    small.height = H;
    const sctx = small.getContext('2d');
    sctx.drawImage(canvas, 0, 0, W, H);
    const px = sctx.getImageData(0, 0, W, H).data;
    small.width = small.height = 0;
    const lum = (x, y) => { const i = (y * W + x) * 4; return (px[i] * 299 + px[i + 1] * 587 + px[i + 2] * 114) / 1000; };
    const sample = [];
    for (let i = 0; i < px.length; i += 4 * 53) sample.push((px[i] * 299 + px[i + 1] * 587 + px[i + 2] * 114) / 1000);
    sample.sort((a, b) => a - b);
    const inkBelow = (sample[Math.floor(sample.length * 0.9)] || 255) - 70;
    const cx0 = Math.floor(bx0 / f);
    const cx1 = Math.ceil(bx1 / f);
    // ink is looked for a little past the text column too (on a skewed or curled page a short line's first
    // word sits beyond the column's edge), but not in columns inked all the way down (the page edge, a shadow)
    const mx = Math.round((lineH * 0.6) / f);
    const ex0 = Math.max(0, cx0 - mx);
    const ex1 = Math.min(W, cx1 + mx);
    const ty0 = Math.max(0, Math.floor(Math.min(...raw.map((l) => l.y0)) / f));
    const ty1 = Math.min(H, Math.ceil(Math.max(...raw.map((l) => l.y1)) / f));
    const useCol = [];
    for (let x = ex0; x < ex1; x++) {
      if (x >= cx0 && x < cx1) { useCol.push(x); continue; }
      let n = 0;
      for (let y = ty0; y < ty1; y++) if (lum(x, y) < inkBelow) n++;
      if (n < (ty1 - ty0) * 0.3) useCol.push(x);
    }
    const rowInk = [];
    for (let y = 0; y < H; y++) {
      let n = 0;
      for (const x of useCol) if (lum(x, y) < inkBelow) n++;
      rowInk.push(n / Math.max(1, cx1 - cx0));
    }
    // bands of inked rows, the height of a text line (a few dots of ink in a row are enough: a short last line
    // of one small word has little ink across the page width)
    const minInk = Math.min(0.02, 4 / Math.max(1, cx1 - cx0));
    const bands = [];
    for (let y = 0; y < H; y++) {
      if (rowInk[y] > minInk) {
        const b = bands[bands.length - 1];
        // a thin gap inside a short band (between a letter's parts) does not end it; a gap between two lines does
        if (b && (y - b.y1 <= 1 || ((y - b.y1) * f <= Math.max(2 * f, lineH * 0.18) && (y - b.y0) * f < lineH * 0.9))) b.y1 = y; else bands.push({ y0: y, y1: y });
      }
    }
    // a band taller than a line where a faint short line ran into the next one (bridged over its thin gap
    // above) is cut at the blank rows inside it
    for (let i = 0; i < bands.length; i++) {
      const b = bands[i];
      if ((b.y1 - b.y0 + 1) * f <= lineH * 1.3) continue;
      const minPart = Math.ceil((lineH * 0.3) / f);
      for (let y = b.y0 + minPart; y <= b.y1 - minPart; y++) {
        if (rowInk[y] > minInk) continue;
        let e = y;
        while (e + 1 <= b.y1 && rowInk[e + 1] <= minInk) e++;
        bands.splice(i + 1, 0, { y0: e + 1, y1: b.y1 });
        b.y1 = y - 1;
        break;
      }
    }
    // a short line with little ink (two letters and a quote mark) breaks into thin pieces where its strokes
    // run out: pieces close together that are still no taller than a line together are one line
    for (let i = 0; i + 1 < bands.length; i++) {
      const b = bands[i];
      const n = bands[i + 1];
      if ((n.y0 - b.y1) * f <= lineH * 0.3 && (n.y1 - b.y0 + 1) * f <= lineH * 1.1 &&
        ((b.y1 - b.y0 + 1) * f < lineH * 0.6 || (n.y1 - n.y0 + 1) * f < lineH * 0.6)) { b.y1 = n.y1; bands.splice(i + 1, 1); i--; }
    }
    let redone = 0;
    let reread = 0;
    let holes = 0;
    for (const b of bands) {
      const y0 = b.y0 * f;
      const y1 = (b.y1 + 1) * f;
      if (y1 - y0 < lineH * 0.3 || y1 - y0 > lineH * 2.6) continue;
      if (b.y0 <= 0 || b.y1 >= H - 1) continue; // (ink touching the top or bottom of the scan: the page's edge)
      // inked width of the band vs width covered by recognised words that sit in it
      let inked = 0;
      let inCol = 0; // (ink beyond the column alone is the page edge or a shadow, not a line)
      let covered = 0;
      const inBand = raw.filter((l) => Math.min(l.y1, y1) - Math.max(l.y0, y0) > Math.min(l.y1 - l.y0, y1 - y0) * 0.5);
      // lines read with very low confidence are thrown away later (see ocrCanvas): they do not cover the band
      const kept = inBand.filter((l) => {
        const text = l.words.map((w) => w.text).join(' ');
        const conf = l.words.reduce((n, w) => n + w.conf * w.text.length, 0) / Math.max(1, text.length);
        return !((conf < 45 && !/\p{L}{2}/u.test(text)) || conf < 25);
      });
      const spans = kept.flatMap((l) => l.words.map((w) => [w.x0, w.x1]));
      let ix0 = Infinity;
      let ix1 = -Infinity;
      for (const x of useCol) {
        let ink = false;
        for (let y = b.y0; y <= b.y1 && !ink; y++) if (lum(x, y) < inkBelow) ink = true;
        if (!ink) continue;
        inked++;
        if (x >= cx0 && x < cx1) inCol++;
        ix0 = Math.min(ix0, x * f);
        ix1 = Math.max(ix1, (x + 1) * f);
        const X = x * f + f / 2;
        if (spans.some(([a, c]) => X >= a - lineH * 0.5 && X <= c + lineH * 0.5)) covered++;
      }
      // a hole: ink a letter wide or more that no word covers, inside a line or at its end (its last letters or
      // word were lost: "פתח את הו" for "פתח את הדלת.")
      let hole = null;
      if (kept.length) {
        const inkAt = (x) => { for (let y = b.y0; y <= b.y1; y++) if (lum(x, y) < inkBelow) return true; return false; };
        const m = lineH * 0.12;
        let run = null;
        const close = () => { if (run && run.n * f >= lineH * 0.4 && run.x1 - run.x0 >= lineH * 0.45 && (!hole || run.n > hole.n)) hole = run; run = null; };
        for (const x of useCol) {
          const X = x * f + f / 2;
          if (spans.some(([a, c]) => X >= a - m && X <= c + m)) { close(); continue; }
          if (!inkAt(x)) { if (run && X - run.x1 > lineH * 0.9) close(); continue; }
          if (!run) run = { x0: X, x1: X, n: 0 };
          run.x1 = X;
          run.n++;
        }
        close();
      }
      // a line read as junk (a bent or blurred line that Tesseract cut wrongly) is read again on its own too
      const wordConf = (ws) => (ws.length ? ws.reduce((n, w) => n + w.conf, 0) / ws.length : 0);
      // (unsure, mostly scraps that are not words, or as tall as two lines: two lines read as one)
      const weakLine = (l) => wordConf(l.words) < 50 || l.y1 - l.y0 > lineH * 1.6 ||
        l.words.filter((w) => !/\p{L}{2}/u.test(w.text)).length >= Math.max(2, l.words.length * 0.3);
      const weak = kept.some((l) => l.words.length >= 2 && weakLine(l));
      if (inked < (cx1 - cx0) * 0.025 || inCol < inked * 0.5 || (covered >= inked * 0.8 && !weak && !hole)) continue;
      // (each kind has its own budget: re-reading weak lines must not use up the turns of lines not read at all)
      const onlyHole = hole && covered >= inked * 0.8 && !weak;
      if (onlyHole ? holes++ >= 16 : covered >= inked * 0.8 ? reread++ >= 12 : redone++ >= 12) continue;
      // the crop is at least a line high (a word without tall letters makes a thin band) and, around a short
      // line, only as wide as its ink: Tesseract reads one word better without a page width of blank paper
      const pad = Math.round(lineH * 0.3);
      const half = Math.max(y1 - y0, lineH) / 2 + pad;
      const midY = (y0 + y1) / 2;
      const short = ix1 - ix0 < (bx1 - bx0) * 0.5;
      const rx = Math.max(0, Math.round((short ? ix0 - lineH : bx0) - pad));
      const ry = Math.max(0, Math.round(midY - half));
      const rw = Math.min(canvas.width, Math.round((short ? ix1 + lineH : bx1) + pad)) - rx;
      const rh = Math.min(canvas.height, Math.round(midY + half)) - ry;
      // read the crop as one line; `zoom` > 1 enlarges it on a wide white margin (a lone short word is read far
      // better that way than in a tight crop)
      const band = { rx, rw, psm: '7' };
      const readBand = async (zoom, keepSpecks = false, { rx, rw, psm } = band) => {
        const m = zoom > 1 ? Math.round(lineH * zoom) : 0;
        const crop = document.createElement('canvas');
        crop.width = rw * zoom + 2 * m;
        crop.height = rh * zoom + 2 * m;
        const cctx = crop.getContext('2d');
        cctx.fillStyle = '#fff';
        cctx.fillRect(0, 0, crop.width, crop.height);
        cctx.imageSmoothingQuality = 'high';
        cctx.drawImage(canvas, rx, ry, rw, rh, m, m, rw * zoom, rh * zoom);
        let data;
        try {
          await worker.setParameters({ tessedit_pageseg_mode: psm, textord_noise_rejwords: keepSpecks ? '0' : '1', textord_noise_rejrows: keepSpecks ? '0' : '1' }); // a single text line
          ({ data } = await worker.recognize(crop, {}, { blocks: true, text: false, hocr: true }));
        } finally {
          await worker.setParameters({ tessedit_pageseg_mode: String(o.ocr.psm || 3), textord_noise_rejwords: '1', textord_noise_rejrows: '1' });
          crop.width = crop.height = 0;
        }
        const alts = parseChoices(data.hocr);
        const words = [];
        const X = (v) => (v - m) / zoom + rx;
        const Y = (v) => (v - m) / zoom + ry;
        for (const bl of data.blocks || []) {
          for (const para of bl.paragraphs || []) {
            for (const line of para.lines || []) {
              for (const w of line.words || []) {
                // scraps of ink (|, >, ], =) read beside a word are not text
                const text = (w.text || '').replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '').replace(/^[|>\]\[=]+|[|>\]\[=]+(?=[.,!?:;"'״׳”]*$)/g, '').trim();
                if (!text) continue;
                words.push({ text, x0: X(w.bbox.x0), x1: X(w.bbox.x1), y0: Y(w.bbox.y0), y1: Y(w.bbox.y1), conf: w.confidence,
                  alts: alignChoices(text, alts.get(`${w.bbox.x0},${w.bbox.y0},${w.bbox.x1},${w.bbox.y1}`)) });
              }
            }
          }
        }
        return words;
      };
      const letters = (ws) => ws.reduce((n, w) => n + (w.text.match(/\p{L}/gu) || []).length, 0);
      // (quotes, dots and commas around a word, as at the end of a paragraph, are not counted against it)
      const core = (t) => t.replace(/\p{M}/gu, '').replace(/^[^\p{L}\d]+|[^\p{L}\d]+$/gu, '');
      // (a lone digit next to a word is usually a misread "!"; "לא?" or "כן." end paragraphs with two letters)
      const isTextLike = (g) => g.length > 0 && g.length <= 4 && g.every((w) => /^[\p{L}\p{M}"'״׳”.,!?:;()\-–־]+$/u.test(w.text) ||
        (g.length > 1 && /^\d{1,2}$/.test(w.text))) && g.some((w) => letters([w]) >= 2) &&
        letters(g) >= g.reduce((n, w) => n + core(w.text).length, 0) * 0.55;
      // speech cut off after one letter ("מה בדיוק אתה מתכוון ל –?"): a sure letter and a dash
      const cutOff = (g) => g.length >= 2 && g.length <= 3 && /^[\p{L}]$/u.test(g[0].text) && g[0].conf >= 85 &&
        g.slice(1).every((w) => /^[-–־"'״”?!.]+$/.test(w.text)) && g.slice(1).some((w) => /[-–־]/.test(w.text));
      const isLineEnd = (g) => isTextLike(g) || cutOff(g);
      const old = kept.flatMap((l) => l.words);
      if (onlyHole) {
        // read the line again, then as one raw line, then only the hole and the word beside it; the words that
        // cover the hole join the line, in place of what was read of them
        const at = (w) => Math.min(w.x1, hole.x1) - Math.max(w.x0, hole.x0);
        const near = old.filter((w) => at(w) > -lineH * 0.7);
        const nx0 = Math.max(0, Math.round(Math.min(hole.x0, ...near.map((w) => w.x0)) - lineH * 0.5));
        const nx1 = Math.min(canvas.width, Math.round(Math.max(hole.x1, ...near.map((w) => w.x1)) + lineH * 0.5));
        for (const how of [band, { rx, rw, psm: '13' }, { rx: nx0, rw: nx1 - nx0, psm: '7' }, { rx: nx0, rw: nx1 - nx0, psm: '13' }]) {
          const fresh = (await readBand(1, false, how)).filter((w) => at(w) > Math.min(w.x1 - w.x0, hole.x1 - hole.x0) * 0.3);
          const filled = fresh.reduce((n, w) => n + Math.max(0, at(w)), 0);
          const sure = fresh.length ? fresh.reduce((n, w) => n + w.conf, 0) / fresh.length : 0;
          const over = old.filter((w) => fresh.some((v) => Math.min(v.x1, w.x1) - Math.max(v.x0, w.x0) > Math.min(v.x1 - v.x0, w.x1 - w.x0) * 0.4));
          if (sure < 55 || filled < (hole.x1 - hole.x0) * 0.6 || letters(fresh) <= letters(over) || !fresh.every((w) => letters([w]) || /^["'.,!?:;()\-–־״”]+$/.test(w.text))) continue;
          const host = kept.slice().sort((a, c) => Math.max(...c.words.map(at)) - Math.max(...a.words.map(at)))[0];
          for (const l of kept) l.words = l.words.filter((w) => !over.includes(w));
          const down = old.length > 1 ? old[0].x0 > old[old.length - 1].x0 : /[\u0590-\u08FF]/.test(old[0].text);
          host.words = host.words.concat(fresh).sort((a, c) => (down ? c.x0 - a.x0 : a.x0 - c.x0));
          for (const l of kept) if (!l.words.length) raw.splice(raw.indexOf(l), 1);
          break;
        }
        continue;
      }
      let got = await readBand(1);
      // a short line of ink nothing was read from: try once more, enlarged, and once more without Tesseract's
      // noise filter (it can throw away a lone short word, "פְּרֶד.", as specks)
      for (const keepSpecks of [false, true]) {
        if (!short || old.length || isLineEnd(got)) break;
        const again = await readBand(2, keepSpecks);
        if (isLineEnd(again)) got = again;
      }
      const meanConf = got.length ? got.reduce((n, w) => n + w.conf, 0) / got.length : 0;
      // A short line in the regular rhythm of the text (a paragraph's last word or two, with text lines above
      // and below at line spacing) is text even when Tesseract is unsure of it: losing a paragraph's last word
      // is worse than a misread letter, which the later word checks can still fix.
      const mid = (y0 + y1) / 2;
      const pitch = (l) => Math.abs((l.y0 + l.y1) / 2 - mid) / lineH;
      const textLike = isLineEnd(got);
      // (after a line of the text: one that runs the width of the text, starts at its edge or has a few words;
      // not a chapter's short centred heading over a picture's specks)
      const wide = (l) => {
        const lx0 = Math.min(...l.words.map((w) => w.x0));
        const lx1 = Math.max(...l.words.map((w) => w.x1));
        return lx1 - lx0 > (bx1 - bx0) * 0.6 || lx1 >= bx1 - lineH * 2 || lx0 <= bx0 + lineH * 2 ||
          l.words.filter((w) => /\p{L}{2}/u.test(w.text)).length >= 3;
      };
      const inRhythm = !old.length && textLike && y1 - y0 < lineH * 1.4 &&
        raw.some((l) => l.y1 < mid && pitch(l) > 0.8 && pitch(l) < 2 && wide(l)) && raw.every((l) => l.y1 < y0 || l.y0 > y1 || inBand.includes(l));
      const better = weak && meanConf >= Math.max(45, wordConf(old) + 15) && letters(got) >= Math.max(3, letters(old) * 0.7);
      if (!better && ((meanConf < (old.length ? 60 : 50) && !inRhythm) || letters(got) < Math.max(inRhythm ? (cutOff(got) ? 1 : 2) : 3, letters(old) * 1.15))) continue;
      // the new reading is clearly fuller: it takes the place of whatever was recognised in this band (keeping the
      // reading order, which follows columns), or goes before the first line below it
      const gy0 = Math.min(...got.map((w) => w.y0));
      const gy1 = Math.max(...got.map((w) => w.y1));
      if (inRhythm) for (const w of got) w.inRhythm = true; // (kept below despite the low confidence)
      const line = { words: got, rowH: lineH, base: gy1 - (gy1 - gy0) * 0.2, y0: gy0, y1: gy1, refilled: true };
      // it replaces the lines centred in this band (and a weak line two lines tall: two lines read as one); a line
      // of its own above or below that only reaches into the band (low letters) stays
      // (a tall line of real words only when the new reading has about as much text as it and the lines centred
      // here together: a curled line is tall too, and its words are not in this band's reading)
      const centred = inBand.filter((l) => (l.y0 + l.y1) / 2 >= y0 && (l.y0 + l.y1) / 2 <= y1);
      const tall = inBand.filter((l) => !centred.includes(l) && l.y1 - l.y0 > lineH * 1.6 && weakLine(l));
      const realLine = (l) => wordConf(l.words) >= 50 && l.words.filter((w) => /\p{L}{2}/u.test(w.text)).length >= 3;
      const replaced = centred.concat(tall.filter((l) => !realLine(l) || letters(got) >= letters(centred.concat(tall).flatMap((k) => k.words)) * 0.8));
      let at = replaced.length ? raw.indexOf(replaced[0]) : raw.findIndex((l) => l.y0 > gy0);
      for (const l of replaced) raw.splice(raw.indexOf(l), 1);
      if (replaced.length) at = Math.min(at, raw.length);
      if (at < 0) raw.push(line); else raw.splice(at, 0, line);
    }
  }

  // hOCR with lstm_choice_mode=2 lists, for each character of a word, the LSTM's alternatives with confidences.
  // Returns Map "x0,y0,x1,y1" -> [[[char, conf], ...] per character position].
  function parseChoices(hocr) {
    const map = new Map();
    if (!hocr || typeof DOMParser === 'undefined') return map;
    const doc = new DOMParser().parseFromString(hocr, 'text/html');
    for (const w of doc.querySelectorAll('.ocrx_word')) {
      const m = /bbox (\d+) (\d+) (\d+) (\d+)/.exec(w.getAttribute('title') || '');
      if (!m) continue;
      const positions = [];
      for (const g of w.querySelectorAll('[id^="lstm_choices_"]')) {
        const opts = [];
        for (const c of g.querySelectorAll('[id^="choice_"]')) {
          const conf = parseFloat((/x_confs ([\d.]+)/.exec(c.getAttribute('title') || '') || [])[1]);
          if (c.textContent && Number.isFinite(conf)) opts.push([c.textContent, Math.round(conf)]);
        }
        if (opts.length) positions.push(opts);
      }
      if (positions.length) map.set(`${m[1]},${m[2]},${m[3]},${m[4]}`, positions);
    }
    return map;
  }

  // Line the alternatives up with the word as recognised (they may come in visual order for right-to-left text).
  // the page's tilt (radians): the median slope of the baselines of long lines
  function pageTilt(data, width) {
    const slopes = [];
    for (const block of data.blocks || []) {
      for (const para of block.paragraphs || []) {
        for (const line of para.lines || []) {
          const b = line.baseline;
          if (!b || b.x1 - b.x0 < width * 0.3 || !(line.words || []).length) continue;
          slopes.push(Math.atan2(b.y1 - b.y0, b.x1 - b.x0));
        }
      }
    }
    if (slopes.length < 5) return 0;
    slopes.sort((a, b) => a - b);
    return slopes[Math.floor(slopes.length / 2)];
  }

  // Straightening by the letters themselves: the finer way to flatten a bent page, tried first.
  //  - the page's ink is cut into connected shapes, and those the size of a plain letter are kept;
  //  - letters are chained into lines, each to its neighbour, following the slope of the line so far;
  //  - one smooth surface is fitted to all lines together (how far the page is bent at each point; each line only
  //    adds its own height), leaving out letters that do not fit;
  //  - the page is redrawn with that bend taken out. A curl at the edge of the page, which moves the last words of a
  //    line by a whole line's height, comes out straight.
  // Returns null when there is too little text or the lines do not fit one surface.
  function straightenByLetters(src) {
    // (on a blurred page only the darkest strokes are clearly darker than the paper, and letters fall apart: count
    // the grey around them as ink too)
    return straightenAt(src, 0.55) || straightenAt(src, 0.8);
  }

  function straightenAt(src, darkness) {
    const f = Math.max(1, Math.round(src.height / 1754));
    const W = Math.ceil(src.width / f);
    const H = Math.ceil(src.height / f);
    const small = document.createElement('canvas');
    small.width = W;
    small.height = H;
    const sctx = small.getContext('2d', { willReadFrequently: true });
    sctx.fillStyle = '#fff';
    sctx.fillRect(0, 0, W, H);
    sctx.drawImage(src, 0, 0, W, H);
    const px = sctx.getImageData(0, 0, W, H).data;
    small.width = small.height = 0;
    const lum = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) lum[i] = (px[i * 4] * 299 + px[i * 4 + 1] * 587 + px[i * 4 + 2] * 114) / 1000;
    // ink: clearly darker than the paper around it
    const B = 32;
    const bw = Math.ceil(W / B);
    const bh = Math.ceil(H / B);
    const paper = new Uint8Array(bw * bh);
    for (let by = 0; by < bh; by++) {
      for (let bx = 0; bx < bw; bx++) {
        const v = [];
        for (let y = by * B; y < Math.min(H, by * B + B); y += 2) for (let x = bx * B; x < Math.min(W, bx * B + B); x += 2) v.push(lum[y * W + x]);
        v.sort((a, b) => a - b);
        paper[by * bw + bx] = v[Math.floor(v.length * 0.8)];
      }
    }
    const ink = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) ink[y * W + x] = lum[y * W + x] < paper[((y / B) | 0) * bw + ((x / B) | 0)] * darkness ? 1 : 0;
    // connected shapes
    const seen = new Uint8Array(W * H);
    const stack = new Int32Array(W * H);
    const shapes = [];
    for (let i = 0; i < W * H; i++) {
      if (!ink[i] || seen[i]) continue;
      let sp = 0;
      stack[sp++] = i;
      seen[i] = 1;
      let x0 = W; let x1 = 0; let y0 = H; let y1 = 0; let n = 0;
      while (sp) {
        const p = stack[--sp];
        const x = p % W;
        const y = (p - x) / W;
        n++;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            const yy = y + dy;
            if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
            const q = yy * W + xx;
            if (ink[q] && !seen[q]) { seen[q] = 1; stack[sp++] = q; }
          }
        }
      }
      const w = x1 - x0 + 1;
      const h = y1 - y0 + 1;
      if (n >= 12 && h >= 8 && h <= 90 && w <= 120) shapes.push({ x: (x0 + x1) / 2, y: (y0 + y1) / 2, w, h, n });
    }
    if (shapes.length < 80) return null;
    // the height of a plain letter: the height most shapes share
    const hist = new Float32Array(100);
    for (const s of shapes) if (s.w >= s.h * 0.4) for (let d = -1; d <= 1; d++) hist[s.h + d] += d ? 0.5 : 1;
    let xh = 0;
    for (let h = 8; h < 95; h++) if (hist[h] > hist[xh]) xh = h;
    const letters = shapes.filter((s) => s.h >= xh * 0.82 && s.h <= xh * 1.2 && s.w >= xh * 0.15 && s.w <= xh * 1.6).sort((a, b) => a.x - b.x);
    if (letters.length < 80) return null;

    // the surface: cubic splines across the page, a cubic polynomial down it
    const KX = 9;
    const KY = 4;
    const K = KX * KY;
    const xa = letters[Math.floor(letters.length * 0.002)].x;
    const xb = letters[Math.floor(letters.length * 0.998)].x;
    const ys = letters.map((l) => l.y).sort((a, b) => a - b);
    const ya = ys[0];
    const yb = ys[ys.length - 1];
    if (xb - xa < W * 0.3 || yb - ya < xh * 4) return null;
    const basis = (x, y, out) => {
      const u = Math.min(KX - 3 - 1e-6, Math.max(0, ((x - xa) / (xb - xa)) * (KX - 3)));
      const k = Math.floor(u);
      const t = u - k;
      const b = [(1 - t) ** 3 / 6, (3 * t ** 3 - 6 * t * t + 4) / 6, (-3 * t ** 3 + 3 * t * t + 3 * t + 1) / 6, t ** 3 / 6];
      const v = Math.min(1, Math.max(-1, (2 * (y - ya)) / (yb - ya) - 1));
      const p = [1, v, (3 * v * v - 1) / 2, (5 * v ** 3 - 3 * v) / 2];
      out.fill(0);
      for (let i = 0; i < 4; i++) for (let j = 0; j < KY; j++) out[(k + i) * KY + j] = b[i] * p[j];
    };
    let coef = null;
    const tmp = new Float64Array(K);
    const bend = (x, y) => { if (!coef) return 0; basis(x, y, tmp); let s = 0; for (let i = 0; i < K; i++) s += coef[i] * tmp[i]; return s; };

    // chains of letters: to each letter, the nearest one further along at the height the line should have there
    const chain = (reach, tol) => {
      const N = letters.length;
      const yy = letters.map((l) => l.y - bend(l.x, l.y));
      const next = new Int32Array(N).fill(-1);
      const prev = new Int32Array(N).fill(-1);
      const slope = new Float32Array(N);
      for (let i = 0; i < N; i++) {
        const a = letters[i];
        // slope so far, from up to 6 letters back
        let j = i;
        let c = 0;
        while (prev[j] >= 0 && c < 6) { j = prev[j]; c++; }
        slope[i] = c >= 3 ? (yy[i] - yy[j]) / Math.max(1, a.x - letters[j].x) : (prev[i] >= 0 ? slope[prev[i]] : 0);
        let best = -1;
        let bs = Infinity;
        for (let k = i + 1; k < N && letters[k].x - a.x < reach * xh; k++) {
          const dx = letters[k].x - a.x;
          if (dx < xh * 0.2) continue;
          const dy = Math.abs(yy[k] - yy[i] - slope[i] * dx);
          if (dy > tol * xh + dx * 0.06) continue;
          const sc = dx + dy * 3;
          if (sc < bs) { bs = sc; best = k; }
        }
        if (best >= 0 && prev[best] < 0) { next[i] = best; prev[best] = i; }
      }
      const out = [];
      for (let i = 0; i < N; i++) {
        if (prev[i] >= 0) continue;
        const c = [];
        for (let j = i; j >= 0; j = next[j]) c.push(j);
        if (c.length >= 5) out.push(c);
      }
      return out;
    };

    const fit = (chains) => {
      const rows = chains.map((c) => c.map((i) => { const b = new Float64Array(K); basis(letters[i].x, letters[i].y, b); return b; }));
      let w = chains.map((c) => new Float64Array(c.length).fill(1));
      let sol = null;
      for (let it = 0; it < 8; it++) {
        const A = Array.from({ length: K }, () => new Float64Array(K + 1));
        chains.forEach((c, ci) => {
          let sw = 0;
          let my = 0;
          const mb = new Float64Array(K);
          c.forEach((i, k) => { const q = w[ci][k]; sw += q; my += q * letters[i].y; for (let a = 0; a < K; a++) mb[a] += q * rows[ci][k][a]; });
          if (sw < 3) return;
          my /= sw;
          for (let a = 0; a < K; a++) mb[a] /= sw;
          c.forEach((i, k) => {
            const q = w[ci][k];
            if (!q) return;
            const r = rows[ci][k];
            for (let a = 0; a < K; a++) {
              const ra = q * (r[a] - mb[a]);
              if (!ra) continue;
              for (let b = a; b < K; b++) A[a][b] += ra * (r[b] - mb[b]);
              A[a][K] += ra * (letters[i].y - my);
            }
          });
        });
        for (let a = 0; a < K; a++) for (let b = 0; b < a; b++) A[a][b] = A[b][a];
        // smoothness across the page (second differences), and a little pull to flat where there is no text
        for (let j = 0; j < KY; j++) {
          for (let i = 0; i + 2 < KX; i++) {
            const id = [i * KY + j, (i + 1) * KY + j, (i + 2) * KY + j];
            const d = [1, -2, 1];
            for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) A[id[a]][id[b]] += 0.15 * d[a] * d[b];
          }
        }
        for (let a = 0; a < K; a++) A[a][a] += 0.01;
        for (let a = 0; a < K; a++) {
          let p = a;
          for (let r = a + 1; r < K; r++) if (Math.abs(A[r][a]) > Math.abs(A[p][a])) p = r;
          [A[a], A[p]] = [A[p], A[a]];
          for (let r = 0; r < K; r++) {
            if (r === a) continue;
            const m = A[r][a] / A[a][a];
            if (m) for (let c = a; c <= K; c++) A[r][c] -= m * A[a][c];
          }
        }
        sol = A.map((r, a) => r[K] / r[a]);
        // letters off their line count less, and not at all when far off
        w = chains.map((c, ci) => {
          const res = c.map((i, k) => { let s = letters[i].y; for (let a = 0; a < K; a++) s -= sol[a] * rows[ci][k][a]; return s; });
          const med = [...res].sort((a, b) => a - b)[Math.floor(res.length / 2)];
          return Float64Array.from(res, (r) => { const t = (r - med) / (xh * 0.35); return Math.abs(t) >= 1 ? 0 : (1 - t * t) ** 2; });
        });
      }
      let used = 0;
      let all = 0;
      let sq = 0;
      chains.forEach((c, ci) => {
        const res = c.map((i, k) => { let s = letters[i].y; for (let a = 0; a < K; a++) s -= sol[a] * rows[ci][k][a]; return s; });
        const med = [...res].sort((a, b) => a - b)[Math.floor(res.length / 2)];
        for (const r of res) { all++; if (Math.abs(r - med) < xh * 0.25) { used++; sq += (r - med) ** 2; } }
      });
      return { sol, used, all, rms: Math.sqrt(sq / Math.max(1, used)) };
    };
    let last = null;
    for (const [reach, tol] of [[2.2, 0.3], [3, 0.3], [4, 0.25]]) {
      const chains = chain(reach, tol);
      if (chains.length < 4 || chains.reduce((n, c) => n + c.length, 0) < 60) return null;
      last = fit(chains);
      last.chains = chains.length;
      coef = last.sol;
    }
    if (last.used < last.all * 0.85) return null;

    // Towards the spine the paper also turns away from the camera, and the letters there are photographed too narrow
    // (ב then reads as נ, ש as ט). How wide letters are, on average, at each place of the page: a smooth surface over
    // the logarithm of their widths, across the page and changing evenly down it.
    const QX = 8;
    const Q = QX * 2;
    const wide = letters.filter((l) => l.w >= xh * 0.25 && l.w <= xh * 1.35);
    const qb = (x, y) => {
      const u = Math.min(QX - 3 - 1e-6, Math.max(0, ((x - xa) / (xb - xa)) * (QX - 3)));
      const k = Math.floor(u);
      const t = u - k;
      const b = [(1 - t) ** 3 / 6, (3 * t ** 3 - 6 * t * t + 4) / 6, (-3 * t ** 3 + 3 * t * t + 3 * t + 1) / 6, t ** 3 / 6];
      const v = Math.min(1, Math.max(-1, (2 * (y - ya)) / (yb - ya) - 1));
      const out = new Float64Array(Q);
      for (let i = 0; i < 4; i++) { out[(k + i) * 2] = b[i]; out[(k + i) * 2 + 1] = b[i] * v; }
      return out;
    };
    let narrow = null;
    {
      const A = Array.from({ length: Q }, () => new Float64Array(Q + 1));
      for (const l of wide) {
        const b = qb(l.x, l.y);
        const lw = Math.log(l.w / xh);
        for (let a = 0; a < Q; a++) if (b[a]) { for (let c = 0; c < Q; c++) A[a][c] += b[a] * b[c]; A[a][Q] += b[a] * lw; }
      }
      const lam = wide.length / 60;
      for (let j = 0; j < 2; j++) {
        for (let i = 0; i + 2 < QX; i++) {
          const id = [i, i + 1, i + 2].map((k) => k * 2 + j);
          const d = [1, -2, 1];
          for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) A[id[a]][id[b]] += lam * d[a] * d[b];
        }
        if (j) for (let i = 0; i < QX; i++) A[i * 2 + 1][i * 2 + 1] += lam;
      }
      for (let a = 0; a < Q; a++) A[a][a] += 1e-6;
      for (let a = 0; a < Q; a++) {
        let p = a;
        for (let r = a + 1; r < Q; r++) if (Math.abs(A[r][a]) > Math.abs(A[p][a])) p = r;
        [A[a], A[p]] = [A[p], A[a]];
        for (let r = 0; r < Q; r++) { if (r === a) continue; const m = A[r][a] / A[a][a]; if (m) for (let c = a; c <= Q; c++) A[r][c] -= m * A[a][c]; }
      }
      narrow = A.map((r, a) => r[Q] / r[a]);
    }
    const widthAt = (x, y) => { const b = qb(x, y); let s = 0; for (let a = 0; a < Q; a++) s += b[a] * narrow[a]; return s; };

    // the bend, on a grid of cells, with the middle of each row left where it is
    const G = 16;
    const gw = Math.ceil(W / G) + 1;
    const gh = Math.ceil(H / G) + 1;
    const grid = new Float32Array(gw * gh);
    let range = 0;
    for (let gy = 0; gy < gh; gy++) {
      const v = [];
      for (let gx = 0; gx < gw; gx++) v.push(bend(gx * G, gy * G));
      const inside = v.filter((_, gx) => gx * G >= xa && gx * G <= xb).sort((a, b) => a - b);
      const mid = inside[Math.floor(inside.length / 2)] || 0;
      range = Math.max(range, inside[inside.length - 1] - inside[0]);
      for (let gx = 0; gx < gw; gx++) grid[gy * gw + gx] = v[gx] - mid;
    }
    // the widening: 1 where letters have the page's usual width, up to 1.8 where they are narrower
    const stretch = new Float32Array(gw * gh).fill(1);
    let most = 1;
    for (let gy = 0; gy < gh; gy++) {
      const v = [];
      for (let gx = 0; gx < gw; gx++) v.push(widthAt(gx * G, gy * G));
      const inside = v.filter((_, gx) => gx * G >= xa && gx * G <= xb).sort((a, b) => a - b);
      const usual = inside[Math.floor(inside.length * 0.6)];
      for (let gx = 0; gx < gw; gx++) {
        if (gx * G < xa - 2 * xh || gx * G > xb + 2 * xh) continue; // the margin
        const k = Math.min(1.8, Math.exp(usual - v[gx]));
        if (k > 1.06) { stretch[gy * gw + gx] = k; most = Math.max(most, k); }
      }
    }
    if (range < xh * 0.12 && most < 1.12) return { canvas: null, range: range / xh, xh }; // straight already
    if (range > H * 0.12) return null; // no page bends that much
    const at = (x, y) => {
      const u = Math.min(gw - 1.001, Math.max(0, x / G));
      const v = Math.min(gh - 1.001, Math.max(0, y / G));
      const i = u | 0;
      const j = v | 0;
      const s = u - i;
      const t = v - j;
      const p = j * gw + i;
      return (grid[p] * (1 - s) + grid[p + 1] * s) * (1 - t) + (grid[p + gw] * (1 - s) + grid[p + gw + 1] * s) * t;
    };
    // where each point comes from, solved on the same grid (the bend is given at the point's old height)
    const from = new Float32Array(gw * gh);
    for (let gy = 0; gy < gh; gy++) {
      for (let gx = 0; gx < gw; gx++) {
        let y = gy * G;
        for (let k = 0; k < 6; k++) y = gy * G + at(gx * G, y);
        from[gy * gw + gx] = y;
      }
    }
    // columns: how far each source column moves out once everything between it and the middle is widened
    const mid = Math.round((xa + xb) / 2 / G);
    const colTo = new Float32Array(gw * gh);
    let outL = 0;
    let outR = (gw - 1) * G;
    for (let gy = 0; gy < gh; gy++) {
      const o = gy * gw;
      colTo[o + mid] = mid * G;
      for (let gx = mid + 1; gx < gw; gx++) colTo[o + gx] = colTo[o + gx - 1] + (G * (stretch[o + gx] + stretch[o + gx - 1])) / 2;
      for (let gx = mid - 1; gx >= 0; gx--) colTo[o + gx] = colTo[o + gx + 1] - (G * (stretch[o + gx] + stretch[o + gx + 1])) / 2;
      outL = Math.min(outL, colTo[o]);
      outR = Math.max(outR, colTo[o + gw - 1]);
    }
    outL = -Math.ceil(-outL / G) * G;
    const WW = src.width;
    const HH = src.height;
    const extra = Math.round((outR - (gw - 1) * G - outL) * f);
    const OW = WW + extra;
    const ow = Math.ceil(OW / f / G) + 2;
    const fromX = new Float32Array(ow * gh);
    for (let gy = 0; gy < gh; gy++) {
      const o = gy * gw;
      let k = 0;
      for (let ox = 0; ox < ow; ox++) {
        const x = ox * G + outL;
        while (k < gw - 2 && colTo[o + k + 1] < x) k++;
        fromX[gy * ow + ox] = (k + (x - colTo[o + k]) / (colTo[o + k + 1] - colTo[o + k])) * G;
      }
    }
    const s32 = src.getContext('2d').getImageData(0, 0, WW, HH).data;
    const outImg = new ImageData(OW, HH);
    const d = outImg.data;
    for (let Y = 0; Y < HH; Y++) {
      const v = Math.min(gh - 1.001, Y / f / G);
      const j = v | 0;
      const t = v - j;
      for (let X = 0; X < OW; X++) {
        const di = (Y * OW + X) * 4;
        d[di + 3] = 255;
        const ou = X / f / G;
        const oi = ou | 0;
        const os = ou - oi;
        const op = j * ow + oi;
        const sx = (fromX[op] * (1 - os) + fromX[op + 1] * os) * (1 - t) + (fromX[op + ow] * (1 - os) + fromX[op + ow + 1] * os) * t;
        if (sx < 0 || sx * f >= WW - 1) { d[di] = d[di + 1] = d[di + 2] = 255; continue; }
        const u = Math.min(gw - 1.001, sx / G);
        const i = u | 0;
        const s = u - i;
        const p = j * gw + i;
        const sy = ((from[p] * (1 - s) + from[p + 1] * s) * (1 - t) + (from[p + gw] * (1 - s) + from[p + gw + 1] * s) * t) * f;
        if (sy < 0 || sy >= HH - 1) { d[di] = d[di + 1] = d[di + 2] = 255; continue; }
        const x0 = (sx * f) | 0;
        const y0 = sy | 0;
        const q = sx * f - x0;
        const r = sy - y0;
        const a = (y0 * WW + x0) * 4;
        const b = a + WW * 4;
        for (let c = 0; c < 3; c++) d[di + c] = (s32[a + c] * (1 - q) + s32[a + 4 + c] * q) * (1 - r) + (s32[b + c] * (1 - q) + s32[b + 4 + c] * q) * r;
      }
    }
    // a page photographed while the camera moved up or down: the letters' upright strokes are washed out and their
    // level strokes doubled, and Tesseract takes the halves of a line for two lines. Spreading the ink a little up
    // and down makes each letter one shape again.
    if (darkness > 0.7) {
      const r = Math.max(1, Math.round(xh * f * 0.09));
      const col = new Float32Array(HH);
      for (let X = 0; X < OW; X++) {
        for (let Y = 0; Y < HH; Y++) { const i = (Y * OW + X) * 4; col[Y] = (d[i] + d[i + 1] + d[i + 2]) / 3; }
        let sum = 0;
        for (let Y = -r; Y <= r; Y++) sum += col[Math.min(HH - 1, Math.max(0, Y))];
        for (let Y = 0; Y < HH; Y++) {
          const i = (Y * OW + X) * 4;
          d[i] = d[i + 1] = d[i + 2] = sum / (2 * r + 1);
          sum += col[Math.min(HH - 1, Y + r + 1)] - col[Math.max(0, Y - r)];
        }
      }
    }
    const c = document.createElement('canvas');
    c.width = OW;
    c.height = HH;
    c.getContext('2d').putImageData(outImg, 0, 0);
    return { canvas: c, most, range: range / xh, xh, rms: last.rms / xh, used: last.used / last.all, chains: last.chains };
  }

  // A photographed page bends towards the spine: its lines curve, so no single angle makes them straight and
  // Tesseract breaks them into pieces (and loses some). Measure the curve and flatten the page before reading it:
  //  - the text area is cut into 16 vertical strips; in each band of ~5 lines, a strip's ink-per-row profile is
  //    matched against its neighbour's to find how far its lines sit higher or lower;
  //  - chaining those shifts out from the middle gives, for every band and strip, how far the lines are bent;
  //  - every pixel column is moved up or down by that amount (interpolated smoothly between bands and strips).
  // The page is changed only when the lines come out clearly sharper (more ink on the lines, less between them)
  // than before, so a straight page, a picture or a layout the measure misreads is left as it is.
  function flattenCanvas(src) {
    const f = 4;
    const W = Math.ceil(src.width / f);
    const H = Math.ceil(src.height / f);
    const small = document.createElement('canvas');
    small.width = W;
    small.height = H;
    const sctx = small.getContext('2d');
    sctx.drawImage(src, 0, 0, W, H);
    const px = sctx.getImageData(0, 0, W, H).data;
    small.width = small.height = 0;
    const lumAll = new Float32Array(W * H);
    for (let i = 0; i < W * H; i++) lumAll[i] = (px[i * 4] * 299 + px[i * 4 + 1] * 587 + px[i * 4 + 2] * 114) / 1000;
    const sample = [];
    for (let i = 0; i < lumAll.length; i += 53) sample.push(lumAll[i]);
    sample.sort((a, b) => a - b);
    const thr = (sample[Math.floor(sample.length * 0.9)] || 255) - 70;
    const ink = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) ink[i] = lumAll[i] < thr ? 1 : 0;
    const colInk = new Float32Array(W);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) colInk[x] += ink[y * W + x];
    let x0 = 0;
    let x1 = W - 1;
    while (x0 < W && colInk[x0] < H * 0.02) x0++;
    while (x1 > x0 && colInk[x1] < H * 0.02) x1--;
    if (x1 - x0 < W * 0.3) return null;
    const NS = 16;
    const edges = [];
    for (let i = 0; i <= NS; i++) edges.push(Math.round(x0 + ((x1 - x0) * i) / NS));
    const profOf = (inkArr) => {
      const prof = [];
      for (let s = 0; s < NS; s++) {
        const p = new Float32Array(H);
        for (let y = 0; y < H; y++) { let n = 0; for (let x = edges[s]; x < edges[s + 1]; x++) n += inkArr[y * W + x]; p[y] = n; }
        prof.push(p);
      }
      return prof;
    };
    const prof = profOf(ink);
    const rows = new Float32Array(H);
    for (let s = 0; s < NS; s++) for (let y = 0; y < H; y++) rows[y] += prof[s][y];
    // the line pitch: the first strong peak of the rows' autocorrelation
    const mean = rows.reduce((a, b) => a + b, 0) / H;
    const ac = (lag) => { let n = 0; for (let y = 0; y + lag < H; y++) n += (rows[y] - mean) * (rows[y + lag] - mean); return n; };
    const ac0 = ac(0);
    let pitch = 0;
    let best = 0;
    for (let lag = Math.max(4, Math.round(H / 150)); lag <= Math.round(H / 15); lag++) { const v = ac(lag); if (v > best) { best = v; pitch = lag; } }
    if (!pitch || !(best > ac0 * 0.15)) return null;
    const Z = pitch * 5;
    const step = Math.max(1, Math.floor(Z / 2));
    const maxd = Math.max(1, Math.round(pitch * 0.35));
    const zones = [];
    for (let zy = 0; zy + Z <= H; zy += step) {
      const ok = prof.map((p) => { let n = 0; for (let y = zy; y < zy + Z; y++) n += p[y]; return n > Z * 0.5; });
      const off = new Float32Array(NS);
      if (ok.filter(Boolean).length >= NS * 0.6) {
        let c = 0;
        for (let t = 0; t < NS; t++) if (ok[t] && (!ok[c] || Math.abs(t - NS / 2) < Math.abs(c - NS / 2))) c = t;
        for (const dir of [1, -1]) {
          let s = c;
          for (let t = c + dir; t >= 0 && t < NS; t += dir) {
            let shift = 0;
            if (ok[t] && ok[s]) {
              const a = prof[s];
              const b = prof[t];
              let ma = 0; let mb = 0;
              for (let y = zy; y < zy + Z; y++) { ma += a[y]; mb += b[y]; }
              ma /= Z; mb /= Z;
              let bestScore = -Infinity;
              for (let d = -maxd; d <= maxd; d++) {
                let sc = 0;
                for (let y = zy; y < zy + Z; y++) { const yy = y + d; if (yy >= 0 && yy < H) sc += (a[y] - ma) * (b[yy] - mb); }
                if (sc > bestScore) { bestScore = sc; shift = d; }
              }
            }
            off[t] = off[s] + shift;
            if (ok[t]) s = t; else off[t] = off[s];
          }
        }
        // a bend is smooth: a zig-zag means the match jumped to the wrong line, and the band is left alone
        for (let t = 1; t < NS - 1; t++) if (Math.abs(off[t + 1] - 2 * off[t] + off[t - 1]) > pitch * 0.3) { off.fill(0); break; }
      }
      zones.push({ c: zy + Z / 2, off });
    }
    if (zones.length < 2) return null;
    const range = Math.max(...zones.map((z) => Math.max(...z.off) - Math.min(...z.off)));
    if (range < pitch * 0.25) return null; // straight enough (a plain tilt is turned straight later)
    const sc = [];
    for (let s = 0; s < NS; s++) sc.push((edges[s] + edges[s + 1]) / 2);
    // offset (in small-image rows) at small-image point (qx, qy), bilinear between band and strip centres
    const zoneAt = (qy) => { let k = 0; while (k < zones.length - 2 && zones[k + 1].c < qy) k++; const t = Math.min(1, Math.max(0, (qy - zones[k].c) / (zones[k + 1].c - zones[k].c))); return [k, t]; };
    const stripAt = (qx) => { let k = 0; while (k < NS - 2 && sc[k + 1] < qx) k++; const t = Math.min(1, Math.max(0, (qx - sc[k]) / (sc[k + 1] - sc[k]))); return [k, t]; };
    const offAt = (zk, zt, sk, st) => {
      const a = zones[zk].off;
      const b = zones[zk + 1].off;
      return (a[sk] * (1 - st) + a[sk + 1] * st) * (1 - zt) + (b[sk] * (1 - st) + b[sk + 1] * st) * zt;
    };
    // check on the small image first: are the lines sharper once flattened?
    const sharp = (inkArr) => {
      const r = new Float32Array(H);
      for (let y = 0; y < H; y++) for (let x = x0; x <= x1; x++) r[y] += inkArr[y * W + x];
      let v = 0;
      for (const z of zones) {
        const y0 = Math.max(0, Math.round(z.c - Z / 2));
        const y1 = Math.min(H, Math.round(z.c + Z / 2));
        let m = 0;
        for (let y = y0; y < y1; y++) m += r[y];
        m /= Math.max(1, y1 - y0);
        for (let y = y0; y < y1; y++) v += (r[y] - m) * (r[y] - m);
      }
      return v;
    };
    const stripOf = new Array(W);
    for (let x = 0; x < W; x++) stripOf[x] = stripAt(x);
    const flatInk = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      const [zk, zt] = zoneAt(y);
      for (let x = 0; x < W; x++) {
        const [sk, st] = stripOf[x];
        const yy = Math.round(y + offAt(zk, zt, sk, st));
        if (yy >= 0 && yy < H) flatInk[y * W + x] = ink[yy * W + x];
      }
    }
    if (!(sharp(flatInk) > sharp(ink) * 1.05)) return null;
    // flatten the full page
    const sctxFull = src.getContext('2d');
    const img = sctxFull.getImageData(0, 0, src.width, src.height);
    const out = new ImageData(src.width, src.height);
    const d = img.data;
    const o = out.data;
    const colStrip = new Array(src.width);
    for (let X = 0; X < src.width; X++) colStrip[X] = stripAt(X / f);
    for (let Y = 0; Y < src.height; Y++) {
      const [zk, zt] = zoneAt(Y / f);
      for (let X = 0; X < src.width; X++) {
        const [sk, st] = colStrip[X];
        let sy = Math.round(Y + offAt(zk, zt, sk, st) * f);
        const di = (Y * src.width + X) * 4;
        if (sy < 0 || sy >= src.height) { o[di] = o[di + 1] = o[di + 2] = o[di + 3] = 255; continue; }
        const si = (sy * src.width + X) * 4;
        o[di] = d[si]; o[di + 1] = d[si + 1]; o[di + 2] = d[si + 2]; o[di + 3] = 255;
      }
    }
    const c = document.createElement('canvas');
    c.width = src.width;
    c.height = src.height;
    c.getContext('2d').putImageData(out, 0, 0);
    return c;
  }

  // How well a page was read: its lines, the scraps among them (narrow and unsure: pieces of lines cut apart),
  // and the letters of the words read with fair confidence.
  function readingStats(data) {
    const lines = [];
    for (const block of (data && data.blocks) || []) {
      for (const para of block.paragraphs || []) {
        for (const line of para.lines || []) {
          const words = (line.words || []).filter((w) => w.text && w.text.trim());
          if (words.length) lines.push({ w: line.bbox.x1 - line.bbox.x0, words });
        }
      }
    }
    const widths = lines.map((l) => l.w).sort((a, b) => a - b);
    const textW = widths[Math.floor(widths.length * 0.9)] || 0;
    let frags = 0;
    let good = 0;
    for (const l of lines) {
      const conf = l.words.reduce((n, w) => n + w.confidence, 0) / l.words.length;
      if (l.w < textW * 0.3 && conf < 60) frags++;
      for (const w of l.words) if (w.confidence >= 60) good += (w.text.match(/\p{L}/gu) || []).length;
    }
    return { lines: lines.length, frags, good };
  }

  function rotateCanvas(src, angle) {
    const c = document.createElement('canvas');
    c.width = src.width;
    c.height = src.height;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.translate(c.width / 2, c.height / 2);
    ctx.rotate(angle);
    ctx.drawImage(src, -src.width / 2, -src.height / 2);
    return c;
  }

  // In a Hebrew line the picture of an opening bracket is that of an English closing one, and OCR mixes the two up:
  // before a word a bracket opens, after it (and its punctuation) it closes.
  function turnBrackets(word) {
    if (!/[()]/.test(word) || !/[\u05D0-\u05EA]/.test(word)) return word;
    return word
      .replace(/^(["']?)[()]{1,2}(?=["']?[\u05D0-\u05EA])/, '$1(')
      .replace(/(?<=[\u05D0-\u05EA\u0591-\u05C7.,!?"'…-])[()]{1,2}(?=[.,;:!?"'…]*$)/, ')');
  }

  // Only alternatives of some weight are ever used (context-correct.js ignores those under 12): keep just those,
  // and nothing for a word that has none. On a long book this saves hundreds of MB.
  function compactAlts(alts) {
    if (!alts) return null;
    let any = false;
    const out = alts.map((p) => {
      const keep = [p[0], ...p.slice(1).filter((x) => x[1] >= 12)];
      if (keep.length > 1) any = true;
      return keep;
    });
    return any ? out : null;
  }

  function alignChoices(text, positions) {
    if (!positions || !text) return null;
    positions = positions.filter((p) => p[0][0].trim()); // the space before/after the word has a group too
    const top = positions.map((p) => p[0][0]).join('');
    if (top === text) return positions;
    const rev = [...positions].reverse();
    if (rev.map((p) => p[0][0]).join('') === text) return rev;
    return null;
  }

  const OCR_PICTURE_BLOCKS = new Set([9, 10, 11]); // Tesseract PT_FLOWING_IMAGE, PT_HEADING_IMAGE, PT_PULLOUT_IMAGE

  async function ocrPage(page, rotation, vp, o) {
    // about 300 dpi, capped so huge pages stay within memory
    const scale = (o.ocr && o.ocr.scale) || Math.min(300 / 72, 4200 / Math.max(vp.width, vp.height));
    const canvas = await renderPage(page, scale, rotation);
    try {
      return await ocrCanvas(canvas, scale, o);
    } finally {
      canvas.width = canvas.height = 0;
    }
  }

  // OCR of a page picture. `scale` = canvas pixels per page unit (about 1/72 inch). Returns text lines and
  // pictures in page units, in the same shape as text extracted from a PDF page.
  async function ocrCanvas(canvas, scale, o) {
    {
      if (!o._flattened && !(o.ocr && o.ocr.flatten === false)) {
        const fine = straightenByLetters(canvas);
        const flat = fine ? fine.canvas : flattenCanvas(canvas);
        if (flat) {
          try { return await ocrCanvas(flat, scale, Object.assign({}, o, { _flattened: true })); } finally { flat.width = flat.height = 0; }
        }
      }
      const worker = await getOcrWorker(o);
      let { data } = await worker.recognize(canvas, {}, { blocks: true, text: false, hocr: true });
      // Tesseract's layout analysis sometimes cuts a plain page of text into many narrow "columns" of scraps (it
      // can flip on the smallest difference in the picture). Such a page is read again as one block of text, and
      // the reading with more surely-read letters is kept.
      if ((o.ocr.psm || 3) === 3) {
        const st = readingStats(data);
        if (st.lines >= 8 && st.frags >= Math.max(5, st.lines * 0.2)) {
          let again = null;
          try {
            await worker.setParameters({ tessedit_pageseg_mode: '6' });
            ({ data: again } = await worker.recognize(canvas, {}, { blocks: true, text: false, hocr: true }));
          } finally {
            await worker.setParameters({ tessedit_pageseg_mode: '3' });
          }
          const st2 = readingStats(again);
          if (st2.good > st.good * 1.1) data = again;
        }
      }
      // A photo of a page is often tilted: lines then come apart into pieces in the wrong order. Measure the
      // tilt from the lines Tesseract found, turn the page straight and read it again.
      if (!o._straightened) {
        const angle = pageTilt(data, canvas.width);
        if (Math.abs(angle) > 0.6 * Math.PI / 180) {
          const straight = rotateCanvas(canvas, -angle);
          try { return await ocrCanvas(straight, scale, Object.assign({}, o, { _straightened: true })); } finally { straight.width = straight.height = 0; }
        }
      }
      const altsByBox = parseChoices(data.hocr);
      const raw = [];
      const images = [];
      for (const block of data.blocks || []) {
        if (OCR_PICTURE_BLOCKS.has(block.blocktype)) {
          const b = { left: block.bbox.x0 / scale, top: block.bbox.y0 / scale, right: block.bbox.x1 / scale, bottom: block.bbox.y1 / scale };
          if (b.right - b.left > 30 && b.bottom - b.top > 30) {
            b.src = cropToDataUrl(canvas, b, scale);
            b.width = Math.round((b.right - b.left) * Math.min(scale, o.imageScale));
            b.height = Math.round((b.bottom - b.top) * Math.min(scale, o.imageScale));
            images.push(b);
          }
          continue;
        }
        for (const para of block.paragraphs || []) {
          for (const line of para.lines || []) {
            const words = (line.words || []).filter((w) => w.text && w.text.trim())
              .map((w) => {
                const text = w.text.replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '').trim();
                return { text, x0: w.bbox.x0, x1: w.bbox.x1, y0: w.bbox.y0, y1: w.bbox.y1, conf: w.confidence, alts: alignChoices(text, altsByBox.get(`${w.bbox.x0},${w.bbox.y0},${w.bbox.x1},${w.bbox.y1}`)) };
              });
            // a scrap with no letters stretching far above or below the line (a smudge read as "-" or "|") is
            // dropped: it would make the line look two lines tall, and the line would then be lost as a "ghost"
            const hs = words.map((w) => w.y1 - w.y0).sort((p, q) => p - q);
            const mh = hs[Math.floor(hs.length / 2)];
            for (let k = words.length - 1; k >= 0 && words.length > 1; k--) {
              const w = words[k];
              if (w.y1 - w.y0 > mh * 1.8 && w.conf < 50 && !/\p{L}/u.test(w.text)) words.splice(k, 1);
            }
            if (!words.length) continue;
            const bb = words.length < (line.words || []).length
              ? { y0: Math.min(...words.map((w) => w.y0)), y1: Math.max(...words.map((w) => w.y1)) } : line.bbox;
            raw.push({
              words,
              rowH: (line.rowAttributes && line.rowAttributes.rowHeight) || (bb.y1 - bb.y0),
              base: line.baseline ? (line.baseline.y0 + line.baseline.y1) / 2 : bb.y1,
              y0: bb.y0,
              y1: bb.y1,
            });
          }
        }
      }

      if (!(o.ocr && o.ocr.fillGaps === false)) await fillMissedLines(canvas, raw, worker, o);
      if (/heb/.test(o.ocr.langs || '') && o.ocr.reread !== false) await rereadDoubtful(canvas, raw, worker, o);
      const ordered = splitColumns(joinFragments(splitRows(raw)));
      const lines = [];
      const wordBoxes = new Map(); // line -> its words in canvas pixels (for the ghost-line check)
      let confSum = 0;
      let confChars = 0;
      for (const seg of ordered) {
        for (const w of seg.words) w.text = turnBrackets(w.text);
        const text = seg.words.map((w) => w.text).join(' ').replace(/\s+/g, ' ');
        const conf = seg.words.reduce((sum, w) => sum + w.conf * w.text.length, 0) / Math.max(1, text.length);
        // specks and smudges come back as low-confidence lines without real words
        // (a line of real-looking words is kept even when Tesseract doubts it: a title in a decorative or
        // spaced-out font, "הקללות-שאין-עליהן-מחילה", reads at a very low confidence)
        const letters = (text.match(/\p{L}/gu) || []).length;
        const wordy = conf >= 10 && letters >= 10 && letters >= text.replace(/[\s\p{M}]/gu, '').length * 0.75 &&
          text.split(/[\s\-\u05BE"*]+/).filter((w) => (w.match(/\p{L}/gu) || []).length >= 3).length >= 2 &&
          text.split(/\s+/).filter((w) => (w.match(/\p{L}/gu) || []).length >= 3).length >= text.split(/\s+/).length * 0.6;
        if (((conf < 45 && !/\p{L}{2}/u.test(text)) || (conf < 25 && !wordy)) && !seg.words.every((w) => w.inRhythm)) continue;
        confSum += conf * text.length;
        confChars += text.length;
        const left = Math.min(...seg.words.map((w) => w.x0));
        const right = Math.max(...seg.words.map((w) => w.x1));
        lines.push({
          runs: [{ text, b: false, i: false, m: false, sup: false, sub: false }],
          text,
          size: Math.round((seg.rowH / scale) * 2) / 2,
          base: seg.base / scale,
          top: Math.min(...seg.words.map((w) => w.y0)) / scale,
          bottom: Math.max(...seg.words.map((w) => w.y1)) / scale,
          left: left / scale,
          right: right / scale,
          rtl: count(text, RTL_CHARS) > count(text, LTR_CHARS),
          ocr: true,
          conf,
          wconf: seg.words.map((w) => w.conf), // per word, in the order of `text` (used by the book dictionary)
          wother: seg.words.map((w) => w.other || null), // per word: how the line read alone, when in doubt (context correction)
          walts: seg.words.map((w) => compactAlts(w.alts)), // per word: per character [[char, confidence], ...] (context correction)
        });
        wordBoxes.set(lines[lines.length - 1], seg.words);
      }

      // Tesseract sometimes adds "ghost" lines of junk on top of real ones (often on enlarged scans). Real
      // lines never overlap, so of two lines that do, keep the more confident one. (A line curled at the end of
      // a bent page is as tall as two lines and its box reaches into the next line: its words do not, so the
      // words of the two lines must overlap too.)
      const ghost = new Set();
      const boxesOf = (i) => wordBoxes.get(lines[i]) || [];
      const wordsOverlap = (i, j) => {
        const A = boxesOf(i);
        const B = boxesOf(j);
        const long = (l) => (l.text.match(/\p{L}/gu) || []).length >= 10;
        if (!A.length || !B.length || !long(lines[i]) || !long(lines[j])) return true;
        const hit = (ws, os) => ws.filter((w) => os.some((o) => Math.min(w.y1, o.y1) - Math.max(w.y0, o.y0) > 0.4 * Math.min(w.y1 - w.y0, o.y1 - o.y0) &&
          Math.min(w.x1, o.x1) - Math.max(w.x0, o.x0) > 0.3 * Math.min(w.x1 - w.x0, o.x1 - o.x0))).length;
        return hit(A, B) >= A.length * 0.3 || hit(B, A) >= B.length * 0.3;
      };
      // (a mark in the margin beside a line of text, read as a digit, is no line either)
      const speck = (l, m) => /^[\d|!\]\[.,'"]{1,2}$/.test(l.text) && (m.text.match(/\p{L}/gu) || []).length >= 10;
      for (let i = 0; i < lines.length; i++) {
        for (let j = i + 1; j < lines.length; j++) {
          const a = lines[i];
          const b = lines[j];
          const vy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (vy > 0.5 * Math.min(a.bottom - a.top, b.bottom - b.top) && (speck(a, b) || speck(b, a))) { ghost.add(speck(a, b) ? a : b); continue; }
          const vx = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          if (vy > 0.4 * Math.min(a.bottom - a.top, b.bottom - b.top) && vx > 0.3 * Math.min(a.right - a.left, b.right - b.left) && wordsOverlap(i, j)) {
            ghost.add(a.conf * a.text.length >= b.conf * b.text.length ? b : a);
          }
        }
      }
      if (ghost.size) {
        for (const g of ghost) { confSum -= g.conf * g.text.length; confChars -= g.text.length; }
        for (let i = lines.length - 1; i >= 0; i--) if (ghost.has(lines[i])) lines.splice(i, 1);
      }
      // Line heights vary with the letters on the line (descenders, capitals), so OCR sizes are noisy: give lines
      // whose sizes are within ~15% of each other one common size (real headings are clearly bigger).
      const sorted = [...lines].sort((a, b) => a.size - b.size);
      let group = [];
      const settle = () => {
        if (!group.length) return;
        const weights = group.map((l) => l.text.length);
        const total = weights.reduce((x, y) => x + y, 0);
        let acc = 0;
        let size = group[0].size;
        for (let i = 0; i < group.length; i++) { acc += weights[i]; if (acc >= total / 2) { size = group[i].size; break; } }
        for (const l of group) l.size = size;
        group = [];
      };
      for (const l of sorted) {
        if (group.length && l.size > group[0].size * 1.15) settle();
        group.push(l);
      }
      settle();

      // pictures: Tesseract does not report them, so look for large inked areas that are not text
      if (o.keepImages) {
        const textBoxes = lines.filter((l) => /\p{L}{2}/u.test(l.text)).map((l) => l);
        for (const b of mergePictures(detectPictures(canvas, scale, textBoxes))) {
          b.src = cropToDataUrl(canvas, b, scale);
          b.width = Math.round((b.right - b.left) * Math.min(scale, o.imageScale));
          b.height = Math.round((b.bottom - b.top) * Math.min(scale, o.imageScale));
          images.push(b);
        }
      }
      // text "recognised" inside a picture is noise
      const inPicture = (l) => images.some((b) => {
        const cx = (l.left + l.right) / 2;
        const cy = (l.top + l.bottom) / 2;
        return cx > b.left && cx < b.right && cy > b.top && cy < b.bottom;
      });
      return { width: canvas.width / scale, lines: lines.filter((l) => !inPicture(l)), images, confidence: confChars ? confSum / confChars : 0 };
    }
  }

  // Tesseract sometimes joins words at different heights into one line (typically a running header glued
  // onto the first line of text). Split such lines by the vertical position of their words.
  function splitRows(raw) {
    const out = [];
    for (const l of raw) {
      const hs = l.words.map((w) => w.y1 - w.y0).sort((a, b) => a - b);
      const h = hs[Math.floor(hs.length / 2)] || l.rowH;
      const byY = [...l.words].sort((a, b) => (a.y0 + a.y1) - (b.y0 + b.y1));
      const groups = [[byY[0]]];
      for (let i = 1; i < byY.length; i++) {
        const prev = groups[groups.length - 1];
        const cy = (byY[i].y0 + byY[i].y1) / 2;
        const py = (prev[prev.length - 1].y0 + prev[prev.length - 1].y1) / 2;
        if (cy - py > h * 0.8) groups.push([]);
        groups[groups.length - 1].push(byY[i]);
      }
      if (groups.length === 1) { out.push(l); continue; }
      for (const g of groups) {
        const set = new Set(g);
        const words = l.words.filter((w) => set.has(w)); // keep reading order
        const y0 = Math.min(...words.map((w) => w.y0));
        const y1 = Math.max(...words.map((w) => w.y1));
        const gh = words.map((w) => w.y1 - w.y0).sort((a, b) => a - b);
        out.push(Object.assign({}, l, { words, y0, y1, base: y1 - (y1 - y0) * 0.2, rowH: Math.max(gh[Math.floor(gh.length / 2)] * 1.15, 1) }));
      }
    }
    return out;
  }

  // On a tilted or curved page (a photo of a book) Tesseract may cut one line into two pieces side by side,
  // a little apart in height, and put them in different places of the reading order. Join such pieces again:
  // they touch end to end, sit at nearly the same height and together are no wider than a normal line.
  function joinFragments(raw) {
    if (raw.length < 4) return raw;
    const box = (l) => ({ x0: Math.min(...l.words.map((w) => w.x0)), x1: Math.max(...l.words.map((w) => w.x1)), y0: Math.min(...l.words.map((w) => w.y0)), y1: Math.max(...l.words.map((w) => w.y1)) });
    const h = [...raw.map((l) => l.rowH)].sort((a, b) => a - b)[Math.floor(raw.length / 2)] || 20;
    const widths = raw.map((l) => { const b = box(l); return b.x1 - b.x0; }).sort((a, b) => a - b);
    const lineW = widths[Math.floor(widths.length * 0.75)];
    const pairs = [];
    for (let i = 0; i < raw.length; i++) {
      for (let j = 0; j < raw.length; j++) {
        if (i === j) continue;
        const a = box(raw[i]); // the left piece
        const b = box(raw[j]); // the right piece
        const gap = b.x0 - a.x1;
        if (gap < -h * 0.3 || gap > h * 2.5) continue;
        const dy = Math.abs((a.y0 + a.y1) / 2 - (b.y0 + b.y1) / 2);
        if (dy > h * 0.75) continue;
        if (b.x1 - a.x0 > lineW * 1.08) continue;
        // nothing else may lie between them at that height
        pairs.push({ i, j, dy });
      }
    }
    if (!pairs.length) return raw;
    pairs.sort((p, q) => p.dy - q.dy);
    const used = new Set();
    const out = [...raw];
    for (const { i, j } of pairs) {
      if (used.has(i) || used.has(j)) continue;
      used.add(i); used.add(j);
      const L = raw[i];
      const R = raw[j];
      const text = L.words.map((w) => w.text).join('') + R.words.map((w) => w.text).join('');
      const rtl = count(text, RTL_CHARS) > count(text, LTR_CHARS);
      const words = rtl ? [...R.words, ...L.words] : [...L.words, ...R.words];
      // a cut through the middle of a word leaves no gap: glue its two halves together again
      const lw = L.words.reduce((m, w) => (w.x1 > m.x1 ? w : m));
      const rw = R.words.reduce((m, w) => (w.x0 < m.x0 ? w : m));
      if (rw.x0 - lw.x1 < h * 0.2 || /[-־]$/.test(rtl ? rw.text : lw.text) || /^[-־]/.test(rtl ? lw.text : rw.text)) {
        const [first, second] = rtl ? [rw, lw] : [lw, rw];
        const k = words.indexOf(first);
        if (words[k + 1] === second) {
          words.splice(k, 2, Object.assign({}, first, {
            text: first.text + second.text, x0: Math.min(lw.x0, rw.x0), x1: Math.max(lw.x1, rw.x1),
            y0: Math.min(lw.y0, rw.y0), y1: Math.max(lw.y1, rw.y1), conf: Math.min(first.conf, second.conf),
            alts: first.alts && second.alts ? [...first.alts, ...second.alts] : null,
          }));
        }
      }
      const main = L.words.length >= R.words.length ? L : R;
      const merged = Object.assign({}, main, { words, y0: Math.min(L.y0, R.y0), y1: Math.max(L.y1, R.y1) });
      out[Math.min(i, j)] = merged;
      out[Math.max(i, j)] = null;
    }
    return out.filter(Boolean);
  }

  // Tesseract often reads narrow-gutter columns as one wide line. Find gutters (word gaps that recur at the
  // same x on many lines), split the lines there, and put the pieces back in reading order: within each run
  // of split lines, the whole first column, then the next. Full-width lines stay where they are.
  function splitColumns(raw) {
    if (raw.length < 4) return raw;
    const rtlPage = raw.reduce((n, l) => n + count(l.words.map((w) => w.text).join(''), RTL_CHARS), 0) >
      raw.reduce((n, l) => n + count(l.words.map((w) => w.text).join(''), LTR_CHARS), 0);
    const rowH = [...raw.map((l) => l.rowH)].sort((a, b) => a - b)[Math.floor(raw.length / 2)] || 20;
    const bin = rowH * 0.5;
    const votes = new Map();
    for (const l of raw) {
      const ws = [...l.words].sort((a, b) => a.x0 - b.x0);
      const seen = new Set();
      for (let i = 1; i < ws.length; i++) {
        const gap = ws[i].x0 - ws[i - 1].x1;
        if (gap < rowH * 0.9) continue;
        const k = Math.round((ws[i - 1].x1 + ws[i].x0) / 2 / bin);
        if (!seen.has(k)) { seen.add(k); votes.set(k, (votes.get(k) || 0) + 1); }
      }
    }
    const need = Math.min(Math.max(3, raw.length * 0.2), 4); // a few lines of columns are enough
    const gutters = [];
    for (const [k, v] of [...votes.entries()].sort((a, b) => a[0] - b[0])) {
      const n = v + (votes.get(k - 1) || 0) + (votes.get(k + 1) || 0);
      if (n >= need && !gutters.some((g) => Math.abs(g / bin - k) <= 2)) gutters.push(k * bin);
    }
    if (!gutters.length) return raw;

    const colOf = (x) => { let c = 0; for (const g of gutters) if (x > g) c++; return rtlPage ? gutters.length - c : c; };
    // split every line at the gutters it has a real gap at
    const rows = raw.map((l) => {
      const ws = [...l.words].sort((a, b) => a.x0 - b.x0);
      const pieces = [[ws[0]]];
      for (let i = 1; i < ws.length; i++) {
        const gap = ws[i].x0 - ws[i - 1].x1;
        // the gap must contain the gutter (a short last word leaves a wide gap that is still a gutter)
        if (gap > rowH * 0.6 && gutters.some((g) => ws[i - 1].x1 < g + bin && ws[i].x0 > g - bin)) pieces.push([]);
        pieces[pieces.length - 1].push(ws[i]);
      }
      const segs = pieces.map((p) => {
        const set = new Set(p);
        return Object.assign({}, l, { words: l.words.filter((w) => set.has(w)) }); // keep the reading (logical) word order
      });
      const x0 = ws[0].x0;
      const x1 = ws[ws.length - 1].x1;
      const full = segs.length === 1 && gutters.some((g) => x0 < g - rowH && x1 > g + rowH);
      return { segs, full };
    });

    // real columns carry text on every side; a table of contents ("Title ...... 12") does not
    const widths = new Map();
    for (const r of rows) {
      if (r.full || r.segs.length < 2) continue;
      for (const seg of r.segs) {
        const xs = seg.words.map((w) => (w.x0 + w.x1) / 2);
        const c = colOf(xs.reduce((a, b) => a + b, 0) / xs.length);
        if (!widths.has(c)) widths.set(c, []);
        widths.get(c).push(Math.max(...seg.words.map((w) => w.x1)) - Math.min(...seg.words.map((w) => w.x0)));
      }
    }
    if (widths.size < 2 || [...widths.values()].some((ws) => ws.sort((a, b) => a - b)[Math.floor(ws.length / 2)] < rowH * 8)) return raw;

    const out = [];
    let zone = [];
    const flushZone = () => {
      const byCol = new Map();
      for (const seg of zone) {
        const xs = seg.words.map((w) => (w.x0 + w.x1) / 2);
        const c = colOf(xs.reduce((a, b) => a + b, 0) / xs.length);
        if (!byCol.has(c)) byCol.set(c, []);
        byCol.get(c).push(seg);
      }
      for (const c of [...byCol.keys()].sort((a, b) => a - b)) out.push(...byCol.get(c));
      zone = [];
    };
    for (const r of rows) {
      if (r.full) { flushZone(); out.push(...r.segs); } else zone.push(...r.segs);
    }
    flushZone();
    return out;
  }

  // An illustration is often found as several pieces (light areas split it): join pieces that overlap
  // sideways and sit close together vertically, into one picture.
  function mergePictures(boxes) {
    const out = boxes.map((b) => Object.assign({}, b));
    for (let changed = true; changed;) {
      changed = false;
      for (let i = 0; i < out.length && !changed; i++) {
        for (let j = i + 1; j < out.length && !changed; j++) {
          const a = out[i];
          const b = out[j];
          const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const gap = Math.max(a.top, b.top) - Math.min(a.bottom, b.bottom);
          if (ox > 0.3 * Math.min(a.right - a.left, b.right - b.left) && gap < 24) {
            out[i] = { left: Math.min(a.left, b.left), top: Math.min(a.top, b.top), right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom) };
            out.splice(j, 1);
            changed = true;
          }
        }
      }
    }
    return out;
  }

  // Finds pictures on a scanned page: cells (about 4 pt square) with enough ink that are not covered by text
  // lines are grouped into regions; large, dense regions are pictures. Returns boxes in page units.
  function detectPictures(canvas, scale, textLines) {
    const W = canvas.width;
    const H = canvas.height;
    const cell = Math.max(4, Math.round(scale * 4));
    const gw = Math.ceil(W / cell);
    const gh = Math.ceil(H / cell);
    const img = canvas.getContext('2d').getImageData(0, 0, W, H).data;
    // paper brightness: a bright percentile of a pixel sample (handles yellowed or grey scans)
    const sample = [];
    for (let i = 0; i < img.length; i += 4 * 97) sample.push((img[i] * 299 + img[i + 1] * 587 + img[i + 2] * 114) / 1000);
    sample.sort((a, b) => a - b);
    const paper = sample[Math.floor(sample.length * 0.9)] || 255;
    const inkBelow = paper - 35;

    const covered = new Uint8Array(gw * gh);
    const pad = 2 * scale;
    for (const l of textLines) {
      const x0 = Math.max(0, Math.floor((l.left * scale - pad) / cell));
      const x1 = Math.min(gw - 1, Math.floor((l.right * scale + pad) / cell));
      const y0 = Math.max(0, Math.floor((l.top * scale - pad) / cell));
      const y1 = Math.min(gh - 1, Math.floor((l.bottom * scale + pad) / cell));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) covered[y * gw + x] = 1;
    }
    const ink = new Uint8Array(gw * gh);
    const step = Math.max(1, Math.floor(cell / 4)); // sample 4x4 pixels per cell
    for (let gy = 0; gy < gh; gy++) {
      for (let gx = 0; gx < gw; gx++) {
        if (covered[gy * gw + gx]) continue;
        let n = 0;
        let dark = 0;
        for (let y = gy * cell; y < Math.min(H, (gy + 1) * cell); y += step) {
          for (let x = gx * cell; x < Math.min(W, (gx + 1) * cell); x += step) {
            const i = (y * W + x) * 4;
            n++;
            if ((img[i] * 299 + img[i + 1] * 587 + img[i + 2] * 114) / 1000 < inkBelow) dark++;
          }
        }
        if (n && dark / n > 0.12) ink[gy * gw + gx] = 1;
      }
    }
    // connected regions (8-neighbour, bridging 1-cell gaps)
    const seen = new Uint8Array(gw * gh);
    const boxes = [];
    const pieces = []; // smaller regions
    for (let start = 0; start < ink.length; start++) {
      if (!ink[start] || seen[start]) continue;
      const stack = [start];
      seen[start] = 1;
      let x0 = gw;
      let y0 = gh;
      let x1 = 0;
      let y1 = 0;
      let cells = 0;
      while (stack.length) {
        const c = stack.pop();
        const cx = c % gw;
        const cy = (c - cx) / gw;
        cells++;
        if (cx < x0) x0 = cx;
        if (cx > x1) x1 = cx;
        if (cy < y0) y0 = cy;
        if (cy > y1) y1 = cy;
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            const nx = cx + dx;
            const ny = cy + dy;
            if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
            const ni = ny * gw + nx;
            if (ink[ni] && !seen[ni]) { seen[ni] = 1; stack.push(ni); }
          }
        }
      }
      const w = (x1 - x0 + 1) * cell / scale;
      const h = (y1 - y0 + 1) * cell / scale;
      const density = cells / ((x1 - x0 + 1) * (y1 - y0 + 1));
      // a narrow piece at the very edge of the page is the table or the next page showing beside the paper
      const margin = (x0 === 0 || y0 === 0 || x1 >= gw - 2 || y1 >= gh - 2) && (w * scale < W * 0.12 || h * scale < H * 0.08);
      if (w >= 40 && h >= 30 && w * h >= 2500 && density >= 0.35 && !margin) {
        boxes.push({
          left: Math.max(0, (x0 * cell) / scale),
          top: Math.max(0, (y0 * cell) / scale),
          right: Math.min(W, (x1 + 1) * cell) / scale,
          bottom: Math.min(H, (y1 + 1) * cell) / scale,
        });
      } else if (cells >= 6 && !margin) pieces.push({ left: x0 * cell / scale, top: y0 * cell / scale, right: (x1 + 1) * cell / scale, bottom: (y1 + 1) * cell / scale });
    }
    // a faint drawing falls apart into pieces: the picture is everything drawn between the text above it and the
    // text below it, within the width of the text
    const left = Math.min(...textLines.map((l) => l.left));
    const right = Math.max(...textLines.map((l) => l.right));
    for (const b of boxes) {
      const above = Math.max(0, ...textLines.filter((l) => l.bottom <= b.top + 2).map((l) => l.bottom));
      const below = Math.min(H / scale, ...textLines.filter((l) => l.top >= b.bottom - 2).map((l) => l.top));
      const inBand = (q) => q.top >= above && q.bottom <= below;
      if (!above || below >= H / scale || boxes.some((q) => q !== b && inBand(q))) continue;
      for (const q of pieces) {
        if (!inBand(q) || q.left < left || q.right > right) continue;
        b.left = Math.min(b.left, q.left);
        b.top = Math.min(b.top, q.top);
        b.right = Math.max(b.right, q.right);
        b.bottom = Math.max(b.bottom, q.bottom);
      }
    }
    return boxes;
  }

  async function renderPage(page, scale, rotation) {
    const vp = page.getViewport(rotation === undefined ? { scale } : { scale, rotation });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(vp.width);
    canvas.height = Math.ceil(vp.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    return canvas;
  }

  function cropToDataUrl(canvas, b, scale) {
    const sx = Math.floor(b.left * scale);
    const sy = Math.floor(b.top * scale);
    const w = Math.max(1, Math.ceil((b.right - b.left) * scale));
    const h = Math.max(1, Math.ceil((b.bottom - b.top) * scale));
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    c.getContext('2d').drawImage(canvas, sx, sy, w, h, 0, 0, w, h);
    // photos compress far better as JPEG; small drawings stay sharp as PNG
    const url = w * h > 250000 ? c.toDataURL('image/jpeg', 0.92) : c.toDataURL('image/png');
    c.width = c.height = 0;
    return url;
  }

  async function renderToDataUrl(page, scale, box, quality) {
    const canvas = await renderPage(page, scale);
    const url = canvas.toDataURL('image/jpeg', quality);
    canvas.width = canvas.height = 0;
    return url;
  }

  // The PDF's bookmarks, resolved to page + vertical position.
  async function readOutline(pdf, pages) {
    let outline = null;
    try { outline = await pdf.getOutline(); } catch (_) { return []; }
    if (!outline) return [];
    const out = [];
    const walk = async (items, depth) => {
      for (const it of items) {
        try {
          let dest = it.dest;
          if (typeof dest === 'string') dest = await pdf.getDestination(dest);
          if (Array.isArray(dest) && dest[0]) {
            const pageIndex = typeof dest[0] === 'object' ? await pdf.getPageIndex(dest[0]) : dest[0];
            const pg = pages[pageIndex];
            let top = 0;
            if (pg && dest[1] && dest[1].name === 'XYZ' && typeof dest[3] === 'number') top = Math.max(0, pg.height - dest[3]);
            if (it.title && it.title.trim()) out.push({ title: it.title.replace(/\s+/g, ' ').trim(), depth, page: pageIndex, top });
          }
        } catch (_) { /* unresolvable bookmark */ }
        if (it.items && it.items.length) await walk(it.items, depth + 1);
      }
    };
    await walk(outline, 0);
    return out;
  }

  async function endOcr(o) {
    if (o && o.ocrWorker) { try { (await o.ocrWorker).terminate(); } catch (_) { /* never started */ } o.ocrWorker = null; }
  }

  global.PdfExtract = { extractPdf, loadPdfjs, ocrCanvas, endOcr, BASE };
})(typeof window !== 'undefined' ? window : globalThis);
