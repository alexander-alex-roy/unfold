/* Runs the sanoTTS text→PCM stack off the main thread.
 *
 * Two runtimes, both compiled to WebAssembly and vendored in tts/sanotts/:
 *   piperlite — one generic runtime for the 22.05 kHz Piper voices; shapes
 *               come from the voice's own meta.json.
 *   snt_nano  — one module per lineage (English 294k int8 and 2.27M f32);
 *               the shapes are baked into the module, so a mismatch is caught
 *               by asking the module for its weight format rather than by
 *               listening for the noise it would otherwise produce.
 *
 * Weight blobs are transferred here ONCE per voice and kept (widened to f32
 * here, not on the main thread). Re-speaking a sentence therefore costs no
 * download, no Cache API read, no structured clone and no f16→f32 pass — the
 * things that used to happen on every utterance. `unload` drops them on
 * request so switching voices on a phone does not keep both resident.
 *
 * The page decides which host to fetch from; this worker never touches the
 * network.
 */
const base = new URL('../tts/sanotts/', self.location.href).href;
importScripts(base + 'snt_g2p.js', base + 'snt_voice.js');

// en-normalize is an ES module; this worker is classic, so it is loaded with a
// dynamic import once and kept.
let normalizeEnglish = null;
async function englishText(text) {
  normalizeEnglish ||= (await import(new URL('./tts/en-normalize.js', self.location.href))).normalizeEnglish;
  return normalizeEnglish(text);
}

const MAX_IDS = 1024;
const ARENA = 16 * 1024 * 1024;
const OUT_CAP = 24000 * 30;

let G2P, Voice, g2pReady, trellis = null;
const nanoModules = new Map();          // lineage -> Promise<module>
const dspVoices = new Map();            // voice key -> SaanoNanoDsp voice
const weights = new Map();              // voice key -> {front, dec, voice, bytes}

function toHeap(mod, bytes) {
  const ptr = mod._malloc(bytes.length);
  mod.HEAPU8.set(bytes, ptr);
  return ptr;
}

function widenF16(bytes, floats, metaBytes) {
  const head = Number(metaBytes) || 0;
  const n = Number(floats) || 0;
  if (!n || bytes.length !== head + 2 * n) throw new Error('f16 blob does not match its meta.json dims');
  const out = new Uint8Array(head + 4 * n);
  out.set(bytes.subarray(0, head), 0);
  const src = new DataView(bytes.buffer, bytes.byteOffset + head, 2 * n);
  const dst = new DataView(out.buffer, head, 4 * n);
  for (let i = 0; i < n; i++) {
    const b = src.getUint16(i * 2, true);
    const exp = (b >> 10) & 0x1f;
    const frac = b & 0x3ff;
    const sign = (b & 0x8000) ? -1 : 1;
    let v;
    if (exp === 0) v = sign * frac * 5.960464477539063e-8;
    else if (exp === 31) v = frac ? NaN : sign * Infinity;
    else v = sign * Math.pow(2, exp - 25) * (1024 + frac);
    dst.setFloat32(i * 4, v, true);
  }
  return out;
}

async function init() {
  g2pReady ??= (async () => {
    const locateFile = (f) => base + f;
    if (typeof self.SaanoG2P !== 'function') throw new Error('snt_g2p.js did not define SaanoG2P');
    if (typeof self.SaanoVoice !== 'function') throw new Error('snt_voice.js did not define SaanoVoice');
    [G2P, Voice] = await Promise.all([
      self.SaanoG2P({ locateFile }),
      self.SaanoVoice({ locateFile }),
    ]);
    if (typeof G2P._snt_g2p_init !== 'function') throw new Error('snt_g2p.wasm has no _snt_g2p_init');
    const rc = G2P._snt_g2p_init();
    if (rc !== 0) throw new Error(`eSpeak init failed (${rc})`);
    return true;
  })();
  return g2pReady;
}

function setVoice(espeakVoice, slot) {
  if (!G2P._set) G2P._set = G2P.cwrap('snt_g2p_set_voice', 'number', ['string', 'number']);
  const rc = G2P._set(espeakVoice, slot);
  if (rc !== 0) throw new Error(`snt_g2p_set_voice("${espeakVoice}", ${slot}) failed (${rc})`);
}

