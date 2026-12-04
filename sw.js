/* One worker does two jobs, because only one can own a scope:
     1. add COOP/COEP/CORP to same-origin responses, so the page is
        crossOriginIsolated and SharedArrayBuffer exists (WASM threads);
     2. cache the app shell so the demo works offline.
   Static hosts like GitHub Pages cannot set headers, so this is the only way
   to keep multi-threaded inference there. Model weights are not cached here —
   transformers.js keeps them in its own cache and the app manages them. */

const SHELL = 'unfold-v1';
const ASSETS = [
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
  './tts/espeak-ur.js',
  './tts/espeak-ur.wasm',
  './tts/nano.js',
  './tts/nano.wasm',
  './tts/phones.json',
  './samples/index.json',
  './samples/report.png',
  './samples/report.doclang',
  './samples/page1.png',
  './samples/urdu.png',
  './manifest.webmanifest',
  './assets/icon.svg',
];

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
      .then((c) => c.addAll(ASSETS))
      .catch(() => {})            // a missing asset must not block activation
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k !== SHELL && k !== 'transformers-cache').map((k) => caches.delete(k)),
      ))
      .then(() => self.clients.claim()),
  );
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

  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(SHELL).then((c) => c.put('./index.html', copy)).catch(() => {});
          return isolated(res);
        })
        .catch(() => caches.match('./index.html').then((hit) => hit || Response.error())),
    );
    return;
  }

  e.respondWith(
    caches.match(req).then((hit) => {
      const net = fetch(req)
        .then((res) => {
          if (res.ok && res.type === 'basic') {
            const copy = res.clone();
            caches.open(SHELL).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => hit || Response.error());
      return hit ? isolated(hit) : net.then(isolated);
    }),
  );
});
