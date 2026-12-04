/* What the voice models are.
 *
 * Every number here was measured, not guessed: file sizes come from the
 * Hugging Face file listing for ampixa/sanoTTS, parameter counts from the
 * `front_dims.weight_floats` + `dec_dims.weight_floats` in each voice's own
 * meta.json (checkpoint shapes, not a marketing figure). Per-precision sizes
 * are DERIVED from those float counts — the table says which precision each
 * voice actually ships and what that download really weighs.
 *
 * The full text->PCM stack is sanoTTS (github.com/Ampixa/sanoTTS), compiled to
 * WebAssembly and vendored under tts/sanotts/. Voice weights are fetched per
 * voice from Hugging Face on first use and cached on the device.
 *
 * License: the sanoTTS runtime and the ampixa/sanoTTS voice repository are
 * GPL-3.0. The Urdu voice in tts/nano.wasm is a separate, much smaller model
 * (Zafar205, Apache-2.0 code / CC BY-NC 4.0 weights). See LICENSES.md.
 */

export const RUNTIME_BASE = new URL('../../tts/sanotts/', import.meta.url).href;
export const VOICE_BASE = 'https://huggingface.co/ampixa/sanoTTS/resolve/main/web/';
export const VOICE_MIRROR = 'https://ampixa.github.io/sanoTTS/';

export const SANOTTS_SOURCE = 'https://github.com/Ampixa/sanoTTS';
export const SANOTTS_LICENSE = 'GPL-3.0';
export const SANOTTS_PAPER = 'https://ampixa.com/sanotts/';

/* The only model that speaks Urdu script here. 443,402 parameters, int8,
 * 24 kHz, vendored whole in tts/nano.wasm (+ tts/espeak-ur.wasm for the
 * phonemizer). Measured: 569,793 B nano.wasm, 1,084,090 B espeak-ur.wasm. */
export const URDU_MODEL = Object.freeze({
  id: 'urdu-nano',
  name: 'Nano Urdu',
  version: 'zafar205/tiny-urdu + sanoTTS nano runtime',
  architecture: 'snt_nano (duration + acoustic + TinyVocos decoder)',
  params: 443402,
  precision: 'int8',
  rate: 24000,
  languages: ['ur'],
  license: 'CC BY-NC 4.0 (weights) · GPL-3.0 eSpeak NG',
  source: 'https://huggingface.co/zafar205/tiny-urdu-tts-4.5-million-parameters',
  weightsBytes: 569793 + 1084090,
  runtimeBytes: 0,          // vendored in the same two files
  offline: true,
  cloning: false,
  blurb: 'Urdu script only. Speaks what the OCR and the page actually contain.',
});

/* sanoTTS voices. `front`/`dec` are the blob names its meta.json names; sizes
 * are the real file sizes on the Hub at the time of writing. Nothing is
 * downloaded until a voice is installed or spoken. */
