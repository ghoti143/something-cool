(function () {
  'use strict';
  const { Flock, Scene, Shaders } = window;
  const $ = id => document.getElementById(id);
  const query = new URLSearchParams(location.search);        // see README, "URL options"
  const num = (k, d) => (query.has(k) && isFinite(+query.get(k)) ? +query.get(k) : d);
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const mix = (a, b, t) => a + (b - a) * t;

  // ---------------------------------------------------------------- WebGL setup

  const canvas = $('view');
  const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, depth: false, powerPreference: 'high-performance' });
  if (!gl) {
    document.body.classList.add('unsupported');
    return;
  }
  canvas.addEventListener('webglcontextlost', e => e.preventDefault());
  canvas.addEventListener('webglcontextrestored', () => location.reload());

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
  const paintSky = program(Shaders.fullscreen, Shaders.sky), showSky = program(Shaders.fullscreen, Shaders.show);
  const birds = program(Shaders.bird, Shaders.ink);
  const plain = gl.createVertexArray();

  /** A vertex array of per-bird attributes: position, velocity, acceleration, and (random, alarm time). */
  function instances(capacity) {
    const vao = gl.createVertexArray(), buffers = [3, 3, 3, 2].map((size, slot) => {
      const b = gl.createBuffer();
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, capacity * size * 4, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(slot);
      gl.vertexAttribPointer(slot, size, gl.FLOAT, false, 0, 0);
      gl.vertexAttribDivisor(slot, 1);
      return b;
    });
    return { vao, buffers, fill(arrays, count) {
      arrays.forEach((a, k) => {
        gl.bindBuffer(gl.ARRAY_BUFFER, buffers[k]);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, a, 0, count * [3, 3, 3, 2][k]);
      });
    } };
  }

  // ---------------------------------------------------------------- the flock

  const phone = matchMedia('(hover: none)').matches;
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const MAX = phone ? 30000 : 60000, MIN = 1000;
  const flock = Flock.create({ capacity: MAX, seed: num('seed', 7) });
  const P = flock.params;
  P.stride = 2;                                              // each bird rethinks its steering every other frame
  P.mood = clamp(num('mood', still ? 0.12 : 0.35), 0, 1);
  let auto = !query.has('n');                                // let the flock grow to what this device can fly
  let paused = false, simTime = 0;

  let cam = Scene.camera(16 / 9), roostCount = 0, roost = null;
  const centre = [0, 0, 0];                                  // of the flock, from a sample of the birds
  function placeRoost(dt) {
    // The roost is sized for the number of birds, and moves away smoothly as the flock grows.
    roostCount = roostCount ? mix(roostCount, flock.count, 1 - Math.exp(-dt * 0.7)) : flock.count;
    roost = Scene.roost(cam, roostCount);
    const t = simTime, r = P.roost;
    r.x = roost.x + Math.sin(t * 0.11) * roost.rx * 0.15; r.y = roost.y + Math.sin(t * 0.17 + 1) * roost.ry * 0.12;
    r.z = roost.z + Math.sin(t * 0.07 + 2) * roost.rz * 0.25;
    r.rx = roost.rx; r.ry = roost.ry; r.rz = roost.rz;
    P.floor = Math.max(4, roost.depth * 0.03);
  }
  function findCentre() {
    const p = flock.pos, n = flock.count, every = Math.max(1, n >> 9);
    let x = 0, y = 0, z = 0, k = 0;
    for (let i = 0; i < n; i += every, k++) { x += p[i * 3]; y += p[i * 3 + 1]; z += p[i * 3 + 2]; }
    if (k) { centre[0] = x / k; centre[1] = y / k; centre[2] = z / k; }
  }

  // ---------------------------------------------------------------- the falcon

  // It either follows the pointer or, left alone, makes a pass through the flock now and then.
  const falcon = { on: false, pos: [0, 0, 0], vel: [20, 0, 0], auto: true, strike: 0, life: 0 };
  const pointer = { x: 0, y: 0, at: -100, held: false };
  const passes = !still && num('falcon', 1) > 0;
  let nextPass = 6, wall = 0;

  function launch() {                                        // from one side of the picture, through the flock
    const side = Flock.random(flock) < 0.5 ? -1 : 1, c = Scene.project(cam, centre[0], centre[1], centre[2]);
    const from = Scene.unproject(cam, -1.25 * side, clamp(c.y + 0.5 * Flock.random(flock), -0.3, 0.95), c.depth);
    const aim = [centre[0], centre[1] + (Flock.random(flock) - 0.5) * roost.ry * 0.5, centre[2]];
    const d = aim.map((v, k) => v - from[k]), l = Math.hypot(d[0], d[1], d[2]), speed = 26 + 12 * P.mood;
    falcon.pos = from; falcon.vel = d.map(v => v / l * speed);
    falcon.on = true; falcon.auto = true; falcon.life = 0;
  }

  function flyFalcon(dt) {
    const following = pointer.held || wall - pointer.at < 4;
    falcon.strike = Math.max(0, falcon.strike - dt * 2.5);
    if (following) {
      const target = Scene.unproject(cam, pointer.x, pointer.y, Scene.project(cam, centre[0], centre[1], centre[2]).depth);
      if (!falcon.on || falcon.auto) { falcon.pos = target.slice(); falcon.vel = [18, 0, 0]; }
      falcon.on = true; falcon.auto = false;
      for (let k = 0; k < 3; k++) {                          // a stiff, critically damped spring: quick but not twitchy
        falcon.vel[k] += ((target[k] - falcon.pos[k]) * 90 - falcon.vel[k] * 19) * dt;
        falcon.pos[k] += falcon.vel[k] * dt;
      }
    } else if (falcon.on) {
      if (!falcon.auto) {                                    // the pointer has gone: fly off the way it was heading
        const l = Math.hypot(falcon.vel[0], falcon.vel[1]) || 1, s = l < 1 ? [1, 0.4] : [falcon.vel[0] / l, falcon.vel[1] / l];
        falcon.vel = [s[0] * 30, s[1] * 30 + 4, 0]; falcon.auto = true; falcon.life = 0;
      }
      for (let k = 0; k < 3; k++) falcon.pos[k] += falcon.vel[k] * dt;
      falcon.life += dt;
      const at = Scene.project(cam, falcon.pos[0], falcon.pos[1], falcon.pos[2]);
      if (falcon.life > 1 && (Math.abs(at.x) > 1.3 || Math.abs(at.y) > 1.3) || falcon.life > 20) {
        falcon.on = false;
        nextPass = simTime + mix(24, 6, P.mood) * (0.7 + 0.6 * Flock.random(flock));
      }
    } else if (passes && simTime > nextPass) launch();

    const pr = P.predator, sight = Scene.ray(cam, 0, 0);
    pr.active = falcon.on;
    if (!falcon.on) return;
    const d = [falcon.pos[0], falcon.pos[1] - cam.eyeY, falcon.pos[2]], l = Math.hypot(d[0], d[1], d[2]) || 1;
    pr.x = falcon.pos[0]; pr.y = falcon.pos[1]; pr.z = falcon.pos[2];
    pr.dx = l > 1 ? d[0] / l : sight[0]; pr.dy = l > 1 ? d[1] / l : sight[1]; pr.dz = l > 1 ? d[2] / l : sight[2];
    // Fear reaches further along the line of sight than across it, so that the gap the falcon
    // opens can be seen from where you stand.
    pr.stretch = falcon.auto ? 0.6 : 0.35;
    pr.radius = clamp(roost.rx * (falcon.auto ? 0.24 : 0.17), 7, 26) * (1 + 0.6 * falcon.strike);
    pr.strength = 55 + 35 * falcon.strike;
  }

  // ---------------------------------------------------------------- drawing

  const flockData = instances(MAX), falconData = instances(1);
  const falconAux = new Float32Array([0.37, -1000]), falconAcc = new Float32Array(3);
  let W = 0, H = 0, layoutDirty = true, skyTex = null, skyFb = null;
  new ResizeObserver(() => { layoutDirty = true; }).observe(canvas);

  function layout() {
    layoutDirty = false;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(2, Math.round(canvas.clientWidth * dpr)), h = Math.max(2, Math.round(canvas.clientHeight * dpr));
    if (w === W && h === H) return;
    canvas.width = W = w; canvas.height = H = h;
    cam = Scene.camera(w / h);

    // Paint the evening once, into a texture.
    if (skyTex) { gl.deleteTexture(skyTex); gl.deleteFramebuffer(skyFb); }
    skyTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, skyTex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    skyFb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, skyFb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, skyTex, 0);
    gl.viewport(0, 0, w, h);
    gl.useProgram(paintSky.p);
    gl.uniform2f(paintSky.u.uRes, w, h);
    gl.uniform4f(paintSky.u.uCam, cam.f, cam.aspect, cam.sin, cam.cos);
    // The sun sits left of centre, wherever the edge of the picture is.
    gl.uniform2f(paintSky.u.uSun, -0.52 * Math.atan(cam.aspect / cam.f), 0.062);
    gl.uniform1f(paintSky.u.uSeed, num('sky', 4.2));
    gl.bindVertexArray(plain);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  function drawBirds(data, count, span, beat, flap) {
    gl.uniform1f(birds.u.uSpan, span);
    gl.uniform1f(birds.u.uBeat, beat);
    gl.uniform1f(birds.u.uFlap, still ? 0 : flap);
    gl.bindVertexArray(data.vao);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 12, count);
  }

  let frames = 0;
  function render() {
    if (layoutDirty) layout();
    gl.viewport(0, 0, W, H);
    gl.useProgram(showSky.p);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, skyTex);
    gl.uniform1i(showSky.u.uSky, 0);
    gl.uniform1f(showSky.u.uFrame, paused ? 0 : frames % 64);
    gl.bindVertexArray(plain);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    flockData.fill([flock.pos, flock.vel, flock.acc, flock.aux], flock.count);
    gl.useProgram(birds.p);
    gl.uniform4f(birds.u.uCam, cam.f, cam.aspect, cam.sin, cam.cos);
    gl.uniform1f(birds.u.uEyeY, cam.eyeY);
    gl.uniform1f(birds.u.uPixels, cam.f * H / 2);
    gl.uniform1f(birds.u.uTime, simTime);
    gl.uniform2f(birds.u.uDepth, roost.depth - roost.rz * 1.2, roost.depth + roost.rz * 1.6);
    gl.uniform3f(birds.u.uInk, 0.07, 0.05, 0.07);
    gl.uniform3f(birds.u.uHaze, 0.60, 0.48, 0.50);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    // Drawn a little larger than life (a starling's wings span about 40 cm) so that the shapes read.
    drawBirds(flockData, flock.count, 0.72 * num('span', 1), 11, 1);
    if (falcon.on) {
      falconData.fill([new Float32Array(falcon.pos), new Float32Array(falcon.vel), falconAcc, falconAux], 1);
      drawBirds(falconData, 1, 3.2, 4, 0.55);
    }
    gl.disable(gl.BLEND);
  }

  // ---------------------------------------------------------------- pace

  /** Grow the flock until the frame rate would suffer, then hold just below that. */
  const perf = { frame: 16.7, sim: 0, checks: 0, settle: 0, ceiling: MAX, held: 0 };
  function tune(dt) {
    perf.frame = mix(perf.frame, dt * 1000, 0.08);
    perf.settle += dt; perf.held += dt;
    if (!auto || paused || perf.settle < 0.5) return;
    const n = flock.count;
    let want = n;
    if ((perf.frame > 20.5 || perf.sim > 9) && n > MIN) {
      want = perf.ceiling = Math.max(MIN, n * 0.82);
      perf.held = 0; perf.frame = 17; perf.sim *= 0.82;
    } else if (perf.frame < 18.5 && perf.sim < 5.5 && n < perf.ceiling) {
      want = Math.min(n * 1.12 + 1, perf.ceiling, MAX);
    } else {
      if (perf.held > 30) { perf.ceiling = Math.min(MAX, n * 1.15); perf.held = 0; }   // try one notch up again
      return;
    }
    Flock.setCount(flock, Math.round(want));
    perf.settle = 0;
  }

  const sizeOf = v => Math.round(MIN * Math.pow(MAX / MIN, v / 1000) / 100) * 100;
  const sliderFor = n => Math.round(1000 * Math.log(n / MIN) / Math.log(MAX / MIN));
  function readouts() {
    $('count').textContent = flock.count.toLocaleString('en-GB');
    const rate = perf.checks * 1000 / perf.frame;
    $('checks').textContent = paused ? 'paused' : rate >= 1e6 ? `${(rate / 1e6).toFixed(rate < 1e7 ? 1 : 0)} million a second` : `${Math.round(rate / 1000)} thousand a second`;
    $('speed').textContent = `${(1000 / perf.frame).toFixed(0)} fps`;
    if (auto && document.activeElement !== $('size')) $('size').value = sliderFor(flock.count);
    $('size').setAttribute('aria-valuetext', `${flock.count} birds`);
  }

  // ---------------------------------------------------------------- input

  function aim(e) {
    const r = canvas.getBoundingClientRect();
    pointer.x = (e.clientX - r.left) / r.width * 2 - 1;
    pointer.y = 1 - (e.clientY - r.top) / r.height * 2;
    pointer.at = wall;
  }
  canvas.addEventListener('pointerdown', e => {
    canvas.setPointerCapture(e.pointerId);
    aim(e);
    pointer.held = true;
    falcon.strike = 1;                                       // the stoop: for a moment, fear reaches further
  });
  canvas.addEventListener('pointermove', e => { if (e.pointerType === 'mouse' || pointer.held) aim(e); });
  for (const type of ['pointerup', 'pointercancel']) {
    canvas.addEventListener(type, e => { pointer.held = false; if (e.pointerType !== 'mouse') pointer.at = -100; });
  }
  canvas.addEventListener('pointerleave', () => { if (!pointer.held) pointer.at = -100; });

  const actions = {
    pause() { paused = !paused; $('pause').setAttribute('aria-pressed', paused); $('pause').textContent = paused ? 'Resume' : 'Pause'; },
    hide() { document.body.classList.add('bare'); $('show').focus({ preventScroll: true }); },
    show() { document.body.classList.remove('bare', 'shot'); $('hide').focus({ preventScroll: true }); },
    full() { (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.())?.catch(() => {}); },
    startle() { if (flock.count) Flock.startle(flock, Math.floor(Flock.random(flock) * flock.count)); },
    auto() { auto = !auto; $('auto').setAttribute('aria-pressed', auto); perf.ceiling = MAX; perf.settle = 0; },
  };
  for (const id in actions) $(id).addEventListener('click', actions[id]);
  $('size').addEventListener('input', e => {
    auto = false; $('auto').setAttribute('aria-pressed', false);
    Flock.setCount(flock, sizeOf(+e.target.value));
    readouts();
  });
  $('auto').setAttribute('aria-pressed', auto);
  $('mood').value = Math.round(P.mood * 100);
  $('mood').addEventListener('input', e => {
    P.mood = e.target.value / 100;
    if (!falcon.on) nextPass = Math.min(nextPass, simTime + mix(24, 6, P.mood));
  });
  addEventListener('keydown', e => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const key = e.key.toLowerCase();
    if (key === ' ' && e.target.tagName === 'BUTTON') return;
    if (key === ' ') actions.pause();
    else if (key === 'h') actions[document.body.classList.contains('bare') ? 'show' : 'hide']();
    else if (key === 'f') actions.full();
    else if (key === 's') actions.startle();
    else return;
    e.preventDefault();
  });

  // ---------------------------------------------------------------- loop

  if (query.has('bare')) document.body.classList.add('bare', 'shot');
  layout();
  placeRoost(0);
  Flock.setCount(flock, clamp(num('n', phone ? 4000 : 8000), 100, MAX));
  roostCount = flock.count;
  placeRoost(0);
  for (let i = num('warm', 420); i > 0; i--) {              // let the first frame show a flock, not a cloud
    placeRoost(0.02);
    flyFalcon(0.02);
    Flock.step(flock, 0.02);
    simTime += 0.02;
    findCentre();
  }
  if (!query.has('warm')) { falcon.on = false; nextPass = simTime + 2.5; }   // a visitor's first pass comes soon after arriving
  if (query.has('still')) actions.pause();

  let last = 0, nextRead = 0;
  function loop(now) {
    const raw = last ? (now - last) / 1000 : 1 / 60;
    last = now;
    const dt = Math.min(raw, 1 / 30);
    wall += dt;
    if (!paused) {
      placeRoost(dt);
      flyFalcon(dt);
      const t = performance.now();
      Flock.step(flock, dt);
      perf.sim = mix(perf.sim, performance.now() - t, 0.1);
      perf.checks = mix(perf.checks, flock.checks, 0.1);
      simTime += dt;
      findCentre();
    }
    if (raw < 0.5) tune(raw);
    render();
    if (now > nextRead) { nextRead = now + 250; readouts(); }
    document.documentElement.dataset.frames = ++frames;
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
})();
