/* Voice benchmarks, measured rather than estimated.
 *
 * Every number a row reports is a clock reading taken inside this tab:
 *   fetchMs   wall time to get a voice's weights (network or Cache API)
 *   g2pMs     eSpeak NG phonemization
 *   synthMs   the wasm synthesis call itself
 *   readyMs   call start -> first PCM sample in hand (the honest "time to
 *             first audio": playback starts immediately after)
 *   rtf       synthMs / audio duration, so < 1 is faster than real time
 *   heapMB    JS heap delta while the voice is loaded, when the browser
 *             exposes it; null means not measurable here, never guessed
 */

import { SANOTTS_VOICES, actualBytes } from './catalog.js';

function now() {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

async function heapNow() {
  const p = typeof performance !== 'undefined' ? performance : null;
  if (p?.memory?.usedJSHeapSize) return p.memory.usedJSHeapSize / 1048576;
  if (p?.measureUserAgentSpecificMemory) {
    try {
      const m = await p.measureUserAgentSpecificMemory();
      return m.bytes / 1048576;
    } catch { return null; }
  }
  return null;
}

export async function benchmarkVoice(reader, { model, voice, text, repeats = 2, onProgress } = {}) {
  const rows = [];
  const heaps = [];
  const descriptor = model === 'custom'
    ? reader.customDescriptor({ model, voice, voiceId: voice })
    : SANOTTS_VOICES.find((v) => v.key === voice);
  const expectedBytes = descriptor ? actualBytes(descriptor) || descriptor.bytes || 0 : 0;

  const fetchStart = now();
  let leg = 0;
  try {
    await reader.prefetch(model, voice, {
      onProgress: (p) => {
        if (p?.pct !== undefined) {
          const elapsed = now() - fetchStart;
          const total = p.total || expectedBytes;
          leg = elapsed;
          onProgress?.({ ...p, elapsed, eta: p.pct > 0.05 ? (elapsed / p.pct) * (1 - p.pct) : null, total });
        }
      },
    });
  } catch (err) {
    return { model, voice, error: String(err.message || err), rows };
  }
  const fetchMs = now() - fetchStart;
  const heapBefore = await heapNow();
  if (heapBefore != null) heaps.push(heapBefore);

  for (let i = 0; i < repeats; i++) {
    try {
      const t0 = now();
      const res = await reader.synthesize(text, { model, voice });
      if (res.system) {
        rows.push({ model, voice, system: true, readyMs: now() - t0, seconds: null });
        break;
      }
      const readyMs = now() - t0;
      rows.push({
        model,
        voice,
        readyMs,
        g2pMs: res.g2pMs ?? null,
        synthMs: res.synthMs ?? Math.round(readyMs),
        seconds: res.seconds,
        rtf: res.rtf,
        phonemes: res.phonemes ?? null,
        pcmBytes: res.pcm?.length * 2 || 0,
        heap: await heapNow(),
      });
    } catch (err) {
      rows.push({ model, voice, error: String(err.message || err) });
      break;
    }
    await new Promise((r) => setTimeout(r, 60));
  }

  const good = rows.filter((r) => !r.error && !r.system);
  const avg = (k) => (good.length ? good.reduce((n, r) => n + (r[k] || 0), 0) / good.length : null);
  const heapAfter = await heapNow();
  const heapDelta = heapBefore != null && heapAfter != null ? heapAfter - heapBefore : null;

  return {
    model,
    voice,
    bytes: expectedBytes || descriptor?.bytes || 0,
    fetchMs,
    cached: fetchMs < 120 && !!descriptor,
    downloadLegMs: leg,
    readyMs: avg('readyMs'),
    g2pMs: avg('g2pMs'),
    synthMs: avg('synthMs'),
    seconds: avg('seconds'),
    rtf: avg('rtf'),
    phonemes: avg('phonemes'),
    heapMB: heapAfter,
    heapDeltaMB: heapDelta,
    rows,
  };
}

export async function benchmarkAll(reader, { text, voices, repeats = 2, onProgress } = {}) {
  const out = [];
  for (const [i, v] of voices.entries()) {
    onProgress?.({ index: i, total: voices.length, model: v.model, voice: v.voice });
    out.push(await benchmarkVoice(reader, { model: v.model, voice: v.voice, text, repeats }));
  }
  return out;
}

/** Markdown/CSV of a benchmark run, for the report and for copying out. */
export function benchTable(results) {
  const head = ['model', 'voice', 'MB', 'fetch ms', 'g2p ms', 'synth ms', 'audio s', 'RTF', 'ready ms', 'heap MB'];
  const lines = [head.join('\t')];
  for (const r of results) {
    if (r.error) { lines.push([r.model, r.voice, '', '', '', '', '', '', 'error', r.error].join('\t')); continue; }
    lines.push([
      r.model, r.voice,
      (r.bytes / 1048576).toFixed(2),
      Math.round(r.fetchMs),
      r.g2pMs == null ? '—' : Math.round(r.g2pMs),
      Math.round(r.synthMs || 0),
      r.seconds == null ? '—' : r.seconds.toFixed(2),
      r.rtf == null ? '—' : r.rtf.toFixed(3),
      Math.round(r.readyMs || 0),
      r.heapDeltaMB == null ? 'n/a' : r.heapDeltaMB.toFixed(1),
    ].join('\t'));
  }
  return lines.join('\n');
}
