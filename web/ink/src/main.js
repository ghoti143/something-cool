(function () {
  'use strict';
  const { Inks, Hands, Shaders } = window;
  const $ = id => document.getElementById(id);
  const query = new URLSearchParams(location.search);        // see README, "URL options"
  const num = (k, d) => (query.has(k) && isFinite(+query.get(k)) ? +query.get(k) : d);
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const mix = (a, b, t) => a + (b - a) * t;
  const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
  const palettes = Inks.list;

  // ---------------------------------------------------------------- WebGL setup

  const canvas = $('view');
  const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: false, powerPreference: 'high-performance' });
  // Half-float render targets are all this needs; some phones offer those but not full floats.
  if (!gl || !(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'))) {
    document.body.classList.add('unsupported');
    return;
  }
  const timer = gl.getExtension('EXT_disjoint_timer_query_webgl2');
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
      u[name.replace('[0]', '')] = gl.getUniformLocation(p, name);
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
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    return { tex, fb, w, h };
  }
  const release = t => { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb); };

  /** Run one full-screen pass of `prog` into `out` (null: the canvas). Values that are targets become samplers. */
  function pass(prog, out, values) {
    gl.useProgram(prog.p);
    let unit = 0;
    for (const name in values) {
      const v = values[name], at = prog.u[name];
      if (at == null) continue;
      if (v.tex) { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, v.tex); gl.uniform1i(at, unit++); }
      else if (typeof v === 'number') gl.uniform1f(at, v);
      else gl['uniform' + (name === 'uInks' ? 3 : v.length) + 'fv'](at, v);
    }
    if (prog.u.uCount) {
      gl.uniform1i(prog.u.uCount, brushCount);
      gl.uniform4fv(prog.u.uSeg, brush.seg);
      gl.uniform4fv(prog.u.uShape, brush.shape);
      gl.uniform4fv(prog.u.uInk, brush.ink);
      gl.uniform3fv(prog.u.uPush, brush.push);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, out ? out.fb : null);
    gl.viewport(0, 0, out ? out.w : W, out ? out.h : H);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  const prog = {};
  for (const name of ['stir', 'curl', 'confine', 'divergence', 'pressure', 'project', 'carry', 'settle', 'stamp', 'copy', 'develop']) prog[name] = program(Shaders[name]);

  // ---------------------------------------------------------------- the tank

  /*
   * Ink is kept on a fine grid and the flow on one a quarter as fine each way: ink is where the
   * eye wants detail, and the 20 pressure passes, the bulk of the work, then cost almost nothing.
   * `level` picks the ink grid's size, and tune() moves it to whatever this device runs at 60 fps.
   */
  const LEVELS = [90, 140, 220, 340, 520, 800, 1200, 1800, 2600];      // thousands of ink cells
  const phone = matchMedia('(hover: none)').matches;
  const fixedCells = num('cells', 0);
  const JACOBI = 20;
  let level = phone ? 3 : 5;
  let W = 0, H = 0, aspect = 1, unit = 1, layoutDirty = true;
  let dye = null, carried = null, vel = null, pressure = null, scratch = null, curl = null;
  new ResizeObserver(() => { layoutDirty = true; }).observe(canvas);

  function resample(old, w, h, format, filter) {
    if (old && old[0].w === w && old[0].h === h) return old;
    const fresh = [0, 1].map(() => target(w, h, format, filter));
    if (old) {                                               // keep the picture through a resize
      pass(prog.copy, fresh[0], { uTex: old[0], uRes: [w, h] });
      old.forEach(release);
    }
    return fresh;
  }

  function layout() {
    layoutDirty = false;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(2, Math.round(canvas.clientWidth * dpr)), h = Math.max(2, Math.round(canvas.clientHeight * dpr));
    if (w !== W || h !== H) { canvas.width = W = w; canvas.height = H = h; }
    aspect = W / H;
    unit = Math.min(1, aspect);                              // sizes follow the short side, so a phone held upright gets finer strokes
    const cells = (fixedCells || LEVELS[level]) * 1000;
    const dh = clamp(Math.round(Math.sqrt(cells / aspect)), 32, H), dw = clamp(Math.round(dh * aspect), 32, W);
    const vh = Math.max(24, Math.round(dh / 4)), vw = Math.max(24, Math.round(dw / 4));
    dye = resample(dye, dw, dh, gl.RGBA16F, gl.LINEAR);
    vel = resample(vel, vw, vh, gl.RG16F, gl.LINEAR);
    if (!carried || carried.w !== dw || carried.h !== dh) { if (carried) release(carried); carried = target(dw, dh, gl.RGBA16F, gl.LINEAR); }
    if (!curl || curl.w !== vw || curl.h !== vh) {
      [curl, scratch, ...(pressure || [])].forEach(t => t && release(t));
      curl = target(vw, vh, gl.R16F, gl.NEAREST);
      scratch = target(vw, vh, gl.R16F, gl.NEAREST);         // holds the divergence
      pressure = [0, 1].map(() => target(vw, vh, gl.R16F, gl.NEAREST));
    }
  }

  // ---------------------------------------------------------------- brushes

  const MAXB = Shaders.BRUSHES;
  const brush = { seg: new Float32Array(MAXB * 4), shape: new Float32Array(MAXB * 4), ink: new Float32Array(MAXB * 4), push: new Float32Array(MAXB * 3) };
  let brushCount = 0;
  function load(list, dt) {
    brushCount = Math.min(list.length, MAXB);
    for (let i = 0; i < brushCount; i++) {
      const b = list[i];
      brush.seg.set([b.ax, b.ay, b.bx, b.by], i * 4);
      brush.shape.set([b.reach, 1 - Math.exp(-b.grip * dt), b.tip, b.source > 0 ? 50 : b.rate * dt], i * 4);     // a drop is pure ink at its centre
      brush.ink.set([0, 0, 0, 0], i * 4);
      if (b.ink >= 0) brush.ink[i * 4 + b.ink] = 1;
      brush.push.set([b.vx, b.vy, b.source], i * 3);
    }
  }

  /** One step of the solver. The order is explained at the top of shaders.js. */
  function simulate(dt, list, fading) {
    load(list, dt);
    const common = { uAspect: [aspect, 1], uDt: dt };
    pass(prog.stir, vel[1], { uVel: vel[0], uKeep: Math.exp(-dt * 0.35), ...common }); vel.reverse();
    pass(prog.curl, curl, { uVel: vel[0] });
    pass(prog.confine, vel[1], { uVel: vel[0], uCurl: curl, uStrength: num('curl', 1.5), ...common }); vel.reverse();
    pass(prog.divergence, scratch, { uVel: vel[0] });
    for (let i = 0; i < JACOBI; i++) {
      pass(prog.pressure, pressure[1], { uPressure: pressure[0], uDiv: scratch, uKeep: i ? 1 : 0.8 });
      pressure.reverse();
    }
    pass(prog.project, vel[1], { uPressure: pressure[0], uVel: vel[0] }); vel.reverse();
    pass(prog.carry, carried, { uDye: dye[0], uVel: vel[0], ...common });
    pass(prog.settle, dye[1], { uDye: dye[0], uCarried: carried, uVel: vel[0], uFade: fading ? [Math.exp(-dt / 30), dt * 0.01] : [1, 0], ...common });
    dye.reverse();
  }

  /** Let a whole drop land at once (used to lay out the opening picture, before any water moves). */
  function stampDrop(d) {
    const ink = [0, 0, 0, 0];
    if (d.ink >= 0) ink[d.ink] = 1;
    const [x, y] = aspect < 1 ? [d.y, d.x] : [d.x, d.y];      // the sites are spread along the tank's long side
    pass(prog.stamp, dye[1], { uDye: dye[0], uAspect: [aspect, 1], uDrop: [x * aspect, y, d.r * clamp(Math.sqrt(aspect / 1.6), 0.5, 1.2)], uInk: ink });
    dye.reverse();
  }

  // ---------------------------------------------------------------- palette

  let palette = clamp(num('palette', 0) | 0, 0, palettes.length - 1);
  const tint = p => ({ ground: Inks.linear(p.ground), inks: p.inks.flatMap(Inks.linear), opaque: p.opaque ? 1 : 0 });
  const shown = tint(palettes[palette]);                     // what is on screen; eases towards the chosen palette
  function recolour(dt) {
    const goal = tint(palettes[palette]), k = 1 - Math.exp(-dt * 5);
    shown.ground = shown.ground.map((c, i) => mix(c, goal.ground[i], k));
    shown.inks = shown.inks.map((c, i) => mix(c, goal.inks[i], k));
    shown.opaque = mix(shown.opaque, goal.opaque, k);
  }
  function choose(k) {
    palette = k;
    const p = palettes[k], dark = Inks.luminance(Inks.linear(p.ground)) < 0.2;
    const css = document.documentElement.style;
    css.setProperty('--paper', p.ground);
    css.setProperty('--ink', dark ? '#f3ead6' : '#1b1c26');
    css.setProperty('color-scheme', dark ? 'dark' : 'light');
    $('theme').content = p.ground;
    document.querySelectorAll('#palettes button').forEach((b, i) => b.setAttribute('aria-pressed', i === k));
  }

  // ---------------------------------------------------------------- frame

  const perf = { frame: 16.7, gpu: 0, queries: [], settle: 0, ceiling: LEVELS.length - 1, held: 0 };
  let fade = 0;
  function render() {
    while (perf.queries.length && gl.getQueryParameter(perf.queries[0], gl.QUERY_RESULT_AVAILABLE)) {
      const q = perf.queries.shift();
      if (!gl.getParameter(timer.GPU_DISJOINT_EXT)) perf.gpu = mix(perf.gpu || 0, gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6, perf.gpu ? 0.15 : 1);
      gl.deleteQuery(q);
    }
    pass(prog.develop, null, { uDye: dye[0], uRes: [W, H], uAspect: [aspect, 1], uGround: shown.ground, uInks: shown.inks, uOpaque: shown.opaque, uFade: fade * fade * (3 - 2 * fade) });
  }

  /** Move the ink grid up a size while there is time to spare, and down when frames run late. */
  function tune(dt) {
    perf.frame = mix(perf.frame, dt * 1000, 0.08);
    perf.settle += dt; perf.held += dt;
    if (fixedCells || perf.settle < 0.7) return;
    const top = LEVELS.findIndex(c => c * 1000 >= W * H);    // no point in more ink cells than pixels
    const max = Math.min(perf.ceiling, top < 0 ? LEVELS.length - 1 : top);
    if (perf.frame > 20.5 && level > 0) {
      perf.ceiling = --level; perf.held = 0; perf.frame = 17;
    } else if (perf.frame < 18.5 && level < max && (!timer || !perf.gpu || perf.gpu < 7)) {
      level++;
    } else {
      if (perf.held > 30) { perf.ceiling = Math.min(LEVELS.length - 1, level + 1); perf.held = 0; }   // try one size up again
      return;
    }
    perf.settle = 0; perf.gpu = 0; layoutDirty = true;
  }

  function readouts() {
    $('dye').textContent = `${dye[0].w} × ${dye[0].h}`;
    $('flow').textContent = `${vel[0].w} × ${vel[0].h}`;
    $('speed').textContent = `${(1000 / perf.frame).toFixed(0)} fps`;
  }

  // ---------------------------------------------------------------- hands, pointers, taps

  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const seed = num('seed', Math.floor(Math.random() * 1e6)) | 0;       // a new opening picture every visit, unless asked for one
  const hands = [Hands.hand(seed * 2 + 1), Hands.hand(seed * 2 + 2)];
  let stirring = num('hands', calm ? 0 : 1) > 0, paused = false, wall = 0, touched = -1e9, nextInk = 0;
  const pointers = new Map(), taps = [];

  const place = e => {
    const r = canvas.getBoundingClientRect();
    return [(e.clientX - r.left) / r.width * aspect, 1 - (e.clientY - r.top) / r.height];
  };
  function track(e) {
    const [x, y] = place(e);
    let p = pointers.get(e.pointerId);
    if (!p) pointers.set(e.pointerId, p = { x, y, px: x, py: y, down: false, ink: 0, travel: 0, since: 0 });
    p.travel += Math.hypot(x - p.x, y - p.y);
    p.x = x; p.y = y;
    return p;
  }
  canvas.addEventListener('pointerdown', e => {
    if (e.button > 0) return;
    canvas.setPointerCapture(e.pointerId);
    const p = track(e);
    Object.assign(p, { down: true, px: p.x, py: p.y, ink: nextInk++ % Hands.INKS, travel: 0, since: wall });
  });
  canvas.addEventListener('pointermove', track);
  for (const type of ['pointerup', 'pointercancel', 'pointerleave']) canvas.addEventListener(type, e => {
    const p = pointers.get(e.pointerId);
    if (!p) return;
    // A quick tap would hardly leave a mark, so it gets a proper drop of its own.
    if (p.down && type === 'pointerup' && wall - p.since < 0.3 && p.travel < 0.03) taps.push({ x: p.x, y: p.y, ink: p.ink, age: 0 });
    if (e.pointerType === 'mouse' && type !== 'pointerleave') p.down = false;
    else pointers.delete(e.pointerId);
  });

  /** Everything touching the water during this step, as a list of brushes. */
  function gather(dt) {
    const list = [];
    for (const p of pointers.values()) {
      const dx = p.x - p.px, dy = p.y - p.py, speed = Math.hypot(dx, dy) / dt;
      if (p.down) touched = wall;
      if (p.down || (speed > 0 && speed * dt < 0.3)) {        // a pointer that jumps across the tank is not a stroke
        const b = Hands.blank(), k = Math.min(1, 5 / Math.max(speed, 1e-6)), still = 1 - smooth(0.04, 0.3, speed);
        Object.assign(b, { ax: p.px, ay: p.py, bx: p.x, by: p.y, vx: dx / dt * k, vy: dy / dt * k, reach: 0.05 * unit, grip: p.down ? 30 : 9 });
        // Held still, the brush lets a drop spread; on the move, it draws a line of ink.
        if (p.down) Object.assign(b, { ink: p.ink, tip: mix(0.014, 0.032, still) * unit, rate: 55 * (1 - still), source: 11 * still });
        list.push(b);
      }
      p.px = p.x; p.py = p.y;
    }
    for (const t of taps) {
      const life = 0.45;
      list.push(Object.assign(Hands.blank(), { ax: t.x, ay: t.y, bx: t.x, by: t.y, ink: t.ink, tip: 0.036 * unit, source: 13 * clamp(Math.min(t.age, life - t.age) / 0.08, 0.1, 1) }));
      t.age += dt;
      t.done = t.age >= life;
    }
    for (let i = taps.length; i--;) if (taps[i].done) taps.splice(i, 1);
    if (stirring && wall - touched > 2.5) for (const h of hands) { const b = h.step(dt, aspect); if (b) list.push(b); }   // the hands wait their turn
    return list;
  }

  // ---------------------------------------------------------------- controls

  $('palettes').innerHTML = palettes.map((p, i) =>
    `<button id="pal${i}" title="${p.name} (${i + 1})" aria-label="${p.name} palette"><span class="chip" style="background:${p.ground}">${p.inks.map(c => `<i style="background:${c}"></i>`).join('')}</span><span class="name">${p.name}</span></button>`).join('');
  palettes.forEach((p, i) => $('pal' + i).addEventListener('click', () => choose(i)));
  choose(palette);

  let awake = 0;
  const wake = () => { awake = wall; document.body.classList.remove('asleep'); };
  addEventListener('pointermove', wake);
  addEventListener('pointerdown', wake);
  addEventListener('focusin', wake);

  const actions = {
    stir() { stirring = !stirring; sync(); },
    pause() { paused = !paused; sync(); },
    clear() {
      for (const t of [...dye, ...vel, ...pressure]) { gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); }
      hands.forEach(h => h.reset());
      taps.length = 0;
      touched = -1e9;
    },
  };
  function sync() {
    $('stir').setAttribute('aria-pressed', stirring);
    $('pause').setAttribute('aria-pressed', paused);
    $('pause').textContent = paused ? 'Resume' : 'Pause';
  }
  for (const id in actions) $(id).addEventListener('click', actions[id]);
  sync();
  addEventListener('keydown', e => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    wake();
    const key = e.key.toLowerCase();
    if (key === ' ' && e.target.tagName === 'BUTTON') return;
    if (key >= '1' && key <= String(palettes.length)) choose(+key - 1);
    else if (key === 'arrowright' || key === 'arrowleft') choose((palette + (key === 'arrowright' ? 1 : palettes.length - 1)) % palettes.length);
    else if (key === ' ') actions.pause();
    else if (key === 'c') actions.clear();
    else if (key === 's') actions.stir();
    else if (key === 'h') document.documentElement.classList.toggle('bare');
    else if (key === 'f') (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.())?.catch(() => {});
    else return;
    e.preventDefault();
  });

  // ---------------------------------------------------------------- loop

  layout();
  // The opening picture: rings of drops, then a few seconds of the hands at work before the first frame.
  Hands.opening(seed).forEach(stampDrop);
  {
    const warmHands = [11, 12].map(k => Hands.hand(seed * 2 + k, { only: 'stroke', pace: 1.5 }));
    for (let i = num('warm', 160); i > 0; i--) simulate(1 / 40, warmHands.map(h => h.step(1 / 40, aspect)).filter(Boolean), false);
  }
  if (query.has('warm')) fade = 1;

  let last = 0, frames = 0, nextRead = 0;
  function loop(now) {
    const raw = last ? (now - last) / 1000 : 1 / 60;
    last = now;
    const dt = Math.min(raw, 1 / 30);
    wall += dt;
    fade = Math.min(1, fade + dt * 1.2);
    if (raw < 0.5) tune(raw);
    if (layoutDirty) layout();
    recolour(dt);
    const q = timer && perf.queries.length < 4 ? gl.createQuery() : null;
    if (q) gl.beginQuery(timer.TIME_ELAPSED_EXT, q);
    const list = gather(dt);
    if (!paused) simulate(dt, list, stirring);          // while the hands keep adding ink, old ink slowly fades to make room
    render();
    if (q) { gl.endQuery(timer.TIME_ELAPSED_EXT); perf.queries.push(q); }
    if (now > nextRead) { nextRead = now + 250; readouts(); }
    if (wall - awake > 6 && !query.has('awake')) document.body.classList.add('asleep');
    document.documentElement.dataset.frames = ++frames;
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
})();
