/* The reading assistant: extractive, local, deterministic.
 *
 * There is no language model here, and the UI says so. What this does is
 * careful text analysis — sentence scoring, document structure, entity and
 * definition extraction, and retrieval — which is genuinely useful on a page
 * you just scanned and works offline, on a phone, with no API key.
 *
 * Every function takes the block list that parseDocLang() returns, so it sees
 * headings, lists and tables rather than a flat string.
 */

const STOP = new Set([
  // English
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'any', 'can', 'had', 'her',
  'was', 'one', 'our', 'out', 'day', 'get', 'has', 'him', 'his', 'how', 'its', 'may',
  'new', 'now', 'old', 'see', 'two', 'way', 'who', 'boy', 'did', 'she', 'use', 'her',
  'this', 'that', 'with', 'from', 'they', 'will', 'would', 'there', 'their', 'what',
  'about', 'which', 'when', 'make', 'like', 'time', 'just', 'know', 'take', 'into',
  'your', 'some', 'them', 'than', 'then', 'look', 'only', 'come', 'over', 'also',
  'back', 'after', 'work', 'first', 'well', 'even', 'want', 'because', 'these',
  'give', 'most', 'being', 'been', 'have', 'were', 'been', 'does', 'done',
  // Urdu / Arabic / Persian function words
  'ہے', 'ہیں', 'میں', 'کہ', 'سے', 'کو', 'اور', 'نہیں', 'کیا', 'آپ', 'یہ', 'وہ'
  , 'پر', 'کا', 'کی', 'کے', 'ہو', 'گا', 'گی', 'تھا', 'تھی', 'تھے', 'بھی', 'لیکن'
  , 'است', 'که', 'در', 'به', 'از', 'را', 'این', 'آن', 'برای', 'با', 'هم', 'می'
  , 'في', 'من', 'على', 'إلى', 'عن', 'أن', 'إن', 'هذا', 'هذه', 'كان', 'مع',
]);

