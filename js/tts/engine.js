/* The sanoTTS engine, main-thread side.
 *
 * Owns one worker (js/sanotts-worker.js), which owns the WebAssembly. This
 * side fetches a voice's weights once, verifies them, and hands them to the
 * worker exactly once. After that, speech is text in, PCM out: no cache reads,
 * no re-transfers, no repeated f16 widening. `unload()` gives the worker's
 * memory back when a voice is dropped.
 *
 * Downloads are deduped by URL (store.js), resumable within the session, and
 * cancellable through the AbortSignal passed to `install()`.
 */

import { VOICE_BASE, VOICE_MIRROR } from './catalog.js';
import { fetchCached } from './store.js';

export class SanoTtsEngine {
  constructor({ onProgress } = {}) {
    this.onProgress = onProgress || (() => {});
    this.worker = null;
    this.ready = null;
    this.pending = new Map();
    this.seq = 0;
    this.loading = new Map();     // voice key -> promise
    this.loaded = new Map();      // voice key -> descriptor
    this.lastUsed = new Map();    // voice key -> monotonic counter (for LRU)
    this.tick = 0;
    this.broken = false;
  }

  spawn() {
    if (this.worker) return;
    this.worker = new Worker(new URL('../sanotts-worker.js', import.meta.url));
    this.worker.onmessage = ({ data }) => {
      const job = this.pending.get(data.id);
      if (!job) return;
      this.pending.delete(data.id);
      if (data.error) job.reject(Object.assign(new Error(data.error), { stack: data.stack || '' }));
      else job.resolve(data);
    };
    this.worker.onerror = (event) => {
      // A crashed worker must not poison the session: reject what is in
      // flight, drop the worker, and let the next call start a fresh one.
      const err = new Error(event.message || 'The speech worker crashed');
      for (const job of this.pending.values()) job.reject(err);
      this.pending.clear();
      this.worker?.terminate();
      this.worker = null;
      this.ready = null;
      this.loaded.clear();
      this.lastUsed.clear();
      this.broken = true;
      this.onProgress({ stage: 'error', error: err.message });
    };
  }

