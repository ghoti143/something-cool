(function () {
  'use strict';
  const { Systems, Shaders } = window;
  const $ = id => document.getElementById(id);
  const query = new URLSearchParams(location.search);        // see README, "URL options"
  const num = (k, d) => (query.has(k) && isFinite(+query.get(k)) ? +query.get(k) : d);
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const mix = (a, b, t) => a + (b - a) * t;
  const DEG = Math.PI / 180;
  const list = Systems.list;

  // ---------------------------------------------------------------- WebGL setup

  const canvas = $('view');
  const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: false, powerPreference: 'high-performance' });
  if (!gl || !gl.getExtension('EXT_color_buffer_float')) {
    document.body.classList.add('unsupported');
    return;
  }
  gl.getExtension('EXT_float_blend');
  const timer = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  canvas.addEventListener('webglcontextlost', e => e.preventDefault());
  canvas.addEventListener('webglcontextrestored', () => location.reload());
  gl.bindVertexArray(gl.createVertexArray());

  function program(vertex, fragment) {
    const p = gl.createProgram();
    const shaders = [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]].map(([type, src]) => {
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
  const bind = (unit, tex) => { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, tex); };
  function pass(t, w, h) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, t ? t.fb : null);
    gl.viewport(0, 0, t ? t.w : w, t ? t.h : h);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // ---------------------------------------------------------------- particles

  // Particle state lives in a SIDE x SIDE float texture. Phones get a quarter of the memory.
  const phone = matchMedia('(hover: none)').matches;
  const SIDE = 2 ** clamp(Math.round(Math.log2(num('side', phone ? 1024 : 2048))), 8, Math.log2(Math.min(4096, gl.getParameter(gl.MAX_TEXTURE_SIZE))));
  const MAX = SIDE * SIDE, MIN = 40000;
  const SEED_SIDE = Math.sqrt(Systems.SEEDS);

  const info = list.map(Systems.analyze);
  const sim = program(Shaders.fullscreen, Shaders.sim(list, info, SEED_SIDE));
  const draw = program(Shaders.draw(list, info, SIDE), Shaders.paint);
  const down = program(Shaders.fullscreen, Shaders.down), up = program(Shaders.fullscreen, Shaders.up);
  const finish = program(Shaders.fullscreen, Shaders.finish);

  const seeds = target(SEED_SIDE, SEED_SIDE * list.length, gl.RGB32F, gl.NEAREST);
  {
    const all = new Float32Array(Systems.SEEDS * 3 * list.length);
    info.forEach((a, i) => all.set(a.seeds, i * Systems.SEEDS * 3));
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, SEED_SIDE, SEED_SIDE * list.length, gl.RGB, gl.FLOAT, all);
  }
  let state = [0, 1].map(() => target(SIDE, SIDE, gl.RGBA32F, gl.NEAREST));
  for (const s of state) {                                   // age 1e9: every particle starts from a seed
    gl.bindFramebuffer(gl.FRAMEBUFFER, s.fb);
    gl.clearColor(0, 0, 0, 1e9);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  let count = clamp(num('n', 300000), 1000, MAX);            // particles drawn; adapts to the GPU
  let valid = 0, tick = 0;
  let from = clamp(num('sys', 0) | 0, 0, list.length - 1), to = from, morph = 0;

  function simulate(dt) {
    const rows = Math.ceil(count / SIDE);
    gl.useProgram(sim.p);
    bind(0, state[0].tex); gl.uniform1i(sim.u.uState, 0);
    bind(1, seeds.tex); gl.uniform1i(sim.u.uSeeds, 1);
    gl.uniform1i(sim.u.uA, from);
    gl.uniform1i(sim.u.uB, to);
    gl.uniform1f(sim.u.uMix, morph * morph * (3 - 2 * morph));
    gl.uniform1i(sim.u.uValid, valid || rows);
    gl.uniform1f(sim.u.uDt, dt);
    gl.uniform1ui(sim.u.uFrame, tick++);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, 0, SIDE, rows);                            // only the rows in use
    pass(state[1]);
    gl.disable(gl.SCISSOR_TEST);
    state.reverse();
    valid = rows;
  }

  // ---------------------------------------------------------------- screen

  let hdr = null, mips = [], W = 0, H = 0, layoutDirty = true;
  new ResizeObserver(() => { layoutDirty = true; }).observe(canvas);
  function layout() {
    layoutDirty = false;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(2, Math.round(canvas.clientWidth * dpr)), h = Math.max(2, Math.round(canvas.clientHeight * dpr));
    if (w === W && h === H) return;
    canvas.width = W = w; canvas.height = H = h;
    [hdr, ...mips].forEach(t => t && release(t));
    hdr = target(w, h, gl.RGBA16F, gl.LINEAR);
    mips = [];
    for (let i = 1; i <= 6 && Math.min(w, h) >> i > 3; i++) mips.push(target(w >> i, h >> i, gl.RGBA16F, gl.LINEAR));
  }

  // ---------------------------------------------------------------- camera and tour

  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const FOV = 38 * DEG;
  const cam = { az: num('az', 40) * DEG, el: num('el', 18) * DEG, dist: 3.4, spin: 0, tilt: 0 };
  let zoom = num('zoom', 1.9), touring = !calm && !query.has('sys'), sinceChange = 0, fade = 0, wall = 0;

  function show(k) {
    if (k === to) return;
    if (morph > 0 && morph < 1) from = morph > 0.5 ? to : from;      // interrupted: leave from the nearer one
    else from = to;
    to = k; morph = 0; sinceChange = 0;
    label();
  }
  function label() {
    const s = list[to];
    $('name').textContent = s.name;
    $('eq').textContent = s.show.map((e, i) => `d${'xyz'[i]}/dt = ${e}`).join('\n');
    document.querySelectorAll('#systems button').forEach((b, i) => b.setAttribute('aria-pressed', i === to));
    $('tour').setAttribute('aria-pressed', touring);
  }

  function step(dt) {
    wall += dt;
    fade = Math.min(1, fade + dt * 0.6);
    if (from !== to) { morph = Math.min(1, morph + dt / 3.5); if (morph >= 1) { from = to; morph = 0; } }
    sinceChange += dt;
    if (touring && sinceChange > 14) show((to + 1) % list.length);

    const drift = calm || query.has('az') ? 0 : 0.09;
    cam.az += (cam.spin + drift) * dt;
    cam.el = clamp(cam.el + cam.tilt * dt, -80 * DEG, 80 * DEG);
    const friction = Math.exp(-dt * 2.5);
    cam.spin *= friction; cam.tilt *= friction;
    cam.dist = mix(cam.dist, zoom, 1 - Math.exp(-dt * 5));
  }

  function cameraMatrix() {
    const fit = Math.min(1, 1.5 * W / H);                   // step back on tall screens
    const d = cam.dist / fit, ce = Math.cos(cam.el), se = Math.sin(cam.el), ca = Math.cos(cam.az), sa = Math.sin(cam.az);
    const f = 1 / Math.tan(FOV / 2), near = 0.05, far = 60, k = 1 / (near - far);
    // Rows of the view matrix: right, up, back. The camera looks at the origin from distance d.
    const R = [-sa, 0, ca], U = [-se * ca, ce, -se * sa], B = [ce * ca, se, ce * sa];
    const sx = f * H / W;
    return {
      focal: f * H / 2 / d,
      m: [sx * R[0], f * U[0], (far + near) * k * B[0], -B[0],
          sx * R[1], f * U[1], (far + near) * k * B[1], -B[1],
          sx * R[2], f * U[2], (far + near) * k * B[2], -B[2],
          0, 0, (far + near) * k * -d + 2 * far * near * k, d],
    };
  }

  // ---------------------------------------------------------------- frame

  const perf = { frame: 16.7, gpu: 0, queries: [], settle: 0, ceiling: MAX, held: 0 };
  function render() {
    if (layoutDirty) layout();
    while (perf.queries.length && gl.getQueryParameter(perf.queries[0], gl.QUERY_RESULT_AVAILABLE)) {
      const q = perf.queries.shift();
      if (!gl.getParameter(timer.GPU_DISJOINT_EXT)) perf.gpu = mix(perf.gpu || 0, gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6, perf.gpu ? 0.15 : 1);
      gl.deleteQuery(q);
    }
    const q = timer && perf.queries.length < 4 ? gl.createQuery() : null;
    if (q) gl.beginQuery(timer.TIME_ELAPSED_EXT, q);

    const { m, focal } = cameraMatrix();
    const t = morph * morph * (3 - 2 * morph);
    const color = i => list[from].colors[i].map((c, k) => mix(c, list[to].colors[i][k], t));
    const n = Math.min(Math.floor(count), valid * SIDE);
    gl.useProgram(draw.p);
    bind(0, state[0].tex); gl.uniform1i(draw.u.uState, 0);
    gl.uniform1i(draw.u.uA, from);
    gl.uniform1i(draw.u.uB, to);
    gl.uniform1f(draw.u.uMix, t);
    gl.uniformMatrix4fv(draw.u.uCamera, false, m);
    gl.uniform2f(draw.u.uRes, W, H);
    gl.uniform3fv(draw.u.uSlow, color(0));
    gl.uniform3fv(draw.u.uMid, color(1));
    gl.uniform3fv(draw.u.uFast, color(2));
    gl.uniform1f(draw.u.uStreak, 0.035);
    // The same total light however many particles and pixels there are.
    gl.uniform1f(draw.u.uEnergy, num('exposure', 1) * 0.42 * focal * focal / n);
    gl.bindFramebuffer(gl.FRAMEBUFFER, hdr.fb);
    gl.viewport(0, 0, W, H);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.drawArrays(gl.LINES, 0, n * 2);
    gl.disable(gl.BLEND);

    gl.useProgram(down.p);
    gl.uniform1i(down.u.uTex, 0);
    mips.forEach((t, i) => {
      bind(0, i ? mips[i - 1].tex : hdr.tex);
      gl.uniform2f(down.u.uTexel, 0.5 / t.w, 0.5 / t.h);
      gl.uniform2f(down.u.uRes, t.w, t.h);
      pass(t);
    });
    gl.useProgram(up.p);
    gl.uniform1i(up.u.uTex, 0);
    gl.enable(gl.BLEND);
    for (let i = mips.length - 1; i > 0; i--) {
      bind(0, mips[i].tex);
      gl.uniform2f(up.u.uTexel, 1 / mips[i].w, 1 / mips[i].h);
      gl.uniform2f(up.u.uRes, mips[i - 1].w, mips[i - 1].h);
      pass(mips[i - 1]);
    }
    gl.disable(gl.BLEND);

    gl.useProgram(finish.p);
    bind(0, hdr.tex); gl.uniform1i(finish.u.uTex, 0);
    bind(1, mips[0].tex); gl.uniform1i(finish.u.uBloom, 1);
    gl.uniform2f(finish.u.uRes, W, H);
    gl.uniform3fv(finish.u.uTint, color(0));
    gl.uniform1f(finish.u.uFade, fade * fade);
    gl.uniform1ui(finish.u.uFrame, tick);
    pass(null, W, H);
    if (q) { gl.endQuery(timer.TIME_ELAPSED_EXT); perf.queries.push(q); }
  }

  /** Grow the particle count until the frame rate would suffer, then hold just below that. */
  function tune(dt) {
    perf.frame = mix(perf.frame, dt * 1000, 0.08);
    perf.settle += dt; perf.held += dt;
    if (query.has('n') || perf.settle < 0.5) return;
    if (perf.frame > 20.5 && count > MIN) {
      count = perf.ceiling = Math.max(MIN, count * 0.8);
      perf.held = 0; perf.frame = 17;
    } else if (perf.frame < 18.5 && count < perf.ceiling && (!timer || !perf.gpu || perf.gpu < 9)) {
      count = Math.min(count * 1.15, perf.ceiling, MAX);
    } else {
      if (perf.held > 30) { perf.ceiling = Math.min(MAX, count * 1.15); perf.held = 0; }   // try one notch up again
      return;
    }
    perf.settle = 0; perf.gpu = 0;
  }

  function readouts() {
    const n = Math.min(count, valid * SIDE);
    $('count').textContent = n >= 1e6 ? `${(n / 1e6).toFixed(1)} million` : `${Math.round(n / 1000)} thousand`;
    $('speed').textContent = `${(1000 / perf.frame).toFixed(0)} fps`;
  }

  // ---------------------------------------------------------------- input

  $('systems').innerHTML = list.map((s, i) => `<button id="sys${i}" title="${i + 1}">${s.name}</button>`).join('');
  list.forEach((s, i) => $('sys' + i).addEventListener('click', () => { touring = false; show(i); label(); }));
  label();

  const pointers = new Map();
  let awake = 0;
  const wake = () => { awake = wall; document.body.classList.remove('asleep'); };
  const spread = () => { const [a, b] = [...pointers.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
  canvas.addEventListener('pointerdown', e => {
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  });
  canvas.addEventListener('pointermove', e => {
    const p = pointers.get(e.pointerId);
    if (!p) return;
    const before = pointers.size === 2 ? spread() : 0;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    p.x = e.clientX; p.y = e.clientY;
    if (pointers.size === 2) zoom = clamp(zoom * before / Math.max(spread(), 1), 1.2, 9);
    else { cam.spin = clamp(cam.spin + dx * 0.035, -6, 6); cam.tilt = clamp(cam.tilt + dy * 0.035, -6, 6); }
  });
  for (const type of ['pointerup', 'pointercancel']) canvas.addEventListener(type, e => pointers.delete(e.pointerId));
  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    zoom = clamp(zoom * Math.exp(clamp(e.deltaY * (e.deltaMode ? 16 : 1), -120, 120) * 0.0015), 1.2, 9);
  }, { passive: false });
  addEventListener('pointermove', wake);
  addEventListener('focusin', wake);

  const actions = {
    tour() { touring = !touring; sinceChange = 0; if (touring) show((to + 1) % list.length); label(); },
    full() { (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.())?.catch(() => {}); },
  };
  for (const id in actions) $(id).addEventListener('click', actions[id]);
  addEventListener('keydown', e => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    wake();
    const key = e.key.toLowerCase(), step = { arrowright: 1, arrowleft: -1 }[key];
    if (key === ' ' && e.target.tagName === 'BUTTON') return;
    if (key >= '1' && key <= String(list.length)) { touring = false; show(+key - 1); label(); }
    else if (step) { touring = false; show((to + step + list.length) % list.length); label(); }
    else if (key === ' ') actions.tour();
    else if (key === 'f') actions.full();
    else if (key === 'h') document.body.classList.toggle('bare');
    else return;
    e.preventDefault();
  });

  // ---------------------------------------------------------------- loop

  if (query.has('bare')) document.body.classList.add('bare');
  for (let i = num('warm', 150); i > 0; i--) simulate(0.012);       // spread out from the seed points
  if (query.has('warm')) fade = 1;
  let last = 0, frames = 0, nextRead = 0;
  function loop(now) {
    const raw = last ? (now - last) / 1000 : 1 / 60;
    last = now;
    const dt = Math.min(raw, 1 / 30);
    step(dt);
    if (raw < 0.5) tune(raw);
    simulate(dt * num('pace', 0.3));
    render();
    if (now > nextRead) { nextRead = now + 250; readouts(); }
    if (wall - awake > 6 && !query.has('awake')) document.body.classList.add('asleep');
    document.documentElement.dataset.frames = ++frames;
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
})();
