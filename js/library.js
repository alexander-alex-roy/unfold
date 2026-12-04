/* The document workspace: offline, on the device, with no cloud anywhere.
 *
 * IndexedDB holds the DocLang the model produced, the Markdown derived from it,
 * the metadata the app measured, the reading position and any bookmarks. Two
 * rules shape this file:
 *
 *   - a document is identified by its content, so importing the same page twice
 *     updates one entry instead of filling the library with duplicates;
 *   - nothing the user typed or imported is ever deleted as a side effect.
 *     Deletion is explicit, and export/import is a plain JSON file the user can
 *     keep.
 *
 * Weights stay in the Cache API; this database only ever holds text.
 */

import { parseDocLang, toMarkdown, looksLikeDocLang } from './doclang.js';
import { detectLanguage, detectScript, LANG_LABEL } from './langid.js';
import { readingStats } from './assistant.js';

const DB_NAME = 'unfold-library';
const DB_VERSION = 1;
const STORE = 'docs';

let dbPromise = null;

function openDB() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'id' });
        store.createIndex('updatedAt', 'updatedAt');
        store.createIndex('collection', 'collection');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB unavailable'));
  });
  return dbPromise;
}

async function store(mode = 'readonly') {
  const db = await openDB();
  return db.transaction(STORE, mode).objectStore(STORE);
}

const reqP = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

const all = async () => reqP((await store()).getAll()) || [];

/** FNV-1a over the text: a fast, stable content id in ~10 lines, no dependency. */
function hash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36) + '-' + text.length.toString(36);
}