const WORD = /[\p{L}\p{M}][\p{L}\p{M}'’-]*/gu;

const norm = (s) => String(s).replace(/\s+/g, ' ').trim();
const stripMarks = (s) => norm(String(s).replace(/[\u064B-\u065F\u0670]/g, ''));

export function blockText(b) {
  if (!b) return '';
  if (b.kind === 'table') {
    return (b.rows || []).map((r) => r.map((c) => c.text || '').join(' | ')).join('\n');
  }
  if (b.kind === 'ul' || b.kind === 'ol') return (b.items || []).map((i) => i.text || '').join('\n');
  return b.text || '';
}

/** Flatten to reading units: {text, block, index, kind, level}. */
export function units(blocks) {
  const out = [];
  for (const b of blocks || []) {
    if (!b) continue;
    if (b.kind === 'ul' || b.kind === 'ol') {
      (b.items || []).forEach((it) => {
        if (it.text?.trim()) out.push({ text: norm(it.text), block: b, kind: 'list_item', level: null });
      });
      continue;
    }
    if (b.kind === 'table') {
      (b.rows || []).forEach((row) => {
        const text = norm(row.map((c) => c.text || '').join(' | '));
        if (text.replace(/\W/g, '')) out.push({ text, block: b, kind: 'table_row', level: null });
      });
      continue;
    }
    if (b.text?.trim()) out.push({ text: norm(b.text), block: b, kind: b.kind || 'text', level: b.level ?? null });
  }
  return out;
}

/** Sentence split that respects Urdu and Latin terminators and keeps offsets. */
export function sentences(blocks) {
  const out = [];
  let n = 0;
  for (const u of units(blocks)) {
    const parts = u.text.split(/(?<=[.!?۔؟])\s+/u).map(norm).filter(Boolean);
    for (const p of parts) {
      const words = (p.match(WORD) || []);
      if (!words.length) continue;
      out.push({ index: n++, text: p, words: words.length, block: u.block, kind: u.kind, level: u.level });
    }
  }
  return out;
}

const terms = (text) => (String(text).toLowerCase().match(WORD) || [])
  .filter((w) => w.length > 2 && !STOP.has(w) && !/^\d+$/.test(w));

function frequency(unitsList) {
  const f = new Map();
  for (const u of unitsList) {
    for (const w of terms(u.text)) f.set(w, (f.get(w) || 0) + 1);
  }
  return f;
}

const jaccard = (a, b) => {
  const A = new Set(a), B = new Set(b);
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  const union = A.size + B.size - inter;
  return union ? inter / union : 0;
};

/** Score every sentence: salient words, early position, heading support. */
function scoreSentences(list, freq, { titleTerms = new Set() } = {}) {
  const maxF = Math.max(1, ...freq.values());
  return list.map((s, i) => {
    const t = terms(s.text);
    if (!t.length) return { ...s, score: 0 };
    let score = 0;
    for (const w of t) score += (freq.get(w) || 0) / maxF;
    score /= Math.sqrt(t.length) + 1;
    // first third of the page carries the thesis; headings carry structure
    score += Math.max(0, 1 - i / Math.max(12, list.length)) * 0.35;
    if (s.kind === 'heading' || s.kind === 'title') score += 0.5;
    if (s.kind === 'page_header' || s.kind === 'page_footer') score -= 0.35;
    if (titleTerms.size) {
      const overlap = t.filter((w) => titleTerms.has(w)).length;
      score += (overlap / titleTerms.size) * 0.3;
    }
    // very short sentences are usually labels, very long ones rarely make a
    // useful bullet
    if (s.words < 5) score *= 0.6;
    if (s.words > 55) score *= 0.7;
    return { ...s, score };
  });
}

function titleOf(blocks) {
  const first = (blocks || []).find((b) => b.kind === 'title' || b.kind === 'heading');
  return first ? blockText(first).split('\n')[0] : '';
}

/** Extractive summary, in reading order, diverse enough to be worth reading. */
export function summarize(blocks, { max = 7 } = {}) {
  const all = sentences(blocks);
  if (!all.length) return { title: titleOf(blocks), sentences: [], text: '' };
  const freq = frequency(all);
  const title = titleOf(blocks);
  const titleTerms = new Set(terms(title));
  const scored = scoreSentences(all, freq, { titleTerms }).sort((a, b) => b.score - a.score);

  const picked = [];
  for (const s of scored) {
    if (picked.length >= max) break;
    if (s.text.length < 25) continue;
    if (picked.some((p) => jaccard(terms(p.text), terms(s.text)) > 0.55)) continue;
    picked.push(s);
  }
  picked.sort((a, b) => a.index - b.index);
  return {
    title,
    sentences: picked.map((s) => ({ text: s.text, index: s.index, score: +s.score.toFixed(3) })),
    text: picked.map((s) => s.text).join(' '),
    coverage: +(picked.reduce((n, s) => n + s.words, 0) / Math.max(1, all.reduce((n, s) => n + s.words, 0))).toFixed(2),
  };
}

/** The same scoring, but returned as terse bullets. */
export function keyPoints(blocks, { max = 6 } = {}) {
  const s = summarize(blocks, { max });
  return s.sentences.map((x) => terse(x.text));
}

function terse(text) {
  const t = norm(text)
    .replace(/^(however|moreover|furthermore|therefore|in addition|also|additionally)[,:]?\s+/i, '')
    .replace(/\s*\([^)]{0,80}\)\s*/g, ' ');
  return t.length > 180 ? t.slice(0, 177).replace(/\s+\S*$/, '') + '…' : t;
}

/** Headings in order, with their level. Empty when the page has none. */
export function outline(blocks) {
  const out = [];
  for (const b of blocks || []) {
    if (b.kind === 'title') out.push({ level: 0, text: norm(blockText(b)), id: b.id });
    else if (b.kind === 'heading') out.push({ level: Number(b.level) || 1, text: norm(blockText(b)), id: b.id });
  }
  return out;
}

const MONTHS = /\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\b/i;
const DATE_PATTERNS = [
  /\b\d{4}-\d{2}-\d{2}\b/g,
  /\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b/g,
  /\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?,?\s+\d{2,4}\b/gi,
  /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2},?\s+\d{2,4}\b/gi,
  /\b\d{4}\b(?=\s*(?:ء|عیسوی|ہجری))/g,
  // Month + year without a day ("January 2027") and quarter + year ("Q3 2026"),
  // both common in reports and neither matched by the day-first patterns above.
  /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{4}\b/gi,
  /\b(?:q[1-4]|h[12])\s*\d{4}\b/gi,
];

