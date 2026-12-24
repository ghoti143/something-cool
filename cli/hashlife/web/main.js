/* Hashlife in the browser. The engine, patterns and colouring are the Rust
 * library behind the command-line program; web/bridge exposes them to this
 * page, which supplies the camera controls that the terminal viewer has keys
 * for. */
(function () {
  'use strict';
  const { $, params } = Shell;
  const PATTERNS = [
    ['breeder', "Gosper's breeder: glider guns laid by the row"], ['gun', 'Glider gun'], ['guns:64', '64 glider guns'],
    ['spacefiller', 'Spacefiller: fills the plane'], ['r-pentomino', 'R-pentomino: 5 cells, settles at 1,103'],
    ['acorn', 'Acorn: 7 cells, settles at 5,206'], ['rabbits', 'Rabbits: 9 cells, settles at 17,331'],
    ['soup:256x256', 'Random soup, 256 by 256'], ['infinite-10', '10 cells that grow for ever'],
    ['infinite-1row', 'A single row that grows for ever'], ['glider', 'Glider'], ['pentadecathlon', 'Pentadecathlon, period 15'],
  ];
  const canvas = $('view'), g = canvas.getContext('2d', { alpha: false });
  let h, playing = true, following = true, dirty = true, last = 0, cost = 0, frames = 0, image = null, scale = 1;

  for (const [v, label] of PATTERNS) $('pattern').add(new Option(label, v));
  const say = (text, bad) => { $('status').textContent = text; $('status').className = 'status' + (bad ? ' bad' : ''); };
  const said = () => new TextDecoder().decode(new Uint8Array(h.memory.buffer, h.text_ptr(), h.text_len()));
  const log2 = () => +$('speed').value;

  function big(k) {                               // 2^k in words a person can weigh
    const v = 2 ** k;
    if (k < 30) return v.toLocaleString('en');
    const names = ['billion', 'trillion', 'quadrillion', 'quintillion'], i = Math.floor(Math.log10(v) / 3) - 3;
    if (i < names.length) return `${(v / 10 ** (9 + 3 * i)).toFixed(1)} ${names[i]}`;
    const e = Math.floor(Math.log10(v));
    return `${(v / 10 ** e).toFixed(1)} × 10^${e}`;
  }

  function load(text, isRle) {
    const b = new TextEncoder().encode(text), p = h.input(b.length);
    new Uint8Array(h.memory.buffer, p, b.length).set(b);
    if (!h.load(isRle ? 1 : 0, 1)) return say('That pattern could not be read: ' + said(), true);
    say('');
    speed();
    size();
    h.fit(canvas.width, canvas.height);
    follow(true);
    dirty = true;
    return true;
  }
  let source = ['breeder', false];
  const start = (text, rle) => { if (load(text, rle)) { source = [text, rle]; play(true); } };

  function speed() {
    h.set_speed(log2());
    $('speed-label').textContent = `Each tick jumps ${big(log2())} generation${log2() ? 's' : ''}`;
  }
  function size() {
    // Chunky pixels: about one per CSS pixel is plenty, and keeps it quick.
    const w = Math.max(1, Math.round(canvas.clientWidth * scale)), hh = Math.max(1, Math.round(canvas.clientHeight * scale));
    if (canvas.width !== w || canvas.height !== hh || !image) { canvas.width = w; canvas.height = hh; image = g.createImageData(w, hh); dirty = true; }
  }
  function play(on) { playing = on; $('play').textContent = on ? 'Pause' : 'Play'; }
  function follow(on) { following = on; $('fit').setAttribute('aria-pressed', on); if (on) dirty = true; }

  function tick() {
    const t = performance.now();
    const ok = h.step();
    cost = performance.now() - t;
    if (!ok) { play(false); say('Stopped: ' + said(), true); }
    dirty = true;
  }
  function draw() {
    if (following) h.fit(canvas.width, canvas.height);
    const p = h.draw(canvas.width, canvas.height);
    image.data.set(new Uint8Array(h.memory.buffer, p, image.data.length));
    g.putImageData(image, 0, 0);
    h.stats();
    const [gen, pop, w, hh, nodes, mb] = said().split('|');
    $('f-gen').textContent = gen;
    $('f-pop').textContent = pop;
    $('f-size').textContent = `${w} × ${hh} cells`;
    $('f-nodes').textContent = `${nodes} nodes, ${mb} MB`;
    $('f-ms').textContent = cost ? `${cost < 10 ? cost.toFixed(1) : Math.round(cost)} ms` : '';
    const z = h.zoom_level();
    $('f-zoom').textContent = z > 0 ? `${big(z)} cells across` : z ? `1/${2 ** -z} of a cell` : '1 cell';
    document.documentElement.dataset.frames = ++frames;
    dirty = false;
  }
  function frame(now) {
    // At most 15 jumps a second, and fewer when each takes long, so the page
    // can still answer the pointer.
    if (playing && now - last > Math.max(66, cost * 1.5)) { last = now; tick(); }
    if (dirty) draw();
    requestAnimationFrame(frame);
  }

  // ---- pointer, wheel, keys ----
  const pointers = new Map();
  const at = e => { const r = canvas.getBoundingClientRect(); return [(e.clientX - r.left) * scale, (e.clientY - r.top) * scale]; };
  const zoom = (d, x = canvas.width / 2, y = canvas.height / 2) => { h.zoom(d, x - canvas.width / 2, y - canvas.height / 2); follow(false); dirty = true; };
  let restX = 0, restY = 0, pinch = 0, wheel = 0;
  canvas.onpointerdown = e => { canvas.setPointerCapture(e.pointerId); pointers.set(e.pointerId, at(e)); pinch = 0; };
  canvas.onpointerup = canvas.onpointercancel = e => { pointers.delete(e.pointerId); pinch = 0; };
  canvas.onpointermove = e => {
    const old = pointers.get(e.pointerId);
    if (!old || !h) return;
    const p = at(e);
    pointers.set(e.pointerId, p);
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]);
      if (!pinch) pinch = d;
      if (d > pinch * 1.6 || d < pinch / 1.6) { zoom(d > pinch ? -1 : 1, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2); pinch = d; }
      return;
    }
    // Zoomed in, a cell is many pixels: save up movement until it is a cell.
    restX += p[0] - old[0]; restY += p[1] - old[1];
    const unit = 2 ** Math.max(0, -h.zoom_level());
    const dx = Math.trunc(restX / unit) * unit, dy = Math.trunc(restY / unit) * unit;
    if (dx || dy) { h.pan(dx, dy); restX -= dx; restY -= dy; follow(false); dirty = true; }
  };
  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    wheel += e.deltaY * (e.deltaMode ? 30 : 1);
    if (Math.abs(wheel) < 50) return;
    zoom(Math.sign(wheel), ...at(e));
    wheel = 0;
  }, { passive: false });
  addEventListener('keydown', e => {
    if (/INPUT|SELECT|TEXTAREA|BUTTON/.test(e.target.tagName) || !h || e.ctrlKey || e.metaKey) return;
    const pan = { ArrowLeft: [40, 0], ArrowRight: [-40, 0], ArrowUp: [0, 40], ArrowDown: [0, -40] }[e.key];
    if (pan) { h.pan(...pan); follow(false); dirty = true; }
    else if (e.key === ' ') play(!playing);
    else if (e.key === '+' || e.key === '=') zoom(-1);
    else if (e.key === '-') zoom(1);
    else if (e.key === ']' || e.key === '[') { $('speed').value = log2() + (e.key === ']' ? 1 : -1); speed(); }
    else return;
    e.preventDefault();
  });

  $('play').onclick = () => play(!playing);
  $('step').onclick = () => { play(false); tick(); };
  $('reset').onclick = () => start(...source);
  $('fit').onclick = () => follow(!following);
  $('in').onclick = () => zoom(-1);
  $('out').onclick = () => zoom(1);
  $('speed').oninput = speed;
  $('pattern').onchange = () => start($('pattern').value, false);
  $('own').onclick = () => { const on = $('own-box').hidden; $('own-box').hidden = !on; $('own').setAttribute('aria-pressed', on); };
  $('load').onclick = () => start($('rle').value, true);

  for (const k of ['pattern', 'speed']) if (params.get(k)) $(k).value = params.get(k);
  fetch('hashlife.wasm').then(r => r.arrayBuffer()).then(b => WebAssembly.instantiate(b)).then(m => {
    h = m.instance.exports;
    start($('pattern').value, false);
    new ResizeObserver(size).observe(canvas);
    for (let n = +params.get('warm') || 0; n > 0; n--) tick();
    requestAnimationFrame(frame);
  }).catch(e => say('The engine could not be loaded: ' + e.message, true));
})();
