/* Reads the parsed page aloud.
 *
 * Four backends, chosen per language and per device, all through one API:
 *   sanotts    sanoTTS wasm voices — 28 voices, 15 languages, 337 KB–9.1 MB
 *   urdu-nano  the 443,402-parameter Urdu voice (24 kHz, script-only)
 *   custom     imported sanoTTS/piperlite voice packs, stored on the device
 *   system     the Web Speech API — zero download, platform voices
 *
 * Playback is streamed by sentence, not buffered whole: the first sentence
 * starts while the second is still being synthesized, the lookahead is capped
 * (so a long page never holds minutes of PCM), and pausing suspends the
 * AudioContext rather than stopping and re-seeking sources. Audio is handed to
 * WebAudio as Float32 directly — no WAV encode, no object URL, no second copy
 * — and a WAV is assembled only when someone actually asks to download one.
 */

import { UrduTts, toWav, SAMPLE_RATE } from './tts-urdu.js';
import { SanoTtsEngine } from './tts/engine.js';
import {
  MODELS, modelById, voicesOf, probeDevice, recommendModel, recommendVoice, limitsFor, tierOf,
} from './tts/models.js';
import { SANOTTS_VOICES } from './tts/catalog.js';
import { recordPerf, perfFor, perfLabel } from './tts/perf.js';

const ARABIC = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/;

export function scriptOf(text) {
  const letters = [...text].filter((c) => /\p{L}/u.test(c));
  if (!letters.length) return 'unknown';
  const arabic = letters.filter((c) => ARABIC.test(c)).length;
  return arabic / letters.length > 0.3 ? 'arabic' : 'latin';
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Split into sentences, then cap each piece at `maxChars` without cutting a
 *  word. Keeps the sentence-final punctuation, which is also what the
 *  phonemizer uses for prosody and for the Urdu text check. */
export function sentencesOf(text, maxChars = 240) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const rough = clean.match(/[^.!?۔؟]+[.!?۔؟]*\s*/gu) || [clean];
  const out = [];
  for (const piece of rough) {
    const s = piece.trim();
    if (!s) continue;
    if (s.length <= maxChars) { out.push(s); continue; }
    // Only a sentence longer than the cap is cut, and then at a clause break
    // (comma/semicolon/colon, Latin or Arabic) before any word boundary, so a
    // split does not land in the middle of a phrase the model would intone.
    const clauses = s.split(/(?<=[,;:،؛])\s+/u);
    let buf = '';
    const flush = () => { if (buf) { out.push(buf); buf = ''; } };
    for (const clause of clauses) {
      if (clause.length > maxChars) {
        flush();
        let acc = '';
        for (const word of clause.split(' ')) {
          if (acc && (acc.length + 1 + word.length) > maxChars) { out.push(acc); acc = word; }
          else acc = acc ? acc + ' ' + word : word;
        }
        if (acc) out.push(acc);
        continue;
      }
      if (buf && (buf.length + 1 + clause.length) > maxChars) flush();
      buf = buf ? buf + ' ' + clause : clause;
    }
    flush();
  }
  return out;
}

/** Sentences, then grouped into prosodic chunks: one short chunk first so
 *  speech starts fast, then longer chunks so intonation is not reset at every
 *  full stop. Sentence boundaries and final punctuation are preserved. */
export function chunksOf(text, { max = 240, firstMax = 80 } = {}) {
  // A chunk is the unit of scheduling: everything in it must be synthesized
  // before the clock reaches its first sample. Long chunks therefore multiply
  // any wait instead of absorbing it, so they are capped at roughly five
  // seconds of speech even when the device allows more.
  max = Math.min(max, 180);
  // Whole sentences only. A shorter first chunk is wanted for time to first
  // audio, but not at the price of cutting a sentence in half: the model gives
  // every chunk sentence-final intonation, so a mid-sentence cut is exactly
  // what makes streamed speech sound robotic.
  const sentences = sentencesOf(text, Math.max(max, 240));
  if (!sentences.length) return sentences;
  const out = [];
  let buf = '';
  for (const sentence of sentences) {
    const cap = out.length === 0 ? firstMax : max;
    if (buf && (buf.length + 1 + sentence.length) > cap) { out.push(buf); buf = sentence; }
    else buf = buf ? buf + ' ' + sentence : sentence;
    if (buf.length >= cap) { out.push(buf); buf = ''; }
  }
  if (buf) out.push(buf);
  return out;
}

/** Best place to cut a sentence the model cannot take whole: the comma,
 *  semicolon or closing bracket nearest the middle, else the nearest space. */
function bestCut(text) {
  const mid = Math.floor(text.length / 2);
  let best = 0, bestD = Infinity;
  for (const m of text.matchAll(/[,;:)\]]\s/g)) {
    const d = Math.abs(m.index - mid);
    if (d < bestD) { bestD = d; best = m.index + 1; }
  }
  if (best) return best;
  bestD = Infinity;
  for (const m of text.matchAll(/\s/g)) {
    const d = Math.abs(m.index - mid);
    if (d < bestD) { bestD = d; best = m.index + 1; }
  }
  return best;
}

const clampRate = (r) => Math.min(1.6, Math.max(0.7, Number(r) || 1));
const clampPitch = (p) => Math.min(1.15, Math.max(0.85, Number(p) || 1));

