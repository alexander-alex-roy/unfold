/* Inference engines.
   1. browser  — Granite Docling 258M, ONNX in a worker, cached on device
   2. endpoint — Granite Docling V2 500M / 2B behind any OpenAI-compatible API
   3. sample   — a pre-computed parse that ships with the page */

export const BROWSER_MODEL = 'onnx-community/granite-docling-258M-ONNX';
export const MODEL_MB = { q4: 385, int8: 410, fp16: 610, auto: 385 };

export const BROWSER_PROMPT = 'Convert this page to docling.';

export function buildPrompt(tasks) {
  if (!tasks || !tasks.length) return '<doclang>';
  return '<doclang> [' + tasks.map((t) => `<${t}>`).join(', ') + ']';
}

export async function detectDevice() {
  const cores = navigator.hardwareConcurrency || 2;
  const mem = navigator.deviceMemory || 0;
  let webgpu = false;
  try {
    if (navigator.gpu) {
      const adapter = await navigator.gpu.requestAdapter();
      webgpu = !!adapter;
    }
  } catch { webgpu = false; }
  return { webgpu, cores, mem, coarse: matchMedia('(pointer: coarse)').matches };
}

export function recommendQuant(dev, pref) {
  if (pref && pref !== 'auto') return pref;
  if (dev.webgpu) return 'q4f16';
  if (dev.cores >= 8 && (!dev.mem || dev.mem >= 8)) return 'q4';
  return 'q4';
}

const CACHE_NAME = 'transformers-cache';
const MODEL_CACHE = 'unfold-models';

async function cacheBytes(name) {
  let files = 0;
  let bytes = 0;
  try {
    if (typeof caches === 'undefined' || !(await caches.has(name))) return { files, bytes };
    const cache = await caches.open(name);
    const keys = await cache.keys();
    files = keys.length;
    for (const req of keys) {
      const res = await cache.match(req, { ignoreSearch: true });
      const len = Number(res?.headers.get('content-length')) || 0;
      if (len) bytes += len;
      else if (res) bytes += (await res.clone().arrayBuffer()).byteLength;
    }
  } catch { /* private mode, no Cache API */ }
  return { files, bytes };
}

export async function cacheInfo() {
  // `unfold-models` is where the OCR weights really live now (the worker caches
  // them itself, see js/model-cache.js); `transformers-cache` is still counted
  // because older installs put them there.
  const [models, legacy, tts] = await Promise.all([
    cacheBytes(MODEL_CACHE), cacheBytes(CACHE_NAME), cacheBytes('unfold-tts'),
  ]);
  let files = models.files + legacy.files;
  let bytes = models.bytes + legacy.bytes;
  if (!bytes) {
    const saved = +localStorage.getItem('dw.bytes') || 0;
    bytes = saved;
    files ||= saved ? 1 : 0;
  }
  return { files, bytes, cached: files > 0 || tts.files > 0, ttsFiles: tts.files, ttsBytes: tts.bytes };
}

export async function clearCache() {
  for (const name of [MODEL_CACHE, CACHE_NAME]) {
    try {
      if (typeof caches !== 'undefined' && (await caches.has(name))) await caches.delete(name);
    } catch {}
  }
  localStorage.removeItem('dw.cached');
  localStorage.removeItem('dw.bytes');
}

export async function askPersistence() {
  try {
    if (navigator.storage?.persist) {
      const already = await navigator.storage.persisted();
      if (!already) return await navigator.storage.persist();
      return true;
    }
  } catch {}
  return false;
}

/* ── downscale helpers ───────────────────────────────────── */

export async function pageBitmap(page, maxSide = 1500) {
  const src = page.blob || page.url;
  const bmp = await createImageBitmap(src);
  const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  if (scale === 1) return bmp;
  const w = Math.round(bmp.width * scale);
  const h = Math.round(bmp.height * scale);
  // Resize during decode: the browser scales in its image pipeline instead of
  // asking us to allocate a canvas, draw and read back on the main thread.
  try {
    const small = await createImageBitmap(bmp, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high' });
    bmp.close?.();
    return small;
  } catch {
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bmp, 0, 0, w, h);
    bmp.close?.();
    return await createImageBitmap(canvas);
  }
}

export async function pageDataUrl(page, maxSide = 1500) {
  const bmp = await pageBitmap(page, maxSide);
  const canvas = document.createElement('canvas');
  canvas.width = bmp.width; canvas.height = bmp.height;
  canvas.getContext('2d').drawImage(bmp, 0, 0);
  bmp.close?.();
  return canvas.toDataURL('image/jpeg', 0.86);
}

/* ── 1. browser engine ───────────────────────────────────── */

