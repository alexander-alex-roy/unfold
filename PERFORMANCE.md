# Performance audit — Docling Web

Scope: this repository (a static site that runs Granite Docling in the browser) and its runtime
(transformers.js 3.8.1 → ONNX Runtime Web, WebGPU EP / WASM EP).

Every number below was measured on the machine in §2 unless explicitly marked **modeled**. Raw runs
are reproducible with `bench.html` and `probe4.html`.

---

## 0. The premise, checked first

The brief asks for a 500M-parameter model in the browser. That artifact does not exist yet:

| Claim | What is actually true |
| --- | --- |
| `granite-docling-v2-500m` can be loaded by transformers.js | No. `granite_docling` is not a registered architecture in 3.8.1; only `idefics3` (the 258M model) is. |
| An ONNX build exists | No. The Hub has PyTorch, MLX and GGUF only; no `onnx` sibling for any V2 repo. |
| A 500M VLM fits in a tab | fp16 ≈ 1.1 GB, q4 ≈ 300 MB, plus KV cache. Possible on desktop, not on a phone. |

So the browser engine runs **Granite Docling 258M**, the only Docling model with a maintained ONNX
path, and V2 500M is offered through an endpoint. §7 lists exactly what a 500M browser build needs.

---

## 1. Architecture map

```
main thread                     worker (module)
───────────                     ───────────────
file / PDF → ImageBitmap   ──▶  OffscreenCanvas → RawImage
  (transferred, no copy)          │
                                  ├─ processor: resize + tile → 13–17 tiles of 512²
                                  ├─ vision encoder (SigLIP, ONNX)   ← compute-bound
                                  ├─ connector (pixel shuffle)       ← small
                                  └─ decoder (Granite 4.0, 387M)     ← bandwidth-bound
                                       KV cache, one token per step
                                  ──▶ DocLang token stream ──▶ main thread
                                                                  │
                                            parse → blocks → Markdown / HTML / JSON
```

| Stage | Where | Cost driver | Bound by |
| --- | --- | --- | --- |
| Weight load | worker | 385 MB for the smallest build (§5.1) | network, then ONNX session init |
| Preprocess | worker | 13–17 tiles at 512², 878–1142 prompt tokens | CPU |
| Vision encode + prefill | worker | one pass over the tiles | FLOPs |
| Decode | worker | 387M decoder weights re-read per token | **memory bandwidth** |
| Parse + render | main | ~20 blocks | DOM, negligible |

Decode is the wall. At q4 the decoder streams roughly 200 MB of weights per token; on a GPU that is
a few milliseconds of bandwidth, in WASM it is bounded by cores × effective bandwidth.

---

## 2. Measurement setup — and its limits

| | |
| --- | --- |
| CPU | 32 vCPU, containerised, **no GPU** (`nvidia-smi` absent) |
| Browser | Chromium 1208 (Playwright), headless shell |
| WebGPU | **unavailable**: `navigator.gpu` exists, `requestAdapter()` returns `null`; SwiftShader fallback also fails |
| Isolation | `crossOriginIsolated = true` (COOP/COEP from `tools/serve.py`) → WASM threads + SAB enabled |
| Model | `onnx-community/granite-docling-258M-ONNX`, q4 decoder + int8 vision |
| Page | `samples/report.png`, 1240 × 1754 |

Consequence: absolute numbers here are much worse than a real machine with WebGPU, and no WebGPU
figure appears in this document because none could be measured. Only the deltas between
configurations are trustworthy.

---

## 3. Baseline vs. optimised (measured)

`probe4.html` / `probe3.html`: same page, greedy decode, 8 tokens, fresh session per config.

