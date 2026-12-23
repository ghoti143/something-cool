(function () {
  'use strict';
  const { Physics, Shaders, Drone } = window;
  const $ = id => document.getElementById(id);
  let query = new URLSearchParams(location.search);        // see README, "URL options"
  const still = query.has('still');
  const num = (k, d) => (query.has(k) && isFinite(+query.get(k)) ? +query.get(k) : d);
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
  const mix = (a, b, t) => a + (b - a) * t;
  const DEG = Math.PI / 180;

  // ---------------------------------------------------------------- WebGL setup

  const canvas = $('view');
  const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: false, powerPreference: 'high-performance' });
  if (!gl || !(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'))) {
    document.body.classList.add('unsupported');
    return;
  }
  const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
  const timer = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  canvas.addEventListener('webglcontextlost', e => e.preventDefault());
  canvas.addEventListener('webglcontextrestored', () => location.reload());
  gl.bindVertexArray(gl.createVertexArray());

  function program(source) {
    const p = gl.createProgram();
    const shaders = [[gl.VERTEX_SHADER, Shaders.vertex], [gl.FRAGMENT_SHADER, source]].map(([type, src]) => {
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

  function texture(target, params) {
    const t = gl.createTexture();
    gl.bindTexture(target, t);
    for (const [k, v] of Object.entries({ MIN_FILTER: gl.LINEAR, MAG_FILTER: gl.LINEAR, WRAP_S: gl.CLAMP_TO_EDGE, WRAP_T: gl.CLAMP_TO_EDGE, ...params })) {
      gl.texParameteri(target, gl['TEXTURE_' + k], v);
    }
    return t;
  }

  function target(w, h) {
    const tex = texture(gl.TEXTURE_2D);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, w, h);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { tex, fb, w, h };
  }
  const release = t => { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb); };

  const bind = (unit, kind, tex) => { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(kind, tex); };
  function draw(fb, w, h) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.viewport(0, 0, w, h);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** Render a texture once, mip it, and keep it. */
  function bake(source, kind, format, faces) {
    const size = 1024, { p, u } = program(source);
    const cube = kind === gl.TEXTURE_CUBE_MAP;
    const wrap = cube ? gl.CLAMP_TO_EDGE : gl.REPEAT;
    const tex = texture(kind, { MIN_FILTER: gl.LINEAR_MIPMAP_LINEAR, WRAP_S: wrap, WRAP_T: wrap });
    if (aniso) gl.texParameterf(kind, aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
    gl.texStorage2D(kind, Math.log2(size) + 1, format, size, size);
    const fb = gl.createFramebuffer();
    gl.useProgram(p);
    for (let i = 0; i < faces; i++) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, cube ? gl.TEXTURE_CUBE_MAP_POSITIVE_X + i : kind, tex, 0);
      if (u.uFace) gl.uniform1i(u.uFace, i);
      draw(fb, size, size);
    }
    gl.deleteFramebuffer(fb);
    gl.deleteProgram(p);
    gl.bindTexture(kind, tex);
    gl.generateMipmap(kind);
    return tex;
  }

  const noiseTex = bake(Shaders.noise, gl.TEXTURE_2D, gl.RGBA8, 1);
  const skyTex = bake(Shaders.sky, gl.TEXTURE_CUBE_MAP, gl.RGBA16F, 6);
  const scene = program(Shaders.scene), down = program(Shaders.down), up = program(Shaders.up), finish = program(Shaders.finish);

  const table = new Float32Array(Physics.WIDTH * Physics.ROWS * 2);
  const pathsTex = texture(gl.TEXTURE_2D, { MIN_FILTER: gl.NEAREST, MAG_FILTER: gl.NEAREST });
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG32F, Physics.WIDTH, Physics.ROWS);
  let edge = 0, tableR = -1, tableW = -1;
  function solve(r, w) {
    if (r === tableR && w === tableW) return;
    edge = Physics.buildTable(r, w, table);
    bind(0, gl.TEXTURE_2D, pathsTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, Physics.WIDTH, Physics.ROWS, gl.RG, gl.FLOAT, table);
    tableR = r; tableW = w;
  }

  // ---------------------------------------------------------------- resolution

  // Fast machines supersample, slow ones render smaller. The interface stays sharp either way.
  const SCALES = [0.35, 0.5, 0.65, 0.8, 1, 1.25, 1.5, 2];
  let level = 4, hdr = null, mips = [], W = 0, H = 0, layoutDirty = true;
  const scale = () => num('scale', 0) || SCALES[level];
  new ResizeObserver(() => { layoutDirty = true; if (still) requestAnimationFrame(loop); }).observe(canvas);

  function layout() {
    layoutDirty = false;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(2, Math.round(canvas.clientWidth * dpr)), h = Math.max(2, Math.round(canvas.clientHeight * dpr));
    if (w !== W || h !== H) {
      canvas.width = W = w; canvas.height = H = h;
      mips.forEach(release);
      mips = [];
      for (let i = 1; i <= 7 && Math.min(w, h) >> i > 3; i++) mips.push(target(w >> i, h >> i));
    }
    const max = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    const k = Math.min(scale(), max / W, max / H, Math.sqrt(16e6 / (W * H)));
    if (hdr) release(hdr);
    hdr = target(Math.max(2, Math.round(W * k)), Math.max(2, Math.round(H * k)));
  }

  const perf = { gpu: 0, frame: 16.7, queries: [], settle: 0, ceiling: SCALES.length - 1, late: 0 };
  function pollGpu() {
    while (perf.queries.length && gl.getQueryParameter(perf.queries[0], gl.QUERY_RESULT_AVAILABLE)) {
      const q = perf.queries.shift();
      if (!gl.getParameter(timer.GPU_DISJOINT_EXT)) {
        const ms = gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6;
        if (ms > 0) perf.gpu = perf.gpu ? mix(perf.gpu, ms, 0.1) : ms;
      }
      gl.deleteQuery(q);
    }
  }
  function tune(dt) {
    perf.frame = mix(perf.frame, dt * 1000, 0.08);
    perf.settle += dt;
    if (query.has('scale') || perf.settle < 1.2) return;
    const slow = perf.frame > 21;
    const nextCost = level < SCALES.length - 1 ? perf.gpu * (SCALES[level + 1] / SCALES[level]) ** 2 : 1e9;
    if (slow && level > 0) {
      perf.ceiling = level - 1;                              // don't bounce back up straight away
      perf.late = 0;
      level--;
    } else if (!slow && level < perf.ceiling && (perf.gpu ? nextCost < 7 : perf.settle > 4 && level < 5)) {
      level++;
    } else {
      if ((perf.late += dt) > 20) { perf.ceiling = SCALES.length - 1; perf.late = 0; }
      return;
    }
    perf.settle = 0; perf.gpu = 0; layoutDirty = true;
  }

  // ---------------------------------------------------------------- camera and story

  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const MIN_R = 2.4, MAX_R = 45;
  const cam = { r: num('r', still ? 14 : 34), az: num('az', 35) * DEG, el: num('el', 7) * DEG, yaw: 0, pitch: 0, roll: num('roll', -9) * DEG };
  const goal = { r: num('r', 13.5), az: cam.az, el: cam.el, yaw: 0, pitch: 0 };
  const FOV = 46 * DEG;
  let last = 0, frame = 0, nextRead = 0;
  let clock = num('t', 40), wall = 0, idle = 99, doppler = 1, dopplerNow = 1, fade = still ? 1 : 0;
  let fall = null;                                           // { t, from } while falling in

  const lines = [
    [1.5, 'Photon sphere. Light can circle the hole here.'],
    [1, 'Event horizon. You just crossed it, and nothing marked the moment.'],
    [0.42, 'Every path now leads down.'],
    [0.12, 'The last light you will see is a ring around the sky.'],
  ];
  function say(text) {
    const el = $('line');
    if (el.textContent !== text) { el.textContent = text; }
    el.classList.toggle('on', !!text);
  }

  function startFall() {
    if (fall) return stopFall();
    fall = { t: 0, from: cam.r };
    goal.yaw = goal.pitch = 0;
    $('fall').textContent = 'Climb out';
    document.body.classList.add('falling');
  }
  function stopFall() {
    fall = null;
    fade = 0;
    cam.r = 38; goal.r = 13.5;
    cam.yaw = cam.pitch = goal.yaw = goal.pitch = 0;
    say('');
    $('fall').textContent = 'Fall in';
    document.body.classList.remove('falling');
  }

  function step(dt) {
    wall += dt;
    idle += dt;
    dopplerNow = mix(dopplerNow, doppler, 1 - Math.exp(-dt * 4));
    if (still) return;
    clock += dt * 5;
    fade = Math.min(1, fade + dt * 0.7);

    if (fall) {
      // True free fall is over in seconds at the end, so play it back on a logarithmic clock.
      fall.t += dt;
      cam.r *= Math.exp(-dt * mix(0, cam.r < 1.6 ? 0.2 : 0.3, smooth(0, 3, fall.t)));
      const passed = lines.filter(l => cam.r < l[0]).pop();
      say(passed && cam.r > passed[0] * 0.45 ? passed[1] : '');
      fade = Math.min(fade, smooth(0.045, 0.075, cam.r));
      if (cam.r < 0.045) stopFall();
    } else {
      if (idle > 14 && !calm) {                              // autopilot
        goal.az += dt * 0.035;
        goal.el = (9 + 8 * Math.sin(wall * 0.05 + 5.9)) * DEG;
        goal.r = 13 + 3.5 * Math.sin(wall * 0.071);
        cam.roll = mix(cam.roll, (-9 + 5 * Math.sin(wall * 0.043)) * DEG, dt * 0.3);
      }
      const k = 1 - Math.exp(-dt * (idle > 14 ? 0.9 : 6));
      cam.r *= (goal.r / cam.r) ** k;
      // Once settled, hold still exactly: the light-path table is then reused, not rebuilt.
      if (Math.abs(cam.r / goal.r - 1) < 1e-5) cam.r = goal.r;
      cam.az = mix(cam.az, goal.az, k);
      cam.el = mix(cam.el, goal.el, k);
    }
    const k = 1 - Math.exp(-dt * 6);
    cam.yaw = mix(cam.yaw, goal.yaw, k);
    cam.pitch = mix(cam.pitch, goal.pitch, k);
  }

  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const blend = (a, x, b, y) => a.map((v, i) => v * x + b[i] * y);
  function basis(pitch) {
    const ce = Math.cos(cam.el), se = Math.sin(cam.el), ca = Math.cos(cam.az), sa = Math.sin(cam.az);
    const n = [ce * ca, se, ce * sa];
    let u = [-se * ca, ce, -se * sa], f = n.map(x => -x), r = cross(f, u);
    [f, r] = [blend(f, Math.cos(cam.yaw), r, Math.sin(cam.yaw)), blend(r, Math.cos(cam.yaw), f, -Math.sin(cam.yaw))];
    [f, u] = [blend(f, Math.cos(pitch), u, Math.sin(pitch)), blend(u, Math.cos(pitch), f, -Math.sin(pitch))];
    [r, u] = [blend(r, Math.cos(cam.roll), u, Math.sin(cam.roll)), blend(u, Math.cos(cam.roll), r, -Math.sin(cam.roll))];
    return { n, m: [...r, ...u, ...f] };
  }

  // ---------------------------------------------------------------- frame

  function render(frame) {
    if (layoutDirty) layout();
    pollGpu();
    const freefall = num('fall', fall ? smooth(0, 4, fall.t) : 0);
    const v = 1 / Math.sqrt(cam.r);
    const w = cam.r <= 1.02 ? 0 : v * (1 - Math.max(freefall, 1 - smooth(1.02, 2.2, cam.r)));
    solve(cam.r, w);

    const q = timer && perf.queries.length < 4 ? gl.createQuery() : null;
    if (q) gl.beginQuery(timer.TIME_ELAPSED_EXT, q);

    // While falling, turn from the hole toward the sky, where the last of the light is.
    const turn = 64 * DEG * (1 - smooth(0.12, 1.7, cam.r)) * (freefall > 0 ? 1 : 0);
    const { n, m } = basis(cam.pitch + turn);
    const focal = 0.5 / Math.tan(FOV / 2) * Math.min(1, 0.92 * W / H);
    const u = scene.u;
    gl.useProgram(scene.p);
    bind(0, gl.TEXTURE_2D, pathsTex); gl.uniform1i(u.uPaths, 0);
    bind(1, gl.TEXTURE_2D, noiseTex); gl.uniform1i(u.uNoise, 1);
    bind(2, gl.TEXTURE_CUBE_MAP, skyTex); gl.uniform1i(u.uSky, 2);
    gl.uniform2f(u.uRes, hdr.w, hdr.h);
    gl.uniformMatrix3fv(u.uView, false, m);
    gl.uniform3fv(u.uUp, n);
    gl.uniform1f(u.uR, cam.r);
    gl.uniform1f(u.uV, v);
    gl.uniform1f(u.uW, w);
    gl.uniform1f(u.uEdge, edge);
    gl.uniform1f(u.uFocal, focal);
    gl.uniform1f(u.uTime, clock);
    gl.uniform1f(u.uDoppler, dopplerNow);
    gl.uniform1f(u.uStar, Math.max(0.75, 0.75 * hdr.h / H * Math.min(devicePixelRatio || 1, 2)));
    draw(hdr.fb, hdr.w, hdr.h);

    gl.useProgram(down.p);
    gl.uniform1i(down.u.uTex, 0);
    mips.forEach((t, i) => {
      bind(0, gl.TEXTURE_2D, i ? mips[i - 1].tex : hdr.tex);
      gl.uniform1f(down.u.uFirst, i ? 0 : 0.25);
      gl.uniform2f(down.u.uTexel, 0.5 / t.w, 0.5 / t.h);
      gl.uniform2f(down.u.uRes, t.w, t.h);
      draw(t.fb, t.w, t.h);
    });
    gl.useProgram(up.p);
    gl.uniform1i(up.u.uTex, 0);
    gl.uniform1f(up.u.uGain, 0.95);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    for (let i = mips.length - 1; i > 0; i--) {
      const s = mips[i], t = mips[i - 1];
      bind(0, gl.TEXTURE_2D, s.tex);
      gl.uniform2f(up.u.uTexel, 1 / s.w, 1 / s.h);
      gl.uniform2f(up.u.uRes, t.w, t.h);
      draw(t.fb, t.w, t.h);
    }
    gl.disable(gl.BLEND);

    const z = finish.u;
    gl.useProgram(finish.p);
    bind(0, gl.TEXTURE_2D, hdr.tex); gl.uniform1i(z.uTex, 0);
    bind(1, gl.TEXTURE_2D, mips[0].tex); gl.uniform1i(z.uBloom, 1);
    gl.uniform2f(z.uRes, W, H);
    gl.uniform2f(z.uTexel, 1 / W, 1 / H);
    gl.uniform1f(z.uTaps, hdr.w > W ? 0.5 : 0);
    gl.uniform1f(z.uExposure, num('exposure', 1) * clamp((cam.r / 14) ** 0.75, 0.2, 1.1) * (1 - 0.4 * freefall));   // the eye adapts
    gl.uniform1f(z.uFade, fade * fade);
    gl.uniform1f(z.uFrame, still ? 1 : frame % 4096);
    draw(null, W, H);
    if (q) { gl.endQuery(timer.TIME_ELAPSED_EXT); perf.queries.push(q); }
  }

  // ---------------------------------------------------------------- readouts

  // Numbers are for Sagittarius A*, 4.3 million suns: 12.7 million km, or 42.4 light-seconds, per radius.
  const KM = 12.7, SECONDS = 42.4;
  const duration = s => (s >= 90 ? `${(s / 60).toFixed(s < 600 ? 1 : 0)} min` : `${s.toFixed(s < 10 ? 1 : 0)} s`);
  function readouts() {
    const r = cam.r;
    $('distance').textContent = r >= 0.995 ? `${(r * KM).toFixed(r * KM < 100 ? 1 : 0)} million km` : 'Inside';
    $('timeLabel').textContent = fall ? 'Time you have left' : 'Your clock runs at';
    $('time').textContent = fall ? duration(2 / 3 * r ** 1.5 * SECONDS) : `${(100 * Math.sqrt(1 - 1 / r)).toFixed(1)}%`;
    const v = 1 / Math.sqrt(r);
    $('escape').textContent = v < 0.9995 ? `${(v * 100).toFixed(0)}% of light` : `${v.toFixed(2)}× light`;
    const fps = 1000 / perf.frame;
    const rays = hdr.w * hdr.h * fps;
    $('rays').textContent = rays >= 1e9 ? `${(rays / 1e9).toFixed(2)} billion/s` : `${(rays / 1e6).toFixed(0)} million/s`;
    $('speed').textContent = `${fps.toFixed(0)} fps` + (perf.gpu ? `, ${perf.gpu.toFixed(1)} ms GPU` : '');
  }

  // ---------------------------------------------------------------- input

  const drone = new Drone();
  const pointers = new Map();
  let awake = 0;
  const wake = () => { awake = wall; document.body.classList.remove('asleep'); };
  const touch = () => { idle = 0; wake(); };
  const zoom = k => { if (!fall) goal.r = clamp(goal.r * k, MIN_R, MAX_R); };
  function orbit(dx, dy) {
    if (fall) {
      goal.yaw -= dx * 0.004;
      goal.pitch = clamp(goal.pitch + dy * 0.004, -2.6, 2.6);
    } else {
      goal.az += dx * 0.005;
      goal.el = clamp(goal.el + dy * 0.005, -85 * DEG, 85 * DEG);
    }
  }
  const spread = () => { const [a, b] = [...pointers.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };

  canvas.addEventListener('pointerdown', e => {
    touch();
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (idle === 0 && !fall) { goal.r = clamp(cam.r, MIN_R, MAX_R); goal.az = cam.az; goal.el = cam.el; }
  });
  canvas.addEventListener('pointermove', e => {
    const p = pointers.get(e.pointerId);
    if (!p) return;
    touch();
    const before = pointers.size === 2 ? spread() : 0;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    p.x = e.clientX; p.y = e.clientY;
    if (pointers.size === 2) zoom(before / Math.max(spread(), 1));
    else orbit(dx, dy);
  });
  for (const type of ['pointerup', 'pointercancel']) canvas.addEventListener(type, e => pointers.delete(e.pointerId));
  addEventListener('pointermove', wake);
  addEventListener('focusin', wake);
  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    touch();
    zoom(Math.exp(clamp(e.deltaY * (e.deltaMode ? 16 : 1), -120, 120) * 0.0016));
  }, { passive: false });

  const actions = {
    fall() { touch(); idle = 99; startFall(); },
    beam() { doppler = doppler ? 0 : 1; $('beam').setAttribute('aria-pressed', !!doppler); },
    sound() { $('sound').setAttribute('aria-pressed', drone.toggle()); },
    full() {
      const p = document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.();
      p?.catch(() => {});
    },
  };
  for (const id in actions) $(id).addEventListener('click', actions[id]);
  addEventListener('keydown', e => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    wake();
    const key = e.key.toLowerCase();
    if (key === ' ' && e.target.tagName === 'BUTTON') return;   // let the focused button have it
    const arrows = { arrowleft: [-16, 0], arrowright: [16, 0], arrowup: [0, 12], arrowdown: [0, -12] };
    if (arrows[key]) { touch(); orbit(...arrows[key]); }
    else if (key === '+' || key === '=') { touch(); zoom(0.9); }
    else if (key === '-') { touch(); zoom(1.1); }
    else if (key === 'h') { document.body.classList.toggle('bare'); return; }
    else if (!e.repeat && { ' ': 1, b: 1, m: 1, f: 1 }[key]) actions[{ ' ': 'fall', b: 'beam', m: 'sound', f: 'full' }[key]]();
    else return;
    e.preventDefault();
  });

  // ---------------------------------------------------------------- loop

  if (query.has('bare')) document.body.classList.add('bare');
  function loop(now) {
    const raw = last ? (now - last) / 1000 : 1 / 60;
    last = now;
    const dt = Math.min(raw, 0.1);
    step(dt);
    if (raw < 0.5) tune(raw);
    render(frame++);
    drone.update(cam.r, fall ? smooth(0, 4, fall.t) : 0);
    if (now > nextRead) { nextRead = now + 120; readouts(); }
    if (wall - awake > 6 && !still) document.body.classList.add('asleep');
    document.documentElement.dataset.frames = frame;
    if (!still) requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);

  // For screenshots: with ?still, draw another view without reloading (and re-baking the sky).
  if (still) window.renderStill = options => {
    query = new URLSearchParams(options);
    Object.assign(cam, { r: num('r', 14), az: num('az', 35) * DEG, el: num('el', 7) * DEG, roll: num('roll', -9) * DEG });
    clock = num('t', 40);
    document.body.classList.toggle('bare', query.has('bare'));
    layoutDirty = true;
    loop(performance.now());
  };
})();
