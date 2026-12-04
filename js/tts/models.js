/* The model registry: what can speak, on what, and what it costs.
 *
 * Three integrated engines plus whatever the user imports. The rule this file
 * enforces is that every claim is derived from a measured number or from the
 * model's own metadata — never from a model name.
 *
 *   sanotts    sanoTTS wasm, 28 voices, 15 languages, 0.5M–2.3M params
 *   urdu-nano  443,402-parameter Urdu voice, 24 kHz, vendored weights
 *   system     Web Speech API — no weights, no download, no offline guarantee
 *   custom     user-imported voice packs (sanoTTS/piperlite format)
 */

import {
  SANOTTS_VOICES, URDU_MODEL, RUNTIME_BASE, VOICE_BASE, VOICE_MIRROR,
  SANOTTS_SOURCE, SANOTTS_LICENSE, SANOTTS_PAPER, actualBytes, weightBytesAt,
} from './catalog.js';

/* Runtime bytes: the wasm glue + espeak-ng phonemizer + the two voice
 * runtimes, measured on disk in tts/sanotts/. Fetched once with the app shell,
 * not per voice. */
export const RUNTIME_FILES = Object.freeze([
  ['snt_g2p.js', 72608], ['snt_g2p.wasm', 346363], ['snt_g2p.data', 3266545],
  ['snt_voice.js', 10406], ['snt_voice.wasm', 40787],
  ['snt_nano_heartnano.js', 11157], ['snt_nano_heartnano.wasm', 50349],
  ['snt_nano_heart.js', 11137], ['snt_nano_heart.wasm', 42552],
  ['trellis_frontend.js', 20026],
]);
export const RUNTIME_BYTES = RUNTIME_FILES.reduce((n, [, b]) => n + b, 0);

export const MODELS = Object.freeze([
  {
    id: 'sanotts',
    name: 'sanoTTS',
    version: 'web runtime 2026-09 · 28 voices',
    kind: 'neural-wasm',
    architecture: 'piperlite (Piper VITS-lite) + snt_nano (Trellis-RIFT distilled)',
    params: { min: 510411, max: 2272145 },
    voices: SANOTTS_VOICES.length,
    languages: [...new Set(SANOTTS_VOICES.map((v) => v.lang))],
    license: SANOTTS_LICENSE,
    source: SANOTTS_SOURCE,
    paper: SANOTTS_PAPER,
    runtimeBytes: RUNTIME_BYTES,
    offline: true,
    cloning: false,
    webgpu: false,
    wasm: true,
    blurb: 'One 3.8 MB WebAssembly runtime (eSpeak NG phonemizer included), then 337 KB–9.1 MB per voice, cached on the device.',
  },
  {
    id: 'urdu-nano',
    name: 'Nano Urdu',
    version: 'zafar205 tiny-urdu, 443K',
    kind: 'neural-wasm',
    architecture: 'snt_nano',
    params: { min: URDU_MODEL.params, max: URDU_MODEL.params },
    voices: 1,
    languages: ['ur'],
    license: URDU_MODEL.license,
    source: URDU_MODEL.source,
    runtimeBytes: 0,
    weightsBytes: URDU_MODEL.weightsBytes,
    offline: true,
    cloning: false,
    webgpu: false,
    wasm: true,
    blurb: 'Urdu script only, 24 kHz. The only Urdu neural voice here; English text routes to the system voice.',
  },
  {
    id: 'system',
    name: 'System voice',
    version: 'Web Speech API',
    kind: 'native',
    architecture: 'platform',
    params: null,
    voices: 0,
    languages: null,
    license: 'platform',
    source: 'https://developer.mozilla.org/docs/Web/API/Web_Speech_API',
    runtimeBytes: 0,
    offline: true,
    cloning: false,
    webgpu: false,
    wasm: false,
    blurb: 'Whatever the OS installed. Zero download; offline only where the platform provides local voices.',
  },
]);

export function modelById(id) {
  return MODELS.find((m) => m.id === id) || null;
}

export function sanottsVoices() {
  return SANOTTS_VOICES;
}

export function voiceById(modelId, voiceKey) {
  if (modelId === 'sanotts') return SANOTTS_VOICES.find((v) => v.key === voiceKey) || null;
  if (modelId === 'urdu-nano') return URDU_MODEL;
  return null;
}

/** Every voice of a model, with the sizes the UI shows. */
export function voicesOf(modelId) {
  if (modelId === 'sanotts') {
    return SANOTTS_VOICES.map((v) => ({
      id: v.key,
      model: 'sanotts',
      name: v.label || v.key,
      lang: v.lang,
      langLabel: v.langLabel,
      params: (v.frontFloats + v.decFloats) || null,
      precision: v.precision,
      quality: v.quality || '',
      gender: v.gender || '',
      bytes: actualBytes(v),
      f32: weightBytesAt(v, 32),
      f16: weightBytesAt(v, 16),
      int8: weightBytesAt(v, 8),
      int4: weightBytesAt(v, 4),
      runtime: v.runtime,
      rate: v.rate,
      preview: true,
    }));
  }
  if (modelId === 'urdu-nano') {
    return [{
      id: 'urdu-nano', model: 'urdu-nano', name: 'Urdu (M2)', lang: 'ur',
      langLabel: 'Urdu', params: URDU_MODEL.params, precision: URDU_MODEL.precision,
      bytes: URDU_MODEL.weightsBytes, f32: null, f16: null,
      int8: URDU_MODEL.weightsBytes, int4: null, runtime: 'snt_nano',
      rate: URDU_MODEL.rate, preview: true,
    }];
  }
  return [];
}

