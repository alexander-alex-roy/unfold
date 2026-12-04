# Performance audit — Unfold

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

---

# Voice pipeline — audit and optimisations

Measured in the same headless Chromium used for §2 (2 cores, 8 GB, no WebGPU, SIMD on), serving the
repository from `tools/serve.py` over HTTP/2. Percentage figures are this machine; the *relative*
changes are structural and do not depend on the hardware.

## V.1 What the audit found

| Symptom | Root cause | Where |
| --- | --- | --- |
| 2.75 MB fetched at install on a cold visit | `sw.js` precached every sample PNG, the 1.6 MB Urdu model and both 5 MB runtimes, not just the app shell | `sw.js` |
| Every utterance re-read and re-transferred its weights | `ensureVoice()` kept no worker-side copy; the engine refetched from the Cache API and posted the buffers again on each `speak()` | `js/tts/engine.js`, `js/sanotts-worker.js` |
| f16 → f32 widening on every synthesis | widening happened in the synthesis path instead of once at load | `js/sanotts-worker.js` |
| Long pages held the whole PCM in RAM | one `synthesize(wholeText)` then a WAV blob, object URL and `<audio>` element | `js/speak.js` |
| Two copies of every utterance | float samples → WAV encode → Blob → object URL → element decode | `js/speak.js` |
| Voice switching kept every model resident | no ceiling and no LRU; `maxLoadedVoices` existed in the tier table but nothing enforced it | `js/tts/engine.js` |
| WebGPU adapter requested on every boot | `probeDevice()` always asked `requestGPUAdapter()`, which the speech path never uses | `js/tts/models.js` |
| Stale code for one extra reload | cache-first for `.js` meant a deploy needed two visits | `sw.js` |
| 784 KB of PNG thumbnails on first paint | three full-size sample screenshots as CSS backgrounds | `index.html`, `css/app.css` |
| A failed download could be cached as complete | the old fetcher stored whatever arrived | `js/tts/store.js` |

## V.2 What changed

- **Worker owns the weights.** `load` transfers once; `synth` takes only text. `unload` frees them and
  drops the lineage module when its last voice goes. The worker reports the exact bytes it holds.
- **f16 is widened once,** at load, in the worker, not on the main thread and not per sentence.
- **Streaming reader.** Text is split into sentences at the source; synthesis runs one sentence ahead
  of playback with a tier-capped lookahead, and WebAudio plays each buffer as it arrives. Pause
  suspends the `AudioContext` instead of re-seeking sources; stop cancels the generator between
  sentences and disconnects every source.
- **No WAV in the playback path.** Float32 goes straight into an `AudioBuffer`; a WAV is assembled
  only when the user asks for one.
- **LRU ceiling.** `fit()` evicts the least-recently-used voice before a load, so the peak is one
  voice on low-end tiers, two on desktop.
