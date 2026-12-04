/* Urdu text -> phoneme ids for the Nano Urdu voice (443,402 params, int8).
   Ported from Zafar205/nano-urdu-tts (lib/urdu.ts, lib/engine.ts, both
   line-for-line ports of that project's Python frontend), so the browser
   feeds the voice exactly what its training tools do.

   Licensing: the voice is CC BY-NC 4.0 (non-commercial), eSpeak NG is GPLv3,
   the sanoTTS runtime is MIT. See LICENSES.md. */

const CARDINALS = `
صفر ایک دو تین چار پانچ چھ سات آٹھ نو
دس گیارہ بارہ تیرہ چودہ پندرہ سولہ سترہ اٹھارہ انیس
بیس اکیس بائیس تئیس چوبیس پچیس چھبیس ستائیس اٹھائیس انتیس
تیس اکتیس بتیس تینتیس چونتیس پینتیس چھتیس سینتیس اڑتیس انتالیس
چالیس اکتالیس بیالیس تینتالیس چوالیس پینتالیس چھیالیس سینتالیس اڑتالیس انچاس
پچاس اکیاون باون ترپن چوّن پچپن چھپن ستاون اٹھاون انسٹھ
ساٹھ اکسٹھ باسٹھ تریسٹھ چونسٹھ پینسٹھ چھیاسٹھ سڑسٹھ اڑسٹھ انہتر
ستر اکہتر بہتر تہتر چوہتر پچہتر چھہتر ستتر اٹھہتر اناسی
اسی اکیاسی بیاسی تراسی چوراسی پچاسی چھیاسی ستاسی اٹھاسی نواسی
نوے اکانوے بانوے ترانوے چورانوے پچانوے چھیانوے ستانوے اٹھانوے ننانوے
`
  .split(/\s+/)
  .filter(Boolean);

const SCALES = [
  [1e12, 'کھرب'], [1e9, 'ارب'], [1e7, 'کروڑ'],
  [1e5, 'لاکھ'], [1000, 'ہزار'], [100, 'سو'],
];

const DIGIT_FROM = '۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩كي−٫٬٪';
const DIGIT_TO = '01234567890123456789کی-.,%';
const DIGIT_MAP = new Map([...DIGIT_FROM].map((char, i) => [char, [...DIGIT_TO][i]]));

const NUMBER = /[+-]?[0-9]+(?:,[0-9]+)*(?:\.[0-9]+)?(?:[ \t]*%)?/g;
const GROUPING = /^(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]{1,2}(?:,[0-9]{2})+,[0-9]{3})$/;
const PUNCTUATION = new Set([...'۔،؛؟!?.,:;…()«»"\'“”–—-']);

function cardinal(value) {
  const words = [];
  for (const [scale, name] of SCALES) {
    const units = Math.floor(value / scale);
    value %= scale;
    if (units) words.push(CARDINALS[units], name);
  }
  if (value || !words.length) words.push(CARDINALS[value]);
  return words.join(' ');
}

const spellDigits = (digits) => [...digits].map((d) => CARDINALS[Number(d)]).join(' ');

function speakNumber(token) {
  const sign = { '-': 'منفی', '+': 'مثبت' }[token[0]];
  const percent = token.endsWith('%');
  let unsigned = token.replace(/^[+-]+/, '');
  if (percent) unsigned = unsigned.slice(0, -1);
  unsigned = unsigned.trim();
  const dot = unsigned.indexOf('.');
  let integer = dot < 0 ? unsigned : unsigned.slice(0, dot);
  const fraction = dot < 0 ? '' : unsigned.slice(dot + 1);
  if (integer.includes(',') && !GROUPING.test(integer)) {
    throw new Error(`Invalid digit grouping in "${token}". Use spaces between separate numbers.`);
  }
  integer = integer.replaceAll(',', '');
  const words = [
    integer.length > 14 || (integer.length > 1 && integer.startsWith('0'))
      ? spellDigits(integer)
      : cardinal(Number(integer)),
  ];
  if (sign) words.unshift(sign);
  if (fraction) words.push('اعشاریہ', spellDigits(fraction));
  if (percent) words.push('فیصد');
  return ` ${words.join(' ')} `;
}

const isUrduChar = (c) => /^[\p{L}\p{M}]$/u.test(c) && /\p{Script=Arabic}/u.test(c);

/** Clean Urdu-script text and spell out numbers.
 *  lenient: drop Latin words and unsupported symbols instead of throwing, which
 *  is what a page OCR'd from a bilingual document needs. */