/* ── device probing ───────────────────────────────────────── */

function wasmSimd() {
  // v128.const + i8x16.popcnt, the shortest sequence that needs SIMD.
  const bytes = new Uint8Array([
    0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1,
    8, 0, 65, 0, 253, 15, 253, 98, 11,
  ]);
  try { return WebAssembly.validate(bytes); } catch { return false; }
}

function wasmBulk() {
  const bytes = new Uint8Array([
    0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 10, 8, 1, 6, 0,
    65, 0, 65, 0, 65, 0, 252, 10, 11,
  ]);
  try { return WebAssembly.validate(bytes); } catch { return false; }
}

export async function probeDevice({ webgpu: wantGpu = false } = {}) {
  const cores = navigator.hardwareConcurrency || 2;
  const mem = navigator.deviceMemory || 0;
  // Asking for an adapter is not free and nothing in the speech path uses the
  // GPU, so it is off unless the UI explicitly wants it.
  let webgpu = false;
  if (wantGpu) {
    try {
      if (navigator.gpu) webgpu = !!(await navigator.gpu.requestAdapter());
    } catch { webgpu = false; }
  }
  const isolated = typeof crossOriginIsolated === 'boolean' ? crossOriginIsolated : false;
  const sab = typeof SharedArrayBuffer === 'function';
  let quota = { usage: 0, quota: 0 };
  try {
    const q = await navigator.storage?.estimate?.();
    if (q) quota = { usage: q.usage || 0, quota: q.quota || 0 };
  } catch {}
  return {
    webgpu, cores, mem, isolated, sab,
    threads: isolated && sab,
    simd: wasmSimd(),
    bulk: wasmBulk(),
    coarse: matchMedia('(pointer: coarse)').matches,
    reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
    quota,
    memoryApi: typeof performance?.measureUserAgentSpecificMemory === 'function',
    chromeMemory: !!performance?.memory,
  };
}

/** Four practical tiers. Several cheap signals rather than one browser API:
 *  cores and deviceMemory are Chromium-only, coarse pointer covers the rest,
 *  and SIMD is the one hard gate (without it the wasm voice cannot run at
 *  all). A manual override always wins — this only picks a default. */
export function tierOf(d) {
  if (!d) return 'standard';
  if (!d.simd) return 'minimal';
  const cores = d.cores || 2;
  const mem = d.mem || 0;
  if (cores <= 2 || (mem && mem <= 2)) return 'low';
  if (d.coarse || (mem && mem <= 4) || cores <= 4) return 'mobile';
  if (cores >= 12 && (!mem || mem >= 8)) return 'high';
  return 'desktop';
}

/** What each tier may spend on speech: chunk length, how much audio may be
 *  queued ahead of playback, voices kept in memory, concurrent downloads. */
export function limitsFor(tier) {
  switch (tier) {
    case 'minimal': return { chars: 140, lookahead: 2.5, maxLoadedVoices: 1, parallelDownloads: 1 };
    case 'low': return { chars: 160, lookahead: 3, maxLoadedVoices: 1, parallelDownloads: 1 };
    case 'mobile': return { chars: 200, lookahead: 4, maxLoadedVoices: 1, parallelDownloads: 1 };
    case 'high': return { chars: 300, lookahead: 8, maxLoadedVoices: 2, parallelDownloads: 2 };
    default: return { chars: 240, lookahead: 6, maxLoadedVoices: 2, parallelDownloads: 2 };
  }
}

/** Which model suits this device — a preference, never a hidden override. */
export function recommendModel(device) {
  // Neural wasm is the small, private, offline path and runs anywhere SIMD
  // does. Nothing here needs WebGPU, so a GPU is a nice-to-have rather than a
  // gate; only a device without SIMD falls back to the platform voice.
  if (device.simd) return 'sanotts';
  return 'system';
}

/** Best voice for a language on this device, skipping voices that do not fit.
 *  The default matters for how the app sounds: heartnano is 294K int8 and is
 *  measurably the most robotic voice (36% of energy packed into 100–200 Hz,
 *  muddy formants). Where there is memory for it, heart (2.27M f32, 9.1 MB)
 *  is the better default and still runs several times faster than real time.
 */
export function recommendVoice(lang, device, installed = new Map()) {
  const pool = SANOTTS_VOICES.filter((v) => v.lang === lang);
  if (!pool.length) return null;
  const fits = (v) => !device.mem || device.mem >= 4 || v.frontBytes + v.decBytes < 2_000_000;
  const have = pool.filter((v) => installed.has(v.key));
  const owned = have.find(fits) || have[0];
  if (owned) return owned.key;
  // heart-nano DSP is 264 KB (104,215 params distilled from Kokoro af_heart)
  // and is the best sound per byte here, so it wins wherever it fits.
  const dsp = pool.find((v) => v.key === 'heartnano-dsp');
  if (dsp && (device.mem || 4) >= 4) return dsp.key;
  const fuller = pool.find((v) => v.key === 'heart');
  if (fuller && (device.mem || 4) >= 4) return fuller.key;
  const small = pool.filter(fits).sort((a, b) => actualBytes(a) - actualBytes(b))[0];
  return (small || pool.sort((a, b) => actualBytes(a) - actualBytes(b))[0]).key;
}

export const SANOTTS_BASES = [VOICE_BASE, VOICE_MIRROR];
export { RUNTIME_BASE, VOICE_BASE, VOICE_MIRROR };