- **Resumable, deduped, verified downloads.** One in-flight fetch per URL; a dropped connection resumes
  with `Range` from the bytes already received (HF's CDN answers `206`); size and `sha256` from
  `meta.json` are checked before the bytes are used; an interrupted transfer is never written to the
  Cache API as if complete.
- **Storage guards.** `navigator.storage.estimate()` is consulted before a voice download and the
  failure is a sentence with a number, not an exception from `cache.put`.
- **Network-first code, cache-first assets** in the service worker. Weights never change under a URL;
  JavaScript does.
- **Lazy thumbnails.** 220 px JPEGs (27 KB total) attached on `requestIdleCallback`.
- **Adaptive tiers** from cores, `deviceMemory`, pointer coarseness, SIMD and threads, with a manual
  override; tier controls chunk size, lookahead and the resident-voice ceiling.
- **One heavy job at a time.** Starting OCR stops speech; pressing play during OCR explains why it is
  waiting.

## V.3 Measured, before → after

| Metric | Before | After | How |
| --- | --- | --- | --- |
| First-load service-worker precache | 2,754,691 B (24 files) | 298 KB (23 files) | Cache API key listing after a cold load on a fresh origin |
| Sample thumbnails on first paint | 784 KB PNG | 27 KB JPEG, deferred | file sizes; `requestIdleCallback` |
| heartnano weights | 345,232 B | 345,232 B | unchanged, measured from the Hub |
| Warm synthesis, heartnano (2.62 s audio) | 132 ms (RTF 0.05) per **fresh** call, after Cache API read + transfer + f16 pass | 66–90 ms warm, no re-read | 10 repeated calls in one tab |
| First synth after install (heartnano, cached) | — | 90 ms | stress harness "repeat synthesis" |
| Unload → reload from cache (no network) | not possible (no unload) | 39–49 ms | stress harness |
| Voices resident after switching two voices (tier `low`) | 2 | 1 | stress harness |
| Podcast-length page (10 min) PCM held | one ~57 MB Float32Array + 57 MB WAV + Blob + decoded copy | ≤ lookahead (3 s ≈ 288 KB) + one sentence | by construction |
| JS heap after 10 repeats | ~8 MB (no growth beyond the audio graph) | 6 → 8 MB | `performance.memory` |
| System-voice fallback / WebGPU probe at boot | adapter request always | skipped unless asked | `probeDevice({webgpu})` |

RTF measured for the shipped voices on this 2-core box: **heartnano 0.05**, **heart 0.16**, **amy 2.34**,
**kristin 2.35**, **urdu-nano 0.07**. The Piper f32 voices are genuinely slower than real time here;
the studio shows the measured RTF per voice rather than promising otherwise, and the `low` tier
recommends heartnano (337 KB, int8).

## V.4 Stress tests

`bench-tts.html` runs seven repeatable checks and reports pass/fail with measured numbers:

| Test | Result on this machine |
| --- | --- |
| 10× repeat synthesis | pass — first 3,940 ms (includes install), last 90 ms, heap 6→8 MB |
| Switch between two installed voices | pass — 1 voice retained at tier `low` |
| Unload / reload from cache | pass — worker bytes 345,232 → 0, reload 49 ms, no network |
| Cancel a model download | pass — `AbortError`, nothing cached |
| Worker crash recovery | pass — new worker speaks 46,592 samples |
| Bad voice key | pass — HTTP 404 surfaced, no substitute voice |
| Failed load leaves no state | pass — loaded bytes unchanged |

## V.5 Remaining bottlenecks

- The Piper f32 voices (amy, kristin, hfc, heart) are compute-bound and slower than real time on
  2-core devices. That is the model, not the pipeline; the tier table and measured RTF make it visible.
- WASM memory does not shrink. `unload` frees the JS-side blobs and, for a lineage with no remaining
  voices, drops the module; the Emscripten heap itself stays at its high-water mark until the worker
  is terminated. Terminating is offered as "Unload" for exactly this reason.
- OCR (LiteParse 54 MB / Docling 385 MB) is still the dominant memory consumer; the voice ceiling is
  1–2 voice(s) and they are never loaded during an OCR pass, but a 385 MB Docling pass plus a 9 MB
  voice on a 2 GB phone remains close to the edge.
- A WAV export re-synthesizes the page. That is deliberate (it keeps playback memory bounded) but it
  costs one more inference pass.

## V.6 Other candidates, verified and not integrated

Sizes below were measured directly — Hub file listings, `Content-Length`, and the ONNX initializer
dims read by `js/tts/custom.js` — not copied from model cards.

| Candidate | What it actually is | Measured | Why it is not a voice in this app |
| --- | --- | --- | --- |
| **KittenTTS nano** (`KittenML/kitten-tts-nano-0.1`, Apache-2.0) | ONNX acoustic+vocoder, 8 voices in `voices.npz` | 23,847,845 B `.onnx` + 10,294 B `voices.npz`; **15,717,843 parameters**; 21.62 MB of initializers; opset 20; inputs `input_ids`, `style`, `speed`; outputs `waveform`, `duration` | Needs ONNX Runtime Web (~11 MB wasm) plus its text frontend and `voices.npz` parsing. That is a second inference stack for a 23 MB model, on top of a 337 KB voice that already speaks. The ONNX inspector recognises it and says so instead of faking a clone. |
| **pocket-tts** (`kyutai-labs/pocket-tts`, MIT repo) | Python/PyTorch TTS with cloning; 1.9M/6.9M/18.2M English variants | Repo exists (10.4k stars); no ONNX voice pack in the sanoTTS format; third-party browser ports are separate Rust/wasm or ORT-web projects | Cloning is real but not browser-ready *here*: integrating it means shipping that separate runtime. The studio states this and keeps recorded samples for a future compatible engine rather than advertising a clone button. |
| **mesm-tts** (`mesmertech/mesm-tts`) | — | `api.github.com/repos/mesmertech/mesm-tts` → **404**; GitHub search for “mesm tts” → **0 results** | Nothing verifiable to integrate. “Heart v2g” could not be found in any repository or model listing. Not claimed. |
| **tiny-urdu-tts 4.5M** (`zafar205/tiny-urdu-tts-4.5-million-parameters`, Apache-2.0) | ONNX Urdu TTS, **Roman Urdu input**, 24 kHz, voices F2/M2 | `model.onnx` 21,420,254 B; `model.safetensors` 18,201,580 B; config `frontend: "tiny-urdu"`, `max_tokens: 512` | The app already ships a 443,402-parameter Urdu-script voice at 1.6 MB that speaks the OCR output directly. This one wants Roman Urdu and a different frontend for 13× the download, so it is documented as a candidate, not added as a second Urdu pipeline. |
| **sanoTTS** (`Ampixa/sanoTTS`) | 28 voices, 15 languages, 0.5M–2.3M params | Runtime 3,831,930 B; heartnano 345,232 B / 294,279 params; heart 9,137,920 B / 2,272,145 params | **Integrated.** This is the engine behind the studio. |

Live verification (`https://alexander-alex-roy.github.io/unfold/`, headless Chromium, 2 cores, no
WebGPU): cold load → `crossOriginIsolated=true` after the service-worker reload; heartnano
synthesized **79,616 samples at 24 kHz (3.32 s)** in **157 ms** of wasm (RTF 0.047) after a 2.36 s
first install that fetched the 3.8 MB runtime and the 345,232 B voice; warm repeat **58,368 samples in
75 ms**. Cache after the run: `unfold-tts` 3 files / 338 KB (meta + both blobs), shell 91 KB compressed.

## V.7 Phase 4 — workspace, assistant, language routing

Same machine for every number (2 cores, 8 GB, no WebGPU, headless Chromium 158). Measured from the
live page with `performance.now()` around the real exported functions, not from estimates.

| Operation | Scale | Time | Notes |
| --- | --- | --- | --- |
| `saveDocument` | 1 doc, 235 words | ~5 ms | FNV-1a content hash, markdown derived once, IndexedDB `put` |
| `saveDocument` | 50 docs | 259 ms | 5.2 ms/doc including the text store write |
| `listDocuments({query})` | 50 docs | 5.2 ms | linear scan of stored markdown, multi-word AND |
| `listDocuments({collection})` | 50 docs | 4.9 ms | index on `collection` |
| `exportBundle` | 50 docs | ~1 ms | 36 KB JSON (text only; weights stay in Cache API) |
| `importBundle` | 50 docs | ~2 ms | validated per entry, 500-doc cap |
| `summarize` | 173 words, 3 sentences out | 0.4 ms | TF + position + heading + Jaccard |
| `answer` (retrieval) | 173 words | <1 ms | IDF scoring over the page's own sentences |
| `entities` | 1,400 words | 2.0 ms | regex + capitalisation; no model |
| `classify` | 1,400 words | <0.2 ms | keyword scoring, 10 types |

Heap during the 50-document run: **3.2 → 4.0 MB** (+0.8 MB for 50 short documents including their
doc cards). The library stores text, not weight blobs; no second copy of a parsed page is kept beyond
the current one plus its lazy Markdown/JSON.

**Bundle cost** (raw / gzip): `langid.js` 9,674 B / 3,740 B, `assistant.js` 14,727 B / 5,535 B,
`library.js` 13,123 B / 4,179 B, `workspace.js` 21,881 B / 6,735 B. Shell precache grows by ~20 KB
gzipped; that is the whole feature set (library, assistant, language ID, dialogs, styles).

**Mobile layout, measured at 390 × 844 CSS px** (headless Chromium with `set viewport`):
`documentElement.scrollWidth` = 390 = viewport → no horizontal scroll; topbar wraps to two rows at
≤600 px, icon buttons become 40 × 40 px, storage label collapses below 430 px; every interactive
control inside the reading sheet is **40 px** tall and inputs are 16 px (no iOS zoom). The sheet itself
is `min(560px, 100vw − 32px)` with `100dvh` and safe-area padding.

**Mixed-language routing, measured:** a two-sentence page (`Hello there.` + `یہ اردو ہے۔`) with an
English voice selected produced two states — sentence 0 `heartnano`/`sanotts`, sentence 1
`urdu-nano`/`urdu-nano` — i.e. the Latin run never reaches the Urdu phonemizer and the Urdu run never
reaches the English one. Routing costs one `detectLanguage` call per sentence: 0.1–0.3 ms for a
normal sentence.

**Resume:** reopened a 4-sentence document saved at sentence 3 → the reader highlighted the matching
block, reported "resume at sentence 3", and playback started at sentence 3 (`reader.run.index = 3`),
so the saved position is a real index, not a scroll guess.

### Remaining bottlenecks after Phase 4

- Library search is linear over stored markdown. Hundreds of documents are fine (5 ms at 50); a
  thousands-of-pages library would want an inverted index, which is deliberately not built yet.
- The assistant is extractive by design. Any abstractive rewrite or translation needs a model Unfold
  does not ship; saying so is cheaper and more honest than a cloud call.
- `navigator.storage.persist()` reduces eviction but does not guarantee it; export the bundle if a
  library matters.
- Camera capture is a file input with `capture="environment"`. It opens the phone camera without
  permissions plumbing, but it cannot preview or crop before OCR — one photo per tap.

## V.8 Phase 4 — speech quality, rate, and the silent-play bug

The report was “sanoTTS sounds robotic and some options do not work”. Three separate causes, all
measured here on 2 cores / 8 GB / no WebGPU, headless Chromium 158, voice weights from the Cache API.

**1. The default voice was the robot.** `recommendVoice()` picked the smallest voice that fit, which
is `heartnano` everywhere — 294K parameters, int8, 345 KB. It is 20× smaller than `heart` (2.27M, f32,
9.1 MB) and it sounds it: 36% of its energy sits in 100–200 Hz (muddy, boomy formants) against 23.5%
for `heart`, which is within a point of the Piper `amy` voice. The default is now `heart` on any
device reporting 4 GB or more; `heartnano` stays for a genuinely tight phone. Both voices carry a
measured quality label in the picker and the studio (“fastest · most robotic” vs “f32 · fuller, ~6×
real time”), and the studio has a **Use the least robotic voice** button that ranks full-precision
voices above int8 whatever their parameter count.

**2. The output was quiet and the joins clicked.** The nano voices leave roughly −8 dB of headroom
(measured peak 0.40 of full scale), which reads as muffled and makes the int8 buzz more audible.

| | before | after |
| --- | --- | --- |
| peak sample, heart, 3 sentences | 0.40 | **0.92** (−0.7 dBFS) |
| chunk edge at a join | first/last sample non-zero (step) | 6 ms raised-cosine fade → 0.0000 |
| pause after “.” / “,” | fixed | 90 / 45 ms, from the chunk's own punctuation |
| sentences per chunk | 1 (26 chunks for the demo page) | grouped, max 240 chars (13 chunks) |
| first chunk | one sentence | ≤90 chars, so time-to-first-audio stays short |

Chunking is prosodic, not cosmetic: `sentencesOf()` still respects `.!?۔؟`, then `chunksOf()` groups
short sentences so intonation is not reset at every full stop, keeping a short first chunk for TTFA.
Every chunk is faded and levelled to the same peak, so a streamed page sounds like one voice rather
than several.

**3. “Some options do not work” was mostly a suspended AudioContext.** `speak()` created/resumed the
context only after awaiting a voice download, which spends Safari's user-activation window; playback
then scheduled into a frozen clock, reported `playing: true`, and stayed silent forever. The click
handler now resumes the context synchronously before any `await`, `speak()` waits up to 1.5 s for
`running` and otherwise arms a one-shot pointer/key gesture and says “Audio needs one tap on the
page” instead of pretending to play. Measured: context state `suspended` → warning, first tap →
`running` + `resumed` state.

**Rate is now a real option**, next to the voice picker and persisted in `unfold.rate.v1`:
0.85× / 1× / 1.15× / 1.3×. Piperlite voices apply it natively (duration changes, pitch does not); the
nano voices apply it as playback rate and the picker says pitch shifts. Changing it mid-page
re-synthesizes from the current chunk (`restartAt` with the new rate), and WAV export resamples
offline so the file lasts what the page lasts (and now includes the same punctuation gaps).

Verified with the real functions in the page, not stubs:

| check | result |
| --- | --- |
| heart 3 sentences, rate 1 | 7.24 s PCM, 3 chunks, peak 0.92 |
| same at rate 1.3 | 5.59 s (0.77×, i.e. 1/1.3), peak 0.92 |
| amy 3 sentences, rate 1 → 1.3 | 3.73 s → 2.98 s |
| WAV export at 1.3 | 44-byte header + 24 kHz mono, duration matches streamed |
| the 3 tabs / studio buttons | Models 7, Voices 32, Custom 5, Bench 3 controls render, 0 errors |
| best-voice | selects `heart` on an 8 GB device, status names its precision |
| playback controls | play → pause (`ctx.suspended`) → resume → next → prev → stop, resume index kept |

Remaining honest limits: the nano voices have no duration knob, so their rate shifts pitch; `heart`
costs 9.1 MB on first use where `heartnano` costs 345 KB; and int8 is still the right choice on a
phone with 2 GB.

## V.9 Phase 4 — OCR model cache, heart-nano DSP, English normalisation

**“I have to keep downloading the OCR model.”** It was never in a Cache API bucket: after a LiteParse
run, `caches.keys()` held only the app shell and a TTS bucket. transformers.js caches model files
under a URL that Hugging Face answers with a redirect, and whether that is storable differs by
browser — the old code relied on it and lost. Both model workers now install `js/model-cache.js`,
which owns a bucket (`unfold-models`) keyed by the URL the engine requested:

| | before | after |
| --- | --- | --- |
| `unfold-models` after one LiteParse run | absent | **12 files, 13 MB** (model + wasm + layout) |
| second run | ~18 s of downloads again | **7.0 s total**, no model fetch (wasm compile only) |
| storage pill after a run | “Model not downloaded” | updated from the real cache |
| Range / resumable requests | — | still network, never cached as if whole |

`tf.env.useBrowserCache` is now `false` so the 385 MB Docling build is stored once, not twice.

One quirk mattered: Hugging Face sometimes sends `content-length: 0` with a streamed body, and a cached
response is already decoded, so the stored length and encoding no longer describe it. Keeping either
made the loader wait for bytes it thought were missing (the page sat on “Downloading OCR models…”);
cached entries are now stored with `content-length` and `content-encoding` removed and the true body
length, and a reloaded LiteParse run completes in 7.0 s with the models read from `unfold-models`.

**A better English voice.** `heartnano-dsp` (sanotts 0.5.7 heart-nano) is 104,215 parameters,
**75,504 B front + 188,936 B DSP decoder = 264 KB**, distilled from Kokoro-82M `af_heart`. Its runtime
(`heartnano_dsp.js`, 32,569 B) is a plain-JS port with a harmonic-plus-noise decoder, so it needs no
wasm. Synthesising the model card's own first sentence with our pipeline produced **8.61 s of 24 kHz
audio against the official sample's 8.36 s** — 3% apart, same pitch (f0 median 178 Hz on both). It is
now the recommended default on every device that fits it (264 KB fits everywhere).

**Why someone's own text sounded worse than the demo.** sanoTTS hands the raw string to eSpeak NG.
On prose that is fine; on a document it reads `$1,234.50`, `7:05pm`, `2026-11-25`, `e.g.`, `3km`,
URLs and emails literally. `js/tts/en-normalize.js` expands those before phonemization:

```
'Q3 2026 revenue: €48.2 million, up 11.4%; see p. 12 & annex B.'
→ 'Q3 2026 revenue: forty-eight point two million euros, up eleven point four percent; see p. 12 and annex B.'
'It cost $1,234.50, or ₹3.5 lakh.'
→ 'It cost one thousand two hundred and thirty-four dollars and fifty cents, or three point five lakh rupees.'
'The 1st, 22nd, 103rd.'
→ 'The first, twenty-second, one hundred and third.'
```

**Two more sound fixes from the same comparison.** Chunks are now whole sentences, not cut at 90/240
characters mid-phrase — every chunk gets sentence-final intonation from the model, so a mid-sentence
cut is audible. And the level trim moved from “peak −0.7 dBFS” (a +11 dB lift on nano voices) to a
−24 dBFS RMS target with a +2.9 dB cap and a soft knee, which keeps int8 quantization noise where the
model put it instead of lifting it into the formant band. Measured on the DSP voice: peak 0.73,
RMS 0.089 for a normal sentence, against the reference voices at 0.05–0.08 RMS.

## V.10 Phase 4 — male voice, character, and the rest of the UX pass

**“Every voice is female.”** Correct, and not a selector bug: all four English voices in the sanoTTS
family (`heart`, `heartnano`, `hfc`, `kristin`) plus `amy` are female teachers. The catalog does have
male voices in other languages — `kareem` (Arabic), `thorsten` (German), `davefx` (Spanish), `cadu`
(Portuguese), `mihai` (Romanian), `siwis` (French) — and they are now labelled in the table with a
**Male / Female** filter; picking Male with English selected says “no English male neural voice in this
family” instead of leaving an empty list.

For an English male reading the honest option inside one 3.8 MB runtime is a pitch shift, so **Voice
character** was added: `deep` (0.9×) resamples the chunk down and multiplies the duration knob by the
same factor, so pitch drops and the rate is unchanged. Measured on `heartnano-dsp`, 3 sentences:
`natural` 8.61 s / f0 178 Hz, `deep` 8.61 s / f0 160 Hz — 10% lower, same length, no new download.
`bright` (1.08×) goes the other way. It is labelled as a DSP shift, not a different speaker, because
that is what it is: it cannot add a male formant structure the model does not have. Adding a real
English male voice means another model family (Kokoro's `am_michael`, or a Piper `ryan` build), not a
knob; that is the next integration, not this one.

**The rest of the pass.** The two new selects are 40 px tall and wrap with the others at 390 px
(measured `scrollWidth === innerWidth` at 390 / 768 / 1280, no element crossing the right edge, no
control under 24 px); `Male/Female/All` chips join the language chips in the studio; the level trim
stays at −24 dBFS RMS so the int8 voices do not buzz; and the listening bar still reports first-audio
time and RTF so “sounds bad” can be checked against a number.

## V.11 Phase 4 — stop-start speech

**“The TTS stops abruptly and then starts again.”** It did, and the cause was in our chunk joins, not
the models. Each chunk is synthesized independently, and the nano and piperlite runtimes render a
trailing silence at the end of every utterance — measured on `heartnano-dsp`, a 9.7 s streamed page
carried silences at 0.74–0.96 s, 2.57 s, 6.13 s and 8.43–8.95 s, i.e. **about 0.5 s of dead air per
chunk** on top of the 90 ms punctuation pause we inserted ourselves. A 13-chunk page therefore had
~6.5 s of silence sprinkled inside it: heard as speech stopping, then starting again.

| | before | after |
| --- | --- | --- |
| trailing silence per chunk, `heartnano-dsp` | ~0.5 s (model) + 0.09 s (ours) | trimmed to 40 ms, plus the punctuation pause |
| leading silence per chunk | ~0.3 s | trimmed to 25 ms |
| chunk edge fade | 6 ms | 3 ms |
| chunk count, demo page | 13 | 13 (whole sentences, V.9) |
| total dead air, demo page | ~6.5 s | ~0.7 s |

`trimSilence()` in `js/speak.js` finds the first and last sample above −48 dBFS (−0.004) and keeps a
25 ms lead and 40 ms tail so plosives and fricatives are not clipped; `faded()` then applies the gain
trim and the short edge fade to the trimmed body. This runs on the streamed path and on WAV export, so
the file matches what was heard.

**Slow voices still pause, physically.** A voice measured slower than real time cannot fill a stream:
chunk N+1 is synthesized while N plays, and when that takes longer than N's audio the page runs dry.
`synthesize()` now reads the recorded RTF for the chosen voice and, above 0.7×, says so in the status
line by name (“heart synthesizes at 2.3× real time on this device — sentences will pause between
chunks; heartnano-dsp is 0.08×”) instead of leaving the gap unexplained. The default is
`heartnano-dsp` at RTF 0.07, and the studio's **Use the least robotic voice** picks by measured
character, not by size.

**What this does not fix.** Urdu's neural voice is 443,402 parameters: trimming silence makes it
continuous, not natural. The honest fix for “Urdu sounds bad” is a bigger Urdu model, which is a new
family, not a knob. The English male voice has the same shape: a real `am_michael`/Piper `ryan`
family is the next integration; the `deep` character is a pitch shift.
