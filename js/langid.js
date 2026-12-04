/* Script and language identification, offline and rule-based.
 *
 * The point is not to guess a BCP-47 tag from a model. It is to make three
 * distinctions that actually change what the app does:
 *
 *   script   latin | arabic | mixed   — decides highlighting, direction, voice
 *   language en | ur | ar | fa | roman-ur — decides which voice can speak it
 *            and which normalisation rules apply
 *   mixed    true when one page genuinely contains more than one language, so
 *            the reader can split instead of mispronouncing half the page
 *
 * Arabic, Persian and Urdu share a script but not a language. Arabic uses
 * ي ك ة, Persian uses پ چ ژ گ, Urdu uses ٹ ڈ ڑ ں ے ھ and often ۂ ۓ. Roman Urdu
 * is Latin script with Urdu function words; it must never be sent to an
 * English voice without a warning.
 */

const URDU_ONLY = /[ٹڈڑںےھۂۓ]/g;
const URDU_CHAR = /[ٹڈڑںےھۂۓ]/;
const ARABIC_ONLY = /[يكةى]/g;
const PERSIAN_ONLY = /[پچژگ]/g;

const ROMAN_URDU = new Set([
  'hai', 'hain', 'kya', 'aap', 'ap', 'mujhe', 'mujh', 'nahi', 'nahin', 'kar', 'karo',
  'raha', 'rahi', 'rahe', 'bhai', 'acha', 'accha', 'theek', 'thik', 'yaar', 'kuch',
  'koi', 'ko', 'se', 'mein', 'main', 'ka', 'ki', 'ke', 'kaise', 'kaisay', 'kyun',
  'kyu', 'aur', 'lekin', 'magar', 'abhi', 'phir', 'bahut', 'bohat', 'zada', 'zyada',
  'chai', 'pani', 'khana', 'ghar', 'dost', 'bhai', 'behen', 'sab', 'hum', 'tum',
  'woh', 'yeh', 'ye', 'jo', 'jab', 'tab', 'kahan', 'kab', 'kaun', 'kitna', 'shukriya',
  'salam', 'assalam', 'khuda', 'hafiz', 'allah', 'bismillah', 'inshallah', 'mashallah',
  'paisa', 'rupay', 'kaam', 'time', 'din', 'raat', 'subah', 'shaam', 'kal', 'aaj',
  'milta', 'milna', 'karta', 'karti', 'karte', 'hota', 'hoti', 'hote', 'sakta',
  'sakti', 'sakte', 'chahiye', 'chahiya', 'lagta', 'lagti', 'lagte', 'dekha', 'dekhi',
]);

const EN_STOP = new Set([
  'the', 'and', 'of', 'to', 'in', 'is', 'are', 'was', 'were', 'for', 'on', 'that',
  'this', 'with', 'as', 'by', 'at', 'from', 'it', 'be', 'or', 'an', 'which', 'not',
  'have', 'has', 'had', 'but', 'they', 'we', 'you', 'he', 'she', 'their', 'there',
  'than', 'then', 'so', 'if', 'when', 'what', 'who', 'how', 'all', 'can', 'will',
]);

const UR_STOP = new Set([
  'ہے', 'ہیں', 'میں', 'کہ', 'سے', 'کو', 'اور', 'نہیں', 'کیا', 'آپ', 'یہ', 'وہ',
  'پر', 'کا', 'کی', 'کے', 'ہو', 'گا', 'گی', 'تھا', 'تھی', 'تھے', 'بھی', 'لیکن',
]);

const AR_STOP = new Set([
  'في', 'من', 'على', 'إلى', 'عن', 'أن', 'إن', 'هذا', 'هذه', 'التي', 'الذي',
  'كان', 'كانت', 'مع', 'لا', 'ما', 'هو', 'هي', 'كما', 'بعد', 'قبل', 'بين',
]);

const FA_STOP = new Set([
  'است', 'که', 'در', 'به', 'از', 'را', 'این', 'آن', 'برای', 'با', 'هم',
  'می', 'شود', 'شد', 'کرد', 'کند', 'های', 'ها', 'یک', 'خود', 'بر', 'تا',
]);

const EN_WORDS = new Set([
  'the', 'and', 'of', 'to', 'in', 'is', 'are', 'was', 'were', 'with', 'for', 'that',
  'this', 'from', 'have', 'has', 'not', 'but', 'they', 'you', 'we', 'will', 'can',
  'all', 'more', 'than', 'when', 'what', 'who', 'how', 'which', 'been', 'would',
  'their', 'there', 'these', 'those', 'after', 'before', 'because', 'about',
]);

