# Licenses

Unfold itself is **Apache-2.0** (see `LICENSE`). It ships or loads third-party components whose
terms differ; the ones that matter are listed here.

## Bundled in this repository

| Component | Where | License |
| --- | --- | --- |
| eSpeak NG (`tts/espeak-ur.js`, `tts/espeak-ur.wasm`) | `tts/` | **GPL-3.0** |
| Nano Urdu TTS runtime (`tts/nano.js`, `tts/nano.wasm`) | `tts/` | **GPL-3.0** (sanoTTS) |
| Nano Urdu voice (443,402 parameters) | `tts/nano.wasm` | **CC BY-NC 4.0** — non-commercial use only |
| sanoTTS WebAssembly runtime + eSpeak NG G2P (`tts/sanotts/`, 3.8 MB) | `tts/sanotts/` | **GPL-3.0** |
| sanoTTS voices (28 voices, 15 languages) | fetched at runtime from `ampixa/sanoTTS` on Hugging Face | **GPL-3.0** |

The voices are the constraint to know about: the Urdu voice is CC BY-NC 4.0, which forbids commercial
use of that voice, and the sanoTTS runtime and its voices are GPL-3.0, which is copyleft. If you deploy
Unfold commercially, either comply with the GPL for `tts/sanotts/` and the fetched voices, or drop
them; the Web Speech API path is unaffected.

Voice weights are downloaded by the page, not vendored, except the Urdu pair above. They are stored in
the browser's Cache API (`unfold-tts`) and can be removed at any time from the voice studio.

## Loaded at runtime, not vendored

| Component | Version | License |
| --- | --- | --- |
| [LiteParse](https://www.npmjs.com/package/@llamaindex/liteparse-wasm) | 2.22.0 | Apache-2.0 |
| [transformers.js](https://github.com/huggingface/transformers.js) | 3.x | Apache-2.0 |
| [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) | via transformers.js | MIT |
| [pdf.js](https://github.com/mozilla/pdf.js) | 4.x | Apache-2.0 |
| [Tesseract.js](https://github.com/naptha/tesseract.js) | 6.0.1 | Apache-2.0 |
| [tesseract-ocr](https://github.com/tesseract-ocr/tesseract) `urd` traineddata | — | Apache-2.0 |

## Models

| Model | License |
| --- | --- |
| `ibm-granite/granite-docling-258M` | Apache-2.0 |
| `ibm-granite/granite-docling-v2-500m` | Apache-2.0 |
| OCRia Nano weights (fetched by LiteParse) | Apache-2.0 |

Model weights are downloaded from Hugging Face or the LiteParse release at runtime and cached on the
user's device; they are not part of this repository.