/** Match the model's own level instead of slamming every chunk to −0.7 dBFS.
 *  The reference voices sit near 0.05–0.08 RMS; boosting an int8 front end by
 *  +11 dB lifts its quantization noise into the same band as the formants,
 *  which is heard as harshness. A −21 dBFS RMS target with a +6.8 dB gain cap
 *  and a soft knee above 0.9 peak keeps chunks consistent without that. */
/** Trim the silence the model leaves at each edge of a chunk. A single pass
 *  keeps its trailing silence because it ends the utterance; a streamed page
 *  would keep one per chunk and sound like it stops and restarts, which is
 *  exactly what it was doing: measured trailing silence was ~0.5 s per chunk.
 *  A 25 ms lead and 40 ms tail stay so plosives and fricatives survive. */
function trimSilence(pcm, sampleRate, { lead = 25, tail = 40, threshold = 0.004 } = {}) {
  // Quantised voices do not go to true zero: their "silence" is low-level hiss.
  // A fixed floor therefore trims nothing and a chunk keeps half a second of
  // dead air on each side, which plays as the gap between sentences. Judge the
  // edges against the chunk's own peak instead.
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) { const v = Math.abs(pcm[i]); if (v > peak) peak = v; }
  const thr = Math.max(threshold, peak * 0.02);
  let a = 0, b = pcm.length - 1;
  while (a < pcm.length && Math.abs(pcm[a]) < thr) a++;
  while (b > a && Math.abs(pcm[b]) < thr) b--;
  if (a >= b) return pcm;
  const l = Math.max(0, a - Math.round(sampleRate * lead / 1000));
  const t = Math.min(pcm.length, b + Math.round(sampleRate * tail / 1000));
  return pcm.slice(l, t);
}

function faded(pcm, sampleRate, ms = 3) {
  const out = new Float32Array(trimSilence(pcm, sampleRate));
  let peak = 0, sum = 0;
  for (let i = 0; i < out.length; i++) {
    const v = out[i];
    const a = v < 0 ? -v : v;
    if (a > peak) peak = a;
    sum += v * v;
  }
  const rms = Math.sqrt(sum / Math.max(1, out.length));
  if (rms > 0.002) {
    // Close to the model's own level (the reference voices sit near 0.05–0.06
    // RMS), not a +11 dB lift that drags int8 quantization noise up with it.
    const gain = Math.max(0.6, Math.min(1.4, 0.06 / rms));
    for (let i = 0; i < out.length; i++) out[i] *= gain;
    peak *= gain;
    if (peak > 0.94) {
      const knee = 0.94, over = peak - knee;
      // Soft knee: keep the shape, shave the top rather than clipping square.
      for (let i = 0; i < out.length; i++) {
        const a = Math.abs(out[i]);
        if (a > knee) out[i] = Math.sign(out[i]) * (knee + over * Math.tanh((a - knee) / over));
      }
    }
  }
  const n = Math.max(1, Math.round(sampleRate * ms / 1000));
  if (out.length < n * 2 + 1) return out;
  for (let i = 0; i < n; i++) {
    const g = 0.5 - 0.5 * Math.cos(Math.PI * i / n);
    out[i] *= g;
    out[out.length - 1 - i] *= g;
  }
  return out;
}

/** Linear resampling, used for WAV export at a speed the model cannot do
 *  natively. `speed` > 1 is shorter and higher. Playback uses the source's own
 *  playbackRate instead. */
function resampled(pcm, speed) {
  const n = Math.max(1, Math.round(pcm.length / speed));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = i * speed;
    const j = Math.floor(x);
    const t = x - j;
    out[i] = pcm[j] * (1 - t) + pcm[Math.min(pcm.length - 1, j + 1)] * t;
  }
  return out;
}

const PAUSE_AFTER = [['?', 120], ['!', 110], ['؟', 120], ['۔', 95], ['.', 90], [';', 70], [':', 60], [',', 45], ['،', 45]];

function pauseAfter(text) {
  const end = String(text || '').trim().slice(-1);
  for (const [ch, ms] of PAUSE_AFTER) if (end === ch) return ms;
  return 55;
}

export class Reader {
  constructor() {
    this.urdu = null;
    this.sano = null;
    this.ctx = null;
    this.utterance = null;
    this.run = null;
    this.playing = false;
    this.paused = false;
    this.onState = () => {};
    this.device = null;
    this.tier = 'standard';
    this.limits = limitsFor('standard');
    this.profiles = [];
    this.customModels = [];
  }

  get supported() {
    return 'speechSynthesis' in window || typeof AudioContext !== 'undefined';
  }

  async probe({ webgpu = false } = {}) {
    if (!this.device) {
      this.device = await probeDevice({ webgpu });
      this.tier = tierOf(this.device);
      let saved = null;
      try { saved = localStorage.getItem('unfold.tier'); } catch {}
      await this.applyTier(saved || this.tier);
    }
    return this.device;
  }

  async applyTier(tier) {
    this.tier = tier;
    this.limits = limitsFor(tier);
    try { localStorage.setItem('unfold.tier', tier); } catch {}
    // Keep the memory promise: drop voices beyond the tier's ceiling.
    const engine = this.sano;
    if (engine && engine.loadedKeys.length > this.limits.maxLoadedVoices) {
      for (const key of engine.loadedKeys.slice(0, engine.loadedKeys.length - this.limits.maxLoadedVoices)) {
        await engine.unload(key);
      }
    }
    return this.limits;
  }