const wordTokens = (text) => (String(text).toLowerCase().match(/[\p{L}\p{M}']+/gu) || []);

export function scriptCounts(text) {
  let latin = 0;
  let arabic = 0;
  let digit = 0;
  let other = 0;
  for (const ch of String(text)) {
    if (/\p{L}/u.test(ch)) {
      if (/[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/.test(ch)) arabic++;
      else if (/[A-Za-z\u00C0-\u024F]/.test(ch)) latin++;
      else other++;
    } else if (/[0-9\u06F0-\u06F9\u0660-\u0669]/.test(ch)) digit++;
  }
  return { latin, arabic, digit, other, letters: latin + arabic + other };
}

export function detectScript(text) {
  const c = scriptCounts(text);
  if (!c.letters) return 'unknown';
  if (!c.latin) return 'arabic';
  if (!c.arabic) return 'latin';
  const share = c.arabic / c.letters;
  if (share > 0.85) return 'arabic';
  if (share < 0.15) return 'latin';
  return 'mixed';
}

/**
 * Best language guess with a confidence in [0,1] and the evidence behind it.
 * Never claims more than the rules can support: an Urdu page with no Urdu-only
 * letters is reported as "arabic script, Urdu likely" with lower confidence.
 */
export function detectLanguage(text) {
  const s = String(text || '');
  const script = detectScript(s);
  const c = scriptCounts(s);
  const evidence = [];
  if (!c.letters) return { lang: 'unknown', script, confidence: 0, mixed: false, evidence: ['no letters'] };

  if (script === 'arabic' || script === 'mixed') {
    const urdu = (s.match(URDU_ONLY) || []).length;
    const arabic = (s.match(ARABIC_ONLY) || []).length;
    const persian = (s.match(PERSIAN_ONLY) || []).length;
    const words = wordTokens(s);
    const urHits = words.filter((w) => UR_STOP.has(w) || URDU_CHAR.test(w)).length;
    const arHits = words.filter((w) => AR_STOP.has(w)).length;
    const faHits = words.filter((w) => FA_STOP.has(w)).length;
    if (urdu) evidence.push(`Urdu letters ×${urdu}`);
    if (persian) evidence.push(`Persian letters ×${persian}`);
    if (arabic) evidence.push(`Arabic letters ×${arabic}`);
    if (arHits) evidence.push(`Arabic function words ×${arHits}`);
    if (faHits) evidence.push(`Persian function words ×${faHits}`);

    // Score, do not "first match wins": a Persian page may quote one Urdu word.
    let lang = 'ar';
    let score = arHits + arabic * 0.3;
    const fa = faHits * 1.6 + persian * 0.9;
    const ur = urdu * 1.4 + urHits * 1.2;
    if (fa > score) { lang = 'fa'; score = fa; }
    if (ur > score) { lang = 'ur'; score = ur; }
    if (!ur && !fa && !arHits && !faHits) {
      // Bare Arabic script with no markers: Urdu is the app's default for that
      // script, but the confidence is deliberately low.
      lang = 'ur';
      evidence.push('no language-specific letters, Urdu assumed');
      return { lang, script, confidence: 0.35, mixed: script === 'mixed', evidence };
    }
    const total = Math.max(1, ur + fa + score);
    return { lang, script, confidence: Math.min(0.95, 0.45 + (Math.max(ur, fa, score) / total) * 0.5), mixed: script === 'mixed', evidence };
  }

  const words = wordTokens(s);
  if (!words.length) return { lang: 'unknown', script, confidence: 0, mixed: false, evidence };
  const roman = words.filter((w) => ROMAN_URDU.has(w)).length;
  const english = words.filter((w) => EN_WORDS.has(w)).length;
  const romanShare = roman / words.length;
  if (roman) evidence.push(`Roman-Urdu words ×${roman}`);
  if (english) evidence.push(`English words ×${english}`);

  if (roman >= 3 && romanShare > 0.12 && roman > english * 0.8) {
    return { lang: 'roman-ur', script, confidence: Math.min(0.9, 0.45 + romanShare), mixed: false, evidence };
  }
  if (english >= 2) {
    return { lang: 'en', script, confidence: Math.min(0.95, 0.5 + english / words.length), mixed: false, evidence };
  }
  // Latin script and no strong signal either way: still English, with honesty.
  evidence.push('no strong function-word signal, English assumed');
  return { lang: 'en', script, confidence: 0.4, mixed: false, evidence };
}

/** Split a mixed page into runs so each can go to the right voice. */
export function segments(text, maxChars = 240) {
  const parts = String(text || '')
    .split(/(?<=[.!?۔؟])\s+/u)
    .map((s) => s.trim())
    .filter(Boolean);
  const out = [];
  for (const part of parts) {
    const lang = detectLanguage(part);
    const prev = out[out.length - 1];
    if (prev && prev.lang === lang.lang && (prev.text.length + part.length) < maxChars) {
      prev.text += ' ' + part;
    } else {
      out.push({ lang: lang.lang, script: lang.script, text: part });
    }
  }
  return out;
}

/* ── pronunciation dictionary ────────────────────────────── */

const PRON_KEY = 'unfold.pronounce.v1';

export function pronunciations() {
  try { return JSON.parse(localStorage.getItem(PRON_KEY) || '[]'); } catch { return []; }
}

export function setPronunciations(list) {
  try { localStorage.setItem(PRON_KEY, JSON.stringify(list.slice(0, 200))); } catch {}
  return pronunciations();
}

export function addPronunciation(word, replacement) {
  const w = String(word || '').trim();
  const r = String(replacement || '').trim();
  if (!w || !r) throw new Error('A correction needs both the word and how it should be said.');
  const list = pronunciations().filter((p) => p.word.toLowerCase() !== w.toLowerCase());
  list.unshift({ word: w, replacement: r, addedAt: Date.now() });
  return setPronunciations(list);
}

export function removePronunciation(word) {
  return setPronunciations(pronunciations().filter((p) => p.word !== word));
}

/**
 * Apply the dictionary before the phonemizer sees the text. Whole-word only:
 * a substring rule would turn "cat" into "dog" inside "category", which is the
 * kind of silent corruption users never find.
 */
export function applyPronunciation(text) {
  const list = pronunciations();
  if (!list.length) return String(text);
  let out = String(text);
  for (const { word, replacement } of list) {
    const esc = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(^|[^\\p{L}\\p{M}])(${esc})(?=$|[^\\p{L}\\p{M}])`, 'giu'), `$1${replacement}`);
  }
  return out;
}

export const LANG_LABEL = {
  en: 'English', ur: 'Urdu', ar: 'Arabic', fa: 'Persian', 'roman-ur': 'Roman Urdu', unknown: 'Unknown',
};
