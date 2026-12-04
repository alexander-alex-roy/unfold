import { parseDocLang, toMarkdown, toHtml, toJson, stats, looksLikeDocLang } from './doclang.js';
import { highlight, StreamView } from './highlight.js';
import { Reader, scriptOf } from './speak.js';
import { createStudio } from './studio.js';
import { createLibrary, createAssistant, createReadingSheet, applyReadSettings, readSettings, bookmarkCurrent } from './workspace.js';
import { saveDocument, documentToResult, getDocument } from './library.js';
import { applyPronunciation, detectLanguage } from './langid.js';
import { modelById } from './tts/models.js';
import {
  BrowserEngine, LiteparseEngine, UrduOcrEngine, EndpointEngine, SampleEngine,
  detectDevice, recommendQuant, cacheInfo, clearCache, askPersistence,
  MODEL_MB, LITEPARSE_MB, BROWSER_PROMPT, buildPrompt,
} from './engines.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const S = {
  pages: [],
  cur: -1,
  engine: 'liteparse',
  tasks: new Set(),
  busy: false,
  view: 'overlay',
  zoom: 1,
  tab: 'preview',
  result: null,
  parsed: null,
  device: { webgpu: false, cores: 4, mem: 0 },
  quant: 'auto',
  cached: false,
  docId: null,
  docName: '',
  resumeAt: null,
  lastSentence: 0,
  blockIndex: [],
  reading: readSettings(),
};

const el = {
  drop: $('#drop'), file: $('#fileInput'), pages: $('#pages'),
  engines: $('#engines'), browserOpts: $('#browserOpts'), endpointOpts: $('#endpointOpts'), sampleOpts: $('#sampleOpts'),
  quant: $('#quantSelect'), deviceNote: $('#deviceNote'),
  scriptOpts: $('#scriptOpts'), scriptSelect: $('#scriptSelect'),
  listenBar: $('#listenBar'), playBtn: $('#playBtn'), stopBtn: $('#stopBtn'),
  prevBtn: $('#prevBtn'), nextBtn: $('#nextBtn'), wavBtn: $('#wavBtn'),
  modelSel: $('#modelSel'), langSel: $('#langSel'), voiceSel: $('#voiceSel'),
  studioBtn: $('#studioBtn'), listenMeta: $('#listenMeta'), installBtn: $('#installBtn'), updateToast: $('#updateToast'), updateReload: $('#updateReload'),
  libraryBtn: $('#libraryBtn'), assistantBtn: $('#assistantBtn'), readBtn: $('#readBtn'), markBtn: $('#markBtn'),
  librarySheet: $('#librarySheet'), libraryClose: $('#libraryClose'), librarySearch: $('#librarySearch'),
  cameraInput: $('#cameraInput'), scanBtn: $('#scanBtn'), readBar: $('#readBar'), rateSel: $('#rateSel'), pitchSel: $('#pitchSel'),
  firstRun: $('#firstRun'), firstRunClose: $('#firstRunClose'),
  voiceBtn: $('#voiceBtn'), voiceName: $('#voiceName'), voicePane: $('#voicePane'),
  voicePaneClose: $('#voicePaneClose'), voiceMore: $('#voiceMore'),
  assistantSheet: $('#assistantSheet'), assistantClose: $('#assistantClose'),
  readSheet: $('#readSheet'), readClose: $('#readClose'),
  endpointUrl: $('#endpointUrl'), endpointModel: $('#endpointModel'), endpointKey: $('#endpointKey'),
  tasks: $('#tasks'), promptBlock: $('#promptBlock'), promptNote: $('#promptNote'), promptHint: $('#promptHint'),
  run: $('#runBtn'), runLabel: $('#runLabel'), status: $('#status'), bar: $('#progressBar i'),
  stage: $('.stage'), wrap: $('#canvasWrap'), empty: $('#empty'), pageBox: $('#pageBox'), img: $('#pageImg'), overlay: $('#overlay'),
  pageLabel: $('#pageLabel'), zoomVal: $('#zoomVal'),
  tabs: $('#outTabs'), panes: { preview: $('#pane-preview'), markdown: $('#pane-markdown'), doclang: $('#pane-doclang'), json: $('#pane-json') },
  stats: $('#stats'), copy: $('#copyBtn'), download: $('#downloadBtn'),
  storagePill: $('#storagePill'), storageLabel: $('#storageLabel'), storageDot: $('#storageDot'),
  sheet: $('#engineSheet'), sheetClose: $('#sheetClose'), engineHelp: $('#engineHelpBtn'),
  theme: $('#themeBtn'),
};

/* ── theme ───────────────────────────────────────────────── */

const savedTheme = localStorage.getItem('dw.theme');
if (savedTheme) document.documentElement.dataset.theme = savedTheme;
else if (matchMedia('(prefers-color-scheme: dark)').matches) document.documentElement.dataset.theme = 'dark';

/* Low-end devices get the same layout without the paint: no blur, no shadows,
   no transitions. Decided once, before first paint, from the cheapest signals
   the browser gives us (deviceMemory and cores are Chromium-only; saveData and
   reduced-motion cover the rest). */
const lowFx = (navigator.deviceMemory && navigator.deviceMemory <= 4)
  || (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 4)
  || navigator.connection?.saveData
  || matchMedia('(prefers-reduced-motion: reduce)').matches;
if (lowFx) document.documentElement.classList.add('lowfx');

el.theme.addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  localStorage.setItem('dw.theme', next);
});

/* ── helpers ─────────────────────────────────────────────── */

const mb = (bytes) => (bytes / 1048576).toFixed(0);

function setStatus(text, kind = '') {
  el.status.textContent = text;
  el.status.style.color = kind === 'err' ? 'var(--danger)' : '';
}

function setProgress(p) {
  const v = Math.max(0, Math.min(1, p));
  el.bar.style.transform = `scaleX(${v})`;
}

function setBusy(on, label) {
  S.busy = on;
  el.run.classList.toggle('busy', on);
  el.run.disabled = on || S.cur < 0;
  if (label) el.runLabel.textContent = label;
  else el.runLabel.textContent = 'Run';
}

function fmtDuration(ms) {
  if (ms < 1000) return Math.round(ms) + ' ms';
  if (ms < 60000) return (ms / 1000).toFixed(1) + ' s';
  return Math.floor(ms / 60000) + 'm ' + Math.round((ms % 60000) / 1000) + 's';
}

/* ── pages ───────────────────────────────────────────────── */

