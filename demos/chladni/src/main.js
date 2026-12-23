(function () {
  'use strict';
  const { Plate, Voice } = window;
  const $ = id => document.getElementById(id);
  const query = new URLSearchParams(location.search);        // see README, "URL options"
  const num = (k, d) => (query.has(k) && isFinite(+query.get(k)) ? +query.get(k) : d);
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

  // The tune: sixteen modes, low to high and back, as (n, m).
  const TUNE = [[1, 2], [3, 4], [1, 4], [2, 5], [3, 5], [1, 6], [4, 5], [2, 7], [5, 6], [3, 8], [4, 7], [6, 7], [5, 8], [2, 3], [4, 9], [1, 6]];
  const BEAT = 2.4;                                           // seconds per note: time for the sand to settle
  const LOW = 1, HIGH = 9.5;                                  // range of n and m across the plate when bowing

  // ---------------------------------------------------------------- sand

  const phone = matchMedia('(hover: none)').matches;
  const MAX = Math.round(num('grains', phone ? 70000 : 160000));
  const rand = Plate.random(num('seed', 12345));
  const grains = new Float32Array(MAX * 2).map(() => rand());
  let count = MAX;
  let mode = { n: num('n', TUNE[0][0]), m: num('m', TUNE[0][1]) }, tables = Plate.tables(mode.n, mode.m);
  let energy = 0.06;                                          // how hard the plate is shaking right now

  function setMode(n, m, kick) {
    mode = { n, m };
    Plate.tables(n, m, tables);
    energy = Math.max(energy, kick);
  }

  // ---------------------------------------------------------------- drawing

  const canvas = $('plate'), ctx = canvas.getContext('2d');
  let G = 0, image, pixels, base, density, glow = new Uint8Array(256);
  const SAND = [246, 232, 204];

  function layout() {
    const css = canvas.clientWidth;
    const g = Math.round(clamp(css * Math.min(devicePixelRatio || 1, 2), 240, 880));
    if (g === G) return;
    G = canvas.width = canvas.height = g;
    image = ctx.createImageData(G, G);
    pixels = new Uint32Array(image.data.buffer);
    density = new Uint16Array(G * G);
    // The bare plate: blackened steel with a soft light from the upper left and a fine brushed grain.
    base = new Uint8Array(G * G);
    const r = Plate.random(99);
    for (let y = 0; y < G; y++) {
      let streak = 0;
      for (let x = 0; x < G; x++) {
        streak = streak * 0.92 + (r() - 0.5) * 0.08;
        const light = Math.hypot(x / G - 0.3, y / G - 0.2);
        base[y * G + x] = clamp(30 - 20 * light + streak * 60, 4, 60);
      }
    }
  }
  new ResizeObserver(layout).observe(canvas);

  function draw() {
    density.fill(0);
    const edge = G - 1;
    for (let i = 0, end = count * 2; i < end; i += 2) density[((grains[i + 1] * edge + 0.5) | 0) * G + ((grains[i] * edge + 0.5) | 0)]++;
    // How bright a pixel holding c grains is: the same look whatever the grain count and canvas size.
    const k = 0.075 * G * G / count;
    for (let c = 0; c < 256; c++) glow[c] = 255 * (1 - Math.exp(-c * k));
    for (let i = 0, n = G * G; i < n; i++) {
      const b = base[i], d = density[i];
      if (!d) { pixels[i] = 0xff000000 | (b + 3) << 16 | (b + 1) << 8 | b; continue; }
      const v = glow[d > 255 ? 255 : d];
      pixels[i] = 0xff000000 | (b + ((SAND[2] - b) * v >> 8)) << 16 | (b + ((SAND[1] - b) * v >> 8)) << 8 | (b + ((SAND[0] - b) * v >> 8));
    }
    ctx.putImageData(image, 0, 0);
  }

  // ---------------------------------------------------------------- playing

  const voice = new Voice();
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let touring = !calm && !query.has('n'), note = 0, sinceNote = 0, bowing = false, last = 0, frames = 0, slow = 0;

  function strike(i) {
    note = (i + TUNE.length) % TUNE.length;
    sinceNote = 0;
    setMode(...TUNE[note], 0.07);
    voice.play(Plate.pitch(mode.n, mode.m), { strike: true });
    label();
  }
  function label() {
    const whole = Number.isInteger(mode.n) && Number.isInteger(mode.m);
    $('mode').textContent = whole ? `${mode.n} by ${mode.m}` : `${mode.n.toFixed(1)} by ${mode.m.toFixed(1)}`;
    $('pitch').textContent = `${Plate.pitch(mode.n, mode.m).toFixed(0)} Hz`;
    $('grains').textContent = `${Math.round(count / 1000)} thousand`;
    $('tour').setAttribute('aria-pressed', touring);
    $('tour').textContent = touring ? 'Pause' : 'Play';
  }

  /** Bowing: the pointer's position chooses the mode, continuously. */
  function bow(e) {
    const box = canvas.getBoundingClientRect();
    const x = clamp((e.clientX - box.left) / box.width, 0, 1), y = clamp(1 - (e.clientY - box.top) / box.height, 0, 1);
    setMode(LOW + x * (HIGH - LOW), LOW + y * (HIGH - LOW), 0.035);
    voice.play(Plate.pitch(mode.n, mode.m), { hold: true });
    label();
  }
  canvas.addEventListener('pointerdown', e => {
    canvas.setPointerCapture(e.pointerId);
    bowing = true; touring = false;
    energy = 0.07;
    bow(e);
  });
  canvas.addEventListener('pointermove', e => { if (bowing) bow(e); });
  for (const type of ['pointerup', 'pointercancel']) canvas.addEventListener(type, () => {
    if (!bowing) return;
    bowing = false;
    voice.play(Plate.pitch(mode.n, mode.m));                  // let it ring out
  });

  const actions = {
    tour() { touring = !touring; if (touring) strike(note + 1); label(); },
    sound() {
      $('sound').setAttribute('aria-pressed', voice.toggle());
      if (voice.on) voice.play(Plate.pitch(mode.n, mode.m), { strike: true });
    },
    scatter() { for (let i = 0; i < count * 2; i++) grains[i] = rand(); energy = 0.07; },
  };
  for (const id in actions) $(id).addEventListener('click', actions[id]);
  addEventListener('keydown', e => {
    if (e.ctrlKey || e.metaKey || e.altKey || (e.key === ' ' && e.target.tagName === 'BUTTON')) return;
    const key = e.key.toLowerCase();
    if (key === ' ') actions.tour();
    else if (key === 'm') actions.sound();
    else if (key === 's') actions.scatter();
    else if (key === 'arrowright' || key === 'arrowleft') { touring = false; strike(note + (key === 'arrowright' ? 1 : -1)); }
    else return;
    e.preventDefault();
  });

  // ---------------------------------------------------------------- loop

  function frame(now) {
    const dt = Math.min(last ? (now - last) / 1000 : 1 / 60, 0.1);
    last = now;
    if (!G) layout();
    if (touring && (sinceNote += dt) > BEAT) strike(note + 1);
    // The plate rings down after each note; while bowed it keeps shaking.
    energy = Math.max(bowing ? 0.03 : 0.006, energy * Math.exp(-dt * 1.6));
    Plate.shake(grains, count, tables, energy, rand);
    draw();
    // Slower devices get less sand.
    slow = dt > 0.024 ? slow + 1 : 0;
    if (slow > 20 && count > 20000 && !query.has('grains')) { count = Math.round(count * 0.8); slow = 0; label(); }
    document.documentElement.dataset.frames = ++frames;
    requestAnimationFrame(frame);
  }
  label();
  for (let i = num('settle', 0); i > 0; i--) Plate.shake(grains, count, tables, 0.05, rand);
  requestAnimationFrame(frame);
})();
