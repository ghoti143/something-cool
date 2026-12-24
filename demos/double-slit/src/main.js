(function () {
  'use strict';
  const { Quantum: Q, Shaders } = window;
  const $ = id => document.getElementById(id);
  const query = new URLSearchParams(location.search);        // see README, "URL options"
  const num = (k, d) => (query.has(k) && isFinite(+query.get(k)) ? +query.get(k) : d);
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const mix = (a, b, t) => a + (b - a) * t;
  const L = Shaders.layout, PAD = Q.PAD;

  // ---------------------------------------------------------------- WebGL setup

  const canvas = $('view');
  const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: false, powerPreference: 'high-performance' });
  if (!gl || !gl.getExtension('EXT_color_buffer_float')) {
    document.body.classList.add('unsupported');
    return;
  }
  const timer = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  canvas.addEventListener('webglcontextlost', e => e.preventDefault());
  canvas.addEventListener('webglcontextrestored', () => location.reload());
  gl.bindVertexArray(gl.createVertexArray());
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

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
  function target(w, h, format, filter) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    for (const k of ['MIN_FILTER', 'MAG_FILTER']) gl.texParameteri(gl.TEXTURE_2D, gl['TEXTURE_' + k], filter);
    for (const k of ['WRAP_S', 'WRAP_T']) gl.texParameteri(gl.TEXTURE_2D, gl['TEXTURE_' + k], gl.CLAMP_TO_EDGE);
    gl.texStorage2D(gl.TEXTURE_2D, 1, format, w, h);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { tex, fb, w, h };
  }
  const release = t => { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb); };
  function wipe(t) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }
  /** Use a program; `set` maps uniform names to a number, an array, or {tex} / {int}. Textures take units in order. */
  function use(prog, set) {
    gl.useProgram(prog.p);
    let unit = 0;
    for (const name in set) {
      const at = prog.u[name], v = set[name];
      if (at == null) continue;
      if (v.tex) { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, v.tex); gl.uniform1i(at, unit++); }
      else if (v.int !== undefined) gl.uniform1i(at, v.int);
      else if (typeof v === 'number') gl.uniform1f(at, v);
      else gl['uniform' + v.length + 'fv'](at, v);
    }
  }
  function pass(t, w, h) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, t ? t.fb : null);
    gl.viewport(0, 0, t ? t.w : w, t ? t.h : h);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  /**
   * Read small float targets back without stalling: the pixels go to buffers on the GPU and are
   * collected a frame or two later, once the driver says they are ready. `sizes` lists [w, h] pairs.
   */
  function reader(sizes) {
    const slots = sizes.map(([w, h]) => ({ w, h, buf: null, out: new Float32Array(w * h * 4) }));
    let sync = null, tag = null;
    const drop = () => { for (const s of slots) { gl.deleteBuffer(s.buf); s.buf = null; } if (sync) gl.deleteSync(sync); sync = null; };
    return {
      busy: () => !!sync,
      request(targets, label) {
        slots.forEach((s, i) => {                           // a fresh buffer each time: browsers track reuse badly
          s.buf = gl.createBuffer();
          gl.bindFramebuffer(gl.FRAMEBUFFER, targets[i].fb);
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, s.buf);
          gl.bufferData(gl.PIXEL_PACK_BUFFER, s.out.byteLength, gl.STREAM_READ);
          gl.readPixels(0, 0, s.w, s.h, gl.RGBA, gl.FLOAT, 0);
        });
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        tag = label;
        gl.flush();
      },
      collect() {
        if (!sync) return null;
        const state = gl.clientWaitSync(sync, 0, 0);
        if (state === gl.TIMEOUT_EXPIRED) return null;
        if (state !== gl.WAIT_FAILED) for (const s of slots) {
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, s.buf);
          gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, s.out);
        }
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        drop();
        return state === gl.WAIT_FAILED ? null : { data: slots.map(s => s.out), tag };
      },
      free: drop,
    };
  }

  const sim = program(Shaders.sim), launcher = program(Shaders.launch), detect = program(Shaders.detect);
  const measure = program(Shaders.measure), show = program(Shaders.show);

  // ---------------------------------------------------------------- the scene

  // Hard walls: one byte per unit square, drawn on by hand and sampled smoothly by every shader.
  const wallTex = target(Q.LX, Q.LY, gl.R8, gl.LINEAR);
  let walls = new Uint8Array(Q.LX * Q.LY), wallsDirty = true;
  // The plate: a little image the detections are dotted onto, one texel per unit.
  const PLATE_W = L.p1 - L.p0, PLATE_H = L.FH;
  const plateTex = target(PLATE_W, PLATE_H, gl.R8, gl.LINEAR);
  const plate = new Uint8Array(PLATE_W * PLATE_H);
  let plateDirty = true, hitCount = 0;
  const rand = Q.random(num('seed', 20260101));
  const HITS = num('hits', 4000);                             // detections per packet, if all of it arrived

  let scene = Q.presets[0], field = Q.NO_FIELD, edited = false;
  let k = scene.k, separation = scene.d;
  let shot = null;                                           // the packet that is launched on a loop
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let paused = false, stopped = false;

  // ---------------------------------------------------------------- the grid

  const phone = matchMedia('(hover: none)').matches;
  let level = -1, G = null, psi = [], total = [], sums = [], readings = null;
  let time = 0, clock = 0, slack = 0, epoch = 0, screenEpoch = 0;   // time since launch, and since the page opened
  let prob = 1, probFresh = false, densest = 0, exposure = 1, peak = 0, arrived = 0, arrivedAtLaunch = 0, lastScreen = null, fringe = null;

  function setLevel(next) {
    [...psi, ...total, ...sums].forEach(release);
    readings?.free();
    level = next;
    G = Q.grid(level);
    psi = [0, 1].map(() => target(G.nx, G.ny, gl.RG32F, gl.NEAREST));
    total = [0, 1].map(() => target(1, G.ny, gl.R32F, gl.NEAREST));
    sums = [target(G.nx / 4, G.ny / 4, gl.R32F, gl.NEAREST), target(G.nx / 16, G.ny / 16, gl.R32F, gl.NEAREST)];
    readings = reader([[sums[1].w, sums[1].h], [1, G.ny]]);
    clearScreen();
  }

  const world = () => ({ uWall: wallTex, uDx: G.dx, uWell: [field.w2, field.cx, field.cy], uBar: [field.bx, field.bw, field.bv] });
  function sweep(part, dt) {
    use(sim, { uPsi: psi[0], ...world(), uPart: { int: part }, uDt: dt });
    pass(psi[1]);
    psi.reverse();
  }
  function advance(steps) {
    for (let i = 0; i < steps; i++) {
      sweep(0, G.dt);
      sweep(1, -G.dt);
      use(detect, { uPsi: psi[0], uSum: total[0], uColumn: { int: Math.floor(Q.DETECTOR / G.dx) }, uDt: G.dt, uDx: G.dx });
      pass(total[1]);
      total.reverse();
    }
    time += steps * G.dt; clock += steps * G.dt;
  }

  /** Forget what has reached the detector: the scene changed, so the old pattern no longer applies. */
  function clearScreen() {
    total.forEach(wipe);
    screenEpoch++;
    plate.fill(0); plateDirty = true; hitCount = 0;
    peak = arrived = arrivedAtLaunch = 0; lastScreen = null; fringe = null;
  }

  function fire(p) {
    if (wallsDirty) uploadWalls();
    shot = p;
    use(launcher, { uPsi: psi[0], ...world(), uStart: [p.x0, p.y0], uK: [p.kx, p.ky], uSize: [p.sx, p.sy], uAmp: Q.amplitude(p) });
    pass(psi[1]);
    psi.reverse();
    sweep(1, -G.dt / 2);                                     // carry the imaginary part to t = dt/2
    time = 0; slack = 0; epoch++;
    prob = 1; probFresh = false; densest = 0; exposure = 1; arrivedAtLaunch = arrived;
  }
  const beam = () => ({ ...scene.packet, kx: scene.packet.dir[0] * k, ky: scene.packet.dir[1] * k });

  function uploadWalls() {
    gl.bindTexture(gl.TEXTURE_2D, wallTex.tex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, Q.LX, Q.LY, gl.RED, gl.UNSIGNED_BYTE, walls);
    wallsDirty = false;
  }
  function build() {                                         // walls and potential from the scene
    walls = Q.rasterize(scene.walls(separation));
    field = { ...Q.NO_FIELD, ...scene.field };
    wallsDirty = true; edited = false;
  }
  function choose(i) {
    scene = Q.presets[i];
    k = scene.k;
    if (scene.d) separation = scene.d;
    build(); clearScreen(); fire(beam()); controls();
  }

  // ---------------------------------------------------------------- measuring

  function measureNow() {
    use(measure, { uPsi: psi[0], ...world(), uMode: { int: 0 }, uDt: G.dt });
    pass(sums[0]);
  }
  function requestReadings() {
    if (readings.busy()) return;
    use(measure, { uTex: sums[0], uMode: { int: 1 } });
    pass(sums[1]);
    readings.request([sums[1], total[0]], [epoch, screenEpoch]);
  }
  function collectReadings() {
    const got = readings.collect();
    if (!got) return;
    const [n, s] = got.data;
    if (got.tag[0] === epoch) {
      let sum = 0, most = 0;
      for (let i = 0; i < n.length; i += 4) { sum += n[i]; most = Math.max(most, n[i]); }
      prob = sum * G.dx * G.dx; probFresh = true;
      densest = most / 256;                                  // each texel is the sum over 16 x 16 cells
    }
    if (got.tag[1] !== screenEpoch) return;
    const now = new Float32Array(G.ny), fresh = new Float32Array(G.ny);
    let sum = 0, gain = 0;
    peak = 0;
    for (let j = 0; j < G.ny; j++) {
      now[j] = s[j * 4];
      sum += now[j];
      fresh[j] = Math.max(0, now[j] - (lastScreen ? lastScreen[j] : 0));
      gain += fresh[j];
      const y = (j + 0.5) * G.dx;
      if (y > PAD && y < Q.LY - PAD) peak = Math.max(peak, now[j]);
    }
    arrived = sum * G.dx;
    lastScreen = now;
    expose(fresh, gain * G.dx);
    const rows = Math.round(PAD / G.dx);
    fringe = scene.slits > 1 && !edited && arrived > 0.01 ? Q.measureFringes(now.subarray(rows, G.ny - rows), G.dx) : null;
  }
  /* Born rule: the probability that arrived since the last reading becomes a few random detections. */
  function expose(fresh, amount) {
    const want = HITS * amount, count = Math.floor(want) + (rand() < want % 1 ? 1 : 0);
    if (hitCount > 5000) { for (let i = 0; i < plate.length; i++) plate[i] *= 0.985; hitCount *= 0.985; plateDirty = true; }   // old dots fade
    for (const h of Q.sampleHits(fresh, count, rand)) {
      const row = Math.floor(h * G.dx - PAD), col = 1 + Math.floor(rand() * (PLATE_W - 2));
      if (row < 0 || row >= PLATE_H) continue;
      const at = row * PLATE_W + col;
      plate[at] = Math.min(255, plate[at] + 150);
      hitCount++; plateDirty = true;
    }
  }

  // ---------------------------------------------------------------- screen

  let W = 0, H = 0, layoutDirty = true;
  const view = { x: 0, y: 0, scale: 1, turned: false };       // where the plate sits on the canvas, in device pixels
  new ResizeObserver(() => { layoutDirty = true; }).observe(canvas);
  new ResizeObserver(() => { layoutDirty = true; }).observe($('top'));
  new ResizeObserver(() => { layoutDirty = true; }).observe($('panel'));
  function layout() {
    layoutDirty = false;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(2, Math.round(canvas.clientWidth * dpr)), h = Math.max(2, Math.round(canvas.clientHeight * dpr));
    if (w !== W || h !== H) { canvas.width = W = w; canvas.height = H = h; }
    // The plate takes the space between the heading and the controls, turned on end if that makes it bigger.
    const bare = document.body.classList.contains('bare'), m = (bare ? 0.03 * Math.min(w, h) : 14 * dpr);
    const top = bare ? m : $('top').getBoundingClientRect().bottom * dpr + m;
    const bottom = bare ? h - m : $('panel').getBoundingClientRect().top * dpr - m;
    const fw = w - 2 * m, fh = Math.max(40, bottom - top);
    const flat = Math.min(fw / L.W, fh / L.FH), tall = Math.min(fw / L.FH, fh / L.W);
    view.turned = tall > flat * 1.15;
    view.scale = Math.max(flat, view.turned ? tall : 0);
    const cw = (view.turned ? L.FH : L.W) * view.scale, ch = (view.turned ? L.W : L.FH) * view.scale;
    view.x = Math.round((w - cw) / 2); view.y = Math.round(top + (fh - ch) / 2);
  }
  /** Pointer position to plate coordinates (a along the flight, c across), in units. */
  function toPlate(e) {
    const r = canvas.getBoundingClientRect(), s = W / r.width;
    const qx = ((e.clientX - r.left) * s - view.x) / view.scale, qy = ((e.clientY - r.top) * s - view.y) / view.scale;
    return view.turned ? [L.W - qy, qx] : [qx, qy];
  }

  let aim = null, fade = query.has('warm') || calm ? 1 : 0;
  function render() {
    if (plateDirty) {
      gl.bindTexture(gl.TEXTURE_2D, plateTex.tex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, PLATE_W, PLATE_H, gl.RED, gl.UNSIGNED_BYTE, plate);
      plateDirty = false;
    }
    use(show, {
      uPsi: psi[0], uWall: wallTex, uGlow: sums[0], uSum: total[0], uPlate: plateTex,
      uRes: [W, H], uOrigin: [view.x, view.y], uScale: view.scale, uTurned: +view.turned, uDx: G.dx,
      uRef: Q.amplitude(shot) ** 2, uExposure: exposure * num('exposure', 1), uPeak: Math.max(peak, 2.5e-4), uFade: fade * fade,
      uWell: [field.w2, field.cx, field.cy], uBar: [field.bx, field.bw, field.bv],
      uAim: aim ? aim.size : 0, uArrow: aim ? [aim.a0, aim.c0, aim.a1, aim.c1] : [0, 0, 0, 0],
    });
    pass(null, W, H);
  }

  // ---------------------------------------------------------------- pace

  /*
   * Simulated time runs at a fixed rate, so a finer grid (dt shrinks as dx^2) costs more sub-steps
   * per frame as well as more cells. Start in the middle, move up when frames are comfortably quick
   * and down when they are not; if even the coarsest grid is too slow, let time run slower instead.
   */
  const RATE = num('pace', 150);
  const perf = { frame: 16.7, gpu: 0, queries: [], settle: 0, quick: 0, ceiling: Q.LEVELS.length - 1, want: -1, slow: 1 };
  function tune(dt) {
    perf.frame = mix(perf.frame, dt * 1000, 0.08);
    perf.settle += dt;
    if (query.has('grid') || paused || perf.settle < 1) return;
    perf.quick = perf.frame < 18.2 && (!perf.gpu || perf.gpu < 5) ? perf.quick + dt : 0;
    if (perf.frame > 21) {
      if (level > 0) { perf.ceiling = level - 1; setLevel(level - 1); fire(shot); }
      else perf.slow = Math.max(0.5, perf.slow * 0.85);
      perf.settle = 0; perf.frame = 17; perf.gpu = 0;
    } else if (perf.quick > 6 && level < perf.ceiling) perf.want = level + 1;      // applied at the next launch
  }

  function frame(dt) {
    while (perf.queries.length && gl.getQueryParameter(perf.queries[0], gl.QUERY_RESULT_AVAILABLE)) {
      const q = perf.queries.shift();
      if (!gl.getParameter(timer.GPU_DISJOINT_EXT)) perf.gpu = mix(perf.gpu || 0, gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6, perf.gpu ? 0.15 : 1);
      gl.deleteQuery(q);
    }
    const q = timer && perf.queries.length < 4 ? gl.createQuery() : null;
    if (q) gl.beginQuery(timer.TIME_ELAPSED_EXT, q);

    if (wallsDirty) uploadWalls();
    if (!paused) {
      slack += RATE * perf.slow * dt;
      const steps = clamp(Math.floor(slack / G.dt), 0, Math.ceil(RATE / 30 / G.dt));
      slack -= steps * G.dt;
      advance(steps);
      if (clock >= num('stop', Infinity) && !stopped) { stopped = true; setPaused(true); }
      // Launch again once the packet has left (or, where nothing can leave, after a while).
      const spent = probFresh && prob < 0.03 && time > 150;
      if ((spent || time > (scene.life || 2600)) && !aim) {
        if (calm && !query.has('loop')) setPaused(true);
        else {
          if (perf.want > level) { setLevel(perf.want); perf.settle = 0; perf.quick = 0; }
          perf.want = -1;
          fire(shot);
        }
      }
    }
    measureNow();
    collectReadings();
    if (frames % 5 === 0) requestReadings();
    // Turn the brightness up as the wave thins out, so that its densest part stays about as bright as the packet began.
    if (densest > 0) exposure = mix(exposure, clamp(Math.pow(0.8 * Q.amplitude(shot) ** 2 / densest, 0.8), 1, 40), 0.06);
    render();
    if (q) { gl.endQuery(timer.TIME_ELAPSED_EXT); perf.queries.push(q); }
  }

  // ---------------------------------------------------------------- readouts and controls

  const nm = x => (x >= 100 ? x.toFixed(0) : x.toFixed(1));
  function readouts() {
    const e = Q.electron(Math.hypot(shot.kx, shot.ky));
    $('prob').textContent = `${(prob * 100).toFixed(1)}%`;
    $('reach').textContent = `${(Math.max(0, arrived - arrivedAtLaunch) * 100).toFixed(1)}%`;
    $('energy').textContent = `${e.energy.toFixed(1)} meV · ${nm(e.wavelength)} nm`;
    const predicted = scene.slits > 1 && !edited ? Q.fringeSpacing(2 * Math.PI / k, Q.DETECTOR - Q.WALL_X, separation) : 0;
    $('fringe').textContent = predicted ? `${nm(predicted)} nm · ${fringe ? nm(fringe.spacing) + ' nm' : '…'}` : '–';
    $('speed').textContent = `${(1000 / perf.frame).toFixed(0)} fps · ${G.nx} × ${G.ny}`;
  }
  function controls() {
    document.querySelectorAll('#scenes button').forEach((b, i) => b.setAttribute('aria-pressed', Q.presets[i] === scene && !edited));
    for (const t of ['draw', 'erase', 'launch']) $(t).setAttribute('aria-pressed', tool === t);
    $('k').value = k; $('kOut').textContent = `${Q.electron(k).energy.toFixed(1)} meV`;
    $('d').value = separation; $('dOut').textContent = `${separation} nm`;
    $('d').disabled = !(scene.slits > 1);
    $('d').closest('label').classList.toggle('off', !(scene.slits > 1));
    $('pause').textContent = paused ? 'Play' : 'Pause';
    $('pause').setAttribute('aria-pressed', paused);
    canvas.dataset.tool = tool;
  }
  function setPaused(p) { paused = p; controls(); }

  let tool = ['draw', 'erase', 'launch'].includes(query.get('tool')) ? query.get('tool') : 'draw';
  $('scenes').innerHTML = Q.presets.map((s, i) => `<button id="scene${i}" title="${i + 1}">${s.name}</button>`).join('');
  Q.presets.forEach((s, i) => $('scene' + i).addEventListener('click', () => choose(i)));
  for (const t of ['draw', 'erase', 'launch']) $(t).addEventListener('click', () => { tool = t; controls(); });
  $('k').addEventListener('input', e => {
    const was = Math.hypot(shot.kx, shot.ky);
    k = +e.target.value;
    clearScreen(); fire({ ...shot, kx: shot.kx / was * k, ky: shot.ky / was * k }); controls();
  });
  $('d').addEventListener('input', e => {
    separation = +e.target.value;
    build(); clearScreen(); fire(beam()); controls();
  });
  const actions = {
    pause() { setPaused(!paused); },
    clear() { walls = new Uint8Array(Q.LX * Q.LY); field = Q.NO_FIELD; wallsDirty = true; edited = true; clearScreen(); controls(); },
    again() { fire(shot); },
  };
  for (const id in actions) $(id).addEventListener('click', actions[id]);

  // Pointer: draw or erase walls, or drag out a launch (start = where, drag = which way and how fast).
  const K_MIN = +$('k').min, K_MAX = +$('k').max;
  let stroke = null;
  function brush(a, c) {
    const r = tool === 'erase' ? 9 : 3.5, from = stroke.last || [a, c];
    const n = Math.max(1, Math.ceil(Math.hypot(a - from[0], c - from[1]) / 1.5));
    for (let i = 1; i <= n; i++) Q.stamp(walls, mix(from[0], a, i / n) + PAD, mix(from[1], c, i / n) + PAD, r, tool === 'erase' ? 0 : 255);
    stroke.last = [a, c];
    wallsDirty = true;
    if (!edited) { edited = true; controls(); }
    clearScreen();
  }
  const inField = (a, c) => a >= 0 && a <= L.FW && c >= 0 && c <= L.FH;
  canvas.addEventListener('pointerdown', e => {
    if (stroke || e.button > 0) return;
    const [a, c] = toPlate(e);
    if (!inField(a, c)) return;
    canvas.setPointerCapture(e.pointerId);
    stroke = { id: e.pointerId, a, c };
    if (tool === 'launch') aim = { a0: a, c0: c, a1: a, c1: c, size: 16 };
    else brush(a, c);
    e.preventDefault();
  });
  canvas.addEventListener('pointermove', e => {
    if (!stroke || e.pointerId !== stroke.id) return;
    const [a, c] = toPlate(e);
    if (aim) { aim.a1 = a; aim.c1 = c; } else brush(clamp(a, -PAD, L.FW + PAD), clamp(c, -PAD, L.FH + PAD));
  });
  function finish(e) {
    if (!stroke || e.pointerId !== stroke.id) return;
    if (aim && e.type === 'pointerup') {
      // The arrow's length sets the momentum; a tap launches to the right at the current energy.
      const da = aim.a1 - aim.a0, dc = aim.c1 - aim.c0, len = Math.hypot(da, dc);
      if (len > 4) k = clamp(Math.round(len * 0.008 / 0.01) * 0.01, K_MIN, K_MAX);
      const dir = len > 4 ? [da / len, dc / len] : [1, 0];
      clearScreen();
      fire({ x0: aim.a0 + PAD, y0: aim.c0 + PAD, kx: dir[0] * k, ky: dir[1] * k, sx: aim.size, sy: aim.size });
      if (paused) setPaused(false);
      controls();
    }
    stroke = aim = null;
  }
  canvas.addEventListener('pointerup', finish);
  canvas.addEventListener('pointercancel', finish);

  addEventListener('keydown', e => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const key = e.key.toLowerCase(), tag = e.target.tagName;
    if (key === ' ' && tag === 'BUTTON') return;
    if (tag === 'INPUT' && key.startsWith('arrow')) return;
    if (key >= '1' && key <= String(Q.presets.length)) choose(+key - 1);
    else if (key === ' ') actions.pause();
    else if (key === 'd' || key === 'e' || key === 'l') { tool = { d: 'draw', e: 'erase', l: 'launch' }[key]; controls(); }
    else if (key === 'c') actions.clear();
    else if (key === 'r') actions.again();
    else if (key === 'h') { document.body.classList.toggle('bare'); layoutDirty = true; }
    else return;
    e.preventDefault();
  });

  // ---------------------------------------------------------------- start

  if (query.has('bare')) document.body.classList.add('bare');
  scene = Q.presets[clamp(num('scene', 0) | 0, 0, Q.presets.length - 1)];
  k = clamp(num('k', scene.k), K_MIN, K_MAX);
  separation = clamp(Math.round(num('d', scene.d || 56)), +$('d').min, +$('d').max);
  setLevel(clamp(num('grid', phone ? 0 : 1) | 0, 0, Q.LEVELS.length - 1));
  build(); fire(beam());
  // `warm` (or reduced motion) starts part-way through the flight, with the wave already in the slits.
  for (let left = Math.round(num('warm', calm ? 430 : 0) / G.dt); left > 0; left -= 50) advance(Math.min(50, left));
  if (query.has('paused') || calm) paused = true;
  controls();

  let last = 0, frames = 0, nextRead = 0;
  function loop(now) {
    const raw = last ? (now - last) / 1000 : 1 / 60;
    last = now;
    if (layoutDirty) layout();
    fade = Math.min(1, fade + raw * 1.5);
    if (raw < 0.5) tune(raw);
    frame(Math.min(raw, 1 / 30));
    if (now > nextRead) { nextRead = now + 200; readouts(); }
    document.documentElement.dataset.frames = ++frames;
    document.documentElement.dataset.time = Math.round(clock);
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
})();