function renderPages() {
  el.pages.innerHTML = '';
  S.pages.forEach((p, i) => {
    const li = document.createElement('li');
    li.className = 'page-item' + (i === S.cur ? ' sel' : '');
    li.innerHTML = `<img alt="" src="${p.url}"><span><span class="pi-name"></span><span class="pi-sub"></span></span><button class="pi-x" title="Remove">✕</button>`;
    $('.pi-name', li).textContent = p.name;
    $('.pi-sub', li).textContent = `${p.w}×${p.h}${p.sample ? ' · example' : ''}`;
    li.addEventListener('click', (e) => {
      if (e.target.closest('.pi-x')) { removePage(i); return; }
      selectPage(i);
    });
    el.pages.appendChild(li);
  });
  el.pageLabel.textContent = S.pages.length ? `${S.cur + 1} / ${S.pages.length}` : '—';
}

function selectPage(i) {
  if (i < 0 || i >= S.pages.length) return;
  S.cur = i;
  const p = S.pages[i];
  el.img.src = p.url;
  el.empty.hidden = true;
  el.pageBox.hidden = false;
  el.overlay.innerHTML = '';
  hlIndex = null;
  renderPages();
  el.run.disabled = S.busy ? true : false;
  if (!S.result) setStatus(`Ready · ${p.w}×${p.h}`);
  applyZoom();
}

function removePage(i) {
  const [p] = S.pages.splice(i, 1);
  if (p && p.owned) URL.revokeObjectURL(p.url);
  if (!S.pages.length) {
    S.cur = -1;
    el.pageBox.hidden = true;
    el.empty.hidden = false;
    el.overlay.innerHTML = '';
    hlIndex = null;
    el.run.disabled = true;
    setStatus('Pick a page to start.');
  } else selectPage(Math.min(i, S.pages.length - 1));
  renderPages();
}

async function addImage(blob, name, sample) {
  const url = URL.createObjectURL(blob);
  const dim = await new Promise((res, rej) => {
    const im = new Image();
    im.onload = () => res([im.naturalWidth, im.naturalHeight]);
    im.onerror = rej;
    im.src = url;
  });
  S.pages.push({ id: 'p' + Date.now() + Math.random().toString(16).slice(2, 6), name, url, blob, w: dim[0], h: dim[1], sample, owned: true });
}

async function addPdf(file) {
  setStatus('Opening PDF…');
  const pdfjs = await import('https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/build/pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/build/pdf.worker.min.mjs';
  const buf = await file.arrayBuffer();
  const doc = await pdfjs.getDocument({ data: buf }).promise;
  const total = Math.min(doc.numPages, 12);
  for (let n = 1; n <= total; n++) {
    const page = await doc.getPage(n);
    const vp1 = page.getViewport({ scale: 1 });
    const scale = Math.min(2.2, 1500 / Math.max(vp1.width, vp1.height));
    const vp = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(vp.width);
    canvas.height = Math.round(vp.height);
    await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.9));
    await addImage(blob, `${file.name.replace(/\.pdf$/i, '')} · p${n}`, null);
    setStatus(`Opening PDF… page ${n}/${total}`);
  }
  if (doc.numPages > total) setStatus(`Added the first ${total} pages of ${doc.numPages}.`);
}

async function ingest(files) {
  const list = [...files].filter((f) => f.type.startsWith('image/') || f.type === 'application/pdf');
  if (!list.length) { setStatus('That file type is not supported — use PNG, JPG or PDF.', 'err'); return; }
  for (const f of list) {
    if (f.type === 'application/pdf') await addPdf(f);
    else await addImage(f, f.name, null);
  }
  renderPages();
  selectPage(S.pages.length - 1);
  setStatus(`${S.pages.length} page${S.pages.length > 1 ? 's' : ''} ready.`);
  mobileTab('input');
}