/** Dates, money, numbers, addresses, names — the things people highlight. */
export function entities(text) {
  const s = String(text || '');
  const dates = new Set();
  for (const re of DATE_PATTERNS) for (const m of s.match(re) || []) dates.add(norm(m));
  const money = new Set();
  for (const m of s.match(/(?:[$€£₨₹]|usd|eur|gbp|pkr|inr|rs\.?)\s?\d[\d,.]*(?:\s?(?:million|billion|thousand|k|m|bn))?/gi) || []) money.add(norm(m));
  for (const m of s.match(/\b\d[\d,.]*\s?(?:million|billion|thousand|percent|%)/gi) || []) money.add(norm(m));
  const urls = new Set(s.match(/\bhttps?:\/\/[^\s)>\]]+/g) || []);
  const emails = new Set(s.match(/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g) || []);
  const numbers = new Set((s.match(/\b\d[\d,.]{2,}\b/g) || []).filter((n) => !dates.has(n)).slice(0, 20));

  // Names: capitalised sequences that are not sentence starts or headings.
  const names = new Set();
  for (const line of s.split(/\n+/)) {
    const m = line.match(/\b([A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,}){1,3})\b/g) || [];
    for (const n of m) {
      if (MONTHS.test(n)) continue;
      if (/^(The|This|That|These|Those|In|On|At|For|From|With|And|But|When|While|After|Before|However|Figure|Table|Section|Chapter|Page)\b/.test(n)) continue;
      names.add(n);
    }
  }
  return {
    dates: [...dates].slice(0, 12),
    money: [...money].slice(0, 12),
    numbers: [...numbers],
    urls: [...urls].slice(0, 8),
    emails: [...emails].slice(0, 8),
    names: [...names].slice(0, 16),
  };
}

const DEF = [
  /^(?<term>[A-Z][^.:\n]{2,60}?)\s+(?:is|are|was|were)\s+(?:defined as|known as|called)\s+(?<def>.{10,240})/i,
  /^(?<term>[A-Z][^.:\n]{2,60}?)\s+(?:refers to|means|stands for|describes)\s+(?<def>.{10,240})/i,
  /^(?<term>[A-Z][^.:\n]{2,60}?)\s*(?:—|–|:)\s+(?<def>.{10,240})/,
  /^(?<term>[^:\n]{2,60}?)\s*[:：]\s*(?<def>[^.۔]{10,240})/,
];

/** Definitions the page states explicitly — never invented ones. */
export function definitions(blocks) {
  const out = [];
  for (const s of sentences(blocks)) {
    for (const re of DEF) {
      const m = s.text.match(re);
      if (m?.groups?.term && m.groups.def) {
        out.push({ term: norm(m.groups.term), definition: norm(m.groups.def), index: s.index });
        break;
      }
    }
    if (out.length >= 12) break;
  }
  return out;
}

const TYPES = [
  ['invoice', /\b(invoice|bill to|invoice no|amount due|subtotal|tax|total due|payment terms)\b/gi],
  ['receipt', /\b(receipt|thank you for your purchase|cash|change due|card ending)\b/gi],
  ['form', /\b(form|please print|signature|date of birth|applicant|checkbox)\b/gi],
  ['letter', /\b(dear\s+\w+|sincerely|yours faithfully|yours sincerely|best regards)\b/gi],
  ['research paper', /\b(abstract|introduction|methodology|related work|conclusion|references|doi|et al\.)\b/gi],
  ['report', /\b(executive summary|quarterly|annual report|findings|recommendations|kpi)\b/gi],
  ['slides', /\b(slide \d+|agenda|takeaways|next steps)\b/gi],
  ['notes', /\b(todo|to-do|action items|notes|follow up|agenda item)\b/gi],
];

