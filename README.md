# Unfold

A page goes in — a photo, a scan, a PDF — and comes out as something you can read, copy, search
and hear. Unfold recovers the layout and the words in the browser tab, exports them as DocLang,
Markdown, HTML or JSON, and can read the result aloud in English or Urdu.

No upload, no server, no API key. The models are downloaded once and kept on the device.

```
page.png ──▶ OCR / vision model ──▶ blocks + bboxes ──▶ DocLang ──▶ MD / HTML / JSON
                   ▲                                        │
             in a Web Worker                               └──▶ speech (English / Urdu)
```

It handles right-to-left Nastaliq as well as Latin text, which is the part most OCR demos skip.

## Run it

```bash
python3 tools/serve.py 8000     # any static server works
# open http://127.0.0.1:8000
```

The dev server sends `Cross-Origin-Opener-Policy` and `Cross-Origin-Embedder-Policy`, which is what
lets ONNX Runtime Web use more than one WASM thread. On a static host, add the same two headers
(`_headers` for Netlify/Cloudflare Pages, `vercel.json` for Vercel).

## The engines

| Engine | Model | Where it runs | Download |
| --- | --- | --- | --- |
| **LiteParse · OCRia Nano** (default) | 8.1M OCR stack + 17M layout net | CPU, in a worker | ~54 MB once |
| **In this browser** | Granite Docling 258M (q4 / int8 / fp16) | WebGPU, falling back to WASM | ~385 MB once |
| **Granite Docling V2** | 500M or 2B | Any OpenAI-compatible vision endpoint you point it at | none |
| **Sample output** | — | A reference parse that ships with the page | none |

LiteParse is the default because it is small, runs on any CPU, and gives layout geometry — the
overlay, tables and reading order all come from the same blocks. Granite Docling 258M understands a
page better but needs WebGPU to be bearable; V2 is the quality option and needs a server you own.

### Why the browser engine is 258M and not 500M

Granite Docling **V2 500M cannot run in a browser today**, and the app does not pretend otherwise:

- There is no ONNX / WebGPU build of `granite-docling-v2-500m` on the Hub — only PyTorch, MLX and GGUF.
- Its architecture (`granite_docling`) is not implemented in transformers.js, so even an ONNX export
  would need a new model class plus the density-router and tiling preprocessing in JS.
- A 500M VLM in fp16 is ~1.1 GB of weights; q4 is ~300 MB, plus the KV cache for 16k-token pages.

258M is the previous generation and the only Docling model with a maintained browser runtime. It is
much weaker (76.7% vs 94.0% content 1−NED on IBM's pooled benchmark), which is why the V2 endpoint
path exists and is labelled as the quality option.

### Serving V2 for the endpoint engine

```bash
vllm serve ibm-granite/granite-docling-v2-500m \
  --served-model-name granite-docling-v2-500m \
  --max-model-len 32768 \
  --allowed-origins '["https://your-site.example"]'
```

`--allowed-origins` is required: the page calls the endpoint directly from the browser. The model
only accepts `<doclang>` and its task prompts (`<doclang> [<table>]`, …); it does not follow
free-form instructions.

## Reading it aloud

The play button under the output speaks the parsed page, not the image, so what you hear is what the OCR
actually got.

- **English** — the Web Speech API. No download, works offline on Android, and the only sensible
  choice without shipping another model.
- **Urdu** — a 443,402-parameter neural voice (Nano Urdu TTS), ~1.8 MB of WASM plus weights, running
  on the CPU at RTF ≈ 0.04, about 30× faster than real time. It speaks Urdu script only, so English
  text routes to the system voice automatically.

The Urdu voice is CC BY-NC 4.0 (non-commercial); eSpeak NG is GPLv3 and the sanoTTS runtime is MIT.
See `LICENSES.md`.

## What is in the box

```
index.html              UI shell
css/app.css             ~18 KB, hand-written, no framework, system fonts only
js/app.js               state, upload/PDF, rendering, exports
js/doclang.js           DocLang/DocTags parser → blocks → Markdown, HTML, JSON
js/engines.js           device detection, model cache, engine selection
js/worker.js            Granite Docling 258M: transformers.js + ONNX Runtime Web
js/liteparse-worker.js  LiteParse + OCRia Nano: OCR, layout, tables
js/ocr-urdu-worker.js   Tesseract.js fallback for Urdu Nastaliq
js/speak.js             Reader: chooses the system voice or the Urdu model
js/tts-urdu.js          Urdu text → phonemes (number and abbreviation expansion)
js/tts-worker.js        runs the voice off the main thread
tts/                    espeak-ng + Nano Urdu voice, WASM
samples/                demo pages, a reference DocLang
bench.html              benchmark harness (see PERFORMANCE.md)
tools/serve.py          dev server with COOP/COEP
```

No build step, no bundler, no runtime framework. `transformers.js` (~1 MB) is imported **inside the
worker** and only when the Docling engine is used; `pdf.js` is imported only when a PDF is dropped.
First paint is about 60 KB of HTML/CSS/JS.

## Storage

The first run downloads only the engine you picked: ~54 MB for LiteParse, ~385 MB for Docling 258M,
~1.8 MB for the Urdu voice. Weights land in the Cache API (`transformers-cache` for Docling, the
LiteParse cache for OCR), persistent storage is requested via `navigator.storage.persist()`, and
everything is reused offline afterwards. The pill in the header shows the cached size; clicking it
clears the cache.

## Deploy

Live at **https://alexander-alex-roy.github.io/unfold/** — every push to `main` publishes it.

GitHub Pages cannot set response headers, and without `COOP`/`COEP` the page is not
`crossOriginIsolated`, so `SharedArrayBuffer` is missing and inference silently drops to a single
thread. `sw.js` therefore adds `COOP`/`COEP`/`CORP` to same-origin responses and the page reloads
once when the worker takes control. Verified on the live URL: first load `crossOriginIsolated=false`,
after reload `true`, `SharedArrayBuffer` present.

The service worker caches the app shell only; model weights stay in the buckets the app manages, so
deploys never re-download a model.

Any other static host works too. `_headers` carries the real headers for Netlify/Cloudflare Pages,
which is faster than the reload trick because isolation is there on the first response.

## Limits worth knowing

- **Nastaliq is hard.** On the rendered Urdu sample, Tesseract scores 57.8% character error rate and
  OCRia Nano's RTL recogniser 74.7%. Neither is good; the UI warns before it runs. Printed Naskh is
  considerably easier than Nastaliq.
- **No WebGPU → slow** for the Docling engine. On a CPU-only device it runs at roughly 0.4–1.5 tok/s
  in our tests, which is minutes per page. The UI says so and points at LiteParse or the endpoint.
- **PDFs are rasterised** in the tab (first 12 pages, 1500 px), then parsed page by page.
- **DocLang is not Docling JSON.** The JSON export is a flat element list with bboxes; converting to a
  full `DoclingDocument` needs `docling-core` on a server.
- The sample page's DocLang is a **reference parse authored for the demo**, not a model run. It is
  labelled as such in the UI.

Apache-2.0. Models: [ibm-granite/granite-docling-v2-500m](https://huggingface.co/ibm-granite/granite-docling-v2-500m),
[granite-docling-258M](https://huggingface.co/ibm-granite/granite-docling-258M),
[LiteParse / OCRia Nano](https://www.npmjs.com/package/@llamaindex/liteparse-wasm).