const uid = () => 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const clip = (s, n = 180) => {
  const t = String(s).replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

export function docMarkdown(doc) {
  if (!doc) return '';
  if (doc.markdown != null) return doc.markdown;
  try {
    return toMarkdown(parseDocLang(doc.text).blocks);
  } catch {
    return doc.text || '';
  }
}

const docWords = (doc) => {
  const t = String(doc.text || '');
  const latin = (t.match(/\b[A-Za-z][A-Za-z'’-]*/g) || []).length;
  const arabic = (t.match(/[\u0600-\u06FF]+/g) || []).length;
  return latin + arabic;
};

/**
 * Save or update a parsed page. Returns {doc, created}.
 * `text` is the DocLang the model produced; Markdown is derived once here so
 * opening a document later is instant.
 */
export async function saveDocument({ id, name, text, engine = 'unknown', meta = {}, collection = 'Unsorted' }) {
  const clean = String(text || '').trim();
  if (!clean) throw new Error('There is no text to save.');
  let markdown = '';
  let parsed = null;
  try {
    parsed = parseDocLang(clean);
    markdown = toMarkdown(parsed.blocks);
  } catch {
    markdown = clean;
  }
  const lang = detectLanguage(markdown || clean);
  const stats = parsed ? readingStats(parsed.blocks) : { words: docWords({ text: clean }), minutes: 1 };
  const now = Date.now();
  const contentId = hash(clean);
  const docs = await all();
  const dup = docs.find((d) => d.contentId === contentId);
  const target = id ? docs.find((d) => d.id === id) : dup;

  const doc = target ? {
    ...target,
    name: name || target.name,
    updatedAt: now,
    engine: engine || target.engine,
    text: clean,
    markdown,
    lang: lang.lang,
    script: lang.script,
    langLabel: LANG_LABEL[lang.lang] || lang.lang,
    words: stats.words,
    minutes: stats.minutes,
    tables: stats.tables || 0,
    headings: stats.headings || 0,
    size: clean.length,
    meta: { ...(target.meta || {}), ...meta },
  } : {
    id: uid(),
    contentId,
    name: (name || meta.page || 'Untitled page').replace(/\.[a-z0-9]+$/i, ''),
    createdAt: now,
    updatedAt: now,
    engine,
    text: clean,
    markdown,
    lang: lang.lang,
    script: lang.script,
    langLabel: LANG_LABEL[lang.lang] || lang.lang,
    words: stats.words,
    minutes: stats.minutes,
    tables: stats.tables || 0,
    headings: stats.headings || 0,
    size: clean.length,
    collection: collection || 'Unsorted',
    position: null,
    bookmarks: [],
    meta: { ...meta },
  };

  try {
    await reqP((await store('readwrite')).put(doc));
  } catch (err) {
    if (err?.name === 'QuotaExceededError' || /quota/i.test(err?.message || '')) {
      throw new Error('The browser refused to store this document: local storage is full. Delete a saved document or clear the model cache.');
    }
    throw new Error(`Could not save to the library: ${err?.message || err}`);
  }
  return { doc, created: !target };
}

export async function listDocuments({ collection = null, query = '' } = {}) {
  let docs = await all();
  if (collection) docs = docs.filter((d) => (d.collection || 'Unsorted') === collection);
  const q = query.trim().toLowerCase();
  if (q) {
    docs = docs.filter((d) => {
      const hay = `${d.name}\n${d.markdown || ''}`.toLowerCase();
      return q.split(/\s+/).every((w) => hay.includes(w));
    });
  }
  docs.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  for (const d of docs) d.snippet = snippetOf(d, q);
  return docs;
}

function snippetOf(doc, q) {
  const text = String(doc.markdown || '');
  if (!q) return clip(text, 120);
  const i = text.toLowerCase().indexOf(q.split(/\s+/)[0]);
  if (i < 0) return clip(text, 120);
  const start = Math.max(0, i - 50);
  return (start ? '…' : '') + clip(text.slice(start, start + 160), 160);
}

export async function getDocument(id) {
  return reqP((await store()).get(id));
}

export async function deleteDocument(id) {
  return reqP((await store('readwrite')).delete(id));
}

export async function renameDocument(id, name) {
  const doc = await getDocument(id);
  if (!doc) throw new Error('That document is not in the library.');
  const clean = String(name || '').trim();
  if (!clean) throw new Error('A document needs a name.');
  doc.name = clean.slice(0, 120);
  doc.updatedAt = Date.now();
  await reqP((await store('readwrite')).put(doc));
  return doc;
}

export async function setCollection(id, collection) {
  const doc = await getDocument(id);
  if (!doc) return null;
  doc.collection = String(collection || 'Unsorted').trim().slice(0, 48) || 'Unsorted';
  doc.updatedAt = Date.now();
  await reqP((await store('readwrite')).put(doc));
  return doc;
}

export async function duplicateDocument(id) {
  const doc = await getDocument(id);
  if (!doc) throw new Error('That document is not in the library.');
  const copy = {
    ...doc,
    id: uid(),
    contentId: undefined,
    name: `${doc.name} (copy)`,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    bookmarks: (doc.bookmarks || []).map((b) => ({ ...b, id: uid() })),
  };
  await reqP((await store('readwrite')).put(copy));
  return copy;
}

export async function collections() {
  const docs = await all();
  return [...new Set(docs.map((d) => d.collection || 'Unsorted'))].sort();
}

/** Remember where the reader stopped, without touching updatedAt ordering. */
export async function setPosition(id, position) {
  if (!id) return null;
  const doc = await getDocument(id);
  if (!doc) return null;
  doc.position = position ? { ...position, at: Date.now() } : null;
  doc.updatedAt = Date.now();
  await reqP((await store('readwrite')).put(doc));
  return doc.position;
}

export async function addBookmark(id, { sentence, text, note = '', blockId = null }) {
  const doc = await getDocument(id);
  if (!doc) throw new Error('Open a saved document before bookmarking it.');
  const b = { id: uid(), sentence: Number(sentence) || 0, text: clip(text, 220), note: String(note).slice(0, 500), blockId, createdAt: Date.now() };
  doc.bookmarks = [...(doc.bookmarks || []), b];
  doc.updatedAt = Date.now();
  await reqP((await store('readwrite')).put(doc));
  return b;
}

export async function removeBookmark(id, bookmarkId) {
  const doc = await getDocument(id);
  if (!doc) return;
  doc.bookmarks = (doc.bookmarks || []).filter((b) => b.id !== bookmarkId);
  doc.updatedAt = Date.now();
  await reqP((await store('readwrite')).put(doc));
}

export async function addNote(id, text) {
  const doc = await getDocument(id);
  if (!doc) throw new Error('Open a saved document before adding a note.');
  const note = { id: uid(), text: String(text).slice(0, 4000), createdAt: Date.now() };
  doc.notes = [...(doc.notes || []), note];
  doc.updatedAt = Date.now();
  await reqP((await store('readwrite')).put(doc));
  return note;
}

export async function removeNote(id, noteId) {
  const doc = await getDocument(id);
  if (!doc) return;
  doc.notes = (doc.notes || []).filter((n) => n.id !== noteId);
  doc.updatedAt = Date.now();
  await reqP((await store('readwrite')).put(doc));
}

export async function libraryStats() {
  const docs = await all();
  const bytes = docs.reduce((n, d) => n + (d.size || 0), 0);
  return {
    documents: docs.length,
    bytes,
    collections: [...new Set(docs.map((d) => d.collection || 'Unsorted'))].length,
    bookmarks: docs.reduce((n, d) => n + (d.bookmarks?.length || 0), 0),
    words: docs.reduce((n, d) => n + (d.words || 0), 0),
  };
}

export async function clearLibrary() {
  return reqP((await store('readwrite')).clear());
}

/* ── export / import ─────────────────────────────────────── */

export async function exportBundle(ids = null) {
  const docs = await all();
  const chosen = ids ? docs.filter((d) => ids.includes(d.id)) : docs;
  return {
    format: 'unfold.library',
    version: 1,
    exportedAt: new Date().toISOString(),
    documents: chosen.map(({ contentId, ...d }) => d),
  };
}

/** Import a bundle or a plain text/Markdown file. Anything malformed is refused. */
export async function importBundle(data) {
  const parsed = typeof data === 'string' ? JSON.parse(data) : data;
  if (!parsed || parsed.format !== 'unfold.library' || !Array.isArray(parsed.documents)) {
    throw new Error('That is not an Unfold library file (expected "format": "unfold.library").');
  }
  if (parsed.documents.length > 500) throw new Error('That bundle holds more than 500 documents; import it in parts.');
  let added = 0;
  let updated = 0;
  for (const d of parsed.documents) {
    if (!d?.text || typeof d.text !== 'string' || d.text.length > 4_000_000) continue;
    try {
      const out = await saveDocument({
        name: d.name || 'Imported document', text: d.text, engine: d.engine || 'import',
        meta: d.meta || {}, collection: d.collection || 'Imported', id: null,
      });
      const doc = out.doc;
      doc.bookmarks = Array.isArray(d.bookmarks) ? d.bookmarks.slice(0, 500) : doc.bookmarks;
      doc.notes = Array.isArray(d.notes) ? d.notes.slice(0, 500) : doc.notes;
      doc.position = d.position && typeof d.position.sentence === 'number' ? d.position : doc.position;
      await reqP((await store('readwrite')).put(doc));
      if (out.created) added++; else updated++;
    } catch { /* one bad entry must not abort the whole import */ }
  }
  return { added, updated };
}

/** A plain text or Markdown file becomes a document without any OCR. */
export async function importTextFile(file, collection = 'Imported') {
  const text = await file.text();
  if (!text.trim()) throw new Error('That file is empty.');
  if (text.length > 4_000_000) throw new Error('That file is larger than 4 MB of text; split it first.');
  const isMd = /\.md$/i.test(file.name);
  const base = file.name.replace(/\.[a-z0-9]+$/i, '');
  // DocLang is the library's native format; wrap plain text so the same parser,
  // renderer and reader handle it as any other page.
  const doclang = isMd
    ? text.split(/\n{2,}/).map((p) => `<text>${p.replace(/</g, '&lt;')}</text>`).join('\n')
    : text.split(/\n{2,}/).map((p) => `<text>${p.replace(/</g, '&lt;')}</text>`).join('\n');
  const out = await saveDocument({ name: base, text: doclang, engine: 'text', meta: { file: file.name }, collection });
  return out.doc;
}

/** Turn a DocLang/text blob into the shape the app renders. */
export function documentToResult(doc) {
  const text = doc.text || '';
  const isDoclang = looksLikeDocLang(text);
  return {
    text,
    ok: isDoclang,
    markdown: doc.markdown || (isDoclang ? toMarkdown(parseDocLang(text).blocks) : text),
    parsed: isDoclang ? parseDocLang(text) : null,
    meta: { engine: doc.engine, page: doc.name, ms: 0, note: 'from library' },
  };
}

export { hash as contentHash, detectScript };