  /** Every model this app can speak with, built-ins first. */
  models() {
    const custom = this.customModels.map((m) => ({
      id: m.id,
      name: m.name || 'Custom model',
      version: m.version || 'imported',
      kind: 'custom',
      architecture: m.architecture || 'imported voice pack',
      params: m.params || null,
      voices: m.voices?.length || 1,
      languages: m.languages || ['en'],
      license: m.license || 'see source',
      source: m.sourceUrl || '',
      runtimeBytes: 0,
      weightsBytes: m.bytes || 0,
      offline: true,
      cloning: false,
      webgpu: false,
      wasm: true,
      imported: true,
      blurb: m.description || 'Imported voice pack. Runs on the same sanoTTS wasm runtime.',
    }));
    return [...MODELS, ...custom];
  }

  /** Voices of a model, including saved custom profiles. */
  voices(modelId) {
    if (modelId === 'system') return this.systemVoices().map((v) => ({
      id: v.name, model: 'system', name: v.name, lang: (v.lang || 'en').split('-')[0],
      langLabel: v.lang || 'platform', params: null, precision: 'platform', bytes: 0,
      runtime: 'system', rate: 1, preview: false,
    }));
    const base = voicesOf(modelId);
    const cm = this.customModels.find((m) => m.id === modelId);
    const custom = cm
      ? (cm.voices || []).map((v) => ({
        id: v.key, model: cm.id, name: v.name || v.key, lang: v.lang || 'en',
        langLabel: v.langLabel || v.lang || 'imported', params: v.params || null,
        precision: v.precision || '?', bytes: v.bytes || 0, runtime: v.runtime,
        rate: v.rate || 22050, preview: true, custom: true, descriptor: v,
      }))
      : [];
    const profiles = this.profiles
      .filter((p) => p.model === modelId)
      .map((p) => {
        const target = base.find((v) => v.id === p.voice);
        return {
          ...(target || { id: p.voice, lang: p.lang, langLabel: p.langLabel, params: null, bytes: 0 }),
          id: `profile:${p.id}`,
          profileId: p.id,
          name: p.name,
          profile: p,
          preview: true,
        };
      });
    return [...base, ...custom, ...profiles];
  }

  systemVoices() {
    try { return speechSynthesis.getVoices(); } catch { return []; }
  }

  pickSystemVoice(lang) {
    const all = this.systemVoices();
    if (!all.length) return null;
    const want = lang.split('-')[0];
    const exact = all.filter((v) => v.lang.toLowerCase().startsWith(lang.toLowerCase()));
    const loose = all.filter((v) => v.lang.toLowerCase().startsWith(want));
    const pool = exact.length ? exact : loose;
    return pool.find((v) => v.localService) || pool[0] || null;
  }

  /* ── resolution ──────────────────────────────────────────── */

  resolve({ model = 'sanotts', voice, lengthScale, rate } = {}) {
    const list = this.voices(model);
    const m = modelById(model) || this.customModels.find((x) => x.id === model);
    const chosen = list.find((v) => v.id === voice) || list.find((v) => v.id === m?.defaultVoice) || list[0];

    if (chosen?.profile) {
      const p = chosen.profile;
      return {
        model: p.model, voiceId: p.voice, name: p.name,
        lengthScale: lengthScale ?? p.lengthScale, rate: clampRate(rate ?? p.speed ?? 1),
        profile: p,
      };
    }
    if (model === 'system') return { model: 'system', voiceId: chosen?.id, systemName: chosen?.id, lang: chosen?.lang, rate: clampRate(rate ?? chosen?.rate ?? 1) };
    if (model === 'urdu-nano') return { model: 'urdu-nano', voiceId: 'urdu-nano', name: 'Urdu (M2)', lengthScale, rate: clampRate(rate) };
    if (model !== 'sanotts') {
      const d = chosen?.descriptor;
      const cm = this.customModels.find((x) => x.id === model);
      return {
        model, voiceId: d?.key || cm?.voices?.[0]?.key, descriptor: d || cm?.voices?.[0],
        name: chosen?.name, lengthScale: lengthScale ?? d?.lengthScale, rate: clampRate(rate),
      };
    }
    const fallback = list.find((v) => v.id === 'heartnano-dsp') || list[0];
    return { model: 'sanotts', voiceId: chosen?.id || fallback?.id || 'heartnano', name: chosen?.id || fallback?.name, lengthScale, rate: clampRate(rate) };
  }

  sanoEngine(onProgress) {
    this.sano ||= new SanoTtsEngine({ onProgress });
    return this.sano;
  }

  descriptorFor(target) {
    if (target.model === 'sanotts') {
      return SANOTTS_VOICES.find((v) => v.key === target.voiceId) || SANOTTS_VOICES[0];
    }
    return this.customDescriptor(target);
  }

  customDescriptor(target) {
    const model = this.customModels.find((m) => (m.voices || []).some((v) => v.key === target.voiceId))
      || this.customModels.find((m) => m.id === target.model);
    const voice = model?.voices?.find((v) => v.key === target.voiceId) || model?.voices?.[0];
    if (!voice) return null;
    return {
      ...voice,
      pack: { meta: { ...voice.meta, key: voice.key }, front: new Uint8Array(voice.front), dec: new Uint8Array(voice.dec) },
      lengthScale: target.lengthScale ?? voice.lengthScale,
    };
  }

  /* ── synthesis (no playback) ─────────────────────────────── */

