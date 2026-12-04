/* English text → what the phonemizer should actually say.
 *
 * sanoTTS hands raw text to eSpeak NG. That is fine for plain prose and bad for
 * everything a real document contains: "$1,234.50", "7:05pm", "2026-11-25",
 * "e.g.", "example.com", "3km", "#12", "&". Read literally, those are what make
 * a good voice sound broken on someone's own text — the model is speaking the
 * symbols, not the sentence.
 *
 * Rules here are deliberately conservative: expand what is unambiguous, leave
 * anything that could be a name or a code alone, and never change the words the
 * page shows (this runs on the way into the phonemizer only).
 */

const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
  'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen',
  'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August',
  'September', 'October', 'November', 'December'];

/** 1234 → "one thousand two hundred and thirty-four". Integers only. */
export function wordsForNumber(n) {
  const v = Math.trunc(Math.abs(Number(n)));
  if (!Number.isFinite(v)) return String(n);
  if (v < 20) return ONES[v];
  if (v < 100) return TENS[Math.floor(v / 10)] + (v % 10 ? '-' + ONES[v % 10] : '');
  if (v < 1000) return ONES[Math.floor(v / 100)] + ' hundred' + (v % 100 ? ' and ' + wordsForNumber(v % 100) : '');
  const scales = [[1e12, 'trillion'], [1e9, 'billion'], [1e6, 'million'], [1e3, 'thousand']];
  for (const [size, name] of scales) {
    if (v >= size) {
      const head = Math.floor(v / size);
      const rest = v % size;
      return wordsForNumber(head) + ' ' + name + (rest ? ' ' + wordsForNumber(rest) : '');
    }
  }
  return String(v);
}

/** Digits after a decimal point, one at a time: 48.2 → "forty-eight point two". */
function decimalWords(s) {
  const [whole, frac] = String(s).split('.');
  const w = wordsForNumber(whole);
  if (frac === undefined) return w;
  // Long fractions are codes, not quantities: read the digits.
  return w + ' point ' + (frac.length > 4 ? frac.split('').map((d) => ONES[+d] || d).join(' ') : frac.split('').map((d) => ONES[+d] || d).join(' '));
}

/** Ordinals for dates and "1st/2nd/3rd/4th". */
const IRREGULAR_ORDINALS = {
  one: 'first', two: 'second', three: 'third', five: 'fifth', eight: 'eighth',
  nine: 'ninth', twelve: 'twelfth', twenty: 'twentieth', thirty: 'thirtieth',
  forty: 'fortieth', fifty: 'fiftieth', sixty: 'sixtieth', seventy: 'seventieth',
  eighty: 'eightieth', ninety: 'ninetieth', hundred: 'hundredth', thousand: 'thousandth',
  million: 'millionth', billion: 'billionth',
};

/** Ordinals for dates and "1st/2nd/3rd/4th": 3 → third, 21 → twenty-first. */
export function ordinalWords(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return String(n);
  const words = wordsForNumber(v).split(' ');
  const last = words[words.length - 1].split('-');
  const tail = last[last.length - 1];
  last[last.length - 1] = IRREGULAR_ORDINALS[tail] || tail + 'th';
  words[words.length - 1] = last.join('-');
  return words.join(' ');
}

const ABBREV = [
  [/\bMr\./g, 'Mister'], [/\bMrs\./g, 'Missus'], [/\bMs\./g, 'Miz'], [/\bDr\./g, 'Doctor'],
  [/\bProf\./g, 'Professor'], [/\bJr\./g, 'Junior'], [/\bSr\./g, 'Senior'],
  [/\bSt\.(?=\s+[A-Z])/g, 'Saint'], [/\bvs\.?/gi, 'versus'], [/\betc\./gi, 'et cetera'],
  [/\be\.g\./gi, 'for example'], [/\bi\.e\./gi, 'that is'], [/\bet al\./gi, 'and others'],
  [/\bapprox\./gi, 'approximately'], [/\bNo\.(?=\s*\d)/g, 'number'],
  [/\bU\.S\.A?\.?/g, 'U S A'], [/\bU\.K\./g, 'U K'], [/\bE\.U\./g, 'E U'],
  [/\bA\.M\./g, 'A M'], [/\bP\.M\./g, 'P M'],
];

const UNITS = [
  [/kWh\b/g, ' kilowatt hours'], [/km\b/g, ' kilometres'], [/kg\b/g, ' kilograms'],
  [/cm\b/g, ' centimetres'], [/mm\b/g, ' millimetres'], [/ml\b/g, ' millilitres'],
  [/kW\b/g, ' kilowatts'], [/GB\b/g, ' gigabytes'], [/MB\b/g, ' megabytes'],
  [/KB\b/g, ' kilobytes'], [/TB\b/g, ' terabytes'], [/mph\b/g, ' miles per hour'],
];

