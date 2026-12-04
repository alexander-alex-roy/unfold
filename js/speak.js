/* Reads the parsed page aloud.
   Two backends, chosen per language and per device:
     urdu   — Nano Urdu TTS, 443,402 params, ~1.8 MB of wasm + weights, runs on
              the CPU at RTF ≈ 0.04. Only speaks Urdu script.
     system — the Web Speech API. Zero download, available offline on Android,
              and the only option for English without shipping another model. */

import { UrduTts, toWav, SAMPLE_RATE } from './tts-urdu.js';

const ARABIC = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/;

export function scriptOf(text) {
  const letters = [...text].filter((c) => /\p{L}/u.test(c));
  if (!letters.length) return 'unknown';
  const arabic = letters.filter((c) => ARABIC.test(c)).length;
  return arabic / letters.length > 0.3 ? 'arabic' : 'latin';
}

export class Reader {
  constructor() {
    this.urdu = null;
    this.audio = null;
    this.objectUrl = null;
    this.utterance = null;
    this.playing = false;
    this.onState = () => {};
  }

  get supported() {
    return 'speechSynthesis' in window || true;
  }

  voices() {
    try { return speechSynthesis.getVoices(); } catch { return []; }
  }

  /** Best system voice for a language tag, preferring local (offline) ones. */
  pickSystemVoice(lang) {
    const all = this.voices();
    if (!all.length) return null;
    const want = lang.split('-')[0];
    const exact = all.filter((v) => v.lang.toLowerCase().startsWith(lang.toLowerCase()));
    const loose = all.filter((v) => v.lang.toLowerCase().startsWith(want));
    const pool = exact.length ? exact : loose;
    return pool.find((v) => v.localService) || pool[0] || null;
  }

  stop() {
    this.playing = false;
    try { speechSynthesis.cancel(); } catch {}
    if (this.audio) { this.audio.pause(); this.audio.currentTime = 0; }
    this.onState({ playing: false });
  }

  /** text: what to read. lang: 'ur' | 'en' | undefined (detected). */
  async speak(text, { lang, prefer = 'auto', rate = 1 } = {}) {
    this.stop();
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) throw new Error('Nothing to read yet.');

    const script = scriptOf(clean);
    const tag = lang || (script === 'arabic' ? 'ur' : 'en');
    const useUrdu = tag.startsWith('ur') && script === 'arabic' && prefer !== 'system';

    if (useUrdu) return this.speakUrdu(clean);
    return this.speakSystem(clean, tag, rate);
  }

  async speakUrdu(text) {
    this.onState({ playing: true, stage: 'loading' });
    this.urdu ||= new UrduTts();
    const speech = await this.urdu.speak(text);
    const wav = toWav(speech.pcm);
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = URL.createObjectURL(wav);
    this.audio = new Audio(this.objectUrl);
    this.audio.playbackRate = 1;
    this.audio.onended = () => { this.playing = false; this.onState({ playing: false, done: true }); };
    await this.audio.play();
    this.playing = true;
    this.onState({
      playing: true,
      done: false,
      seconds: speech.seconds,
      ms: speech.ms,
      rtf: speech.seconds ? (speech.ms / 1000) / speech.seconds : 0,
      sampleRate: SAMPLE_RATE,
      spoken: speech.spoken,
      download: this.objectUrl,
    });
    return speech;
  }

  speakSystem(text, tag, rate) {
    if (!('speechSynthesis' in window)) throw new Error('This browser has no speech synthesis.');
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = tag;
    const voice = this.pickSystemVoice(tag);
    if (voice) utter.voice = voice;
    utter.rate = rate;
    utter.onend = () => { this.playing = false; this.onState({ playing: false, done: true }); };
    utter.onerror = (e) => { this.playing = false; this.onState({ playing: false, error: e.error }); };
    this.utterance = utter;
    speechSynthesis.speak(utter);
    this.playing = true;
    this.onState({ playing: true, system: true, voice: voice?.name || 'default', lang: tag });
    return { system: true };
  }
}