async function idsFromText(text, voice) {
  // sanoTTS feeds the phonemizer the raw string. On real documents that means
  // it reads "$1,234.50", "7:05pm" and "e.g." literally, which is what makes a
  // good voice sound broken on someone's own text.
  const english = (voice.runtime === 'snt_nano' || voice.runtime === 'nano_dsp')
    || /^en\b/i.test(voice.espeak || '');
  const said = english ? await englishText(text) : text;
  if (voice.runtime === 'snt_nano' || voice.runtime === 'nano_dsp') {
    if (!trellis) {
      importScripts(base + 'trellis_frontend.js');
      if (!self.SaanoTrellisFrontend?.createFrontend) throw new Error('trellis_frontend.js is missing createFrontend()');
      trellis = self.SaanoTrellisFrontend.createFrontend({ module: G2P });
    }
    const out = trellis.textToIds(said);
    if (!out?.ids?.length) throw new Error('the English frontend produced no phonemes');
    return { ids: out.ids, ipa: out.ipa || '' };
  }
  setVoice(voice.espeak, Number(voice.slot) || 0);
  const nBytes = G2P.lengthBytesUTF8(said) + 1;
  const tp = G2P._malloc(nBytes);
  const op = G2P._malloc(MAX_IDS * 4);
  try {
    G2P.stringToUTF8(said, tp, nBytes);
    const n = G2P._snt_g2p_text_to_ids(tp, op, MAX_IDS);
    if (n <= 0) throw new Error(`the phonemizer returned ${n} for ${JSON.stringify(said.slice(0, 40))}`);
    return { ids: new Int32Array(G2P.HEAP32.buffer, op, n).slice(), ipa: '' };
  } finally {
    G2P._free(tp);
    G2P._free(op);
  }
}

async function nanoModule(voice) {
  if (!voice.module || !voice.exportName) throw new Error('this voice\'s meta.json names no nano module');
  let pending = nanoModules.get(voice.lineage);
  if (!pending) {
    pending = (async () => {
      importScripts(base + voice.module);
      const factory = self[voice.exportName];
      if (typeof factory !== 'function') throw new Error(`${voice.module} did not define ${voice.exportName}`);
      const mod = await factory({ locateFile: (f) => base + f });
      if (typeof mod._snt_nano_wasm_synthesize !== 'function') throw new Error(`${voice.module} has no synth export`);
      const fmt = mod._snt_nano_wasm_weight_format();
      const wantF32 = voice.precision === 'f32';
      if ((fmt === 1) !== wantF32) {
        throw new Error(`${voice.module} is built for ${fmt === 1 ? 'f32' : 'int8'} weights, but the voice ships ${voice.precision}`);
      }
      return mod;
    })().catch((e) => { nanoModules.delete(voice.lineage); throw e; });
    nanoModules.set(voice.lineage, pending);
  }
  return pending;
}

/** Take ownership of a voice's bytes and prepare them for its runtime. */
async function loadVoice({ key, voice, front, dec }) {
  if (!key || !voice) throw new Error('load needs a voice descriptor');
  let f = new Uint8Array(front);
  let d = new Uint8Array(dec);
  if (voice.precision === 'f16') {
    // The compact f16 blobs are the reference; the runtime reads f32. Done
    // once here, then kept, instead of on every synthesis.
    f = widenF16(f, voice.frontFloats, voice.frontMeta);
    d = widenF16(d, voice.decFloats, voice.decMeta);
  }
  if (voice.frontBytes && f.length !== voice.frontBytes) {
    throw new Error(`front blob is ${f.length} bytes, expected ${voice.frontBytes}`);
  }
  if (voice.decBytes && d.length !== voice.decBytes) {
    throw new Error(`decoder blob is ${d.length} bytes, expected ${voice.decBytes}`);
  }
  // Compile/validate the runtime module now rather than on the first speak,
  // so a broken module fails at install time.
  if (voice.runtime === 'snt_nano') await nanoModule(voice);
  if (voice.runtime === 'nano_dsp') nanoDspVoice(voice, f, d);
  weights.set(key, { front: f, dec: d, voice, bytes: f.length + d.length });
  return { ready: true, key, bytes: f.length + d.length };
}

/* ---- synthesis paths ---- */

async function synthNano(text, voice, front, dec) {
  const N = await nanoModule(voice);
  const t0 = performance.now();
  const { ids } = await idsFromText(text, voice);
  const g2pMs = performance.now() - t0;
  const ids32 = Int32Array.from(ids);
  const frontP = toHeap(N, front);
  const decP = toHeap(N, dec);
  const idsP = toHeap(N, new Uint8Array(ids32.buffer, 0, ids32.length * 4));
  const textBytes = N.lengthBytesUTF8(text) + 1;
  const textP = N._malloc(textBytes);
  const seedP = N._malloc(8);
  const arenaP = N._malloc(ARENA);
  const outP = N._malloc(OUT_CAP * 4);
  try {
    N.stringToUTF8(text, textP, textBytes);
    if (N._snt_nano_wasm_seed_from_text(textP, seedP) !== 0) throw new Error('seed derivation failed');
    const lo = N.HEAPU32[seedP >> 2];
    const hi = N.HEAPU32[(seedP >> 2) + 1];
    const t1 = performance.now();
    const n = N._snt_nano_wasm_synthesize(frontP, decP, idsP, ids32.length, 0, lo, hi, arenaP, ARENA, outP, OUT_CAP);
    const synthMs = performance.now() - t1;
    if (n < 0) {
      const rc = N._snt_nano_wasm_last_rc ? N._snt_nano_wasm_last_rc() : 'n/a';
      throw new Error(`synthesis failed (${n}, core ${rc})`);
    }
    const pcm = new Float32Array(n);
    pcm.set(N.HEAPF32.subarray(outP >> 2, (outP >> 2) + n));
    const sr = (N._snt_nano_wasm_sample_rate && N._snt_nano_wasm_sample_rate()) || voice.rate;
    const peak = N._snt_nano_wasm_last_arena_peak ? N._snt_nano_wasm_last_arena_peak() : null;
    return { pcm, sr, phonemes: ids32.length, g2pMs, synthMs, arenaPeak: peak };
  } finally {
    [frontP, decP, idsP, textP, seedP, arenaP, outP].forEach((p) => N._free(p));
  }
}

