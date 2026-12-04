/* The voice studio: what can speak, what it costs, what is installed, and how
 * to add your own. All of the numbers rendered here come from js/tts/catalog.js
 * (measured file sizes and checkpoint float counts), js/tts/store.js (the Cache
 * API) and js/tts/bench.js (clock readings). Nothing is a placeholder.
 */

import {
  SANOTTS_VOICES, actualBytes, weightBytesAt, LANGUAGES,
} from './tts/catalog.js';
import {
  installedVoices, storageSummary, removeVoice, clearAll, persist, quota,
} from './tts/store.js';
import { RUNTIME_BYTES, MODELS, modelById, probeDevice, recommendModel, recommendVoice } from './tts/models.js';
import {
  listCustomModels, saveCustomModel, deleteCustomModel,
  listProfiles, saveProfile, deleteProfile,
  listSamples, saveSample, deleteSample,
  validateVoicePack, inspectOnnx, onnxVerdict, storageUsage,
} from './tts/custom.js';
import { benchmarkAll, benchTable } from './tts/bench.js';
import { perfLabel, allPerf } from './tts/perf.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const mb1 = (bytes) => (bytes ? (bytes / 1048576).toFixed(1) : '0');
const kb = (bytes) => (bytes >= 1048576 ? mb1(bytes) + ' MB' : Math.round(bytes / 1024) + ' KB');
const num = (n) => (n ? n.toLocaleString() : '—');

function el(tag, attrs = {}, html = '') {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (v !== null && v !== undefined) node.setAttribute(k, v);
  }
  if (html) node.innerHTML = html;
  return node;
}