| Metric | 1 WASM thread | 4 WASM threads | Change |
| --- | ---: | ---: | ---: |
| Cold load (weights + session init) | 22.0 s | 55.6 s | worse on cold start (thread-pool setup); warm loads 6–9 s in both |
| Processor init | 1.9 s | 1.2 s | −0.7 s |
| Preprocess (13 tiles) | 0.88 s | 0.63 s | −28% |
| **Decode, 8 tokens** | **166.7 s** | **43.7 s** | **3.8× faster** |
| **Per token** | 20.8 s | 5.5 s | **3.8× faster** |

The 3.8× is the single largest lever available in WASM and it costs two HTTP headers. The cold-load
regression is a thread-pool artefact on a 32-core container; on a laptop the effect is smaller, and
it is paid once because the weights are cached.

---

## 4. Bottleneck ranking

1. **Decode memory bandwidth.** Dominant. Only fewer bytes per weight (q4 → fp16 on GPU is *more*
   bytes, q4 is already the floor), more bandwidth (WebGPU), or speculative decoding changes it.
2. **Prefill / vision encode.** 13–17 tiles → 878–1142 prompt tokens. This is TTFT. Halving the
   input resolution halves the tile count, at a cost in accuracy.
3. **Cold load.** ~385 MB over the network plus ONNX graph optimisation. Once per device.
4. **Main-thread work.** Eliminated by the worker; would otherwise be the worst bottleneck because
   every token decode would compete with layout.
5. **DOM.** Only matters if you re-render the whole document per token. Fixed by throttling.

---

## 5. What was implemented

### 5.1 Two findings that changed the shipped config

**The embedding table is the download.** Per-file sizes on the Hub: decoder q4 = 100 MB,
vision q4 = 61 MB, `embed_tokens_q4` = **220 MB**. The vocabulary is 133,800 tokens, and the embedding
file is the single largest object in the build. The real first-run download is **385 MB**, not the
~150 MB the parameter count suggests. The button says 385 MB.

**`vision_encoder_int8` crashes on WASM.** It compiles to a `ConvInteger` node and ONNX Runtime Web's
WASM EP has no kernel for it: `Could not find an implementation for ConvInteger(10)`. The app now
uses `q4` for the vision tower (`MatMulNBits`/`DequantizeLinear`, which the WASM EP does implement)
and `quantized` for the int8 preset. This is exactly the kind of failure that only appears when you
run it rather than read the model card.

### 5.2 Code changes

| # | Change | Where | Effect |
| --- | --- | --- | --- |
| 1 | Inference in a module worker | `js/worker.js`, `js/engines.js` | main thread stays responsive during decode |
| 2 | `ImageBitmap` transferred, pixels read once through `OffscreenCanvas` | `engines.pageBitmap`, `worker.toRaw` | removes a full-page RGBA copy per run |
| 3 | WASM threads via SAB, count = `min(4, cores−1)`, requires COOP/COEP | `worker.ensureRuntime` | **3.8× decode** (measured) |
| 4 | SIMD pinned on | same | on by default; now explicit |
| 5 | Input downscaled before tiling (1500 / 1000 px) | `engines.pageBitmap` | fewer tiles → lower TTFT |
| 6 | dtype chosen per device, vision tower kept off the int8 path | `worker.dtypeFor`, `engines.recommendQuant` | avoids the ConvInteger crash, smallest working build |
| 7 | Session reused across runs, disposed only on config change | `worker.load` (`loadedKey`) | no re-init between pages |
| 8 | Weights in Cache API + `storage.persist()` + size shown + clear button | `engines.cacheInfo`, `app.refreshCache` | offline reuse |
| 9 | Streaming decode, 90 ms DOM throttle, incremental `decode` of new ids | `app.paint`, worker `delta` | no per-token full re-render |
| 10 | Lazy imports: transformers.js only in the worker, pdf.js only on PDF drop | `worker.js`, `app.addPdf` | ~60 KB first paint |
| 11 | PDF rasterised once, capped at 12 pages / 1500 px | `app.addPdf` | bounded memory |
| 12 | Service worker caches the shell, never the weights | `sw.js` | offline app, no stale-model bugs |
| 13 | Hover sync via event delegation | `app.hl` | O(1) listeners |
| 14 | No framework, no webfonts | `css/app.css` | ~18 KB CSS, no layout shift |

