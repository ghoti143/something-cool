/*
 * The page: starts the engines (two Web Workers when there are cores to spare), passes messages
 * between them, and draws what they send back. All the learning happens in net.js / trainer.js.
 */
(function () {
  'use strict';

  const { Net, Targets, Trainer, Engine } = window;
  const query = new URLSearchParams(location.search);            // see README, "URL options"
  const num = (key, fallback) => { const v = parseFloat(query.get(key)); return Number.isFinite(v) ? v : fallback; };
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const $ = id => document.getElementById(id);
  const root = document.documentElement;
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const now = () => performance.now();

  const SIZE = Math.round(clamp(num('size', 128), 32, 256));      // the picture is SIZE x SIZE pixels
  const HIDDEN = Math.round(clamp(num('hidden', 48), 8, 128)), DEPTH = 3;
  const FREQS = Math.round(clamp(num('freqs', 32), 4, 128)), SIGMA = clamp(num('sigma', 6), 0.5, 40);
  const BATCH = Math.round(clamp(num('batch', 128), 8, 1024));
  const PAPER = [246, 243, 234], INK = [22, 30, 58];             // a neuron's response runs from paper to ink
  const LR_MIN = 3e-4, LR_SPAN = 100;                            // the slider covers LR_MIN .. LR_MIN * LR_SPAN
  const BRUSHES = ['#1b1a17', '#e23d28', '#1f4fa8', '#f2b632', '#2f8f83', '#f7f4ec'];
  const BRUSH_NAMES = ['Black', 'Red', 'Blue', 'Yellow', 'Green', 'Paper (eraser)'];

  const wanted = query.get('target');
  const state = {
    target: Math.max(0, Targets.list.findIndex((t, i) => t.id === wanted || String(i) === wanted)),
    fourier: query.get('fourier') !== '0',
    lr: clamp(num('lr', 0.005), LR_MIN, LR_MIN * LR_SPAN),
    seed: Math.round(num('seed', 1)),
    stopAt: Math.max(0, Math.round(num('steps', 0))),             // 0 = train for ever
    paused: false, run: 0, inspect: null, pinned: false, brush: 0,
  };

  // ---- Canvases ---------------------------------------------------------------------------

  const targetCtx = $('target').getContext('2d'), paintingCtx = $('painting').getContext('2d');
  $('target').width = $('target').height = $('painting').width = $('painting').height = SIZE;

  // Your drawing lives on a canvas four times finer than the target, so strokes are smooth; the
  // network is shown (and the page displays) the version shrunk to SIZE x SIZE.
  const sheet = document.createElement('canvas'), shrink = document.createElement('canvas');
  sheet.width = sheet.height = SIZE * 4; shrink.width = shrink.height = SIZE;
  const sheetCtx = sheet.getContext('2d'), shrinkCtx = shrink.getContext('2d', { willReadFrequently: true });
  shrinkCtx.imageSmoothingQuality = 'high';
  function wipe() { sheetCtx.fillStyle = BRUSHES[5]; sheetCtx.fillRect(0, 0, sheet.width, sheet.height); drawn = false; }
  let drawn = false, sheetDirty = false;
  wipe();

  const cache = [];
  /** The current target as SIZE x SIZE RGBA pixels. */
  function targetPixels() {
    const t = Targets.list[state.target];
    if (t.id !== 'draw') return cache[state.target] || (cache[state.target] = Targets.raster(t.f, SIZE, 3));
    shrinkCtx.drawImage(sheet, 0, 0, SIZE, SIZE);
    return shrinkCtx.getImageData(0, 0, SIZE, SIZE).data;
  }
  function showTarget(pixels) { targetCtx.putImageData(new ImageData(new Uint8ClampedArray(pixels), SIZE, SIZE), 0, 0); }

  // ---- Engines ----------------------------------------------------------------------------

  let ends = [];        // each { roles, post(message, transfer) }
  let local = null;     // an engine running on the page itself, if workers are unavailable

  function useWorkers(count) {
    const source = [Net.source, Trainer.source, Engine.source, 'Engine.serve(self);'];
    const url = URL.createObjectURL(new Blob(source, { type: 'text/javascript' }));
    const roles = count > 1 ? [{ train: true }, { paint: true }] : [{ train: true, paint: true }];
    ends = roles.map(r => {
      const worker = new Worker(url);
      worker.onmessage = e => receive(e.data);
      worker.onerror = () => usePage();                           // e.g. a policy that forbids blob workers
      return { roles: r, worker, post: (m, transfer) => worker.postMessage(m, transfer || []) };
    });
    root.dataset.engine = count > 1 ? 'two workers' : 'one worker';
  }

  function usePage() {
    if (local) return;
    ends.forEach(e => e.worker && e.worker.terminate());
    local = Engine.create(receive, now);
    ends = [{ roles: { train: true, paint: true }, post: m => local.handle(m) }];
    root.dataset.engine = 'page';
    if (state.run) begin(false);
  }

  const cores = navigator.hardwareConcurrency || 2;
  const workers = Math.round(clamp(num('workers', cores >= 4 ? 2 : 1), 0, 2));
  try { if (workers && window.Worker) useWorkers(workers); else usePage(); } catch (e) { usePage(); }

  const tell = (role, m, transfer) => ends.forEach(e => { if (e.roles[role]) e.post(m, transfer); });

  // ---- A run ------------------------------------------------------------------------------

  let stats = { step: 0, loss: NaN, rate: 0, running: true };
  let curve = [], ghost = [], ghostName = '';     // loss curves as flat [step, loss, step, loss, ...]
  let fresh = null, tiles = null, tilesNew = false, settled = false, chartDirty = true;

  // On blank drawing paper there is nothing to learn, and a network that has settled on "all one
  // colour" is slow to recover; so training waits for the first stroke and starts fresh from it.
  const waiting = () => Targets.list[state.target].id === 'draw' && !drawn;
  const resting = () => state.paused || document.hidden || waiting();

  const describe = () => (Targets.list[state.target].id === 'draw' ? 'your drawing' : Targets.list[state.target].name) + (state.fourier ? '' : ', no features');
  let runName = '';

  /** Start a new network from scratch. The curve of the run just ended stays on the chart, in grey. */
  function begin(advance) {
    if (advance !== false) {
      if (curve.length > 8) { ghost = curve; ghostName = runName; }
      state.run++;
    }
    curve = []; runName = describe();
    const cfg = { size: SIZE, hidden: HIDDEN, depth: DEPTH, freqs: state.fourier ? FREQS : 0, sigma: SIGMA, batch: BATCH,
      lr: state.lr, seed: state.seed, paper: PAPER, ink: INK };
    const pixels = targetPixels();
    showTarget(pixels);
    ends.forEach(e => e.post({ type: 'start', run: state.run, cfg, target: pixels, roles: e.roles,
      paused: resting(), stopAt: state.stopAt }));
    if (state.inspect) tell('paint', { type: 'set', run: state.run, inspect: state.inspect });
    stats = { step: 0, loss: NaN, rate: 0, running: true };
    settled = false; chartDirty = true; delete root.dataset.settled;
    const inputs = state.fourier ? FREQS * 2 : 2;
    $('weights').textContent = (inputs * HIDDEN + HIDDEN + (DEPTH - 1) * (HIDDEN * HIDDEN + HIDDEN) + HIDDEN * 3 + 3).toLocaleString('en');
  }

  function receive(m) {
    if (m.type === 'ready' || m.run !== state.run) return;
    if (m.type === 'weights') tell('paint', m, [m.data.buffer]);     // trainer -> painter, by way of the page
    else if (m.type === 'stats') {
      stats = m;
      for (let i = 0; i < m.points.length; i++) curve.push(m.points[i]);
      chartDirty = true;
    } else if (m.type === 'frame') {
      fresh = m.image;
      if (m.tiles) { tiles = m.tiles; tilesNew = true; }
      settled = m.settled && !stats.running && m.step === stats.step;
    }
  }

  // ---- Drawing: the neuron tiles ----------------------------------------------------------

  const TILE = Trainer.TILE, GAP = 3, layers = [];
  const narrow = matchMedia('(max-width: 520px)');
  let cols = 16;
  for (let l = 0; l < DEPTH; l++) {
    const row = document.createElement('div'), label = document.createElement('span'), canvas = document.createElement('canvas');
    row.className = 'layer'; label.textContent = 'Layer ' + (l + 1);
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', `Response maps of neurons in hidden layer ${l + 1}`);
    row.append(label, canvas); $('layers').append(row);
    layers.push({ canvas, ctx: canvas.getContext('2d') });
    const unitAt = e => {
      const box = canvas.getBoundingClientRect();
      return clamp(Math.floor((e.clientX - box.left) / box.width * canvas.width / (TILE + GAP)), 0, cols - 1);
    };
    canvas.addEventListener('pointermove', e => { if (!state.pinned && e.pointerType === 'mouse') look({ layer: l, unit: unitAt(e) }); });
    canvas.addEventListener('pointerleave', () => { if (!state.pinned) look(null); });
    canvas.addEventListener('click', e => {
      const unit = unitAt(e), same = state.pinned && state.inspect && state.inspect.layer === l && state.inspect.unit === unit;
      state.pinned = !same;
      look(same ? null : { layer: l, unit });
    });
  }

  /** Show one neuron's response in place of the painting (or, with null, go back to the painting). */
  function look(what) {
    const was = state.inspect;
    if ((!was && !what) || (was && what && was.layer === what.layer && was.unit === what.unit)) return;
    state.inspect = what;
    tell('paint', { type: 'set', run: state.run, inspect: what });
    $('bcap').textContent = what ? `Layer ${what.layer + 1}, neuron ${what.unit + 1}: where it responds` : 'The network’s painting';
    tilesNew = true;
  }

  function drawTiles() {
    const shown = Math.min(Trainer.SHOWN, HIDDEN), n = Math.min(cols, shown), width = n * TILE + (n - 1) * GAP;
    layers.forEach(({ canvas, ctx }, l) => {
      if (canvas.width !== width) { canvas.width = width; canvas.height = TILE; }
      const img = ctx.createImageData(width, TILE), d = img.data;
      for (let u = 0; u < n; u++) {
        const from = (l * shown + u) * TILE * TILE, x0 = u * (TILE + GAP);
        for (let p = 0; p < TILE * TILE; p++) {
          const v = tiles[from + p] / 255, at = ((p / TILE | 0) * width + x0 + p % TILE) * 4;
          d[at] = PAPER[0] + (INK[0] - PAPER[0]) * v; d[at + 1] = PAPER[1] + (INK[1] - PAPER[1]) * v;
          d[at + 2] = PAPER[2] + (INK[2] - PAPER[2]) * v; d[at + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
      ctx.strokeStyle = '#1b1a1730'; ctx.lineWidth = 1;
      for (let u = 0; u < n; u++) ctx.strokeRect(u * (TILE + GAP) + 0.5, 0.5, TILE - 1, TILE - 1);
      const s = state.inspect;
      if (s && s.layer === l && s.unit < n) {
        ctx.strokeStyle = '#c8371f'; ctx.lineWidth = 2;
        ctx.strokeRect(s.unit * (TILE + GAP) + 1, 1, TILE - 2, TILE - 2);
      }
    });
  }

  // ---- Drawing: the loss chart ------------------------------------------------------------

  const chart = $('chart'), chartCtx = chart.getContext('2d');
  let floor = Math.log10(0.004);                 // bottom of the loss axis, eased so it never jumps

  function sizeChart() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2), w = chart.clientWidth, h = chart.clientHeight;
    if (!w || !h) return;
    if (chart.width !== Math.round(w * dpr) || chart.height !== Math.round(h * dpr)) {
      chart.width = Math.round(w * dpr); chart.height = Math.round(h * dpr);
    }
    chartCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    chartDirty = true;
  }

  const short = n => n >= 1e6 ? n / 1e6 + 'M' : n >= 1e3 ? n / 1e3 + 'k' : String(n);

  function drawChart() {
    const g = chartCtx, w = chart.clientWidth, h = chart.clientHeight, bare = document.body.classList.contains('bare');
    const m = bare ? { l: 1, r: 6, t: 6, b: 1 } : { l: 44, r: 8, t: 8, b: 36 };
    const pw = w - m.l - m.r, ph = h - m.t - m.b;
    const last = curve.length ? curve[curve.length - 2] : 1;
    const right = Math.log10(Math.max(300, last * 1.06)), top = Math.log10(0.25);
    let low = 0.004;
    for (let i = 1; i < curve.length; i += 2) if (curve[i] * 0.6 < low) low = curve[i] * 0.6;
    floor += (Math.log10(low) - floor) * (calm ? 1 : 0.08);
    if (Math.abs(Math.log10(low) - floor) > 0.002) chartDirty = true;        // still easing: draw again next frame
    const X = step => m.l + Math.log10(Math.max(1, step)) / right * pw;
    const Y = loss => m.t + (top - Math.log10(Math.max(1e-9, loss))) / (top - floor) * ph;

    g.clearRect(0, 0, w, h);
    g.font = `12px ${getComputedStyle(document.body).fontFamily}`;
    g.lineWidth = 1; g.textBaseline = 'middle';
    // Decade grid lines, with the loss on the left and the same level in decibels on the right.
    for (let e = -1; e > floor; e--) {
      const y = Math.round(Y(Math.pow(10, e))) + 0.5;
      g.strokeStyle = '#d6cfbd'; g.beginPath(); g.moveTo(m.l, y); g.lineTo(w - m.r, y); g.stroke();
      if (bare) continue;
      g.fillStyle = '#6b665b'; g.textAlign = 'right'; g.fillText(e === -1 ? '0.1' : e === -2 ? '0.01' : e === -3 ? '0.001' : '1e' + e, m.l - 7, y);
      g.fillText(-10 * e + ' dB', w - m.r - 2, y - 9);
    }
    for (let e = 0; e <= right; e++) {
      const x = Math.round(X(Math.pow(10, e))) + 0.5;
      if (e) { g.strokeStyle = '#d6cfbd'; g.beginPath(); g.moveTo(x, m.t); g.lineTo(x, m.t + ph); g.stroke(); }
      if (!bare) { g.fillStyle = '#6b665b'; g.textAlign = e ? 'center' : 'left'; g.fillText(short(Math.pow(10, e)), x, m.t + ph + 11); }
    }
    g.strokeStyle = '#1b1a17'; g.beginPath(); g.moveTo(m.l + 0.5, m.t); g.lineTo(m.l + 0.5, m.t + ph + 0.5); g.lineTo(w - m.r, m.t + ph + 0.5); g.stroke();
    if (!bare) { g.fillStyle = '#6b665b'; g.textAlign = 'center'; g.fillText('training step', m.l + pw / 2, h - 7); }

    g.save();
    g.beginPath(); g.rect(m.l + 1, m.t, pw - 1, ph); g.clip();
    g.lineJoin = 'round';
    const trace = (pts, colour, width) => {
      if (pts.length < 4) return;
      g.strokeStyle = colour; g.lineWidth = width; g.beginPath();
      for (let i = 0; i < pts.length; i += 2) g.lineTo(X(pts[i]), Y(pts[i + 1]));
      g.stroke();
    };
    trace(ghost, '#b3ab97', 1.25);
    trace(curve, '#c8371f', 1.75);
    if (curve.length) {
      g.fillStyle = '#c8371f'; g.beginPath(); g.arc(X(last), Y(curve[curve.length - 1]), 3.2, 0, 7); g.fill();
    }
    g.restore();
    if (ghost.length && !bare) {
      // The falling curves leave the bottom-left corner empty: the key goes there.
      const y = m.t + ph - 12;
      g.strokeStyle = '#b3ab97'; g.lineWidth = 1.25; g.beginPath(); g.moveTo(m.l + 9, y); g.lineTo(m.l + 25, y); g.stroke();
      g.fillStyle = '#6b665b'; g.textAlign = 'left'; g.textBaseline = 'middle';
      g.fillText('before: ' + ghostName, m.l + 30, y, pw - 36);
    }
  }

  // ---- Controls ---------------------------------------------------------------------------

  Targets.list.forEach((t, i) => {
    const b = document.createElement('button');
    b.textContent = t.name; b.title = String(i + 1);
    b.addEventListener('click', () => choose(i));
    $('targets').append(b);
  });
  BRUSHES.forEach((colour, i) => {
    const b = document.createElement('button');
    b.style.background = colour; b.setAttribute('aria-label', BRUSH_NAMES[i]); b.title = BRUSH_NAMES[i];
    b.addEventListener('click', () => { state.brush = i; sync(); });
    $('clear').before(b);
  });

  /** Make every control show the current state. */
  function sync() {
    [...$('targets').children].forEach((b, i) => b.setAttribute('aria-pressed', i === state.target));
    [...$('swatches').children].forEach((b, i) => { if (b.id !== 'clear') b.setAttribute('aria-pressed', i === state.brush); });
    const drawing = Targets.list[state.target].id === 'draw';
    $('brush').hidden = !drawing;
    $('hint').hidden = !drawing || drawn;
    $('target').classList.toggle('draw', drawing);
    $('acap').textContent = drawing ? 'Your drawing, the target' : `Target, ${SIZE} × ${SIZE} pixels`;
    $('fourier').setAttribute('aria-pressed', state.fourier);
    $('fnote').textContent = state.fourier
      ? `On: each position reaches the network as ${FREQS * 2} waves of different pitch and direction, which it can mix into fine detail.`
      : 'Off: the network is given bare x and y. It can only build soft shapes, and the detail never arrives.';
    $('pause').setAttribute('aria-pressed', state.paused);
    $('pause').textContent = state.paused ? 'Resume' : 'Pause';
    $('lr').value = Math.round(100 * Math.log(state.lr / LR_MIN) / Math.log(LR_SPAN));
    $('lrout').textContent = state.lr.toPrecision(2).replace(/\.?0+$/, '');
    $('lr').setAttribute('aria-valuetext', $('lrout').textContent);
  }

  function choose(i) { state.target = (i + Targets.list.length) % Targets.list.length; sync(); begin(); }
  function restart() { state.seed++; begin(); }
  function setFourier(on) { state.fourier = on; sync(); begin(); }
  function setPaused(p) { state.paused = p; tell('train', { type: 'set', run: state.run, paused: resting() }); sync(); }
  function setRate(lr) { state.lr = clamp(lr, LR_MIN, LR_MIN * LR_SPAN); tell('train', { type: 'set', run: state.run, lr: state.lr }); sync(); }

  $('fourier').addEventListener('click', () => setFourier(!state.fourier));
  $('pause').addEventListener('click', () => setPaused(!state.paused));
  $('restart').addEventListener('click', restart);
  $('lr').addEventListener('input', e => setRate(LR_MIN * Math.pow(LR_SPAN, e.target.value / 100)));
  $('clear').addEventListener('click', () => { wipe(); sync(); begin(); });

  addEventListener('keydown', e => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k >= '1' && k <= String(Targets.list.length)) choose(+k - 1);
    else if (k === ' ' && e.target.tagName !== 'BUTTON') { e.preventDefault(); setPaused(!state.paused); }
    else if (k === 'r') restart();
    else if (k === 'f') setFourier(!state.fourier);
    else if (k === 'h') { document.body.classList.toggle('bare'); requestAnimationFrame(sizeChart); }
    else if (k === '[') setRate(state.lr / 1.25);
    else if (k === ']') setRate(state.lr * 1.25);
    else if (k === 'escape') { state.pinned = false; look(null); }
  });

  // A hidden tab should not keep a core busy.
  document.addEventListener('visibilitychange', () => tell('train', { type: 'set', run: state.run, paused: resting() }));

  // Drawing on the target.
  let stroke = null;
  const where = e => { const box = $('target').getBoundingClientRect(); return [(e.clientX - box.left) / box.width * sheet.width, (e.clientY - box.top) / box.height * sheet.height]; };
  function daub(from, to) {
    sheetCtx.strokeStyle = BRUSHES[state.brush]; sheetCtx.lineCap = sheetCtx.lineJoin = 'round';
    sheetCtx.lineWidth = sheet.width * (state.brush === 5 ? 0.09 : 0.05);
    sheetCtx.beginPath(); sheetCtx.moveTo(from[0], from[1]); sheetCtx.lineTo(to[0], to[1]); sheetCtx.stroke();
    const first = !drawn;
    drawn = true; $('hint').hidden = true;
    if (first) begin(); else sheetDirty = true;
  }
  $('target').addEventListener('pointerdown', e => {
    if (Targets.list[state.target].id !== 'draw') return;
    e.preventDefault();
    try { $('target').setPointerCapture(e.pointerId); } catch (err) { /* not capturable: drawing still works inside the canvas */ }
    stroke = where(e); daub(stroke, stroke);
  });
  $('target').addEventListener('pointermove', e => { if (stroke) { const p = where(e); daub(stroke, p); stroke = p; } });
  ['pointerup', 'pointercancel'].forEach(type => $('target').addEventListener(type, () => { stroke = null; }));

  // ---- The frame loop ---------------------------------------------------------------------

  if (query.has('bare')) document.body.classList.add('bare');
  function layout() { cols = narrow.matches ? 8 : 16; tilesNew = !!tiles; sizeChart(); }
  addEventListener('resize', layout);
  if (window.ResizeObserver) new ResizeObserver(sizeChart).observe(chart);

  let frames = 0, shownAt = 0, textAt = 0;
  function frame(time) {
    if (local) local.tick(7, 5);                  // no workers: learn in thin slices between frames
    if (sheetDirty && Targets.list[state.target].id === 'draw') {
      const pixels = targetPixels();
      showTarget(pixels);
      ends.forEach(e => e.post({ type: 'target', run: state.run, target: pixels }));
      sheetDirty = false;
    }
    // With reduced motion the painting changes twice a second instead of shimmering continuously.
    if (fresh && (!calm || settled || time - shownAt > 500)) {
      paintingCtx.putImageData(new ImageData(fresh, SIZE, SIZE), 0, 0);
      fresh = null; shownAt = time;
    }
    if (tilesNew && tiles) { drawTiles(); tilesNew = false; }
    if (chartDirty) { chartDirty = false; drawChart(); }
    $('step').textContent = stats.step.toLocaleString('en');
    if (time - textAt > 200 || settled) {
      textAt = time;
      const ok = Number.isFinite(stats.loss);
      $('loss').textContent = ok ? stats.loss.toFixed(stats.loss < 0.001 ? 5 : 4) : '–';
      $('psnr').innerHTML = ok ? Net.psnr(stats.loss).toFixed(1) + ' <small>dB</small>' : '–';
      $('rate').textContent = stats.rate ? Math.round(stats.rate).toLocaleString('en') : '–';
    }
    if (settled) root.dataset.settled = stats.step; else delete root.dataset.settled;
    root.dataset.step = stats.step;
    root.dataset.frames = ++frames;
    requestAnimationFrame(frame);
  }

  sync();
  layout();
  begin();
  requestAnimationFrame(frame);
})();
