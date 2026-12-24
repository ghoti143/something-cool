/*
 * The browser front end. It asks src/render.js for pixels (on worker threads when it can), turns
 * them into the same grid of character cells a terminal would get, and paints that grid to a canvas.
 */
(function () {
  'use strict';
  const T = window.Term, $ = id => document.getElementById(id);
  const q = new URLSearchParams(location.search);
  const num = (k, d) => (q.has(k) && q.get(k) !== '' && isFinite(+q.get(k)) ? +q.get(k) : d);
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  const view = $('view'), ctx = view.getContext('2d', { alpha: false });
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (q.has('bare')) document.body.classList.add('bare');

  // ---------------------------------------------------------------- state
  const names = T.scenes.map(s => s.name.toLowerCase());
  let scene = clamp(names.indexOf((q.get('scene') || '').toLowerCase()) >= 0 ? names.indexOf(q.get('scene').toLowerCase()) : num('scene', 1) - 1, 0, names.length - 1) | 0;
  let mode = q.get('mode') === 'ascii' ? 'ascii' : 'half';
  let az = 0, el = 0, dist = 1, spinAz = 0, velAz = 0, velEl = 0;
  let t = num('t', 0), paused = q.has('t') || calm, frames = 0;
  const fixedCell = num('cell', 0);          // CSS pixels per character, or 0 to adapt
  let cell = fixedCell || (matchMedia('(pointer: coarse)').matches ? 7 : 6);
  const dpr = Math.min(window.devicePixelRatio || 1, 2);

  function useScene(i) {
    scene = (i + names.length) % names.length;
    const s = T.scenes[scene];
    az = num('az', s.spin ? 0.6 : 0); el = num('el', s.el); dist = num('dist', s.dist); spinAz = 0; velAz = velEl = 0;
    document.querySelectorAll('#scenes button').forEach((b, k) => b.setAttribute('aria-pressed', k === scene));
    wake();
  }
  function useMode(m) {
    mode = m;
    $('half').setAttribute('aria-pressed', m === 'half'); $('ascii').setAttribute('aria-pressed', m === 'ascii');
    cell = fixedCell || Math.max(cell, minCell());
    wake();
  }
  const minCell = () => (mode === 'ascii' ? 7 : 4);   // ASCII needs room to stay legible

  // ---------------------------------------------------------------- the grid
  // cols x rows characters; `px` holds the rendered pixels (two rows per character in half-block mode).
  let cols = 0, rows = 0, pw = 0, ph = 0, px = null, cells = null, image = null, image32 = null, gw = 0, gh = 0, glyphs = null;

  function layout() {
    const box = view.parentElement, W = box.clientWidth, H = box.clientHeight;
    const c = Math.max(4, Math.floor(W / cell)), r = Math.max(2, Math.floor(H / (cell * 2)));
    const g = Math.max(4, Math.round(cell * dpr));
    if (c === cols && r === rows && (mode === 'half' ? ph === r * 2 : ph === r && gw === g)) return;
    cols = c; rows = r; pw = cols; ph = mode === 'half' ? rows * 2 : rows;
    px = new Uint8Array(pw * ph * 3);
    cells = T.makeCells(cols, rows);
    if (mode === 'half') {
      // one canvas pixel per half block; CSS scales it up with hard edges
      view.width = cols; view.height = rows * 2;
    } else {
      gw = g; gh = g * 2;
      view.width = cols * gw; view.height = rows * gh;
      glyphs = makeGlyphs(gw, gh);
    }
    view.style.width = cols * cell + 'px'; view.style.height = rows * cell * 2 + 'px';
    image = ctx.createImageData(view.width, view.height);
    image32 = new Uint32Array(image.data.buffer);
    $('grid').textContent = cols + ' × ' + rows;
    $('title').textContent = 'node run.js — ' + cols + '×' + rows;
  }

  /** Draw each ramp character once and keep its coverage (0-255) per pixel. */
  function makeGlyphs(w, h) {
    const c = document.createElement('canvas'), g = c.getContext('2d', { willReadFrequently: true });
    c.width = w; c.height = h;
    const masks = new Map();
    for (const chr of T.RAMP) {
      g.fillStyle = '#000'; g.fillRect(0, 0, w, h);
      g.fillStyle = '#fff'; g.font = `600 ${w / 0.6}px ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace`;
      g.textAlign = 'center'; g.textBaseline = 'alphabetic';
      g.fillText(chr, w / 2, h * 0.76);
      const d = g.getImageData(0, 0, w, h).data, m = new Uint8Array(w * h);
      for (let i = 0; i < m.length; i++) m[i] = d[i * 4];
      masks.set(chr.charCodeAt(0), m);
    }
    return masks;
  }

  /** Paint the cell grid. Canvas pixels are 0xAABBGGRR words (every current platform is little-endian). */
  function paint() {
    const { ch, fg, bg } = cells, out = image32;
    if (mode === 'half') {
      // an upper-half block is exactly: top half foreground, bottom half background
      for (let r = 0, c = 0; r < rows; r++) {
        let o = r * 2 * cols;
        for (let x = 0; x < cols; x++, c++, o++) {
          const i = c * 3;
          out[o] = 0xff000000 | fg[i + 2] << 16 | fg[i + 1] << 8 | fg[i];
          out[o + cols] = 0xff000000 | bg[i + 2] << 16 | bg[i + 1] << 8 | bg[i];
        }
      }
    } else {
      const W = view.width;
      for (let r = 0, c = 0; r < rows; r++) {
        for (let x = 0; x < cols; x++, c++) {
          const i = c * 3, m = glyphs.get(ch[c]);
          const br = bg[i], bgn = bg[i + 1], bb = bg[i + 2], dr = fg[i] - br, dg = fg[i + 1] - bgn, db = fg[i + 2] - bb;
          const back = 0xff000000 | bb << 16 | bgn << 8 | br;
          for (let y = 0, k = 0; y < gh; y++) {
            let o = (r * gh + y) * W + x * gw;
            for (let xx = 0; xx < gw; xx++, k++, o++) {
              const a = m[k];
              out[o] = a === 0 ? back : 0xff000000 | (bb + (db * a >> 8)) << 16 | (bgn + (dg * a >> 8)) << 8 | (br + (dr * a >> 8));
            }
          }
        }
      }
    }
    ctx.putImageData(image, 0, 0);
  }

  // ---------------------------------------------------------------- worker threads
  // The renderer's own source text becomes each worker's program (a Blob URL works from file:// too).
  // Thread k renders rows k, k + n, k + 2n ... so every thread gets an equal share of the hard rows.
  let pool = null, job = 0, waiting = 0, busy = false, started = 0, jobW = 0, jobH = 0;
  const wanted = clamp(num('threads', Math.min(8, (navigator.hardwareConcurrency || 4) - 1)) | 0, 0, 16);

  function startPool() {
    if (wanted < 1) return;
    try {
      const glue = `const T=${T.source};onmessage=e=>{const m=e.data;T.render(new Uint8Array(m.buf),m.w,m.h,m.k,m.n,m.frame);postMessage(m,[m.buf]);};`;
      const url = URL.createObjectURL(new Blob([glue], { type: 'text/javascript' }));
      pool = Array.from({ length: wanted }, () => {
        const w = { worker: new Worker(url), buf: null };
        w.worker.onmessage = e => bandDone(w, e.data);
        w.worker.onerror = dropPool;
        return w;
      });
    } catch (e) { pool = null; }
  }
  function dropPool() {                      // threads unavailable: carry on, on this one
    if (!pool) return;
    pool.forEach(w => w.worker.terminate());
    pool = null; busy = false;
    $('threads').textContent = '1 thread';
  }
  function bandDone(w, m) {
    w.buf = m.buf;
    if (m.job !== job) return;
    // put this thread's rows back in their places
    const band = new Uint8Array(m.buf), stride = m.w * 3;
    for (let y = m.k, o = 0; y < m.h; y += m.n, o += stride) px.set(band.subarray(o, o + stride), y * stride);
    if (--waiting === 0) present();
  }

  // ---------------------------------------------------------------- frame loop
  let work = 8, tuneAt = 0, shown = 0, shownAt = performance.now(), rate = 0, last = 0, dirty = true;
  const wake = () => { dirty = true; };

  function dispatch() {
    layout();
    const frame = { scene, t, az: az + spinAz, el, dist, pixelAspect: mode === 'half' ? 1 : 0.5 };
    busy = true; started = performance.now(); jobW = pw; jobH = ph; job++;
    if (!pool) { T.render(px, pw, ph, 0, 1, frame); present(); return; }
    const n = Math.min(pool.length, ph);
    waiting = n;
    for (let k = 0; k < n; k++) {
      const w = pool[k], need = Math.ceil((ph - k) / n) * pw * 3;
      if (!w.buf || w.buf.byteLength !== need) w.buf = new ArrayBuffer(need);
      const buf = w.buf; w.buf = null;
      w.worker.postMessage({ job, buf, w: pw, h: ph, k, n, frame }, [buf]);
    }
  }

  function present() {
    busy = false;
    if (jobW !== pw || jobH !== ph) return;
    if (mode === 'half') T.packHalfBlocks(px, cells); else T.asciiCells(px, cells);
    paint();
    work += (performance.now() - started - work) * 0.15;
    frames++; shown++;
    document.documentElement.dataset.frames = frames;
    if (frames % 6 === 1) probe();
  }

  /** Hold the frame rate by changing the character size, the way you would zoom a terminal. */
  function tune(now) {
    if (fixedCell || now < tuneAt) return;
    tuneAt = now + 600;
    if (work > 15 && cell < 16) { cell++; work *= 0.7; }
    else if (work < 6 && cell > minCell()) { cell--; work *= 1.5; }
  }

  function loop(now) {
    requestAnimationFrame(loop);
    const dt = Math.min(0.1, (now - last) / 1000 || 0);
    last = now;
    const s = T.scenes[scene], moving = !paused || Math.abs(velAz) + Math.abs(velEl) > 1e-4;
    if (!paused) { t += dt; spinAz += dt * s.spin; }
    if (!dragging) {                           // a little momentum after a drag
      az += velAz * dt; el = clamp(el + velEl * dt, s.elMin, s.elMax);
      const k = Math.exp(-dt * 4); velAz *= k; velEl *= k;
    }
    if (now - shownAt >= 500) {
      rate = shown * 1000 / (now - shownAt); shown = 0; shownAt = now;
      $('fps').textContent = rate.toFixed(0) + ' fps';
      const cps = rate * cols * rows;
      $('cps').textContent = cps >= 1e6 ? (cps / 1e6).toFixed(2) + ' M' : Math.round(cps / 1000) + ' k';
    }
    if (busy || !(moving || dirty)) return;
    dirty = false;
    if (moving) tune(now);
    dispatch();
  }

  // ---------------------------------------------------------------- the status line
  // Shows one cell exactly as a terminal would receive it: the character and its escape code.
  let probeX = -1, probeY = -1;
  function probe() {
    if (!cells) return;
    const x = probeX < 0 ? cols >> 1 : clamp(probeX, 0, cols - 1), y = probeY < 0 ? rows >> 1 : clamp(probeY, 0, rows - 1);
    const c = y * cols + x, i = c * 3, f = cells.fg, b = cells.bg, chr = String.fromCharCode(cells.ch[c]);
    const rgb = (a, k) => `rgb(${a[k]},${a[k + 1]},${a[k + 2]})`;
    $('probe').innerHTML = `<i style="background:${rgb(f, i)}"></i><i style="background:${rgb(b, i)}"></i> ` +
      `col ${x + 1} row ${y + 1}  ESC[38;2;${f[i]};${f[i + 1]};${f[i + 2]};48;2;${b[i]};${b[i + 1]};${b[i + 2]}m${chr === ' ' ? '␣' : chr}`;
  }

  // ---------------------------------------------------------------- input
  let dragging = false, lastX = 0, lastY = 0, lastMove = 0;
  view.addEventListener('pointerdown', e => {
    dragging = true; lastX = e.clientX; lastY = e.clientY; velAz = velEl = 0;
    view.setPointerCapture(e.pointerId);
  });
  view.addEventListener('pointermove', e => {
    const r = view.getBoundingClientRect();
    probeX = Math.floor((e.clientX - r.left) / r.width * cols); probeY = Math.floor((e.clientY - r.top) / r.height * rows);
    if (!dragging) { if (paused) probe(); return; }
    const s = T.scenes[scene], dx = e.clientX - lastX, dy = e.clientY - lastY, now = performance.now(), dt = Math.max(8, now - lastMove) / 1000;
    lastX = e.clientX; lastY = e.clientY; lastMove = now;
    const k = s.inside ? 0.004 : 0.008;
    az -= dx * k; el = clamp(el + dy * k * 0.8, s.elMin, s.elMax);
    if (s.inside) az = clamp(az, -1.3, 1.3);
    velAz = -dx * k / dt * 0.5; velEl = dy * k * 0.8 / dt * 0.5;
    wake();
  });
  const release = () => {
    dragging = false;
    if (performance.now() - lastMove > 80 || T.scenes[scene].inside) velAz = velEl = 0;
  };
  view.addEventListener('pointerup', release);
  view.addEventListener('pointercancel', release);
  view.addEventListener('pointerleave', () => { if (!dragging) probeX = probeY = -1; });
  view.addEventListener('wheel', e => {
    e.preventDefault();
    if (!T.scenes[scene].inside) { dist = clamp(dist * Math.exp(e.deltaY * 0.001), 2.8, 9); wake(); }
  }, { passive: false });

  function setPaused(p) { paused = p; $('pause').setAttribute('aria-pressed', p); $('pause').textContent = p ? 'Play' : 'Pause'; }
  addEventListener('keydown', e => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k >= '1' && k <= String(names.length)) useScene(+k - 1);
    else if (k === 'arrowright') useScene(scene + 1);
    else if (k === 'arrowleft') useScene(scene - 1);
    else if (k === 'm') useMode(mode === 'half' ? 'ascii' : 'half');
    else if (k === ' ' && e.target.tagName !== 'BUTTON') { e.preventDefault(); setPaused(!paused); }
    else if (k === 'h') { document.body.classList.toggle('bare'); wake(); }
  });

  T.scenes.forEach((s, i) => {
    const b = document.createElement('button');
    b.textContent = s.name; b.title = String(i + 1);
    b.onclick = () => useScene(i);
    $('scenes').appendChild(b);
  });
  $('half').onclick = () => useMode('half');
  $('ascii').onclick = () => useMode('ascii');
  $('pause').onclick = () => setPaused(!paused);
  addEventListener('resize', wake);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(wake);   // the page reflows when the fonts arrive

  startPool();
  $('threads').textContent = pool ? pool.length + ' threads' : '1 thread';
  setPaused(paused);
  useMode(mode);
  useScene(scene);
  requestAnimationFrame(loop);
})();
