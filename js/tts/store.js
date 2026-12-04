/* Where voice weights live on this device.
 *
 * One Cache API bucket (`unfold-tts`) holds only model weights — the app shell
 * is the service worker's business, and transformers.js keeps its own cache.
 * Keys are absolute voice URLs, so the same voice fetched from the Hub, from
 * the mirror, or from a custom URL is a different entry and the manager can
 * name which host a voice came from.
 *
 * Four things this file is careful about, because they are what actually bite
 * on a phone:
 *   - concurrent requests for one file share one download (no duplicate MBs);
 *   - a dropped connection resumes with a Range request from the bytes already
 *     received, and falls back to a full fetch if the host ignores Range;
 *   - an interrupted download never ends up in the cache as if it were whole;
 *   - declared size and sha256 are checked before the bytes are trusted.
 */

import { VOICE_BASE, VOICE_MIRROR } from './catalog.js';

export const CACHE = 'unfold-tts';

const open = () => caches.open(CACHE);

/* url -> {promise, subscribers} — one network fetch per file, however many
   callers ask for it. */
const inflight = new Map();
/* url -> {bytes, total} — the received prefix of an interrupted download,
   kept for this session only. A reload starts clean rather than pretending a
   half file is resumable across sessions. */
const partials = new Map();

export function voiceUrl(key, file, base = VOICE_BASE) {
  return (base.endsWith('/') ? base : base + '/') + `voices/${key}/${file}`;
}

export function voiceUrls(voice, base = VOICE_BASE) {
  return {
    meta: voiceUrl(voice.key, 'meta.json', base),
    front: voiceUrl(voice.key, voice.front, base),
    dec: voiceUrl(voice.key, voice.dec, base),
  };
}

async function digestHex(bytes) {
  if (!crypto?.subtle) return null;
  try {
    const d = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch { return null; }
}

/** Read a cached entry, or null. */
export async function readCached(url) {
  try {
    const cache = await open();
    const hit = await cache.match(url, { ignoreSearch: true });
    if (!hit) return null;
    return new Uint8Array(await hit.arrayBuffer());
  } catch {
    return null;
  }
}

export async function hasCached(url) {
  try {
    const cache = await open();
    return !!(await cache.match(url, { ignoreSearch: true }));
  } catch {
    return false;
  }
}

async function putCached(url, bytes, contentType) {
  const cache = await open();
  await cache.put(url, new Response(bytes.slice(0), {
    headers: {
      'content-length': String(bytes.length),
      'content-type': contentType || 'application/octet-stream',
    },
  }));
}

/* ── the download itself ─────────────────────────────────── */

async function download(url, { onProgress, signal } = {}) {
  const cache = await open();
  const hit = await cache.match(url, { ignoreSearch: true });
  if (hit) {
    const buf = await hit.arrayBuffer();
    const bytes = new Uint8Array(buf);
    onProgress?.({ loaded: bytes.length, total: bytes.length, pct: 1, fromCache: true });
    return { bytes, fromCache: true, total: bytes.length };
  }

  let failures = 0;
  for (;;) {
    const partial = partials.get(url);
    const headers = partial?.bytes?.length ? { Range: `bytes=${partial.bytes.length}-` } : {};
    let res;
    try {
      res = await fetch(url, { signal, mode: 'cors', credentials: 'omit', headers });
    } catch (err) {
      if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
      if (++failures >= 3) throw new Error(`Network error fetching ${url}: ${err.message}`);
      await new Promise((r) => setTimeout(r, 400 * failures));
      continue;
    }

    if (res.status === 416 && partial) { partials.delete(url); continue; }  // prefix stale
    const fromRange = res.status === 206;
    if (!res.ok && !fromRange) {
      if (res.status >= 500 && ++failures < 3) {
        await new Promise((r) => setTimeout(r, 500 * failures));
        continue;
      }
      throw new Error(`HTTP ${res.status} for ${url}`);
    }

    const ranged = fromRange && partial?.bytes?.length
      ? partial.bytes.slice(0, res.headers.get('content-range')?.match(/^bytes (\d+)-/)?.[1] ?? partial.bytes.length)
      : new Uint8Array(0);
    const declared = Number(res.headers.get('content-length')) || 0;
    const total = fromRange ? Number(res.headers.get('content-range')?.split('/')[1]) || declared + ranged.length : declared;
    const contentType = res.headers.get('content-type');

    if (!res.body || !total) {
      const buf = new Uint8Array(await res.arrayBuffer());
      const bytes = new Uint8Array(ranged.length + buf.length);
      bytes.set(ranged, 0);
      bytes.set(buf, ranged.length);
      if (declared && bytes.length !== declared + ranged.length) {
        throw new Error(`short read for ${url}: ${bytes.length} bytes`);
      }
      await putCached(url, bytes, contentType);
      partials.delete(url);
      onProgress?.({ loaded: bytes.length, total: bytes.length, pct: 1 });
      return { bytes, fromCache: false, total: bytes.length };
    }

    const out = new Uint8Array(total);
    out.set(ranged, 0);
    let loaded = ranged.length;
    let last = 0;
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (loaded + value.length > out.length) throw new Error(`more data than content-length for ${url}`);
        out.set(value, loaded);
        loaded += value.length;
        const now = performance.now();
        if (now - last > 90 || loaded === total) {
          last = now;
          onProgress?.({ loaded, total, pct: loaded / total, resumed: ranged.length > 0 });
        }
      }
    } catch (err) {
      // Keep what arrived: the next attempt asks for the rest.
      partials.set(url, { bytes: out.subarray(0, loaded), total });
      if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
      if (++failures >= 3) throw new Error(`Download of ${url} stopped at ${loaded}/${total} bytes: ${err.message}`);
      await new Promise((r) => setTimeout(r, 400 * failures));
      continue;
    }

    if (loaded !== total) {
      partials.set(url, { bytes: out.subarray(0, loaded), total });
      if (++failures >= 3) throw new Error(`short read for ${url}: ${loaded}/${total} bytes`);
      continue;
    }

    await putCached(url, out, contentType);
    partials.delete(url);
    return { bytes: out, fromCache: false, total };
  }
}

