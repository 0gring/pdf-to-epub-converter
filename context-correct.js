// Context correction for OCR'd Hebrew: picks between the spellings OCR hesitated about (its own per-letter
// alternatives, and for unsure words also look-alike letters) using a Hebrew language model that judges which
// word fits the sentence. Only candidates that are real words (in the model's vocabulary or repeated in the book)
// are considered, and the original is kept unless a candidate is clearly better.
//
// Model: DictaBERT-tiny by DICTA (https://huggingface.co/dicta-il/dictabert-tiny, CC BY 4.0), converted to ONNX
// and quantised to 8 bits, with a head that returns log P(token | context) for one masked position per row.
// Runs locally with ONNX Runtime Web; the model (~85 MB) is downloaded once and kept in the browser's cache.
/* global ort */
(function (global) {
  'use strict';

  const BASE = new URL('.', (typeof document !== 'undefined' && document.currentScript && document.currentScript.src) || (global.location && global.location.href) || './').href;
  const MODEL_URL = `${BASE}models/dictabert-tiny/scorer_q8.onnx`;
  const VOCAB_URL = `${BASE}models/dictabert-tiny/vocab.txt`;
  const CACHE = 'p2e-models-v1';
  const HEB = /[א-ת]/;
  const NIQQUD = /[\u0591-\u05BD\u05BF-\u05C7]/g;
  const FINAL = { 'כ': 'ך', 'מ': 'ם', 'נ': 'ן', 'פ': 'ף', 'צ': 'ץ' };
  const UNFINAL = { 'ך': 'כ', 'ם': 'מ', 'ן': 'נ', 'ף': 'פ', 'ץ': 'צ' };
  const fixFinals = (w) => w.replace(/[ךםןףץ](?=.)/g, (c) => UNFINAL[c]).replace(/[כמנפצ]$/, (c) => FINAL[c]);
  const PAIRS = ['ונ', 'וז', 'וי', 'ור', 'ון', 'וד', 'בכ', 'דר', 'חת', 'חה', 'הת', 'נג', 'זנ', 'סם', 'ספ', 'סט', 'טמ', 'עצ', 'כנ'];
  const LOOKALIKE = new Map();
  for (const [a, b] of PAIRS) {
    if (!LOOKALIKE.has(a)) LOOKALIKE.set(a, new Set());
    if (!LOOKALIKE.has(b)) LOOKALIKE.set(b, new Set());
    LOOKALIKE.get(a).add(b);
    LOOKALIKE.get(b).add(a);
  }
  const LOOKALIKE_PENALTY = Math.log(1 / 100); // a letter OCR did not offer at all
  const MIN_ALT_CONF = 12; // OCR alternatives below this confidence are noise
  const UNSURE_CONF = 85; // look-alike letters OCR did not offer are tried only for words below this confidence
  const CONTEXT_WORDS = 10;
  const MAX_TOKENS = 64;
  const BATCH = 32;
  const OCR_WEIGHT = 1.5; // how much OCR's own evidence counts against the language model's
  const MARGIN = 4; // nats a candidate must win by

  // ---------------------------------------------------------------------------------------------------------
  // Loading (model and vocabulary are cached in Cache Storage after the first download)
  async function fetchCached(url, onProgress, label) {
    let cache = null;
    try { cache = await caches.open(CACHE); } catch (_) { /* no Cache Storage (private mode, file://) */ }
    if (cache) {
      const hit = await cache.match(url);
      if (hit) return new Uint8Array(await hit.arrayBuffer());
    }
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Could not download ${label} (${res.status}).`);
    const total = +res.headers.get('content-length') || 0;
    const reader = res.body && res.body.getReader ? res.body.getReader() : null;
    let bytes;
    if (reader) {
      const chunks = [];
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        got += value.length;
        if (onProgress && total) onProgress(got / total, `Downloading the Hebrew language model (${Math.round(total / 1e6)} MB, first time only)`);
      }
      bytes = new Uint8Array(got);
      let o = 0;
      for (const c of chunks) { bytes.set(c, o); o += c.length; }
    } else bytes = new Uint8Array(await res.arrayBuffer());
    if (cache) { try { await cache.put(url, new Response(bytes.slice(0))); } catch (_) { /* quota */ } }
    return bytes;
  }

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = src;
      el.onload = resolve;
      el.onerror = () => reject(new Error(`Could not load ${src}`));
      document.head.appendChild(el);
    });
  }

  // The model's whole-word vocabulary (113,000 words in use) as a word list, without loading the model itself.
  const wordsOf = (tokens) => new Set(tokens.filter((t) => !t.startsWith('##') && t.length > 1 && HEB.test(t)));
  let listing = null;
  function words() {
    if (!listing) {
      listing = loading ? loading.then((m) => m.tokenizer.words)
        : fetchCached(VOCAB_URL, null, 'the vocabulary').then((b) => wordsOf(new TextDecoder().decode(b).split('\n')));
      listing.catch(() => { listing = null; });
    }
    return listing;
  }

  let loading = null;
  function load(onProgress) {
    if (!loading) {
      loading = (async () => {
        if (!global.ort) await loadScript(`${BASE}vendor/ort/ort.wasm.min.js`);
        global.ort.env.wasm.wasmPaths = `${BASE}vendor/ort/`;
        global.ort.env.wasm.numThreads = global.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
        const vocabText = new TextDecoder().decode(await fetchCached(VOCAB_URL, null, 'the vocabulary'));
        const modelBytes = await fetchCached(MODEL_URL, onProgress, 'the Hebrew language model');
        if (onProgress) onProgress(1, 'Starting the Hebrew language model');
        const session = await global.ort.InferenceSession.create(modelBytes, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
        return { session, tokenizer: new WordPiece(vocabText.split('\n').filter((w, i, a) => w || i < a.length - 1)) };
      })();
      loading.catch(() => { loading = null; });
    }
    return loading;
  }

  // ---------------------------------------------------------------------------------------------------------
  // BERT WordPiece tokenizer (lower-case, accents/niqqud stripped, punctuation split), matching the model's own.
  class WordPiece {
    constructor(tokens) {
      this.vocab = new Map(tokens.map((t, i) => [t, i]));
      this.unk = this.vocab.get('[UNK]');
      this.cls = this.vocab.get('[CLS]');
      this.sep = this.vocab.get('[SEP]');
      this.pad = this.vocab.get('[PAD]');
      this.mask = this.vocab.get('[MASK]');
      this.words = wordsOf(tokens);
    }

    static isPunct(ch) {
      const c = ch.codePointAt(0);
      if ((c >= 33 && c <= 47) || (c >= 58 && c <= 64) || (c >= 91 && c <= 96) || (c >= 123 && c <= 126)) return true;
      return /\p{P}/u.test(ch);
    }

    static isCjk(c) {
      return (c >= 0x4E00 && c <= 0x9FFF) || (c >= 0x3400 && c <= 0x4DBF) || (c >= 0x20000 && c <= 0x2A6DF) || (c >= 0x2A700 && c <= 0x2B73F) ||
        (c >= 0x2B740 && c <= 0x2B81F) || (c >= 0x2B820 && c <= 0x2CEAF) || (c >= 0xF900 && c <= 0xFAFF) || (c >= 0x2F800 && c <= 0x2FA1F);
    }

    basic(text) {
      let t = '';
      for (const ch of text) {
        const c = ch.codePointAt(0);
        if (c === 0 || c === 0xFFFD || (/\p{Cc}|\p{Cf}/u.test(ch) && !/[\t\n\r]/.test(ch))) continue;
        if (/\s/.test(ch)) t += ' ';
        else if (WordPiece.isCjk(c)) t += ` ${ch} `;
        else t += ch;
      }
      t = t.toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '');
      const out = [];
      for (const w of t.split(' ')) {
        if (!w) continue;
        let cur = '';
        for (const ch of w) {
          if (WordPiece.isPunct(ch)) { if (cur) out.push(cur); out.push(ch); cur = ''; } else cur += ch;
        }
        if (cur) out.push(cur);
      }
      return out;
    }

    encodeWord(w) {
      if ([...w].length > 100) return [this.unk];
      const ids = [];
      let start = 0;
      const chars = [...w];
      while (start < chars.length) {
        let end = chars.length;
        let found = null;
        while (start < end) {
          const piece = (start > 0 ? '##' : '') + chars.slice(start, end).join('');
          if (this.vocab.has(piece)) { found = this.vocab.get(piece); break; }
          end--;
        }
        if (found === null) return [this.unk];
        ids.push(found);
        start = end;
      }
      return ids;
    }

    encode(text) {
      const ids = [];
      for (const w of this.basic(text)) ids.push(...this.encodeWord(w));
      return ids;
    }
  }

  // ---------------------------------------------------------------------------------------------------------
  // Candidates for one OCR token. Returns null when there is nothing to decide. `other`: how the word was read when
  // its line was read a second time, alone ({ text, conf }).
  function candidates(token, alts, conf, known, other) {
    const m = token.match(/^([^א-ת]*)([א-ת]+)([^א-ת]*)$/);
    if (!m) return null;
    const [, pre, core, post] = m;
    const base = core.replace(/[ךםןףץ]/g, (c) => UNFINAL[c]);
    const letterAlts = alts ? alts.filter((p) => HEB.test(p[0][0])) : null;
    const usable = letterAlts && letterAlts.length === core.length ? letterAlts : null;
    const opts = [];
    for (let i = 0; i < base.length; i++) {
      const o = [];
      if (usable) {
        const top = Math.max(usable[i][0][1], 1);
        for (const [c0, p] of usable[i].slice(1)) {
          const c = UNFINAL[c0] || c0;
          if (HEB.test(c) && p >= MIN_ALT_CONF && c !== base[i] && !o.some((x) => x[0] === c)) o.push([c, Math.log(p / top)]);
        }
      }
      if ((conf || 0) < UNSURE_CONF) {
        for (const c of LOOKALIKE.get(base[i]) || []) if (!o.some((x) => x[0] === c)) o.push([c, LOOKALIKE_PENALTY]);
      }
      opts.push(o);
    }
    const cands = new Map([[core, 0]]);
    const add = (w, pen) => { if (w !== core && known(w) && (!cands.has(w) || cands.get(w) < pen)) cands.set(w, pen); };
    opts.forEach((o, i) => { for (const [c, pen] of o) add(fixFinals(base.slice(0, i) + c + base.slice(i + 1)), pen); });
    // two letters at once, only from OCR's own (stronger) alternatives
    const strong = [];
    opts.forEach((o, i) => { for (const [c, pen] of o) if (pen > -3) strong.push([i, c, pen]); });
    for (let a = 0; a < strong.length; a++) {
      for (let b = a + 1; b < strong.length; b++) {
        if (strong[a][0] === strong[b][0]) continue;
        const chars = [...base];
        chars[strong[a][0]] = strong[a][1];
        chars[strong[b][0]] = strong[b][1];
        add(fixFinals(chars.join('')), strong[a][2] + strong[b][2]);
      }
    }
    const second = other && other.text.replace(NIQQUD, '').match(/^[^א-ת]*([א-ת]+)[^א-ת]*$/);
    if (second && second[1] !== core) cands.set(second[1], Math.max(cands.get(second[1]) || -99, Math.log((other.conf + 10) / ((conf || 0) + 10))));
    if (cands.size < 2) return null;
    // keep the strongest few by OCR evidence
    const list = [...cands.entries()].sort((x, y) => (x[0] === core ? -1 : y[0] === core ? 1 : y[1] - x[1])).slice(0, 6);
    return { pre, core, post, cands: new Map(list) };
  }

  // a zero-delay pause (setTimeout is slowed to 4 ms when nested; a message is not)
  function yieldToPage() {
    if (typeof MessageChannel === 'undefined') return new Promise((r) => setTimeout(r, 0));
    return new Promise((r) => { const ch = new MessageChannel(); ch.port1.onmessage = () => r(); ch.port2.postMessage(0); });
  }

  // ---------------------------------------------------------------------------------------------------------
  // Corrects the OCR'd lines of `pages` in place: line.lmText gets the corrected text (same tokens, so per-word
  // confidences stay aligned). onProgress(fraction, message).
  async function correctPages(pages, onProgress) {
    const progress = onProgress || (() => {});
    const lines = [];
    for (const p of pages) if (p.ocr) for (const l of [...p.lines].sort((a, b) => a.top - b.top)) if (l.walts) lines.push(l);
    if (!lines.length) return { changed: 0, checked: 0 };
    const pageCount = pages.filter((p) => p.ocr).length;
    const { session, tokenizer } = await load(progress);

    // the book's words: a candidate must be a real word (model vocabulary, or seen twice in the book)
    const words = [];
    for (const l of lines) {
      const toks = l.text.split(' ');
      toks.forEach((t, i) => words.push({ line: l, i, text: t, alts: l.walts[i] || null, conf: l.wconf ? l.wconf[i] : 0, other: l.wother ? l.wother[i] : null }));
    }
    const freq = new Map();
    for (const w of words) {
      const k = w.text.replace(/[^א-ת]/g, '');
      if (k) freq.set(k, (freq.get(k) || 0) + 1);
    }
    const known = (w) => tokenizer.words.has(w) || (freq.get(w) || 0) >= 2;
    // The book's own evidence that a word was read right, which outweighs a language model that has not read it: a
    // word the book uses again and again while the candidate is nowhere in it (פדמה, not פרמה), or the same two
    // words next to each other elsewhere, never with the candidate (ואדון וויזלי, not וארון וויזלי); and a dot
    // printed in a final ה (צירהּ), which is there to tell it from other words.
    const letters = (t) => t.replace(/[^א-ת]/g, '');
    const pairs = new Map();
    for (let i = 1; i < words.length; i++) {
      const q = `${letters(words[i - 1].text)} ${letters(words[i].text)}`;
      pairs.set(q, (pairs.get(q) || 0) + 1);
    }
    const pair = (a, b) => (a.length > 1 && b.length > 1 && pairs.get(`${a} ${b}`)) || 0;
    const own = (wi, word, cand) => {
      if (/ה\u05BC/.test(words[wi].text)) return true;
      const n = freq.get(word) || 0;
      if (n >= 3 && !freq.get(cand)) return true;
      const a = wi ? letters(words[wi - 1].text) : '';
      const b = wi + 1 < words.length ? letters(words[wi + 1].text) : '';
      return n >= 3 && pair(a, word) + pair(word, b) >= 4 && !pair(a, cand) && !pair(cand, b);
    };

    // Work through the book a slice at a time (a few thousand words, ~10 pages): a long book never holds all
    // its jobs in memory at once, the page stays responsive and the progress moves steadily.
    let changed = 0;
    let checked = 0;
    const edits = new Map(); // line -> tokens
    const SLICE = 3000;
    for (let from = 0; from < words.length; from += SLICE) {
      await new Promise((r) => setTimeout(r, 0)); // a real pause: lets the browser paint
      const page = Math.min(pageCount, 1 + Math.floor((from / words.length) * pageCount));
      progress(from / words.length, `Checking OCR words against their context (page ${page} of ${pageCount})`);
      // jobs: one per (word, candidate); each candidate token is masked in turn
      const items = [];
      const rows = [];
      for (let wi = from; wi < Math.min(words.length, from + SLICE); wi++) {
        const w = words[wi];
        const c = candidates(w.text, w.alts, w.conf, known, w.other);
        if (!c) continue;
        const left = words.slice(Math.max(0, wi - CONTEXT_WORDS), wi).map((x) => x.text).join(' ');
        const right = words.slice(wi + 1, wi + 1 + CONTEXT_WORDS).map((x) => x.text).join(' ');
        const leftIds = tokenizer.encode(left);
        const rightIds = tokenizer.encode(right);
        const item = { w, wi, c, scores: new Map() };
        items.push(item);
        for (const cand of c.cands.keys()) {
          const mid = tokenizer.encode(cand);
          let l = leftIds;
          let r = rightIds;
          const room = MAX_TOKENS - 2 - mid.length;
          while (l.length + r.length > room) { if (l.length > r.length) l = l.slice(1); else r = r.slice(0, -1); }
          const ids = [tokenizer.cls, ...l, ...mid, ...r, tokenizer.sep];
          item.scores.set(cand, 0);
          mid.forEach((tokId, k) => rows.push({ item, cand, ids, pos: 1 + l.length + k, target: tokId }));
        }
      }

      // score in batches of similar length
      rows.sort((x, y) => x.ids.length - y.ids.length);
      for (let s0 = 0; s0 < rows.length; s0 += BATCH) {
        const batch = rows.slice(s0, s0 + BATCH);
        const L = Math.max(...batch.map((r) => r.ids.length));
        const ids = new BigInt64Array(batch.length * L).fill(BigInt(tokenizer.pad));
        const am = new BigInt64Array(batch.length * L);
        const mp = new BigInt64Array(batch.length);
        const tg = new BigInt64Array(batch.length);
        batch.forEach((r, bi) => {
          r.ids.forEach((id, j) => { ids[bi * L + j] = BigInt(j === r.pos ? tokenizer.mask : id); am[bi * L + j] = 1n; });
          mp[bi] = BigInt(r.pos);
          tg[bi] = BigInt(r.target);
        });
        const out = await session.run({
          input_ids: new global.ort.Tensor('int64', ids, [batch.length, L]),
          attention_mask: new global.ort.Tensor('int64', am, [batch.length, L]),
          mask_pos: new global.ort.Tensor('int64', mp, [batch.length]),
          target: new global.ort.Tensor('int64', tg, [batch.length]),
        });
        const lp = out.logp.data;
        // the model runs on this page's own thread: let the page repaint and answer clicks between batches
        await yieldToPage();
        batch.forEach((r, bi) => r.item.scores.set(r.cand, r.item.scores.get(r.cand) + lp[bi]));
        const done = from + (Math.min(words.length, from + SLICE) - from) * Math.min(1, (s0 + BATCH) / rows.length);
        progress(done / words.length, `Checking OCR words against their context (page ${Math.min(pageCount, 1 + Math.floor((done / words.length) * pageCount))} of ${pageCount})`);
      }

      // decide: language model score + OCR evidence; change only when clearly better
      for (const it of items) {
        const total = (cand) => it.scores.get(cand) + OCR_WEIGHT * it.c.cands.get(cand);
        let best = it.c.core;
        for (const cand of it.c.cands.keys()) if (total(cand) > total(best)) best = cand;
        if (best === it.c.core || total(best) - total(it.c.core) <= MARGIN || own(it.wi, it.c.core, best)) continue;
        const l = it.w.line;
        if (!edits.has(l)) edits.set(l, l.text.split(' '));
        edits.get(l)[it.w.i] = it.c.pre + best + it.c.post;
        changed++;
      }
      checked += items.length;
    }
    for (const l of lines) l.lmText = edits.has(l) ? edits.get(l).join(' ') : l.text;
    return { changed, checked };
  }

  global.ContextCorrect = { load, words, correctPages, WordPiece, candidates, MODEL_URL };
})(typeof window !== 'undefined' ? window : globalThis);