export class BrowserEngine {
  constructor({ quant = 'auto', device = 'auto', onProgress } = {}) {
    this.quant = quant;
    this.device = device;
    this.onProgress = onProgress || (() => {});
    this.worker = null;
    this.ready = false;
    this.loading = null;
  }

  spawn() {
    if (this.worker) return;
    this.worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e) => this.handle(e.data);
    this.worker.onerror = (e) => this.fail(e.message || 'Worker failed to start');
    this.pending = new Map();
    this.seq = 0;
  }

  handle(msg) {
    if (msg.type === 'progress' || msg.type === 'ready') {
      this.onProgress(msg);
      if (msg.type === 'ready' && this._loadResolve) {
        this.ready = true;
        this._loadResolve(msg);
        this._loadResolve = null;
      }
      return;
    }
    if (msg.type === 'error') {
      if (this._loadReject) { this._loadReject(new Error(msg.message)); this._loadReject = null; }
      const job = this.job;
      if (job) { job.reject(new Error(msg.message)); this.job = null; }
      return;
    }
    const job = this.job;
    if (!job) return;
    if (msg.type === 'delta') job.onDelta?.(msg.text, msg.tokens, msg.tps);
    else if (msg.type === 'done') { this.job = null; job.resolve(msg); }
  }

  fail(message) {
    const err = new Error(message);
    if (this._loadReject) { this._loadReject(err); this._loadReject = null; }
    if (this.job) { this.job.reject(err); this.job = null; }
  }

  load() {
    if (this.ready) return Promise.resolve({ cached: true });
    if (this.loading) return this.loading;
    this.spawn();
    this.loading = new Promise((resolve, reject) => {
      this._loadResolve = resolve;
      this._loadReject = reject;
      const dev = this.device === 'auto' ? (navigator.gpu ? 'webgpu' : 'wasm') : this.device;
      this.dev = dev;
      this.worker.postMessage({ type: 'load', quant: this.quant, device: dev });
    }).finally(() => { this.loading = null; });
    return this.loading;
  }

  async run(page, { prompt = BROWSER_PROMPT, maxTokens = 3072, onDelta } = {}) {
    await this.load();
    const bitmap = await pageBitmap(page);
    return new Promise((resolve, reject) => {
      this.job = { resolve, reject, onDelta };
      this.worker.postMessage({ type: 'run', bitmap, prompt, maxTokens, quant: this.quant, device: this.dev }, [bitmap]);
    });
  }

  dispose() {
    this.worker?.postMessage({ type: 'dispose' });
    this.worker?.terminate();
    this.worker = null;
    this.ready = false;
  }
}

/* ── 2. liteparse engine (OCRia-nano-1) ──────────────────── */

export const LITEPARSE_MB = 54;

export async function pagePng(page, maxSide = 2000) {
  const bmp = await pageBitmap(page, maxSide);
  const canvas = document.createElement('canvas');
  canvas.width = bmp.width;
  canvas.height = bmp.height;
  canvas.getContext('2d').drawImage(bmp, 0, 0);
  bmp.close?.();
  const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
  return blob.arrayBuffer();
}

export class LiteparseEngine {
  constructor({ onProgress } = {}) {
    this.onProgress = onProgress || (() => {});
    this.worker = null;
    this.ready = false;
    this.loading = null;
    this.job = null;
  }

  spawn() {
    if (this.worker) return;
    this.worker = new Worker(new URL('./liteparse-worker.js', import.meta.url), { type: 'module' });
    this.worker.onmessage = (e) => this.handle(e.data);
    this.worker.onerror = (e) => this.fail(e.message || 'Worker failed to start');
  }

  handle(msg) {
    if (msg.type === 'progress' || msg.type === 'ready') {
      this.onProgress(msg);
      if (msg.type === 'ready') {
        this.ready = true;
        this._loadResolve?.(msg);
        this._loadResolve = null;
      }
      return;
    }
    if (msg.type === 'error') {
      this.fail(msg.message);
      return;
    }
    if (msg.type === 'done' && this.job) {
      const job = this.job;
      this.job = null;
      job.resolve(msg);
    }
  }

  fail(message) {
    const err = new Error(message);
    this._loadReject?.(err);
    this._loadReject = null;
    this.job?.reject(err);
    this.job = null;
  }

  load() {
    if (this.ready) return Promise.resolve({ cached: true });
    if (this.loading) return this.loading;
    this.spawn();
    this.loading = new Promise((resolve, reject) => {
      this._loadResolve = resolve;
      this._loadReject = reject;
      this.worker.postMessage({ type: 'load' });
    }).finally(() => { this.loading = null; });
    return this.loading;
  }

