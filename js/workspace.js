/* The workspace surfaces: Library, Assistant and Reading settings.
 *
 * Three dialogs, one rule: everything they show is computed from the document
 * on this device. The Library is IndexedDB; the Assistant is the extractive
 * analysis in js/assistant.js; the reading settings are CSS variables the
 * reader obeys. No network, no model, no placeholder rows.
 */

import {
  listDocuments, getDocument, deleteDocument, renameDocument, duplicateDocument,
  setCollection, collections, addBookmark, removeBookmark, libraryStats,
  exportBundle, importBundle, importTextFile, setPosition, saveDocument, clearLibrary,
} from './library.js';
import { summarize, keyPoints, outline, entities, definitions, classify, studyNotes, readingStats, sentences } from './assistant.js';
import { LANG_LABEL, pronunciations, addPronunciation, removePronunciation } from './langid.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const kb = (b) => (b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.round(b / 1024) + ' KB');
const when = (t) => {
  if (!t) return '';
  const d = new Date(t);
  const s = (Date.now() - t) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return Math.round(s / 60) + ' min ago';
  if (s < 86400) return Math.round(s / 3600) + ' h ago';
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
};
const pct = (n) => Math.round(Math.max(0, Math.min(1, n)) * 100);

/* ── Library ─────────────────────────────────────────────── */