el.drop.addEventListener('click', () => el.file.click());
if (!localStorage.getItem('unfold.onboard.v1')) el.firstRun.hidden = false;
el.firstRunClose.addEventListener('click', () => { el.firstRun.hidden = true; localStorage.setItem('unfold.onboard.v1', '1'); });
el.scanBtn.addEventListener('click', () => el.cameraInput.click());
el.cameraInput.addEventListener('change', () => { if (el.cameraInput.files?.length) ingest(el.cameraInput.files); el.cameraInput.value = ''; });
el.file.addEventListener('change', () => { ingest(el.file.files); el.file.value = ''; });
['dragenter', 'dragover'].forEach((ev) => el.drop.addEventListener(ev, (e) => { e.preventDefault(); el.drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((ev) => el.drop.addEventListener(ev, (e) => { e.preventDefault(); el.drop.classList.remove('over'); }));
el.drop.addEventListener('drop', (e) => ingest(e.dataTransfer.files));
document.addEventListener('paste', (e) => {
  const items = [...(e.clipboardData?.items || [])].filter((i) => i.kind === 'file');
  if (items.length) { e.preventDefault(); ingest(items.map((i) => i.getAsFile()).filter(Boolean)); }
});

/* ── samples ─────────────────────────────────────────────── */

const samples = new SampleEngine();

async function loadSample(id) {
  const list = await samples.list();
  const s = list.find((x) => x.id === id);
  if (!s) return;
  const blob = await fetch(s.image).then((r) => r.blob());
  await addImage(blob, s.title, s.id);
  renderPages();
  selectPage(S.pages.length - 1);
  setEngine('sample');
  setStatus('Example page · output is pre-computed for this demo.');
  mobileTab('input');
}

$('#samples').addEventListener('click', async (e) => {
  const card = e.target.closest('.sample-card');
  if (!card) return;
  if (card.dataset.sample) await loadSample(card.dataset.sample);
  else if (card.dataset.page === 'paper') {
    const blob = await fetch('samples/page1.png').then((r) => r.blob());
    await addImage(blob, 'Research paper', null);
    renderPages();
    selectPage(S.pages.length - 1);
    setEngine('liteparse');
    setStatus('Real page loaded. Run it, or try the example first.');
    mobileTab('input');
  } else if (card.dataset.page === 'urdu') {
    const blob = await fetch('samples/urdu.png').then((r) => r.blob());
    await addImage(blob, 'Urdu page', null);
    renderPages();
    selectPage(S.pages.length - 1);
    setEngine('liteparse');
    el.scriptSelect.value = 'urdu';
    updateRunLabel();
    setStatus('Urdu page loaded · Nastaliq is the hard case for small OCR models.');
    mobileTab('input');
  }
});

/* ── engine selection ────────────────────────────────────── */

function setEngine(name) {
  S.engine = name;
  $$('.engine').forEach((l) => { $('input', l).checked = l.dataset.engine === name; });
  el.scriptOpts.hidden = name !== 'liteparse';
  el.browserOpts.hidden = name !== 'browser';
  el.endpointOpts.hidden = name !== 'endpoint';
  el.sampleOpts.hidden = name !== 'sample';
  const v2 = name === 'endpoint';
  $$('.chip', el.tasks).forEach((c) => { c.disabled = !v2; });
  el.promptBlock.style.opacity = v2 ? '1' : '.55';
  el.promptHint.textContent = v2 ? 'V2 task prompts' : 'whole page';
  el.promptNote.textContent = v2
    ? 'Task prompts go straight into the DocLang request.'
    : name === 'browser' ? 'The 258M browser model always converts the full page.'
    : name === 'liteparse' ? 'OCRia Nano reads the page directly — no prompt.'
    : 'Example output, fixed prompt.';
  updateRunLabel();
}

el.engines.addEventListener('change', (e) => { if (e.target.name === 'engine') setEngine(e.target.value); });

el.quant.addEventListener('change', () => { S.quant = el.quant.value; updateRunLabel(); });
el.scriptSelect.addEventListener('change', updateRunLabel);

function updateRunLabel() {
  if (S.busy) return;
  if (S.engine === 'browser' && !S.cached) {
    const q = S.quant === 'auto' ? 'q4' : S.quant;
    el.runLabel.textContent = `Download ${MODEL_MB[q] || 152} MB & run`;
  } else if (S.engine === 'liteparse' && el.scriptSelect.value === 'urdu') {
    el.runLabel.textContent = 'Run (Urdu OCR)';
  } else if (S.engine === 'liteparse' && !S.liteReady) {
    el.runLabel.textContent = `Download ${LITEPARSE_MB} MB & run`;
  } else el.runLabel.textContent = 'Run';
}

/* ── endpoint settings ───────────────────────────────────── */

for (const [k, node] of [['dw.url', el.endpointUrl], ['dw.model', el.endpointModel], ['dw.key', el.endpointKey]]) {
  const v = localStorage.getItem(k);
  if (v) node.value = v;
  node.addEventListener('change', () => localStorage.setItem(k, node.value));
}

/* ── device + cache ──────────────────────────────────────── */

async function initDevice() {
  S.device = await detectDevice();
  const d = S.device;
  const where = d.webgpu ? 'WebGPU' : 'WebAssembly';
  el.deviceNote.textContent = d.webgpu
    ? `WebGPU detected · ${d.cores} cores${d.mem ? ` · ${d.mem} GB` : ''}. The model runs on the GPU.`
    : `No WebGPU here · ${d.cores} cores${d.mem ? ` · ${d.mem} GB` : ''}. Runs on the CPU (WASM): correct, but slow. An endpoint is the faster path on this device.`;
  if (!d.webgpu && d.cores < 8) el.quant.value = 'q4';
  S.quant = el.quant.value;
  refreshCache();
  updateRunLabel();
}

async function refreshCache() {
  const info = await cacheInfo();
  S.cached = info.cached;
  if (info.cached) {
    el.storageLabel.textContent = `Model saved · ${mb(info.bytes) || '—'} MB`;
    el.storageDot.className = 'dot ok';
    el.storagePill.title = `Weights cached on this device (${info.files} files). Click to manage.`;
  } else {
    el.storageLabel.textContent = 'Model not downloaded';
    el.storageDot.className = 'dot';
  }
  updateRunLabel();
}

el.storagePill.addEventListener('click', async () => {
  const info = await cacheInfo();
  const msg = info.cached
    ? `Model weights are cached on this device (${mb(info.bytes) || '?'} MB, ${info.files} files).\n\nClear them? The next run will download again.`
    : 'No model weights on this device yet. The first run downloads them once.';
  if (info.cached && confirm(msg)) {
    await clearCache();
    await refreshCache();
    setStatus('Model cache cleared.');
  } else if (!info.cached) alert(msg);
});

/* ── run ─────────────────────────────────────────────────── */

function makeEngine() {
  if (S.engine === 'liteparse') {
    if (el.scriptSelect.value === 'urdu') return new UrduOcrEngine({ lang: 'urd' });
    return new LiteparseEngine({ onProgress: onLiteProgress });
  }
  if (S.engine === 'browser') {
    const engine = new BrowserEngine({
      quant: S.quant === 'auto' ? (S.device.webgpu ? 'q4f16' : 'q4') : S.quant,
      device: S.device.webgpu ? 'webgpu' : 'wasm',
      onProgress: onModelProgress,
    });
    return engine;
  }
  if (S.engine === 'endpoint') {
    return new EndpointEngine({
      baseUrl: el.endpointUrl.value.trim(),
      model: el.endpointModel.value.trim(),
      apiKey: el.endpointKey.value.trim(),
    });
  }
  return samples;
}

const LITE_STAGE = { wasm: 'Loading the parser', models: 'Downloading OCR models' };

function onLiteProgress(msg) {
  if (msg.type === 'progress') {
    setProgress(0.1 + (msg.pct || 0) * 0.55);
    setStatus(`${LITE_STAGE[msg.stage] || 'Preparing'}…`);
    if (S.busy) el.runLabel.textContent = Math.round((msg.pct || 0) * 100) + '%';
  } else if (msg.type === 'ready') {
    S.liteReady = true;
    setProgress(0.75);
    setStatus(msg.cached ? 'OCR models loaded from this device.' : 'OCR models ready. Parsing…');
    // The weights now live in `unfold-models`: persist them and update the pill,
    // so the next visit can see that nothing needs downloading.
    if (!msg.cached) askPersistence();
    refreshCache();
  }
}

let loadStart = 0;
function onModelProgress(msg) {
  if (msg.type === 'progress') {
    const pct = msg.pct || 0;
    setProgress(pct * 0.9);
    if (pct > 0 && pct < 1) {
      const done = msg.total ? (msg.loaded / 1048576).toFixed(0) : '?';
      const total = msg.total ? (msg.total / 1048576).toFixed(0) : '?';
      setStatus(`Downloading weights · ${done}/${total} MB`);
      if (S.busy) el.runLabel.textContent = Math.round(pct * 100) + '%';
    }
  } else if (msg.type === 'ready') {
    setProgress(0.95);
    setStatus('Model ready. Parsing…');
    if (msg.cached) return;
    askPersistence();
    setTimeout(refreshCache, 600);
  }
}

async function run() {
  if (S.busy || S.cur < 0) return;
  const page = S.pages[S.cur];
  const engine = makeEngine();

  if (S.engine === 'endpoint' && !el.endpointUrl.value.trim()) {
    setStatus('Add an endpoint URL first.', 'err');
    el.endpointUrl.focus();
    return;
  }

  S.result = null;
  S.parsed = null;
  el.overlay.innerHTML = '';
  hlIndex = null;
  el.panes.preview.innerHTML = '';
  el.panes.markdown.textContent = '';
  el.panes.doclang.textContent = '';
  el.panes.json.textContent = '';
  el.stats.innerHTML = '';
  reader.stop();
  el.listenBar.hidden = true;

  const cold = (S.engine === 'browser' && !S.cached) || (S.engine === 'liteparse' && !S.liteReady);
  setBusy(true, cold ? 'Downloading…' : 'Parsing…');
  setProgress(cold ? 0.02 : 0.25);
  setStatus(cold ? 'First run: fetching the model once.' : 'Parsing…');
  loadStart = performance.now();

  const view = new StreamView(el.panes.doclang);
  view.reset();
  let lastPaint = 0;
  const paint = (chunk, tokens, tps) => {
    view.push(chunk);
    const now = performance.now();
    if (now - lastPaint > 90) {
      lastPaint = now;
      if (view.flush()) el.panes.doclang.scrollTop = el.panes.doclang.scrollHeight;
    }
    if (tokens) {
      const elapsed = (now - loadStart) / 1000;
      const p = Math.min(0.97, 0.3 + tokens / 2600);
      setProgress(p);
      setStatus(`Parsing · ${tps ? tps.toFixed(1) + ' tok/s' : tokens + ' tokens'} · ${fmtDuration(now - loadStart)}`);
    }
  };

  try {
    const prompt = S.engine === 'endpoint' ? buildPrompt([...S.tasks]) : BROWSER_PROMPT;
    const res = await engine.run(page, {
      prompt,
      maxTokens: S.engine === 'endpoint' ? 8192 : 3072,
      onDelta: paint,
    });
    const text = res.text ?? res.doclang ?? '';
    const ms = res.ms ?? performance.now() - loadStart;
    view.finish(text);
    applyResult(text, {
      ms,
      tokens: res.tokens,
      blocks: res.blocks,
      engine: S.engine,
      page: page.name,
      note: res.sample?.note,
    });
    setProgress(1);
    const detail = res.tokens ? ` · ${res.tokens} tokens` : res.blocks ? ` · ${res.blocks} blocks` : '';
    setStatus(ms ? `Done · ${fmtDuration(ms)}${detail}` : 'Done · example output');
  } catch (err) {
    console.error(err);
    setStatus(err.message || 'Something went wrong.', 'err');
    setProgress(0);
    if (S.engine === 'browser' || S.engine === 'liteparse') el.panes.doclang.textContent = String(err.stack || err.message || err);
  } finally {
    setBusy(false);
    updateRunLabel();
  }
}

el.run.addEventListener('click', run);
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { run(); return; }
  // Escape always stops speech, even from a dialog or a text field: it is the
  // one key a user reaches for when something is talking at them.
  if (e.key === 'Escape' && (reader.playing || reader.paused)) { reader.stop(); return; }
  const t = e.target;
  if (t && t.closest && t.closest('input, textarea, select, [contenteditable="true"]')) return;
  if (document.querySelector('dialog[open]')) return;
  if (e.code === 'Space' && !e.metaKey && !e.ctrlKey && !e.altKey) {
    if (!el.listenBar.hidden) { e.preventDefault(); el.playBtn.click(); }
  } else if (e.key === 'ArrowRight' && reader.run) { e.preventDefault(); reader.next(); }
  else if (e.key === 'ArrowLeft' && reader.run) { e.preventDefault(); reader.prev(); }
});


/* ── read aloud ──────────────────────────────────────────── */

const reader = new Reader();
let readText = '';
let studio = null;

function blockText(b) {
  if (b.kind === 'table') return (b.rows || []).map((r) => r.map((c) => c.text || '').join(' ')).join('. ');
  if (b.kind === 'ol' || b.kind === 'ul') return (b.items || []).map((i) => i.text).join('. ');
  return b.text || '';
}

function docText(parsed) {
  return (parsed?.blocks || [])
    .map(blockText)
    .filter((t) => t && t.trim())
    .join('\n')
    .replace(/[ \t]+/g, ' ');
}

function setPlayIcon(mode) {
  const busy = mode === 'loading';
  el.playBtn.classList.toggle('busy', busy);
  el.playBtn.querySelector('.i-play').hidden = mode === 'playing';
  el.playBtn.querySelector('.i-pause').hidden = mode !== 'playing';
  el.playBtn.querySelector('.i-stop').hidden = mode !== 'paused' && !busy;
  el.stopBtn.hidden = mode !== 'playing' && mode !== 'paused' && !busy;
  const nav = mode === 'playing' || mode === 'paused';
  el.prevBtn.hidden = !nav;
  el.nextBtn.hidden = !nav;
  el.markBtn.hidden = !nav;
  el.playBtn.setAttribute('aria-label', mode === 'playing' ? 'Pause' : mode === 'paused' ? 'Resume' : 'Read this page aloud');
}

const normKey = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function blockIndexFor(parsed) {
  // Chunk → block lookup for speech highlighting. The reader splits text its
  // own way; matching the first few words of the spoken chunk against each
  // block is robust to that difference and costs one pass per page.
  return (parsed?.blocks || []).map((b) => ({
    id: b.id,
    kind: b.kind,
    text: normKey(blockText(b)),
  })).filter((b) => b.text);
}

function blockForChunk(text) {
  const key = normKey(text).split(' ').filter(Boolean).slice(0, 6).join(' ');
  if (!key) return null;
  let best = null;
  for (const b of S.blockIndex) {
    if (b.text.includes(key)) { best = b; break; }
    if (!best && b.text.includes(key.split(' ').slice(0, 3).join(' '))) best = b;
  }
  return best;
}

async function setupReader(parsed) {
  readText = docText(parsed);
  S.blockIndex = blockIndexFor(parsed);
  const enough = readText.replace(/\s/g, '').length > 24;
  el.listenBar.hidden = !enough;
  if (!enough) return;
  const script = scriptOf(readText);
  el.listenMeta.textContent = script === 'arabic'
    ? 'Urdu detected · 443K voice, 1.6 MB, offline'
    : 'Read this page aloud';
  if (!studio) return;
  if (studio.hasSavedChoice) {
    // Respect the voice the user picked last time, but say so when the page
    // and the voice disagree: an English voice on Urdu text mispronounces it,
    // and silence about that is worse than a sentence.
    const sel = studio.selection;
    const v = reader.voices(sel.model).find((x) => x.id === sel.voice);
    if (v?.lang === 'ur' && script !== 'arabic') {
      el.listenMeta.textContent = 'This page is Latin script but the saved voice is Urdu — pick another in Voices.';
    } else if (v?.lang && v.lang !== 'ur' && script === 'arabic') {
      el.listenMeta.textContent = `Urdu text, but the saved voice is ${v.langLabel || v.lang}. Pick an Urdu voice in Voices.`;
    }
    return;
  }
  try {
    const pick = await reader.autoVoice(readText);
    studio.select(pick);
  } catch { /* the system voice is always there as a fallback */ }
}

reader.onState = (st) => {
  if (st.stage === 'loading') setPlayIcon('loading');
  else if (st.playing) setPlayIcon('playing');
  else if (st.paused) setPlayIcon('paused');
  else setPlayIcon('idle');

  if (st.system && Number.isFinite(st.charIndex)) {
    const before = readText.slice(0, st.charIndex);
    S.lastSentence = (before.match(/[.!?۔؟]+\s|[.!?۔؟]+$/g) || []).length;
  }
  if (st.text && st.sentence !== undefined) {
    S.lastSentence = st.sentence;
    if (el.readBar && st.sentences) el.readBar.style.transform = `scaleX(${Math.min(1, (st.sentence + 1) / st.sentences)})`;
    const block = blockForChunk(st.text);
    if (block) {
      hl(S.currentBlock, false);
      S.currentBlock = block.id;
      hl(block.id, true);
      const node = $(`[data-el="${block.id}"]`, el.panes.preview);
      if (node && !node.classList.contains('in-view')) node.scrollIntoView({ block: 'center', behavior: 'smooth' });
      S.currentBlockNode = node;
    }
    persistPosition();
  }
  if (st.stage === 'loading') el.listenMeta.textContent = 'Loading the voice…';
  else if (st.resumed) el.listenMeta.textContent = 'Playing…';
  else if (st.warning) el.listenMeta.textContent = st.warning;
  else if (st.error) el.listenMeta.textContent = `Speech failed: ${st.error}`;
  else if (st.system) el.listenMeta.innerHTML = `System voice · <b>${st.voice}</b>`;
  else if (st.ttfa !== undefined && st.playing) {
    el.wavBtn.hidden = false;
    el.listenMeta.innerHTML =
      `<b>${Math.round(st.ttfa)} ms</b> to first audio · ` +
      `${st.rtf ? (1 / st.rtf).toFixed(0) + '× real time' : 'streaming'} · ` +
      `sentence ${(st.sentence || 0) + 1}/${st.sentences || '?'}`;
  } else if (st.done && st.ms) {
    el.listenMeta.innerHTML = `Finished in <b>${(st.ms / 1000).toFixed(1)} s</b> · ${el.wavBtn.hidden ? '' : '<a href="#" data-wav>download WAV</a>'}`;
  } else if (st.done) el.listenMeta.textContent = 'Finished.';
};

/* Start reading a stretch of text with the current voice settings. Used by the
   Play button and by clicking a block in the preview; keeping one path means a
   pronunciation fix, a mixed-script route or a speed change cannot apply to one
   entry point and not the other. */
async function startReading(text, { from = 0 } = {}) {
  const clean = String(text || '').trim();
  if (!clean) return;
  if (S.busy) {
    // A 258M OCR pass and a voice stack at the same time is how a phone runs
    // out of memory. One heavy job at a time; the reader is told why.
    setStatus('Parsing is running — wait for it to finish, then read aloud.');
    return;
  }
  try {
    // Safari only starts an AudioContext inside the gesture that created the
    // page's first sound. Awaiting a 9 MB voice download first spends that
    // activation, and playback then stays silent while claiming to play, so
    // create and resume the context here, synchronously, before any await.
    try { reader.audioCtx().resume().catch(() => {}); } catch {}
    const { model, voice } = studio?.selection || { model: 'sanotts', voice: 'heart' };
    // A pronunciation correction is a whole-word substitution, applied after
    // the text is final and before the phonemizer sees it.
    const spoken = applyPronunciation(clean);
    const settings = reading?.settings?.() || S.reading;
    const rate = Number(el.rateSel?.value) || 1;
    const pitch = Number(el.pitchSel?.value) || 1;
    const route = settings.mixedRoute === false ? null : (chunk) => {
      const lang = detectLanguage(chunk).lang;
      if (lang === 'ur' || lang === 'ar' || lang === 'fa') {
        return model === 'urdu-nano' ? null : { model: 'urdu-nano', voice: 'urdu-nano' };
      }
      // English on an Urdu page goes back to the voice the user actually
      // picked, not to the smallest model — routing to heartnano was feeding
      // Latin sentences to the most robotic voice on every bilingual page.
      if (model === 'urdu-nano') return { model: 'sanotts', voice: S.lastSano || 'heart' };
      return null;
    };
    await reader.speak(spoken, { model, voice, from, route, rate, pitch });
  } catch (err) {
    el.listenMeta.textContent = err.message || 'Speech failed.';
    reader.onState({ playing: false });
  }
}

el.playBtn.addEventListener('click', async () => {
  if (reader.playing) { reader.pause(); return; }
  if (reader.paused) { reader.resume(); return; }
  if (!readText) return;
  const from = S.resumeAt;
  S.resumeAt = null;
  await startReading(readText, { from: from ?? 0 });
});


el.stopBtn.addEventListener('click', () => {
  reader.stop();
  if (el.readBar) el.readBar.style.transform = 'scaleX(0)';
  if (el.listenMeta) el.listenMeta.textContent = 'Stopped.';
});
try {
  const savedRate = Number(localStorage.getItem('unfold.rate.v1'));
  if ([0.85, 1, 1.15, 1.3].includes(savedRate)) el.rateSel.value = String(savedRate);
  const savedPitch = Number(localStorage.getItem('unfold.pitch.v1'));
  if ([0.9, 1, 1.08].includes(savedPitch)) el.pitchSel.value = String(savedPitch);
} catch {}
el.rateSel.addEventListener('change', async () => {
  try { localStorage.setItem('unfold.rate.v1', el.rateSel.value); } catch {}
  const rate = Number(el.rateSel.value) || 1;
  const run = reader.run;
  if (reader.playing && run) {
    // The rate is baked into each synthesized chunk, so a running page has to
    // be re-synthesized from here for the change to be audible now.
    run.opts.rate = rate;
    setStatus(`Speaking rate ${rate}× — continuing from sentence ${run.index + 1}.`);
    await reader.restartAt(run, run.index);
    return;
  }
  setStatus(`Speaking rate ${rate}×.`);
});
el.pitchSel?.addEventListener('change', async () => {
  try { localStorage.setItem('unfold.pitch.v1', el.pitchSel.value); } catch {}
  const pitch = Number(el.pitchSel.value) || 1;
  const label = pitch < 1 ? 'deep' : pitch > 1 ? 'bright' : 'natural';
  const run = reader.run;
  if (reader.playing && run) {
    run.opts.pitch = pitch;
    setStatus(`Voice character ${label} — continuing from sentence ${run.index + 1}.`);
    await reader.restartAt(run, run.index);
    return;
  }
  setStatus(`Voice character ${label}.`);
});
el.prevBtn.addEventListener('click', () => reader.prev());
el.nextBtn.addEventListener('click', () => reader.next());

async function downloadWav() {
  if (!readText) return;
  const { model, voice } = studio?.selection || { model: 'sanotts', voice: 'heart' };
  const rate = Number(el.rateSel?.value) || 1;
  const pitch = Number(el.pitchSel?.value) || 1;
  el.listenMeta.textContent = 'Synthesizing the whole page to WAV…';
  try {
    const blob = await reader.wavBlob(readText, { model, voice, rate, pitch });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'page.wav';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    el.listenMeta.textContent = `WAV ready · ${(blob.size / 1048576).toFixed(1)} MB`;
  } catch (err) {
    el.listenMeta.textContent = err.message || 'WAV export failed.';
  }
}
el.wavBtn.addEventListener('click', downloadWav);
el.listenMeta.addEventListener('click', (e) => {
  if (e.target.closest('[data-wav]')) { e.preventDefault(); downloadWav(); }
});
el.studioBtn.addEventListener('click', () => studio?.open());

studio = createStudio({
  reader,
  getText: () => readText,
  setStatus,
  onVoiceChanged: (sel) => {
    // Remember the English voice the user chose: mixed pages route their Latin
    // sentences back to it instead of to a hard-coded smallest model.
    if (sel?.model === 'sanotts' && sel.voice) S.lastSano = sel.voice;
    if (reader.playing) reader.stop();
  },
});

/* ── workspace: library, assistant, reading ──────────────── */

let library = null;
let assistant = null;
let reading = null;

function persistPosition() {
  if (!library || !S.docId) return;
  clearTimeout(persistPosition.t);
  persistPosition.t = setTimeout(() => {
    if (S.docId) library.rememberPosition(S.docId, { sentence: S.lastSentence, total: reader.run?.sentences?.length || null });
  }, 700);
}

async function autosave(text, meta) {
  if (!text || !text.trim()) return null;
  try {
    const { doc, created } = await saveDocument({
      id: S.docId, name: S.docName || meta?.page || 'Untitled page',
      text, engine: meta?.engine || S.engine, meta: { page: meta?.page, ms: meta?.ms },
    });
    S.docId = doc.id;
    S.docName = doc.name;
    if (created) setStatus(`Saved “${doc.name}” to your library.`);
    library?.refresh().catch(() => {});
    return doc;
  } catch (err) {
    setStatus(err.message || 'Could not save to the library.', 'err');
    return null;
  }
}

/** The block id holding sentence `index` of the open document. */
function sentenceBlockAt(index) {
  if (!S.parsed) return null;
  let n = 0;
  for (const b of S.parsed.blocks || []) {
    const text = blockText(b);
    const count = (text.match(/[.!?۔؟]+\s|[.!?۔؟]+$/g) || []).length || (text.trim() ? 1 : 0);
    if (index < n + count) return b.id;
    n += count;
  }
  return null;
}

function currentSentenceText() {
  return String(reader?.run?.sentences?.[S.lastSentence] || readText.split(/(?<=[.!?۔؟])\s+/)[S.lastSentence] || '');
}

async function openDocument(doc, { sentence = null } = {}) {
  S.docId = doc.id;
  S.docName = doc.name;
  S.resumeAt = sentence ?? doc.position?.sentence ?? null;
  applyResult(doc.text, { engine: doc.engine, page: doc.name, ms: 0, library: true }, { skipSave: true });
  const at = S.resumeAt;
  if (at != null && at > 0) {
    const block = sentenceBlockAt(at);
    if (block) {
      hl(S.currentBlock, false);
      S.currentBlock = block;
      hl(block, true);
      $(`[data-el="${block}"]`, el.panes.preview)?.scrollIntoView({ block: 'center' });
    }
    setStatus(`“${doc.name}” · resume at sentence ${at + 1}. Press play to continue, or read from the top.`);
  } else {
    setStatus(`“${doc.name}” opened from your library.`);
  }
}

async function openDocById(id, sentence = null) {
  const doc = await getDocument(id);
  if (!doc) { setStatus('That document is not on this device any more.', 'err'); return; }
  await openDocument(doc, { sentence });
}

async function sharedTextDocument(text, title = 'Shared text') {
  if (!text || !text.trim()) return;
  const doclang = String(text).split(/\n{2,}/).map((p) => `<text>${p.replace(/</g, '&lt;')}</text>`).join('\n');
  const { doc } = await saveDocument({ name: title, text: doclang, engine: 'text', meta: { shared: true }, collection: 'Imported' });
  await openDocument(doc);
}

library = createLibrary({ openDocument, getDocId: () => S.docId, setStatus });
assistant = createAssistant({
  getParsed: () => S.parsed,
  getMeta: () => S.result?.meta,
  setStatus,
  copy: async (t) => { await navigator.clipboard.writeText(t); setStatus('Copied.'); },
});
reading = createReadingSheet({ setStatus });
applyReadSettings(S.reading);

function voiceLabel() {
  const sel = studio?.selection || {};
  const m = modelById(sel.model);
  const v = reader.voices(sel.model).find((x) => x.id === sel.voice);
  const quality = v?.quality ? ` · ${v.quality.split(' · ')[0]}` : '';
  el.voiceName.textContent = (v?.name || m?.name || 'Voice') + quality;
}
el.voiceBtn.addEventListener('click', () => { voiceLabel(); el.voicePane.showModal(); });
el.voicePaneClose.addEventListener('click', () => el.voicePane.close());
el.voiceMore.addEventListener('click', () => { el.voicePane.close(); studio?.open('voices'); });
el.voicePane.addEventListener('click', (e) => { if (e.target === el.voicePane) el.voicePane.close(); });
setInterval(voiceLabel, 1500);
setTimeout(voiceLabel, 400);
el.libraryBtn.addEventListener('click', () => library.open());
el.assistantBtn.addEventListener('click', () => assistant.open('summary'));
el.readBtn.addEventListener('click', () => reading.open());
el.markBtn.addEventListener('click', async () => {
  try {
    const text = currentSentenceText();
    const block = text ? blockForChunk(text) : null;
    await bookmarkCurrent({ docId: S.docId, sentence: S.lastSentence, text, blockId: block?.id || null });
    setStatus(`Bookmarked sentence ${S.lastSentence + 1}.`);
    library.refresh().catch(() => {});
  } catch (err) { setStatus(err.message, 'err'); }
});

/* PWA entry points: a shared text, a library id, or files opened from the OS
   file manager. All three land in the same reader and work offline. */
const params = new URLSearchParams(location.search);
if (params.get('doc')) openDocById(params.get('doc')).catch((e) => setStatus(e.message, 'err'));
if (params.get('text')) sharedTextDocument(params.get('text'), params.get('title') || 'Shared text').catch((e) => setStatus(e.message, 'err'));
if ('launchQueue' in window) {
  window.launchQueue.setConsumer(async ({ files }) => {
    if (!files?.length) return;
    try {
      const list = await Promise.all(files.map((h) => h.getFile()));
      await ingest(list);
    } catch (err) { setStatus(err.message || 'Could not open that file.', 'err'); }
  });
}

window.unfold = {
  reader, studio, run, openDocById, sharedTextDocument,
  get text() { return readText; },
  get docId() { return S.docId; },
  get parsed() { return S.parsed; },
  get lastSano() { return S.lastSano || null; },
  get library() { return library; },
  get assistant() { return assistant; },
};
studio.load().then(() => {
  studio.populateSelects();
  if (studio.selection?.model === 'sanotts' && studio.selection.voice) S.lastSano = studio.selection.voice;
}).catch((err) => {
  console.warn('voice studio:', err);
});
setPlayIcon('idle');

/* ── output ──────────────────────────────────────────────── */

function applyResult(text, meta, { skipSave = false } = {}) {
  if (!text || !text.trim()) {
    setStatus('The model returned an empty page.', 'err');
    return;
  }
  const ok = looksLikeDocLang(text);
  const parsed = parseDocLang(text);
  S.result = { text, meta, markdown: null, json: null };
  S.parsed = parsed;

  if (!ok) {
    el.panes.preview.innerHTML = '<div class="placeholder"><p>This does not look like DocLang.</p><p class="muted">The model replied with something else — check the DocLang tab.</p></div>';
  } else {
    el.panes.preview.innerHTML = toHtml(parsed.blocks);
    const lang = detectLanguage(text);
    const rtl = lang.script === 'arabic' || lang.lang === 'ur' || lang.lang === 'ar' || lang.lang === 'fa';
    el.panes.preview.dir = rtl ? 'rtl' : 'ltr';
    el.panes.preview.lang = lang.lang === 'ur' ? 'ur' : lang.lang === 'ar' ? 'ar' : lang.lang === 'fa' ? 'fa' : 'en';
  }
  hlIndex = null;
  setupReader(parsed);

  const st = stats(parsed.blocks);
  el.stats.innerHTML = [
    `<span class="stat"><b>${st.elements}</b> elements</span>`,
    `<span class="stat"><b>${st.tables}</b> table${st.tables === 1 ? '' : 's'}</span>`,
    `<span class="stat"><b>${st.formulas}</b> formula${st.formulas === 1 ? '' : 's'}</span>`,
    `<span class="stat"><b>${meta.ms ? Math.round(meta.ms) : '—'}</b> ms / page</span>`,
  ].join('');

  renderOverlay(parsed.blocks);
  setTab('preview');
  el.wrap.scrollTop = 0;
  mobileTab('output');
  assistant?.refresh?.();
  if (!skipSave) {
    S.docName = meta.page || S.docName || 'Untitled page';
    S.resumeAt = null;
    S.lastSentence = 0;
    autosave(text, meta);
  }
}

function renderOverlay(blocks) {
  const frag = document.createDocumentFragment();
  blocks.forEach((b, i) => {
    if (!b.box) return;
    const [x, y, w, h] = b.box;
    const d = document.createElement('div');
    d.className = 'box';
    d.dataset.el = b.id;
    d.dataset.kind = b.kind;
    d.dataset.n = String(i + 1);
    d.style.left = x + '%';
    d.style.top = y + '%';
    d.style.width = w + '%';
    d.style.height = h + '%';
    d.title = `${b.kind} · ${Math.round(w)}×${Math.round(h)}%`;
    frag.appendChild(d);
  });
  el.overlay.innerHTML = '';
  el.overlay.appendChild(frag);
  hlIndex = null;
}

/* One index per render: hover used to run two querySelectorAll passes per
   mouseover event, which on a 150-block page is thousands of selector matches
   for a single sweep of the pointer. */
let hlIndex = null;

function hlTargets() {
  if (hlIndex) return hlIndex;
  const map = new Map();
  const add = (node) => {
    const id = node.dataset && node.dataset.el;
    if (!id) return;
    const list = map.get(id);
    if (list) list.push(node);
    else map.set(id, [node]);
  };
  for (const n of el.overlay.children) add(n);
  for (const n of el.panes.preview.querySelectorAll('[data-el]')) add(n);
  hlIndex = map;
  return map;
}

function hl(id, on) {
  const list = hlTargets().get(id);
  if (list) for (const n of list) n.classList.toggle('hl', on);
}

el.overlay.addEventListener('mouseover', (e) => {
  const box = e.target.closest('.box');
  if (box) hl(box.dataset.el, true);
});
el.overlay.addEventListener('mouseout', (e) => {
  const box = e.target.closest('.box');
  if (box) hl(box.dataset.el, false);
});
el.overlay.addEventListener('click', (e) => {
  const box = e.target.closest('.box');
  if (!box) return;
  const target = $(`[data-el="${box.dataset.el}"]`, el.panes.preview);
  target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
});
/* Click a paragraph to read from there, the way a reading app should: the
   block is where the eye already is, so it is also the natural start point.
   Text selection wins, and the end of the page simply stops. */
el.panes.preview.addEventListener('click', (e) => {
  const t = e.target.closest('[data-el]');
  if (!t || !S.result || String(getSelection() || '').length > 3) return;
  const blocks = S.parsed?.blocks || [];
  const at = blocks.findIndex((b) => b.id === t.dataset.el);
  if (at < 0) return;
  const rest = blocks.slice(at).map((b) => blockText(b)).filter(Boolean).join('\n').trim();
  if (!rest) return;
  startReading(rest, { from: 0 });
});
el.panes.preview.addEventListener('mouseover', (e) => {
  const t = e.target.closest('[data-el]');
  if (t) hl(t.dataset.el, true);
});
el.panes.preview.addEventListener('mouseout', (e) => {
  const t = e.target.closest('[data-el]');
  if (t) hl(t.dataset.el, false);
});

/* Markdown and JSON are derived views. Building them costs 2–4 ms on a dense
   page and most runs never open either tab, so they are built on first use. */
function ensureMarkdown() {
  if (!S.result) return '';
  if (S.result.markdown == null) S.result.markdown = toMarkdown(S.parsed.blocks);
  return S.result.markdown;
}

function ensureJson() {
  if (!S.result) return '';
  if (S.result.json == null) {
    const m = S.result.meta || {};
    S.result.json = toJson(S.parsed.blocks, {
      engine: m.engine, page: m.page, ms: Math.round(m.ms || 0), note: m.note,
    });
  }
  return S.result.json;
}

function ensurePane(name) {
  if (!S.result) return;
  if (name === 'markdown') el.panes.markdown.textContent = ensureMarkdown();
  else if (name === 'json') el.panes.json.textContent = ensureJson();
}

function setTab(name) {
  S.tab = name;
  ensurePane(name);
  $$('button', el.tabs).forEach((b) => {
    const on = b.dataset.tab === name;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', on);
  });
  for (const [k, node] of Object.entries(el.panes)) node.hidden = k !== name;
}

el.tabs.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tab]');
  if (b) setTab(b.dataset.tab);
});