export const SANOTTS_VOICES = Object.freeze([
  { key: 'amy', lang: 'en', langLabel: 'English', precision: 'f32', runtime: 'piperlite', rate: 22050, lengthScale: 1.08, espeak: "en-us", slot: 1, front: 'front_f32.bin', dec: 'dec_f32.bin', frontBytes: 1816420, decBytes: 4001700, frontFloats: 453963, decFloats: 1000321, frontMeta: 568, decMeta: 416, module: null, exportName: null, lineage: null },
  { key: 'arabic', gender: 'male', lang: 'ar', langLabel: 'Arabic', precision: 'f16', runtime: 'piperlite', rate: 22050, lengthScale: 1.0, espeak: "ar", slot: 16, front: 'front_f16.bin', dec: 'dec_f16.bin', frontBytes: 1671374, decBytes: 1461858, frontFloats: 835403, decFloats: 730721, frontMeta: 568, decMeta: 416, module: null, exportName: null, lineage: null },
  { key: 'chinese-xiaoya', label: 'Xiaoya', lang: 'zh', langLabel: 'Chinese', quality: 'second Mandarin voice', precision: 'f16', runtime: 'piperlite', rate: 22050, lengthScale: 1.0, espeak: 'cmn', slot: 7, front: 'front_f16.bin', dec: 'dec_f16.bin', frontBytes: 1647694, decBytes: 1461858, frontFloats: 835403, decFloats: 730721, frontMeta: 568, decMeta: 416, module: null, exportName: null, lineage: null },
  { key: 'chinese', lang: 'zh', langLabel: 'Chinese', precision: 'f32', runtime: 'piperlite', rate: 22050, lengthScale: 1.0, espeak: "cmn", slot: 7, front: 'front_f32.bin', dec: 'dec_f32.bin', frontBytes: 3438220, decBytes: 2560816, frontFloats: 859399, decFloats: 640082, frontMeta: 624, decMeta: 488, module: null, exportName: null, lineage: null },
  { key: 'czech-tiny', lang: 'cs', langLabel: 'Czech', precision: 'f16', runtime: 'piperlite', rate: 22050, lengthScale: 1.0, espeak: "cs", slot: 15, front: 'front_f16.bin', dec: 'dec_f16.bin', frontBytes: 396516, decBytes: 630370, frontFloats: 197994, decFloats: 314977, frontMeta: 528, decMeta: 416, module: null, exportName: null, lineage: null },
  { key: 'czech', lang: 'cs', langLabel: 'Czech', precision: 'f16', runtime: 'piperlite', rate: 22050, lengthScale: 1.0, espeak: "cs", slot: 15, front: 'front_f16.bin', dec: 'dec_f16.bin', frontBytes: 1675214, decBytes: 1461858, frontFloats: 837323, decFloats: 730721, frontMeta: 568, decMeta: 416, module: null, exportName: null, lineage: null },
  { key: 'french', gender: 'male', lang: 'fr', langLabel: 'French', precision: 'f16', runtime: 'piperlite', rate: 22050, lengthScale: 1.0, espeak: "fr", slot: 9, front: 'front_f16.bin', dec: 'dec_f16.bin', frontBytes: 1669774, decBytes: 1461858, frontFloats: 834603, decFloats: 730721, frontMeta: 568, decMeta: 416, module: null, exportName: null, lineage: null },
  { key: 'german-tiny', gender: 'male', lang: 'de', langLabel: 'German', precision: 'f16', runtime: 'piperlite', rate: 22050, lengthScale: 1.0, espeak: "de", slot: 8, front: 'front_f16.bin', dec: 'dec_f16.bin', frontBytes: 393796, decBytes: 630370, frontFloats: 196634, decFloats: 314977, frontMeta: 528, decMeta: 416, module: null, exportName: null, lineage: null },
  { key: 'german', gender: 'male', lang: 'de', langLabel: 'German', precision: 'f16', runtime: 'piperlite', rate: 22050, lengthScale: 1.0, espeak: "de", slot: 8, front: 'front_f16.bin', dec: 'dec_f16.bin', frontBytes: 1669774, decBytes: 1461858, frontFloats: 834603, decFloats: 730721, frontMeta: 568, decMeta: 416, module: null, exportName: null, lineage: null },
  { key: 'heart', lang: 'en', langLabel: 'English', quality: 'f32 · fuller, ~6× real time', precision: 'f32', runtime: 'snt_nano', rate: 24000, lengthScale: null, espeak: null, slot: null, front: 'front_f32.bin', dec: 'model_f32.bin', frontBytes: 3273696, decBytes: 5864224, frontFloats: 0, decFloats: 0, frontMeta: 0, decMeta: 0, module: "snt_nano_heart.js", exportName: "SaanoNanoHeart", lineage: "en_us_r227f32" },
  { key: 'heartnano', lang: 'en', langLabel: 'English', quality: 'fastest · most robotic', precision: 'int8', runtime: 'snt_nano', rate: 24000, lengthScale: null, espeak: null, slot: null, front: 'front_q8.bin', dec: 'model_q8.bin', frontBytes: 109296, decBytes: 235936, frontFloats: 0, decFloats: 0, frontMeta: 0, decMeta: 0, module: "snt_nano_heartnano.js", exportName: "SaanoNanoHeartNano", lineage: "en_us_e13b" },
  /* sanotts 0.5.7 heart-nano: 104,215 params distilled from Kokoro-82M
   * `af_heart`, 24 kHz. int8 local-feature front end + harmonic-plus-noise DSP
   * decoder, 75,504 B + 188,936 B — 264 KB total, and it sounds like a voice
   * rather than a vocoder. The 294K int8 `heartnano` above predates it. */
  { key: 'heartnano-dsp', label: 'Heart Nano DSP', lang: 'en', langLabel: 'English', quality: 'realistic · 264 KB', precision: 'int8+f32', runtime: 'nano_dsp', rate: 24000, lengthScale: null, espeak: null, slot: null, front: 'front_q8.bin', dec: 'dsp_decoder_f32.bin', frontBytes: 75504, decBytes: 188936, frontFloats: 0, decFloats: 0, frontMeta: 0, decMeta: 0, module: 'heartnano_dsp.js', exportName: null, lineage: 'en_us_heart_dsp', frontSha: 'a8681189df2e8299800c56179b66d8c274cc6756cee2114492ef9b6898354acb', decSha: 'c453281fb2b408ec93af079e12838fd343857fb41b54397a10e77d1947b2ba15', dsp: true },
  { key: 'hfc', lang: 'en', langLabel: 'English', precision: 'f32', runtime: 'piperlite', rate: 22050, lengthScale: 1.08, espeak: "en-us", slot: 2, front: 'front_f32.bin', dec: 'dec_f32.bin', frontBytes: 3336804, decBytes: 4001700, frontFloats: 834059, decFloats: 1000321, frontMeta: 568, decMeta: 416, module: null, exportName: null, lineage: null },
  { key: 'hindi', lang: 'hi', langLabel: 'Hindi', precision: 'f32', runtime: 'piperlite', rate: 22050, lengthScale: 1.0, espeak: "hi", slot: 6, front: 'front_f32.bin', dec: 'dec_f32.bin', frontBytes: 3440140, decBytes: 2558528, frontFloats: 859879, decFloats: 639528, frontMeta: 624, decMeta: 416, module: null, exportName: null, lineage: null },
  { key: 'indonesian', lang: 'id', langLabel: 'Indonesian', precision: 'f32', runtime: 'piperlite', rate: 22050, lengthScale: 1.16, espeak: "id", slot: 4, front: 'front_f32.bin', dec: 'dec_f32.bin', frontBytes: 3326180, decBytes: 2923300, frontFloats: 831403, decFloats: 730721, frontMeta: 568, decMeta: 416, module: null, exportName: null, lineage: null },
  { key: 'italian-tiny', lang: 'it', langLabel: 'Italian', precision: 'f16', runtime: 'piperlite', rate: 22050, lengthScale: 1.0, espeak: "it", slot: 12, front: 'front_f16.bin', dec: 'dec_f16.bin', frontBytes: 393956, decBytes: 630370, frontFloats: 196714, decFloats: 314977, frontMeta: 528, decMeta: 416, module: null, exportName: null, lineage: null },
  { key: 'italian', lang: 'it', langLabel: 'Italian', precision: 'f16', runtime: 'piperlite', rate: 22050, lengthScale: 1.0, espeak: "it", slot: 12, front: 'front_f16.bin', dec: 'dec_f16.bin', frontBytes: 1670094, decBytes: 1461858, frontFloats: 834763, decFloats: 730721, frontMeta: 568, decMeta: 416, module: null, exportName: null, lineage: null },
  { key: 'kristin', lang: 'en', langLabel: 'English', precision: 'f32', runtime: 'piperlite', rate: 22050, lengthScale: 1.08, espeak: "en", slot: 0, front: 'front_f32.bin', dec: 'dec_f32.bin', frontBytes: 1581712, decBytes: 4003988, frontFloats: 395276, decFloats: 1000875, frontMeta: 608, decMeta: 488, module: null, exportName: null, lineage: null },
  { key: 'nepali', lang: 'ne', langLabel: 'Nepali', precision: 'f32', runtime: 'piperlite', rate: 22050, lengthScale: 1.0, espeak: "ne", slot: 5, front: 'front_f32.bin', dec: 'dec_f32.bin', frontBytes: 3341540, decBytes: 2558528, frontFloats: 835243, decFloats: 639528, frontMeta: 568, decMeta: 416, module: null, exportName: null, lineage: null },
  { key: 'portuguese-tiny', gender: 'male', lang: 'pt', langLabel: 'Portuguese', precision: 'f16', runtime: 'piperlite', rate: 22050, lengthScale: 1.0, espeak: "pt-br", slot: 13, front: 'front_f16.bin', dec: 'dec_f16.bin', frontBytes: 393796, decBytes: 630370, frontFloats: 196634, decFloats: 314977, frontMeta: 528, decMeta: 416, module: null, exportName: null, lineage: null },
  { key: 'portuguese', gender: 'male', lang: 'pt', langLabel: 'Portuguese', precision: 'f16', runtime: 'piperlite', rate: 22050, lengthScale: 1.0, espeak: "pt-br", slot: 13, front: 'front_f16.bin', dec: 'dec_f16.bin', frontBytes: 1669774, decBytes: 1461858, frontFloats: 834603, decFloats: 730721, frontMeta: 568, decMeta: 416, module: null, exportName: null, lineage: null },
  { key: 'romanian-tiny', gender: 'male', lang: 'ro', langLabel: 'Romanian', precision: 'f16', runtime: 'piperlite', rate: 22050, lengthScale: 1.0, espeak: "ro", slot: 14, front: 'front_f16.bin', dec: 'dec_f16.bin', frontBytes: 393636, decBytes: 630370, frontFloats: 196554, decFloats: 314977, frontMeta: 528, decMeta: 416, module: null, exportName: null, lineage: null },
  { key: 'romanian', gender: 'male', lang: 'ro', langLabel: 'Romanian', precision: 'f16', runtime: 'piperlite', rate: 22050, lengthScale: 1.0, espeak: "ro", slot: 14, front: 'front_f16.bin', dec: 'dec_f16.bin', frontBytes: 1669454, decBytes: 1461858, frontFloats: 834443, decFloats: 730721, frontMeta: 568, decMeta: 416, module: null, exportName: null, lineage: null },
  { key: 'russian-tiny', lang: 'ru', langLabel: 'Russian', precision: 'f16', runtime: 'piperlite', rate: 22050, lengthScale: 1.0, espeak: "ru", slot: 10, front: 'front_f16.bin', dec: 'dec_f16.bin', frontBytes: 395236, decBytes: 630370, frontFloats: 197354, decFloats: 314977, frontMeta: 528, decMeta: 416, module: null, exportName: null, lineage: null },
  { key: 'russian', lang: 'ru', langLabel: 'Russian', precision: 'f16', runtime: 'piperlite', rate: 22050, lengthScale: 1.0, espeak: "ru", slot: 10, front: 'front_f16.bin', dec: 'dec_f16.bin', frontBytes: 1672654, decBytes: 1461858, frontFloats: 836043, decFloats: 730721, frontMeta: 568, decMeta: 416, module: null, exportName: null, lineage: null },
  { key: 'spanish-tiny', gender: 'male', lang: 'es', langLabel: 'Spanish', precision: 'f16', runtime: 'piperlite', rate: 22050, lengthScale: 1.0, espeak: "es", slot: 11, front: 'front_f16.bin', dec: 'dec_f16.bin', frontBytes: 391396, decBytes: 630370, frontFloats: 195434, decFloats: 314977, frontMeta: 528, decMeta: 416, module: null, exportName: null, lineage: null },
  { key: 'spanish', gender: 'male', lang: 'es', langLabel: 'Spanish', precision: 'f16', runtime: 'piperlite', rate: 22050, lengthScale: 1.0, espeak: "es", slot: 11, front: 'front_f16.bin', dec: 'dec_f16.bin', frontBytes: 1664974, decBytes: 1461858, frontFloats: 832203, decFloats: 730721, frontMeta: 568, decMeta: 416, module: null, exportName: null, lineage: null },
  { key: 'turkish-tiny', lang: 'tr', langLabel: 'Turkish', precision: 'f16', runtime: 'piperlite', rate: 22050, lengthScale: 1.0, espeak: "tr", slot: 17, front: 'front_f16.bin', dec: 'dec_f16.bin', frontBytes: 390756, decBytes: 630370, frontFloats: 195114, decFloats: 314977, frontMeta: 528, decMeta: 416, module: null, exportName: null, lineage: null },
  { key: 'turkish', lang: 'tr', langLabel: 'Turkish', precision: 'f16', runtime: 'piperlite', rate: 22050, lengthScale: 1.0, espeak: "tr", slot: 17, front: 'front_f16.bin', dec: 'dec_f16.bin', frontBytes: 1663694, decBytes: 1461858, frontFloats: 831563, decFloats: 730721, frontMeta: 568, decMeta: 416, module: null, exportName: null, lineage: null },
  { key: 'vietnamese', lang: 'vi', langLabel: 'Vietnamese', precision: 'f32', runtime: 'piperlite', rate: 22050, lengthScale: 1.16, espeak: "vi", slot: 3, front: 'front_f32.bin', dec: 'dec_f32.bin', frontBytes: 3339620, decBytes: 2923300, frontFloats: 834763, decFloats: 730721, frontMeta: 568, decMeta: 416, module: null, exportName: null, lineage: null },
]);

/** Size a voice's weights would take at a given precision.
 *  Derived from the checkpoint's own float count, so it is a real calculation
 *  over real shapes — not a guess — but only the shipped precision is measured. */
export function weightBytesAt(voice, bits) {
  const floats = (voice.frontFloats || 0) + (voice.decFloats || 0);
  if (!floats) return null;
  const header = 568 + 416; // per-blob headers measured on the Hub
  return Math.round(floats * (bits / 8) + header);
}

export function actualBytes(voice) {
  return (voice.frontBytes || 0) + (voice.decBytes || 0);
}

export const LANGUAGES = Object.freeze({
  en: 'English', ur: 'Urdu', ar: 'Arabic', zh: 'Chinese', cs: 'Czech',
  fr: 'French', de: 'German', hi: 'Hindi', id: 'Indonesian', it: 'Italian',
  ne: 'Nepali', pt: 'Portuguese', ro: 'Romanian', ru: 'Russian', es: 'Spanish',
  tr: 'Turkish', vi: 'Vietnamese',
});

export function voiceByKey(key) {
  return SANOTTS_VOICES.find((v) => v.key === key) || null;
}

export function voicesForLang(lang) {
  return SANOTTS_VOICES.filter((v) => v.lang === lang);
}
