/* DocLang → coloured HTML, incrementally.
   The model streams a page token by token; re-highlighting the whole buffer on
   every tick is O(n²) in the page length and re-parses the same text dozens of
   times. StreamView appends only the new complete tags, so the work per tick is
   proportional to the new text. The output is byte-identical to highlight()
   applied to the whole string — tags never span a flush boundary because we
   only flush up to the last '>'. */

export function highlight(text) {
  const escaped = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return escaped
    .replace(/&lt;(\/?)([a-zA-Z_][\w-]*)(&gt;)/g, '&lt;$1<span class="t">$2</span>$3')
    .replace(/&lt;(loc_?\d+)(&gt;)/g, '&lt;<span class="l">$1</span>$2');
}

export class StreamView {
  constructor(node) {
    this.node = node;
    this.raw = '';
    this.buf = '';
  }

  reset() {
    this.raw = '';
    this.buf = '';
    this.node.textContent = '';
  }

  /* Accumulate; call flush() when it is time to paint. */
  push(chunk) {
    this.raw += chunk;
    this.buf += chunk;
  }

  /* Append every complete tag in the buffer. Returns true if anything changed. */
  flush() {
    const cut = this.buf.lastIndexOf('>');
    if (cut < 0) return false;
    const segment = this.buf.slice(0, cut + 1);
    this.buf = this.buf.slice(cut + 1);
    this.node.insertAdjacentHTML('beforeend', highlight(segment));
    return true;
  }

  /* Final text, which may differ from what was streamed (a non-streaming engine
     returns it all at once, and a cancelled run leaves a partial buffer). */
  finish(text) {
    if (text && text.length > this.raw.length) this.push(text.slice(this.raw.length));
    this.flush();
    if (this.buf) {
      this.node.insertAdjacentHTML('beforeend', highlight(this.buf));
      this.buf = '';
    }
    this.raw = text || this.raw;
  }
}