  async synthesizeChunk(text, target, opts = {}) {
    if (target.model === 'urdu-nano') {
      this.urdu ||= new UrduTts();
      const speech = await this.urdu.speak(text);
      return {
        pcm: speech.pcm, sampleRate: SAMPLE_RATE, seconds: speech.seconds,
        synthMs: speech.ms, g2pMs: null, phonemes: null, model: 'urdu-nano',
        voice: 'urdu-nano', bytes: 0, rtf: speech.seconds ? (speech.ms / 1000) / speech.seconds : 0,
      };
    }
    const engine = this.sanoEngine(opts.onProgress);
    const descriptor = this.descriptorFor(target);
    if (!descriptor) throw new Error(`No voice named "${target.voiceId}".`);
    if (!engine.loaded.has(descriptor.key)) await this.checkRoom(descriptor);
    await this.fit(engine, descriptor.key, opts);
    // piperlite has a native duration knob: a larger lengthScale is slower, so
    // speed is its reciprocal. No pitch shift, unlike resampling.
    const base = Number(target.lengthScale ?? descriptor.lengthScale) || 1;
    const pitch = clampPitch(opts.pitch);
    // Pitch down is a resample (lower and longer); the duration knob then takes
    // the extra length back out, so a deep voice speaks at the set speed.
    const res = await engine.speak(text, { voice: descriptor, lengthScale: (base / clampRate(opts.rate)) * pitch });
    if (pitch === 1) return { ...res, model: target.model, rtf: res.seconds ? res.synthMs / 1000 / res.seconds : 0 };
    const pcm = resampled(res.pcm, pitch);
    return { ...res, pcm, seconds: pcm.length / res.sampleRate, model: target.model, rtf: res.seconds ? res.synthMs / 1000 / res.seconds : 0 };
  }

