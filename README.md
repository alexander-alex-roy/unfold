# Docling Web

Turn a page image or PDF into structured **DocLang**, then export Markdown, HTML or JSON.
The model runs inside the browser tab — no upload, no server, no API key — and the weights are
downloaded once and kept on the device.

```
page.png ──▶ vision encoder ──▶ decoder (DocLang tokens) ──▶ parse ──▶ MD / HTML / JSON
                                    ▲
                          everything in a Web Worker
```

## Run it

```bash
python3 tools/serve.py 8000     # any static server works
# open http://127.0.0.1:8000
```

The dev server sends `Cross-Origin-Opener-Policy` and `Cross-Origin-Embedder-Policy`, which is what
lets ONNX Runtime Web use more than one WASM thread. On a static host, add the same two headers
(`_headers` for Netlify/Cloudflare Pages, `vercel.json` for Vercel).

## The three engines

| Engine | Model | Where it runs | Download |
| --- | --- | --- | --- |
| **In this browser** | Granite Docling 258M (q4 / int8 / fp16) | WebGPU, falling back to WASM | ~385 MB once, cached |
| **Granite Docling V2** | 500M or 2B | Any OpenAI-compatible vision endpoint you point it at | none |
| **Sample** | — | A reference parse that ships with the demo page | none |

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

## What is in the box

```
index.html              UI shell
css/app.css             ~18 KB, hand-written, no framework, system fonts only
js/app.js               state, upload/PDF, rendering, exports
js/doclang.js           DocLang/DocTags parser → blocks → Markdown, HTML, JSON
js/engines.js           device detection, cache, the three engines
js/worker.js            transformers.js + ONNX Runtime Web, in a worker
samples/                demo page, its reference DocLang, test page
bench.html              benchmark harness (see PERFORMANCE.md)
tools/serve.py          dev server with COOP/COEP
```

No build step, no bundler, no runtime framework. `transformers.js` (~1 MB) is imported **inside the
worker** and only when the browser engine is used; `pdf.js` is imported only when a PDF is dropped.
First paint is about 60 KB of HTML/CSS/JS.

## Storage

The first browser run streams ~385 MB of quantised weights into the Cache API
(`transformers-cache`), asks for persistent storage via `navigator.storage.persist()`, and reuses
them offline afterwards. The pill in the header shows the cached size; clicking it clears the cache.

## Deploy

Live at **https://alexander-alex-roy.github.io/docling-web/** — every push to `main` publishes it.

GitHub Pages cannot set response headers, and without `COOP`/`COEP` the page is not
`crossOriginIsolated`, so `SharedArrayBuffer` is missing and inference silently drops to a single
thread. `sw.js` therefore adds `COOP`/`COEP`/`CORP` to same-origin responses and the page reloads
once when the worker takes control. Verified on the live URL: first load `crossOriginIsolated=false`,
after reload `true`, `SharedArrayBuffer` present.

The service worker caches the app shell only; the 385 MB of weights stay in the `transformers-cache`
bucket that the app manages, so deploys never re-download the model.

Any other static host works too. `_headers` carries the real headers for Netlify/Cloudflare Pages,
which is faster than the reload trick because isolation is there on the first response.

## Limits worth knowing

- **No WebGPU → slow.** On a CPU-only device the browser engine runs, but at roughly 0.4–1.5 tok/s
  in our tests, which is minutes per page. The UI says so and points at the endpoint engine.
- **PDFs are rasterised** in the tab (first 12 pages, 1500 px), then parsed page by page.
- **DocLang is not Docling JSON.** The JSON export is a flat element list with bboxes; converting to a
  full `DoclingDocument` needs `docling-core` on a server.
- The sample page's DocLang is a **reference parse authored for the demo**, not a model run. It is
  labelled as such in the UI.

Apache-2.0. Model: [ibm-granite/granite-docling-v2-500m](https://huggingface.co/ibm-granite/granite-docling-v2-500m),
[granite-docling-258M](https://huggingface.co/ibm-granite/granite-docling-258M).
