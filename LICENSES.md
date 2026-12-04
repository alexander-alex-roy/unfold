# Licenses

Unfold itself is **Apache-2.0** (see `LICENSE`). It ships or loads third-party components whose
terms differ; the ones that matter are listed here.

## Bundled in this repository

| Component | Where | License |
| --- | --- | --- |
| eSpeak NG (`espeak-ur.js`, `espeak-ur.wasm`) | `tts/` | **GPL-3.0** |
| Nano Urdu TTS runtime (`nano.js`, `nano.wasm`) | `tts/` | MIT (sanoTTS) |
| Nano Urdu voice (443K parameters) | `tts/nano.wasm` | **CC BY-NC 4.0** — non-commercial use only |

The voice is the constraint to know about: CC BY-NC 4.0 forbids commercial use of the voice itself.
If you deploy Unfold commercially, drop the Urdu voice or replace it with one you have rights to;
English reading aloud uses the browser's own voice and is unaffected.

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