export function classify(blocks) {
  const text = units(blocks).map((u) => u.text).join('\n');
  let best = { type: 'document', score: 0, marks: [] };
  for (const [type, re] of TYPES) {
    const hits = text.match(re) || [];
    const score = hits.length;
    if (score > best.score) best = { type, score, marks: [...new Set(hits.map((h) => h.toLowerCase()))].slice(0, 5) };
  }
  return best;
}

/** Reading statistics, with a reading speed that respects the script. */
export function readingStats(blocks) {
  const all = units(blocks);
  const text = all.map((u) => u.text).join('\n');
  const latinWords = (text.match(/\b[A-Za-z][A-Za-z'’-]*/g) || []).length;
  const arabicWords = (text.match(/[\u0600-\u06FF]+/g) || []).length;
  const words = latinWords + arabicWords;
  const sents = sentences(blocks).length;
  const minutes = (latinWords / 220) + (arabicWords / 160);
  const headings = (blocks || []).filter((b) => b.kind === 'heading' || b.kind === 'title').length;
  const tables = (blocks || []).filter((b) => b.kind === 'table').length;
  return { words, sentences: sents, headings, tables, minutes: Math.max(1, Math.round(minutes * 10) / 10), chars: text.length };
}

/**
 * Answer a question by retrieval, not generation. Returns the sentences that
 * actually contain the answer with their provenance, or null when nothing in
 * the document supports an answer. That "null" is the important part: a
 * retrieval system that always answers is a liar.
 */
export function answer(question, blocks, { max = 3 } = {}) {
  const q = terms(question);
  if (!q.length) return { answer: null, reason: 'The question has no searchable words.' };
  const all = sentences(blocks);
  if (!all.length) return { answer: null, reason: 'There is no text to search yet.' };
  const docFreq = new Map();
  const docTerms = all.map((s) => new Set(terms(s.text)));
  for (const set of docTerms) for (const w of set) docFreq.set(w, (docFreq.get(w) || 0) + 1);
  const N = all.length;
  const idf = (w) => Math.log(1 + N / (1 + (docFreq.get(w) || 0)));

  const scored = all.map((s, i) => {
    const t = new Set(docTerms[i]);
    let score = 0;
    for (const w of q) {
      if (t.has(w)) score += idf(w);
      else if ([...t].some((x) => x.startsWith(w) || w.startsWith(x))) score += idf(w) * 0.5;
    }
    score /= Math.sqrt(q.length);
    // a sentence carrying two query terms is worth much more than one word
    const covered = q.filter((w) => [...t].some((x) => x === w || x.startsWith(w))).length;
    score *= 1 + covered * 0.35;
    return { ...s, score, covered };
  }).filter((s) => s.covered > 0 && s.score > 0.15)
    .sort((a, b) => b.score - a.score);

  if (!scored.length) return { answer: null, reason: 'Nothing in this document mentions those words.', question };
  const top = scored[0];
  const chosen = [top];
  for (const s of scored.slice(1)) {
    if (chosen.length >= max) break;
    if (jaccard(terms(top.text), terms(s.text)) < 0.6) chosen.push(s);
  }
  chosen.sort((a, b) => a.index - b.index);
  return {
    question,
    answer: chosen.map((s) => s.text).join(' '),
    sentences: chosen.map((s) => ({ text: s.text, index: s.index, score: +s.score.toFixed(3) })),
    confidence: Math.min(0.95, 0.35 + (top.covered / q.length) * 0.6),
    terms: q,
  };
}

/** Vocabulary and study material: salient terms with the sentence that uses them. */
export function studyNotes(blocks, { maxTerms = 12 } = {}) {
  const all = sentences(blocks);
  const freq = frequency(all);
  const ranked = [...freq.entries()]
    .filter(([w, n]) => n >= 2 && w.length > 3)
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxTerms);
  const vocab = ranked.map(([word, count]) => {
    const context = all.find((s) => terms(s.text).includes(word));
    return { word, count, context: context ? terse(context.text) : '' };
  });
  return {
    vocab,
    definitions: definitions(blocks),
    entities: entities(units(blocks).map((u) => u.text).join('\n')),
    summary: summarize(blocks, { max: 4 }),
    outline: outline(blocks),
  };
}
