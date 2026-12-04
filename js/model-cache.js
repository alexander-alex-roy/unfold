/* Persistent cache for OCR model weights.
 *
 * The OCR engines fetch their own files: transformers.js for Granite Docling,
 * liteparse's OcriaNano for the 54 MB LiteParse stack. transformers.js caches
 * in `transformers-cache` when `env.useBrowserCache` is true, but Hugging Face
 * answers with a redirect to a CDN host, and whether a redirected response can
 * be stored under the original URL is exactly the kind of thing that differs by
 * browser and by response headers — the reported symptom was the 54 MB OCR
 * model downloading again on every run, which is what a cache miss looks like.
 *
 * So we own it: one Cache API bucket (`unfold-models`), keyed by the URL the
 * engine asked for, cached after the first successful whole response, and
 * served from the cache on every later run. Only model artifacts are touched
 * (onnx/bin/wasm/npz/safetensors and their json/text sidecars) on model hosts;
 * runtime code stays network-first so a deploy is not pinned forever, and
 * Range requests go straight to the network so resumable downloads still work.
 */

const MODEL_HOSTS = /(^|\.)(huggingface\.co|hf\.co|cdn-lfs\.huggingface\.co|cdn-lfs\.hf\.co|jsdelivr\.net)$/;
const MODEL_FILES = /\.(onnx|bin|wasm|npz|safetensors|spm|model|txt|json)$/i;

export const MODEL_CACHE = 'unfold-models';

function absolute(url) {
  try { return new URL(url, self.location.href); } catch { return null; }
}

function cacheable(input, init) {
  const raw = typeof input === 'string' ? input : input?.url;
  if (!raw) return false;
  const u = absolute(raw);
  if (!u || !/^https?:$/.test(u.protocol)) return false;
  if (!MODEL_HOSTS.test(u.hostname)) return false;
  if (!MODEL_FILES.test(u.pathname)) return false;
  // Code is not a model: keep .js/.mjs on the network so updates land.
  if (/\.m?js$/i.test(u.pathname)) return false;
  const method = init?.method || (typeof input === 'object' ? input.method : 'GET') || 'GET';
  if (method !== 'GET') return false;
  if (init?.headers && new Headers(init.headers).has('range')) return false;
  if (typeof input === 'object' && input.headers?.has?.('range')) return false;
  return true;
}

let installed = false;
const stats = { hits: 0, misses: 0 };

/** Cache hits and misses since this worker started (0/0: nothing asked yet). */
export function modelCacheStats() {
  return { ...stats };
}

/** Patch `self.fetch` in this worker once. Returns the wrapper. */
export function installModelCache(cacheName = MODEL_CACHE) {
  if (installed) return self.fetch;
  installed = true;
  const real = self.fetch.bind(self);
  const inflight = new Map();

  self.fetch = async function cachedFetch(input, init) {
    if (!cacheable(input, init)) return real(input, init);
    const url = typeof input === 'string' ? input : input.url;
    let cache = null;
    try { cache = await caches.open(cacheName); } catch { /* private mode */ }

    if (cache) {
      try {
        const hit = await cache.match(url, { ignoreSearch: true });
        if (hit) { stats.hits++; return hit; }
      } catch { /* a broken entry is just a miss */ }
    }

    // Two engines both asking for the same file share one download.
    let pending = inflight.get(url);
    if (!pending) {
      stats.misses++;
      pending = real(input, init).then(async (res) => {
        if (cache && res.ok && res.status === 200 && !res.headers.has('content-range')) {
          // Hugging Face sometimes answers with `content-length: 0` on a
          // streamed body, and a cached response is decoded, so the original
          // length/encoding no longer describe it. Keeping either makes a
          // loader that trusts the header see an empty file and stall.
          try {
            const copy = res.clone();
            const headers = new Headers(copy.headers);
            headers.delete('content-length');
            headers.delete('content-encoding');
            await cache.put(url, new Response(copy.body, { status: 200, statusText: 'OK', headers }));
          } catch { /* quota or opaque */ }
        }
        return res;
      }).finally(() => inflight.delete(url));
      inflight.set(url, pending);
    }
    return pending;
  };
  return self.fetch;
}

/** Bytes and file count held by a model cache, for the storage pill. */
export async function modelCacheInfo(cacheName = MODEL_CACHE) {
  let files = 0;
  let bytes = 0;
  try {
    if (typeof caches === 'undefined' || !(await caches.has(cacheName))) return { files, bytes };
    const cache = await caches.open(cacheName);
    const keys = await cache.keys();
    files = keys.length;
    for (const req of keys) {
      const res = await cache.match(req, { ignoreSearch: true });
      const len = Number(res?.headers.get('content-length')) || 0;
      if (len) bytes += len;
      else if (res) bytes += (await res.clone().arrayBuffer()).byteLength;
    }
  } catch { /* private mode */ }
  return { files, bytes };
}

export async function clearModelCache(cacheName = MODEL_CACHE) {
  try {
    if (typeof caches !== 'undefined' && (await caches.has(cacheName))) await caches.delete(cacheName);
    return true;
  } catch { return false; }
}