export function createStudio({ reader, getText, setStatus, onVoiceChanged }) {
  const ui = {
    sheet: $('#voiceSheet'),
    tabs: $('#studioTabs'),
    close: $('#studioClose'),
    note: $('#studioNote'),
    panes: {
      models: $('#studio-models'),
      voices: $('#studio-voices'),
      custom: $('#studio-custom'),
      bench: $('#studio-bench'),
    },
    modelSel: $('#modelSel'),
    voiceSel: $('#voiceSel'),
    langSel: $('#langSel'),
  };

  const state = {
    tab: 'models',
    device: null,
    installed: new Map(),
    storage: { files: 0, bytes: 0 },
    custom: [],
    profiles: [],
    samples: [],
    lang: 'all',
    gender: 'all',
    busy: false,
    bench: [],
    selected: readSaved() || { model: 'sanotts', voice: null, lang: null },
  };

  function readSaved() {
    try {
      const v = JSON.parse(localStorage.getItem('unfold.voice') || 'null');
      return v && typeof v === 'object' && v.model ? v : null;
    } catch { return null; }
  }
  function saveChoice() {
    try { localStorage.setItem('unfold.voice', JSON.stringify(state.selected)); } catch {}
  }

  /* ── data ────────────────────────────────────────────────── */

  async function load() {
    state.device ||= await reader.probe();
    [state.installed, state.storage, state.custom, state.profiles, state.samples] =
      await Promise.all([
        installedVoices(SANOTTS_VOICES),
        storageSummary(),
        listCustomModels(),
        listProfiles(),
        listSamples(),
      ]);
    reader.customModels = state.custom.filter((m) => m.voices?.length);
    reader.profiles = state.profiles;
  }

  function installedBytes() {
    return state.storage.bytes;
  }

  function modelInstalled(modelId) {
    if (modelId === 'urdu-nano') return true;
    if (modelId === 'system') return true;
    return [...state.installed.keys()].length > 0;
  }

  /* ── selects (the two dropdowns by the play button) ──────── */

  function populateSelects() {
    const models = reader.models();
    const current = state.selected.model;
    ui.modelSel.innerHTML = models
      .map((m) => `<option value="${esc(m.id)}">${esc(m.name)}${m.imported ? ' · custom' : ''}</option>`)
      .join('');
    ui.modelSel.value = models.some((m) => m.id === current) ? current : (models[0]?.id || 'sanotts');
    state.selected.model = ui.modelSel.value;
    populateLangs();
    populateVoices();
  }

  /** The language picker is derived from the voices that exist, not from a
   *  marketing claim: a language appears because a voice for it is present. */
  function populateLangs() {
    const model = ui.modelSel.value;
    const voices = reader.voices(model);
    const langs = [...new Set(voices.map((v) => v.lang))];
    const current = state.selected.lang && langs.includes(state.selected.lang)
      ? state.selected.lang
      : (voices.find((v) => v.id === state.selected.voice)?.lang || langs[0] || 'en');
    ui.langSel.innerHTML = langs
      .map((l) => `<option value="${esc(l)}">${esc(LANGUAGES[l] || voices.find((v) => v.lang === l)?.langLabel || l)}</option>`)
      .join('') || '<option value="en">—</option>';
    ui.langSel.value = current;
    state.lang = current;
    state.selected.lang = current;
  }

  function populateVoices() {
    const model = ui.modelSel.value;
    const all = reader.voices(model);
    const lang = state.selected.lang;
    const list = all.filter((v) => !lang || v.lang === lang);
    const want = state.selected.model === model ? state.selected.voice : null;
    ui.voiceSel.innerHTML = list.length
      ? list.map((v) => `<option value="${esc(v.id)}">${esc(v.name)} · ${esc(v.langLabel || v.lang)}${v.bytes ? ' · ' + kb(v.bytes) : ''}${v.profileId ? ' ★' : ''}${v.gender ? ' · ' + esc(v.gender) : ''}${v.quality ? ' · ' + esc(v.quality) : ''}</option>`).join('')
      : '<option value="">No voices — import one</option>';
    // No saved choice: take the measured recommendation for this device (heart
    // on a 4 GB+ machine, heartnano on a tight phone), not whatever is first.
    const rec = want ? null : (model === 'sanotts' ? recommendVoice(lang, state.device || {}, state.installed) : null);
    const pick = list.find((v) => v.id === want) || (rec && list.find((v) => v.id === rec)) || list[0];
    if (pick) ui.voiceSel.value = pick.id;
    state.lang = lang;
    state.selected = { model, voice: ui.voiceSel.value, lang };
  }

  /* ── models pane ─────────────────────────────────────────── */

  function renderModels() {
    const d = state.device;
    const rec = recommendModel(d);
    const q = d.quota?.quota ? ` · ${mb1(d.quota.quota)} MB available` : '';
    const tier = reader.tier;
    const head = `
      <div class="studio-stats">
        <span><b>${mb1(installedBytes())} MB</b> voices cached</span>
        <span><b>${state.installed.size}</b> voices installed</span>
        <span><b>${d.cores}</b> cores${d.mem ? ` · ${d.mem} GB` : ''}${q}</span>
        <span>${d.threads ? 'WASM threads' : 'single-thread WASM'} · ${d.simd ? 'SIMD' : 'no SIMD'}</span>
      </div>
      <div class="studio-row">
        <label class="opt-label" for="tierSel">Performance tier</label>
        <select class="select" id="tierSel">
          ${['minimal', 'low', 'mobile', 'standard', 'desktop', 'high'].map((t) => `<option value="${t}"${t === tier ? ' selected' : ''}>${t}${t === 'standard' ? ' (auto default)' : ''}</option>`).join('')}
        </select>
        <span class="opt-note">Chunk ${reader.limits.chars} chars · ${reader.limits.lookahead}s lookahead · max ${reader.limits.maxLoadedVoices} voice(s) in memory</span>
      </div>
      <div class="studio-row">
        <span class="opt-label">Sound</span>
        <button class="chip" data-act="best-voice" type="button">Use the least robotic voice</button>
        <span class="opt-note">int8 voices (heartnano) are the smallest and the most robotic. f32 voices (heart, amy, hfc, kristin) are 9–10 MB and full-bodied. The rate picker sits next to the voice picker.</span>
      </div>
      <div class="studio-row">
        <button class="chip" id="studioPersist" type="button">Keep models on this device</button>
        <button class="chip" id="studioClear" type="button">Clear voice cache</button>
        <a class="chip" href="models.html" target="_blank" rel="noopener">Models &amp; specs</a>
        <a class="chip" href="bench-tts.html" target="_blank" rel="noopener">Benchmark page</a>
        <span class="opt-note" id="studioStoreNote">Runtime: ${mb1(RUNTIME_BYTES)} MB once, shared by every sanoTTS voice.</span>
      </div>`;

    const cards = reader.models().map((m) => {
      const voices = reader.voices(m.id);
      const installedCount = m.id === 'sanotts'
        ? voices.filter((v) => state.installed.has(v.id)).length
        : m.id === 'urdu-nano' ? 1 : m.id === 'system' ? voices.length : voices.length;
      const bytes = m.id === 'sanotts'
        ? [...state.installed.values()].reduce((n, x) => n + x.bytes, 0)
        : m.weightsBytes || 0;
      const total = m.params ? `${num(m.params.min)}–${num(m.params.max)} params` : m.params === null ? 'platform' : '';
      const langList = (m.languages || []).map((l) => LANGUAGES[l] || l).join(', ');
      return `
        <article class="model-card${m.id === rec ? ' rec' : ''}">
          <div class="model-head">
            <h3>${esc(m.name)}</h3>
            ${m.id === rec ? '<span class="tag accent">recommended here</span>' : ''}
            <span class="tag">${esc(m.kind)}</span>
          </div>
          <p class="model-blurb">${esc(m.blurb)}</p>
          <dl class="model-specs">
            <div><dt>Parameters</dt><dd>${esc(total || '—')}</dd></div>
            <div><dt>Weights</dt><dd>${bytes ? kb(bytes) + ' installed' : m.weightsBytes ? kb(m.weightsBytes) : 'none — platform'}</dd></div>
            <div><dt>Runtime</dt><dd>${m.runtimeBytes ? kb(m.runtimeBytes) : '0 B'}</dd></div>
            <div><dt>Voices</dt><dd>${installedCount} of ${m.voices || voices.length}</dd></div>
            <div><dt>Languages</dt><dd>${esc(langList || 'platform voices')}</dd></div>
            <div><dt>Offline</dt><dd>${m.offline ? 'yes, once cached' : 'no'}</dd></div>
            <div><dt>License</dt><dd>${esc(m.license)}</dd></div>
            <div><dt>Source</dt><dd>${m.source ? `<a href="${esc(m.source)}" target="_blank" rel="noopener">${esc(m.source.replace(/^https?:\/\//, ''))}</a>` : '—'}</dd></div>
          </dl>
          <div class="model-actions">
            ${m.id === 'sanotts' ? `<button class="chip" data-act="install-small" data-model="sanotts" type="button">Install smallest voice</button>
              <button class="chip" data-act="tab" data-tab="voices" type="button">Pick a voice</button>` : ''}
            ${m.id === 'urdu-nano' ? '<button class="chip" data-act="builtin" type="button">Built in · 1.6 MB</button>' : ''}
            ${m.id === 'system' ? `<button class="chip" data-act="tab" data-tab="voices" type="button">${voices.length} platform voices</button>` : ''}
            ${m.imported ? '<button class="chip" data-act="tab" data-tab="custom" type="button">Manage import</button>' : ''}
          </div>
        </article>`;
    }).join('');

    ui.panes.models.innerHTML = head + `<div class="model-grid">${cards}</div>`;
    $('#tierSel')?.addEventListener('change', async (e) => {
      await reader.applyTier(e.target.value);
      setStatus(`Performance tier: ${e.target.value}.`);
      render();
    });
    $('#studioPersist')?.addEventListener('click', async () => {
      const ok = await persist();
      setStatus(ok ? 'Persistent storage granted — models survive eviction pressure.' : 'The browser declined persistent storage.', ok ? '' : 'err');
    });
    $('#studioClear')?.addEventListener('click', async () => {
      if (!confirm(`Remove ${mb1(installedBytes())} MB of cached voice weights? They re-download on next use.`)) return;
      await clearAll();
      await load();
      render();
      setStatus('Voice cache cleared.');
    });
  }

  /* ── voices pane ─────────────────────────────────────────── */

  function voiceRow(v) {
    const inst = state.installed.get(v.id);
    const isCustom = v.model !== 'sanotts';
    const measured = perfLabel('sanotts', v.id);
    const status = inst ? `<span class="dot ok"></span> ${kb(inst.bytes)}${measured ? `<br><em>${esc(measured)}</em>` : ''}` : '<span class="dot"></span> remote';
    const canSpeed = v.runtime === 'piperlite' || v.runtime === 'snt_nano';
    return `
      <tr data-voice="${esc(v.id)}">
        <td class="vname">${esc(v.name)}${v.profileId ? ' <span class="tag">custom</span>' : ''}</td>
        <td>${esc(v.langLabel || v.lang)}</td>
        <td>${v.params ? num(v.params) : '—'}</td>
        <td>${esc(v.precision)}${v.quality ? `<br><em class="muted">${esc(v.quality)}</em>` : ''}</td>
        <td>${v.bytes ? kb(v.bytes) : '0 B'}</td>
        <td class="vstatus">${status}</td>
        <td class="vact">
          <button class="chip" data-act="preview" data-model="${esc(v.model)}" data-voice="${esc(v.id)}" type="button">Preview</button>
          ${inst ? `<button class="chip" data-act="remove" data-model="${esc(v.model)}" data-voice="${esc(v.id)}" type="button">Remove</button>
            <button class="chip" data-act="unload" data-model="${esc(v.model)}" data-voice="${esc(v.id)}" type="button" title="Free this voice's memory without deleting its cached files">Unload</button>`
            : !isCustom && v.model !== 'system' ? `<button class="chip" data-act="install" data-model="${esc(v.model)}" data-voice="${esc(v.id)}" type="button">Download</button>` : ''}
          ${v.profileId ? `<button class="chip" data-act="del-profile" data-id="${esc(v.profileId)}" type="button">Delete</button>` : ''}
          ${canSpeed && v.model === 'sanotts' ? `<button class="chip" data-act="profile" data-model="${esc(v.model)}" data-voice="${esc(v.id)}" type="button">Make voice</button>` : ''}
        </td>
      </tr>`;
  }

  function renderVoices() {
    if (state.selected.model && ui.modelSel.value) state.selected.model = ui.modelSel.value;
    const model = state.selected.model;
    const list = reader.voices(model)
      .filter((v) => state.lang === 'all' || v.lang === state.lang)
      .filter((v) => state.gender === 'all' || (state.gender === 'male' ? v.gender === 'male' : v.gender !== 'male'));
    const langs = [...new Set(reader.voices(model).map((v) => v.lang))];
    const m = modelById(model) || state.custom.find((c) => c.id === model);
    const runtime = model === 'sanotts' ? mb1(RUNTIME_BYTES) + ' MB runtime' : model === 'urdu-nano' ? '1.6 MB vendored' : 'no download';
    ui.panes.voices.innerHTML = `
      <div class="studio-row">
        <div class="chips" id="langChips">
          <button class="chip${state.lang === 'all' ? ' on' : ''}" data-lang="all" type="button">All</button>
          ${langs.map((l) => `<button class="chip${state.lang === l ? ' on' : ''}" data-lang="${esc(l)}" type="button">${esc(LANGUAGES[l] || l)}</button>`).join('')}
        </div>
        <div class="chips" id="genderChips">
          <button class="chip${state.gender === 'all' ? ' on' : ''}" data-gender="all" type="button">All</button>
          <button class="chip${state.gender === 'male' ? ' on' : ''}" data-gender="male" type="button">Male</button>
          <button class="chip${state.gender === 'female' ? ' on' : ''}" data-gender="female" type="button">Female</button>
        </div>
        <span class="opt-note">${esc(m?.name || model)} · ${runtime}${model === 'sanotts' ? ' · ' + list.length + ' voices' : ''}${state.gender === 'male' && !list.length ? ' · no English male neural voice in this family — use Voice character “deep”' : ''}</span>
      </div>
      <div class="table-wrap"><table class="compare voices">
        <thead><tr><th>Voice</th><th>Language</th><th>Params</th><th>Precision</th><th>Weights</th><th>Status</th><th></th></tr></thead>
        <tbody>${list.map(voiceRow).join('') || '<tr><td colspan="7" class="opt-note">No voices here yet.</td></tr>'}</tbody>
      </table></div>
      <p class="sheet-note" id="voiceSizes"></p>`;
    const v = list.find((x) => x.id === ui.voiceSel.value) || list[0];
    if (v) {
      $('#voiceSizes').innerHTML = `Measured on the Hub: <b>${kb(v.bytes)}</b> of weight files` +
        (v.f32 ? ` · f32 ${mb1(v.f32)} MB · f16 ${mb1(v.f16)} MB · int8 ${mb1(v.int8)} MB · int4 ${mb1(v.int4)} MB (derived from ${num(v.params)} parameters)` : '');
    }
  }

  /* ── custom pane ─────────────────────────────────────────── */

  function readFileBytes(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(new Uint8Array(fr.result));
      fr.onerror = () => reject(fr.error);
      fr.readAsArrayBuffer(file);
    });
  }

  function renderCustom() {
    const samples = state.samples || [];
    const customModels = state.custom || [];
    const usage = customModels.reduce((n, m) => n + (m.bytes || 0), 0)
      + samples.reduce((n, s) => n + (s.blob?.size || 0), 0);
    ui.panes.custom.innerHTML = `
      <div class="studio-grid">
        <section class="mini-card">
          <h3>Import a voice pack</h3>
          <p class="opt-note">The format this app can actually run: <code>meta.json</code> + a front blob + a decoder blob from sanoTTS / piperlite. Every field is re-checked against the bytes.</p>
          <label class="field">
            <span class="opt-label">Pack files <em>meta.json + blobs</em></span>
            <input class="input" id="packFiles" type="file" multiple accept=".json,.bin">
          </label>
          <label class="field">
            <span class="opt-label">Voice name</span>
            <input class="input" id="packName" type="text" placeholder="My voice">
          </label>
          <div class="studio-row">
            <button class="chip" id="packValidate" type="button">Validate &amp; add</button>
            <span class="opt-note" id="packOut"></span>
          </div>
        </section>

        <section class="mini-card">
          <h3>Import from a URL</h3>
          <p class="opt-note">A voice directory that serves <code>meta.json</code>, <code>front_*.bin</code> and <code>dec_*.bin</code> with CORS. Nothing is executed — the blobs are data for the vendored runtime.</p>
          <label class="field">
            <span class="opt-label">Directory URL</span>
            <input class="input" id="packUrl" type="url" placeholder="https://example.com/voices/myvoice/">
          </label>
          <label class="field">
            <span class="opt-label">Name <em>optional</em></span>
            <input class="input" id="packUrlName" type="text" placeholder="taken from meta.json">
          </label>
          <div class="studio-row">
            <button class="chip" id="packUrlAdd" type="button">Fetch &amp; validate</button>
            <span class="opt-note" id="packUrlOut"></span>
          </div>
        </section>

        <section class="mini-card">
          <h3>Inspect an ONNX model</h3>
          <p class="opt-note">Reads the file's real metadata — opset, initializers, parameter count, inputs and outputs — without a runtime. It will not claim the model can speak.</p>
          <label class="field">
            <span class="opt-label">model.onnx</span>
            <input class="input" id="onnxFile" type="file" accept=".onnx">
          </label>
          <div class="studio-row">
            <button class="chip" id="onnxInspect" type="button">Inspect</button>
            <span class="opt-note" id="onnxOut"></span>
          </div>
        </section>

        <section class="mini-card">
          <h3>Record a voice sample</h3>
          <p class="opt-note">Kept on this device. No integrated model can clone a voice today: sanoTTS has no speaker encoder. pocket-tts and KittenTTS 2 can clone but are not browser-ready here, so a sample is stored for a future compatible model rather than pretending.</p>
          <div class="studio-row">
            <button class="chip" id="sampleRec" type="button">● Record</button>
            <button class="chip" id="sampleStop" type="button" hidden>■ Stop</button>
            <label class="field" style="margin:0">
              <span class="opt-label">…or upload</span>
              <input class="input" id="sampleFile" type="file" accept="audio/*">
            </label>
          </div>
          <label class="opt-label" style="display:flex;gap:6px;align-items:center;margin-top:8px">
            <input type="checkbox" id="samplePermit"> I have permission to use this recording.
          </label>
          <p class="opt-note" id="sampleOut"></p>
        </section>
      </div>

      <h3 class="studio-h">Installed custom models</h3>
      <div class="table-wrap"><table class="compare">
        <thead><tr><th>Name</th><th>Format</th><th>Voices</th><th>Size</th><th>Status</th><th></th></tr></thead>
        <tbody>${customModels.map((m) => `
          <tr>
            <td>${esc(m.name)}</td>
            <td>${esc(m.format || 'voice pack')}</td>
            <td>${(m.voices || []).map((v) => esc(v.name || v.key)).join(', ') || '—'}</td>
            <td>${kb(m.bytes || 0)}</td>
            <td>${m.runnable ? '<span class="dot ok"></span> runnable' : 'inspect only'}</td>
            <td><button class="chip" data-act="del-model" data-id="${esc(m.id)}" type="button">Delete</button></td>
          </tr>`).join('') || '<tr><td colspan="6" class="opt-note">Nothing imported yet.</td></tr>'}</tbody>
      </table></div>

      <h3 class="studio-h">Saved voice profiles</h3>
      <div class="table-wrap"><table class="compare">
        <thead><tr><th>Name</th><th>Base</th><th>Language</th><th>Speed</th><th></th></tr></thead>
        <tbody>${(state.profiles || []).map((p) => `
          <tr>
            <td>${esc(p.name)}</td>
            <td>${esc(p.model)} · ${esc(p.voice)}</td>
            <td>${esc(LANGUAGES[p.lang] || p.lang || '—')}</td>
            <td>${p.lengthScale ? Number(p.lengthScale).toFixed(2) : 'model default'}</td>
            <td>
              <button class="chip" data-act="preview-profile" data-id="${esc(p.id)}" type="button">Preview</button>
              <button class="chip" data-act="edit-profile" data-id="${esc(p.id)}" type="button">Edit</button>
              <button class="chip" data-act="del-profile" data-id="${esc(p.id)}" type="button">Delete</button>
            </td>
          </tr>`).join('') || '<tr><td colspan="5" class="opt-note">No custom voices yet — pick a voice and “Make voice”.</td></tr>'}</tbody>
      </table></div>

      <h3 class="studio-h">Saved samples</h3>
      <div class="table-wrap"><table class="compare">
        <thead><tr><th>Name</th><th>Length</th><th>Rate</th><th>Status</th><th></th></tr></thead>
        <tbody>${samples.map((s) => `
          <tr>
            <td>${esc(s.name)}</td>
            <td>${s.seconds ? s.seconds.toFixed(1) + ' s' : '—'}</td>
            <td>${s.sampleRate ? Math.round(s.sampleRate) + ' Hz' : '—'}</td>
            <td>${s.usable ? 'usable for cloning' : 'waiting for a cloning model'}</td>
            <td><button class="chip" data-act="del-sample" data-id="${esc(s.id)}" type="button">Delete</button></td>
          </tr>`).join('') || '<tr><td colspan="5" class="opt-note">No samples stored.</td></tr>'}</tbody>
      </table></div>

      <p class="sheet-note">Stored locally: ${mb1(usage)} MB of imported packs and samples. Voice weights live in the Cache API; packs and profiles in IndexedDB.</p>`;
    wireCustom();
  }

  function packOut(node, text, kind = '') {
    if (!node) return;
    node.textContent = text;
    node.style.color = kind === 'err' ? 'var(--danger)' : kind === 'ok' ? 'var(--accent)' : '';
  }

  async function addPack({ metaText, files, name, sourceUrl }) {
    const check = await validateVoicePack({ metaText, files, name, sourceUrl });
    if (!check.ok) {
      const err = new Error(check.errors.join(' · '));
      err.warnings = check.warnings;
      throw err;
    }
    const meta = check.meta;
    const front = new Uint8Array(files[check.descriptor.front] || files[meta.front]);
    const dec = new Uint8Array(files[check.descriptor.dec] || files[meta.dec]);
    const id = `cm-${Date.now().toString(36)}`;
    const model = {
      id,
      name: name || meta.name || check.descriptor.key,
      version: meta.version || 'imported',
      format: 'sanoTTS/piperlite voice pack',
      architecture: meta.runtime === 'snt_nano' ? 'snt_nano' : 'piperlite',
      params: check.descriptor.params || null,
      quantization: check.descriptor.precision,
      bytes: front.length + dec.length,
      languages: [check.descriptor.lang],
      license: meta.license || 'user-supplied',
      sourceUrl: sourceUrl || '',
      runnable: true,
      voices: [{
        ...check.descriptor,
        meta,
        front: front.buffer,
        dec: dec.buffer,
        bytes: front.length + dec.length,
        params: check.descriptor.params || null,
      }],
    };
    await saveCustomModel(model);
    return { model, warnings: check.warnings };
  }

  function wireCustom() {
    const pane = ui.panes.custom;

    $('#packValidate', pane)?.addEventListener('click', async () => {
      const input = $('#packFiles', pane);
      const out = $('#packOut', pane);
      if (!input.files?.length) { packOut(out, 'Pick meta.json and the two blobs first.', 'err'); return; }
      const files = {};
      let metaText = null;
      for (const f of input.files) {
        const bytes = await readFileBytes(f);
        if (/meta\.json$/i.test(f.name)) metaText = new TextDecoder().decode(bytes);
        else files[f.name] = bytes;
      }
      if (!metaText) { packOut(out, 'No meta.json among those files.', 'err'); return; }
      packOut(out, 'Validating…');
      try {
        const { warnings } = await addPack({ metaText, files, name: $('#packName', pane).value.trim() });
        await load();
        render();
        setStatus('Voice pack added.');
        packOut($('#packOut'), warnings.length ? 'Added — ' + warnings.join(' · ') : 'Added.', warnings.length ? '' : 'ok');
      } catch (err) {
        packOut(out, err.message, 'err');
      }
    });

    $('#packUrlAdd', pane)?.addEventListener('click', async () => {
      const out = $('#packUrlOut', pane);
      const base = $('#packUrl', pane).value.trim();
      if (!base) { packOut(out, 'Paste a directory URL.', 'err'); return; }
      packOut(out, 'Fetching meta.json…');
      try {
        const dir = base.endsWith('/') ? base : base + '/';
        const r = await fetch(dir + 'meta.json');
        if (!r.ok) throw new Error(`meta.json: HTTP ${r.status}`);
        const metaText = await r.text();
        const meta = JSON.parse(metaText);
        const frontName = meta.front || (meta.weights === 'int8' ? 'front_q8.bin' : `front_${meta.weights || 'f32'}.bin`);
        const decName = meta.dec || (meta.weights === 'int8' ? 'model_q8.bin' : `dec_${meta.weights || 'f32'}.bin`);
        packOut(out, `Fetching ${frontName} + ${decName}…`);
        const [f, d] = await Promise.all([fetch(dir + frontName), fetch(dir + decName)]);
        if (!f.ok || !d.ok) throw new Error(`blobs: HTTP ${f.status}/${d.status}`);
        const files = { [frontName]: await f.arrayBuffer(), [decName]: await d.arrayBuffer() };
        const { warnings } = await addPack({ metaText, files, name: $('#packUrlName', pane).value.trim(), sourceUrl: dir });
        await load();
        render();
        setStatus('Voice pack imported from URL.');
        packOut($('#packUrlOut'), warnings.length ? 'Added — ' + warnings.join(' · ') : 'Added.', warnings.length ? '' : 'ok');
      } catch (err) {
        packOut(out, err.message, 'err');
      }
    });

    $('#onnxInspect', pane)?.addEventListener('click', async () => {
      const out = $('#onnxOut', pane);
      const file = $('#onnxFile', pane).files?.[0];
      if (!file) { packOut(out, 'Pick an .onnx file.', 'err'); return; }
      try {
        const bytes = await readFileBytes(file);
        const info = inspectOnnx(bytes);
        const verdict = onnxVerdict(info);
        const record = {
          id: `cm-${Date.now().toString(36)}`,
          name: file.name,
          version: 'inspected',
          format: 'ONNX',
          architecture: (info.ops || []).slice(0, 4).join('+') || 'graph',
          params: info.params,
          quantization: '—',
          bytes: bytes.length,
          languages: [],
          license: 'user-supplied',
          sourceUrl: '',
          runnable: false,
          onnx: {
            irVersion: info.irVersion, producer: info.producer, opset: info.opset,
            inputs: info.inputs, outputs: info.outputs, initializers: info.initializers,
            params: info.params, weightBytes: info.weightBytes, nodeCount: info.nodeCount,
            external: info.external, verdict,
          },
          voices: [],
        };
        await saveCustomModel(record);
        await load();
        render();
        packOut($('#onnxOut'), `Read ${num(info.params)} parameters, opset ${info.opset.map((o) => o.version).join('/')}. ${verdict.reason}`, '');
        setStatus('ONNX inspected and saved as metadata.');
      } catch (err) {
        packOut(out, err.message, 'err');
      }
    });

    wireRecorder(pane);
  }

  /* ── sample recording ────────────────────────────────────── */

  function wireRecorder(pane) {
    const out = $('#sampleOut', pane);
    let rec = null;
    let chunks = [];

    $('#sampleRec', pane)?.addEventListener('click', async () => {
      if (!navigator.mediaDevices?.getUserMedia) { packOut(out, 'This browser has no microphone API.', 'err'); return; }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        rec = new MediaRecorder(stream);
        chunks = [];
        rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
        rec.onstop = async () => {
          stream.getTracks().forEach((t) => t.stop());
          await storeSample(new Blob(chunks, { type: rec.mimeType || 'audio/webm' }), 'Recording');
        };
        rec.start();
        $('#sampleRec', pane).hidden = true;
        $('#sampleStop', pane).hidden = false;
        packOut(out, 'Recording — read one sentence, 5–30 seconds.');
      } catch (err) {
        packOut(out, err.message, 'err');
      }
    });

    $('#sampleStop', pane)?.addEventListener('click', () => {
      rec?.stop();
      $('#sampleRec', pane).hidden = false;
      $('#sampleStop', pane).hidden = true;
    });

    $('#sampleFile', pane)?.addEventListener('change', async (e) => {
      const f = e.target.files?.[0];
      if (f) await storeSample(f, f.name.replace(/\.[a-z0-9]+$/i, ''));
    });

    async function storeSample(blob, name) {
      if (!$('#samplePermit', pane)?.checked) {
        packOut(out, 'Tick the permission box first — samples are voice data.', 'err');
        return;
      }
      try {
        const buf = await blob.arrayBuffer();
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        const audio = await ctx.decodeAudioData(buf.slice(0));
        const seconds = audio.duration;
        const rate = audio.sampleRate;
        // Level check on the mono mix: a silent or clipped take is not a
        // usable reference, and saying so now is cheaper than later.
        const data = audio.getChannelData(0);
        let peak = 0;
        let sum = 0;
        for (let i = 0; i < data.length; i += 8) {
          const v = Math.abs(data[i]);
          if (v > peak) peak = v;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / Math.ceil(data.length / 8));
        await ctx.close();
        const problems = [];
        if (seconds < 3) problems.push('shorter than 3 s');
        if (peak < 0.05) problems.push('too quiet');
        if (peak > 0.999) problems.push('clipped');
        await saveSample({
          id: `sm-${Date.now().toString(36)}`,
          name, blob, seconds, sampleRate: rate, peak, rms,
          permission: true,
          usable: problems.length === 0,
          problems,
        });
        await load();
        render();
        packOut($('#sampleOut'), problems.length
          ? `Stored, but not usable: ${problems.join(', ')}.`
          : `Stored — ${seconds.toFixed(1)} s at ${Math.round(rate)} Hz, peak ${peak.toFixed(2)}.`, problems.length ? 'err' : 'ok');
      } catch (err) {
        packOut(out, 'Could not decode that audio: ' + err.message, 'err');
      }
    }
  }

  /* ── bench pane ──────────────────────────────────────────── */

  function benchCandidates() {
    const list = [];
    for (const [key, inst] of state.installed) {
      list.push({ model: 'sanotts', voice: key, bytes: inst.bytes });
    }
    for (const m of state.custom) {
      for (const v of m.voices || []) list.push({ model: m.id, voice: v.key, bytes: v.bytes || 0 });
    }
    list.push({ model: 'urdu-nano', voice: 'urdu-nano', bytes: 1653883 });
    if (reader.systemVoices().length) list.push({ model: 'system', voice: reader.systemVoices()[0].name, bytes: 0 });
    return list;
  }

  function renderBench() {
    const cands = benchCandidates();
    const text = getText()?.slice(0, 260) || 'The quick brown fox jumps over the lazy dog, and then reads the page aloud.';
    ui.panes.bench.innerHTML = `
      <label class="field">
        <span class="opt-label">Text <em>the same input for every voice</em></span>
        <textarea class="input textarea" id="benchText" rows="3">${esc(text)}</textarea>
      </label>
      <div class="chips" id="benchPick">
        ${cands.map((c, i) => `<label class="chip pick"><input type="checkbox" value="${esc(c.model)}::${esc(c.voice)}" ${i < 4 ? 'checked' : ''}> ${esc(c.voice)} <em>${esc(c.model)}</em></label>`).join('') || '<span class="opt-note">Install a voice first.</span>'}
      </div>
      <div class="studio-row">
        <button class="chip on" id="benchRun" type="button">Run benchmark</button>
        <button class="chip" id="benchCopy" type="button" hidden>Copy table</button>
        <button class="chip" id="benchJson" type="button" hidden>Download JSON</button>
        <span class="opt-note" id="benchOut"></span>
      </div>
      <div id="benchResults"></div>
      <p class="sheet-note">RTF = synthesis time ÷ audio duration; below 1.0 is faster than real time. “Ready” is call start to first PCM sample — playback starts right after. Heap is a JS-heap reading, marked n/a where the browser does not expose it.</p>`;
    wireBench();
  }

  function wireBench() {
    const pane = ui.panes.bench;
    $('#benchRun', pane)?.addEventListener('click', async () => {
      const text = $('#benchText', pane).value.trim();
      const picks = $$('#benchPick input:checked', pane).map((i) => {
        const [model, voice] = i.value.split('::');
        return { model, voice };
      });
      if (!picks.length) { $('#benchOut', pane).textContent = 'Pick at least one voice.'; return; }
      const out = $('#benchOut', pane);
      $('#benchRun', pane).disabled = true;
      try {
        state.bench = await benchmarkAll(reader, {
          text, voices: picks, repeats: 2,
          onProgress: (p) => { out.textContent = `Running ${p.index + 1}/${p.total} · ${p.voice}…`; },
        });
        renderBenchResults(pane);
        out.textContent = 'Done — measured in this tab.';
        $('#benchCopy', pane).hidden = false;
        $('#benchJson', pane).hidden = false;
      } catch (err) {
        out.textContent = err.message || String(err);
      } finally {
        $('#benchRun', pane).disabled = false;
      }
    });
    $('#benchCopy', pane)?.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(benchTable(state.bench)); $('#benchOut', pane).textContent = 'Table copied.'; }
      catch { $('#benchOut', pane).textContent = 'Clipboard blocked.'; }
    });
    $('#benchJson', pane)?.addEventListener('click', () => {
      const blob = new Blob([JSON.stringify({ measuredAt: new Date().toISOString(), device: state.device, results: state.bench }, null, 1)], { type: 'application/json' });
      const a = el('a', { href: URL.createObjectURL(blob), download: 'unfold-voices-bench.json' });
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    });
  }

  function renderBenchResults(pane) {
    const rows = state.bench.map((r) => (r.error
      ? `<tr><td>${esc(r.model)}</td><td>${esc(r.voice)}</td><td colspan="8" class="bad">${esc(r.error)}</td></tr>`
      : `<tr>
          <td>${esc(r.model)}</td>
          <td>${esc(r.voice)}</td>
          <td>${(r.bytes / 1048576).toFixed(2)}</td>
          <td>${Math.round(r.fetchMs)}${r.cached ? ' <em>cached</em>' : ''}</td>
          <td>${r.g2pMs == null ? '—' : Math.round(r.g2pMs)}</td>
          <td>${Math.round(r.synthMs || 0)}</td>
          <td>${r.seconds ? r.seconds.toFixed(2) : '—'}</td>
          <td>${r.rtf ? r.rtf.toFixed(3) : '—'}</td>
          <td>${Math.round(r.readyMs || 0)}</td>
          <td>${r.heapDeltaMB == null ? 'n/a' : r.heapDeltaMB.toFixed(1)}</td>
        </tr>`)).join('');
    $('#benchResults', pane).innerHTML = `
      <div class="table-wrap"><table class="compare">
        <thead><tr><th>Model</th><th>Voice</th><th>MB</th><th>Fetch ms</th><th>G2P ms</th><th>Synth ms</th><th>Audio s</th><th>RTF</th><th>Ready ms</th><th>Heap MB</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>`;
  }

  /* ── actions ─────────────────────────────────────────────── */

  async function install(model, voice, btn) {
    if (state.busy) { state.abort?.abort(); return; }
    state.busy = true;
    const label = btn?.textContent;
    state.abort = new AbortController();
    if (btn) { btn.disabled = false; btn.textContent = 'Cancel'; btn.dataset.cancel = '1'; }
    try {
      await reader.prefetch(model, voice, {
        signal: state.abort.signal,
        onProgress: (p) => {
          if (btn && p?.pct !== undefined) btn.textContent = Math.round(p.pct * 100) + '%';
          setStatus(p?.total ? `Downloading ${voice} · ${mb1(p.loaded || 0)}/${mb1(p.total)} MB` : `Downloading ${voice}…`);
        },
      });
      await load();
      render();
      setStatus(`${voice} is installed — it works offline now.`);
    } catch (err) {
      if (err.name === 'AbortError') setStatus('Download cancelled. Nothing half-written was kept.');
      else setStatus(err.message || 'Download failed.', 'err');
    } finally {
      state.busy = false;
      state.abort = null;
      if (btn) { btn.disabled = false; btn.textContent = label || 'Download'; delete btn.dataset.cancel; }
    }
  }

  async function preview({ model, voice }) {
    try {
      const words = scriptLang(model) === 'ur'
        ? 'یہ آواز ایسی سنائی دیتی ہے۔'
        : 'This is how this voice sounds.';
      await reader.speak(words, { model, voice, rate: Number(document.querySelector('#rateSel')?.value) || 1 });
    } catch (err) {
      setStatus(err.message || 'Preview failed.', 'err');
    }
  }

  function scriptLang(model) {
    if (model === 'urdu-nano') return 'ur';
    return 'en';
  }

  function makeProfile(model, voice) {
    const name = prompt('Name this voice:', `${voice} (mine)`);
    if (!name) return;
    const speed = prompt('Speaking rate (1 = the model default, larger is slower):', '1.0');
    const lengthScale = Number(speed);
    const base = reader.voices(model).find((v) => v.id === voice);
    saveProfile({
      id: `vp-${Date.now().toString(36)}`,
      name,
      model,
      voice,
      lang: base?.lang || 'en',
      langLabel: base?.langLabel || base?.lang || '',
      lengthScale: Number.isFinite(lengthScale) ? lengthScale : null,
    }).then(async () => {
      await load();
      render();
      populateSelects();
      setStatus(`Saved voice profile “${name}”.`);
    });
  }

  /* ── render/dispatch ────────────────────────────────────── */

  function render() {
    if (!state.device) return;
    if (state.tab === 'models') renderModels();
    else if (state.tab === 'voices') renderVoices();
    else if (state.tab === 'custom') renderCustom();
    else renderBench();
    $$('button[data-studio]', ui.tabs).forEach((b) => b.classList.toggle('on', b.dataset.studio === state.tab));
    for (const [k, node] of Object.entries(ui.panes)) node.hidden = k !== state.tab;
  }

  async function open(tab) {
    if (tab) state.tab = tab;
    if (!ui.sheet.open) ui.sheet.showModal();
    ui.sheet.dataset.state = 'loading';
    await load();
    populateSelects();
    render();
    delete ui.sheet.dataset.state;
  }

  ui.tabs.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-studio]');
    if (!b) return;
    state.tab = b.dataset.studio;
    render();
  });
  ui.close.addEventListener('click', () => ui.sheet.close());
  ui.sheet.addEventListener('click', (e) => { if (e.target === ui.sheet) ui.sheet.close(); });

  ui.sheet.addEventListener('click', async (e) => {
    const lang = e.target.closest('button[data-lang]');
    if (lang) { state.lang = lang.dataset.lang; render(); return; }
    const gen = e.target.closest('button[data-gender]');
    if (gen) { state.gender = gen.dataset.gender; render(); return; }
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'tab') { state.tab = btn.dataset.tab; render(); }
    else if (act === 'install') await install(btn.dataset.model, btn.dataset.voice, btn);
    else if (act === 'unload') {
      await reader.unload(btn.dataset.model, btn.dataset.voice);
      setStatus('Voice unloaded from memory — its cached files are still on disk.');
    }
    else if (act === 'install-small') await install('sanotts', 'heartnano-dsp', btn);
    else if (act === 'builtin') setStatus('Nano Urdu ships with the app — no download.');
    else if (act === 'best-voice') {
      const lang = state.selected.lang || 'en';
      const pool = reader.voices(state.selected.model || 'sanotts').filter((v) => v.lang === lang);
      // Rank by what actually helps: a full-precision voice first, then the
      // one the catalogue marks as fuller, then size. int8 is last whatever
      // its parameter count, because quantization is what makes it buzz.
      const score = (v) => (/fuller/.test(v.quality || '') ? 3 : 0)
        + (v.precision && v.precision !== 'int8' ? 2 : 0)
        + Math.min(1, (v.params || 0) / 2_000_000);
      const best = pool.slice().sort((a, b) => score(b) - score(a))[0];
      if (best) {
        state.selected = { model: best.model, voice: best.id, lang: best.lang || lang };
        saveChoice();
        populateSelects();
        onVoiceChanged?.(state.selected);
        setStatus(`Voice: ${best.name} · ${best.quality || best.precision}.`);
        render();
      } else setStatus('No alternative voice for this language — try another model.', 'err');
    }
    else if (act === 'preview') await preview({ model: btn.dataset.model, voice: btn.dataset.voice });
    else if (act === 'preview-profile') {
      const p = state.profiles.find((x) => x.id === btn.dataset.id);
      if (p) await preview({ model: p.model, voice: `profile:${p.id}` });
    } else if (act === 'profile') makeProfile(btn.dataset.model, btn.dataset.voice);
    else if (act === 'edit-profile') {
      const p = state.profiles.find((x) => x.id === btn.dataset.id);
      if (!p) return;
      const name = prompt('Voice name:', p.name);
      if (!name) return;
      const speed = prompt('Speaking rate (1 = default, larger is slower):', String(p.lengthScale ?? 1));
      await saveProfile({ ...p, name, lengthScale: Number.isFinite(Number(speed)) ? Number(speed) : p.lengthScale });
      await load(); render(); populateSelects(); setStatus('Voice profile updated.');
    } else if (act === 'remove') {
      const voice = SANOTTS_VOICES.find((v) => v.key === btn.dataset.voice);
      if (!voice) return;
      await removeVoice(voice);
      await load();
      render();
      setStatus('Voice removed from this device.');
    } else if (act === 'del-model') {
      if (!confirm('Delete this imported model from this device?')) return;
      await deleteCustomModel(btn.dataset.id);
      await load(); render(); setStatus('Imported model deleted.');
    } else if (act === 'del-profile') {
      await deleteProfile(btn.dataset.id);
      await load(); render(); populateSelects(); setStatus('Voice profile deleted.');
    } else if (act === 'del-sample') {
      await deleteSample(btn.dataset.id);
      await load(); render();
    }
  });

  ui.modelSel.addEventListener('change', () => {
    state.selected = { model: ui.modelSel.value, voice: null, lang: null };
    populateLangs();
    populateVoices();
    saveChoice();
    if (ui.sheet.open) render();
    onVoiceChanged?.(state.selected);
  });
  ui.langSel.addEventListener('change', () => {
    state.selected.lang = ui.langSel.value;
    state.selected.voice = null;
    populateVoices();
    saveChoice();
    if (ui.sheet.open) render();
    onVoiceChanged?.(state.selected);
  });
  ui.voiceSel.addEventListener('change', () => {
    state.selected.voice = ui.voiceSel.value;
    const v = reader.voices(ui.modelSel.value).find((x) => x.id === state.selected.voice);
    if (v?.lang && v.lang !== state.selected.lang) {
      state.selected.lang = v.lang;
      ui.langSel.value = v.lang;
    }
    if (/robotic/.test(v?.quality || '')) {
      setStatus(`${v.name} is the int8 voice — the fastest and the most robotic. Try “Use the least robotic voice” in the studio.`);
    }
    onVoiceChanged?.(state.selected);
  });


  /** Set the model/language/voice from outside (the page picks a default). */
  function select({ model, voice, lang } = {}) {
    if (model) state.selected.model = model;
    ui.modelSel.value = state.selected.model;
    state.selected.lang = lang || null;
    populateLangs();
    if (voice) {
      const all = reader.voices(state.selected.model);
      const hit = all.find((v) => v.id === voice) || all.find((v) => v.lang === state.selected.lang) || all[0];
      if (hit) {
        state.selected.voice = hit.id;
        if (hit.lang) { state.selected.lang = hit.lang; ui.langSel.value = hit.lang; populateVoices(); }
      }
    }
    if (ui.voiceSel.options.length) state.selected.voice = ui.voiceSel.value;
    if (ui.sheet.open) render();
    onVoiceChanged?.(state.selected);
  }

  return {
    open,
    render,
    load,
    populateSelects,
    select,
    get hasSavedChoice() { return !!readSaved(); },
    get selection() { return state.selected; },
    state,
    async refreshStorage() {
      state.installed = await installedVoices(SANOTTS_VOICES);
      state.storage = await storageSummary();
    },
    get selection() { return state.selected; },
  };
}

export { MODELS, RUNTIME_BYTES, actualBytes };