  /** Produce the whole text as one PCM buffer. Used by the benchmark and by
   *  WAV export; normal playback streams instead. */
  async synthesize(text, opts = {}) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) throw new Error('Nothing to read yet.');
    const target = this.resolve(opts);
    const rate = clampRate(opts.rate ?? target.rate);
    const t0 = now();
    if (target.model === 'system') {
      return this.synthesizeSystem(clean, target);
    }
    // A voice measured slower than real time cannot fill a streamed page: it
    // synthesizes chunk N+1 while N plays, and when that takes longer than N's
    // audio the page runs dry and sounds like it stops and restarts. Say so,
    // and point at the fast voice that is already the default.
    // perfLabel() is a human sentence, perfFor() is the record. Reading `.rtf`
    // off the string gave NaN, so the warning and the pre-switch below never
    // fired even when the voice had been measured three runs in a row.
    const perf = perfFor(target.model, target.voiceId);
    const lastRtf = Number(perf?.rtf) || 0;
    if (lastRtf > 0.7) {
      this.onState({
        playing: true, stage: 'loading',
        warning: `${target.name || target.voiceId} synthesizes at ${lastRtf.toFixed(1)}× real time on this device — sentences will pause between chunks. heartnano-dsp is 0.08× and is the default.`,
      });
    }

    const chunks = chunksOf(clean, { max: this.limits.chars });
    const parts = [];
    let sr = 24000;
    let synthMs = 0;
    let g2pMs = 0;
    let phonemes = 0;
    let bytes = 0;
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const r = await this.synthesizeChunk(chunk, target, opts);
      // Models without a duration knob are resampled here instead, so the
      // exported WAV lasts as long as the streamed playback does.
      const native = target.model === 'sanotts'
        && (target.descriptor?.runtime || this.descriptorFor(target)?.runtime) !== 'snt_nano';
      const pcm = faded(r.pcm, r.sampleRate);
      const body = rate !== 1 && !native ? resampled(pcm, rate) : pcm;
      // The same punctuation pause the streamed path inserts, so an exported
      // WAV lasts what the spoken page lasts instead of running sentences together.
      const gap = i === chunks.length - 1 ? 0 : Math.round(r.sampleRate * pauseAfter(chunk) / 1000);
      if (!gap) { parts.push(body); continue; }
      const withGap = new Float32Array(body.length + gap);
      withGap.set(body, 0);
      parts.push(withGap);
      sr = r.sampleRate;
      synthMs += r.synthMs || 0;
      g2pMs += r.g2pMs || 0;
      phonemes += r.phonemes || 0;
      bytes = Math.max(bytes, r.bytes || 0);
    }
    const total = parts.reduce((n, p) => n + p.length, 0);
    const pcm = new Float32Array(total);
    let offset = 0;
    for (const p of parts) { pcm.set(p, offset); offset += p.length; }
    const seconds = total / sr;
    const rtf = seconds ? (synthMs / 1000) / seconds : 0;
    recordPerf({ model: target.model, voice: target.voiceId, rtf, ttfaMs: now() - t0, synthMs, seconds, bytes, cached: true });
    return {
      pcm, sampleRate: sr, seconds,
      ms: now() - t0, synthMs, g2pMs, phonemes, bytes,
      rtf,
      model: target.model, voice: target.voiceId, spoken: clean,
    };
  }

  /* ── streaming playback ──────────────────────────────────── */

  audioCtx() {
    if (!this.ctx) {
      const C = window.AudioContext || window.webkitAudioContext;
      if (!C) throw new Error('This browser has no WebAudio.');
      this.ctx = new C({ latencyHint: 'interactive' });
    }
    return this.ctx;
  }

  stop() {
    const run = this.run;
    if (run) {
      run.stop = true;
      if (run.watchdog) clearInterval(run.watchdog);
      for (const src of run.sources) { try { src.stop(); src.disconnect(); } catch {} }
      run.sources.length = 0;
      run.parts = null;
      this.run = null;
    }
    this.playing = false;
    this.paused = false;
    try { speechSynthesis.cancel(); } catch {}
    this.utterance = null;
    this.onState({ playing: false });
  }

  async pause() {
    if (!this.playing || this.paused) return false;
    if (this.ctx?.state === 'running') await this.ctx.suspend();
    if (this.utterance) { try { speechSynthesis.pause(); } catch {} }
    this.playing = false;
    this.paused = true;
    this.onState({ playing: false, paused: true });
    return true;
  }

  async resume() {
    if (!this.paused) return false;
    if (this.ctx?.state === 'suspended') await this.ctx.resume();
    if (this.utterance) { try { speechSynthesis.resume(); } catch {} }
    this.playing = true;
    this.paused = false;
    this.onState({ playing: true, resumed: true });
    return true;
  }

  async speak(text, opts = {}) {
    this.stop();
    this.onState({ playing: true, stage: 'loading' });
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) throw new Error('Nothing to read yet.');
    let target = this.resolve(opts);
    // A voice measured slower than real time cannot fill a stream: chunk N+1 is
    // synthesized while N plays, so the page runs dry and the gap is heard as a
    // long pause. Rather than waiting it out, fall back to the fast voice that
    // is already the default and say which one was replaced. The user's choice
    // is not written back, so the next Play tries their voice again.
    let switchedFrom = null;
    if (target.model === 'sanotts' && target.voiceId !== 'heartnano-dsp') {
      const slowRtf = Number(perfFor(target.model, target.voiceId)?.rtf) || 0;
      if (slowRtf > 0.7) {
        switchedFrom = target.voiceId;
        target = this.resolve({ ...opts, voice: 'heartnano-dsp', lengthScale: null });
        opts = { ...opts, voice: 'heartnano-dsp', lengthScale: null };
      }
    }
    if (target.model === 'system') {
      this.playing = true;
      const r = this.synthesizeSystem(clean, target);
      this.onState({ playing: true, system: true, voice: r.voice, lang: r.lang });
      return r;
    }

    const sentences = chunksOf(clean, { max: this.limits.chars });
    if (!sentences.length) throw new Error('Nothing to read yet.');
    for (const s of sentences) {
      if (scriptOf(s) === 'arabic' && /\d/.test(s)) {
        // The Urdu frontend spells numbers out itself; anything else in an
        // Arabic-script sentence is the caller's problem, surfaced early.
        break;
      }
    }

    const ctx = this.audioCtx();
    // Browsers start an AudioContext suspended until a gesture. If a resume
    // does not stick, arm a one-shot gesture resume and say so, instead of
    // playing silently into a frozen clock and leaving the UI stuck on play.
    let blocked = false;
    if (ctx.state === 'suspended') {
      await Promise.race([ctx.resume().catch(() => {}), this.untilState(ctx, 'running', 1500)]);
      if (ctx.state !== 'running') { blocked = true; this.armGesture(ctx); }
    }

    const from = Math.max(0, Math.min(sentences.length - 1, Number(opts.from) || 0));
    const run = {
      stop: false, sources: [], parts: null, index: from, sentences, target, text: clean,
      start: now(), firstAt: null, llm: 0, opts,
    };
    this.run = run;
    this.playing = true;
    this.paused = false;
    if (blocked) {
      this.onState({ playing: true, blocked: true, warning: 'Audio needs one tap on the page — tap Play again or press space.' });
      const clear = () => { if (ctx.state === 'running') { ctx.removeEventListener('statechange', clear); this.onState({ playing: this.playing, resumed: true }); } };
      ctx.addEventListener('statechange', clear);
    } else if (switchedFrom) {
      const rtf = Number(perfFor('sanotts', switchedFrom)?.rtf) || 0;
      this.onState({
        playing: true, stage: 'loading',
        warning: `${switchedFrom} synthesizes at ${rtf.toFixed(1)}× real time on this device, which pauses between sentences — reading with heartnano-dsp instead.`,
      });
    }

    // Resolve once the first sentence is scheduled so the UI can react; the
    // rest keeps going in the background and reports through onState.
    // Wall-clock watchdog: a run that says it is playing but has not scheduled
    // anything for two minutes is stuck, so it is stopped with a reason instead
    // of leaving the UI "playing" and silent.
    run.lastAt = now();
    run.watchdog = setInterval(() => {
      if (run.stop) return;
      if (now() - run.lastAt > 120000) {
        clearInterval(run.watchdog);
        run.stop = true;
        this.playing = false;
        this.paused = false;
        this.onState({ playing: false, error: 'Speech stalled for two minutes and was stopped. Try a faster voice.' });
      }
    }, 5000);

    const first = new Promise((resolve) => { run.onFirst = resolve; });
    this.playRun(run).catch((err) => {
      if (run.watchdog) clearInterval(run.watchdog);
      if (run.stop) return;
      run.stop = true;
      this.playing = false;
      this.onState({ playing: false, error: err.message || String(err) });
    });
    await Promise.race([first, sleep(15000)]);
    return { streamed: true, sentences: sentences.length, model: target.model, voice: target.voiceId };
  }

  // One sentence, in the right voice: a mixed page can hand each sentence to a
  // different voice (Arabic script to the Urdu voice, Latin back to the chosen
  // one), so routing happens here and not once per run.
  async renderChunk(run, i) {
    const text = run.sentences[i];
    const route = typeof run.opts.route === 'function' ? run.opts.route(text) : null;
    const target = route ? this.resolve({ ...run.opts, ...route }) : run.target;
    const t0 = now();
    const res = await this.synthesizeChunk(text, target, run.opts).catch((err) => {
      // The neural frontend has a hard phoneme budget (207 tokens including
      // BOS/EOS for sanoTTS). A long sentence blows it and used to be dropped
      // with "sentence N failed": re-synthesize it in two halves instead.
      if (!/maximum|token|too long/i.test(err.message) || text.length < 60) throw err;
      return this.synthesizeSplit(text, target, run.opts, err);
    });
    return { res, target, wallMs: now() - t0 };
  }

  /** Synthesize text that overflows the model's phoneme budget by cutting it at
   *  the best comma/word boundary and joining the pieces. Recurses, so even a
   *  paragraph-sized chunk still comes back as audio. */
  async synthesizeSplit(text, target, opts, cause) {
    const cut = bestCut(text);
    if (!cut) throw cause;
    const parts = [];
    for (const part of [text.slice(0, cut), text.slice(cut)]) {
      const p = part.trim();
      if (!p) continue;
      const r = await this.synthesizeChunk(p, target, opts).catch((err) => {
        if (!/maximum|token|too long/i.test(err.message) || p.length < 60) throw err;
        return this.synthesizeSplit(p, target, opts, err);
      });
      parts.push(r);
    }
    if (!parts.length) throw cause;
    const rate = parts[0].sampleRate;
    const gap = Math.round(rate * 0.06);
    const total = parts.reduce((n, r) => n + r.pcm.length, 0) + gap * (parts.length - 1);
    const pcm = new Float32Array(total);
    let off = 0;
    for (const r of parts) { pcm.set(r.pcm, off); off += r.pcm.length + gap; }
    const seconds = pcm.length / rate;
    const synthMs = parts.reduce((n, r) => n + (r.synthMs || 0), 0);
    return { pcm, sampleRate: rate, seconds, synthMs, model: target.model, voice: target.voiceId,
      bytes: parts.reduce((n, r) => n + (r.bytes || 0), 0), phonemes: null, g2pMs: null,
      rtf: seconds ? synthMs / 1000 / seconds : 0, split: parts.length };
  }

  async playRun(run) {
    const ctx = this.ctx;
    const rate = clampRate(run.opts.rate);
    let nextAt = ctx.currentTime + 0.06;
    let played = 0;

    // Pre-render two chunks before the first sample is scheduled, so the opening
    // is never starved by a slow first synthesis, and keep one chunk in hand
    // while the current one plays. Without this the audio clock could reach the
    // end of chunk N before N+1 existed, which is heard as a long silent pause.
    const ready = new Map();
    const render = (i) => {
      if (!ready.has(i)) ready.set(i, this.renderChunk(run, i).catch((err) => ({ error: err })));
      return ready.get(i);
    };
    // One chunk is enough to start: waiting for two doubles time-to-first-audio
    // on a slow first load, and the loop renders i+1 as soon as i is scheduled.
    render(run.index);

    for (let i = run.index; i < run.sentences.length; i++) {
      run.index = i;
      if (run.stop) return;
      const text = run.sentences[i];
      const prepared = await render(i);
      ready.delete(i);
      if (run.stop) return;
      if (prepared.error) {
        // One failed sentence should not kill the whole page: try the next.
        run.errors = (run.errors || 0) + 1;
        this.onState({ playing: true, warning: `Sentence ${i + 1} failed: ${prepared.error.message}` });
        if (run.errors > 2) throw prepared.error;
        continue;
      }
      const { res, target } = prepared;
      // The first chunk measured this voice. If it renders slower than real
      // time the queue can never keep ahead of the clock, and the listener
      // hears a sentence-length wait between every sentence. Finish the page on
      // the fast voice and say so; the stored choice is untouched, so the next
      // Play tries the user's voice again.
      // "Slow" must include time spent loading/compiling, because that is what
      // the listener waits through: a voice can report a healthy inference RTF
      // and still take 40 s on its first sentence.
      const wallRtf = prepared.wallMs / 1000 / Math.max(0.25, res.seconds);
      const slow = res.rtf > 0.7 || wallRtf > 1.0 || prepared.wallMs > Math.max(3000, res.seconds * 1500);
      if (i === run.index && !run.switched && slow && run.sentences.length > 1) {
        run.switched = true;
        const fast = this.resolve({ model: 'sanotts', voice: 'heartnano-dsp', rate });
        if (fast && fast.voiceId !== target.voiceId) {
          run.target = fast;
          run.opts = { ...run.opts, route: null, model: 'sanotts', voice: 'heartnano-dsp' };
          // Drop the in-flight slow render so the next chunk starts at once.
          ready.clear();
          this.onState({ playing: true, warning: `${target.name || 'This voice'} needs ${(prepared.wallMs / 1000).toFixed(1)} s for the first sentence; the rest of the page uses heartnano-dsp.` });
        }
      }
      // Start on the next one now, so it is ready when this chunk ends.
      if (i + 1 < run.sentences.length) render(i + 1);

      const buffer = ctx.createBuffer(1, res.pcm.length, res.sampleRate);
      // 6 ms raised-cosine edges kill the click at every chunk join; the gap
      // after the sentence is the punctuation's own pause, not a fixed hold.
      buffer.copyToChannel(faded(res.pcm, res.sampleRate), 0);
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(ctx.destination);
      // snt_nano has no duration knob, so speed is the source's playbackRate
      // (it shifts pitch slightly, and the UI says so). piperlite was already
      // synthesized at the requested duration.
      const nativeRate = target.model === 'sanotts'
        && (target.descriptor?.runtime || this.descriptorFor(target)?.runtime) !== 'snt_nano';
      if (!nativeRate) src.playbackRate.value = rate;
      const at = Math.max(ctx.currentTime + 0.03, nextAt);
      // If the queue ran dry the next chunk starts late; say how late rather
      // than leaving a silent hole with no explanation on screen.
      if (played > 0 && nextAt && ctx.currentTime - nextAt > 0.35) {
        this.onState({ playing: true, warning: `Synthesis ran ${(ctx.currentTime - nextAt).toFixed(1)} s behind; a faster voice removes the gap.` });
      }
      src.start(at);
      run.lastAt = now();
      const spoken = buffer.duration / (nativeRate ? 1 : rate);
      nextAt = at + spoken + pauseAfter(text) / 1000;
      run.sources.push(src);
      played += spoken;
      src.onended = () => {
        const idx = run.sources.indexOf(src);
        if (idx >= 0) run.sources.splice(idx, 1);
        try { src.disconnect(); } catch {}
      };

      // Every sentence is reported, not just the first: the page highlights
      // the block being spoken and the progress line moves.
      this.onState({
        playing: true, done: false, sentence: i, sentences: run.sentences.length,
        text, model: target.model, voice: target.voiceId,
      });

      if (!run.firstAt) {
        run.firstAt = now();
        // Measure the voice that actually produced this chunk. When a slow
        // voice is swapped mid-run, run.target has already moved to the fast
        // one, and recording that would teach the next run the wrong number.
        recordPerf({
          model: target.model, voice: target.voiceId,
          rtf: res.rtf, ttfaMs: run.firstAt - run.start, synthMs: res.synthMs,
          seconds: res.seconds, bytes: res.bytes, cached: true,
        });
        const first = run.onFirst;
        run.onFirst = null;
        this.onState({
          playing: true, done: false,
          ttfa: run.firstAt - run.start,
          seconds: played,
          sampleRate: res.sampleRate,
          rtf: res.rtf, synthMs: res.synthMs,
          voice: target.voiceId, model: target.model,
          sentences: run.sentences.length, sentence: i,
          bytes: res.bytes, cached: true,
        });
        first?.();
      }

      // Backpressure: never synthesize more than `lookahead` seconds ahead.
      const ahead = nextAt - ctx.currentTime;
      if (ahead > this.limits.lookahead) await this.until(ctx, nextAt - this.limits.lookahead, run);
      else await sleep(0);
      if (run.stalled || run.stop) return;
    }

    await this.until(ctx, nextAt, run);
    if (run.watchdog) clearInterval(run.watchdog);
    if (run.stop || run.stalled) return;
    this.playing = false;
    this.run = null;
    this.onState({ playing: false, done: true, seconds: played, ms: now() - run.start, ttfa: run.firstAt ? run.firstAt - run.start : null });
  }

  /** Wait until the audio clock reaches `t`, or the run is cancelled. */
  /** Wake at the audio clock, but never sleep into a frozen clock. On a phone
   *  the browser can suspend the context when the page is backgrounded or after
   *  a long silence; `currentTime` then stops and a bare wait loops forever,
   *  which is the page sitting "playing" for minutes with no sound. Every loop
   *  checks the context, asks it to resume, and gives up on wall time if the
   *  audio clock has not moved. */
  async until(ctx, t, run) {
    const wallStart = now();
    let lastAudio = ctx.currentTime;
    while (!run.stop) {
      const left = t - ctx.currentTime;
      if (left <= 0) return;
      if (ctx.state !== 'running') { try { await ctx.resume(); } catch {} }
      if (ctx.currentTime === lastAudio && now() - wallStart > 4000) {
        // Four seconds of wall time with no audio clock movement: paused.
        run.stalled = true;
        this.playing = false;
        this.paused = true;
        this.onState({
          playing: false, paused: true, stalled: true,
          warning: 'The browser paused audio. Tap Resume to continue.',
        });
        return;
      }
      if (ctx.currentTime !== lastAudio) lastAudio = ctx.currentTime;
      await sleep(Math.min(120, Math.max(20, left * 1000)));
    }
  }

  /** Resolve when the context reaches `want`, or after `ms` — whichever first. */
  untilState(ctx, want, ms) {
    if (ctx.state === want) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => { if (done) return; done = true; clearTimeout(timer); ctx.removeEventListener('statechange', on); resolve(ok); };
      const on = () => { if (ctx.state === want) finish(true); };
      const timer = setTimeout(() => finish(ctx.state === want), ms);
      ctx.addEventListener('statechange', on);
    });
  }

  /** A suspended AudioContext only starts after a real gesture. Remember the
   *  listener so a stray tap does not leak one per utterance. */
  armGesture(ctx) {
    if (this.gesture) return;
    const go = () => this.gesture && (this.disarmGesture(), ctx.resume().catch(() => {}));
    this.gesture = go;
    window.addEventListener('pointerdown', go, true);
    window.addEventListener('keydown', go, true);
  }

  disarmGesture() {
    const go = this.gesture;
    if (!go) return;
    this.gesture = null;
    window.removeEventListener('pointerdown', go, true);
    window.removeEventListener('keydown', go, true);
  }

  /** Skip to the next sentence (starts it immediately). */
  async next() {
    const run = this.run;
    if (!run) return false;
    const from = Math.min(run.sentences.length - 1, run.index + 1);
    await this.restartAt(run, from);
    return true;
  }

  async prev() {
    const run = this.run;
    if (!run) return false;
    await this.restartAt(run, Math.max(0, run.index - 1));
    return true;
  }

  async restartAt(run, index) {
    const { text, target, opts } = run;
    this.stop();
    this.onState({ playing: true, stage: 'loading' });
    await this.speak(text, {
      ...opts, from: index,
      model: target.model, voice: target.voiceId, lengthScale: target.lengthScale,
    });
  }

  /** Refuse a download that cannot fit, with a number rather than a crash. */
  async checkRoom(descriptor, extra = 0) {
    const need = ((descriptor.frontBytes || 0) + (descriptor.decBytes || 0) + extra) * 1.4;
    if (!need) return;
    try {
      const q = await navigator.storage?.estimate?.();
      if (q?.quota && q.quota - (q.usage || 0) < need) {
        const free = Math.max(0, q.quota - (q.usage || 0)) / 1048576;
        throw new Error(`Not enough storage for this voice: ${(need / 1048576).toFixed(1)} MB needed, ${free.toFixed(1)} MB free. Remove a cached voice first.`);
      }
    } catch (err) {
      if (/^Not enough storage/.test(err.message)) throw err;
      // storage.estimate() can throw in private mode; the download itself will
      // report a quota error if it really does not fit.
    }
  }

  /** Keep at most `limits.maxLoadedVoices` voices resident. Called before a
   *  load so the peak is one voice, not two — the phone is the reason. */
  async fit(engine, keepKey, opts = {}) {
    while (engine.loadedKeys.length >= this.limits.maxLoadedVoices && !engine.loadedKeys.includes(keepKey)) {
      const victim = engine.lru(keepKey);
      if (!victim) break;
      await engine.unload(victim);
      this.onState({ playing: false, evicted: victim });
      opts.onEvict?.(victim);
    }
  }

  async prefetch(model, voiceId, { onProgress, signal } = {}) {
    if (model === 'system' || model === 'urdu-nano') return { loaded: true, bytes: 0 };
    const descriptor = model === 'sanotts'
      ? SANOTTS_VOICES.find((v) => v.key === voiceId)
      : this.customDescriptor({ model, voiceId });
    if (!descriptor) throw new Error('That model has nothing to download.');
    const engine = this.sanoEngine(onProgress);
    await this.checkRoom(descriptor);
    await this.fit(engine, descriptor.key);
    return engine.install(descriptor, { onProgress, signal, parallel: this.limits.parallelDownloads > 1 });
  }

  async unload(model, voiceId) {
    if (model === 'urdu-nano') { this.urdu?.dispose(); this.urdu = null; return; }
    await this.sano?.unload(voiceId);
  }

  async autoVoice(text) {
    const script = scriptOf(text);
    if (script === 'arabic') return { model: 'urdu-nano', voice: 'urdu-nano', lang: 'ur' };
    const device = await this.probe();
    const model = recommendModel(device);
    if (model === 'system') return { model: 'system', voice: null, lang: 'en' };
    return { model: 'sanotts', voice: recommendVoice('en', device), lang: 'en' };
  }

  synthesizeSystem(text, target) {
    if (!('speechSynthesis' in window)) throw new Error('This browser has no speech synthesis.');
    const voice = target.systemName
      ? this.systemVoices().find((v) => v.name === target.systemName)
      : null;
    const tag = voice?.lang || target.lang || 'en';
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = tag;
    if (voice) utter.voice = voice;
    utter.rate = target.rate || 1;
    utter.onboundary = (ev) => {
      // charIndex into the utterance text → the page can highlight the block
      // the platform voice has reached.
      if (ev.name === 'word' || ev.name === 'sentence') {
        this.onState({ playing: true, system: true, charIndex: ev.charIndex, text });
      }
    };
    utter.onend = () => { this.playing = false; this.onState({ playing: false, done: true }); };
    utter.onerror = (e) => { this.playing = false; this.onState({ playing: false, error: e.error }); };
    this.utterance = utter;
    speechSynthesis.speak(utter);
    return { system: true, voice: voice?.name || 'default', lang: tag };
  }

  /** Build a WAV of the whole text on demand. Deliberately not kept in memory
   *  while reading — a 10-minute page would be ~110 MB of float samples. */
  async wavBlob(text, opts = {}) {
    const target = this.resolve(opts);
    if (target.model === 'system') throw new Error('The system voice cannot be exported.');
    const res = await this.synthesize(text, opts);
    return toWav(res.pcm);
  }

  /** Memory the speech stack is holding, where the browser exposes it. */
  async memory() {
    const out = { loadedVoices: this.sano?.loadedKeys?.length || 0, loadedBytes: this.sano?.loadedBytes || 0 };
    if (typeof performance !== 'undefined' && performance.memory) out.heapMB = performance.memory.usedJSHeapSize / 1048576;
    return out;
  }

  dispose() {
    this.stop();
    this.urdu?.dispose();
    this.sano?.dispose();
    this.urdu = null;
    this.sano = null;
    try { this.ctx?.close(); } catch {}
    this.ctx = null;
  }
}

export { toWav, SAMPLE_RATE };
