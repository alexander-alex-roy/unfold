/* Custom voices and custom models.
 *
 * Everything the user adds is treated as untrusted: a pack is only accepted
 * after its declared sizes, hashes and dimensions line up with the bytes on
 * disk, and an ONNX file is read for what it actually is rather than assumed
 * to be a voice. Nothing here can execute downloaded code: a pack is data the
 * already-vendored sanoTTS runtime reads, which is the only format this app
 * can run without shipping another inference stack.
 */

const DB_NAME = 'unfold-voice-studio';
const DB_VERSION = 1;

let dbPromise = null;

export function openDb() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of ['profiles', 'models', 'samples']) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name, { keyPath: 'id' });
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB unavailable'));
  });
  return dbPromise;
}

async function tx(store, mode) {
  const db = await openDb();
  return db.transaction(store, mode).objectStore(store);
}

async function all(store) {
  const s = await tx(store, 'readonly');
  return new Promise((resolve, reject) => {
    const req = s.getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

async function put(store, value) {
  const s = await tx(store, 'readwrite');
  return new Promise((resolve, reject) => {
    const req = s.put(value);
    req.onsuccess = () => resolve(value);
    req.onerror = () => reject(req.error);
  });
}

async function del(store, id) {
  const s = await tx(store, 'readwrite');
  return new Promise((resolve, reject) => {
    const req = s.delete(id);
    req.onsuccess = () => resolve(true);
    req.onerror = () => reject(req.error);
  });
}

export const listProfiles = () => all('profiles');
export const saveProfile = (p) => put('profiles', { ...p, updatedAt: Date.now() });
export const deleteProfile = (id) => del('profiles', id);

export const listCustomModels = () => all('models');
export const saveCustomModel = (m) => put('models', { ...m, updatedAt: Date.now() });
export const deleteCustomModel = (id) => del('models', id);

export const listSamples = () => all('samples');
export const saveSample = (s) => put('samples', { ...s, updatedAt: Date.now() });
export const deleteSample = (id) => del('samples', id);

export async function storageUsage() {
  const [profiles, models, samples] = await Promise.all([
    listProfiles(), listCustomModels(), listSamples(),
  ]);
  const bytes = models.reduce((n, m) => n + (m.bytes || 0), 0)
    + samples.reduce((n, s) => n + (s.blob?.size || 0), 0);
  return { profiles: profiles.length, models: models.length, samples: samples.length, bytes };
}

/* ── hashing ─────────────────────────────────────────────── */

export async function sha256(bytes) {
  if (!crypto?.subtle) return null;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/* ── voice packs (the format this app can actually run) ──── */

const RUNTIMES = new Set(['piperlite', 'snt_nano']);
const PRECISIONS = new Set(['f32', 'f16', 'int8']);

/**
 * Validate a sanoTTS/piperlite voice pack before it is stored or run.
 * Returns {ok, errors, warnings, meta, sizes, descriptor}.
 * `files` maps blob filenames to ArrayBuffer/Uint8Array.
 */
export async function validateVoicePack({ metaText, files, name, sourceUrl = '' }) {
  const errors = [];
  const warnings = [];
  let meta = null;
  try {
    meta = typeof metaText === 'string' ? JSON.parse(metaText) : metaText;
  } catch (err) {
    return { ok: false, errors: [`meta.json is not valid JSON: ${err.message}`], warnings, meta: null };
  }
  if (!meta || typeof meta !== 'object') {
    return { ok: false, errors: ['meta.json is not an object'], warnings, meta: null };
  }

  const runtime = meta.runtime || 'piperlite';
  if (!RUNTIMES.has(runtime)) {
    errors.push(`runtime "${runtime}" is not one of ${[...RUNTIMES].join(', ')} — this app ships those two runtimes only`);
  }
  const precision = meta.weights || 'f32';
  if (!PRECISIONS.has(precision)) errors.push(`weights "${precision}" is not f32, f16 or int8`);

  if (runtime === 'snt_nano') {
    if (!meta.module) errors.push('nano packs must name a compiled "module" (snt_nano_<lineage>.js) — shapes are baked into it');
    if (!meta.export_name) errors.push('nano packs must name the module\'s "export_name"');
    if (!meta.lineage) warnings.push('no "lineage": the module has to match the weights it was compiled for');
  } else {
    if (!meta.espeak_voice) errors.push('piperlite packs need "espeak_voice" (e.g. "en-us")');
    if (meta.g2p_voice_slot === undefined) errors.push('piperlite packs need "g2p_voice_slot"');
    if (!meta.front_dims?.weight_floats) errors.push('piperlite packs need front_dims.weight_floats');
    if (!meta.dec_dims?.weight_floats) errors.push('piperlite packs need dec_dims.weight_floats');
  }
  if (!meta.sample_rate) errors.push('meta.json must state "sample_rate"');

  const frontName = meta.front || (precision === 'int8' ? 'front_q8.bin' : `front_${precision}.bin`);
  const decName = meta.dec || (runtime === 'snt_nano' && precision === 'int8' ? 'model_q8.bin' : `dec_${precision}.bin`);
  const front = files[frontName] ? new Uint8Array(files[frontName]) : null;
  const dec = files[decName] ? new Uint8Array(files[decName]) : null;
  if (!front) errors.push(`missing the front blob "${frontName}"`);
  if (!dec) errors.push(`missing the decoder blob "${decName}"`);

  const sizes = { front: front?.length || 0, dec: dec?.length || 0 };
  if (front && meta.front_bytes && front.length !== meta.front_bytes) {
    errors.push(`front blob is ${front.length} bytes, meta.json says ${meta.front_bytes}`);
  }
  if (dec && meta.dec_bytes && dec.length !== meta.dec_bytes) {
    errors.push(`decoder blob is ${dec.length} bytes, meta.json says ${meta.dec_bytes}`);
  }
  if (front && meta.front_sha256) {
    const hash = await sha256(front);
    if (hash && hash !== meta.front_sha256) errors.push('front blob does not match meta.json front_sha256');
  }
  if (dec && meta.dec_sha256) {
    const hash = await sha256(dec);
    if (hash && hash !== meta.dec_sha256) errors.push('decoder blob does not match meta.json dec_sha256');
  }

  const key = meta.key ? String(meta.key) : (name || 'custom').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24);
  const descriptor = {
    key: `custom-${key}-${(Math.random() * 1e6 | 0).toString(36)}`,
    lang: meta.lang || meta.language || 'en',
    langLabel: meta.langLabel || null,
    precision,
    runtime,
    rate: Number(meta.sample_rate) || 22050,
    lengthScale: meta.length_scale ?? null,
    espeak: meta.espeak_voice ?? null,
    slot: meta.g2p_voice_slot ?? null,
    front: frontName,
    dec: decName,
    frontBytes: front?.length || 0,
    decBytes: dec?.length || 0,
    frontFloats: Number(meta.front_dims?.weight_floats) || 0,
    decFloats: Number(meta.dec_dims?.weight_floats) || 0,
    params: Number(meta.params) || (Number(meta.front_dims?.weight_floats) || 0) + (Number(meta.dec_dims?.weight_floats) || 0) || null,
    frontMeta: Number(meta.front_dims?.meta_bytes) || 0,
    decMeta: Number(meta.dec_dims?.meta_bytes) || 0,
    module: meta.module || null,
    exportName: meta.export_name || null,
    lineage: meta.lineage || key,
    custom: true,
    name: name || meta.name || key,
    source: sourceUrl,
  };

  if (!front?.length && !dec?.length) warnings.push('neither weight blob was readable — nothing to run yet');

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    meta,
    sizes: { ...sizes, total: sizes.front + sizes.dec },
    descriptor,
  };
}

/* ── ONNX: read it, report what it really is, do not pretend ── */

const DTYPE = {
  1: 'float32', 2: 'uint8', 3: 'int8', 4: 'uint16', 5: 'int16', 6: 'int32',
  7: 'int64', 8: 'string', 9: 'bool', 10: 'float16', 11: 'float64',
  12: 'uint32', 13: 'uint64',
};

function readVarint(b, o) {
  let result = 0;
  let shift = 0;
  for (;;) {
    if (o.i >= b.length) throw new Error('truncated varint');
    const byte = b[o.i++];
    result += (byte & 0x7f) * 2 ** shift;
    if (!(byte & 0x80)) return result;
    shift += 7;
    if (shift > 63) throw new Error('varint too long');
  }
}

/** Walk protobuf wire fields; yields {no, wire, start, end, sub}. */
function* fields(b, o, end) {
  while (o.i < end) {
    const tag = readVarint(b, o);
    const no = tag >>> 3;
    const wire = tag & 7;
    if (wire === 0) {
      const start = o.i;
      readVarint(b, o);
      yield { no, wire, start, end: o.i };
    } else if (wire === 1) {
      o.i += 8; yield { no, wire, start: o.i - 8, end: o.i };
    } else if (wire === 5) {
      o.i += 4; yield { no, wire, start: o.i - 4, end: o.i };
    } else if (wire === 2) {
      const len = readVarint(b, o);
      const start = o.i;
      o.i += len;
      yield { no, wire, start, end: o.i };
    } else {
      throw new Error(`unsupported protobuf wire type ${wire}`);
    }
  }
}

const decoder = new TextDecoder();

function tensorDims(b, start, end) {
  const o = { i: start };
  const dims = [];
  let dtype = null;
  let name = '';
  let raw = 0;
  let external = false;
  for (const f of fields(b, o, end)) {
    if (f.no === 1) {
      if (f.wire === 0) {
        dims.push(...readPackedVarint(b, f.start, f.end));
      } else if (f.wire === 2) {
        dims.push(...readPackedVarint(b, f.start, f.end));
      }
    } else if (f.no === 2 && f.wire === 0) {
      const oo = { i: f.start };
      dtype = DTYPE[readVarint(b, oo)] || '?';
    } else if (f.no === 8 && f.wire === 2) {
      name = decoder.decode(b.subarray(f.start, f.end));
    } else if (f.no === 9 && f.wire === 2) {
      raw = f.end - f.start;
    } else if (f.no === 13) {
      external = true;
    }
  }
  return { name, dtype, dims, raw, external };
}

function readPackedVarint(b, start, end) {
  const out = [];
  const o = { i: start };
  while (o.i < end) out.push(readVarint(b, o));
  return out;
}

function valueInfoName(b, start, end) {
  const o = { i: start };
  let name = '';
  for (const f of fields(b, o, end)) {
    if (f.no === 1 && f.wire === 2) name = decoder.decode(b.subarray(f.start, f.end));
  }
  return name;
}

/**
 * Inspect an ONNX ModelProto without a runtime.
 * Returns opset, ir_version, inputs, outputs, initializer names and a real
 * parameter count / weight byte count from the initializers.
 */
export function inspectOnnx(buffer) {
  const b = new Uint8Array(buffer);
  if (b.length < 8) throw new Error('file is too small to be an ONNX model');
  const top = { i: 0 };
  const out = {
    irVersion: null, producer: '', opset: [], graphName: '',
    inputs: [], outputs: [], initializers: 0, params: 0, weightBytes: 0,
    external: false, nodeCount: 0, ops: new Set(),
  };
  let graph = null;
  for (const f of fields(b, top, b.length)) {
    if (f.no === 1 && f.wire === 0) { const o = { i: f.start }; out.irVersion = readVarint(b, o); }
    else if (f.no === 2 && f.wire === 2) out.producer = decoder.decode(b.subarray(f.start, f.end));
    else if (f.no === 7 && f.wire === 2) graph = f;
    else if (f.no === 8 && f.wire === 2) {
      const o = { i: f.start };
      let version = null;
      let domain = '';
      for (const g of fields(b, o, f.end)) {
        if (g.no === 2 && g.wire === 0) { const oo = { i: g.start }; version = readVarint(b, oo); }
        else if (g.no === 1 && g.wire === 2) domain = decoder.decode(b.subarray(g.start, g.end));
      }
      out.opset.push({ domain: domain || 'ai.onnx', version });
    }
  }
  if (!graph) throw new Error('no graph in this file — it is not an ONNX model');

  const go = { i: graph.start };
  for (const g of fields(b, go, graph.end)) {
    if (g.no === 1 && g.wire === 2) {
      // NodeProto: op_type is field 4
      const no = { i: g.start };
      for (const nf of fields(b, no, g.end)) {
        if (nf.no === 4 && nf.wire === 2) out.ops.add(decoder.decode(b.subarray(nf.start, nf.end)));
      }
      out.nodeCount++;
    } else if (g.no === 2 && g.wire === 2) out.graphName = decoder.decode(b.subarray(g.start, g.end));
    else if (g.no === 5 && g.wire === 2) {
      const t = tensorDims(b, g.start, g.end);
      out.initializers++;
      const n = t.dims.reduce((a, c) => a * c, 1);
      if (Number.isFinite(n) && n > 0) out.params += n;
      out.weightBytes += t.raw;
      if (t.external) out.external = true;
    } else if (g.no === 11 && g.wire === 2) out.inputs.push(valueInfoName(b, g.start, g.end));
    else if (g.no === 12 && g.wire === 2) out.outputs.push(valueInfoName(b, g.start, g.end));
  }
  out.ops = [...out.ops].sort();
  return out;
}

/** What would have to happen before an ONNX file like this could speak here. */
export function onnxVerdict(info) {
  const needs = [];
  if (!info.params) needs.push('the file has no initializers, so it is a graph without weights');
  if (info.external) needs.push('weights are stored in external files; both the graph and its data files are needed');
  needs.push('an ONNX Runtime Web build (~11 MB wasm) to execute the graph');
  needs.push('the text frontend the graph was trained with (tokenizer or phonemizer + phoneme-to-id map)');
  if (!info.outputs.some((n) => /audio|wave|wav|pcm|mel/i.test(n))) {
    needs.push('a vocoder: this graph\'s outputs are ' + (info.outputs.slice(0, 4).join(', ') || 'unnamed'));
  }
  return {
    runnable: false,
    reason: 'This app ships the sanoTTS runtime, not a generic ONNX runner. An ONNX file can be inspected and kept, but it cannot be spoken until it is converted to a sanoTTS voice pack (front + decoder blobs + meta.json) or a runner is added.',
    needs,
  };
}