/** sanotts 0.5.7 heart-nano: a plain-JS port, not the snt_nano wasm. It takes
 *  the parsed meta.json plus both blobs and returns 24 kHz PCM. Built once per
 *  voice and kept, because it folds the front end at construction. */
function nanoDspVoice(voice, front, dec) {
  const have = dspVoices.get(voice.key);
  if (have) return have;
  if (!voice.module) throw new Error('this voice\'s meta.json names no DSP module');
  importScripts(base + voice.module);
  if (!self.SaanoNanoDsp?.createVoice) throw new Error(`${voice.module} did not define SaanoNanoDsp.createVoice`);
  const meta = { ...voice, runtime: voice.metaRuntime || voice.runtime };
  const v = self.SaanoNanoDsp.createVoice({ meta, front, dsp: dec });
  if (typeof v?.synthesize !== 'function') throw new Error(`${voice.module} built no synthesize()`);
  dspVoices.set(voice.key, v);
  return v;
}

async function synthNanoDsp(text, voice, front, dec, lengthScale) {
  const t0 = performance.now();
  const { ids } = await idsFromText(text, voice);
  const g2pMs = performance.now() - t0;
  const v = nanoDspVoice(voice, front, dec);
  const t1 = performance.now();
  const out = v.synthesize(ids, lengthScale ? { lengthScale: Number(lengthScale) } : undefined);
  const synthMs = performance.now() - t1;
  if (!out?.pcm?.length) throw new Error('the DSP voice produced no audio');
  return { pcm: out.pcm, sr: out.sampleRate || 24000, phonemes: ids.length, g2pMs, synthMs };
}

async function synthPiperlite(text, voice, front, dec, lengthScale) {
  const t0 = performance.now();
  const { ids } = await idsFromText(text, voice);
  const g2pMs = performance.now() - t0;
  const frontP = toHeap(Voice, front);
  const decP = toHeap(Voice, dec);
  const idsP = toHeap(Voice, new Uint8Array(ids.buffer, 0, ids.length * 4));
  const outP = Voice._malloc(OUT_CAP * 4);
  try {
    const scale = Number(lengthScale) || Number(voice.lengthScale) || 1;
    const t1 = performance.now();
    const n = Voice._snt_voice_synthesize(frontP, decP, idsP, ids.length, scale, outP, OUT_CAP);
    const synthMs = performance.now() - t1;
    if (n < 0) throw new Error(`snt_voice_synthesize returned ${n}`);
    const pcm = new Float32Array(n);
    pcm.set(Voice.HEAPF32.subarray(outP >> 2, (outP >> 2) + n));
    return { pcm, sr: Number(voice.rate) || 22050, phonemes: ids.length, g2pMs, synthMs };
  } finally {
    [frontP, decP, idsP, outP].forEach((p) => Voice._free(p));
  }
}

self.onmessage = async ({ data }) => {
  const { id, type } = data;
  try {
    await init();
    if (type === 'init') {
      self.postMessage({ id, ready: true });
      return;
    }
    if (type === 'load') {
      const out = await loadVoice(data);
      self.postMessage({ id, ...out });
      return;
    }
    if (type === 'synth') {
      const w = weights.get(data.key);
      if (!w) throw new Error('that voice is not loaded in the speech worker');
      const out = w.voice.runtime === 'nano_dsp'
        ? await synthNanoDsp(data.text, w.voice, w.front, w.dec, data.lengthScale)
        : w.voice.runtime === 'snt_nano'
          ? await synthNano(data.text, w.voice, w.front, w.dec)
          : await synthPiperlite(data.text, w.voice, w.front, w.dec, data.lengthScale);
      self.postMessage({ id, ...out }, [out.pcm.buffer]);
      return;
    }
    if (type === 'unload') {
      const removed = data.key ? weights.delete(data.key) : false;
      if (!data.key) {
        weights.clear();
        nanoModules.clear();
        dspVoices.clear();
        trellis = null;
      }
      self.postMessage({ id, removed, loaded: [...weights.keys()] });
      return;
    }
    if (type === 'stats') {
      self.postMessage({ id, loaded: [...weights.keys()], bytes: [...weights.values()].reduce((n, w) => n + w.bytes, 0) });
      return;
    }
    if (type === 'dispose') {
      weights.clear();
      nanoModules.clear();
      dspVoices.clear();
      trellis = null;
      self.postMessage({ id, ready: false });
      return;
    }
    throw new Error(`unknown message ${type}`);
  } catch (error) {
    self.postMessage({ id, error: String(error?.message ?? error), stack: String(error?.stack || '') });
  }
};