function currentText() {
  if (!S.result) return '';
  if (S.tab === 'markdown' || S.tab === 'preview') return ensureMarkdown();
  if (S.tab === 'json') return ensureJson();
  return S.result.text;
}

el.copy.addEventListener('click', async () => {
  const text = currentText();
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    const old = el.copy.title;
    el.copy.title = 'Copied';
    setTimeout(() => { el.copy.title = old; }, 1200);
  } catch { setStatus('Clipboard blocked by the browser.', 'err'); }
});

el.download.addEventListener('click', () => {
  if (!S.result) return;
  const ext = S.tab === 'json' ? 'json' : S.tab === 'doclang' ? 'doclang' : 'md';
  const name = (S.pages[S.cur]?.name || 'page').replace(/\.[a-z]+$/i, '').replace(/[^\w\-]+/g, '-').toLowerCase();
  const blob = new Blob([currentText()], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${name}.${ext}`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
});

/* ── view controls ───────────────────────────────────────── */

$$('#viewSeg button').forEach((b) => b.addEventListener('click', () => {
  S.view = b.dataset.view;
  $$('#viewSeg button').forEach((x) => x.classList.toggle('on', x === b));
  el.stage.classList.toggle('plain', S.view === 'plain');
}));

function applyZoom() {
  const base = Math.min(el.wrap.clientWidth - 44, 760);
  el.pageBox.style.width = Math.max(240, Math.round(base * S.zoom)) + 'px';
  el.zoomVal.textContent = Math.round(S.zoom * 100) + '%';
}
$('#zoomIn').addEventListener('click', () => { S.zoom = Math.min(2.5, S.zoom + 0.15); applyZoom(); });
$('#zoomOut').addEventListener('click', () => { S.zoom = Math.max(0.4, S.zoom - 0.15); applyZoom(); });
el.zoomVal.addEventListener('click', () => { S.zoom = 1; applyZoom(); });
addEventListener('resize', applyZoom);

/* ── dialog ──────────────────────────────────────────────── */

el.engineHelp.addEventListener('click', () => el.sheet.showModal());
el.sheetClose.addEventListener('click', () => el.sheet.close());
el.sheet.addEventListener('click', (e) => { if (e.target === el.sheet) el.sheet.close(); });

/* ── mobile nav ──────────────────────────────────────────── */

const isMobile = () => matchMedia('(max-width: 980px)').matches;

const nav = document.createElement('nav');
nav.className = 'mobile-nav';
nav.innerHTML = `<button data-tab="input">Input</button><button data-tab="stage" class="on">Page</button><button data-tab="output">Output</button>`;
document.body.appendChild(nav);
document.body.dataset.tab = 'stage';
function mobileTab(tab) {
  if (!isMobile()) return;
  document.body.dataset.tab = tab;
  $$('button', nav).forEach((x) => x.classList.toggle('on', x.dataset.tab === tab));
}
nav.addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b) mobileTab(b.dataset.tab);
});

/* Thumbnails are 27 KB of JPEG, not 784 KB of PNG, and they are attached
   after the page is usable — the empty screen paints without waiting on them. */
const thumbs = [
  ['#thumbReport', 'samples/thumbs/report.jpg'],
  ['#thumbPaper', 'samples/thumbs/page1.jpg'],
  ['#thumbUrdu', 'samples/thumbs/urdu.jpg'],
];
const attachThumbs = () => {
  for (const [sel, src] of thumbs) { const n = $(sel); if (n && !n.src) n.src = src; }
};
if ('requestIdleCallback' in window) requestIdleCallback(attachThumbs, { timeout: 1200 });
else setTimeout(attachThumbs, 200);
el.quant.value = 'auto';
setEngine('liteparse');
initDevice();
applyZoom();

/* The worker adds COOP/COEP so the page becomes crossOriginIsolated, which is
   what enables SharedArrayBuffer and therefore multi-threaded WASM. Hosts that
   already send those headers (our dev server, Netlify) are isolated on the
   first load; static hosts like GitHub Pages are not, so we register the
   worker and reload once it takes control. */
/* ── install, updates, connectivity ──────────────────────── */

let installPrompt = null;

addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  el.installBtn.hidden = false;
});
addEventListener('appinstalled', () => {
  installPrompt = null;
  el.installBtn.hidden = true;
  setStatus('Unfold is installed — it opens offline from your home screen.');
});
el.installBtn.addEventListener('click', async () => {
  if (!installPrompt) { setStatus('Install from your browser menu: “Add to Home screen”.'); return; }
  await installPrompt.prompt();
  const { outcome } = await installPrompt.userChoice.catch(() => ({ outcome: 'dismissed' }));
  installPrompt = null;
  el.installBtn.hidden = true;
  if (outcome === 'dismissed') setStatus('Installation dismissed. The app still works in a tab.');
});

addEventListener('offline', () => setStatus('Offline — cached models and voices still work.'));
addEventListener('online', () => setStatus('Back online.'));

const offerUpdate = (registration) => {
  if (!registration?.waiting) return;
  el.updateToast.hidden = false;
  el.updateReload.onclick = () => {
    el.updateReload.disabled = true;
    registration.waiting.postMessage({ type: 'skip-waiting' });
  };
};

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('sw.js', { scope: './', updateViaCache: 'none' }).then((registration) => {
    // first-load isolation: the workers set COOP/COEP, so the first visit
    // needs one reload once the service worker takes control.
    if (!crossOriginIsolated && !navigator.serviceWorker.controller) {
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (sessionStorage.getItem('dw.reloaded') === '1') return;
        sessionStorage.setItem('dw.reloaded', '1');
        location.reload();
      });
    }
    offerUpdate(registration);
    registration.addEventListener('updatefound', () => {
      const next = registration.installing;
      next?.addEventListener('statechange', () => {
        if (next.state === 'installed' && navigator.serviceWorker.controller) offerUpdate(registration);
      });
    });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) registration.update().catch(() => {}); });
  }).catch(() => {});
}
