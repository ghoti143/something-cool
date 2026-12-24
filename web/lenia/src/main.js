(function () {
  'use strict';
  const { Lenia, Species, Shaders } = window;
  const $ = id => document.getElementById(id);
  const query = new URLSearchParams(location.search);        // see README, "URL options"
  const num = (k, d) => (query.has(k) && isFinite(+query.get(k)) ? +query.get(k) : d);
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const mix = (a, b, t) => a + (b - a) * t;
  const list = Species.list;

  // ---------------------------------------------------------------- WebGL setup

  const canvas = $('view');
  const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: false, powerPreference: 'high-performance' });
  if (!gl || !gl.getExtension('EXT_color_buffer_float')) {
    document.body.classList.add('unsupported');
    return;
  }
  canvas.addEventListener('webglcontextlost', e => e.preventDefault());
  canvas.addEventListener('webglcontextrestored', () => location.reload());
  gl.bindVertexArray(gl.createVertexArray());

  function program(fragment) {
    const p = gl.createProgram();
    const shaders = [[gl.VERTEX_SHADER, Shaders.fullscreen], [gl.FRAGMENT_SHADER, fragment]].map(([type, src]) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      gl.attachShader(p, s);
      return s;
    });
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      throw new Error(shaders.map(s => gl.getShaderInfoLog(s)).join('\n') + gl.getProgramInfoLog(p));
    }
    const u = {};
    for (let i = 0, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i < n; i++) {
      const { name } = gl.getActiveUniform(p, i);
      u[name] = gl.getUniformLocation(p, name);
    }
    return { p, u };
  }

  function texture(w, h, format, filter, wrap) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    for (const k of ['MIN_FILTER', 'MAG_FILTER']) gl.texParameteri(gl.TEXTURE_2D, gl['TEXTURE_' + k], filter);
    for (const k of ['WRAP_S', 'WRAP_T']) gl.texParameteri(gl.TEXTURE_2D, gl['TEXTURE_' + k], wrap);
    gl.texStorage2D(gl.TEXTURE_2D, 1, format, w, h);
    return tex;
  }
  function framebuffer(...textures) {
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    textures.forEach((t, i) => gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, t, 0));
    gl.drawBuffers(textures.map((t, i) => gl.COLOR_ATTACHMENT0 + i));
    return fb;
  }
  const bind = (unit, tex) => { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, tex); };
  function pass(fb, w, h) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.viewport(0, 0, w, h);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  const brush = program(Shaders.brush), tally = program(Shaders.tally), show = program(Shaders.show);

  // Per species: a step program (shared by species with the same kernel) and its cells as a texture.
  const steppers = new Map();
  function prepare(sp) {
    const key = sp.R + ':' + sp.rings;
    if (!steppers.has(key)) steppers.set(key, program(Shaders.step(sp.kernel, Lenia.GROWTH)));
    sp.stepper = steppers.get(key);
    if (sp.cells && !sp.stamp) {
      // One empty cell all round, so that smooth sampling fades to nothing at the border.
      const w = sp.cells[0].length + 2, h = sp.cells.length + 2, data = new Float32Array(w * h);
      sp.cells.forEach((row, j) => row.forEach((v, i) => { data[(j + 1) * w + i + 1] = v; }));
      sp.stamp = { tex: texture(w, h, gl.R16F, gl.LINEAR, gl.CLAMP_TO_EDGE), w, h };
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RED, gl.FLOAT, data);
    }
  }

  // ---------------------------------------------------------------- the world

  // Matter lives in a 32-bit float texture that repeats at its edges (the torus). Two copies take
  // turns being read and written. The ring sums and the wakes go to half-float textures for display.
  const phone = matchMedia('(hover: none)').matches;
  let budget = clamp(num('cells', phone ? 50000 : 90000), 10816, 400000);
  let world = null;
  let which = clamp(num('scene', 0) | 0, 0, list.length - 1), sp = list[which];
  let seed = num('seed', (Math.random() * 1e9) | 0), generation = 0, edited = false;

  function build(w, h) {
    if (world) {
      [...world.matter, ...world.trail, world.field, world.blocks].forEach(t => gl.deleteTexture(t));
      [...world.stepFb.flat(), ...world.paintFb, world.tallyFb].forEach(f => gl.deleteFramebuffer(f));
    }
    const matter = [0, 1].map(() => texture(w, h, gl.R32F, gl.NEAREST, gl.REPEAT));
    const field = texture(w, h, gl.R16F, gl.LINEAR, gl.REPEAT);
    const trail = [0, 1].map(() => texture(w, h, gl.R16F, gl.LINEAR, gl.REPEAT));
    const bw = Math.ceil(w / 16), bh = Math.ceil(h / 16), blocks = texture(bw, bh, gl.RGBA32F, gl.NEAREST, gl.CLAMP_TO_EDGE);
    world = {
      w, h, matter, field, trail, blocks, bw, bh, now: 0, wake: 0,   // now / wake: which copy is current
      stepFb: matter.map(m => trail.map(t => framebuffer(m, field, t))), paintFb: matter.map(m => framebuffer(m)), tallyFb: framebuffer(blocks),
      sums: new Float32Array(bw * bh * 4),
    };
  }

  /** Fill the slide afresh. The layout is worked out on the CPU by the same code the tests run. */
  function seedWorld() {
    const cpu = Lenia.world(world.w, world.h);
    Species.populate(cpu, sp, seed);
    bind(0, world.matter[world.now]);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, world.w, world.h, gl.RED, gl.FLOAT, cpu.a);
    for (const fb of world.stepFb[world.now]) {               // no field yet, and no wakes
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.drawBuffers([gl.NONE, gl.COLOR_ATTACHMENT1, gl.COLOR_ATTACHMENT2]);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1, gl.COLOR_ATTACHMENT2]);
    }
    generation = 0; edited = false; empty = 0; mass = -1; ops.length = 0;
    if (pending) { gl.deleteSync(pending.sync); pending = null; }
  }

  function generate() {
    const s = sp.stepper;
    gl.useProgram(s.p);
    bind(0, world.matter[world.now]); gl.uniform1i(s.u.uState, 0);
    bind(1, world.trail[world.wake]); gl.uniform1i(s.u.uTrail, 1);
    gl.uniform1f(s.u.uKeep, 0.98);                           // a wake loses half its strength in 34 generations
    gl.uniform2f(s.u.uTexel, 1 / world.w, 1 / world.h);
    gl.uniform1f(s.u.uMu, sp.mu);
    gl.uniform1f(s.u.uSigma, sp.sigma);
    gl.uniform1f(s.u.uDt, 1 / sp.T);
    world.now ^= 1; world.wake ^= 1;
    pass(world.stepFb[world.now][world.wake], world.w, world.h);
    generation++;
  }

  // Pointer edits wait here until the next frame: { x, y, radius, amount } or { x, y, angle } (a creature).
  const ops = [];
  function edit() {
    gl.useProgram(brush.p);
    gl.uniform1i(brush.u.uState, 0);
    gl.uniform1i(brush.u.uStamp, 1);
    gl.uniform2f(brush.u.uSize, world.w, world.h);
    for (const op of ops.splice(0, 24)) {
      bind(0, world.matter[world.now]);
      gl.uniform2f(brush.u.uPos, Math.round(op.x), Math.round(op.y));
      gl.uniform1i(brush.u.uMode, op.angle === undefined ? 0 : 1);
      if (op.angle === undefined) {
        gl.uniform1f(brush.u.uRadius, op.radius);
        gl.uniform1f(brush.u.uAmount, op.amount);
      } else {
        bind(1, sp.stamp.tex);
        gl.uniform2f(brush.u.uStampSize, sp.stamp.w, sp.stamp.h);
        gl.uniform2f(brush.u.uRot, Math.cos(op.angle), Math.sin(op.angle));
      }
      world.now ^= 1;
      pass(world.paintFb[world.now], world.w, world.h);
    }
  }

  /**
   * Total matter, via a 16 x 16 block sum on the GPU and a read-back of a few hundred numbers. The
   * read goes through a buffer and is collected a frame or two later, so it never stalls the GPU.
   */
  let mass = -1, pending = null;
  const pack = gl.createBuffer();
  function weigh() {
    if (pending) {
      if (gl.clientWaitSync(pending.sync, 0, 0) === gl.TIMEOUT_EXPIRED) return;
      gl.deleteSync(pending.sync);
      if (pending.world === world) {
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, world.sums);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        mass = 0;
        for (let i = 0; i < world.sums.length; i += 4) mass += world.sums[i];
      }
      pending = null;
    }
    gl.useProgram(tally.p);
    bind(0, world.matter[world.now]); gl.uniform1i(tally.u.uState, 0);
    pass(world.tallyFb, world.bw, world.bh);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, world.sums.byteLength, gl.STREAM_READ);
    gl.readPixels(0, 0, world.bw, world.bh, gl.RGBA, gl.FLOAT, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    pending = { sync: gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0), world };
    gl.flush();
  }

  // ---------------------------------------------------------------- screen

  // The view covers the canvas with the world, centred; a little of the longer side may be cropped.
  let W = 0, H = 0, layoutDirty = true;
  const view = { scale: 1, x: 0, y: 0 };                     // cells per device pixel, and the cell at the corner
  new ResizeObserver(() => { layoutDirty = true; }).observe(canvas);
  function layout() {
    layoutDirty = false;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(2, Math.round(canvas.clientWidth * dpr)), h = Math.max(2, Math.round(canvas.clientHeight * dpr));
    if (w !== W || h !== H) { canvas.width = W = w; canvas.height = H = h; }
    // A new slide when there is none, or when the window's shape has changed a lot (a phone turned round).
    const shape = world ? (world.w / world.h) / (W / H) : 0;
    if (!world || shape > 1.3 || shape < 0.77) {
      build(...Species.fit(canvas.clientWidth, canvas.clientHeight, budget));
      seedWorld();
    }
    view.scale = Math.min(world.w / W, world.h / H);
    view.x = (world.w - W * view.scale) / 2;
    view.y = (world.h - H * view.scale) / 2;
  }

  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let dark = query.has('dark'), darkness = dark ? 1 : 0, fade = query.has('warm') ? 1 : 0, clock = 0;
  function render() {
    gl.useProgram(show.p);
    bind(0, world.matter[world.now]); gl.uniform1i(show.u.uState, 0);
    bind(1, world.field); gl.uniform1i(show.u.uField, 1);
    bind(2, world.trail[world.wake]); gl.uniform1i(show.u.uTrail, 2);
    gl.uniform1f(show.u.uWake, sp.scene === 'shoal' ? 1 : 0.2);   // in a soup everything is somebody's wake
    gl.uniform2f(show.u.uRes, W, H);
    gl.uniform2f(show.u.uOrigin, view.x, view.y);
    gl.uniform1f(show.u.uScale, view.scale);
    gl.uniform1f(show.u.uMu, sp.mu);
    gl.uniform1f(show.u.uSigma, sp.sigma);
    gl.uniform1f(show.u.uDark, darkness);
    gl.uniform1f(show.u.uFade, fade * fade * (3 - 2 * fade));
    gl.uniform1f(show.u.uTime, calm ? 0 : clock);
    pass(null, W, H);
  }

  // ---------------------------------------------------------------- pace

  // `rate` is the pace asked for, in generations per second. `cap` is how many generations a frame
  // may run; it falls when frames run long and creeps back up later. If one generation per frame is
  // still too slow, the slide itself is rebuilt with fewer cells.
  let rate = clamp(num('speed', calm ? 15 : 60), 4, 240), paused = query.has('paused'), owed = 0;
  const perf = { frame: 16.7, settle: 0, cap: 4, calm: 0, gens: 0, since: 0, pace: 0, fps: 60 };
  function tune(dt, ran) {
    perf.frame = mix(perf.frame, dt * 1000, 0.08);
    perf.settle += dt;
    if (perf.settle < 0.6 || !ran) return;
    if (perf.frame > 20.5) {
      if (perf.cap > 1) perf.cap = Math.max(1, perf.cap * 0.7);
      else if (!query.has('cells') && budget > 24000) {
        budget *= 0.62;
        build(...Species.fit(canvas.clientWidth, canvas.clientHeight, budget));
        seedWorld();
        layoutDirty = true;
      } else return;
      perf.settle = 0; perf.frame = 17; perf.calm = 0;
    } else if (perf.frame < 18 && (perf.calm += dt) > 12 && perf.cap < 4) {
      perf.cap = Math.min(4, perf.cap * 1.2);
      perf.settle = 0; perf.calm = 0;
    }
  }

  // ---------------------------------------------------------------- interface

  let tool = 'creature', empty = 0, notice = '';
  const TOOLS = ['creature', 'matter', 'erase'];
  const usable = t => t !== 'creature' || !!sp.cells;

  function choose(k, fresh = true) {
    which = (k + list.length) % list.length; sp = list[which];
    prepare(sp);
    if (!usable(tool)) tool = 'matter';
    else if (sp.cells && tool === 'matter' && !chosenTool) tool = 'creature';
    if (fresh && world) { seed = (Math.random() * 1e9) | 0; seedWorld(); }
    notice = '';
    label();
  }
  let chosenTool = false;                                    // has the person picked a brush themselves?
  function label() {
    $('name').textContent = sp.name;
    $('about').textContent = notice || sp.about;
    document.querySelectorAll('#scenes button').forEach((b, i) => b.setAttribute('aria-pressed', i === which));
    for (const t of TOOLS) {
      $(t).setAttribute('aria-pressed', t === tool);
      $(t).disabled = !usable(t);
    }
    $('pause').textContent = paused ? 'Play' : 'Pause';
    $('pause').setAttribute('aria-pressed', paused);
    $('light').setAttribute('aria-pressed', dark);
    document.body.classList.toggle('dark', dark);
    $('speed').value = Math.round(Math.log(rate / 4) / Math.log(60) * 100);
    $('speed').setAttribute('aria-valuetext', `${Math.round(rate)} generations per second`);
  }

  function readouts() {
    weigh();
    if (mass < 0) return;                                    // the first measurement is still on its way
    const share = mass / (world.w * world.h) * 100;
    $('gen').textContent = generation.toLocaleString('en');
    $('mass').textContent = `${share < 10 ? share.toFixed(1) : share.toFixed(0)}%`;
    $('heads').textContent = sp.unit ? (share > 12 ? 'overgrown' : String(Math.round(mass / sp.unit))) : 'one sheet';
    $('pace').textContent = `${paused ? 0 : Math.round(perf.pace)}/s at ${Math.round(perf.fps)} fps`;
    // A slide where everything has died is replaced, unless the person has been editing it.
    empty = mass < 1 ? empty + 1 : 0;
    const say = empty < 3 ? '' : edited ? 'Nothing is alive. Paint some in, or press New slide.' : 'This culture died out. Preparing a new slide.';
    if (say !== notice) { notice = say; label(); }
    if (empty > 12 && !edited) { seed = (Math.random() * 1e9) | 0; seedWorld(); }
  }

  $('scenes').innerHTML = list.map((s, i) => `<button id="scene${i}" title="${i + 1}">${s.name}</button>`).join('');
  list.forEach((s, i) => $('scene' + i).addEventListener('click', () => choose(i)));

  const actions = {
    pause() { paused = !paused; label(); },
    reset() { seed = (Math.random() * 1e9) | 0; seedWorld(); notice = ''; label(); },
    light() { dark = !dark; label(); },
    creature() { pick('creature'); }, matter() { pick('matter'); }, erase() { pick('erase'); },
  };
  function pick(t) { if (usable(t)) { tool = t; chosenTool = true; label(); } }
  for (const id in actions) $(id).addEventListener('click', actions[id]);
  $('speed').addEventListener('input', e => { rate = 4 * 60 ** (e.target.value / 100); label(); });

  // ---------------------------------------------------------------- pointer

  const cell = e => {
    const r = canvas.getBoundingClientRect(), k = W / r.width * view.scale;
    return { x: view.x + (e.clientX - r.left) * k, y: view.y + (e.clientY - r.top) * k };
  };
  const reach = () => (tool === 'erase' ? sp.R * 1.3 : tool === 'matter' ? sp.R * 0.55 : sp.R * 0.9);
  const strokes = new Map();
  function dab(p) {
    if (tool === 'erase') ops.push({ x: p.x, y: p.y, radius: reach(), amount: -4 });
    else ops.push({ x: p.x, y: p.y, radius: reach(), amount: 0.45 });
  }
  function release(p, heading) {
    ops.push({ x: p.x, y: p.y, angle: heading - sp.heading });
  }
  const ring = $('ring');
  function aim(e) {
    const size = reach() * 2 / view.scale * canvas.clientWidth / W;
    ring.style.width = ring.style.height = size + 'px';
    ring.style.transform = `translate(${e.clientX - size / 2}px, ${e.clientY - size / 2}px)`;
  }
  canvas.addEventListener('pointerdown', e => {
    canvas.setPointerCapture(e.pointerId);
    const p = cell(e);
    strokes.set(e.pointerId, { last: p, dropped: false });
    edited = true;
    if (tool !== 'creature') dab(p);
    aim(e);
  });
  canvas.addEventListener('pointermove', e => {
    aim(e);
    const s = strokes.get(e.pointerId);
    if (!s) return;
    const p = cell(e), dx = p.x - s.last.x, dy = p.y - s.last.y, d = Math.hypot(dx, dy);
    if (tool === 'creature') {
      // Dragging lays a trail of creatures that swim the way the pointer is going.
      if (d < sp.R * (s.dropped ? 3.4 : 0.8)) return;
      release(p, Math.atan2(dy, dx));
      s.dropped = true;
    } else {
      const gap = reach() * 0.4;
      if (d < gap) return;
      for (let t = gap; t <= d; t += gap) dab({ x: s.last.x + dx * t / d, y: s.last.y + dy * t / d });
    }
    s.last = p;
  });
  for (const type of ['pointerup', 'pointercancel']) {
    canvas.addEventListener(type, e => {
      const s = strokes.get(e.pointerId);
      strokes.delete(e.pointerId);
      if (s && type === 'pointerup' && tool === 'creature' && !s.dropped) release(s.last, Math.random() * 2 * Math.PI);
    });
  }

  addEventListener('keydown', e => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const key = e.key.toLowerCase(), control = e.target.tagName;
    if ((key === ' ' && control === 'BUTTON') || (control === 'INPUT' && key.startsWith('arrow'))) return;
    if (key >= '1' && key <= String(list.length)) choose(+key - 1);
    else if (key === ' ') actions.pause();
    else if (key === 'r') actions.reset();
    else if (key === 'l') actions.light();
    else if (key === 'b') { let i = TOOLS.indexOf(tool); do i = (i + 1) % 3; while (!usable(TOOLS[i])); pick(TOOLS[i]); }
    else if (key === 'arrowright' || key === 'arrowleft') { rate = clamp(rate * (key === 'arrowright' ? 1.25 : 0.8), 4, 240); label(); }
    else if (key === '.' && paused) owed = 1;
    else if (key === 'f') (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.())?.catch(() => {});
    else if (key === 'h') document.body.classList.toggle('bare');
    else return;
    e.preventDefault();
  });

  // ---------------------------------------------------------------- loop

  if (query.has('bare')) document.body.classList.add('bare');
  choose(which, false);
  layout();
  for (let i = num('warm', 0); i > 0; i--) generate();
  let last = 0, frames = 0, nextRead = 0;
  function loop(now) {
    const raw = last ? (now - last) / 1000 : 1 / 60;
    last = now;
    const dt = Math.min(raw, 1 / 20);
    clock += dt;
    fade = Math.min(1, fade + dt * 1.6);
    darkness = mix(darkness, dark ? 1 : 0, 1 - Math.exp(-dt * 7));
    if (layoutDirty) layout();
    if (ops.length) edit();

    if (!paused) owed = Math.min(owed + rate * dt, perf.cap);
    let ran = 0;
    for (; owed >= 1; owed--, ran++) generate();
    if (raw < 0.5) tune(raw, ran);
    perf.gens += ran; perf.since += raw;
    render();
    if (now > nextRead) {
      nextRead = now + 300;
      perf.pace = perf.gens / Math.max(perf.since, 1e-3); perf.fps = 1000 / perf.frame;
      perf.gens = perf.since = 0;
      readouts();
    }
    document.documentElement.dataset.frames = ++frames;
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
})();
