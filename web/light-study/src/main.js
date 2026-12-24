(function () {
  'use strict';
  const { Optics, Scene, Shaders } = window;
  const $ = id => document.getElementById(id);
  const query = new URLSearchParams(location.search);        // see README, "URL options"
  const num = (k, d) => (query.has(k) && query.get(k) !== '' && isFinite(+query.get(k)) ? +query.get(k) : d);
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const mix = (a, b, t) => a + (b - a) * t;
  const DEG = Math.PI / 180;
  const { objects, presets } = Scene;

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
      u[name.replace('[0]', '')] = gl.getUniformLocation(p, name);
    }
    return { p, u };
  }

  function target(w, h) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    for (const k of ['MIN_FILTER', 'MAG_FILTER']) gl.texParameteri(gl.TEXTURE_2D, gl['TEXTURE_' + k], gl.NEAREST);
    for (const k of ['WRAP_S', 'WRAP_T']) gl.texParameteri(gl.TEXTURE_2D, gl['TEXTURE_' + k], gl.CLAMP_TO_EDGE);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, w, h);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { tex, fb, w, h };
  }
  const release = t => { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb); };
  function pass(fb, w, h) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.viewport(0, 0, w, h);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  const MAX_LIGHTS = 2;
  const trace = program(Shaders.fullscreen, Shaders.trace(objects.length, MAX_LIGHTS));
  const show = program(Shaders.fullscreen, Shaders.show);
  const probe = program(Shaders.fullscreen, Shaders.probe);
  const probeTarget = target(1, 1);

  // ---------------------------------------------------------------- film

  // The running total lives in a pair of float textures; each frame reads one and writes the other.
  // They are sized for the sharpest image we would ever render; cheaper frames use a corner of them.
  const MAX_PIXELS = 2.4e6;
  let film = null, W = 0, H = 0, layoutDirty = true;
  const region = { w: 0, h: 0, scale: 0 };
  new ResizeObserver(() => { layoutDirty = true; }).observe(canvas);
  function layout() {
    layoutDirty = false;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(2, Math.round(canvas.clientWidth * dpr)), h = Math.max(2, Math.round(canvas.clientHeight * dpr));
    if (w === W && h === H) return false;
    canvas.width = W = w; canvas.height = H = h;
    if (film) film.forEach(release);
    const fit = Math.min(1, Math.sqrt(MAX_PIXELS / (w * h)));
    film = [0, 1].map(() => target(Math.round(w * fit), Math.round(h * fit)));
    return true;
  }
  function setRegion(scale) {
    region.scale = scale;
    region.w = Math.max(8, Math.round(film[0].w * scale));
    region.h = Math.max(8, Math.round(film[0].h * scale));
  }

  // ---------------------------------------------------------------- scene and camera

  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  // A 52 mm lens on a 36 x 24 mm sensor. Lengths in the scene are decimetres.
  const FOCAL = 0.52, FOV = 2 * Math.atan(0.12 / FOCAL);
  const STOPS = [1.4, 2, 2.8, 4, 5.6, 8, 11, 16];
  const TARGET = [0.1, 0.85, 0];

  let current = clamp(num('preset', 0) | 0, 0, presets.length - 1);
  let packed = null, lights = [];
  const view = { az: 0, el: 0, dist: 12, zoom: 12, focus: 10, stop: 2, turning: query.has('turn') && !calm, dir: 1 };
  let focusOn = { id: 0, point: [0, 0, 0] };

  function usePreset(k, resetView) {
    current = k;
    const p = presets[k];
    packed = Scene.pack(p);
    lights = p.lights.map(l => ({ ...Optics.rectLight(l), e: l.color.map(c => c * l.power) }));
    document.body.dataset.tone = p.tone;
    document.querySelectorAll('#presets button').forEach((b, i) => b.setAttribute('aria-pressed', i === k));
    if (resetView) {
      view.az = num('az', p.view.az) * DEG;
      view.el = num('el', p.view.el) * DEG;
      view.zoom = view.dist = num('dist', p.view.dist);
      view.stop = Math.max(0, STOPS.indexOf(num('fstop', p.view.fstop)));
      focusAt(clamp(num('focus', p.view.focus) | 0, 0, objects.length - 1));
      view.focus = focusDepth(lens());
      $('aperture').value = view.stop;
      label();
    }
    dirty = true;
  }

  /** The camera as it is now. On tall screens it steps back so the whole arrangement stays in frame. */
  function lens() {
    const aspect = W / H || 1.6;
    return Optics.camera({ az: view.az, el: view.el, dist: view.dist / Math.min(1, aspect / 1.4), target: TARGET, fov: FOV, aspect });
  }

  /**
   * Focus on an object, at the depth of its centre so that its outline is sharp, or on a point of
   * the backdrop. The lens follows that point as the camera moves.
   */
  function focusAt(id, point) {
    focusOn = { id, point: id < objects.length ? objects[id].c : point };
  }
  const focusDepth = cam => Math.max(0.5, Optics.dot(Optics.sub(focusOn.point, cam.eye), cam.fwd));

  function label() {
    $('focus').textContent = focusOn.id < objects.length ? objects[focusOn.id].name : 'Backdrop';
    $('stop').textContent = `f/${STOPS[view.stop]}`;
    $('turn').setAttribute('aria-pressed', view.turning);
  }

  // ---------------------------------------------------------------- pacing

  /*
   * How much to trace each frame. `cost` is milliseconds per million samples: measured by the GPU's
   * own timer where the browser offers one, otherwise nudged up when frames arrive late and down
   * when they do not. From it come the two things we can trade: image size and samples per frame.
   */
  const perf = { cost: num('cost', 30), base: 16.7, frame: 16.7, hold: 0, slack: 1, queries: [], planned: 0 };
  const fixedScale = query.has('scale') ? clamp(num('scale', 1), 0.05, 1) : 0;
  const fixedSpp = clamp(num('spp', 0) | 0, 0, 64);
  const megapixels = () => film[0].w * film[0].h / 1e6;
  const work = () => 0.55 * perf.base / (perf.cost * perf.slack);          // million samples we can afford per frame
  const stillScale = () => {
    const s = Math.sqrt(work() / megapixels());
    return fixedScale || (s > 0.85 ? 1 : clamp(s, 0.35, 1));
  };
  const movingScale = () => fixedScale || clamp(Math.sqrt(work() / (2 * megapixels())), 0.2, 0.7);
  const sppFor = (scale, most) => fixedSpp || clamp(Math.floor(work() / (megapixels() * scale * scale)), 1, most);

  function tune(ms) {
    perf.base = clamp(Math.min(perf.base * 1.002, ms), 6.9, 17);             // the display's refresh interval, near enough
    perf.frame = mix(perf.frame, ms, 0.15);
    perf.hold -= ms;
    const late = ms > 1.4 * perf.base;
    if (timer) {
      if (late && perf.frame > 1.3 * perf.base) perf.slack = Math.min(4, perf.slack * 1.1);   // the timer is flattering us
      else perf.slack = Math.max(1, perf.slack * 0.999);
    } else if (late) { perf.cost *= 1.2; perf.hold = 1500; }
    else if (perf.hold < 0) perf.cost *= 0.98;
    perf.cost = clamp(perf.cost, 0.2, 4000);
  }

  // ---------------------------------------------------------------- frame

  const MAX_SAMPLES = Math.max(1, num('samples', 5000));
  const debug = query.get('debug') === 'depth';
  let samples = 0, index = 0, tick = 0, dirty = true, lastMove = -1e9, wasMoving = true, fade = 0;
  let traced = 0, raysPerSample = 0, rate = 0, shown = false;

  function render(now) {
    const cam = lens();
    const moving = now - lastMove < 180;
    if (moving) setRegion(movingScale());
    else if (wasMoving || dirty) { setRegion(stillScale()); perf.planned = now; }
    else if (!fixedScale && now - perf.planned > 600) {
      // Still, and the estimate of this GPU has changed a lot: restart at a better size.
      const ideal = stillScale();
      if (ideal > region.scale * 1.3 && samples < 400) { setRegion(ideal); perf.planned = now; dirty = true; }
      else if (perf.frame > 2.5 * perf.base && region.scale > 0.36) { setRegion(Math.max(0.35, region.scale * 0.7)); perf.planned = now; dirty = true; }
    }
    const fresh = moving || wasMoving || dirty;
    wasMoving = moving; dirty = false;
    if (fresh) samples = 0;

    while (perf.queries.length && gl.getQueryParameter(perf.queries[0].q, gl.QUERY_RESULT_AVAILABLE)) {
      const { q, mega } = perf.queries.shift();
      if (!gl.getParameter(timer.GPU_DISJOINT_EXT)) perf.cost = mix(perf.cost, gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6 / mega, 0.25);
      gl.deleteQuery(q);
    }

    const spp = Math.min(sppFor(region.scale, moving ? 4 : 32), MAX_SAMPLES - samples);
    if (spp > 0) {
      const q = timer && perf.queries.length < 4 ? gl.createQuery() : null;
      if (q) gl.beginQuery(timer.TIME_ELAPSED_EXT, q);
      const u = trace.u;
      gl.useProgram(trace.p);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, film[0].tex);
      gl.uniform1i(u.uPrev, 0);
      gl.uniform2f(u.uRes, region.w, region.h);
      gl.uniform1f(u.uKeep, fresh ? 0 : 1);
      gl.uniform1i(u.uSpp, spp);
      gl.uniform1i(u.uBounces, num('bounces', moving ? 5 : 9));
      gl.uniform1i(u.uDebug, debug ? 1 : 0);
      gl.uniform1ui(u.uIndex, index);
      gl.uniform1ui(u.uTick, tick++);
      gl.uniform3fv(u.uEye, cam.eye);
      gl.uniform3fv(u.uFwd, cam.fwd);
      gl.uniform3fv(u.uRight, Optics.mul(cam.right, cam.tanX));
      gl.uniform3fv(u.uUp, Optics.mul(cam.up, cam.tanY));
      const radius = debug ? 0 : FOCAL / (2 * STOPS[view.stop]);
      gl.uniform3fv(u.uLensX, Optics.mul(cam.right, radius));
      gl.uniform3fv(u.uLensY, Optics.mul(cam.up, radius));
      gl.uniform1f(u.uFocus, view.focus);
      gl.uniform4fv(u.uGeo, packed.geo);
      gl.uniform4fv(u.uDim, packed.dim);
      gl.uniform4fv(u.uCol, packed.col);
      gl.uniform4fv(u.uMat, packed.mat);
      gl.uniform4fv(u.uPaper, packed.paper);
      gl.uniform4fv(u.uPaperMat, packed.paperMat);
      gl.uniform2f(u.uCove, Scene.scene.wallZ, Scene.scene.cove);
      const p = presets[current];
      gl.uniform3fv(u.uSkyHorizon, p.sky.horizon);
      gl.uniform3fv(u.uSkyTop, p.sky.top);
      gl.uniform1i(u.uLights, lights.length);
      for (const [name, key] of [['uLc', 'c'], ['uLu', 'u'], ['uLv', 'v'], ['uLn', 'n'], ['uLe', 'e']]) {
        gl.uniform3fv(u[name], lights.flatMap(l => l[key]));
      }
      gl.uniform1f(u.uClamp, num('clamp', p.clamp || 12));
      pass(film[1].fb, region.w, region.h);
      film.reverse();
      if (q) { gl.endQuery(timer.TIME_ELAPSED_EXT); perf.queries.push({ q, mega: region.w * region.h * spp / 1e6 }); }
      samples += spp; index = (index + spp) >>> 0;
      traced += region.w * region.h * spp;
      shown = false;
    }

    if (!shown || fade < 1) {            // once the picture is finished there is nothing new to draw
      gl.useProgram(show.p);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, film[0].tex);
      gl.uniform1i(show.u.uTotal, 0);
      gl.uniform2f(show.u.uRes, W, H);
      gl.uniform2f(show.u.uRegion, region.w, region.h);
      gl.uniform1f(show.u.uSamples, debug ? 1 : Math.max(1, samples));
      gl.uniform1f(show.u.uExposure, num('exposure', 1) * presets[current].exposure);
      gl.uniform1f(show.u.uFade, fade * fade * (3 - 2 * fade));
      gl.uniform1f(show.u.uDebug, debug ? 1 : 0);
      pass(null, W, H);
      shown = true;
    }
  }

  /**
   * Read the mean of the ray counter back from the GPU: one pixel, twice a second, through a buffer
   * and a fence so that the page never waits for the GPU to catch up.
   */
  const pending = { buffer: null, sync: null, samples: 0 };
  function countRays() {
    if (pending.sync) {
      const status = gl.clientWaitSync(pending.sync, 0, 0);
      if (status === gl.TIMEOUT_EXPIRED) return;
      gl.deleteSync(pending.sync); pending.sync = null;
      if (status !== gl.WAIT_FAILED) {
        const out = new Float32Array(4);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pending.buffer);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, out);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        if (out[0] > 0) raysPerSample = out[0] / pending.samples;
      }
      gl.deleteBuffer(pending.buffer);
    }
    if (!samples) return;
    gl.useProgram(probe.p);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, film[0].tex);
    gl.uniform1i(probe.u.uTotal, 0);
    gl.uniform2f(probe.u.uRegion, region.w, region.h);
    pass(probeTarget.fb, 1, 1);
    pending.buffer = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pending.buffer);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, 16, gl.STREAM_READ);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    pending.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    pending.samples = samples;
    gl.flush();
  }

  function readouts(seconds) {
    countRays();
    if (traced) { rate = mix(rate, traced / seconds, rate ? 0.5 : 1); }
    else rate = 0;
    traced = 0;
    const rays = rate * raysPerSample;
    $('samples').textContent = samples >= MAX_SAMPLES ? `${samples.toLocaleString('en')}, finished` : samples.toLocaleString('en');
    $('rays').textContent = !rays ? 'resting' : rays >= 1e6 ? `${(rays / 1e6).toFixed(rays < 1e7 ? 1 : 0)} million` : `${Math.round(rays / 1e3)} thousand`;
    $('size').textContent = `${region.w} × ${region.h}`;
    document.documentElement.dataset.samples = samples;
  }

  // ---------------------------------------------------------------- motion

  let posed = [];
  function step(dt, now) {
    fade = Math.min(1, fade + dt * (calm ? 100 : 2.2));
    if (view.turning) {
      view.az += view.dir * 0.1 * dt;
      if (Math.abs(view.az) > 60 * DEG) { view.dir = -Math.sign(view.az); view.az = clamp(view.az, -60 * DEG, 60 * DEG); }
    }
    const ease = calm ? 1 : 1 - Math.exp(-dt * 9);
    view.dist = Math.abs(view.zoom - view.dist) < 2e-3 ? view.zoom : mix(view.dist, view.zoom, ease);
    const depth = focusDepth(lens());
    view.focus = Math.abs(depth - view.focus) < 2e-3 * depth ? depth : mix(view.focus, depth, ease);
    const pose = [view.az, view.el, view.dist, view.focus];
    if (pose.some((v, i) => v !== posed[i])) lastMove = now;      // anything that changes the picture counts as moving
    posed = pose;
  }

  // ---------------------------------------------------------------- input

  $('presets').innerHTML = presets.map((p, i) => `<button id="preset${i}" title="${i + 1}">${p.name}</button>`).join('');
  presets.forEach((p, i) => $('preset' + i).addEventListener('click', () => usePreset(i, false)));

  const pointers = new Map();
  let travelled = 0;
  const spread = () => { const [a, b] = [...pointers.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
  const orbit = (dx, dy) => {
    view.az = clamp(view.az - dx, -80 * DEG, 80 * DEG);
    view.el = clamp(view.el + dy, 1.5 * DEG, 75 * DEG);
  };
  const dolly = factor => { view.zoom = clamp(view.zoom * factor, 5, 26); };
  canvas.addEventListener('pointerdown', e => {
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    travelled = pointers.size > 1 ? 1e9 : 0;
  });
  canvas.addEventListener('pointermove', e => {
    const p = pointers.get(e.pointerId);
    if (!p) return;
    const before = pointers.size === 2 ? spread() : 0;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    p.x = e.clientX; p.y = e.clientY;
    travelled += Math.abs(dx) + Math.abs(dy);
    if (pointers.size === 2) dolly(before / Math.max(spread(), 1));
    else if (travelled > 6) { view.turning = false; label(); orbit(dx * 0.006, dy * 0.006); }
  });
  canvas.addEventListener('pointerup', e => {
    if (pointers.delete(e.pointerId) && travelled <= 6) pick(e.clientX, e.clientY);
  });
  canvas.addEventListener('pointercancel', e => pointers.delete(e.pointerId));
  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    dolly(Math.exp(clamp(e.deltaY * (e.deltaMode ? 16 : 1), -120, 120) * 0.0015));
  }, { passive: false });

  /** Click: find what is under the pointer (on the CPU, with the same maths as the shader) and focus there. */
  function pick(clientX, clientY) {
    const box = canvas.getBoundingClientRect(), cam = lens();
    const ray = Optics.cameraRay(cam, (clientX - box.left) / box.width * 2 - 1, 1 - (clientY - box.top) / box.height * 2);
    const hit = Optics.intersect(Scene.scene, ray.o, ray.d);
    if (hit.t >= Optics.INF) return;
    focusAt(hit.id, Optics.add(ray.o, Optics.mul(ray.d, hit.t)));
    label();
    const ring = $('ring');
    ring.style.left = `${clientX - box.left}px`; ring.style.top = `${clientY - box.top}px`;
    ring.classList.remove('on'); void ring.offsetWidth; ring.classList.add('on');
  }

  const actions = {
    turn() { view.turning = !view.turning; label(); },
    full() { (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.())?.catch(() => {}); },
    stop(k) { view.stop = clamp(k, 0, STOPS.length - 1); $('aperture').value = view.stop; label(); dirty = true; },
  };
  $('turn').addEventListener('click', actions.turn);
  $('full').addEventListener('click', actions.full);
  $('aperture').addEventListener('input', e => actions.stop(+e.target.value));
  addEventListener('keydown', e => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const key = e.key.toLowerCase(), inSlider = e.target === $('aperture');
    if (key === ' ' && e.target.tagName === 'BUTTON') return;
    if (key >= '1' && key <= String(presets.length)) usePreset(+key - 1, false);
    else if (key === 'arrowleft' && !inSlider) orbit(-4 * DEG, 0);
    else if (key === 'arrowright' && !inSlider) orbit(4 * DEG, 0);
    else if (key === 'arrowup' && !inSlider) orbit(0, 3 * DEG);
    else if (key === 'arrowdown' && !inSlider) orbit(0, -3 * DEG);
    else if (key === '+' || key === '=') dolly(0.9);
    else if (key === '-') dolly(1.1);
    else if (key === '[') actions.stop(view.stop - 1);
    else if (key === ']') actions.stop(view.stop + 1);
    else if (key === ' ') actions.turn();
    else if (key === 'r') usePreset(current, true);
    else if (key === 'f') actions.full();
    else if (key === 'h') document.body.classList.toggle('bare');
    else return;
    e.preventDefault();
  });

  // ---------------------------------------------------------------- loop

  if (query.has('bare')) document.body.classList.add('bare');
  layout();
  usePreset(current, true);
  if (debug) {                           // lets a test compare the GPU's first hit with optics.js
    window.lightStudy = {
      camera: lens,
      probe(x, y) {
        const out = new Float32Array(4);
        gl.bindFramebuffer(gl.FRAMEBUFFER, film[0].fb);
        gl.readPixels(x, y, 1, 1, gl.RGBA, gl.FLOAT, out);
        return { t: out[0], id: out[1], width: region.w, height: region.h };
      },
    };
  }
  let last = 0, frames = 0, nextRead = 0, lastRead = 0;
  function loop(now) {
    const raw = last ? (now - last) / 1000 : 1 / 60;
    last = now;
    if (layoutDirty && layout()) dirty = true;
    step(Math.min(raw, 1 / 20), now);
    if (raw < 0.5 && samples < MAX_SAMPLES) tune(raw * 1000);
    render(now);
    if (now > nextRead) { readouts((now - lastRead) / 1000 || 1); lastRead = now; nextRead = now + 500; }
    document.documentElement.dataset.frames = ++frames;
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
})();