function domainWords(host) {
  return host
    .replace(/^www\./i, '')
    .replace(/\.(com|org|net|io|dev|ai|co|edu|gov|uk|pk|de|fr|app)$/i, ' dot $1')
    .replace(/\./g, ' dot ')
    .replace(/\//g, ' slash ');
}

function expandTimes(text) {
  // 7:05, 19:30, 7:05pm, 7.05am
  return text.replace(/\b(\d{1,2})[:.](\d{2})\s*([ap])\.?m\.?\b/gi,
    (_, h, m, ap) => {
      const hour = Number(h);
      const mins = Number(m);
      const mm = mins === 0 ? "o'clock" : mins < 10 ? 'oh ' + ONES[mins] : wordsForNumber(mins);
      return `${wordsForNumber(hour)} ${mm} ${ap.toLowerCase() === 'a' ? 'A M' : 'P M'}`;
    });
}

function expandDates(text) {
  // 2026-11-25 → November 25, 2026 ; 25/11/2026 is ambiguous, left alone.
  return text
    .replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (m, y, mo, d) => {
      const month = Number(mo);
      if (month < 1 || month > 12) return m;
      return `${MONTHS[month - 1]} ${Number(d)}, ${y}`;
    })
    .replace(/\b(\d{1,3})(?:st|nd|rd|th)\b/gi, (m, d) => ordinalWords(d));
}

function expandMoney(text) {
  const names = { $: 'dollars', '€': 'euros', '£': 'pounds', '₨': 'rupees', '₹': 'rupees', '¥': 'yen' };
  const SCALES = { million: 'million', billion: 'billion', thousand: 'thousand', lakh: 'lakh', crore: 'crore', m: 'million', bn: 'billion', k: 'thousand' };
  return text.replace(/([$€£₨₹¥])\s?(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)(?:\s?(million|billion|thousand|lakh|crore|bn|m|k)\b)?/gi,
    (m, sym, num, scale) => {
      const clean = num.replace(/,/g, '');
      const unit = names[sym] || '';
      const mult = scale ? SCALES[scale.toLowerCase()] : '';
      // "$48.2 million" is a quantity, not 48 dollars and 20 cents: a scale
      // word keeps the decimal as spoken fractions.
      if (mult) return `${decimalWords(clean)} ${mult} ${unit}`.replace(/\s+/g, ' ').trim();
      const [whole, frac] = clean.split('.');
      const cents = frac && !/^0+$/.test(frac)
        ? ` and ${wordsForNumber(frac.padEnd(2, '0').slice(0, 2))} cents` : '';
      return `${wordsForNumber(whole)} ${unit}${cents}`.replace(/\s+/g, ' ').trim();
    });
}

function expandNumbers(text) {
  // 1,234 → "1234" so eSpeak does not read the comma; 48.2 → "forty-eight point two"
  return text.replace(/\b(?:\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)\b/g, (m) => {
    if (m.includes(',')) return m.replace(/,/g, '');
    if (m.length > 6 && !m.includes('.')) return m;   // IDs, phone numbers: digits are fine
    if (m.includes('.')) return decimalWords(m.replace(/,/g, ''));
    if (m.length > 4) return m;                        // 2026, 31200: read as a number by eSpeak
    return m;
  });
}

/** The one entry point: normalise English prose for the phonemizer. */
export function normalizeEnglish(input) {
  let s = String(input || '');
  if (!s.trim()) return '';
  s = s.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"');
  s = s.replace(/\u2026/g, ', ').replace(/\u2013|\u2014/g, ' — ');
  // Markup and noise the OCR may have carried over.
  s = s.replace(/[`*_#>|]+/g, ' ').replace(/\s+/g, ' ');
  s = s.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, ' ');

  // Links and addresses before anything else touches the punctuation.
  s = s.replace(/\bhttps?:\/\/([^\s)]+)/gi, (m, rest) => 'link ' + domainWords(rest.split(/[?#]/)[0]));
  s = s.replace(/\b([\w.+-]+)@([\w-]+\.[\w.-]+)\b/g, (m, user, host) => `${user.replace(/[._-]/g, ' ')} at ${domainWords(host)}`);
  s = s.replace(/\b(?:www\.)?([\w-]+(?:\.[\w-]+)*\.(?:com|org|net|io|dev|ai|co|edu|gov|uk|pk|de|fr|app))\b/gi,
    (m) => domainWords(m));

  s = expandMoney(s);
  s = expandDates(s);
  s = expandTimes(s);
  // Percent before plain numbers: "48.2%" has to keep its decimal.
  s = s.replace(/(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)\s*%/g, (m, n) => `${decimalWords(n.replace(/,/g, ''))} percent`);
  s = expandNumbers(s);
  s = s.replace(/(\d+)\s*°\s*C\b/g, '$1 degrees Celsius');
  s = s.replace(/(\d+)\s*°\s*F\b/g, '$1 degrees Fahrenheit');
  s = s.replace(/\s*&\s*/g, ' and ');
  s = s.replace(/\s*@\s*/g, ' at ');
  s = s.replace(/#(?=\d)/g, 'number ');
  s = s.replace(/\s*\+\s*/g, ' plus ');
  s = s.replace(/\s*=\s*/g, ' equals ');
  s = s.replace(/\s*×\s*/g, ' times ');
  s = s.replace(/\s*÷\s*/g, ' divided by ');
  s = s.replace(/\s*±\s*/g, ' plus or minus ');

  for (const [re, to] of ABBREV) s = s.replace(re, to);
  for (const [re, to] of UNITS) s = s.replace(re, to);

  // A lone symbol left over reads as its name; anything else is dropped.
  s = s.replace(/[“”"']/g, '');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}
