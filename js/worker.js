/* Model worker: Granite Docling 258M via transformers.js (ONNX Runtime Web).
   Parameterised so the benchmark harness and the app run identical code. */

import { installModelCache } from './model-cache.js';

// We cache model files ourselves (see model-cache.js), keyed by the URL the
// engine asks for, so transformers.js must not keep a second copy of 385 MB.
installModelCache();

const CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1';
const DEFAULT_MODEL = 'onnx-community/granite-docling-258M-ONNX';

let tf = null;
let processor = null;
let processorKey = '';
let model = null;
let loadedKey = '';

function dtypeFor(quant, device) {
  if (quant === 'fp16') return { embed_tokens: 'fp16', vision_encoder: 'fp16', decoder_model_merged: 'fp16' };
  // int8 vision uses ConvInteger, which ONNX Runtime Web's WASM EP does not implement
  if (quant === 'int8') return { embed_tokens: 'quantized', vision_encoder: 'quantized', decoder_model_merged: 'quantized' };
  if (quant === 'q4') return { embed_tokens: 'q4', vision_encoder: 'q4', decoder_model_merged: 'q4' };
  return device === 'webgpu'
    ? { embed_tokens: 'q4f16', vision_encoder: 'fp16', decoder_model_merged: 'q4f16' }
    : { embed_tokens: 'q4', vision_encoder: 'q4', decoder_model_merged: 'q4' };
}

async function ensureRuntime(threads) {
  if (!tf) {
    tf = await import(CDN);
    tf.env.allowLocalModels = false;
    tf.env.useBrowserCache = false;   // model-cache.js owns the cache bucket
  }
  // set before the session is created, and again whenever the setting changes
  const wasm = tf.env.backends.onnx?.wasm;
  if (wasm) {
    wasm.simd = true;
    wasm.numThreads = threads || Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 4) - 1));
  }
}

async function load(cfg, report) {
  const { quant = 'auto', device = 'wasm', threads = 4, modelId = DEFAULT_MODEL } = cfg;
  const key = `${modelId}|${quant}|${device}|${threads}`;
  if (model && loadedKey === key) { report({ type: 'ready', cached: true, device }); return; }

  if (model) { try { await model.dispose(); } catch {} model = null; }
  await ensureRuntime(threads);

  const files = new Map();
  const t0 = performance.now();
  const onProgress = (p) => {
    if (p.status === 'progress' && p.file) {
      files.set(p.file, { loaded: p.loaded || 0, total: p.total || 0 });
      let l = 0, t = 0;
      for (const f of files.values()) { l += f.loaded; t += f.total; }
      report({ type: 'progress', phase: 'weights', file: p.file, loaded: l, total: t, pct: t ? l / t : 0 });
    } else if (p.status === 'initiate') {
      report({ type: 'progress', phase: 'weights', file: p.file, pct: 0 });
    } else if (p.status === 'done') {
      report({ type: 'progress', phase: 'weights', file: p.file, pct: 1 });
    }
  };

  const tProc = performance.now();
  // The processor is small and stateless; keep it across model reloads (quant or
  // device change) instead of re-reading its config and tokenizer from cache.
  if (!processor || processorKey !== modelId) {
    processor = await tf.AutoProcessor.from_pretrained(modelId, { progress_callback: onProgress });
    processorKey = modelId;
  }
  const tProcEnd = performance.now();
  model = await tf.AutoModelForVision2Seq.from_pretrained(modelId, {
    dtype: dtypeFor(quant, device),
    device,
    progress_callback: onProgress,
  });
  loadedKey = key;
  report({
    type: 'ready', cached: false, device,
    ms: performance.now() - t0,
    msProcessor: tProcEnd - tProc,
  });
}

function toRaw(bitmap) {
  const w = bitmap.width, h = bitmap.height;
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0);
  const data = ctx.getImageData(0, 0, w, h);
  return new tf.RawImage(new Uint8ClampedArray(data.data.buffer), w, h, 4);
}

self.onmessage = async (e) => {
  const msg = e.data;
  const report = (m) => self.postMessage(m);
  try {
    if (msg.type === 'load') {
      const cfg = msg.cfg || { quant: msg.quant || 'auto', device: msg.device || 'wasm', threads: msg.threads };
      await load(cfg, report);
      return;
    }
    if (msg.type === 'run') {
      const cfg = msg.cfg || { quant: msg.quant || 'auto', device: msg.device || 'wasm', threads: msg.threads };
      if (!model) await load(cfg, report);
      const tPre = performance.now();
      const image = toRaw(msg.bitmap);
      msg.bitmap.close?.();
      const messages = [{ role: 'user', content: [{ type: 'image' }, { type: 'text', text: msg.prompt }] }];
      const text = processor.apply_chat_template(messages, { add_generation_prompt: true });
      const inputs = await processor(text, [image], { do_image_splitting: msg.split !== false });
      const preMs = performance.now() - tPre;
      const visionTokens = inputs.pixel_values?.dims?.[1] || 1;
      const promptLen = inputs.input_ids.dims.at(-1);

      const t0 = performance.now();
      let tokens = 0;
      let emitted = 0;
      let tFirst = 0;
      let last = 0;
      // The prefill tensors (pixel_values is ~13–17 tiles) and the output tensor
      // are the two large allocations per page. Release both explicitly: in WASM
      // the heap does not shrink, so holding them across pages is how a long
      // session ends up out of memory. The KV cache lives inside generate() and
      // dies with the call.
      let out;
      try {
        out = await model.generate({
          ...inputs,
          max_new_tokens: msg.maxTokens || 3072,
          do_sample: false,
          callback_function: (beams) => {
            tokens++;
            if (!tFirst) tFirst = performance.now();
            const now = performance.now();
            if (now - last > 120) {
              last = now;
              const ids = beams[0].output_token_ids;
              if (ids.length > emitted) {
                const piece = processor.tokenizer.decode(ids.slice(emitted), { skip_special_tokens: false });
                emitted = ids.length;
                report({ type: 'delta', text: piece, tokens, tps: tokens / ((now - t0) / 1000) });
              }
            }
          },
        });
      } finally {
        for (const t of Object.values(inputs)) { try { t?.dispose?.(); } catch {} }
      }
      const total = performance.now() - t0;
      const n = out.dims[1] - promptLen;
      const answer = out.slice(null, [promptLen, null]);
      const result = processor.batch_decode(answer, { skip_special_tokens: false })[0];
      try { answer.dispose?.(); out.dispose?.(); } catch {}
      report({
        type: 'done', text: result, tokens: n, ms: total,
        ttft: tFirst ? tFirst - t0 : null, preMs, visionTokens,
        inputTokens: promptLen, tps: n / (total / 1000),
      });
      return;
    }
    if (msg.type === 'dispose') {
      try { await model?.dispose(); } catch {}
      model = null; loadedKey = '';
      report({ type: 'disposed' });
      return;
    }
    if (msg.type === 'probe') {
      await ensureRuntime(msg.threads);
      const wasm = tf.env.backends.onnx.wasm;
      report({
        type: 'probe',
        threads: wasm.numThreads,
        simd: wasm.simd,
        proxy: wasm.proxy,
        isolated: self.crossOriginIsolated,
        webgpu: !!self.navigator?.gpu,
        cores: navigator.hardwareConcurrency,
      });
    }
  } catch (err) {
    report({ type: 'error', message: String((err && err.message) || err), stack: String((err && err.stack) || '') });
  }
};
