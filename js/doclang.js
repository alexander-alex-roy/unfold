/* DocLang / DocTags → blocks → Markdown, HTML, JSON.
   Written by hand, no dependencies. Tolerant of truncated model output. */

const INLINE = new Set([
  'bold', 'italic', 'underline', 'strike', 'mark', 'sub', 'sup',
  'code', 'math', 'latex', 'link', 'br', 'b', 'i', 'u', 'em', 'strong', 'span',
]);

const HEADING = /^section_header_level_([1-6])$/;

const KIND = {
  title: 'title',
  text: 'text',
  section_header_level_1: 'heading', section_header_level_2: 'heading',
  section_header_level_3: 'heading', section_header_level_4: 'heading',
  section_header_level_5: 'heading', section_header_level_6: 'heading',
  list_item: 'list_item',
  ordered_list: 'ol', unordered_list: 'ul',
  table: 'table', otsl: 'otsl',
  formula: 'formula', code: 'code',
  picture: 'picture', caption: 'caption',
  page_header: 'page_header', page_footer: 'page_footer', footnote: 'footnote',
  checkbox_selected: 'checkbox', checkbox_unselected: 'checkbox',
  reference: 'reference', document_index: 'index', key_value_region: 'kv',
  doctag: 'root', doclang: 'root', document: 'root',
};

const VOID = new Set(['nl', 'fcel', 'ched', 'rhed', 'srow', 'ecel', 'lcel', 'ucel', 'xcel']);

const LOC = /^loc_?(\d+)$/i;
const TAG = /^\/?[a-zA-Z][\w-]*$/;

