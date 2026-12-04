/* LiteParse + OCRia-nano-1 in a worker.
   A different kind of engine from worker.js: not a VLM at all, but a 8.1M-parameter
   stack (line detector, script router, four recognisers, LayoutNet) that emits
   layout blocks with page geometry. ~32 MB of ONNX plus a 22 MB wasm, against
   385 MB for the 258M Docling build, and it is faster on a CPU.

   The worker's job is to turn its blocks into DocLang, so the rest of the app —
   overlay, Markdown, HTML, JSON — works without knowing which engine ran. */

import { installModelCache, modelCacheStats } from './model-cache.js';

// Before anything fetches: the 54 MB LiteParse stack and its layout model are
// cached once and then read from `unfold-models`, so a reload is a cache hit.
installModelCache();

const CDN = 'https://cdn.jsdelivr.net/npm/@llamaindex/liteparse-wasm@2.22.0/pkg/liteparse_wasm.js';

let mod = null;
let ocria = null;
let parser = null;

const post = (m, t) => self.postMessage(m, t || []);

function progress(stage, pct) { post({ type: 'progress', stage, pct }); }

async function load() {
  if (parser) return;
  const t0 = performance.now();
  const before = modelCacheStats();

  progress('wasm', 0.05);
  mod = await import(CDN);
  progress('wasm', 0.15);
  await mod.default();                       // 22 MB wasm, compiled once per session
  progress('models', 0.35);

  // OcriaNano.fromUrl fetches from the HF release and checks every file's
  // size and sha256 against the pinned manifest. LayoutNet is the 17 MB
  // table/layout model; without it tables come back as plain text.
  ocria = await mod.OcriaNano.fromUrl({ layout: true });
  progress('models', 0.85);

  parser = mod.LiteParse.withOcriaNano({
    extractBlocks: true,
    ocrEnabled: true,
    ocrLanguage: 'eng',
    imageMode: 'placeholder',
    dpi: 200,
    continueOnPageError: true,
  }, ocria);

  const after = modelCacheStats();
  post({
    type: 'ready', ms: performance.now() - t0, layout: ocria.hasLayoutModel,
    // No download at all this time: the 54 MB stack came out of unfold-models.
    cached: after.misses === before.misses,
  });
}

/* ── blocks → DocLang ────────────────────────────────────── */

const loc = (v) => Math.max(0, Math.min(500, Math.round(v)));
const box = (b, w, h) => (b
  ? `<loc_${loc((b.x / w) * 500)}><loc_${loc((b.y / h) * 500)}>` +
    `<loc_${loc(((b.x + b.width) / w) * 500)}><loc_${loc(((b.y + b.height) / h) * 500)}>`
  : '');

const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

function tableTag(block, w, h) {
  const rows = block.rows || [];
  if (!rows.length) return '';
  const cols = Math.max(...rows.map((r) => r.length));
  let out = `<table>${box(block.bbox, w, h)}<otsl>`;
  rows.forEach((row, ri) => {
    for (let ci = 0; ci < cols; ci++) {
      const cell = row[ci];
      const text = clean(cell?.text);
      // first row is the header when the model found one; merged_table has no
      // separate header field, so the first row is the best available guess
      const tag = ri === 0 ? 'ched' : 'fcel';
      out += `<${tag}>${box(cell?.bbox, w, h)}${text}`;
    }
    out += '<nl>';
  });
  return out + '</otsl></table>\n';
}

function toDocLang(page) {
  const w = page.width || 1;
  const h = page.height || 1;
  const out = [];
  for (const b of page.blocks || []) {
    const text = clean(b.text);
    switch (b.kind) {
      case 'heading': {
        const lvl = Math.max(1, Math.min(6, b.level || 2));
        if (text) out.push(`<section_header_level_${lvl}>${box(b.bbox, w, h)}${text}</section_header_level_${lvl}>`);
        break;
      }
      case 'paragraph':
      case 'text':
        if (text) out.push(`<text>${box(b.bbox, w, h)}${text}</text>`);
        break;
      case 'list_item':
        if (text) out.push(`<list_item>${box(b.bbox, w, h)}${text}</list_item>`);
        break;
      case 'code':
        if (b.lines?.length) out.push(`<code>${box(b.bbox, w, h)}${b.lines.join('\n')}</code>`);
        else if (text) out.push(`<code>${box(b.bbox, w, h)}${text}</code>`);
        break;
      case 'table':
      case 'merged_table':
      case 'grid_fallback':
        out.push(tableTag(b, w, h));
        break;
      case 'figure':
        out.push(`<picture>${box(b.bbox, w, h)}<caption></caption></picture>`);
        break;
      // page_header / page_footer / rule: chrome, dropped from the body
      default:
        break;
    }
  }
  return `<doclang>${out.join('\n')}\n</doclang>`;
}

/* ── run ─────────────────────────────────────────────────── */

async function toPngBytes(bitmap) {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  canvas.getContext('2d').drawImage(bitmap, 0, 0);
  bitmap.close?.();
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  return new Uint8Array(await blob.arrayBuffer());
}

async function run(msg) {
  await load();
  const bytes = msg.bitmap ? await toPngBytes(msg.bitmap) : new Uint8Array(msg.bytes);
  const t0 = performance.now();
  const res = await parser.parse(bytes);
  const page = res.pages[0];
  if (!page) throw new Error('No page in the result.');
  const ms = performance.now() - t0;

  const doclang = toDocLang(page);
  const blocks = (page.blocks || []).length;
  const textChars = (page.text || '').length;

  post({
    type: 'done',
    doclang,
    ms,
    blocks,
    textChars,
    // the engine has no token stream, so the UI reports time and blocks instead
    tokens: 0,
    pages: res.totalPages,
    pageW: page.width,
    pageH: page.height,
  });
}

self.onmessage = async (e) => {
  const msg = e.data || {};
  try {
    if (msg.type === 'load') await load();
    else if (msg.type === 'run') await run(msg);
    else if (msg.type === 'dispose') { ocria?.free?.(); parser?.free?.(); close(); }
  } catch (err) {
    post({ type: 'error', message: err?.message || String(err) });
  }
};
