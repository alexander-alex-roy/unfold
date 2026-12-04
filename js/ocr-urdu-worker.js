/* Tesseract.js, Urdu only.
   Measured on a rendered Nastaliq page: 57.8% character error rate, against
   74.7% for OCRia Nano's RTL recogniser. Neither is good — Nastaliq stacks and
   joins glyphs in ways line-level recognisers were not trained for. This is
   the better of the two, and it is honest about being a fallback: the UI warns
   before it runs. Tesseract on printed Naskh is considerably better than on
   Nastaliq; the sample that ships here is the hard case.

   Latin text should go to the LiteParse engine instead, which is far stronger. */

const CDN = 'https://cdn.jsdelivr.net/npm/tesseract.js@6.0.1/dist/tesseract.esm.min.js';

let worker = null;
let lang = null;

async function ensure(language) {
  if (worker && lang === language) return worker;
  if (worker) { await worker.terminate().catch(() => {}); worker = null; }
  const mod = await import(CDN);
  const T = mod.default || mod;
  const createWorker = T.createWorker || mod.createWorker;
  if (!createWorker) throw new Error('Tesseract failed to load.');
  worker = await createWorker(language, 1, { logger: () => {} });
  lang = language;
  return worker;
}

const loc = (v) => Math.max(0, Math.min(500, Math.round(v)));

function paragraphsOf(data) {
  const out = [];
  for (const block of data.blocks || []) for (const p of block.paragraphs || []) out.push(p);
  if (!out.length) for (const block of data.blocks || []) for (const l of block.lines || []) out.push(l);
  if (!out.length && data.text) out.push({ text: data.text, bbox: null });
  return out;
}

function toDocLang(data, width, height) {
  const sx = 500 / (width || 1);
  const sy = 500 / (height || 1);
  const units = paragraphsOf(data);
  const out = [];
  for (const p of units) {
    const text = (p.text || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const b = p.bbox;
    const box = b
      ? `<loc_${loc(b.x0 * sx)}><loc_${loc(b.y0 * sy)}><loc_${loc(b.x1 * sx)}><loc_${loc(b.y1 * sy)}>`
      : '';
    out.push(`<text>${box}${text}</text>`);
  }
  return `<doclang>${out.join('\n')}\n</doclang>`;
}

self.onmessage = async (e) => {
  const msg = e.data || {};
  try {
    if (msg.type === 'run') {
      const t0 = performance.now();
      const w = await ensure(msg.lang || 'urd');
      const { data } = await w.recognize(new Uint8Array(msg.bytes), {}, { text: true, blocks: true });
      postMessage({
        type: 'done',
        doclang: toDocLang(data, msg.width, msg.height),
        ms: performance.now() - t0,
        confidence: Math.round(data.confidence || 0),
        chars: (data.text || '').length,
        tokens: 0,
      });
    } else if (msg.type === 'dispose') {
      await worker?.terminate().catch(() => {});
      worker = null; lang = null;
      close();
    }
  } catch (err) {
    postMessage({ type: 'error', message: err?.message || String(err) });
  }
};