function tokenize(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt === -1) { out.push({ k: 'text', v: src.slice(i) }); break; }
    if (lt > i) out.push({ k: 'text', v: src.slice(i, lt) });
    const gt = src.indexOf('>', lt);
    if (gt === -1) { out.push({ k: 'text', v: src.slice(lt) }); break; }
    const raw = src.slice(lt + 1, gt).trim();
    const bare = raw.replace(/\/$/, '').split(/\s/)[0];
    if (!TAG.test(bare) && !LOC.test(bare) && bare !== '|end_of_text|') {
      out.push({ k: 'text', v: src.slice(lt, gt + 1) });
    } else if (bare === '|end_of_text|' || raw.startsWith('|')) {
      out.push({ k: 'stop' });
    } else {
      out.push({ k: 'tag', v: raw, name: bare.replace(/^\//, ''), close: raw.startsWith('/'), self: raw.endsWith('/') });
    }
    i = gt + 1;
  }
  return out;
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/* ── inline formatting ───────────────────────────────────── */

function inlineNodes(nodes) {
  const out = [];
  const walk = (list, style) => {
    for (const n of list) {
      if (n.kind === 'inline') {
        if (n.v) out.push({ ...style, v: n.v });
      } else if (INLINE.has(n.type)) {
        const next = { ...style };
        if (n.type === 'bold' || n.type === 'b' || n.type === 'strong') next.b = 1;
        else if (n.type === 'italic' || n.type === 'i' || n.type === 'em') next.i = 1;
        else if (n.type === 'underline' || n.type === 'u') next.u = 1;
        else if (n.type === 'strike') next.s = 1;
        else if (n.type === 'mark') next.m = 1;
        else if (n.type === 'sub') next.sub = 1;
        else if (n.type === 'sup') next.sup = 1;
        else if (n.type === 'code') next.c = 1;
        else if (n.type === 'math' || n.type === 'latex') next.math = 1;
        else if (n.type === 'link') next.href = n.attrs?.href || '';
        walk(n.children, next);
      } else if (n.children) {
        walk(n.children, style);
      }
    }
  };
  walk(nodes, {});
  return out;
}

/* De-hyphenate OCR line breaks: a page breaks "calcu-lations" across lines and
   the model reports it as "calcu- lations". Joining it is what a reader expects
   in the preview, the Markdown, the JSON and the speech. Only a lowercase
   continuation is joined, so "2026- Q3" and "COVID- 19" keep their hyphen. */
const rejoinHyphen = (s) => s.replace(/(\p{Ll})-[ \t\u00a0]+(\p{Ll})/gu, '$1$2');

const clean = (s) => rejoinHyphen(String(s).replace(/\s+/g, ' ')).trim();

function inlineText(nodes) {
  return clean(inlineNodes(nodes).map((n) => n.v).join(''));
}

function inlineMd(nodes) {
  const out = inlineNodes(nodes).map((n) => {
    let t = n.v.replace(/([\\`*_[\]#])/g, '\\$1');
    if (n.c) t = '`' + n.v + '`';
    if (n.math) t = '$' + n.v + '$';
    if (n.b) t = `**${t}**`;
    if (n.i) t = `*${t}*`;
    if (n.s) t = `~~${t}~~`;
    if (n.sub) t = `<sub>${t}</sub>`;
    if (n.sup) t = `<sup>${t}</sup>`;
    if (n.href) t = `[${t}](${n.href})`;
    return t;
  }).join('').replace(/[ \t]+/g, ' ').trim();
  return rejoinHyphen(out);
}

function inlineHtml(nodes) {
  const out = inlineNodes(nodes).map((n) => {
    let t = esc(n.v);
    if (n.c) t = `<code>${t}</code>`;
    if (n.math) t = `<span class="math">${t}</span>`;
    if (n.b) t = `<strong>${t}</strong>`;
    if (n.i) t = `<em>${t}</em>`;
    if (n.u) t = `<u>${t}</u>`;
    if (n.s) t = `<s>${t}</s>`;
    if (n.m) t = `<mark>${t}</mark>`;
    if (n.sub) t = `<sub>${t}</sub>`;
    if (n.sup) t = `<sup>${t}</sup>`;
    if (n.href) t = `<a href="${esc(n.href)}" target="_blank" rel="noopener">${t}</a>`;
    return t;
  }).join('');
  return rejoinHyphen(out);
}

/* ── parser ──────────────────────────────────────────────── */

function parseOtsl(innerTokens) {
  const rows = [];
  let row = [];
  let cell = null;
  const flushCell = () => { if (cell) { row.push(cell); cell = null; } };
  const flushRow = () => {
    flushCell();
    if (row.length) rows.push(row);
    row = [];
  };
  for (const t of innerTokens) {
    if (t.k === 'tag' && VOID.has(t.name)) {
      if (t.name === 'nl') flushRow();
      else { flushCell(); cell = { type: t.name, bbox: [], nodes: [] }; }
    } else if (t.k === 'tag' && LOC.test(t.name)) {
      if (cell && cell.bbox.length < 4) cell.bbox.push(+t.name.match(LOC)[1]);
    } else if (cell) {
      cell.nodes.push(t.k === 'text' ? { kind: 'inline', v: t.v } : tagNode(t));
    }
  }
  flushRow();
  return rows;
}

function tagNode(t) {
  return { type: t.name, children: [], attrs: {} };
}

export function parseDocLang(src) {
  const tokens = tokenize(src.replace(/^\uFEFF/, ''));
  const root = { type: 'root', children: [], bbox: [], attrs: {} };
  const stack = [root];
  let locBuf = [];
  let inTable = 0;

  const openElement = (t) => {
    const type = t.name;
    const kind = KIND[type] || (HEADING.test(type) ? 'heading' : null);
    if (type === 'otsl') { inTable++; }
    const node = { type, kind, children: [], bbox: [], attrs: {} };
    const top = stack[stack.length - 1];
    // model sometimes omits a closing tag for the same block type
    if (kind && top.kind === kind && type !== 'list_item' && type !== 'text') {
      stack.pop();
      stack[stack.length - 1].children.push(top);
    }
    stack.push(node);
    locBuf = node.bbox;
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.k === 'stop') break;

    if (t.k === 'text') {
      const top = stack[stack.length - 1];
      if (t.v.trim()) top.children.push({ kind: 'inline', v: t.v });
      continue;
    }
    if (t.k !== 'tag') continue;

    if (LOC.test(t.name)) {
      const v = +t.name.match(LOC)[1];
      if (locBuf && locBuf.length < 4) locBuf.push(v);
      continue;
    }
    if (VOID.has(t.name)) continue; // stray table tokens outside a table

    if (t.close) {
      for (let s = stack.length - 1; s > 0; s--) {
        if (stack[s].type === t.name) {
          const node = stack[s];
          stack.length = s;
          if (node.type === 'otsl') inTable--;
          stack[stack.length - 1].children.push(node);
          locBuf = stack[stack.length - 1].bbox;
          break;
        }
      }
      continue;
    }

    if (t.name === 'table' || t.name === 'otsl') {
      // capture raw tokens until the matching close so OTSL cells can be regrouped
      const node = { type: t.name, kind: 'table', children: [], bbox: [], attrs: {} };
      locBuf = node.bbox;
      let depth = 1;
      const inner = [];
      let j = i + 1;
      for (; j < tokens.length; j++) {
        const u = tokens[j];
        if (u.k === 'tag' && (u.name === 'table' || u.name === 'otsl') && !u.close) depth++;
        if (u.k === 'tag' && (u.name === 'table' || u.name === 'otsl') && u.close) {
          depth--;
          if (depth === 0) break;
        }
        inner.push(u);
      }
      node.rows = parseOtsl(inner);
      i = j;
      stack[stack.length - 1].children.push(node);
      continue;
    }

    if (t.self) continue;
    openElement(t);
  }

  // unwind anything the model left open
  while (stack.length > 1) {
    const node = stack.pop();
    stack[stack.length - 1].children.push(node);
  }

  const blocks = [];
  let maxLoc = 0;
  const walk = (nodes, parent) => {
    for (const n of nodes) {
      if (n.kind === 'inline') {
        if (n.v.trim()) blocks.push({ type: 'text', kind: 'text', text: clean(n.v), bbox: [], nodes: [{ kind: 'inline', v: n.v }] });
        continue;
      }
      if (!n.kind || n.kind === 'root') { walk(n.children, parent); continue; }
      for (const v of n.bbox || []) if (v > maxLoc) maxLoc = v;
      if (n.kind === 'table') {
        blocks.push({ type: n.type, kind: 'table', rows: n.rows || [], bbox: n.bbox, nodes: [] });
        for (const r of n.rows || []) for (const c of r) for (const v of c.bbox) if (v > maxLoc) maxLoc = v;
        continue;
      }
      if (n.kind === 'heading' || n.kind === 'title' || n.kind === 'ol' || n.kind === 'ul') {
        const hasListKids = (n.children || []).some((c) => c.kind === 'list_item');
        if (hasListKids) {
          const items = (n.children || []).filter((c) => c.kind === 'list_item');
          blocks.push({ type: n.type, kind: n.kind === 'ol' ? 'ol' : n.kind === 'ul' ? 'ul' : 'ul', items: items.map(toItem), bbox: n.bbox, ordered: n.kind === 'ol' });
          continue;
        }
      }
      if (n.kind === 'list_item') {
        blocks.push({ type: n.type, kind: 'li', text: inlineText(n.children), nodes: n.children, bbox: n.bbox });
        continue;
      }
      if (n.kind === 'picture' || n.kind === 'caption') {
        const captionNode = (n.children || []).find((c) => c.kind === 'caption');
        const rest = (n.children || []).filter((c) => c !== captionNode);
        blocks.push({
          type: n.type, kind: n.kind,
          text: inlineText(rest), caption: captionNode ? inlineText(captionNode.children) : '',
          nodes: rest, bbox: n.bbox,
        });
        continue;
      }
      blocks.push({ type: n.type, kind: n.kind, text: inlineText(n.children), nodes: n.children, bbox: n.bbox, level: (n.type.match(HEADING) || [])[1] });
    }
  };
  walk(root.children, null);

  // merge runs of list items into lists
  const merged = [];
  for (const b of blocks) {
    if (b.kind === 'li') {
      const prev = merged[merged.length - 1];
      if (prev && (prev.kind === 'ul' || prev.kind === 'ol')) prev.items.push(toItemFromBlock(b));
      else merged.push({ type: 'unordered_list', kind: 'ul', ordered: false, items: [toItemFromBlock(b)], bbox: b.bbox });
    } else merged.push(b);
  }

  const scale = maxLoc > 500 ? 512 : 500;
  let id = 0;
  for (const b of merged) {
    b.id = 'e' + id++;
    b.box = normBox(b.bbox, scale);
  }
  return { blocks: merged, scale, raw: src };
}

function toItem(n) {
  return { text: inlineText(n.children), nodes: n.children, bbox: n.bbox, box: null };
}
function toItemFromBlock(b) {
  return { text: b.text, nodes: b.nodes, bbox: b.bbox, box: b.box };
}

export function normBox(bbox, scale = 500) {
  if (!bbox || bbox.length < 4) return null;
  const s = scale || 500;
  const [x0, y0, x1, y1] = bbox.map((v) => Math.max(0, Math.min(s, v)) / s);
  const x = Math.min(x0, x1), y = Math.min(y0, y1);
  const w = Math.abs(x1 - x0), h = Math.abs(y1 - y0);
  if (w < 0.005 || h < 0.005) return null;
  return [x * 100, y * 100, w * 100, h * 100];
}

/* ── markdown ────────────────────────────────────────────── */

function mdTable(rows) {
  if (!rows.length) return '';
  const cols = Math.max(...rows.map((r) => r.length));
  const cellMd = (c) => {
    if (!c) return '';
    const txt = inlineMd(c.nodes).replace(/\|/g, '\\|');
    return txt.replace(/\n/g, ' ');
  };
  const header = rows[0].some((c) => c.type === 'ched' || c.type === 'rhed');
  const head = header ? rows[0] : null;
  const body = header ? rows.slice(1) : rows;
  const line = (r) => '| ' + Array.from({ length: cols }, (_, i) => cellMd(r[i])).join(' | ') + ' |';
  const out = [];
  out.push(line(head || Array.from({ length: cols }, () => null)));
  out.push('| ' + Array.from({ length: cols }, () => '---').join(' | ') + ' |');
  for (const r of body) out.push(line(r));
  return out.join('\n');
}

export function toMarkdown(blocks) {
  const parts = [];
  for (const b of blocks) {
    switch (b.kind) {
      case 'title': parts.push(`# ${inlineMd(b.nodes)}`); break;
      case 'heading': parts.push(`${'#'.repeat(Math.min(6, (+b.level || 1) + 1))} ${inlineMd(b.nodes)}`); break;
      case 'text': parts.push(inlineMd(b.nodes)); break;
      case 'ul':
      case 'ol': {
        const lines = b.items.map((it, i) => `${b.kind === 'ol' ? `${i + 1}.` : '-'} ${it.text}`);
        parts.push(lines.join('\n'));
        break;
      }
      case 'table': parts.push(mdTable(b.rows)); break;
      case 'formula': parts.push(`$$\n${b.text}\n$$`); break;
      case 'code': parts.push('```\n' + b.text + '\n```'); break;
      case 'picture': parts.push(`![${(b.caption || 'picture').replace(/[[\]]/g, '')}](picture)` + (b.caption ? `\n\n*${b.caption}*` : '')); break;
      case 'caption': parts.push(`*${b.text}*`); break;
      case 'page_header': parts.push(`> ${b.text}`); break;
      case 'page_footer': parts.push(`---\n\n<sub>${b.text}</sub>`); break;
      case 'footnote': parts.push(`<sub>${b.text}</sub>`); break;
      case 'checkbox': parts.push(`${b.type === 'checkbox_selected' ? '- [x]' : '- [ ]'} ${b.text}`); break;
      default: if (b.text) parts.push(b.text);
    }
  }
  return parts.filter(Boolean).join('\n\n').replace(/\n{3,}/g, '\n\n') + '\n';
}

/* ── html ────────────────────────────────────────────────── */

function htmlTable(rows) {
  if (!rows.length) return '';
  const cols = Math.max(...rows.map((r) => r.length));
  const head = rows[0].some((c) => c.type === 'ched' || c.type === 'rhed') ? rows[0] : null;
  const body = head ? rows.slice(1) : rows;
  const td = (c, tag) => {
    if (!c) return `<${tag}></${tag}>`;
    const span = c.type === 'lcel' ? ' data-merge="left"' : c.type === 'ucel' ? ' data-merge="up"' : '';
    return `<${tag}${span}>${inlineHtml(c.nodes)}</${tag}>`;
  };
  const headHtml = head ? `<thead><tr>${Array.from({ length: cols }, (_, i) => td(head[i], 'th')).join('')}</tr></thead>` : '';
  const bodyHtml = body.map((r) => `<tr>${Array.from({ length: cols }, (_, i) => td(r[i], 'td')).join('')}</tr>`).join('');
  return `<table>${headHtml}<tbody>${bodyHtml}</tbody></table>`;
}

export function toHtml(blocks) {
  const out = [];
  for (const b of blocks) {
    const id = ` data-el="${b.id}"`;
    switch (b.kind) {
      case 'title': out.push(`<h1${id} dir="auto">${inlineHtml(b.nodes)}</h1>`); break;
      case 'heading': { const n = Math.min(6, (+b.level || 1) + 1); out.push(`<h${n}${id} dir="auto">${inlineHtml(b.nodes)}</h${n}>`); break; }
      case 'text': out.push(`<p${id} dir="auto">${inlineHtml(b.nodes)}</p>`); break;
      case 'ul':
      case 'ol': {
        const tag = b.kind;
        out.push(`<${tag}${id} dir="auto">${b.items.map((it) => `<li>${esc(it.text)}</li>`).join('')}</${tag}>`);
        break;
      }
      case 'table': out.push(`<div class="tbl"${id}>${htmlTable(b.rows)}</div>`); break;
      case 'formula': out.push(`<div class="formula"${id}>${esc(b.text)}</div>`); break;
      case 'code': out.push(`<pre${id}><code>${esc(b.text)}</code></pre>`); break;
      case 'picture': out.push(`<figure${id}><div class="pic-ph">picture</div>${b.caption ? `<figcaption>${esc(b.caption)}</figcaption>` : ''}</figure>`); break;
      case 'caption': out.push(`<p class="caption"${id}><em>${esc(b.text)}</em></p>`); break;
      case 'page_header': out.push(`<p class="page-note"${id}>${esc(b.text)}</p>`); break;
      case 'page_footer': out.push(`<p class="page-note"${id}>${esc(b.text)}</p>`); break;
      case 'footnote': out.push(`<p class="page-note"${id}>${esc(b.text)}</p>`); break;
      case 'checkbox': out.push(`<p${id}>${b.type === 'checkbox_selected' ? '☑' : '☐'} ${esc(b.text)}</p>`); break;
      default: if (b.text) out.push(`<p${id}>${esc(b.text)}</p>`);
    }
  }
  return `<div class="doc">${out.join('\n')}</div>`;
}

/* ── json ────────────────────────────────────────────────── */

export function toJson(blocks, meta = {}) {
  const clean2 = (b) => {
    const o = { id: b.id, type: b.type, kind: b.kind };
    if (b.text) o.text = b.text;
    if (b.caption) o.caption = b.caption;
    if (b.level) o.level = +b.level;
    if (b.bbox?.length === 4) o.bbox = b.bbox;
    if (b.box) o.bbox_pct = b.box.map((v) => +v.toFixed(2));
    if (b.kind === 'table') {
      o.rows = b.rows.map((r) => r.map((c) => ({ type: c.type, text: inlineText(c.nodes), bbox: c.bbox.length === 4 ? c.bbox : undefined })));
    }
    if (b.items) o.items = b.items.map((i) => i.text);
    return o;
  };
  return JSON.stringify({
    format: 'doclang-elements',
    version: 1,
    ...meta,
    elements: blocks.map(clean2),
  }, null, 2);
}

export function stats(blocks) {
  return {
    elements: blocks.length,
    tables: blocks.filter((b) => b.kind === 'table').length,
    formulas: blocks.filter((b) => b.kind === 'formula').length,
    pictures: blocks.filter((b) => b.kind === 'picture').length,
    chars: blocks.reduce((n, b) => n + (b.text?.length || 0), 0),
  };
}

/* Rough check that a stream is DocLang and not prose. */
export function looksLikeDocLang(src) {
  if (!src) return false;
  const head = src.slice(0, 4000);
  return /<(doctag|doclang|text|table|section_header_level_1|page_header|otsl|formula|list_item|picture)\b/i.test(head);
}
