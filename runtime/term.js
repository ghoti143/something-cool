/* A small terminal on a canvas: enough of the ANSI escape codes for colourful
 * programs (SGR colours, cursor movement, clearing), with scrollback.
 *
 * Block and braille characters are drawn as rectangles rather than as text, so
 * pictures made of them have no seams whatever the font.
 *
 *   const t = new Term(element); t.write(bytes); t.clear(); t.cols, t.rows */
(function () {
  'use strict';
  const BASE = ['#1b1f27', '#e5655e', '#6fc37d', '#e3b34f', '#6aa5f0', '#c58af0', '#5cc4c9', '#d5dae3',
                '#6b7382', '#ff8b82', '#93e09f', '#ffd479', '#93c1ff', '#dcb0ff', '#87e3e7', '#ffffff'];
  const MAX_LINES = 5000;
  const rgb = (r, g, b) => `rgb(${r},${g},${b})`;
  function colour256(n) {
    if (n < 16) return BASE[n];
    if (n > 231) { const v = 8 + (n - 232) * 10; return rgb(v, v, v); }
    const q = v => v ? 55 + v * 40 : 0;
    n -= 16;
    return rgb(q(n / 36 | 0), q((n / 6 | 0) % 6), q(n % 6));
  }

  class Term {
    constructor(el, { size = 14, fg = '#d5dae3', bg = '#0b0d11' } = {}) {
      Object.assign(this, { el, size, fg, bg });
      el.classList.add('term');
      el.tabIndex = 0;
      this.canvas = el.appendChild(document.createElement('canvas'));
      this.spacer = el.appendChild(document.createElement('div'));
      this.g = this.canvas.getContext('2d', { alpha: false });
      this.clear();
      el.addEventListener('scroll', () => { this.follow = el.scrollTop + el.clientHeight >= el.scrollHeight - 4; this.touch(); });
      new ResizeObserver(() => this.layout()).observe(el);
      if (document.fonts) document.fonts.ready.then(() => this.layout());
      this.layout();
    }

    layout() {
      const dpr = Math.min(devicePixelRatio || 1, 3);
      const w = this.el.clientWidth, h = this.el.clientHeight;
      if (!w || !h) return;
      this.font = `${this.size}px 'JetBrains Mono', ui-monospace, Menlo, Consolas, monospace`;
      this.g.font = this.font;
      // Whole device pixels per cell keep block graphics crisp.
      this.cw = Math.round(this.g.measureText('M').width * dpr) / dpr;
      this.ch = Math.round(this.cw * 2 * dpr) / dpr;
      this.cols = Math.max(1, Math.floor(w / this.cw));
      this.rows = Math.max(1, Math.floor(h / this.ch));
      this.dpr = dpr;
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
      this.canvas.style.width = w + 'px';
      this.canvas.style.height = h + 'px';
      this.touch();
    }

    clear() {
      this.lines = [[]];
      this.x = this.y = this.top = 0;          // cursor, and first line of the screen
      this.sf = this.sb = null;
      this.bold = this.inverse = false;
      this.follow = true;
      this.pending = '';
      this.dec = new TextDecoder();
      this.touch();
    }

    write(bytes) {
      let s = this.pending + (typeof bytes === 'string' ? bytes : this.dec.decode(bytes, { stream: true }));
      this.pending = '';
      let i = 0;
      while (i < s.length) {
        const c = s[i];
        if (c === '\x1b') {
          const m = /^\x1b(?:\[([0-9;?]*)([@-~])|[^\[])/.exec(s.slice(i, i + 64));
          if (!m) { this.pending = s.slice(i); break; }
          if (m[2]) this.escape(m[1], m[2]);
          i += m[0].length;
        } else {
          if (c === '\n') { this.x = 0; this.down(); }
          else if (c === '\r') this.x = 0;
          else if (c === '\t') this.x = (this.x | 7) + 1;
          else if (c === '\b') this.x = Math.max(0, this.x - 1);
          else if (c >= ' ') {
            const ch = String.fromCodePoint(s.codePointAt(i));
            i += ch.length - 1;
            let f = this.sf ?? this.fg, b = this.sb;
            if (this.inverse) [f, b] = [b ?? this.bg, f];
            (this.lines[this.y] ||= [])[this.x++] = [ch, f, b, this.bold];
          }
          i++;
        }
      }
      this.touch();
    }

    down() {
      this.y++;
      while (this.lines.length <= this.y) this.lines.push([]);
      this.top = Math.max(this.top, this.y - this.rows + 1);
      if (this.lines.length > MAX_LINES) {
        const cut = this.lines.length - MAX_LINES;
        this.lines.splice(0, cut);
        this.y -= cut;
        this.top = Math.max(0, this.top - cut);
      }
    }

    escape(args, kind) {
      const a = args.split(';').map(Number), n = Math.max(1, a[0] || 1);
      const go = y => { this.y = Math.max(this.top, y); while (this.lines.length <= this.y) this.lines.push([]); };
      if (kind === 'm') this.sgr(a);
      else if (kind === 'H' || kind === 'f') { go(this.top + n - 1); this.x = Math.max(1, a[1] || 1) - 1; }
      else if (kind === 'A') go(this.y - n);
      else if (kind === 'B') go(this.y + n);
      else if (kind === 'C') this.x += n;
      else if (kind === 'D') this.x = Math.max(0, this.x - n);
      else if (kind === 'G') this.x = n - 1;
      else if (kind === 'K') { const l = this.lines[this.y]; if (a[0] === 2) l.length = 0; else if (!a[0]) l.length = Math.min(l.length, this.x); }
      else if (kind === 'J') {
        if (a[0] >= 2) { this.lines.length = this.top; this.lines.push([]); go(this.y); }
        else if (!a[0]) { this.lines[this.y].length = Math.min(this.lines[this.y].length, this.x); this.lines.length = this.y + 1; }
      }
    }

    sgr(a) {
      for (let i = 0; i < a.length; i++) {
        const n = a[i];
        if (n === 0) { this.sf = this.sb = null; this.bold = this.inverse = false; }
        else if (n === 1) this.bold = true;
        else if (n === 22) this.bold = false;
        else if (n === 7) this.inverse = true;
        else if (n === 27) this.inverse = false;
        else if (n === 39) this.sf = null;
        else if (n === 49) this.sb = null;
        else if (n === 38 || n === 48) {
          let c;
          if (a[i + 1] === 2) { c = rgb(a[i + 2] | 0, a[i + 3] | 0, a[i + 4] | 0); i += 4; }
          else { c = colour256(a[i + 2] | 0); i += 2; }
          if (n === 38) this.sf = c; else this.sb = c;
        }
        else if (n >= 30 && n < 38) this.sf = BASE[n - 30];
        else if (n >= 40 && n < 48) this.sb = BASE[n - 40];
        else if (n >= 90 && n < 98) this.sf = BASE[n - 82];
        else if (n >= 100 && n < 108) this.sb = BASE[n - 92];
      }
    }

    /** Everything printed, as plain text. */
    text() { return this.lines.map(l => Array.from(l, c => c ? c[0] : ' ').join('').trimEnd()).join('\n').trimEnd(); }

    touch() {
      if (this.frame) return;
      this.frame = requestAnimationFrame(() => { this.frame = 0; this.draw(); });
    }

    draw() {
      if (!this.cw) return;
      const { g, cw, ch, dpr } = this;
      this.spacer.style.height = Math.max(0, this.lines.length * ch - this.el.clientHeight) + 'px';
      if (this.follow) this.el.scrollTop = this.el.scrollHeight;
      const first = Math.round(this.el.scrollTop / ch);
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.fillStyle = this.bg;
      g.fillRect(0, 0, this.canvas.width, this.canvas.height);
      g.textBaseline = 'middle';
      for (let r = 0; r <= this.rows; r++) {
        const line = this.lines[first + r];
        if (!line) continue;
        const y = r * ch;
        for (let c = 0, n = Math.min(line.length, this.cols + 1); c < n; c++) {
          const cell = line[c];
          if (!cell) continue;
          const x = c * cw, [s, f, b, bold] = cell;
          if (b) { g.fillStyle = b; g.fillRect(x, y, cw, ch); }
          if (s === ' ') continue;
          g.fillStyle = f;
          const code = s.codePointAt(0);
          if (code === 0x2580) g.fillRect(x, y, cw, ch / 2);
          else if (code === 0x2584) g.fillRect(x, y + ch / 2, cw, ch / 2);
          else if (code === 0x2588) g.fillRect(x, y, cw, ch);
          else {
            const font = (bold ? 'bold ' : '') + this.font;
            if (g.font !== font && this.lastFont !== font) { g.font = font; this.lastFont = font; }
            g.fillText(s, x, y + ch / 2 + 0.5);
          }
        }
      }
      this.lastFont = null;
    }
  }
  window.Term = Term;
})();
