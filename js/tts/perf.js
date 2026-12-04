/* What each voice actually measured like on this device.
 *
 * Kept in localStorage because it is a handful of numbers, not a database, and
 * it has to survive a reload: the whole point is that the second visit knows
 * the first visit's real-time factor. Nothing here is a theoretical figure —
 * only `synthesize()`/benchmark results recorded in this browser.
 *
 * A record is per voice key and keeps a running mean plus the last TTFA, so a
 * voice that got slower after a reload, a battery change or a thermal throttle
 * is visible. Values older than 30 days are ignored, which is also how a
 * measurement from another device never leaks in.
 */

const KEY = 'unfold.perf.v1';
const MAX_AGE = 30 * 24 * 3600 * 1000;
const MAX_ENTRIES = 40;

function readAll() {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || '{}');
    const now = Date.now();
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      if (v && typeof v === 'object' && now - (v.updatedAt || 0) < MAX_AGE) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeAll(all) {
  try {
    const entries = Object.entries(all).sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0)).slice(0, MAX_ENTRIES);
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch { /* storage full or blocked — measurements are a nicety */ }
}

const id = (model, voice) => `${model}::${voice}`;

export function recordPerf({ model, voice, rtf, ttfaMs, synthMs, seconds, bytes, cached }) {
  if (!model || !voice || !Number.isFinite(rtf) || rtf <= 0) return null;
  const all = readAll();
  const k = id(model, voice);
  const prev = all[k] || { runs: 0, rtf: rtf };
  const runs = Math.min(50, (prev.runs || 0) + 1);
  all[k] = {
    model, voice,
    rtf: +(prev.rtf + (rtf - prev.rtf) / runs).toFixed(4),
    lastRtf: +rtf.toFixed(4),
    ttfaMs: ttfaMs != null ? Math.round(ttfaMs) : prev.ttfaMs ?? null,
    synthMs: synthMs != null ? Math.round(synthMs) : prev.synthMs ?? null,
    seconds: seconds != null ? +seconds.toFixed(2) : prev.seconds ?? null,
    bytes: bytes || prev.bytes || 0,
    cached: !!cached,
    runs,
    updatedAt: Date.now(),
  };
  writeAll(all);
  return all[k];
}

export function perfFor(model, voice) {
  return readAll()[id(model, voice)] || null;
}

export function allPerf() {
  return readAll();
}

/** A short, honest label for a voice row. Null when nothing was measured. */
export function perfLabel(model, voice) {
  const p = perfFor(model, voice);
  if (!p) return null;
  const speed = p.rtf < 0.5 ? `${(1 / p.rtf).toFixed(0)}× real time`
    : p.rtf < 1 ? 'faster than real time'
    : p.rtf < 2 ? 'near real time' : 'slower than real time';
  return `${speed} here · ${p.ttfaMs != null ? Math.round(p.ttfaMs) + ' ms' : '—'} to first audio`;
}

export function clearPerf() {
  try { localStorage.removeItem(KEY); } catch {}
}