  async run(page) {
    await this.load();
    // Hand the bitmap over and let the worker encode it: a 2000 px PNG takes
    // 60–120 ms to compress, and doing it here would block the main thread
    // before the parse even starts.
    const bitmap = await pageBitmap(page, 2000);
    return new Promise((resolve, reject) => {
      this.job = { resolve, reject };
      this.worker.postMessage({ type: 'run', bitmap }, [bitmap]);
    });
  }

  dispose() {
    this.worker?.postMessage({ type: 'dispose' });
    this.worker?.terminate();
    this.worker = null;
    this.ready = false;
  }
}

/* ── 2b. urdu OCR engine (Tesseract) ─────────────────────── */

export class UrduOcrEngine {
  constructor({ lang = 'urd', onProgress } = {}) {
    this.lang = lang;
    this.onProgress = onProgress || (() => {});
    this.worker = null;
    this.job = null;
  }

  spawn() {
    if (this.worker) return;
    this.worker = new Worker(new URL('./ocr-urdu-worker.js', import.meta.url));
    this.worker.onmessage = (e) => {
      const msg = e.data;
      if (msg.type === 'error') { this.job?.reject(new Error(msg.message)); this.job = null; return; }
      if (msg.type === 'done' && this.job) { const j = this.job; this.job = null; j.resolve(msg); }
    };
    this.worker.onerror = (e) => { this.job?.reject(new Error(e.message || 'OCR worker failed')); this.job = null; };
  }

  async load() { this.spawn(); }

  async run(page) {
    this.spawn();
    const bmp = await createImageBitmap(page.blob || page.url);
    const { width, height } = bmp;
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    canvas.getContext('2d').drawImage(bmp, 0, 0);
    bmp.close?.();
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
    const bytes = await blob.arrayBuffer();
    return new Promise((resolve, reject) => {
      this.job = { resolve, reject };
      this.worker.postMessage({ type: 'run', bytes, width, height, lang: this.lang }, [bytes]);
    });
  }

  dispose() {
    this.worker?.postMessage({ type: 'dispose' });
    this.worker?.terminate();
    this.worker = null;
  }
}

/* ── 3. endpoint engine ──────────────────────────────────── */

export class EndpointEngine {
  constructor({ baseUrl, model, apiKey }) {
    this.baseUrl = (baseUrl || '').replace(/\/+$/, '');
    this.model = model || 'granite-docling-v2-500m';
    this.apiKey = apiKey || '';
  }

  async run(page, { prompt = '<doclang>', maxTokens = 8192, onDelta } = {}) {
    if (!this.baseUrl) throw new Error('Add an endpoint URL first.');
    const url = this.baseUrl + '/chat/completions';
    const dataUrl = await pageDataUrl(page, 1600);
    const body = {
      model: this.model,
      messages: [{
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: dataUrl } },
          { type: 'text', text: prompt },
        ],
      }],
      max_tokens: maxTokens,
      temperature: 0,
      stream: true,
    };
    const t0 = performance.now();
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body: JSON.stringify(body),
      });
    } catch (err) {
      throw new Error(`Could not reach ${url}. Check the URL and that the server allows CORS.`);
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Endpoint returned ${res.status}. ${detail.slice(0, 240)}`);
    }

    if (!(res.headers.get('content-type') || '').includes('event-stream')) {
      const json = await res.json();
      const text = json.choices?.[0]?.message?.content || '';
      onDelta?.(text);
      return { text, ms: performance.now() - t0, tokens: json.usage?.completion_tokens || 0 };
    }

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let text = '';
    let tokens = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        const s = line.trim();
        if (!s.startsWith('data:')) continue;
        const payload = s.slice(5).trim();
        if (payload === '[DONE]') continue;
        try {
          const json = JSON.parse(payload);
          const piece = json.choices?.[0]?.delta?.content || '';
          if (piece) { text += piece; tokens++; onDelta?.(piece, tokens); }
        } catch {}
      }
    }
    return { text, ms: performance.now() - t0, tokens };
  }
}

/* ── 3. sample engine ────────────────────────────────────── */

export class SampleEngine {
  constructor(index = 'samples/index.json') { this.index = index; this.data = null; }

  async list() {
    if (!this.data) this.data = await fetch(this.index).then((r) => r.json());
    return this.data;
  }

  async run(page, { onDelta } = {}) {
    const idx = await this.list();
    const entry = idx.find((s) => s.page === page.sample) || idx[0];
    if (!entry) throw new Error('No sample for this page.');
    const text = await fetch(entry.doclang).then((r) => r.text());
    onDelta?.(text);
    return { text, ms: 0, tokens: 0, sample: entry };
  }
}