export function normalize(input, { lenient = false } = {}) {
  let text = [...input.normalize('NFKC')].map((char) => DIGIT_MAP.get(char) ?? char).join('');
  text = text.replace(/\p{Cf}/gu, '').replaceAll('ـ', '');
  text = text.replace(/[0-9]+(?:،[0-9]+)+/g, (m) => {
    const grouped = m.replaceAll('،', ',');
    return GROUPING.test(grouped) ? grouped : m;
  });

  if (!lenient && /[0-9]\s*[:/–—-]\s*[0-9]/.test(text)) {
    throw new Error('Write times, fractions, dates, and ranges out in Urdu words.');
  }

  // numbers first: "2026" becomes Urdu words, so the lenient pass below keeps
  // them. Filtering before this step silently deleted every digit.
  text = text.replace(NUMBER, (m) => {
    try { return speakNumber(m); } catch { return lenient ? ' ' : (() => { throw new Error(`Cannot read the number "${m}".`); })(); }
  }).trim();

  if (lenient) {
    // keep tokens that are Urdu script or punctuation; drop Latin words and
    // stray symbols, which is what a bilingual page produces
    text = text
      .split(/\s+/)
      .map((word) => [...word].filter((c) => isUrduChar(c) || PUNCTUATION.has(c)).join(''))
      .filter((w) => /\p{Script=Arabic}/u.test(w))
      .join(' ');
  } else {
    for (const char of text) {
      if (/\s/u.test(char) || PUNCTUATION.has(char)) continue;
      if (!isUrduChar(char)) throw new Error(`Use Urdu script and numbers. Unsupported character "${char}".`);
    }
  }

  if (!/\p{L}/u.test(text)) throw new Error('Enter some Urdu text or a number.');
  return text.replace(/\s+/g, ' ').trim();
}

/* ── IPA → phones ────────────────────────────────────────── */

export const BOUNDARY = '|';
const LENGTH = 'ː';
const VOWELS = 'aeiouɛɔəɪʊʌɐ';
const NEAREST = {
  ʒ: 'z', g: 'ɡ', ŋ: 'n', ɲ: 'n', ɳ: 'n', ɭ: 'l', v: 'ʋ', ɦ: 'h', χ: 'x', ʁ: 'ɣ',
  ɑ: 'aː', 'ɑː': 'aː', æ: 'ɛ', ɒ: 'ɔ',
};

function phoneAliases(vocabulary) {
  const aliases = {};
  for (const [source, target] of Object.entries(NEAREST)) {
    if (!(source in vocabulary) && target in vocabulary) aliases[source] = target;
  }
  for (const vowel of VOWELS) {
    for (const base of [vowel, vowel + '̃']) {
      const short = base.normalize('NFC');
      const long = (base + LENGTH).normalize('NFC');
      if (!(short in vocabulary) && long in vocabulary) aliases[short] = long;
      else if (!(long in vocabulary) && short in vocabulary) aliases[long] = short;
    }
  }
  return aliases;
}

const escapeRegExp = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function phonePattern(symbols) {
  const sorted = [...symbols]
    .filter((p) => p && !p.startsWith('<') && p !== BOUNDARY)
    .sort((a, b) => [...b].length - [...a].length || (a < b ? -1 : a > b ? 1 : 0));
  if (!sorted.length) throw new Error('The phone inventory is empty.');
  return new RegExp(sorted.map(escapeRegExp).join('|'), 'y');
}

function tokenizeWords(ipa, pattern) {
  const clean = ipa.normalize('NFC').replace(/[ˈˌ͜͡‌‍]/g, '');
  const words = [];
  for (const word of clean.split(/[\s.,:;!?،؛؟۔…“”|]+/)) {
    const phones = [];
    let offset = 0;
    while (offset < word.length) {
      pattern.lastIndex = offset;
      const match = pattern.exec(word);
      if (match === null) {
        const symbol = word[offset];
        if (symbol === LENGTH && phones.length) {
          phones.push(phones[phones.length - 1]);   // geminate
          offset += 1;
          continue;
        }
        if (/\p{Mn}/u.test(symbol)) { offset += 1; continue; }
        throw new Error(`The voice cannot say the sound "${word.slice(offset)}".`);
      }
      phones.push(match[0]);
      offset = pattern.lastIndex;
    }
    if (phones.length) words.push(phones);
  }
  return words;
}