/**
 * Fetch with real progress, caching, dedupe, resume and integrity checks.
 * onProgress({loaded, total, pct, fromCache, resumed})
 * Returns {bytes, fromCache, total}.
 */
export async function fetchCached(url, { onProgress, signal, expectedBytes, expectedSha256 } = {}) {
  // A cached whole file wins — unless it fails its own declared hash, in
  // which case it is deleted and fetched again.
  const cached = await readCached(url).catch(() => null);
  if (cached) {
    if (expectedSha256) {
      const hash = await digestHex(cached);
      if (hash && hash !== expectedSha256) {
        try { await (await open()).delete(url); } catch {}
      } else {
        onProgress?.({ loaded: cached.length, total: cached.length, pct: 1, fromCache: true });
        return { bytes: cached, fromCache: true, total: cached.length };
      }
    } else if (expectedBytes && cached.length !== expectedBytes) {
      try { await (await open()).delete(url); } catch {}
    } else {
      onProgress?.({ loaded: cached.length, total: cached.length, pct: 1, fromCache: true });
      return { bytes: cached, fromCache: true, total: cached.length };
    }
  }

  const existing = inflight.get(url);
  if (existing) {
    existing.subscribers.add(onProgress);
    try {
      const res = await existing.promise;
      return res;
    } finally {
      existing.subscribers.delete(onProgress);
    }
  }

  const subscribers = new Set([onProgress]);
  const promise = (async () => {
    const report = (p) => { for (const fn of subscribers) fn?.(p); };
    const { bytes, fromCache, total } = await download(url, { signal, onProgress: report });
    if (expectedBytes && bytes.length !== expectedBytes) {
      try { await (await open()).delete(url); } catch {}
      throw new Error(`${url} is ${bytes.length} bytes, expected ${expectedBytes}`);
    }
    if (expectedSha256) {
      const hash = await digestHex(bytes);
      if (hash && hash !== expectedSha256) {
        try { await (await open()).delete(url); } catch {}
        throw new Error(`${url} failed its sha256 check — the download is corrupt`);
      }
    }
    return { bytes, fromCache, total };
  })().finally(() => inflight.delete(url));

  inflight.set(url, { promise, subscribers });
  return promise;
}

/** Which voices are fully installed, and how many bytes each takes. */
export async function installedVoices(voices) {
  const cache = await open();
  const keys = await cache.keys();
  const byUrl = new Map();
  for (const req of keys) {
    const res = await cache.match(req);
    const len = Number(res?.headers.get('content-length')) || 0;
    byUrl.set(req.url, len);
  }
  const out = new Map();
  for (const v of voices) {
    const bases = [VOICE_BASE, VOICE_MIRROR];
    for (const base of bases) {
      const u = voiceUrls(v, base);
      if (!byUrl.has(u.front) || !byUrl.has(u.dec)) continue;
      out.set(v.key, {
        base,
        bytes: byUrl.get(u.front) + byUrl.get(u.dec) + (byUrl.get(u.meta) || 0),
        files: [u.meta, u.front, u.dec].filter((x) => byUrl.has(x)).length,
      });
      break;
    }
  }
  return out;
}

export async function storageSummary() {
  try {
    const cache = await open();
    const keys = await cache.keys();
    let bytes = 0;
    for (const req of keys) {
      const res = await cache.match(req);
      bytes += Number(res?.headers.get('content-length')) || 0;
    }
    return { files: keys.length, bytes, entries: keys.map((k) => k.url) };
  } catch {
    return { files: 0, bytes: 0, entries: [] };
  }
}

export async function removeVoice(voice, base) {
  const cache = await open();
  const bases = base ? [base] : [VOICE_BASE, VOICE_MIRROR];
  let removed = 0;
  for (const b of bases) {
    for (const url of Object.values(voiceUrls(voice, b))) {
      if (await cache.delete(url)) removed++;
    }
  }
  return removed;
}

export async function clearAll() {
  try {
    partials.clear();
    await caches.delete(CACHE);
    return true;
  } catch {
    return false;
  }
}

export async function persist() {
  try {
    if (navigator.storage?.persisted && !(await navigator.storage.persisted())) {
      return await navigator.storage.persist();
    }
    return true;
  } catch {
    return false;
  }
}

export async function quota() {
  try {
    const q = await navigator.storage.estimate();
    return { usage: q.usage || 0, quota: q.quota || 0 };
  } catch {
    return { usage: 0, quota: 0 };
  }
}
