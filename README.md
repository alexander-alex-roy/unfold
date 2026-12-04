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
actually got. Playback is streamed sentence by sentence: the first sentence starts while the next is
still being synthesized, pause suspends the audio clock, and a 20-minute page never holds 20 minutes
of PCM.

- **English and 14 other languages** — the [sanoTTS](https://github.com/Ampixa/sanoTTS) WebAssembly
  runtime: 28 voices from 510K to 2.27M parameters, 337 KB to 9.1 MB of weights each, fetched per
  voice on first use and kept in the Cache API. The runtime itself is ~3.8 MB once (eSpeak NG
  phonemizer included). The default is **heart-nano DSP** (`heartnano-dsp`, 104,215 params, 264 KB,
  int8 front end + harmonic-plus-noise decoder, distilled from Kokoro-82M `af_heart`), which measures
  within 3% of the official reference sample for the same sentence. `heart` (2.27M f32, 9.1 MB) is the
  fuller fallback; `heartnano` is 294K int8 and is the most robotic of the three. The studio labels
  each voice with its measured character and has a **Use the least robotic voice** button.
- **Urdu** — a 443,402-parameter neural voice (Nano Urdu TTS), ~1.6 MB of WASM plus weights, running
  on the CPU at RTF ≈ 0.07. It speaks Urdu script only, so English text routes elsewhere.
- **System voice** — the Web Speech API. Zero download, offline where the platform provides local
  voices. The fallback when no neural voice fits.

**Speed** — the rate picker next to the voice select (0.85×, 1×, 1.15×, 1.3×) is remembered and
applies mid-page: piperlite voices change duration natively (length-scale, no pitch shift), the nano
voices use the source's playback rate and shift pitch slightly, which the picker says. WAV export
uses the same rate (resampled offline).

**English text** — before phonemization, `js/tts/en-normalize.js` expands what a phonemizer reads
literally: `$1,234.50` → "one thousand two hundred and thirty-four dollars and fifty cents",
`7:05pm` → "seven oh five P M", `2026-11-25` → "November 25, 2026", `e.g.` → "for example",
`48.2%` → "forty-eight point two percent", `3km` → "3 kilometres", links and emails spoken as words.
The page text is never changed; only what the voice is handed.

**OCR models are downloaded once** — both workers install `js/model-cache.js`, which caches every
model artifact (onnx/bin/wasm/npz) from Hugging Face and jsDelivr in the `unfold-models` Cache API
bucket, keyed by the URL the engine asked for. Range requests still go to the network, code stays
network-first, and the storage pill counts these files. The 54 MB LiteParse stack and the 385 MB
Docling build now load from disk on every run after the first.

**No dead air** — each chunk's model-rendered trailing silence (~0.5 s per chunk, measured) is trimmed
to a 25 ms lead and 40 ms tail before the punctuation pause is added, so a streamed page does not
sound like it stops and starts between sentences; the same trim runs on WAV export. A voice measured
slower than real time (RTF > 0.7) is named in the status line with the gap it will cause.

**Chunking** — sentences are grouped into prosodic chunks: a short first chunk (≤90 chars) so speech
starts in a few hundred ms, then up to 240 chars per chunk so intonation is not reset at every full
stop. Every chunk gets a 6 ms raised-cosine edge fade and is scaled to a −0.7 dB peak, then followed
by a pause taken from its final punctuation (45 ms after a comma, 90–120 ms after a full stop), so
joins do not click and the output is not muffled.

**Voice character** — the third picker (`deep` / `natural` / `bright`) is a real DSP shift, not a
different speaker: `deep` resamples the chunk down to 0.9× and gives the duration knob the lost length
back, so pitch drops while the rate stays where it was set. piperlite and nano voices both honour it;
`heart` has no duration knob, so there it also slows slightly and the tooltip says so. Persisted in
`unfold.pitch.v1` and applied to WAV export too.

**Voice studio** (sliders button next to the voice pickers) manages models, voices, downloads and
custom packs. The voices table takes a **Male / Female** filter and labels the measured gender of each
voice: `kareem` (Arabic), `thorsten` (German), `davefx` (Spanish), `cadu` (Portuguese), `mihai`
(Romanian) and `siwis` (French) are male. The English sanoTTS voices are all female — there is no
English male neural voice in this family — so for an English male reading use **Voice character:
deep**; the studio says so rather than pretending one of the four names is a man. It shows measured sizes, parameter counts, per-precision estimates (FP32/FP16/INT8/INT4
derived from the checkpoint shapes), the license and source for each model, what is installed versus
remote, the device tier and its limits, and a benchmark tab.

Custom voices: import a sanoTTS/piperlite voice pack (`meta.json` + front and decoder blobs) from local
files or a URL. Every declared size and `sha256` is re-checked before the pack is accepted, and a bad
pack is rejected with the reason. A voice that needs conversion is not silently faked: an ONNX file is
inspected (opset, initializers, parameter count, inputs/outputs) and saved as metadata with the
pipeline it would need. Models that clone voices (pocket-tts, KittenTTS 2) are not browser-ready here,
so the app says so instead of offering a fake clone button.

Urdu is CC BY-NC 4.0 (non-commercial); eSpeak NG and the sanoTTS runtime/voices are GPLv3. See
`LICENSES.md`.

## Library and reading assistant

Every parse is saved to a local library: text, Markdown, language, engine, word count, reading time,
metadata, bookmarks, notes and the last spoken sentence. IndexedDB (`unfold-library`, ~4 KB for a
one-page sample), content-addressed with FNV-1a so re-parsing the same page updates instead of
duplicating. Weights stay in the Cache API; the database only holds text.

- Search across extracted text, filter by collection, rename, move, duplicate, delete, and export or
  import the whole library as one `unfold.library` v1 JSON file. Import is validated and tolerant
  per entry (500 docs max); nothing is sent anywhere.
- Open a document from the library and it resumes where the voice stopped, with the block highlighted.
  `☆ Bookmark` during playback saves the sentence; bookmarks are listed under each document card.
- `?doc=<id>`, `?text=…&title=…`, `file_handlers` for images/PDFs/text, and a `share_target` for GET
  shares. Opening a file from the OS or sharing text opens the same reader offline.

The assistant is **extractive and local**, in `js/assistant.js`: it sees the DocLang blocks, not pixels.

| Tab | What it does | How |
| --- | --- | --- |
| Summary | 2–5 of the page's own sentences | TF scoring, early-position and heading boosts, Jaccard dedupe → coverage |
| Key points | terse bullets | sentence score, connectives stripped, parentheticals dropped |
| Outline | heading tree with level recovered from box size/kind | DocTags |
| Entities | dates, money, numbers, URLs, emails, names | regex + capitalisation heuristics |
| Definitions | "X is/means/refers to" | explicit patterns only, never invented |
| Study notes | vocabulary with context, definitions, entities, outline, summary | frequency + context |
| Classify | invoice, receipt, form, letter, research paper, report, slides, notes, document | keyword scoring |

The **Ask** box is retrieval, not generation: it scores sentences by IDF over query terms, returns
the best one with a confidence and quotes it, and says *"I could not find an answer"* with a reason
when nothing supports one — a retrieval system that always answers is a liar. Summaries and answers
are labelled extractive in the UI. The "adapt" path (abstractive rewrite) is the only one that would
need a model, and Unfold does not ship one; the panel says so rather than silently calling a cloud API.

## Languages, script and speech routing

`js/langid.js` identifies the language offline from script and stop-words, and never by first match:
Urdu-only letters (ٹ ڈ ڑ ں ے ھ ۂ ۓ), Arabic-only (ي ك ة ى), Persian-only (پ چ ژ گ), plus Urdu, Arabic,
Persian and English function-word sets and a Roman-Urdu word list. It returns
`{lang, script, confidence, evidence, mixed}` — for mixed pages, script is `mixed` and the page keeps a
LTR layout, while sentences are routed individually.

With **Mixed-language voices** on (default), each spoken sentence is detected separately: Arabic-script
runs go to the Urdu voice, Latin runs to the selected voice. A page that is English with one Urdu
paragraph is read correctly instead of being fed to the wrong phonemizer. Urdu-only pages set
`dir="rtl"` and right-align the document (CSS `.pane.paper[dir="rtl"]`), with table alignment and list
indent corrected.

The pronunciation dictionary (`unfold.pronounce.v1`, in the Reading sheet) applies whole-word
substitutions after parsing and before the phonemizer, so "Unfold" can be heard as "un fold" without
touching the text. Custom words are matched as whole words only, case-insensitively.

## Accessibility and reading settings

Reading sheet: type size (13–22 px), line height (1.3–2.2), letter spacing, column width, focus mode
(dims everything except the spoken block), dyslexia-friendly spacing (wider words/letters, larger
leading, spacing fonts), and high contrast (light and dark overrides). Choices persist in
`unfold.reading.v1` and are applied before the first paint of the text.

Keyboard: `Space` play/pause, `←`/`→` previous/next sentence, `Esc` stop, `?` sheet of shortcuts,
`L` library, `A` assistant. Blocks are reachable with `Tab` and speakable with `Enter` (they are
buttons). Dialogs are `<dialog>` with `aria-labelledby`, the listen status is `aria-live="polite"`,
touch targets are 40–44 px on phones, inputs are 16 px on mobile so iOS does not zoom, and dialogs use
`100dvh` with safe-area padding. `prefers-reduced-motion` is respected. Camera capture is a separate
`capture="environment"` input with a visible "Scan with camera" button, so a phone opens the camera and
a desktop opens the file picker — progressive enhancement, not a fake button.

## Privacy

OCR, TTS, the library, the assistant and language detection run in the tab. The network is used only to
fetch engine/voice weights the first time you use them (Cache API, sha256-checked) and — only if you
pick the endpoint engine — to POST a page to the URL you configured yourself. The endpoint path is
labelled as external in the engine picker and in the studio. `Clear cache` in the studio removes weights;
deleting documents is per document or `Clear library`, both local. `navigator.storage.persist()` is
requested so the browser is less likely to evict the library.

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
js/speak.js             Reader: streaming playback, model/voice routing, pause/resume
js/tts-urdu.js          Urdu text → phonemes (number and abbreviation expansion)
js/tts-worker.js        runs the Urdu voice off the main thread
js/sanotts-worker.js    runs sanoTTS voices; keeps weights until unloaded
js/studio.js            voice studio: models, voices, imports, benchmark
js/tts/catalog.js       measured model/voice catalogue (sizes, params, licenses)
js/tts/store.js         Cache API weights: dedupe, resume, sha256, quota
js/tts/models.js        device probe, performance tiers, recommendations
js/tts/engine.js        sanoTTS engine, LRU ceiling, unload
js/tts/custom.js        voice-pack validation, IndexedDB, ONNX inspection
js/tts/bench.js         benchmark and stress harness
js/tts/perf.js          measured RTF per voice, kept across reloads
js/langid.js            offline script/language ID, mixed-page segmentation, pronunciation
js/assistant.js         extractive summary, outline, entities, definitions, retrieval Q&A, classify
js/library.js           IndexedDB documents, bookmarks, notes, search, export/import
js/workspace.js         library, assistant and reading-settings dialogs
tts/                    espeak-ng + Nano Urdu voice, WASM
tts/sanotts/            sanoTTS runtime (G2P + piperlite + nano), WASM
samples/                demo pages, a reference DocLang
bench.html              OCR benchmark harness (see PERFORMANCE.md)
bench-tts.html          voice benchmark + seven stress tests
models.html             crawlable specs: engines, 28 voices, sizes, licenses
offline.html            offline fallback for the service worker
404.html                GitHub Pages not-found page
robots.txt, sitemap.xml search-engine entry points
tools/serve.py          dev server with COOP/COEP
```

No build step, no bundler, no runtime framework. `transformers.js` (~1 MB) is imported **inside the
worker** and only when the Docling engine is used; `pdf.js` is imported only when a PDF is dropped.
First paint is about 60 KB of HTML/CSS/JS.

## Storage

The first run downloads only the engine you picked: ~54 MB for LiteParse, ~385 MB for Docling 258M,
337 KB–9.1 MB for a sanoTTS voice plus a 3.8 MB runtime shared by all of them, or nothing at all for
the system voice. Weights land in the Cache API (`transformers-cache` for Docling, the LiteParse
cache for OCR, `unfold-tts` for voices), persistent storage is requested via
`navigator.storage.persist()`, and everything is reused offline afterwards. The pill in the header
shows the cached size; clicking it clears the cache.

Downloads are deduped by URL, resumable within the session with `Range`, and verified against the
size and `sha256` in each voice's `meta.json` before use. An interrupted download is never written to
the cache as if it were whole. The studio shows installed versus remote voices, per-voice size, the
remaining storage estimate, and lets you unload a voice from memory without deleting its files.

## Discoverability, sharing and install

- **SEO** — `index.html` and `models.html` carry canonical URLs, one honest
  description each, Open Graph and Twitter metadata pointing at
  `assets/social-card.png`, and JSON-LD: `SoftwareApplication` on the app page,
  `FAQPage` + `BreadcrumbList` on the specs page. `models.html` is the crawlable
  answer to "what actually runs in this thing" — every number there is measured.
  `robots.txt` and `sitemap.xml` name both pages.
- **Social** — `assets/social-card.png` (1200×630) is a hand-composed card, not a
  generated illustration; `og:image:alt` and `twitter:image:alt` describe it.
- **PWA** — the manifest declares 192/512/maskable icons, two screenshots, two
  shortcuts and `standalone` display. `beforeinstallprompt` shows an **Install**
  button in the header; `appinstalled` hides it again. A service-worker update
  surfaces as a small "Reload" toast instead of changing the app under you.
  `offline.html` is the fallback when a navigation cannot be served, and the
  shell's own assets are cached on first use.
- **Mobile** — inputs are 16px under 700px so iOS does not zoom the page,
  touch targets grow to 40–44px on coarse pointers, the run bar sits above the
  bottom switcher with `env(safe-area-inset-bottom)`, and dialogs are capped at
  `100dvh` with their own scroll area.
- **Keyboard** — <kbd>Space</kbd> play/pause, <kbd>←</kbd>/<kbd>→</kbd> previous
  and next sentence, <kbd>Esc</kbd> stop, <kbd>⌘/Ctrl</kbd>+<kbd>Enter</kbd> run.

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
- The assistant is **extractive**: it quotes, ranks and retrieves. It does not rewrite, abstract or
  translate, because no small browser-ready model is good enough to do that honestly offline; the panel
  says which tabs are extractive instead of pretending.
- Mixed-language routing uses script + stop-word detection per sentence. Short fragments ("OK", "2019",
  a single name) inherit the page voice, since there is nothing to detect.
- The library search is a linear scan over stored plain text — 5 ms over 50 documents on a 2-core
  box. No inverted index is built, so a thousands-of-pages library would show it.
- Documents are content-addressed: importing or parsing the same page twice updates the existing
  record instead of creating a duplicate. Use *Duplicate* in the library if you want a second copy.

Apache-2.0. Models: [ibm-granite/granite-docling-v2-500m](https://huggingface.co/ibm-granite/granite-docling-v2-500m),
[granite-docling-258M](https://huggingface.co/ibm-granite/granite-docling-258M),
[LiteParse / OCRia Nano](https://www.npmjs.com/package/@llamaindex/liteparse-wasm).

## Low-end devices

Unfold picks one of four tiers from several cheap signals — cores, `deviceMemory`, pointer
coarseness, WASM SIMD and threads — never from a single API, and never from `deviceMemory` as an
exact RAM figure. The tier sets the synthesis chunk, how much audio may be queued ahead of playback,
and how many voices may be resident (one on phones, two on desktop). A manual override is in the
studio, and it is remembered.

On a 2-core machine with no WebGPU, the measured pipeline is: heartnano (337 KB, int8) at RTF 0.05,
heart (9.1 MB, f32) at 0.16, the Piper f32 voices (amy, kristin, hfc) at 2.3 — slower than real time.
The studio shows each voice's measured RTF on this device, so the honest answer is visible before a
9 MB download rather than after it.

`bench-tts.html` re-runs the benchmark and seven stress tests (repeat synthesis, voice switching,
unload/reload, cancelling a download, worker crash, bad voice key, failed load) on your own hardware.
The numbers behind `PERFORMANCE.md` come from that page.