  call(message, transfer = []) {
    this.spawn();
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, ...message }, transfer);
    });
  }

  async init() {
    if (!this.ready) {
      this.broken = false;
      this.ready = this.call({ type: 'init' }).then((r) => r.ready).catch((e) => {
        this.ready = null;
        throw e;
      });
    }
    return this.ready;
  }

  /**
   * Fetch, verify and hand a voice to the worker. Idempotent: a second call
   * for a loaded voice does nothing, and concurrent calls share one download.
   */
  async install(voice, { onProgress, signal, force = false, parallel = false } = {}) {
    if (!force && this.loaded.has(voice.key)) return { bytes: this.loaded.get(voice.key).bytes, cached: true, loaded: true };
    const pending = this.loading.get(voice.key);
    if (pending) return pending;

    const run = (async () => {
      await this.init();
      const bases = voice.base ? [voice.base] : voice.mirror !== false ? [VOICE_BASE, VOICE_MIRROR] : [VOICE_BASE];
      const report = (stage, pct, detail = {}) => {
        const p = { stage, pct, key: voice.key, ...detail };
        onProgress?.(p);
        this.onProgress(p);
      };

      // meta.json first: tiny, and its failure names the real problem.
      let meta = voice.meta || null;
      let dir = null;
      if (!meta) {
        const failures = [];
        for (const base of bases) {
          const b = base.endsWith('/') ? base : base + '/';
          const metaUrl = `${b}voices/${voice.key}/meta.json`;
          try {
            const { bytes } = await fetchCached(metaUrl, { signal });
            meta = JSON.parse(new TextDecoder().decode(bytes));
            dir = `${b}voices/${voice.key}/`;
            break;
          } catch (err) {
            if (signal?.aborted) throw err;
            failures.push(`${b}: ${err.message}`);
          }
        }
        if (!meta) throw new Error(`Could not load "${voice.key}" from any host — ${failures.join('; ')}`);
      } else {
        dir = voice.base || `${VOICE_BASE}voices/${voice.key}/`;
      }
      dir = dir.endsWith('/') ? dir : dir + '/';

      const frontName = meta.front || voice.front;
      // nano_dsp voices ship their decoder as `dsp_decoder_f32.bin` and name it
      // `dsp` in meta.json; everything else calls it `dec`.
      const decName = meta.dec || meta.dsp || voice.dec;
      const expectFront = Number(meta.front_bytes ?? voice.frontBytes) || 0;
      const expectDec = Number(meta.dec_bytes ?? meta.dsp_bytes ?? voice.decBytes) || 0;

      const [frontRes, decRes] = await (parallel
        ? Promise.all([
            fetchCached(dir + frontName, {
              signal, expectedBytes: expectFront || undefined, expectedSha256: meta.front_sha256,
              onProgress: (p) => report('front', p.pct * 0.45, p),
            }),
            fetchCached(dir + decName, {
              signal, expectedBytes: expectDec || undefined, expectedSha256: meta.dec_sha256 || meta.dsp_sha256,
              onProgress: (p) => report('dec', 0.45 + p.pct * 0.55, p),
            }),
          ])
        : (async () => {
            // One connection at a time on phones: two parallel 5 MB fetches
            // halve the throughput of each other and spike memory.
            const f = await fetchCached(dir + frontName, {
              signal, expectedBytes: expectFront || undefined, expectedSha256: meta.front_sha256,
              onProgress: (p) => report('front', p.pct * 0.45, p),
            });
            const d = await fetchCached(dir + decName, {
              signal, expectedBytes: expectDec || undefined, expectedSha256: meta.dec_sha256 || meta.dsp_sha256,
              onProgress: (p) => report('dec', 0.45 + p.pct * 0.55, p),
            });
            return [f, d];
          })());

      const descriptor = {
        ...voice,
        ...meta,
        key: voice.key,
        // Our dispatch key and the voice's own meta.json `runtime` are not the
        // same thing: catalog `nano_dsp` ships meta.json `runtime: nano_dsp_js`.
        runtime: voice.runtime || meta.runtime,
        metaRuntime: meta.runtime || voice.metaRuntime,
        base: dir,
        front: frontName,
        dec: decName,
        frontBytes: frontRes.bytes.length,
        decBytes: decRes.bytes.length,
        frontFloats: voice.frontFloats ?? meta.front_dims?.weight_floats ?? 0,
        decFloats: voice.decFloats ?? meta.dec_dims?.weight_floats ?? 0,
        frontMeta: voice.frontMeta ?? meta.front_dims?.meta_bytes ?? 0,
        decMeta: voice.decMeta ?? meta.dec_dims?.meta_bytes ?? 0,
        module: meta.module || voice.module,
        exportName: meta.export_name || voice.exportName,
        lineage: meta.lineage || voice.lineage || voice.key,
      };

      // Hand ownership over: the worker keeps the bytes from here on.
      const out = await this.call({
        type: 'load',
        key: voice.key,
        voice: descriptor,
        front: frontRes.bytes.buffer,
        dec: decRes.bytes.buffer,
      }, [frontRes.bytes.buffer, decRes.bytes.buffer]);

      descriptor.bytes = out.bytes;
      this.loaded.set(voice.key, descriptor);
      this.lastUsed.set(voice.key, ++this.tick);
      report('done', 1, { bytes: out.bytes, loaded: true });
      return { bytes: out.bytes, cached: frontRes.fromCache && decRes.fromCache, loaded: true };
    })().finally(() => this.loading.delete(voice.key));

    this.loading.set(voice.key, run);
    return run;
  }

  /** Backwards-compatible name used by the studio's prefetch path. */
  ensureVoice(voice, opts = {}) {
    return this.install(voice, opts);
  }

  /** Synthesize text with an installed voice. Returns Float32 PCM + timings. */
  async speak(text, { voice, lengthScale } = {}) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) throw new Error('Nothing to read yet.');
    if (!this.loaded.has(voice.key)) await this.install(voice);
    this.lastUsed.set(voice.key, ++this.tick);
    const t0 = performance.now();
    const msg = await this.call({ type: 'synth', key: voice.key, text: clean, lengthScale });
    const seconds = msg.pcm.length / msg.sr;
    return {
      pcm: msg.pcm,
      sampleRate: msg.sr,
      seconds,
      phonemes: msg.phonemes,
      ms: performance.now() - t0,
      g2pMs: msg.g2pMs,
      synthMs: msg.synthMs,
      arenaPeak: msg.arenaPeak,
      bytes: this.loaded.get(voice.key)?.bytes || 0,
      voice: voice.key,
      cached: true,
    };
  }

  get loadedKeys() {
    return [...this.loaded.keys()];
  }

  get loadedBytes() {
    return [...this.loaded.values()].reduce((n, v) => n + (v.bytes || 0), 0);
  }

  /** Give the worker's memory back without touching the on-disk cache. */
  async unload(key) {
    if (!this.worker) return false;
    try {
      await this.call({ type: 'unload', key });
    } catch { /* worker already gone */ }
    if (key) { this.loaded.delete(key); this.lastUsed.delete(key); }
    else { this.loaded.clear(); this.lastUsed.clear(); }
    return true;
  }

  dispose() {
    try { this.worker?.postMessage({ type: 'dispose' }); } catch {}
    this.worker?.terminate();
    this.worker = null;
    this.ready = null;
    this.pending.clear();
    this.loaded.clear();
    this.lastUsed.clear();
  }

  /** Least-recently-used loaded voice, excluding `keep`. */
  lru(keep) {
    let victim = null;
    let at = Infinity;
    for (const key of this.loaded.keys()) {
      if (key === keep) continue;
      const t = this.lastUsed.get(key) || 0;
      if (t < at) { at = t; victim = key; }
    }
    return victim;
  }
}

export { RUNTIME_BASE, VOICE_BASE, VOICE_MIRROR } from './catalog.js';
