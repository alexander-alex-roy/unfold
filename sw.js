/* One worker does two jobs, because only one can own a scope:
     1. add COOP/COEP/CORP to same-origin responses, so the page is
        crossOriginIsolated and SharedArrayBuffer exists (WASM threads);
     2. cache the app shell so the demo works offline.
   Static hosts like GitHub Pages cannot set headers, so this is the only way
   to keep multi-threaded inference there.

   What is precached is deliberately small: the HTML, CSS and the JavaScript
   module graph — 150 KB or so. Model weights and the 5 MB of TTS/OCR
   runtimes are NOT fetched at install. A visitor who only wants OCR should
   not pay for the Urdu voice, and a phone on a data plan should not be made
   to download five megabytes before the first paint. Those files are cached
   the first time something actually asks for them (the fetch handler below),
   and transformers.js/our own voice cache keep weights in their own buckets. */

const SHELL = 'unfold-v19';
const SHELL_ASSETS = [
  './',
  './index.html',
  './css/app.css',
  './js/app.js',
  './js/doclang.js',
  './js/engines.js',
  './js/worker.js',
  './js/liteparse-worker.js',
  './js/ocr-urdu-worker.js',
  './js/speak.js',
  './js/tts-urdu.js',
  './js/tts-worker.js',
  './js/sanotts-worker.js',
  './js/model-cache.js',
  './js/tts/en-normalize.js',
  './tts/sanotts/heartnano_dsp.js',
  './js/studio.js',
  './js/workspace.js',
  './js/library.js',
  './js/assistant.js',
  './js/langid.js',
  './js/tts/catalog.js',
  './js/tts/store.js',
  './js/tts/models.js',
  './js/tts/engine.js',
  './js/tts/custom.js',
  './js/tts/bench.js',
  './js/tts/perf.js',
  './manifest.webmanifest',
  './models.html',
  './offline.html',
  './assets/icon.svg',
  './assets/icon-192.png',
  './assets/icon-512.png',
  './assets/maskable-512.png',
  './assets/apple-touch-icon.png',
];

/* Buckets this worker must never delete: transformers.js keeps its own, and
   the voice studio keeps downloaded weights in `unfold-tts`. */
const KEEP = new Set([SHELL, 'transformers-cache', 'unfold-models', 'unfold-tts']);

const isolated = (res) => {
  // opaque and redirected responses cannot be re-wrapped with new headers
  if (!res || res.status === 0 || res.type === 'opaque' || res.redirected) return res;
  const headers = new Headers(res.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
};

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(SHELL)
      .then((c) => c.addAll(SHELL_ASSETS))
      .catch(() => {})            // a missing asset must not block activation
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => !KEEP.has(k)).map((k) => caches.delete(k)),
      ))
      .then(() => self.clients.claim()),
  );
});

/* The page asks for an immediate update when it shows the "newer Unfold"
   notice. Old tabs are not killed: nothing is claimed here, the reload is the
   user's click. */
self.addEventListener('message', (e) => {
  if (e.data?.type === 'skip-waiting') self.skipWaiting();
  if (e.data?.type === 'version') e.source?.postMessage({ type: 'version', shell: SHELL, files: SHELL_ASSETS.length });
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);

  // cross-origin (CDN modules, model weights) is left alone: those are CORS
  // fetches that COEP already permits, and proxying 385 MB through a worker
  // would only add latency and break range requests.
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  // a cache-only request cannot be satisfied by a network-first path
  if (req.cache === 'only-if-cached' && req.mode !== 'same-origin') return;
  // Range requests (resumable voice downloads) must reach the server.
  if (req.headers.has('range')) return;

  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok && res.type === 'basic') {
            const copy = res.clone();
            // Key by the real path: caching /models.html under ./index.html
            // used to make every later navigation serve the wrong page.
            caches.open(SHELL).then((c) => c.put(req, copy)).catch(() => {});
          }
          return isolated(res);
        })
        .catch(async () => {
          const hit = await caches.match(req);
          if (hit) return isolated(hit);
          return (await caches.match('./index.html')) || (await caches.match('./offline.html')) || Response.error();
        }),
    );
    return;
  }

  // Code is network-first: a deploy lands on the next load, not the one after.
  // Weights and samples are cache-first: they never change under a URL, and a
  // phone on one bar should not re-download a 9 MB voice to say it is current.
  const code = /\.(?:js|mjs|css|html|webmanifest)$/.test(url.pathname) || url.pathname === '/';
  const store = (res) => {
    if (res.ok && res.type === 'basic') {
      caches.open(SHELL).then((c) => c.put(req, res.clone())).catch(() => {});
    }
    return res;
  };

  if (code) {
    e.respondWith(
      fetch(req)
        .then((res) => isolated(store(res)))
        .catch(() => caches.match(req).then((hit) => hit ? isolated(hit) : Response.error())),
    );
    return;
  }

  e.respondWith(
    caches.match(req).then((hit) => {
      if (hit) return isolated(hit);
      return fetch(req)
        .then((res) => (url.pathname.endsWith('.png') ? res : isolated(store(res))))
        .catch(() => Response.error());
    }),
  );
});
