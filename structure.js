// Text lines from pdf-extract.js -> a reflowable book: paragraphs, headings, pictures and chapters.
// Pure data in, data out (no DOM), so it re-runs instantly when a conversion option changes.
(function (global) {
  'use strict';

  const DEFAULTS = {
    ocrCorrect: true,
    contextCorrect: true,
    removeHeadersFooters: true,
    detectHeadings: true,
    joinHyphens: true,
    keepImages: true,
    useOutline: true,
    splitChapters: true,
  };

  const median = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  const norm = (s) => s.toLowerCase().replace(/[\d\s.,;:!?'"“”‘’()[\]\-–—_]+/g, '');
  const SENTENCE_END = /[.!?:;"”’»)\]…。！？]$/;
  // a title: real words, no quotation marks (dialogue), no sentence punctuation inside or at the end
  const looksLikeTitle = (t) => (t.match(/\p{L}/gu) || []).length >= 2 && !/["“”„״«»]/.test(t) && !/^[\s\-–—'.,;:!?*()[\]/|]/.test(t) &&
    !/[.,;!?][\s'"”]/.test(t) && !/[.,;:!?]['"”]?$/.test(t) && !/[/|\]\[*=+<>₪]/.test(t) && t.split(/\s+/).length <= 12;
  const BULLET = /^([•●○◦▪▫■□‣⁃∙·*–—-]\s|\(?\d{1,3}[.)]\s|\(?[a-z][.)]\s|[ivx]{1,4}[.)]\s)/i;
  const CHAPTER_WORD = /^(פרק|חלק|ספר|שער|הקדמה|אחרית דבר|מבוא|chapter|part|book|prologue|epilogue|introduction|kapitel|teil|chapitre|partie|cap[ií]tulo|parte|capitolo|hoofdstuk|rozdzia[lł]|глава|часть|الفصل|الباب|فصل)(?=[\s:.\-–—]|$)/iu; // (\b only knows Latin letters)
  const PAGE_NUMBER = /^[\s\-–—|[\]()]*(page\s*)?([\divxlc]{1,6}|\d+\s*(of|\/)\s*\d+)[\s\-–—|[\]()]*$/i;

  function buildBook(doc, options) {
    const o = Object.assign({}, DEFAULTS, options);
    const pages = doc.pages;
    if (pages.some((p) => p.ocr || p.hiddenTextLayer)) correctOcr(pages, o.ocrCorrect, o.contextCorrect, o.lexicon);
    normalizeOcrSizes(pages);
    // how often each word occurs in the book (for joining words split at a line end)
    const wordFreq = new Map();
    for (const p of pages) {
      for (const l of p.lines) {
        for (const t of l.text.split(/\s+/)) {
          const w = t.replace(/[\u0591-\u05C7]/g, '').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
          if (w) wordFreq.set(w, (wordFreq.get(w) || 0) + 1);
        }
      }
    }

    // ---- body text size (the size most characters use) --------------------------------------------------------
    const sizeChars = new Map();
    for (const p of pages) for (const l of p.lines) { const k = Math.round(l.size * 2) / 2; sizeChars.set(k, (sizeChars.get(k) || 0) + l.text.length); }
    const bodySize = sizeChars.size ? [...sizeChars.entries()].sort((a, b) => b[1] - a[1])[0][0] : 11;

    // ---- running headers / footers and page numbers -----------------------------------------------------------
    const drop = o.removeHeadersFooters ? findHeadersFooters(pages) : new Set();

    // ---- typical line spacing (relative to the font size) --------------------------------------------------------
    const gaps = [];
    for (const p of pages) {
      for (let i = 1; i < p.lines.length; i++) {
        const a = p.lines[i - 1];
        const b = p.lines[i];
        const g = b.base - a.base;
        if (g > 0 && g < a.size * 3 && Math.abs(a.size - b.size) < 0.6) gaps.push(g / a.size);
      }
    }
    const lineGap = median(gaps) || 1.2;

    // ---- outline (bookmarks) -> headings ------------------------------------------------------------------------
    const outlineMarks = new Map(); // line -> level
    const outlineInserts = []; // headings with no matching line
    if (o.useOutline && doc.outline && doc.outline.length) {
      for (const e of doc.outline) {
        const p = pages[e.page];
        if (!p) continue;
        const want = norm(e.title);
        const level = Math.min(6, e.depth + 1);
        const cand = p.lines.filter((l) => !drop.has(l) && l.bottom >= e.top - 4);
        const hit = cand.slice(0, 12).find((l) => {
          const t = norm(l.text);
          return t && want && (t.startsWith(want.slice(0, 24)) || want.startsWith(t));
        });
        if (hit && !outlineMarks.has(hit)) outlineMarks.set(hit, level);
        else if (!hit) outlineInserts.push({ page: e.page, top: e.top, title: e.title, level });
      }
    }
    const outlineDepth = outlineMarks.size ? Math.max(...outlineMarks.values()) : 0;

    // ---- heading levels from font sizes ---------------------------------------------------------------------------
    const headingSizes = [...sizeChars.keys()].filter((s) => s >= bodySize * 1.18).sort((a, b) => b - a);
    const sizeLevel = (s) => {
      const i = headingSizes.findIndex((h) => Math.abs(h - s) < 0.6);
      return i < 0 ? 0 : Math.min(6, outlineDepth + 1 + Math.min(i, 3));
    };

    // ---- walk every page: lines + pictures in reading order -> blocks ---------------------------------------------
    const blocks = [];
    let para = null; // { lines: [] }

    // ---- columns ------------------------------------------------------------------------------------------------
    // Positions are measured from where the writing starts: the left edge for left-to-right lines, the right
    // edge for right-to-left lines. Each page's columns are found from where its body lines start, and every
    // line is then judged against its own column (is it indented? does it stop short of the column's end?).
    const startOf = (l, w) => (l.rtl ? w - l.right : l.left);
    const endOf = (l, w) => (l.rtl ? w - l.left : l.right);
    const isBody = (l) => !drop.has(l) && Math.abs(l.size - bodySize) < 1;
    const pct = (arr, q) => { const s = [...arr].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * q))]; };

    function findColumns(lines, w) {
      const body = lines.filter(isBody).sort((a, b) => startOf(a, w) - startOf(b, w));
      if (body.length < 4) return null;
      const clusters = [];
      for (const l of body) {
        const st = startOf(l, w);
        const c = clusters[clusters.length - 1];
        if (c && st < c.min + bodySize * 3) c.lines.push(l);
        else clusters.push({ min: st, lines: [l] });
      }
      const cols = clusters.filter((c) => c.lines.length >= Math.max(3, body.length * 0.12));
      if (!cols.length) return null;
      return cols.map((c, i) => {
        const next = cols[i + 1];
        // lines that run into the next column are full-width lines, not part of this column
        const own = c.lines.filter((l) => !next || endOf(l, w) < next.min - bodySize * 0.5);
        const starts = (own.length ? own : c.lines).map((l) => startOf(l, w));
        const ends = (own.length ? own : c.lines).map((l) => endOf(l, w));
        return { start: pct(starts, 0.25), end: pct(ends, 0.8) };
      });
    }

    const allBody = pages.flatMap((p) => p.lines.filter(isBody).map((l) => ({ st: startOf(l, p.width), en: endOf(l, p.width) })));
    const docColumn = allBody.length
      ? { start: pct(allBody.map((x) => x.st), 0.25), end: pct(allBody.map((x) => x.en), 0.8) }
      : { start: 0, end: pages[0] ? pages[0].width : 600 };
    const colOf = new Map();
    for (const p of pages) {
      const cols = findColumns(p.lines, p.width) || [docColumn];
      for (const l of p.lines) {
        const st = startOf(l, p.width);
        let col = cols[0];
        for (const c of cols) if (c.start <= st + bodySize) col = c;
        // a line that reaches past its column's end belongs to a full-width block
        if (endOf(l, p.width) > col.end + bodySize * 2) col = { start: col.start, end: Math.max(...cols.map((c) => c.end)) };
        colOf.set(l, { start: col.start, end: col.end, w: p.width, col: col.start });
      }
      // A photographed or curved page is not straight: its lines drift left or right down the page, so one
      // margin for the whole page makes top lines look indented (or short). Scanned lines are measured against
      // their neighbours in the same column instead: the margin is where the nearby lines start and end.
      const body = p.lines.filter((l) => l.ocr && !drop.has(l) && Math.abs(l.size - bodySize) < bodySize * 0.2); // (OCR sizes are loose)
      body.forEach((l, i) => {
        const c = colOf.get(l);
        const near = body.slice(Math.max(0, i - 5), i + 6).filter((x) => colOf.get(x).col === c.col);
        if (near.length < 4) return;
        const st = Math.min(...near.map((x) => startOf(x, p.width)));
        const en = pct(near.map((x) => endOf(x, p.width)), 0.75); // (lines that end early are paragraph ends; a stray line can run long)
        c.local = { start: Math.abs(st - c.start) < bodySize * 3 ? st : c.start, end: Math.abs(en - c.end) < bodySize * 3 ? en : c.end };
      });
      for (const l of body) { const c = colOf.get(l); if (c.local) Object.assign(c, c.local); }
    }
    const geo = (l) => {
      const c = colOf.get(l);
      return { start: startOf(l, c.w), end: endOf(l, c.w), colStart: c.start, colEnd: c.end };
    };
    const isCentered = (l) => {
      const g = geo(l);
      return Math.abs((g.start + g.end) / 2 - (g.colStart + g.colEnd) / 2) < bodySize * 1.2 &&
        g.end - g.start < (g.colEnd - g.colStart) * 0.8 && g.start > g.colStart + bodySize;
    };

    const flush = () => { if (para) { blocks.push(finishParagraph(para)); para = null; } };

    // a real word (בינך, שתוך), or one OCR had no doubt about
    const surelyRead = (l, word) => (o.lexicon && o.lexicon.has(word.replace(/[^\u05D0-\u05EA]/g, ''))) || (l.wconf && l.wconf[l.wconf.length - 1] >= 85);

    function finishParagraph(pr) {
      const runs = [];
      pr.lines.forEach((l, i) => {
        const lr = l.runs.map((r) => Object.assign({}, r));
        if (i > 0) {
          const prev = runs[runs.length - 1];
          const first = lr[0];
          const lastWord = prev ? (prev.text.match(/(\S+)$/) || ['', ''])[1] : '';
          const startsHebrew = /^[\u05D0-\u05EA]/.test(first.text);
          if (o.joinHyphens && prev && startsHebrew && /[\u05D0-\u05EA][\u05BE\-\u2010]$/.test(prev.text)) {
            // Hebrew words joined by a maqaf (בית־הספר) split at the line end: keep the maqaf, no space
            prev.text = `${prev.text.slice(0, -1)}\u05BE`;
          } else if (o.joinHyphens && prev && startsHebrew && (pr.lines[i - 1].ocr || pr.lines[i - 1].ocrish) &&
              /[\u05D0-\u05EA]{2,}[ךד7]$/.test(lastWord) && (wordFreq.get(fixFinals(lastWord.slice(0, -1))) || 0) >= 2 && (wordFreq.get(lastWord) || 0) <= 1 && !surelyRead(pr.lines[i - 1], lastWord)) {
            // OCR read a line-end maqaf as ך, ד or 7 (מכסה־ -> מכסהך, גס־ -> גסד): the word without it is a word of the book
            prev.text = `${prev.text.slice(0, -1)}\u05BE`;
          } else if (o.joinHyphens && prev && startsHebrew && (pr.lines[i - 1].ocr || pr.lines[i - 1].ocrish) && /[\u05D0-\u05EA]["״]$/.test(prev.text) &&
              (runs.map((r) => r.text).join('').slice(0, -1).replace(/[\u05D0-\u05EA]["״][\u05D0-\u05EA]/g, '').match(/["“”״]/g) || []).length % 2 === 0) {
            // a line-end maqaf read as a quote mark (דבר־ -> דבר"): a quote there could only open, with nothing after it
            prev.text = `${prev.text.slice(0, -1)}\u05BE`;
          } else if (o.joinHyphens && prev && /\p{L}[-\u2010\u00AD]$/u.test(prev.text) && /^\p{Ll}/u.test(first.text)) {
            prev.text = prev.text.slice(0, -1); // re-join a word the PDF split at the line end
          } else if (prev && !/[\s­]$/.test(prev.text) && !/^\s/.test(first.text)) {
            prev.text += ' ';
          }
          if (prev && prev.text.endsWith('­')) prev.text = prev.text.slice(0, -1);
        }
        for (const r of lr) {
          const last = runs[runs.length - 1];
          if (last && last.b === r.b && last.i === r.i && last.m === r.m && last.sup === r.sup && last.sub === r.sub) last.text += r.text;
          else runs.push(r);
        }
      });
      const text = runs.map((r) => r.text).join('');
      const first = pr.lines[0];
      const rtl = pr.lines.filter((l) => l.rtl).length > pr.lines.length / 2;
      let level = pr.outlineLevel || 0;
      if (!level && o.detectHeadings && text.length < 220) {
        level = sizeLevel(first.size);
        // OCR'd photos vary in size from line to line: a bigger OCR'd line is a heading only if it also looks like
        // a title (centred, short, no dialogue or sentence punctuation)
        if (level && first.ocr && (!looksLikeTitle(text) || (first.size < bodySize * 1.5 && !CHAPTER_WORD.test(text) && !(pr.lines.every(isCentered) && pr.apart)))) level = 0;
        // a long line that ends like a sentence is text, however big OCR measured it
        if (level && text.length > 40 && /[.,;:]["”״']?$/.test(text)) level = 0;
        // OCR sizes vary ~15% from line to line: an OCR'd line only a little bigger than the text is a heading
        // only if it also stands on its own as a short line (noise inside a paragraph does not)
        if (level && first.ocr && first.size < bodySize * 1.3 && !(pr.standalone && pr.lines.length <= 2 && text.length < 90)) level = 0;
        // a short centred line standing on its own that starts like a chapter title (OCR got its size wrong)
        if (!level && first.ocr && pr.lines.length === 1 && text.length < 70 && pr.standalone && pr.lines.every(isCentered) &&
            CHAPTER_WORD.test(text) && !/[.,;]["”״']?$/.test(text)) {
          level = Math.max(1, outlineDepth + 1);
        }
        // the title line right after a chapter heading ("פרק 3", a picture, then "ההזמנה")
        if (!level && first.ocr && pr.lines.length === 1 && text.length < 50 && pr.standalone && pr.lines.every(isCentered) &&
            looksLikeTitle(text)) {
          const prev = [...blocks].reverse().find((b) => b.type !== 'img');
          if (prev && prev.type === 'h' && prev.page >= pr.page - 1 && CHAPTER_WORD.test(prev.text)) level = prev.level;
        }
        // a short OCR'd line with space above and below, a little bigger than the text, not ending like a sentence
        if (!level && first.ocr && pr.lines.length === 1 && text.length < 70 && pr.apart && first.size >= bodySize * 1.08 &&
            looksLikeTitle(text)) {
          level = Math.min(4, Math.max(2, outlineDepth + headingSizes.length + 1));
        }
        // a short, all-bold line standing on its own, at body size or bigger
        if (!level && pr.lines.length <= 2 && text.length < 90 && first.size >= bodySize - 0.3 &&
            runs.every((r) => r.b || !r.text.trim()) && !/[.,;]$/.test(text) && pr.standalone) {
          level = Math.min(4, Math.max(2, outlineDepth + headingSizes.length + 1));
        }
      }
      // a chapter's title line ("פרק 5", a picture, "סוכריות...") is one heading with its number, whatever size
      // OCR measured: give it the level of the "פרק" line, as the other chapters' titles get
      if (level && first.ocr && pr.lines.length === 1 && text.length < 50 && !CHAPTER_WORD.test(text) && looksLikeTitle(text)) {
        const prev = [...blocks].reverse().find((b) => b.type !== 'img');
        if (prev && prev.type === 'h' && prev.page >= pr.page - 1 && CHAPTER_WORD.test(prev.text) && prev.level < level) level = prev.level;
      }
      // OCR: a heading never interrupts a sentence that the text before it has not finished
      if (level && first.ocr && !pr.outlineLevel && !CHAPTER_WORD.test(text) && first.size < bodySize * 1.5) {
        const prev = [...blocks].reverse().find((b) => b.type !== 'img');
        if (prev && prev.type === 'p' && prev.page >= pr.page - 1 && !SENTENCE_END.test(prev.text.trim()) && !/[-–—]$/.test(prev.text.trim())) level = 0;
      }
      const centered = pr.lines.length <= 3 && pr.lines.every(isCentered);
      if (level) return { type: 'h', level, runs: runs.map((r) => Object.assign(r, { b: false })), text, rtl, centered, size: first.size, fromOutline: !!pr.outlineLevel, page: pr.page };
      return { type: 'p', runs, text, rtl, centered, size: first.size / bodySize, page: pr.page, ocr: !!(first.ocr || first.ocrish) };
    }

    pages.forEach((p, pi) => {
      const items = [];
      for (const l of p.lines) if (!drop.has(l)) items.push({ kind: 'line', l, top: l.top });
      if (o.keepImages) for (const im of p.images) items.push({ kind: 'img', im, top: im.top });
      for (const ins of outlineInserts.filter((x) => x.page === pi)) items.push({ kind: 'outline', ins, top: ins.top - 0.5 });
      // Lines keep their stream order (it follows columns); pictures and missing bookmarks are slotted in
      // before the first line that sits below them.
      const lineItems = items.filter((x) => x.kind === 'line');
      const extras = items.filter((x) => x.kind !== 'line').sort((a, b) => a.top - b.top);
      const ordered = [];
      let ei = 0;
      for (const li of lineItems) {
        while (ei < extras.length && extras[ei].top <= li.top) ordered.push(extras[ei++]);
        ordered.push(li);
      }
      while (ei < extras.length) ordered.push(extras[ei++]);

      let prevLine = null;
      for (const it of ordered) {
        if (it.kind === 'img') {
          flush();
          blocks.push({ type: 'img', src: it.im.src, width: it.im.width, height: it.im.height, fullPage: !!it.im.fullPage, page: pi });
          prevLine = null;
          continue;
        }
        if (it.kind === 'outline') {
          flush();
          blocks.push({ type: 'h', level: it.ins.level, runs: [{ text: it.ins.title }], text: it.ins.title, fromOutline: true, page: pi });
          prevLine = null;
          continue;
        }
        const l = it.l;
        const a = para && para.lines[para.lines.length - 1];
        let brk = !para || outlineMarks.has(l) || para.outlineLevel;
        if (!brk) {
          const samePage = !!prevLine && prevLine === a; // (a paragraph can start on the page before)
          // OCR measures sizes loosely (±15%), so only a clear change counts there
          const sizeChange = Math.abs(l.size - a.size) > Math.max(0.6, a.size * (l.ocr && a.ocr ? 0.25 : 0.12));
          const styleChange = (a.runs.every((r) => r.b) !== l.runs.every((r) => r.b)) && (l.text.length < 120 || a.text.length < 120);
          const gap = samePage ? (l.base - a.base) / (l.ocr && a.ocr ? Math.max(a.size, l.size) : a.size) : lineGap;
          const bigGap = samePage && (gap > lineGap * 1.45 || gap < -0.5);
          const wentUp = samePage && l.base < a.base - a.size * 0.5; // new column
          const gl = geo(l);
          const ga = geo(a);
          const indent = gl.start > gl.colStart + bodySize * (l.ocr ? 0.85 : 0.9); // (a scan measures it less exactly)
          // The previous line ended early on purpose only if the next line's first word would have fitted in
          // the space left (otherwise it is just ragged-right text wrapping).
          const room = ga.colEnd - ga.end;
          const firstWord = (l.text.match(/^\S+/) || [''])[0];
          const wordWidth = (firstWord.length * 0.55 + 0.4) * l.size;
          const prevShort = room > bodySize * 2.5 && (room > wordWidth || room > (ga.colEnd - ga.colStart) * 0.4);
          const centered = isCentered(l);
          // OCR can misjudge one line's size; a full line followed at the usual spacing is still the same paragraph
          // and a sentence that runs on past the line end (no full stop, no short line) goes on in the same paragraph
          const realSizeChange = sizeChange && (!(l.ocr && a.ocr) || ((prevShort || gap > lineGap * 1.2 || (l.text.length < 40 && !SENTENCE_END.test(l.text)) || a.text.length < 40) &&
            (prevShort || a.text.length < 40 || SENTENCE_END.test(a.text) || /[\-–—]$/.test(a.text))));
          brk = realSizeChange || styleChange || (bigGap && !wentUp) ||
            // a list item; a line that only starts with a dash after a full line goes on with the sentence
            (BULLET.test(l.text) && !(/^[–—-]\s/.test(l.text) && !prevShort && !SENTENCE_END.test(a.text))) ||
            // a first-line indent starts a paragraph
            (indent && !centered && (SENTENCE_END.test(a.text) || prevShort)) ||
            // the previous line stopped well before the right edge: end of a paragraph (or a short verse line)
            prevShort ||
            // "פרק 14" alone at the top of a page opens a chapter, even after a sentence the page before left open
            (l.ocr && !samePage && centered && CHAPTER_WORD.test(l.text.trim()) && l.text.trim().split(/\s+/).length <= 2 && l.text.trim().length <= 12);
        }
        if (brk) {
          flush();
          const nextIdx = ordered.indexOf(it) + 1;
          const next = ordered[nextIdx];
          const gapBefore = prevLine ? (l.base - prevLine.base) / prevLine.size : 99;
          const gapAfter = next && next.kind === 'line' ? (next.l.base - l.base) / l.size : 99;
          para = { lines: [l], page: pi, outlineLevel: outlineMarks.get(l) || 0, standalone: gapBefore > lineGap * 1.3 || gapAfter > lineGap * 1.3, apart: gapBefore > lineGap * 1.3 && gapAfter > lineGap * 1.3 };
        } else {
          para.lines.push(l);
        }
        prevLine = l;
      }
    });
    flush();

    // merge consecutive headings of the same level that are one title broken over lines
    const merged = [];
    for (const b of blocks) {
      const last = merged[merged.length - 1];
      if (b.type === 'h' && last && last.type === 'h' && last.level === b.level && !last.fromOutline && last.text.length + b.text.length < 160 && !b.fromOutline && Math.abs((last.size || 0) - (b.size || 0)) < 0.6) {
        last.runs.push({ text: ' ' }, ...b.runs);
        last.text += ` ${b.text}`;
      } else merged.push(b);
    }

    fixChapterHeadings(merged);
    if (drop.diag) fixTitlesByHeaders(merged, drop.diag.cands.filter((c) => c.zone === 'top' && c.reason && drop.has(c.l)));
    const book = splitChapters(merged, doc, o);
    // no title in the file: a scanned book usually prints it as the running header of every other page
    if (!doc.title && drop.diag && drop.diag.runningTitle) book.title = drop.diag.runningTitle.replace(POINTS, ''); // (plain letters: to search and sort by)
    book.headerDiag = drop.diag || null; // what the header/footer detector saw (diagnostic report)
    return book;
  }

  // ---------------------------------------------------------------------------------------------------------
  // Running headers and footers. A line at the top or bottom edge of a page is dropped when
  //  - it is just a page number, or
  //  - it carries the page number (the number minus the page index is the same on many pages), or
  //  - similar text (fuzzy, so OCR misreadings still match) repeats at that edge on many pages, or on a few pages
  //    while standing apart from the text below/above it (chapter-title headers that change every chapter).
  const NIQQUD = /[֑-ׇ]/g;
  // letters OCR confuses map to one representative, so "הנא" and "הוא" give the same header key
  const LOOKALIKE = { 'נ': 'ו', 'ן': 'ו', 'ז': 'ו', 'י': 'ו', 'ג': 'ו', 'כ': 'ב', 'ך': 'ב', 'ר': 'ד', 'ת': 'ח', 'ה': 'ח', 'ם': 'ס', 'פ': 'ס', 'ף': 'ס', 'ט': 'מ', 'ץ': 'צ', 'ע': 'צ' };
  const headerKey = (t) => t.replace(NIQQUD, '').toLowerCase().replace(/[^\p{L}]/gu, '').replace(/./g, (c) => LOOKALIKE[c] || c);

  function similarity(a, b) {
    if (a === b) return 1;
    if (!a.length || !b.length) return 0;
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
    return 1 - prev[b.length] / Math.max(a.length, b.length);
  }

  function findHeadersFooters(pages) {
    const drop = new Set();
    const why = new Map(); // line -> reason (for the diagnostic report)
    const sizeChars = new Map();
    for (const p of pages) for (const l of p.lines) { const k = Math.round(l.size * 2) / 2; sizeChars.set(k, (sizeChars.get(k) || 0) + l.text.length); }
    const bodySize = sizeChars.size ? [...sizeChars.entries()].sort((a, b) => b[1] - a[1])[0][0] : 11;
    const isNoise = (l) => (l.text.match(/[\p{L}\p{N}]/gu) || []).length < 2 && !/\d/.test(l.text);
    const cands = [];
    pages.forEach((p, pi) => {
      const ls = [...p.lines].sort((a, b) => a.top - b.top);
      if (!ls.length) return;
      // the page's own line spacing: a paragraph's last word at the bottom of a page stands no further than that
      const median = (a) => (a.length >= 8 ? a.sort((x, y) => x - y)[a.length >> 1] : 0);
      const usual = median(ls.slice(1).map((l, i) => l.top - ls[i].bottom));
      const step = median(ls.slice(1).map((l, i) => l.top - ls[i].top)); // (top to top: letters below the line do not count)
      const add = (l, zone, neighbour) => {
        const gap = neighbour ? (zone === 'top' ? neighbour.top - l.bottom : l.top - neighbour.bottom) : 99;
        cands.push({
          l, pi, zone, key: headerKey(l.text).slice(0, 48),
          nums: (l.text.match(/\d{1,4}/g) || []).map(Number),
          short: l.text.length < 90,
          small: l.size <= bodySize * 1.1,
          apart: gap > Math.max(Math.min(l.size, neighbour ? neighbour.size : l.size) * 0.9, usual * 1.4) &&
            (zone === 'top' || !neighbour || l.top - neighbour.top > step * 1.3),
        });
      };
      // rows: lines that share a vertical band (a header is often read as several pieces: number, slash, title)
      const rows = [];
      for (const l of ls) {
        const r = rows[rows.length - 1];
        if (r && l.top < r.bottom - Math.min(l.bottom - l.top, r.bottom - r.top) * 0.4) { r.lines.push(l); r.bottom = Math.max(r.bottom, l.bottom); } else rows.push({ top: l.top, bottom: l.bottom, lines: [l] });
      }
      // specks at the page edges (a mark read as ' or |) are dropped and do not count as a row
      const edge = (r) => r.top < p.height * 0.18 || r.bottom > p.height * 0.82;
      const real = rows.filter((r) => {
        if (edge(r) && r.lines.every(isNoise)) { for (const l of r.lines) { drop.add(l); why.set(l, 'speck at the page edge'); } return false; }
        return true;
      });
      for (let i = 0; i < Math.min(2, real.length); i++) {
        if (real[i].top < p.height * 0.18) for (const l of real[i].lines) add(l, 'top', real[i + 1] && real[i + 1].lines[0]);
      }
      for (let i = real.length - 1; i >= Math.max(0, real.length - 2); i--) {
        if (real[i].bottom > p.height * 0.82) for (const l of real[i].lines) add(l, 'bottom', real[i - 1] && real[i - 1].lines[0]);
      }
    });

    // page numbers: printed number minus page index is constant across the book
    const offsets = new Map();
    for (const c of cands) for (const n of new Set(c.nums)) { const k = n - (c.pi + 1); offsets.set(k, (offsets.get(k) || 0) + 1); }
    const best = [...offsets.entries()].sort((a, b) => b[1] - a[1])[0];
    // OCR misreads many page numbers, so a tenth of the pages agreeing is enough evidence
    const numbered = best && best[1] >= Math.max(3, pages.length * 0.1) ? best[0] : null;

    // fuzzy clusters of header/footer text, per edge (cheap checks first: exact key, length, shared letter pairs)
    const clusters = [];
    const exact = new Map();
    const pairs = (k) => { const set = new Set(); for (let i = 0; i + 1 < k.length; i++) set.add(k.slice(i, i + 2)); return set; };
    for (const c of cands) {
      if (c.key.length < 2) continue;
      let cl = exact.get(`${c.zone}|${c.key}`);
      if (!cl) {
        const cp = pairs(c.key);
        cl = clusters.find((x) => {
          if (x.zone !== c.zone || Math.abs(x.key.length - c.key.length) > Math.max(2, x.key.length * 0.3)) return false;
          let shared = 0;
          for (const pr of cp) if (x.pairs.has(pr)) shared++;
          if (shared < Math.min(cp.size, x.pairs.size) * 0.4) return false;
          return similarity(x.key, c.key) >= 0.75;
        });
        if (!cl) { cl = { zone: c.zone, key: c.key, pairs: cp, pages: new Set(), sample: c.l.text, variants: new Map() }; clusters.push(cl); }
        exact.set(`${c.zone}|${c.key}`, cl);
      }
      cl.pages.add(c.pi);
      cl.variants.set(c.key, (cl.variants.get(c.key) || 0) + 1);
      c.cluster = cl;
    }
    const many = Math.max(3, pages.length * 0.25);
    // "Title / 47": a scanned book's header with a slash between the title and the page number. When OCR
    // misreads the number and garbles the title, it matches nothing else, but the slash gives it away.
    const slashy = (c) => c.short && c.l.text.length < 50 && /\S\s*[/|]\s*\S|^\s*[/|]|[/|]\s*$/.test(c.l.text);
    const slashHeaders = cands.filter((c) => c.zone === 'top' && slashy(c)).length >= Math.max(3, pages.length * 0.05);
    // "פרק 3", "Chapter 4": a chapter opening, not a running header, however often the word repeats
    const chapterOpening = (c) => CHAPTER_WORD.test(c.l.text.trim()) && c.l.text.trim().split(/\s+/).length <= 3 && !/[/|]/.test(c.l.text);
    for (const c of cands) {
      const reps = c.cluster ? c.cluster.pages.size : 0;
      let reason = null;
      if (PAGE_NUMBER.test(c.l.text)) reason = 'page number';
      else if (numbered !== null && c.short && c.nums.some((n) => n - (c.pi + 1) === numbered)) reason = 'carries the page number';
      else if (numbered !== null && c.short && c.small && c.apart && c.nums.length > 0 && !CHAPTER_WORD.test(c.l.text.trim())) reason = 'short line with a (misread) page number';
      else if (pages.length >= 3 && reps >= many && !chapterOpening(c)) reason = `repeats on ${reps} pages`;
      else if (reps >= 3 && c.short && c.apart && !chapterOpening(c)) reason = `repeats on ${reps} pages, apart from the text`;
      else if (slashHeaders && c.zone === 'top' && slashy(c)) reason = 'title / page number at the top of the page';
      if (reason) { drop.add(c.l); why.set(c.l, reason); }
      c.reason = reason;
      c.reps = reps;
    }
    // the book's title: the top header found on the most pages (its most common spelling), without the number
    let runningTitle = '';
    const topCl = clusters.filter((x) => x.zone === 'top' && x.pages.size >= Math.max(3, pages.length * 0.1)).sort((a, b) => b.pages.size - a.pages.size)[0];
    if (topCl) {
      const key = [...topCl.variants.entries()].sort((a, b) => b[1] - a[1])[0][0];
      const c = cands.find((x) => x.cluster === topCl && x.key === key);
      runningTitle = c ? c.l.text.replace(/[^\p{L}\p{M}\s'׳\-־:,]+/gu, ' ').replace(/\s+/g, ' ').replace(/^[^\p{L}]+|[^\p{L}'׳]+$/gu, '').trim() : '';
      if (runningTitle.length < 3 || !/\p{L}{2}/u.test(runningTitle)) runningTitle = '';
    }
    drop.diag = {
      runningTitle,
      numbered, numberedVotes: best ? best[1] : 0, bodySize,
      clusters: clusters.filter((x) => x.pages.size >= 2).sort((a, b) => b.pages.size - a.pages.size).slice(0, 12)
        .map((x) => ({ zone: x.zone, pages: x.pages.size, sample: x.sample })),
      why, cands,
    };
    return drop;
  }


  // ---------------------------------------------------------------------------------------------------------
  // OCR measures text size from line heights, which drift from page to page on a poor scan. Scale each OCR'd
  // page so its body text has the book's body size; real headings stay bigger than the text of their page.
  function normalizeOcrSizes(pages) {
    const bodyOf = (lines) => {
      const m = new Map();
      for (const l of lines) { const k = Math.round(l.size * 2) / 2; m.set(k, (m.get(k) || 0) + l.text.length); }
      return m.size ? [...m.entries()].sort((a, b) => b[1] - a[1])[0][0] : 0;
    };
    // pages with little text (title pages, chapter openings with a few lines) have no reliable body size
    const ocrPages = pages.filter((p) => p.ocr && p.lines.length >= 8 && p.lines.reduce((n, l) => n + l.text.length, 0) >= 300);
    for (const p of pages) for (const l of p.lines) if (l.sizeOriginal !== undefined) l.size = l.sizeOriginal;
    for (const p of ocrPages) for (const l of p.lines) { if (l.sizeOriginal === undefined) l.sizeOriginal = l.size; l.size = l.sizeOriginal; }
    if (ocrPages.length < 2) return;
    const bodies = ocrPages.map((p) => bodyOf(p.lines)).filter(Boolean).sort((a, b) => a - b);
    const book = bodies[Math.floor(bodies.length / 2)];
    for (const p of ocrPages) {
      const pb = bodyOf(p.lines);
      if (!pb || !book) continue;
      const f = book / pb;
      if (Math.abs(f - 1) < 0.02) continue;
      for (const l of p.lines) l.size = Math.round(l.sizeOriginal * f * 2) / 2;
    }
  }

  // ---------------------------------------------------------------------------------------------------------
  // Book dictionary for OCR text. OCR confuses look-alike letters (ו/נ, ב/כ, ח/ת, ד/ר...) at random places, while
  // the correct spelling of a word appears many more times in the same book. A rarely seen word that becomes a
  // much more frequent word of the book by fixing one look-alike letter is corrected. Words that are common in
  // both spellings (אחד/אחר) are left alone, and confident readings need much stronger evidence.
  const HEB_PAIRS = ['ונ', 'וז', 'וי', 'ור', 'ון', 'וד', 'בכ', 'דר', 'חת', 'חה', 'הת', 'נג', 'זנ', 'סם', 'ספ', 'סט', 'טמ', 'עצ', 'כנ'];
  const LAT_PAIRS = [['rn', 'm'], ['cl', 'd'], ['vv', 'w'], ['li', 'h'], ['l', 'i'], ['e', 'c'], ['l', '1'], ['o', '0'], ['u', 'n'], ['h', 'b']];
  const FINAL = { 'כ': 'ך', 'מ': 'ם', 'נ': 'ן', 'פ': 'ף', 'צ': 'ץ' };
  const UNFINAL = { 'ך': 'כ', 'ם': 'מ', 'ן': 'נ', 'ף': 'פ', 'ץ': 'צ' };
  const HEB_SWAP = new Map();
  for (const [a, b] of HEB_PAIRS) {
    if (!HEB_SWAP.has(a)) HEB_SWAP.set(a, new Set());
    if (!HEB_SWAP.has(b)) HEB_SWAP.set(b, new Set());
    HEB_SWAP.get(a).add(b);
    HEB_SWAP.get(b).add(a);
  }
  const fixFinals = (w) => w.replace(/[ךםןףץ](?=.)/g, (c) => UNFINAL[c]).replace(/[כמנפצ]$/, (c) => FINAL[c]);
  const splitToken = (t) => { const m = t.match(/^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}]*)$/su); return m ? [m[1], m[2], m[3]] : ['', t, '']; };

  function variants(w) {
    const out = new Set();
    if (/[א-ת]/.test(w)) {
      const base = w.replace(/[ךםןףץ]/g, (c) => UNFINAL[c]);
      for (let i = 0; i < base.length; i++) {
        for (const r of HEB_SWAP.get(base[i]) || []) out.add(fixFinals(base.slice(0, i) + r + base.slice(i + 1)));
      }
      // a quote mark read as extra י/ו in front of a word (״ -> יי), or a doubled letter (הווא)
      for (let i = 0; i + 1 < base.length; i++) if (base[i] === base[i + 1]) out.add(fixFinals(base.slice(0, i) + base.slice(i + 1)));
    } else if (/^[a-z0-9]+$/i.test(w)) {
      const lw = w.toLowerCase();
      for (const [a, b] of LAT_PAIRS) {
        for (const [x, y] of [[a, b], [b, a]]) {
          for (let i = lw.indexOf(x); i >= 0; i = lw.indexOf(x, i + 1)) out.add(lw.slice(0, i) + y + lw.slice(i + x.length));
        }
      }
    }
    out.delete(w);
    return out;
  }

  function correctOcr(pages, enabled, useContext, lexicon) {
    const lines = pages.flatMap((p) => p.lines);
    const fixable = (l) => l.ocr || l.ocrish;
    for (const l of lines) {
      if (!fixable(l)) continue;
      if (l.ocrOriginal === undefined) l.ocrOriginal = l.text;
      if (!l.runsOriginal) l.runsOriginal = l.runs;
      // start from what OCR read (or what the context model made of it), so switching options off restores it
      const start = useContext && l.lmText ? l.lmText : l.ocrOriginal;
      if (l.text !== start || l.runs !== l.runsOriginal) {
        l.text = start;
        l.runs = start === l.ocrOriginal ? l.runsOriginal : [Object.assign({}, l.runsOriginal[0], { text: start })];
      }
    }
    if (!enabled) return;
    const keyOf = (w) => { const k = w.replace(NIQQUD, ''); return /[a-z]/i.test(k) && !/[א-ת]/.test(k) ? k.toLowerCase() : k; };
    const freq = new Map();
    const pointed = new Map(); // times a word was read with niqqud
    const trusted = new Set(); // read with high confidence at least once (or from a real text layer): a real word
    for (const l of lines) {
      l.text.split(/\s+/).forEach((t, i) => {
        const k = keyOf(splitToken(t)[1]);
        if (k.length < 2) return;
        freq.set(k, (freq.get(k) || 0) + 1);
        if (/[\u05B0-\u05BC]/.test(t)) pointed.set(k, (pointed.get(k) || 0) + 1);
        if (!fixable(l) || (l.wconf && l.wconf[i] >= 92)) trusted.add(k);
      });
    }
    const fixes = new Map();
    // words of the book with one letter removed -> the words (to find a word OCR dropped a letter from)
    const byDeletion = new Map();
    for (const [w, c] of freq) {
      if (c < 8 || w.length < 4 || !/[\u05D0-\u05EA]/.test(w)) continue;
      for (let j = 0; j < w.length; j++) {
        const d = fixFinals(w.slice(0, j) + w.slice(j + 1));
        if (!byDeletion.has(d)) byDeletion.set(d, new Set());
        byDeletion.get(d).add(w);
      }
    }
    const insertions = (w) => byDeletion.get(w) || [];
    // A real word: in the word list (`lexicon`, a Set), or such a word or a common word of the book (a name) after
    // prefixes. A rare real word (הבקעה, בחייך, סביבה) is not a misreading of the common word it resembles.
    const isReal = (k) => {
      if (lexicon && lexicon.has(k)) return true;
      for (let c = 1; c <= 4 && k.length - c >= 3; c++) {
        if (NAME_PREFIX.test(k.slice(0, c)) && ((lexicon && lexicon.has(k.slice(c))) || (freq.get(k.slice(c)) || 0) >= 8)) return true;
      }
      return false;
    };
    for (const l of lines) {
      if (!fixable(l)) continue;
      const tokens = l.text.split(' ');
      let changed = false;
      tokens.forEach((t, i) => {
        const [pre, word, post] = splitToken(t);
        const k = keyOf(word);
        if (k.length < 2 || trusted.has(k)) return;
        // a line's last word ending in ך/ד/7 may be a maqaf OCR misread: leave it to the line-end join
        if (i === tokens.length - 1 && /[\u05D0-\u05EA]{2,}[ךד7]$/.test(k) && (freq.get(fixFinals(k.slice(0, -1))) || 0) >= 2) return;
        const fk = freq.get(k) || 0;
        const conf = l.wconf && l.wconf[i] !== undefined ? l.wconf[i] : 70;
        const kind = `${k} ${word !== k} ${conf < 45 ? 0 : conf < 70 ? 1 : conf < 85 ? 2 : 3}`;
        let fix = fixes.get(kind);
        if (fix === undefined) {
          fix = null;
          // near: one look-alike letter; far: two look-alike letters, or one letter missing / extra
          let best = null;
          // (a book points its names, and words it wants read in one way: a pointed word is not a misreading of a word
          // that is hardly ever pointed)
          const foreign = word !== k;
          const real = isReal(k);
          const consider = (v, far) => {
            const c = freq.get(v) || 0;
            if (foreign && (pointed.get(v) || 0) < c * 0.1) return;
            if (real && k.endsWith(v)) return; // (the same word without its prefix)
            if (v.length === k.length + 1 && ((/^[ושהבלמכ]/.test(v) && v.endsWith(k)) || (k.endsWith('י') && v === `${k}ם`))) return; // (nor with one; מוגלגי, מוגלגים)
            const ok = far ? c >= 8 && c >= 10 * fk && k.length >= 4 : c >= 3 && c >= (conf >= 85 ? 10 : 5) * fk;
            if (ok && (!best || c > best.count)) best = { to: v, count: c };
          };
          const near = variants(k);
          for (const v of near) consider(v, false);
          // a real word is replaced only when OCR was unsure of it and one look-alike letter makes it a far more common one
          if (real && best && (conf >= 70 || best.count < 20 * fk || (word !== k && (pointed.get(best.to) || 0) < best.count * 0.1))) best = null;
          // a final ד read as ך (עוך, משרך, דמבלדוך): only toward a word the book uses often
          if (!best && !real && /[\u05D0-\u05EA]{2,}ך$/.test(k)) {
            const v = k.slice(0, -1) + 'ד';
            const c = freq.get(v) || 0;
            if (c >= 10 && c >= 10 * fk) best = { to: v, count: c };
          }
          if (!best && !real && /[\u05D0-\u05EA]/.test(k)) {
            if (k.length >= 5) for (const v1 of near) for (const v2 of variants(v1)) if (v2 !== k) consider(v2, true);
            // An extra letter: one read twice, or any letter of a word OCR was very unsure of. (Mostly the longer word
            // is right, another form of the shorter one: לחדרם, בדרכך. The first letter can be a prefix: לבגמן.)
            if (k.length >= 5) {
              for (let j = /^[ושהבלמכ]/.test(k) ? 1 : 0; j < k.length; j++) if (conf < 45 || k[j] === k[j - 1]) consider(fixFinals(k.slice(0, j) + k.slice(j + 1)), true);
            }
            for (const v of insertions(k)) consider(v, true);
          }
          fix = best;
          fixes.set(kind, fix);
        }
        if (fix && (conf < 90 || (fix.count >= 20 * fk && (pointed.get(fix.to) || 0) >= fix.count * 0.1))) {
          let to = fix.to;
          if (/^[A-Z]/.test(word)) to = to[0].toUpperCase() + to.slice(1);
          tokens[i] = pre + to + post;
          changed = true;
        }
      });
      if (repairPunctuation(tokens, freq, keyOf, isReal, l.wconf)) changed = true;
      if (changed) {
        l.text = tokens.join(' ').replace(/\s+/g, ' ').trim();
        l.runs = [Object.assign({}, l.runs[0], { text: l.text })];
      }
    }
    const heb = lines.filter((l) => fixable(l) && /[\u05D0-\u05EA]/.test(l.text));
    if (!heb.length) return;
    repairWords(heb.map((l) => l.text)).forEach((t, i) => {
      const l = heb[i];
      if (t === l.text) return;
      l.text = t.replace(/\s+/g, ' ').trim();
      l.runs = [Object.assign({}, l.runs[0], { text: l.text })];
    });
  }

  // The last pass over the OCR text of a Hebrew book, on whole words and with the whole book's evidence:
  //  - names. A book points (niqqud) its foreign names, so a word that is often pointed is a name; a rare word that
  //    is a name with one wrong letter is that name, and a shuruk (וּ) read as ג or נ is put back (קראנץ' -> קראוץ');
  //  - a maqaf read as a letter between two words the book joins or uses (כלדכך -> כל-כך);
  //  - a first letter lost together with its vowel sign left behind (ִּגמֶן -> בגמן), and a mark inside a word;
  //  - niqqud: a word OCR points in many different ways is read by guess, and is shown without points; a word that
  //    is mostly pointed one way gets that way everywhere it is pointed;
  //  - spaces before "!" and "?", and "..," for an ellipsis.
  const POINTS = /[\u0591-\u05BD\u05BF-\u05C7]/g; // (niqqud without the maqaf)
  const HEB_WORD = /[\u05D0-\u05EA][\u05D0-\u05EA\u0591-\u05BD\u05BF-\u05C7]*(?:'[\u05D0-\u05EA\u0591-\u05BD\u05BF-\u05C7]*)?/g;
  const NAME_PREFIX = /^(?:ו?(?:כש|לכש|מש|ש)?[הבלמכ]?)$/;

  function repairWords(texts, log) {
    const bare = (w) => w.replace(POINTS, '');
    const note = (kind, a, b) => { if (log) log(kind, a, b); return b; };
    let count; // skeleton -> { n, pointed, forms }
    const pairs = new Map(); // "כל-כך" -> times the book joins the two
    const scan = () => {
      count = new Map();
      for (const t of texts) {
        for (const w of t.match(HEB_WORD) || []) {
          const k = bare(w);
          let e = count.get(k);
          if (!e) count.set(k, e = { n: 0, pointed: 0, forms: new Map() });
          e.n++;
          if (w !== k) { e.pointed++; e.forms.set(w, (e.forms.get(w) || 0) + 1); }
        }
      }
    };
    const n = (k) => (count.get(k) || { n: 0 }).n;
    const core = (w) => w.replace(/[^\u05D0-\u05EA'\-\u05BE]/g, '');
    const isName = (e, share) => e.pointed >= 4 && e.pointed >= e.n * share;
    scan();
    for (const t of texts) for (const m of bare(t).matchAll(/(?<![\u05D0-\u05EA'"])([\u05D0-\u05EA]{2,})[-\u05BE](?=([\u05D0-\u05EA]{2,}))/g)) pairs.set(`${m[1]}-${m[2]}`, (pairs.get(`${m[1]}-${m[2]}`) || 0) + 1);

    // --- marks inside words and lost first letters
    const wild = new Map(); // words of the book by their tail without the first letter
    for (const [k, e] of count) if (e.n >= 8 && k.length >= 4) { const r = k.slice(1); if (!wild.has(r)) wild.set(r, []); wild.get(r).push([k, e.n]); }
    const H = '[\\u05D0-\\u05EA][\\u0591-\\u05BD\\u05BF-\\u05C7]*';
    const P = '[\\u0591-\\u05BD\\u05BF-\\u05C7]';
    const lost = (rest) => { // the one word of the book that ends like this, much more common than any other
      const c = (wild.get(rest) || []).sort((a, b) => b[1] - a[1]);
      return c.length && isName(count.get(c[0][0]), 0.1) && (c.length === 1 || c[0][1] >= 5 * c[1][1]) && c[0][1] >= 5 * n(rest) ? c[0][0] : null;
    };
    const reJunk = new RegExp(`((?:${H})+)([\\]\\[;%&=0-9]{1,2})(${P}*)((?:${H})+)`, 'g');
    const reLost = new RegExp(`(?<![\\u05D0-\\u05EA\\u0591-\\u05BD\\u05BF-\\u05C7])(${P}+)((?:${H})+)`, 'g');
    texts = texts.map((t) => t
      .replace(reJunk, (all, a, junk, pts, b) => {
        const A = bare(a);
        const B = bare(b);
        const whole = [A + B].concat([...'אבגדהוזחטיכלמנסעפצקרשת'].map((c) => A + c + B)).map((w) => [w, n(w)]).sort((x, y) => y[1] - x[1])[0];
        const name = NAME_PREFIX.test(A) ? lost(B) : null;
        if (name) return note('mark', all, A + name);
        if (whole[1] >= 2) return note('mark', all, whole[0]);
        return NAME_PREFIX.test(A) && n(B) >= 3 ? note('mark', all, A + b) : all;
      })
      .replace(reLost, (all, pts, rest) => note('lost', all, lost(bare(rest)) || rest))
      .replace(new RegExp(`(^|[^\\u05D0-\\u05EA\\u0591-\\u05BD\\u05BF-\\u05C7])${P}+`, 'g'), '$1'));
    scan();

    // --- names
    const names = [];
    for (const [k, e] of count) if (e.n >= 10 && k.replace(/'/g, '').length >= 5 && isName(e, 0.25) &&
      !/(?:ים|ות)$/.test(k) && ![1, 2, 3].some((c) => NAME_PREFIX.test(k.slice(0, c)) && k.length - c >= 4 && n(k.slice(c)) >= 1)) names.push(k); // (not a common noun, nor a name with a prefix)
    const near = (a, b, max) => { // edit distance, up to max
      if (Math.abs(a.length - b.length) > max) return max + 1;
      let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
      for (let i = 1; i <= a.length; i++) {
        const row = [i];
        for (let j = 1; j <= b.length; j++) row.push(Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
        prev = row;
      }
      return prev[b.length];
    };
    const fixes = new Map();
    for (const [k, e] of count) {
      if (k.length < 4) continue;
      if (/'$/.test(k) && n(k.slice(0, -1)) >= 10) continue; // (a name and a closing quote mark)
      let best = null;
      // a shuruk read as ג or נ
      for (let i = 1; i < k.length - 1; i++) {
        if (k[i] !== 'ג' && k[i] !== 'נ') continue;
        const v = `${k.slice(0, i)}ו${k.slice(i + 1)}`;
        for (let c = 0; c <= 3; c++) {
          if (!NAME_PREFIX.test(k.slice(0, c)) || i <= c) continue;
          const x = count.get(v.slice(c));
          if (x && v.slice(c).length >= 4 && x.n >= 10 && isName(x, /'/.test(k) ? 0.1 : 0.2) && x.n > n(k.slice(c)) && e.n < x.n &&
            (x.n >= 50 || k.length - c > 4 || e.pointed) && (!best || x.n > best[1])) best = [v, x.n, 'shuruk'];
        }
      }
      // only foreign names end in a plain פ (סנייפ): the word read with ם there is the name
      if (!best && /[םף]$/.test(k)) {
        const v = `${k.slice(0, -1)}פ`;
        for (let c = 0; c <= 3; c++) if (!best && NAME_PREFIX.test(k.slice(0, c)) && k.length - c >= 4 && n(v.slice(c)) >= 20 && n(v.slice(c)) >= 8 * e.n) best = [v, n(v.slice(c)), 'final'];
      }
      // one wrong, missing or extra letter in a name (two in a long name)
      // (a common word is seldom pointed: a word without points must be closer to the name to be a misreading of it)
      const known = [1, 2, 3].some((c) => NAME_PREFIX.test(k.slice(0, c)) && n(k.slice(c)) >= 2);
      if (!best && e.n <= 3 && !known) {
        for (const name of names) {
          const x = n(name);
          if (e.n * 10 > x) continue;
          for (let c = 0; c <= 3 && c < k.length - 3; c++) {
            if (!NAME_PREFIX.test(k.slice(0, c))) continue;
            const w = k.slice(c);
            const max = name.length >= 7 && e.pointed ? 2 : e.pointed || name.length >= 7 ? 1 : 0;
            // a longer word that only adds an ending or a beginning to the name is another form of it
            if (w.includes(name) || (w.length < name.length - 1)) continue;
            // (nor is the name with another prefix: בקואפל, הקואפל)
            if (/^[ושהבלמכ]/.test(name) && (w === name.slice(1) || (w.slice(1) === name.slice(1) && /^[ושהבלמכ]/.test(w)))) continue;
            if (name[0] === 'ה' && (w[0] === 'א' || w.includes(`א${name.slice(1, 4)}`))) continue; // (a foreign accent, spelled out: אוגוורטס, ארמיוני)
            const d = near(w, name, max);
            if (d > max || d === 0) continue;
            const score = x / (1 + d * d * 20) / (1 + c);
            if (!best || score > best[1]) best = [k.slice(0, c) + name, score, 'name'];
          }
        }
      }
      if (best) fixes.set(k, best);
    }
    texts = texts.map((t) => t.replace(HEB_WORD, (w) => { const f = fixes.get(bare(w)); return f ? note(f[2], w, f[0]) : w; }));

    // --- a maqaf read as a letter
    scan();
    const joins = new Map();
    const heads = new Map(); // words the book joins to many others (בלתי-, בני-, חסר-)
    for (const q of pairs.keys()) { const h = q.split('-')[0]; heads.set(h, (heads.get(h) || 0) + 1); }
    for (const [k, e] of count) {
      if (k.length < 5) continue;
      let best = null;
      for (let i = 2; i < k.length - 2; i++) {
        if (!/[דךרןץיז]/.test(k[i])) continue;
        const a = k.slice(0, i);
        const b = k.slice(i + 1);
        const joined = pairs.get(`${a}-${b}`) || 0;
        if (joined >= 2 && joined * 3 >= e.n && (!best || joined * 100 > best[1])) best = [`${a}-${b}`, joined * 100];
        else if (/[דך]/.test(k[i]) && e.n <= 1 && a.length >= 3 && b.length >= 3 && heads.get(a) >= 3 && n(b) >= 1 && (!best || 50 > best[1])) best = [`${a}-${b}`, 50];
        else if (/[דך]/.test(k[i]) && e.n <= 1 && a.length >= 2 && b.length >= 3 && n(a) >= 5 && n(b) >= 5 && a.length + b.length >= 6 && (!best || Math.min(n(a), n(b)) > best[1])) best = [`${a}-${b}`, Math.min(n(a), n(b))];
      }
      if (best) joins.set(k, best[0]);
    }
    texts = texts.map((t) => t.replace(HEB_WORD, (w) => { const f = joins.get(bare(w)); return f ? note('maqaf', w, f) : w; }));

    // a geresh read as a hyphen (ג-יני, הג-ינס)
    texts = texts.map((t) => t.replace(/(?<![\u05D0-\u05EA'-])([\u05D0-\u05EA]{0,3}[גזצת])[-\u05BE]([\u05D0-\u05EA]{2,})/g, (all, a, b) => (n(`${a}'${b}`) + n(`${a.slice(-1)}'${b}`) > (pairs.get(`${a}-${b}`) || 0) && a.length <= 3 ? note('geresh', all, `${a}'${b}`) : all)));

    // --- a lost first letter without a trace: the book has the longer word next to the same neighbour many times
    // ("ביע האש" among many "גביע האש")
    scan();
    const next = new Map();
    const bigram = (a, b) => next.get(`${a} ${b}`) || 0;
    for (const t of texts) { const ws = bare(t).split(/\s+/); for (let i = 0; i + 1 < ws.length; i++) { const q = `${core(ws[i])} ${core(ws[i + 1])}`; next.set(q, (next.get(q) || 0) + 1); } }
    texts = texts.map((t) => {
      const ws = t.split(' ');
      let hit = false;
      ws.forEach((w, i) => {
        const k = bare(w).replace(/^["'(]+|["'.,!?:;)]+$/g, '');
        if (!/^[\u05D0-\u05EA]{3,}$/.test(k) || n(k) > 2 || n(k) < 1) return;
        const a = i ? core(bare(ws[i - 1])) : '';
        const b = i + 1 < ws.length ? core(bare(ws[i + 1])) : '';
        let best = null;
        for (const c of 'אגדזחטינסעפצקרת') { // (not a letter that is a word of its own there: ה, ל, ב...)
          const v = c + k;
          if (n(v) < 10 * n(k)) continue;
          const m = Math.max(a.length >= 2 ? bigram(a, v) : 0, b.length >= 2 ? bigram(v, b) : 0);
          if (m >= 4 && (!best || m > best[1])) best = [v, m];
        }
        if (best) { ws[i] = w.replace(/[\u05D0-\u05EA]/, (c) => best[0][0] + c); note('first', w + (b ? ` ${b}` : ''), ws[i]); hit = true; }
      });
      return hit ? ws.join(' ') : t;
    });

    // --- niqqud
    scan();
    const pointing = new Map(); // word -> the way the book points it (or the bare word, when that cannot be told)
    const always = new Set(); // words the book nearly always points: names
    const clusters = (w) => w.match(/[\u05D0-\u05EA'][\u0591-\u05BD\u05BF-\u05C7]*/g) || [];
    for (const [k, e] of count) {
      if (e.pointed < 3) continue;
      const [top, c] = [...e.forms].sort((a, b) => b[1] - a[1])[0];
      let form = top;
      if (c < e.pointed * 0.6) { // no reading of the whole word prevails: letter by letter
        const at = [];
        const forms = [...e.forms];
        if (e.pointed >= e.n * 0.5) forms.push([k, e.n - e.pointed]); // (a name: read without its points there)
        for (const [w, m] of forms) clusters(w).forEach((x, i) => { at[i] = at[i] || new Map(); at[i].set(x, (at[i].get(x) || 0) + m); });
        const best = at.map((m) => { const [a, b] = [...m].sort((p, q) => q[1] - p[1]); return b && a[1] < b[1] * 1.5 ? null : a[0]; });
        form = best.includes(null) ? k : best.join('');
      }
      pointing.set(k, form);
      if (form !== k && e.n >= 5 && e.pointed >= e.n * 0.7) always.add(k);
    }
    const pointed = (w) => {
      const k = bare(w);
      for (let c = 1; c <= 3 && k.length - c >= 3; c++) { // (a rarer form of a name with a prefix: ולסדריק)
        const rest = k.slice(c);
        if (NAME_PREFIX.test(k.slice(0, c)) && always.has(rest) && n(rest) > n(k) * 2) return k.slice(0, c) + pointing.get(rest);
      }
      return always.has(k) || (w !== k && pointing.has(k)) ? pointing.get(k) : w;
    };
    return texts.map((t) => t
      .replace(HEB_WORD, pointed)
      .replace(/([\u05D0-\u05EA\u0591-\u05C7"'\u201D.]) +(?=[!?]+(?:["'\u201D\s]|$))/g, '$1')
      .replace(/(?<=[\u05D0-\u05EA\u0591-\u05C7])(?:\.\.,|\.,\.|,\.\.)(?:["'*]*["*]["'*]*)?/g, (x) => (/["*]/.test(x) ? '..."' : '...'))
      .replace(/(^|\s)[()](?=\s|$)/g, '$1') // (a bracket standing alone is a speck)
      // one kind of maqaf all through the book
      .replace(/(?<=[\u05D0-\u05EA][\u0591-\u05BD\u05BF-\u05C7]*'?)-(?=[\u05D0-\u05EA])/g, '\u05BE'));
  }

  // Punctuation that OCR reads as Hebrew letters or digits (checked against the book's own words):
  //  - a maqaf inside a word read as a quote mark: גמדון"בית -> גמדון־בית (an abbreviation like צה"ל has one
  //    letter after the mark and is left alone)
  //  - an opening quote mark read as י or יי: יילא -> "לא
  //  - a question mark read as 3, 7 or ז standing after a word: אתה 3" -> אתה?"
  // Chapter headings of a scanned book, after the blocks are built:
  //  - "פרק 2" and "פרק 21" are the same kind of heading even when OCR measured their sizes differently: every
  //    chapter heading gets the level most of them have, and so does the title line right after it;
  //  - a chapter number OCR could not read ("פרק %", "פרק 0ו", "פרק [") is worked out from the numbers around it.
  function fixChapterHeadings(blocks) {
    const chapterHead = (b) => b.type === 'h' && !b.fromOutline && CHAPTER_WORD.test(b.text.trim()) && b.text.trim().split(/\s+/).length <= 3;
    // A chapter opening of a scanned book is "פרק 21", the chapter's picture, then the title. OCR may misjudge
    // the size of either line, so they come out as plain text: next to the picture they are still headings.
    // When the "פרק" line was lost altogether, the title alone (a short centred line between the picture and
    // the text) is marked, and the chapter line is put back below if the numbers around it leave no doubt.
    const toHeading = (b) => { b.type = 'h'; b.level = 99; b.runs = b.runs.map((r) => Object.assign({}, r, { b: false })); };
    const numLine = (x, pg) => x && x.type === 'p' && x.ocr && x.page === pg && CHAPTER_WORD.test(x.text.trim()) && /^\S+\s+\S{1,3}$/.test(x.text.trim()) && !/\p{L}{3}$/u.test(x.text.trim());
    const titleLine = (x, pg) => x && x.type === 'p' && x.ocr && x.page === pg && x.text.trim().length < 50 && looksLikeTitle(x.text.trim());
    for (let i = 0; i < blocks.length; i++) {
      const im = blocks[i];
      if (im.type !== 'img' || im.fullPage) continue;
      const prev = blocks[i - 1];
      const next = blocks[i + 1];
      const after = blocks[i + 2];
      const hasNum = numLine(prev, im.page) || (prev && chapterHead(prev) && prev.page === im.page);
      if (numLine(prev, im.page)) toHeading(prev);
      // (right after "פרק N" and its picture, a title may have a comma or a stray mark at its start: דם, בשר ועצם)
      const looseTitle = (x) => x && x.type === 'p' && x.ocr && x.page === im.page && x.text.trim().length < 50 &&
        x.text.trim().split(/\s+/).length <= 8 && !/[.;:!?]["”״']?$/.test(x.text.trim()) &&
        (x.text.match(/[\p{L}\p{M}]/gu) || []).length >= x.text.replace(/\s/g, '').length * 0.75;
      if ((titleLine(next, im.page) || (hasNum && looseTitle(next))) && (hasNum || (next.centered && after && after.type === 'p' && after.page === im.page))) {
        // a stray "(" or "[" at the start of the title with nothing closing it is a scan speck: "(ביע האש"
        if (hasNum && /^[(\[{|]/.test(next.text.trim()) && !/[)\]}]/.test(next.text)) next.text = next.text.trim().slice(1).trim();
        toHeading(next);
        if (!hasNum) next.orphanTitle = true;
      } else if (!hasNum && next && next.type === 'h' && !next.fromOutline && !chapterHead(next) && next.page === im.page &&
        next.text.trim().length < 50 && after && after.type === 'p' && after.page === im.page) {
        // (a title the font sizes already made a smaller heading, its "פרק" line lost)
        next.orphanTitle = true;
      }
    }
    // "פרק 21 )": a scan speck after the number
    for (const b of blocks) {
      const m = chapterHead(b) && b.ocr !== false && b.text.trim().match(/^(\S+\s+\d{1,3})\s+[^\p{L}\d\s]{1,2}$/u);
      if (m) { b.text = m[1]; b.runs = [{ text: b.text }]; }
    }
    const top = blocks.filter((b) => chapterHead(b) && b.level !== 99).map((b) => b.level);
    const lvl = top.length ? top.sort((a, b) => top.filter((x) => x === b).length - top.filter((x) => x === a).length)[0] : 1;
    for (const b of blocks) if (b.type === 'h' && b.level === 99) b.level = lvl;
    // ("חלק" and "פרק" are different levels: each word is handled on its own)
    const words = new Map();
    blocks.forEach((b, i) => { if (chapterHead(b)) { const w = b.text.trim().split(/\s+/)[0].toLowerCase(); if (!words.has(w)) words.set(w, []); words.get(w).push([b, i]); } });
    for (const heads of words.values()) if (heads.length >= 3) fixChapterSeries(blocks, heads, chapterHead);
    // put back a lost "פרק" line before an orphan title when the chapters around it are numbered without a gap
    const series = [...words.entries()].sort((a, b) => b[1].length - a[1].length)[0];
    if (!series || series[1].length < 3) return;
    const word = series[1][0][0].text.trim().split(/\s+/)[0];
    const numOf = (b) => { const m = chapterHead(b) && b.text.trim().split(/\s+/)[0] === word && b.text.trim().match(/\s(\d{1,3})$/); return m ? +m[1] : null; };
    const marks = [];
    let last = null;
    let pending = [];
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      const n = numOf(b);
      if (n !== null) {
        if (last !== null && pending.length && n - last - 1 === pending.length) pending.forEach(([at, t], k) => marks.push([at, last + 1 + k, t]));
        last = n;
        pending = [];
      } else if (b.orphanTitle) {
        pending.push([blocks[i - 1] && blocks[i - 1].type === 'img' ? i - 1 : i, b]);
      }
    }
    const level = (blocks.find((b) => numOf(b) !== null) || {}).level || 1;
    for (const [at, n, title] of marks.reverse()) {
      const text = `${word} ${n}`;
      title.level = level;
      blocks.splice(at, 0, { type: 'h', level, runs: [{ text }], text, rtl: true, page: blocks[at].page, restored: true });
    }
    for (const b of blocks) delete b.orphanTitle;
    if (marks.length) { // the numbers around an unreadable one may only now leave no doubt
      const heads = [];
      blocks.forEach((b, i) => { if (chapterHead(b) && b.text.trim().split(/\s+/)[0] === word) heads.push([b, i]); });
      fixChapterSeries(blocks, heads, chapterHead);
    }
  }

  // A chapter's title is printed once in display type, which OCR may misread ("ריורי אינקנטאטם"), and again at the
  // top of every other page of the chapter: the spelling most of those pages agree on corrects its words (unless
  // the text of the book knows the title's own spelling better).
  function fixTitlesByHeaders(blocks, headers) {
    const bare = (t) => t.replace(NIQQUD, '');
    const clean = (t) => t.replace(/\d+/g, ' ').replace(/[^\p{L}\p{M}\s'"׳״\-\u05BE,.!?]+/gu, ' ').replace(/\s+/g, ' ').trim();
    const plain = (t) => bare(t).replace(/[^\p{L}]/gu, '');
    const heads = blocks.filter((b) => b.type === 'h' && !b.fromOutline);
    const count = new Map();
    for (const b of blocks) if (b.type === 'p') for (const w of b.text.split(/[\s\-\u05BE]+/)) { const k = plain(w); count.set(k, (count.get(k) || 0) + 1); }
    const known = (w) => Math.min(...w.split(/[-\u05BE]/).map((x) => count.get(plain(x)) || 0));
    heads.forEach((b, i) => {
      const next = heads.slice(i + 1).find((h) => h.page > b.page);
      const votes = new Map();
      for (const c of headers) {
        if (c.pi < b.page || (next && c.pi >= next.page) || !c.l.ocr) continue;
        const t = clean(c.l.text);
        if (plain(t).length >= 4) votes.set(bare(t), (votes.get(bare(t)) || 0) + 1);
      }
      const top = [...votes].filter(([t]) => similarity(plain(t), plain(b.text)) >= 0.7).sort((x, y) => y[1] - x[1])[0];
      if (!top || top[1] < 3) return;
      const was = b.text.trim().split(/\s+/);
      const now = top[0].split(' ');
      if (was.length !== now.length) return;
      const text = was.map((w, k) => (plain(w) === plain(now[k]) ? w.replace(/(\p{L}\p{M}*)\d+$/u, '$1') : known(w) > known(now[k]) ? w : now[k])).join(' ');
      if (text === b.text.trim()) return;
      b.text = text;
      b.runs = [{ text }];
    });
  }

  function fixChapterSeries(blocks, heads, chapterHead) {
    const levels = new Map();
    for (const [b] of heads) levels.set(b.level, (levels.get(b.level) || 0) + 1);
    const level = [...levels].sort((x, y) => y[1] - x[1] || x[0] - y[0])[0][0];
    for (const [b, i] of heads) {
      const old = b.level;
      b.level = level;
      // its title: the next heading (past a picture) on the same or the next page, at the old level or smaller
      let j = i + 1;
      while (j < blocks.length && blocks[j].type === 'img') j++;
      const t = blocks[j];
      if (t && t.type === 'h' && !t.fromOutline && !chapterHead(t) && t.page <= b.page + 1 && t.level >= Math.min(old, level) && t.text.length < 60) t.level = level;
    }
    // chapter numbers: the numbers that rise in order are trusted (the longest rising run); a number that breaks
    // the order or cannot be read is filled in when the trusted numbers on both sides leave no doubt
    const tok = heads.map(([b]) => { const m = b.text.trim().match(/^\S+(?:\s+\S+)?\s+(\S{1,3})$/); return m ? m[1] : null; });
    const val = tok.map((t) => (t && /^\d{1,3}$/.test(t) ? +t : null));
    if (val.filter((v) => v !== null).length < Math.max(2, heads.length * 0.6)) return; // numbered in words or letters
    const n = val.length;
    const len = new Array(n).fill(0);
    const from = new Array(n).fill(-1);
    for (let i = 0; i < n; i++) {
      if (val[i] === null) continue;
      len[i] = 1;
      for (let k = 0; k < i; k++) if (val[k] !== null && val[k] < val[i] && val[i] - val[k] >= i - k && len[k] + 1 > len[i]) { len[i] = len[k] + 1; from[i] = k; }
    }
    const trusted = new Array(n).fill(false);
    for (let i = len.indexOf(Math.max(...len)); i >= 0; i = from[i]) trusted[i] = true;
    for (let i = 0; i < n; i++) {
      // (a bare "פרק" whose number the scan lost gets one too)
      const bare = !tok[i] && !/\s/.test(heads[i][0].text.trim());
      if (trusted[i] || (!tok[i] && !bare) || (tok[i] && /\p{L}{3}/u.test(tok[i]))) continue;
      let p = i - 1;
      while (p >= 0 && !trusted[p]) p--;
      let q = i + 1;
      while (q < n && !trusted[q]) q++;
      let num = null;
      if (p >= 0 && q < n) { if (val[q] - val[p] === q - p) num = val[p] + (i - p); } else if (p >= 0) num = val[p] + (i - p); else if (q < n && val[q] - (q - i) >= 1) num = val[q] - (q - i);
      if (num === null) continue;
      const [b] = heads[i];
      b.text = bare ? `${b.text.trim()} ${num}` : b.text.trim().replace(/\S{1,3}$/, String(num));
      b.runs = [{ text: b.text }];
    }
  }

  function repairPunctuation(tokens, freq, keyOf, isReal, conf) {
    const f = (w) => freq.get(keyOf(w)) || 0;
    let changed = false;
    for (let i = 0; i < tokens.length; i++) {
      // "פרק 1" read as "פרק [": a lone bracket or bar after a chapter word is the digit 1
      if (i === 1 && i === tokens.length - 1 && /^[[\]|!lI]$/.test(tokens[i]) && CHAPTER_WORD.test(tokens[0])) { tokens[i] = '1'; changed = true; continue; }
      // a closing quote mark read as a yod after the punctuation ("ישנו....י", "חושב..,,'י"): no word ends that way
      let q = tokens[i].match(/^(.*[\u05D0-\u05EA][\u0591-\u05C7]*)([.,!?]+)['"״”]*י{1,2}['"״”]*$/);
      if (q) {
        const p = (q[2].match(/\./g) || []).length >= 2 && q[2].length >= 3 ? `${q[2].replace(/[.,]+$/, '').replace(/[.,]/g, '')}...` : q[2];
        tokens[i] = `${q[1]}${p}"`;
        changed = true;
        continue;
      }
      // a closing quote mark with a stray tick before it (האלה.'"): no single quote opened in the word
      if (/^[^']*[\u05D0-\u05EA][\u0591-\u05C7]*[.,!?]'["״”]$/.test(tokens[i])) { tokens[i] = tokens[i].replace(/'(?=["״”]$)/, ''); changed = true; }
      // an ellipsis and its quote mark read as "..,\"\"", an opening quote doubled (\"\"פרנק), a bar before the punctuation (הערב|!)
      q = tokens[i].match(/^(.*[\u05D0-\u05EA][\u0591-\u05C7]*)([.,]{3,})(["״”]{1,2})$/);
      if (q && (q[2].match(/\./g) || []).length >= 2 && (q[2] !== '...' || q[3].length > 1)) { tokens[i] = `${q[1]}..."`; changed = true; }
      if (/^["״”]{2}[\u05D0-\u05EA]/.test(tokens[i])) { tokens[i] = tokens[i].slice(1); changed = true; }
      if (/[\u05D0-\u05EA][\u0591-\u05C7]*[|¦]+[.,!?;:"]+$/.test(tokens[i])) { tokens[i] = tokens[i].replace(/[|¦]+(?=[.,!?;:"]+$)/, ''); changed = true; }
      // the page edge or a shadow read as "|", and a dash read as "="
      if (/^[|¦]+$/.test(tokens[i])) { tokens[i] = ''; changed = true; continue; }
      if (/^[|¦]+./.test(tokens[i]) || /.[|¦]+$/.test(tokens[i])) { tokens[i] = tokens[i].replace(/^[|¦]+|[|¦]+$/g, ''); changed = true; }
      if (tokens[i] === '=' && i > 0 && i < tokens.length - 1) { tokens[i] = '\u2013'; changed = true; continue; }
      const t = tokens[i];
      // gershayim stands only before the last letter of an abbreviation (ד"ש, צה"ל): a quote mark (or a "*")
      // with two or more letters on each side is a maqaf the OCR misread ("בית"הספר", "כל*כך"); דו"חות is a word
      let m = t.match(/^([^\u05D0-\u05EA]*)([\u05D0-\u05EA]{2,})["״”*]([\u05D0-\u05EA]{2,})([^\u05D0-\u05EA]*)$/) || t.match(/^([^\u05D0-\u05EA]*)([\u05D0-\u05EA]{2,})[-\u05BE]["״”'*]([\u05D0-\u05EA]{2,})([^\u05D0-\u05EA]*)$/);
      if (m && !/דו"ח(?:ות|ים)/.test(t) && !/^["״”']/.test(m[4]) && !(/["״”']$/.test(m[1]) && m[4] === '')) {
        tokens[i] = f(m[2] + m[3]) >= 2 && f(m[2] + m[3]) > f(m[2]) ? `${m[1]}${m[2]}${m[3]}${m[4]}` : `${m[1]}${m[2]}\u05BE${m[3]}${m[4]}`;
        changed = true;
        continue;
      }
      // the same inside a word with niqqud or with another maqaf in it (רַך"כַּף, שתיים"ועוד־שתיים)
      if (!/^["״”']/.test(t)) {
        const L = '[\u05D0-\u05EA][\u0591-\u05C7]*';
        const r = t.replace(new RegExp(`(?<=${L}${L})[-\u05BE]?["״”*][-\u05BE]?(?=(?:${L}){2})`, 'g'), (x) => (x.includes('-') ? '-' : '\u05BE'));
        if (r !== t) { tokens[i] = r; changed = true; continue; }
      }
      // a final ך inside a word is not a letter there: a maqaf ("פשטידותךבשר"), a final ן with its maqaf
      // ("עיךהזעם") or a speck ("למעשךה"). The book's own words choose which one.
      m = t.match(/^([^\u05D0-\u05EA]*)([\u05D0-\u05EA]{2,})ך([\u05D0-\u05EA]+)([^\u05D0-\u05EA]*)$/);
      if (m && f(m[2] + 'ך' + m[3]) <= 1) {
        const [, pre, a, b, post] = m;
        const fa = fixFinals(a);
        const opts = [
          [f(fixFinals(a + b)), `${a}${b}`],
          [b.length >= 2 ? Math.min(f(fa), f(b)) : 0, `${fa}\u05BE${b}`],
          [b.length >= 2 ? Math.min(f(a + 'ן'), f(b)) : 0, `${a}ן\u05BE${b}`],
        ].sort((x, y) => y[0] - x[0]);
        if (opts[0][0] >= 2) { tokens[i] = pre + fixFinals(opts[0][1]).replace(/[כמנפצ](?=\u05BE)/g, (c) => FINAL[c]) + post; changed = true; continue; }
      }
      // an opening quote mark read as one or two yods ("יידובי?", "יילמה"), not a verb in the future ("יבואו", "ייפתח")
      m = t.replace(NIQQUD, '').match(/^(י{1,2})([\u05D0-\u05EA]{2,})([^\u05D0-\u05EA]*)$/);
      if (m && f(m[1] + m[2]) <= 1 && !isReal(m[1] + m[2]) && !(conf && conf[i] >= 85) && ((m[1].length === 2 && f(m[2]) >= 2 && m[2].length >= 3) || (f(m[2]) >= 5 && f(m[2]) >= 5 * f(m[1] + m[2])))) {
        tokens[i] = t.replace(new RegExp(`^(?:י[\u0591-\u05C7]*){${m[1].length}}`), '"');
        changed = true;
        continue;
      }
      // the closing quote mark of a paragraph's last word read as 1 or 7 ("וות'רבי. 1"), and "!" with it (הפלפאף 11)
      if (i > 0 && i === tokens.length - 1 && /^(?:1|7|11)$/.test(t) && !CHAPTER_WORD.test(tokens[i - 1])) {
        const open = (tokens.join(' ').match(/["״”]/g) || []).length % 2 === 1;
        const end = /[.!?]$/.test(tokens[i - 1]) ? '"' : /^["״”].*[\u05D0-\u05EA][\u0591-\u05C7]*$/.test(tokens[0]) && i <= 3 && open && t !== '7' ? '!"' : '';
        if (end) { tokens[i - 1] += end; tokens[i] = ''; changed = true; continue; }
      }
      m = t.match(/^[37ז](["״”']?[.,]?)$/);
      if (m && i > 0 && !CHAPTER_WORD.test(tokens[i - 1]) && /[\u05D0-\u05EA]$/.test(tokens[i - 1]) && (m[1] || i === tokens.length - 1)) {
        tokens[i - 1] += `?${m[1]}`;
        tokens[i] = '';
        changed = true;
      }
    }
    return changed;
  }

  function splitChapters(blocks, doc, o) {
    const chapters = [];
    let cur = null;
    const headingLevels = blocks.filter((b) => b.type === 'h').map((b) => b.level);
    const top = headingLevels.length ? Math.min(...headingLevels) : 0;
    const newChapter = (title) => { cur = { title, blocks: [] }; chapters.push(cur); };
    let chars = 0;
    for (const b of blocks) {
      const starts = o.splitChapters && b.type === 'h' && b.level === top && cur && cur.blocks.some((x) => x.type !== 'h' && x.type !== 'img');
      const tooBig = o.splitChapters && cur && chars > 120000 && b.type !== 'h';
      if (!cur || starts || tooBig) { newChapter(b.type === 'h' ? b.text : (cur ? `${cur.title} (cont.)` : 'Start')); chars = 0; }
      cur.blocks.push(b);
      chars += (b.text || '').length;
    }
    if (!chapters.length) newChapter('Start');

    const allText = blocks.map((b) => b.text || '').join(' ');
    const rtlChars = (allText.match(/[֐-ࣿיִ-﷿ﹰ-﻿]/g) || []).length;
    const latin = (allText.match(/[A-Za-z]/g) || []).length;
    let lang = doc.language || '';
    if (!lang) {
      if (rtlChars > latin) lang = (allText.match(/[֐-׿]/g) || []).length >= rtlChars / 2 ? 'he' : 'ar';
      else lang = 'en';
    }
    const firstHeading = blocks.find((b) => b.type === 'h');
    return {
      title: doc.title || (firstHeading && firstHeading.text.slice(0, 120)) || 'Untitled',
      author: doc.author || '',
      language: lang,
      rtl: rtlChars > latin,
      chapters,
      cover: doc.cover,
      stats: {
        pages: doc.numPages,
        paragraphs: blocks.filter((b) => b.type === 'p').length,
        headings: blocks.filter((b) => b.type === 'h').length,
        images: blocks.filter((b) => b.type === 'img').length,
        scannedPages: doc.pages.filter((p) => p.scanned).length,
        hiddenTextPages: doc.pages.filter((p) => p.hiddenTextLayer).length,
        ocrPages: doc.pages.filter((p) => p.ocr).length,
        ocrConfidence: (() => {
          const ps = doc.pages.filter((p) => p.ocr && p.ocrConfidence);
          return ps.length ? Math.round(ps.reduce((a, p) => a + p.ocrConfidence, 0) / ps.length) : null;
        })(),
      },
    };
  }

  global.PdfStructure = { buildBook, repairWords, DEFAULTS };
})(typeof window !== 'undefined' ? window : globalThis);