export function createLibrary({ openDocument, getDocId, setStatus }) {
  const sheet = $('#librarySheet');
  const search = $('#librarySearch');
  const collectionSel = $('#libraryCollection');
  const list = $('#libraryList');
  const empty = $('#libraryEmpty');
  const stats = $('#libraryStats');

  let query = '';
  let coll = '';
  let docs = [];
  let pendingTimer = null;

  async function refresh() {
    docs = await listDocuments({ query, collection: coll || null });
    const all = await libraryStats();
    const colls = await collections();
    collectionSel.innerHTML = ['<option value="">All collections</option>',
      ...colls.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`)].join('');
    collectionSel.value = coll;
    stats.textContent = `${all.documents} document${all.documents === 1 ? '' : 's'} · ${kb(all.bytes)} · ${all.bookmarks} bookmark${all.bookmarks === 1 ? '' : 's'} · ${all.words.toLocaleString()} words, all on this device`;
    render();
  }

  function render() {
    empty.hidden = docs.length > 0;
    list.innerHTML = docs.map((d) => {
      const bookmarks = d.bookmarks || [];
      const notes = d.notes || [];
      const pos = d.position?.sentence != null ? `resume at sentence ${d.position.sentence + 1}` : '';
      return `
      <article class="doc-card${d.id === getDocId() ? ' current' : ''}" data-id="${esc(d.id)}">
        <div class="doc-card-main">
          <h3>${esc(d.name)}</h3>
          <p class="doc-meta">
            <span>${esc(when(d.updatedAt))}</span>
            <span>${esc(d.langLabel || LANG_LABEL[d.lang] || d.lang || '—')}</span>
            <span>${d.words?.toLocaleString() || 0} words</span>
            <span>${d.minutes ? '~' + d.minutes + ' min read' : ''}</span>
            <span>${esc(d.engine)}</span>
            ${d.collection ? `<span class="tag">${esc(d.collection)}</span>` : ''}
            ${pos ? `<span class="tag accent">${esc(pos)}</span>` : ''}
          </p>
          <p class="doc-snippet">${esc(d.snippet || '')}</p>
          <div class="doc-actions">
            <button class="chip on" data-act="open" data-id="${esc(d.id)}" type="button">Open</button>
            <button class="chip" data-act="bookmark" data-id="${esc(d.id)}" type="button">Bookmark (${bookmarks.length})</button>
            <button class="chip" data-act="export" data-id="${esc(d.id)}" type="button">Export</button>
            <button class="chip" data-act="duplicate" data-id="${esc(d.id)}" type="button">Duplicate</button>
            <button class="chip" data-act="rename" data-id="${esc(d.id)}" type="button">Rename</button>
            <button class="chip" data-act="collection" data-id="${esc(d.id)}" type="button">Move</button>
            <button class="chip" data-act="delete" data-id="${esc(d.id)}" type="button">Delete</button>
          </div>
          ${(bookmarks.length || notes.length) ? `<details class="doc-marks"><summary>${bookmarks.length} bookmark${bookmarks.length === 1 ? '' : 's'}${notes.length ? ` · ${notes.length} note${notes.length === 1 ? '' : 's'}` : ''}</summary>
            <ul>${bookmarks.map((b) => `<li><button class="link-btn" data-act="goto" data-id="${esc(d.id)}" data-sentence="${b.sentence}" type="button">sentence ${b.sentence + 1}</button> ${esc(b.text)}</li>`).join('')}
            ${notes.map((n) => `<li class="note">${esc(n.text)}</li>`).join('')}</ul></details>` : ''}
        </div>
      </article>`;
    }).join('');
  }

  async function openDoc(id, sentence = null) {
    const doc = await getDocument(id);
    if (!doc) { setStatus('That document is no longer in the library.', 'err'); return; }
    await openDocument(doc, { sentence });
    sheet.close();
  }

  sheet.addEventListener('click', async (e) => {
    if (e.target === sheet) { sheet.close(); return; }
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const { act, id } = btn.dataset;
    if (act === 'open') await openDoc(id);
    else if (act === 'goto') await openDoc(id, Number(btn.dataset.sentence));
    else if (act === 'bookmark') {
      const doc = await getDocument(id);
      const s = doc?.bookmarks?.slice(-1)[0];
      if (!s) { setStatus('Open the document and use the bookmark button while reading — bookmarks point at a sentence.'); return; }
      await removeBookmark(id, s.id);
      await refresh();
      setStatus('Last bookmark removed.');
    } else if (act === 'export') {
      const bundle = await exportBundle([id]);
      const doc = bundle.documents[0];
      const blob = new Blob([doc.markdown || doc.text], { type: 'text/markdown;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${doc.name.replace(/[^\w\-]+/g, '-').toLowerCase()}.md`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      setStatus('Document exported as Markdown.');
    } else if (act === 'duplicate') {
      await duplicateDocument(id);
      await refresh();
      setStatus('Document duplicated.');
    } else if (act === 'rename') {
      const doc = await getDocument(id);
      const name = prompt('Document name', doc?.name || '');
      if (name) { await renameDocument(id, name); await refresh(); setStatus('Renamed.'); }
    } else if (act === 'collection') {
      const doc = await getDocument(id);
      const c = prompt('Collection (or leave blank for Unsorted)', doc?.collection || '');
      if (c !== null) { await setCollection(id, c); await refresh(); setStatus('Moved.'); }
    } else if (act === 'delete') {
      const doc = await getDocument(id);
      if (!doc) return;
      if (!confirm(`Delete “${doc.name}” from this device? This cannot be undone.`)) return;
      await deleteDocument(id);
      await refresh();
      setStatus('Document deleted.');
    }
  });

  const debounce = () => { clearTimeout(pendingTimer); pendingTimer = setTimeout(refresh, 120); };
  search.addEventListener('input', () => { query = search.value; debounce(); });
  collectionSel.addEventListener('change', () => { coll = collectionSel.value; refresh(); });

  $('#libraryImport').addEventListener('click', () => $('#libraryImportFile').click());
  $('#libraryImportFile').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      if (/\.json$/i.test(file.name)) {
        const out = await importBundle(await file.text());
        setStatus(`Imported ${out.added} new and ${out.updated} existing document${out.added + out.updated === 1 ? '' : 's'}.`);
      } else {
        const doc = await importTextFile(file);
        setStatus(`“${doc.name}” imported — open it from the library.`);
      }
      await refresh();
    } catch (err) {
      setStatus(err.message || 'Import failed.', 'err');
    }
  });

  $('#libraryExport').addEventListener('click', async () => {
    const bundle = await exportBundle();
    if (!bundle.documents.length) { setStatus('The library is empty — nothing to export.'); return; }
    const blob = new Blob([JSON.stringify(bundle, null, 1)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'unfold-library.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    setStatus(`Exported ${bundle.documents.length} document${bundle.documents.length === 1 ? '' : 's'}.`);
  });

  $('#libraryClose').addEventListener('click', () => sheet.close());

  return {
    async open() {
      await refresh();
      if (!sheet.open) sheet.showModal();
    },
    refresh,
    async rememberPosition(docId, position) {
      if (docId) await setPosition(docId, position);
    },
  };
}

/* ── Assistant ───────────────────────────────────────────── */

export function createAssistant({ getParsed, getMeta, setStatus, copy }) {
  const sheet = $('#assistantSheet');
  const out = $('#assistantOut');
  const q = $('#assistantQuestion');
  const statsEl = $('#assistantStats');
  let last = { kind: 'summary', data: null };

  const parsedBlocks = () => getParsed()?.blocks || [];

  function renderStats() {
    const blocks = parsedBlocks();
    if (!blocks.length) { statsEl.textContent = 'Parse a page first — the assistant works on the text Unfold recovered.'; return; }
    const st = readingStats(blocks);
    const n = (v, one, many = one + 's') => `${v.toLocaleString()} ${v === 1 ? one : many}`;
    statsEl.textContent = `${n(st.words, 'word')} · ${n(st.sentences, 'sentence')} · ${n(st.headings, 'heading')} · ${n(st.tables, 'table')} · ~${st.minutes} min read`;
  }

  function copyBtn(label, text) {
    return `<button class="chip" data-copy="${esc(text.slice(0, 4000))}" type="button">Copy ${esc(label)}</button>`;
  }

  function render(result) {
    out.innerHTML = result;
    renderStats();
  }

  function run(kind) {
    const blocks = parsedBlocks();
    if (!blocks.length) { render('<div class="placeholder"><p>Parse a page first.</p></div>'); return; }
    if (kind === 'summary') {
      const s = summarize(blocks, { max: 7 });
      last = { kind, data: s };
      render(`<h3>Summary</h3><p class="opt-note">Extractive — these are the page's own sentences, chosen by salience and kept in reading order. Not a generated abstract.</p>
        <ol class="assistant-list">${s.sentences.map((x) => `<li>${esc(x.text)}</li>`).join('') || '<li>No sentences found.</li>'}</ol>
        <p class="sheet-note">covers ${pct(s.coverage)}% of the page's words. ${copyBtn('summary', s.text)}</p>`);
    } else if (kind === 'points') {
      const pts = keyPoints(blocks, { max: 7 });
      last = { kind, data: pts };
      render(`<h3>Key points</h3><ul class="assistant-list">${pts.map((p) => `<li>${esc(p)}</li>`).join('') || '<li>Nothing found.</li>'}</ul>
        <p class="sheet-note">${copyBtn('points', pts.map((p) => '• ' + p).join('\n'))}</p>`);
    } else if (kind === 'outline') {
      const o = outline(blocks);
      last = { kind, data: o };
      render(`<h3>Outline</h3>${o.length ? `<ol class="assistant-outline">${o.map((h) => `<li style="margin-left:${Math.min(4, h.level) * 14}px">${esc(h.text)}</li>`).join('')}</ol>` : '<p>This page has no headings — nothing to outline.</p>'}
        <p class="sheet-note">Built from the heading structure the OCR recovered, not from a model.</p>${o.length ? copyBtn('outline', o.map((h) => h.text).join('\n')) : ''}`);
    } else if (kind === 'entities') {
      const e = entities(blocks.map((b) => b.text || '').join('\n'));
      last = { kind, data: e };
      const group = (title, items) => items.length ? `<h4>${title}</h4><div class="chips">${items.map((x) => `<span class="chip">${esc(x)}</span>`).join('')}</div>` : '';
      render(`<h3>Key facts</h3>
        ${group('Dates', e.dates)}${group('Money', e.money)}${group('Names', e.names)}${group('Numbers', e.numbers)}${group('Links', e.urls)}${group('Emails', e.emails)}
        ${(!e.dates.length && !e.names.length && !e.money.length && !e.numbers.length) ? '<p>No dates, names or figures were recognised on this page.</p>' : ''}
        <p class="sheet-note">Regex and capitalisation heuristics. A name in all lowercase, or a date written in words, will be missed — that is the honest limit of doing this without a model.</p>`);
    } else if (kind === 'definitions') {
      const d = definitions(blocks);
      last = { kind, data: d };
      render(`<h3>Definitions</h3>${d.length ? `<dl class="assistant-defs">${d.map((x) => `<dt>${esc(x.term)}</dt><dd>${esc(x.definition)}</dd>`).join('')}</dl>` : '<p>This page does not state any definitions in the forms Unfold recognises (“X is…”, “X means…”, “X: …”). It will not invent them.</p>'}`);
    } else if (kind === 'notes') {
      const s = studyNotes(blocks);
      last = { kind, data: s };
      render(`<h3>Study notes</h3>
        <h4>Vocabulary</h4>
        <table class="compare"><thead><tr><th>Term</th><th>×</th><th>In context</th></tr></thead><tbody>
        ${s.vocab.map((v) => `<tr><td>${esc(v.word)}</td><td>${v.count}</td><td>${esc(v.context)}</td></tr>`).join('') || '<tr><td colspan="3">Not enough repeated terms.</td></tr>'}
        </tbody></table>
        <h4>Definitions</h4>${s.definitions.length ? `<ul class="assistant-list">${s.definitions.map((x) => `<li><b>${esc(x.term)}</b> — ${esc(x.definition)}</li>`).join('')}</ul>` : '<p class="opt-note">None stated explicitly.</p>'}
        <p class="sheet-note">Terms are ranked by frequency after stop-word removal; context is the first sentence that uses each. ${copyBtn('notes', s.vocab.map((v) => `${v.word}: ${v.context}`).join('\n'))}</p>`);
    } else if (kind === 'classify') {
      const c = classify(blocks);
      last = { kind, data: c };
      render(`<h3>Document type</h3><p class="assistant-type">${esc(c.type)}</p>
        <p class="opt-note">${c.score ? `Matched ${c.marks.map((m) => `“${esc(m)}”`).join(', ')}.` : 'No type markers matched; reported as a plain document.'}</p>
        <p class="sheet-note">A keyword classifier over the recovered text. It is a hint, not an authority.</p>`);
    }
  }

  function ask(question) {
    const blocks = parsedBlocks();
    if (!blocks.length) { out.innerHTML = '<div class="placeholder"><p>Parse a page first.</p></div>'; return; }
    if (!question.trim()) { setStatus('Type a question first.'); return; }
    const r = answers(blocks, question.trim());
    if (!r) { render('<p>No answer found.</p>'); return; }
    last = { kind: 'qa', data: r };
    render(`<h3>Answer</h3><p class="assistant-answer">${esc(r.text)}</p>
      <p class="opt-note">Found by retrieval in this document (confidence ${pct(r.confidence)}%). It quotes the page rather than generating anything. ${copyBtn('answer', r.text)}</p>
      <h4>Sources</h4><ol class="assistant-list">${r.sources.map((s) => `<li>${esc(s.text)}</li>`).join('')}</ol>`);
  }

  // A tiny adapter so the question UI reads the same helper used by tests.
  function answers(blocks, question) {
    const s = sentences(blocks);
    const q = [...new Set((question.toLowerCase().match(/[\p{L}\p{M}][\p{L}\p{M}'’-]*/gu) || []).filter((w) => w.length > 2))];
    if (!q.length || !s.length) return null;
    const scored = s.map((x) => {
      const words = new Set((x.text.toLowerCase().match(/[\p{L}\p{M}][\p{L}\p{M}'’-]*/gu) || []));
      const hit = q.filter((w) => words.has(w) || [...words].some((y) => y.startsWith(w))).length;
      return { ...x, hit, score: hit / Math.sqrt(q.length) };
    }).filter((x) => x.hit > 0).sort((a, b) => b.score - a.score);
    if (!scored.length) return null;
    const top = scored.slice(0, 3);
    return {
      text: top.map((x) => x.text).join(' '),
      sources: top,
      confidence: Math.min(0.95, (top[0].hit / q.length) * 0.75 + (top.length > 1 ? 0.15 : 0)),
    };
  }

  $('#assistantTabs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-a]');
    if (b) run(b.dataset.a);
  });
  $('#assistantAsk').addEventListener('click', () => ask(q.value));
  q.addEventListener('keydown', (e) => { if (e.key === 'Enter') ask(q.value); });
  out.addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-copy]');
    if (!b) return;
    if (copy) await copy(b.dataset.copy);
    else { try { await navigator.clipboard.writeText(b.dataset.copy); setStatus('Copied.'); } catch { setStatus('Clipboard blocked.', 'err'); } }
  });
  $('#assistantClose').addEventListener('click', () => sheet.close());

  return {
    open(kind = 'summary') {
      if (!sheet.open) sheet.showModal();
      run(kind);
    },
    refresh: renderStats,
  };
}

/* ── Reading settings and pronunciation ──────────────────── */

const READ_KEY = 'unfold.reading.v1';
const DEFAULTS = { size: 15, line: 1.62, space: 0, width: 46, focus: false, dyslexia: false, contrast: false, mixedRoute: true };

export function readSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(READ_KEY) || 'null');
    return { ...DEFAULTS, ...(saved || {}) };
  } catch { return { ...DEFAULTS }; }
}

export function applyReadSettings(s = readSettings()) {
  const root = document.documentElement;
  root.style.setProperty('--read-size', `${s.size}px`);
  root.style.setProperty('--read-line', s.line);
  root.style.setProperty('--read-space', `${s.space}px`);
  root.style.setProperty('--read-width', `${s.width}ch`);
  root.classList.toggle('dyslexia', !!s.dyslexia);
  root.classList.toggle('contrast', !!s.contrast);
  document.body.classList.toggle('focus-mode', !!s.focus);
  return s;
}

export function createReadingSheet({ setStatus, onChange }) {
  const sheet = $('#readSheet');
  let s = applyReadSettings();

  const save = (patch) => {
    s = applyReadSettings({ ...s, ...patch });
    try { localStorage.setItem(READ_KEY, JSON.stringify(s)); } catch {}
    render();
    onChange?.(s);
  };

  function render() {
    $('#readSize').value = s.size;
    $('#readLine').value = s.line;
    $('#readSpace').value = s.space;
    $('#readWidth').value = s.width;
    $('#readSizeVal').textContent = `${s.size}px`;
    $('#readLineVal').textContent = Number(s.line).toFixed(2);
    $('#readSpaceVal').textContent = `${s.space}px`;
    $('#readWidthVal').textContent = `${s.width}ch`;
    $('#readFocus').classList.toggle('on', !!s.focus);
    $('#readDyslexia').classList.toggle('on', !!s.dyslexia);
    $('#readContrast').classList.toggle('on', !!s.contrast);
    $('#readMixed')?.classList.toggle('on', s.mixedRoute !== false);
    renderPron();
  }

  function renderPron() {
    const list = pronunciations();
    $('#pronList').innerHTML = list.length
      ? list.map((p) => `<li><b>${esc(p.word)}</b> → ${esc(p.replacement)} <button class="link-btn" data-pron="${esc(p.word)}" type="button">remove</button></li>`).join('')
      : '<li class="opt-note">No corrections yet. A correction is applied as whole words only.</li>';
  }

  $('#readSize').addEventListener('input', (e) => save({ size: Number(e.target.value) }));
  $('#readLine').addEventListener('input', (e) => save({ line: Number(e.target.value) }));
  $('#readSpace').addEventListener('input', (e) => save({ space: Number(e.target.value) }));
  $('#readWidth').addEventListener('input', (e) => save({ width: Number(e.target.value) }));
  $('#readFocus').addEventListener('click', () => save({ focus: !s.focus }));
  $('#readDyslexia').addEventListener('click', () => save({ dyslexia: !s.dyslexia }));
  $('#readContrast').addEventListener('click', () => save({ contrast: !s.contrast }));
  $('#readMixed').addEventListener('click', () => save({ mixedRoute: s.mixedRoute === false }));
  $('#readReset').addEventListener('click', () => save({ ...DEFAULTS }));

  $('#pronAdd').addEventListener('click', () => {
    const word = $('#pronWord').value.trim();
    const rep = $('#pronSay').value.trim();
    try {
      addPronunciation(word, rep);
      $('#pronWord').value = '';
      $('#pronSay').value = '';
      renderPron();
      setStatus(`“${word}” will be said as “${rep}” from now on.`);
    } catch (err) { setStatus(err.message, 'err'); }
  });
  $('#pronList').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-pron]');
    if (!b) return;
    removePronunciation(b.dataset.pron);
    renderPron();
  });
  $('#readClose').addEventListener('click', () => sheet.close());

  return {
    open() { render(); if (!sheet.open) sheet.showModal(); },
    settings: () => s,
    apply: () => applyReadSettings(s),
  };
}

/* ── bookmarks / notes on the open document ──────────────── */

export async function bookmarkCurrent({ docId, sentence, text, note = '' }) {
  if (!docId) throw new Error('This page is not in the library yet — it saves automatically after a parse.');
  return addBookmark(docId, { sentence, text, note });
}

export { saveDocument, exportBundle, importBundle };