Deliberately **not** done, because the measurement did not support it:

- **More than 4 threads.** 4 gave 3.8×; beyond that the pool competes with the browser's own threads
  and with the vision encoder. Capped at `min(4, cores−1)`.
- **`do_image_splitting: false` by default.** Faster (4× fewer vision tokens) but on a full page the
  image collapses to one 512² tile and output quality collapses with it.

---

## 6. Why there is no hand-written WGSL GEMM here

The brief asks for tiled WGSL matmul, fused activations, custom softmax and a tuned attention kernel.
For this stack that is the wrong layer, and it could not be validated:

- ONNX Runtime Web's WebGPU EP already dispatches matmul to a tiled, vectorised WGSL kernel with
  fp16 paths and per-shape pipeline caching. Replacing it means replacing the graph executor.
- Attention, KV-cache layout and quantised matmul live inside the ONNX graph. A standalone kernel
  loses its gains to layout conversions unless you own the whole runtime.
- **There is no GPU in this environment.** Any shader I wrote would be untested code claiming a
  speedup — exactly the kind of fabricated result the brief forbids.

If custom kernels are the goal, the project to fork is WebLLM (MLC), which owns its WGSL kernels and
KV-cache layout. On this stack the win comes from execution provider + dtype + threads, which is what
§5 does.

---

## 7. What a 500M browser build takes

1. **Export ONNX.** `optimum-cli export onnx` with a config patch for `granite_docling`, split into
   `vision_encoder`, `embed_tokens`, `decoder_model_merged`. Expect ~1.1 GB fp16, ~300 MB q4.
2. **Port the processor.** SigLIP2 resize/normalise, 512² tiling, the 0.1M density router that picks
   64 vs 256 tokens per tile, and the 512-grid location tokens. None of this exists in JS today.
3. **Implement the model class** in transformers.js — or drive `onnxruntime-web` directly with your
   own greedy loop (~300 lines, one less dependency).
4. **Then** everything in §5 applies unchanged, plus fp16 on WebGPU, which is where a 500M model
   becomes interactive.

**Modeled, not measured:** 500M at q4 ≈ 300 MB read per token. A discrete GPU at ~300 GB/s puts the
bandwidth floor near 1 ms/token (20–40 tok/s with overhead); an integrated GPU at ~50 GB/s gives
~6 ms/token (8–15 tok/s); a phone sits at the bottom and throttles. Arithmetic, not benchmarks.

---

## 8. Compatibility

| Feature | Detection | Fallback |
| --- | --- | --- |
| WebGPU | `navigator.gpu.requestAdapter()` — can be null even when the API exists | WASM EP |
| WASM SIMD | assumed | — |
| WASM threads / SAB | `crossOriginIsolated` | single thread (3.8× slower, measured) |
| Persistent storage | `navigator.storage.persist()` | cache may be evicted |
| `deviceMemory` | Chromium only | core count |

The UI names the active path (“No WebGPU here · 32 cores · runs on the CPU”) instead of silently
crawling.

---

## 9. Remaining bottlenecks

- **Decode bandwidth** — irreducible without a GPU. The 258M ONNX export has no MTP heads.
- **Prefill at 1500 px** — 13–17 tiles is a lot. Column-aware cropping would cut TTFT but needs a
  layout detector.
- **Cold start** — 385 MB is 385 MB. The only levers left are a smaller model or a nearer CDN.
- **No 500M in-browser path** — §0 and §7.

---

## Reproduce

```bash
python3 tools/serve.py 8000
# http://127.0.0.1:8000/probe4.html    config matrix, logs each row
# http://127.0.0.1:8000/bench.html     same harness with a results table
```