export function withBoundaries(words) {
  const seq = [BOUNDARY];
  for (const w of words) seq.push(...w, BOUNDARY);
  return seq;
}

export class PhoneMapper {
  constructor(vocabulary) {
    this.vocabulary = vocabulary;
    this.aliases = phoneAliases(vocabulary);
    this.pattern = phonePattern([...Object.keys(vocabulary), ...Object.keys(this.aliases)]);
  }

  words(ipa) {
    const words = tokenizeWords(ipa, this.pattern).map((w) => w.map((p) => this.aliases[p] ?? p));
    if (!words.length) throw new Error('The phonemizer produced no usable phones.');
    return words;
  }

  ids(phones) { return phones.map((p) => this.vocabulary[p]); }
}

/* ── engine ──────────────────────────────────────────────── */

export const SAMPLE_RATE = 24000;
const SENTENCE_GAP = 0.12;

export class UrduTts {
  constructor() {
    this.worker = null;
    this.pending = new Map();
    this.counter = 0;
    this.maxTokens = 190;
  }

  spawn() {
    if (this.worker) return;
    // classic worker: tts-worker.js uses importScripts for the two wasm loaders
    this.worker = new Worker(new URL('./tts-worker.js', import.meta.url));
    this.worker.onmessage = ({ data }) => {
      const waiting = this.pending.get(data.id);
      if (!waiting) return;
      this.pending.delete(data.id);
      if (data.error) waiting.reject(new Error(data.error));
      else waiting.resolve(data);
    };
    this.worker.onerror = (event) => {
      const err = new Error(event.message || 'The voice engine crashed');
      for (const w of this.pending.values()) w.reject(err);
      this.pending.clear();
    };
  }

  call(message, transfer = []) {
    const id = ++this.counter;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, ...message }, transfer);
    });
  }

  async init() {
    if (this.mapper) return this;
    this.spawn();
    const [vocab, ready] = await Promise.all([
      fetch(new URL('../tts/phones.json', import.meta.url)).then((r) => r.json()),
      this.call({ type: 'init' }),
    ]);
    this.mapper = new PhoneMapper(vocab);
    this.maxTokens = ready.maxTokens ?? 190;
    return this;
  }

  chunks(words) {
    const limit = this.maxTokens - 2;
    const runs = [[]];
    let size = 1;
    for (const word of words) {
      const cost = word.length + 1;
      if (size + cost > limit && runs[runs.length - 1].length) { runs.push([]); size = 1; }
      runs[runs.length - 1].push(word);
      size += cost;
    }
    return runs.map(withBoundaries);
  }

  /** Urdu text -> { pcm, seconds, ms, spoken }. Throws on text the voice cannot say. */
  async speak(text, { lenient = true } = {}) {
    await this.init();
    const t0 = performance.now();
    const spoken = normalize(text, { lenient });
    const sentences = spoken.split(/(?<=[۔.!?؟])\s*/).filter((p) => /\p{L}/u.test(p));
    if (!sentences.length) throw new Error('Nothing to read.');
    const parts = [];
    const gap = new Float32Array(Math.round(SENTENCE_GAP * SAMPLE_RATE));
    for (const sentence of sentences) {
      const { ipa } = await this.call({ type: 'phonemize', text: sentence });
      const words = this.mapper.words(ipa ?? '');
      for (const phones of this.chunks(words)) {
        const { pcm } = await this.call({
          type: 'synth',
          ids: this.mapper.ids(phones),
          seedText: phones.join(' '),       // same noise seed as the reference tools
        });
        if (parts.length) parts.push(gap);
        parts.push(pcm);
      }
    }
    const total = parts.reduce((n, p) => n + p.length, 0);
    const pcm = new Float32Array(total);
    let offset = 0;
    for (const part of parts) { pcm.set(part, offset); offset += part.length; }
    return { pcm, seconds: total / SAMPLE_RATE, ms: performance.now() - t0, spoken };
  }

  dispose() {
    this.worker?.terminate();
    this.worker = null;
    this.pending.clear();
    this.mapper = null;
  }
}

/** 16-bit mono WAV of the samples, for playback and download. */
export function toWav(pcm) {
  const view = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const write = (offset, text) => [...text].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
  write(0, 'RIFF');
  view.setUint32(4, 36 + pcm.length * 2, true);
  write(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, 'data');
  view.setUint32(40, pcm.length * 2, true);
  let offset = 44;
  for (let i = 0; i < pcm.length; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([view], { type: 'audio/wav' });
}
