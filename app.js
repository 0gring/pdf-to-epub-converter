// PDF -> EPUB web app: reads the PDF, rebuilds it as a reflowable book, shows a paginated live preview
// (colour themes, reflowing text zoom) and downloads the EPUB.
/* global PdfExtract, PdfStructure, EpubBuild, EpubReader */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const R = window.EpubReader;
  const MM = R.MM;
  const STORE_KEY = 'pdf-to-epub-settings';
  const VERSION = '2026-12-31a'; // shown in the panel, so it is clear which version ran

  let extracted = null; // raw lines/pictures from the PDF (kept so conversion options re-run instantly)
  let structured = null; // book structure for the EPUB
  let previewBook = null; // the EPUB as loaded by the preview reader
  let fileName = 'book';
  let page = 0;
  let pages = 1;
  let viewScale = 0; // 0 = fit to window
  let frameDoc = null;

  // ---- settings ---------------------------------------------------------------------------------------------
  const CONVERSION_KEYS = ['removeHeadersFooters', 'joinHyphens', 'detectHeadings', 'useOutline', 'keepImages', 'ocrCorrect'];
  // OCR language guessed from the browser's language; the reader can tick more
  const UI_LANG_TO_OCR = {
    he: 'heb', iw: 'heb', ar: 'ara', ru: 'rus', uk: 'ukr', fr: 'fra', de: 'deu', es: 'spa', it: 'ita', pt: 'por',
    nl: 'nld', pl: 'pol', tr: 'tur', el: 'ell', yi: 'yid', hi: 'hin', ja: 'jpn', ko: 'kor',
  };
  const uiLang = (navigator.language || 'en').toLowerCase();
  const defaultOcrLang = /^zh-(tw|hk|mo|hant)/.test(uiLang) ? 'chi_tra' : uiLang.startsWith('zh') ? 'chi_sim'
    : (UI_LANG_TO_OCR[uiLang.split('-')[0]] || 'eng');
  const settings = Object.assign({}, R.DEFAULTS, PdfStructure.DEFAULTS, { includeCover: true, bake: true, ocrMode: 'auto', ocrLangs: defaultOcrLang });
  try { Object.assign(settings, JSON.parse(localStorage.getItem(STORE_KEY) || '{}')); } catch (_) { /* private mode */ }
  const saveSettings = () => { try { localStorage.setItem(STORE_KEY, JSON.stringify(settings)); } catch (_) { /* ignore */ } };

  const pageSel = $('page');
  for (const [key, p] of Object.entries(R.PAGE_SIZES)) pageSel.add(new Option(p.label, key));
  if (!R.PAGE_SIZES[settings.page]) settings.page = 'ereader';

  function syncControls() {
    $('zoom').value = Math.round(settings.zoom * 100);
    $('zoomVal').textContent = `${Math.round(settings.zoom * 100)}%`;
    for (const r of document.querySelectorAll('input[name=theme]')) r.checked = r.value === settings.theme;
    $('customColors').hidden = settings.theme !== 'custom';
    $('fg').value = settings.fg;
    $('bg').value = settings.bg;
    $('customSwatch').style.cssText = `color:${settings.fg};background:${settings.bg}`;
    $('invertImages').checked = settings.invertImages;
    pageSel.value = settings.page;
    $('margin').value = settings.margin;
    $('marginVal').textContent = `${settings.margin} mm`;
    $('font').value = settings.font;
    $('lineHeight').value = String(settings.lineHeight);
    $('justify').checked = settings.justify;
    $('bake').checked = settings.bake;
    $('includeCover').checked = settings.includeCover;
    for (const k of CONVERSION_KEYS) $(k).checked = settings[k];
    $('contextCorrect').checked = settings.contextCorrect !== false;
    $('ocrMode').value = settings.ocrMode;
    const langs = settings.ocrLangs.split('+');
    for (const cb of $('ocrLangs').querySelectorAll('input')) cb.checked = langs.includes(cb.value);
    $('ocrLangs').disabled = settings.ocrMode === 'off';
  }

  // Appearance change: restyle the preview in place and keep the reader on the same passage.
  let pending = null;
  function update(changes, immediate) {
    Object.assign(settings, changes);
    syncControls();
    saveSettings();
    if (!frameDoc) return;
    if (!pending) pending = { anchor: captureAnchor() };
    const run = () => {
      const { anchor } = pending;
      pending = null;
      applyStyles();
      restoreAnchor(anchor);
    };
    if (immediate) run();
    else { clearTimeout(update.t); update.t = setTimeout(run, 40); }
  }

  function setZoom(z) {
    z = Math.min(4, Math.max(0.5, Math.round(z * 20) / 20));
    if (z !== settings.zoom) update({ zoom: z });
  }

  // ---- preview -----------------------------------------------------------------------------------------------
  const frame = $('frame');

  function geometry() {
    const o = R.normalizeOptions(settings);
    const margin = o.margin * MM;
    const contentW = (o.pageW - 2 * o.margin) * MM;
    return { margin, contentW, step: contentW + 2 * margin, pageW: o.pageW * MM, pageH: o.pageH * MM };
  }

  function applyStyles() {
    const css = R.buildCss(previewBook, settings, 'preview');
    frameDoc.getElementById('epub-base').textContent = css.base;
    const bookStyle = frameDoc.getElementById('epub-book');
    if (bookStyle.textContent !== css.book) bookStyle.textContent = css.book;
    frameDoc.getElementById('epub-override').textContent = css.override;
    layoutSheet();
    paginate();
  }

  function paginate() {
    const { step, contentW } = geometry();
    const el = frameDoc.querySelector('.epub-pages');
    // n pages take n * contentW + (n - 1) * gap, with step = contentW + gap
    pages = Math.max(1, Math.round((el.scrollWidth + step - contentW) / step));
    $('pageTotal').textContent = pages;
    $('pageCount').textContent = pages;
    $('pageNum').max = pages;
    goTo(Math.min(page, pages - 1));
  }

  function goTo(p) {
    page = Math.max(0, Math.min(pages - 1, p));
    const el = frameDoc && frameDoc.querySelector('.epub-pages');
    if (el) el.scrollLeft = page * geometry().step;
    $('pageNum').value = page + 1;
    $('prev').disabled = page === 0;
    $('next').disabled = page >= pages - 1;
  }

  // Page that contains a node / range, from its position in the column flow.
  function pageOf(target) {
    const rects = target.getClientRects ? target.getClientRects() : [];
    const r = rects.length ? rects[0] : target.getBoundingClientRect();
    const { margin, step } = geometry();
    const el = frameDoc.querySelector('.epub-pages');
    return Math.floor((r.left - margin + el.scrollLeft + 1) / step);
  }

  function captureAnchor() {
    if (!frameDoc) return null;
    const { margin } = geometry();
    const fraction = pages > 1 ? page / (pages - 1) : 0;
    for (const [dx, dy] of [[4, 4], [30, 20], [60, 60], [10, 120]]) {
      let range = null;
      if (frameDoc.caretRangeFromPoint) range = frameDoc.caretRangeFromPoint(margin + dx, margin + dy);
      else if (frameDoc.caretPositionFromPoint) {
        const pos = frameDoc.caretPositionFromPoint(margin + dx, margin + dy);
        if (pos) { range = frameDoc.createRange(); range.setStart(pos.offsetNode, pos.offset); }
      }
      if (range && range.startContainer && frameDoc.querySelector('.epub-root').contains(range.startContainer)) return { range, fraction };
    }
    return { range: null, fraction };
  }

  function restoreAnchor(anchor) {
    if (!anchor) return;
    if (anchor.range) {
      const r = anchor.range.cloneRange();
      try {
        r.setEnd(r.startContainer, Math.min(r.startOffset + 1, r.startContainer.length || r.startOffset));
        const target = r.getClientRects().length ? r : (r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentElement);
        const p = pageOf(target);
        if (Number.isFinite(p)) { goTo(p); return; }
      } catch (_) { /* fall back to the fraction */ }
    }
    goTo(Math.round(anchor.fraction * (pages - 1)));
  }

  function jumpTo(id) {
    const el = frameDoc && frameDoc.getElementById(id);
    if (el) goTo(pageOf(el));
  }

  function layoutSheet() {
    const { pageW, pageH } = geometry();
    const stage = $('stage');
    const fit = Math.min((stage.clientWidth - 24) / pageW, (stage.clientHeight - 24) / pageH);
    const scale = viewScale || Math.max(0.1, fit);
    frame.style.width = `${pageW}px`;
    frame.style.height = `${pageH}px`;
    frame.style.transform = `scale(${scale})`;
    $('sheet').style.width = `${pageW * scale}px`;
    $('sheet').style.height = `${pageH * scale}px`;
    $('viewFit').textContent = viewScale ? `${Math.round(scale * 100)}%` : 'Fit';
    $('viewFit').dataset.scale = scale;
  }

  function setViewScale(s) {
    viewScale = s ? Math.min(5, Math.max(0.2, s)) : 0;
    layoutSheet();
  }

  // (Re)build the book from the extracted PDF data and show it.
  async function rebuild() {
    const fraction = pages > 1 ? page / (pages - 1) : 0;
    const keepPlace = !!frameDoc;
    status('Building the book…');
    await new Promise((r) => setTimeout(r, 0));
    let epub;
    if (source === 'epub') {
      const title = $('title').value.trim() || epubAn.title;
      const author = $('author').value.trim();
      const r = await EpubEnhance.buildEnhanced(epubAn, epubOcrPages, buildOptions(), {}, { title, author });
      epub = r.epub;
      structured = { title, author, enhance: r.stats, stats: null };
    } else {
      structured = PdfStructure.buildBook(extracted, buildOptions());
      if ($('title').value.trim()) structured.title = $('title').value.trim();
      if ($('author').value.trim()) structured.author = $('author').value.trim();
      epub = await EpubBuild.buildEpub(structured, {}, { includeCover: settings.includeCover });
    }
    previewBook = await R.loadEpub(epub);
    showStats();
    fillToc();
    $('dropzone').hidden = true;
    $('stage').hidden = false;
    $('pager').hidden = false;
    layoutSheet();
    await new Promise((res) => { frame.onload = res; frame.srcdoc = R.buildHtml(previewBook, settings, 'preview'); });
    frameDoc = frame.contentDocument;
    await R.whenReady(frameDoc);
    wireFrame();
    page = 0;
    applyStyles();
    goTo(keepPlace ? Math.round(fraction * (pages - 1)) : 0);
    $('download').disabled = false;
    status('');
  }

  function contextText() {
    if (!contextInfo || !settings.contextCorrect) return '';
    if (contextInfo.error) return ` · The Hebrew language model could not run: ${contextInfo.error}`;
    return ` · ${contextInfo.changed} of ${contextInfo.checked} doubtful words corrected from their context`;
  }

  // Mixing English into OCR of a Hebrew/Arabic book makes look-alike letters worse (and can reorder lines).
  function langTip(rtlBook) {
    const langs = settings.ocrLangs.split('+');
    return rtlBook && langs.length > 1 && langs.includes('eng')
      ? ' Tip: this book is right-to-left; unless it really mixes in English text, untick English for more accurate recognition.'
      : '';
  }

  function showStats() {
    const n = (k, word) => `${k} ${word}${k === 1 ? '' : 's'}`;
    if (source === 'epub') {
      const e = structured.enhance;
      const scans = epubAn.candidates.auto.length;
      $('stats').textContent = `Existing EPUB: ${n(epubAn.docs.length, 'section')}` +
        (scans ? `, ${n(scans, 'page')} that ${scans === 1 ? 'is a picture' : 'are pictures'} of text` : ', real text (no OCR needed)') +
        (e.replaced ? ` → ${n(e.replaced, 'picture')} turned into ${n(e.paragraphs, 'paragraph')}, ${n(e.headings, 'heading')}` +
          (e.pictures ? `, ${n(e.pictures, 'illustration')} kept` : '') : '');
      $('scanWarn').hidden = !(scans && settings.ocrMode === 'off');
      $('scanWarn').textContent = `${n(scans, 'page')} of this book ${scans === 1 ? 'is a picture' : 'are pictures'} of text. Turn on text recognition (OCR) below to make ${scans === 1 ? 'it' : 'them'} real, reflowable text.`;
      const conf = epubOcrPages.length ? Math.round(epubOcrPages.reduce((a, p) => a + p.ocrConfidence, 0) / epubOcrPages.length) : null;
      $('ocrInfo').hidden = !epubOcrPages.length;
      $('ocrInfo').textContent = epubOcrPages.length
        ? `${n(epubOcrPages.length, 'page')} read with OCR · average confidence ${conf}%` + (conf < 70 ? '. Low confidence: check that the right languages are ticked.' : '') + contextText() +
          langTip(epubOcrPages.flatMap((p) => p.lines).filter((l) => l.rtl).length > epubOcrPages.flatMap((p) => p.lines).length / 2)
        : '';
      return;
    }
    const s = structured.stats;
    $('stats').textContent = `${n(s.pages, 'PDF page')} → ${n(structured.chapters.length, 'chapter')}, ${n(s.headings, 'heading')}, ` +
      `${n(s.paragraphs, 'paragraph')}, ${n(s.images, 'picture')}`;
    if (s.hiddenTextPages && settings.ocrMode !== 'all' && !s.scannedPages) {
      $('scanWarn').hidden = false;
      $('scanWarn').textContent = `${n(s.hiddenTextPages, 'page')} ${s.hiddenTextPages === 1 ? 'is a scan' : 'are scans'} that already ` +
        'contain text from another OCR program. That text is used (and corrected with the book dictionary). If it still has ' +
        "many errors, set Text recognition to \"All pages\" so this app's OCR reads the pages again.";
      return showOcrInfo(s);
    }
    $('scanWarn').hidden = !s.scannedPages;
    $('scanWarn').textContent = s.scannedPages
      ? `${n(s.scannedPages, 'page')} ${s.scannedPages === 1 ? 'has' : 'have'} no text layer (scanned) and ${s.scannedPages === 1 ? 'is' : 'are'} kept as ${s.scannedPages === 1 ? 'a picture' : 'pictures'}. Turn on text recognition (OCR) below to turn them into reflowable text.`
      : '';
    showOcrInfo(s);
  }

  function showOcrInfo(s) {
    const n = (k, word) => `${k} ${word}${k === 1 ? '' : 's'}`;
    $('ocrInfo').hidden = !s.ocrPages;
    $('ocrInfo').textContent = s.ocrPages
      ? `${n(s.ocrPages, 'page')} read with OCR · average confidence ${s.ocrConfidence}%` +
        (s.ocrConfidence < 70 ? '. Low confidence: check that the right languages are ticked.' : '') + contextText() + langTip(structured.rtl)
      : '';
  }

  function wireFrame() {
    frameDoc.addEventListener('click', (e) => {
      const a = e.target.closest && e.target.closest('a[href]');
      if (!a) return;
      e.preventDefault();
      const href = a.getAttribute('href');
      if (href.startsWith('#')) jumpTo(decodeURIComponent(href.slice(1)));
      else if (/^https?:/i.test(href)) window.open(href, '_blank', 'noopener');
    });
    frameDoc.addEventListener('wheel', onWheel, { passive: false });
    frameDoc.addEventListener('keydown', onKey);
    // touch: swipe to turn pages, pinch to zoom the text
    let t0 = null;
    frameDoc.addEventListener('touchstart', (e) => {
      if (e.touches.length === 2) t0 = { pinch: dist(e.touches), zoom: settings.zoom };
      else if (e.touches.length === 1) t0 = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    }, { passive: true });
    frameDoc.addEventListener('touchmove', (e) => {
      if (t0 && t0.pinch && e.touches.length === 2) {
        e.preventDefault();
        t0.ratio = dist(e.touches) / t0.pinch;
        $('zoomVal').textContent = `${Math.round(t0.zoom * t0.ratio * 100)}%`;
      }
    }, { passive: false });
    frameDoc.addEventListener('touchend', (e) => {
      if (!t0) return;
      if (t0.pinch && t0.ratio) setZoom(t0.zoom * t0.ratio);
      else if (t0.x !== undefined && e.changedTouches.length) {
        const dx = e.changedTouches[0].clientX - t0.x;
        const dy = e.changedTouches[0].clientY - t0.y;
        if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.5) goTo(page + (dx < 0 ? 1 : -1));
      }
      t0 = null;
    });
  }
  const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);

  // Ctrl + wheel (and trackpad pinch, which browsers report as Ctrl + wheel) changes the text zoom.
  let wheelAcc = 0;
  function onWheel(e) {
    if (!frameDoc) return;
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      setZoom(settings.zoom * Math.exp(-Math.max(-50, Math.min(50, e.deltaY)) * 0.0025)); // ≈12% per wheel notch
      return;
    }
    if (viewScale) return; // magnified view: let the stage scroll
    e.preventDefault();
    wheelAcc += Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (Math.abs(wheelAcc) > 80) { goTo(page + Math.sign(wheelAcc)); wheelAcc = 0; }
  }

  function onKey(e) {
    if (!frameDoc || (e.target.matches && e.target.matches('input, select, textarea'))) return;
    const k = e.key;
    if (['ArrowRight', 'PageDown', ' '].includes(k)) goTo(page + 1);
    else if (['ArrowLeft', 'PageUp'].includes(k)) goTo(page - 1);
    else if (k === 'Home') goTo(0);
    else if (k === 'End') goTo(pages - 1);
    else if (k === '+' || k === '=') setZoom(settings.zoom + 0.1);
    else if (k === '-' || k === '_') setZoom(settings.zoom - 0.1);
    else if (k === 'i' || k === 'I') update({ theme: settings.theme === 'invert' ? 'original' : 'invert' }, true);
    else return;
    e.preventDefault();
  }

  // ---- loading ------------------------------------------------------------------------------------------------
  // progress with an estimate of the time left (a long book takes a while). The speed is measured over the
  // last two minutes only, so a pause (the computer asleep, the tab in the background) does not distort it.
  let phase = null;
  let wasHidden = false;
  function progressStatus(f, msg) {
    const now = Date.now();
    if (!phase || f < phase.f - 0.05) phase = { points: [] };
    phase.f = f;
    phase.points.push([now, f]);
    while (phase.points.length > 2 && now - phase.points[1][0] > 120000) phase.points.shift();
    // a long gap between two updates is a pause, not work: measure only from after it
    const last = phase.points[phase.points.length - 2];
    if (last && now - last[0] > 60000) phase.points = [[now, f]];
    const [t0, f0] = phase.points[0];
    let left = '';
    if (f - f0 > 0.005 && now - t0 > 15000 && f < 0.995) {
      const min = ((now - t0) / (f - f0)) * (1 - f) / 60000;
      left = min < 1 ? ' · less than a minute left' : ` · about ${Math.round(min)} min left`;
    }
    const hint = wasHidden ? ' · keep this tab open in front: in the background it runs much slower' : '';
    status(`${msg} (${Math.round(f * 100)}%${left})${hint}`);
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden && phase && phase.f < 0.995) wasHidden = true; });

  // keep the screen (and the computer) awake while a long book is being read
  let wakeLock = null;
  async function stayAwake(on) {
    try {
      if (on && !wakeLock && navigator.wakeLock && !document.hidden) {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      } else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
    } catch (_) { /* not allowed (battery saver, iframe): carry on */ }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && phase && phase.f < 0.995) stayAwake(true); });

  function status(msg) {
    $('status').hidden = !msg;
    $('status').textContent = msg;
  }

  let contextInfo = null; // { changed, checked } from the context model, or { error }
  let lexicon = null; // Hebrew words (a Set): real words the OCR spelling fixes leave alone
  const buildOptions = () => Object.assign({}, settings, { lexicon });
  let pdfData = null;
  let pdfPassword;
  let source = 'pdf'; // 'pdf' = convert a PDF; 'epub' = enhance an existing EPUB
  let epubAn = null; // the opened EPUB (epub-enhance.js)
  let epubOcrPages = []; // its pictures read with OCR
  let extractRun = 0;

  function ocrOptions() {
    return { mode: settings.ocrMode, langs: settings.ocrLangs };
  }

  // Reads the PDF (and runs OCR where needed). Returns false if a newer run replaced this one.
  async function extract() {
    wasHidden = false;
    phase = null;
    stayAwake(true);
    try { return await extractRun_(); } finally { stayAwake(false); }
  }

  async function extractRun_() {
    const run = ++extractRun;
    if (source === 'epub') {
      const onProgress = (f, msg) => { if (run === extractRun) progressStatus(f, msg); };
      if (!epubAn) epubAn = await EpubEnhance.openEpub(pdfData.slice());
      const ocrPages = settings.ocrMode === 'off' ? [] : await EpubEnhance.ocrEpub(epubAn, { ocr: ocrOptions(), onProgress });
      if (run !== extractRun) return false;
      epubOcrPages = ocrPages;
      extracted = { epub: true };
      await runContext(ocrPages, run);
      return true;
    }
    for (;;) {
      try {
        const result = await PdfExtract.extractPdf(pdfData.slice(), {
          keepImages: true,
          password: pdfPassword,
          ocr: ocrOptions(),
          onProgress: (f, msg) => { if (run === extractRun) progressStatus(f, msg); },
        });
        if (run !== extractRun) return false;
        extracted = result;
        await runContext(result.pages, run);
        return true;
      } catch (err) {
        if (err && err.name === 'PasswordException') {
          pdfPassword = window.prompt(err.code === 2 ? 'Wrong password. Try again:' : 'This PDF is protected. Password:');
          if (pdfPassword === null) { status(''); return false; }
        } else throw err;
      }
    }
  }

  // Hebrew language model: checks OCR words that OCR was unsure about against their sentence (once per reading).
  async function runContext(pages, run) {
    if (!pages || !pages.some((p) => p.ocr) || !settings.ocrLangs.split('+').includes('heb')) return;
    if (!lexicon) { try { lexicon = await ContextCorrect.words(); } catch (err) { console.error(err); } }
    if (!settings.contextCorrect) return;
    if (pages.every((p) => !p.ocr || p.lines.every((l) => l.lmText !== undefined || !l.walts))) return; // done already
    try {
      contextInfo = await ContextCorrect.correctPages(pages, (f, msg) => {
        if (run === undefined || run === extractRun) progressStatus(f, msg);
      });
    } catch (err) {
      console.error(err);
      contextInfo = { error: String(err.message || err) };
    }
  }

  async function open(file) {
    if (!file) return;
    $('download').disabled = true; // nothing to save until the new file is ready
    try {
      status(`Opening ${file.name}…`);
      pdfData = new Uint8Array(await file.arrayBuffer());
      contextInfo = null;
      pdfPassword = undefined;
      // an EPUB is a ZIP file ("PK"); a PDF starts with "%PDF"
      source = /\.epub$/i.test(file.name) || (pdfData[0] === 0x50 && pdfData[1] === 0x4b) ? 'epub' : 'pdf';
      epubAn = null;
      epubOcrPages = [];
      document.body.dataset.source = source;
      $('download').disabled = true;
      if (!(await extract())) return;
      fileName = file.name.replace(/\.(pdf|epub)$/i, '');
      $('title').value = (source === 'epub' ? epubAn.title : extracted.title) || '';
      $('author').value = (source === 'epub' ? epubAn.author : extracted.author) || '';
      $('bookInfo').hidden = false;
      frameDoc = null;
      pages = 1;
      await rebuild();
      if (!$('title').value) {
        // no title in the PDF's metadata: use the first heading (e.g. the title page), else the file name
        $('title').value = structured.title && structured.title !== 'Untitled' ? structured.title : fileName;
        structured.title = $('title').value;
      }
      $('bookTitle').textContent = structured.author ? `${structured.title} — ${structured.author}` : structured.title;
      document.title = `${structured.title} · ${source === 'epub' ? 'Enhance EPUB' : 'PDF to EPUB'}`;
    } catch (err) {
      console.error(err);
      status(`Could not convert this file: ${err.message || err}`);
    }
  }

  // OCR settings changed: read the PDF again (only when it makes a difference).
  async function rerunOcr(previousMode) {
    if (!pdfData || !extracted) return;
    const affected = source === 'epub'
      ? epubAn.candidates.all.length > 0
      : settings.ocrMode === 'all' || previousMode === 'all' || extracted.pages.some((p) => p.ocr || p.scanned);
    if (!affected) return;
    try {
      $('download').disabled = true;
      if (!(await extract())) return;
      await rebuild();
    } catch (err) {
      console.error(err);
      status(String(err.message || err));
      $('download').disabled = !structured; // the previous result is still there and can be saved
    }
  }

  function fillToc() {
    const sel = $('toc');
    sel.length = 1;
    for (const t of previewBook.toc) sel.add(new Option(`${' '.repeat(Math.min(t.depth, 4))}${t.label}`, t.target));
    sel.hidden = previewBook.toc.length === 0;
  }

  // ---- export -----------------------------------------------------------------------------------------------
  async function download() {
    if (!structured) return;
    status(source === 'epub' ? 'Writing the enhanced EPUB…' : 'Writing the EPUB…');
    try {
      const book = Object.assign({}, structured, {
        title: $('title').value.trim() || structured.title,
        author: $('author').value.trim(),
      });
      const appearance = settings.bake
        ? { theme: settings.theme, fg: settings.fg, bg: settings.bg, invertImages: settings.invertImages, zoom: settings.zoom, font: settings.font, lineHeight: settings.lineHeight, justify: settings.justify }
        : {};
      const blob = source === 'epub'
        ? (await EpubEnhance.buildEnhanced(epubAn, epubOcrPages, buildOptions(), appearance, { title: book.title, author: book.author }, { type: 'blob' })).epub
        : await EpubBuild.buildEpub(book, appearance, { includeCover: settings.includeCover, type: 'blob' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${(book.title || fileName).replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 120) || 'book'}.epub`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      status('');
    } catch (err) {
      console.error(err);
      status(`Could not write the EPUB: ${err.message || err}`);
    }
  }

  // ---- wiring -------------------------------------------------------------------------------------------------
  $('file').addEventListener('change', (e) => open(e.target.files[0]));
  const viewer = $('viewer');
  ['dragenter', 'dragover'].forEach((t) => viewer.addEventListener(t, (e) => { e.preventDefault(); viewer.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach((t) => viewer.addEventListener(t, (e) => { e.preventDefault(); viewer.classList.remove('drag'); }));
  viewer.addEventListener('drop', (e) => open(e.dataTransfer.files[0]));

  $('zoom').addEventListener('input', (e) => update({ zoom: e.target.value / 100 }));
  $('zoomIn').addEventListener('click', () => setZoom(settings.zoom + 0.1));
  $('zoomOut').addEventListener('click', () => setZoom(settings.zoom - 0.1));
  for (const r of document.querySelectorAll('input[name=theme]')) r.addEventListener('change', () => update({ theme: r.value }, true));
  $('fg').addEventListener('input', (e) => update({ fg: e.target.value, theme: 'custom' }));
  $('bg').addEventListener('input', (e) => update({ bg: e.target.value, theme: 'custom' }));
  $('invertImages').addEventListener('change', (e) => update({ invertImages: e.target.checked }, true));
  pageSel.addEventListener('change', () => update({ page: pageSel.value }, true));
  $('margin').addEventListener('input', (e) => update({ margin: +e.target.value }));
  $('font').addEventListener('change', (e) => update({ font: e.target.value }, true));
  $('lineHeight').addEventListener('change', (e) => update({ lineHeight: +e.target.value }, true));
  $('justify').addEventListener('change', (e) => update({ justify: e.target.checked }, true));
  $('bake').addEventListener('change', (e) => update({ bake: e.target.checked }));
  for (const k of [...CONVERSION_KEYS, 'includeCover']) {
    $(k).addEventListener('change', (e) => {
      settings[k] = e.target.checked;
      saveSettings();
      if (extracted) rebuild();
    });
  }
  $('contextCorrect').addEventListener('change', async (e) => {
    settings.contextCorrect = e.target.checked;
    saveSettings();
    if (!extracted) return;
    try {
      $('download').disabled = true;
      if (settings.contextCorrect) await runContext(source === 'epub' ? epubOcrPages : extracted.pages);
      await rebuild();
    } catch (err) {
      console.error(err);
      status(String(err.message || err));
      $('download').disabled = !structured;
    }
  });
  $('ocrMode').addEventListener('change', (e) => {
    const prev = settings.ocrMode;
    settings.ocrMode = e.target.value;
    syncControls();
    saveSettings();
    rerunOcr(prev);
  });
  $('ocrLangs').addEventListener('change', () => {
    const picked = [...$('ocrLangs').querySelectorAll('input:checked')].map((cb) => cb.value);
    if (!picked.length) return; // mid-change (e.g. swapping one language for another): wait for a tick
    settings.ocrLangs = picked.join('+');
    saveSettings();
    clearTimeout(rerunOcr.t);
    rerunOcr.t = setTimeout(() => rerunOcr(settings.ocrMode), 900); // let several boxes be ticked first
  });
  for (const k of ['title', 'author']) {
    $(k).addEventListener('change', () => {
      if (!structured) return;
      structured.title = $('title').value.trim() || structured.title;
      structured.author = $('author').value.trim();
      $('bookTitle').textContent = structured.author ? `${structured.title} — ${structured.author}` : structured.title;
    });
  }

  $('prev').addEventListener('click', () => goTo(page - 1));
  $('next').addEventListener('click', () => goTo(page + 1));
  $('pageNum').addEventListener('change', (e) => goTo(e.target.value - 1));
  $('toc').addEventListener('change', (e) => { if (e.target.value) jumpTo(e.target.value); e.target.value = ''; });
  $('viewIn').addEventListener('click', () => setViewScale(+$('viewFit').dataset.scale * 1.25));
  $('viewOut').addEventListener('click', () => setViewScale(+$('viewFit').dataset.scale / 1.25));
  $('viewFit').addEventListener('click', () => setViewScale(0));
  $('stage').addEventListener('wheel', onWheel, { passive: false });
  document.addEventListener('keydown', onKey);
  $('download').addEventListener('click', download);

  // ---- diagnostic report: what the header/footer detector saw on a few pages ----------------------------------
  function diagnosticReport(pageNo) {
    const lines = [`PDF to EPUB ${VERSION} · diagnostic report`];
    const st = structured && structured.stats;
    if (source === 'epub') lines.push('Source: EPUB'); else if (st) {
      lines.push(`Pages ${st.pages} · OCR pages ${st.ocrPages || 0} · scans with own text layer ${st.hiddenTextPages || 0} · scanned without text ${st.scannedPages || 0}` +
        (st.ocrConfidence ? ` · OCR confidence ${st.ocrConfidence}%` : ''));
    }
    lines.push(`Settings: OCR ${settings.ocrMode} (${settings.ocrLangs}) · remove headers ${settings.removeHeadersFooters} · dictionary ${settings.ocrCorrect}`);
    const d = structured && structured.headerDiag;
    if (!d) { lines.push('No header/footer data (header removal is off, or this is an EPUB without OCR).'); return lines.join('\n'); }
    lines.push(`Page-number pattern: ${d.numbered === null ? `none (best guess had ${d.numberedVotes} pages)` : `printed number = PDF page ${d.numbered >= 0 ? '+' : ''}${d.numbered} (${d.numberedVotes} pages)`}; body text size ${d.bodySize}`);
    lines.push('Most repeated edge lines:');
    for (const c of d.clusters) lines.push(`  ${c.zone} ×${c.pages}: ${c.sample.slice(0, 60)}`);
    const pagesArr = extracted && extracted.pages;
    for (let pi = Math.max(0, pageNo - 2); pi <= Math.min((pagesArr || []).length - 1, pageNo); pi++) {
      const pg = pagesArr[pi];
      lines.push(`--- PDF page ${pi + 1}${pg.ocr ? ' (OCR)' : pg.hiddenTextLayer ? ' (scan + own text layer)' : ''} · height ${Math.round(pg.height)}`);
      const ls = [...pg.lines].sort((a, b) => a.top - b.top);
      const show = [...ls.slice(0, 3), null, ...ls.slice(-3)];
      for (const l of show) {
        if (!l) { lines.push('  …'); continue; }
        const c = d.cands.find((x) => x.l === l);
        const verdict = d.why.get(l) ? `REMOVED: ${d.why.get(l)}` : c ? `kept (edge line; repeats on ${c.reps} pages${c.apart ? ', apart' : ''}${c.nums.length ? `, numbers ${c.nums.join(',')}` : ''})` : 'kept (text)';
        lines.push(`  [${Math.round((l.top / pg.height) * 100)}%–${Math.round((l.bottom / pg.height) * 100)}%, size ${l.size}] ${l.text.slice(0, 70)}  → ${verdict}`);
      }
    }
    return lines.join('\n');
  }
  $('diagBtn').addEventListener('click', () => {
    if (!structured) { status('Open a file first.'); return; }
    const total = (extracted && extracted.pages && extracted.pages.length) || 1;
    const ans = window.prompt(`PDF page number where a header or footer was not removed (1–${total}):`, '1');
    if (ans === null) return;
    const pageNo = Math.min(total, Math.max(1, parseInt(ans, 10) || 1));
    $('diagText').value = diagnosticReport(pageNo);
    $('diagDialog').showModal();
  });
  $('diagCopy').addEventListener('click', async () => {
    const t = $('diagText');
    try { await navigator.clipboard.writeText(t.value); $('diagCopy').textContent = 'Copied'; } catch (_) { t.select(); document.execCommand('copy'); $('diagCopy').textContent = 'Copied'; }
    setTimeout(() => { $('diagCopy').textContent = 'Copy'; }, 1500);
  });
  $('diagClose').addEventListener('click', () => $('diagDialog').close());
  window.addEventListener('resize', () => { if (frameDoc) layoutSheet(); });

  syncControls();
  $('version').textContent = `Version ${VERSION}`;
  window.PdfToEpubApp = { open, settings, update, goTo, get pages() { return pages; }, get page() { return page; }, get book() { return structured; } };
})();
