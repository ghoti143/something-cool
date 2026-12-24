/* Sculpt in the browser. Python builds the solid and writes the STL; this page
 * reads that file back and shows it with WebGL. */
(function () {
  'use strict';
  const { $, python, save, quote, params: query, log } = Shell;
  const out = log($('log'));
  const say = (text, bad = false, work = false) => {
    $('status').textContent = text;
    $('status').className = 'status' + (bad ? ' bad' : '') + (work ? ' busy' : '');
  };
  const MODULES = ['__init__', 'cli', 'mesh', 'mesher', 'pieces', 'stl', 'sweep'];
  const py = python({ source: '../src/', modules: MODULES.map(m => `sculpt/${m}.py`), main: 'sculpt.cli' }, t => say(t, false, true));
  let pieces = null, piece = null, stl = null, busy = true, seed = 0;
  let changed = {};                                // parameters moved by hand

  // The program's own list of pieces, parameters and sensible ranges.
  const DESCRIBE = `
import json as _json
from sculpt.pieces import PIECES as _P
_json.dumps([dict(name=n, title=p.title, blurb=p.blurb, res=p.res, tint=p.tint,
  params=[dict(name=k, default=v.default, help=v.help, lo=v.lo, hi=v.hi, integer=v.integer) for k, v in p.params.items()])
  for n, p in _P.items()])`;
  const RESOLVE = (name, seed) => `
import json as _json
from sculpt.pieces import PIECES as _P
_json.dumps(_P[${JSON.stringify(name)}].resolve(${seed}))`;

  const setBusy = on => {
    busy = on;
    for (const b of [$('go'), $('again')]) b.disabled = on;
    $('save').disabled = on || !stl;
  };
  const tidy = v => String(+(+v).toFixed(3));

  async function controls() {
    const now = JSON.parse((await py.run({ code: RESOLVE(piece.name, seed) })).value);
    const box = $('params');
    box.replaceChildren();
    for (const p of piece.params) {
      if (p.lo === null) continue;                 // the rest have no tested range
      const label = document.createElement('label'), input = document.createElement('input'), value = document.createElement('output'), help = document.createElement('small');
      label.append(p.name.replace(/_/g, ' '), value, input, help);
      input.type = 'range';
      input.min = Math.min(p.lo, p.default); input.max = Math.max(p.hi, p.default);
      input.step = p.integer ? 1 : 10 ** Math.floor(Math.log10((input.max - input.min) / 50));
      input.value = p.name in changed ? changed[p.name] : now[p.name];
      value.textContent = tidy(input.value);
      help.textContent = p.help.split(',')[0];
      input.oninput = () => { value.textContent = tidy(input.value); changed[p.name] = tidy(input.value); };
      input.onchange = () => build();
      box.append(label);
    }
  }

  let again = false;
  async function build() {
    if (busy) { again = true; return; }
    setBusy(true);
    const file = piece.name + '.stl';
    const argv = ['make', piece.name];
    if (seed) argv.push('-s', String(seed));
    for (const [k, v] of Object.entries(changed)) argv.push('-p', `${k}=${v}`);
    if (piece.res && $('detail').value === 'draft') argv.push('--res', tidy(piece.res * 1.7));
    argv.push('-o', file);
    $('cmd').textContent = quote(['sculpt', ...argv]);
    out.clear();
    say('Building the solid', false, true);
    try {
      const r = await py.run({ argv, want: [file], onOutput: b => out.write(b) });
      if (r.code !== 0) throw new Error('the program refused those numbers. Its reasons are below');
      stl = r.files[file];
      const n = view.load(stl, piece.tint);
      say(`${piece.title}: ${n.toLocaleString('en')} triangles, built in ${(r.ms / 1000).toFixed(1)} s.`);
    } catch (e) {
      say('Not built: ' + e.message + '.', true);
    }
    setBusy(false);
    document.documentElement.dataset.done = Number(document.documentElement.dataset.done || 0) + 1;
    if (again) { again = false; build(); }
  }

  async function choose(name) {
    if (busy) return;
    piece = pieces.find(p => p.name === name) || pieces[0];
    changed = {};
    for (const b of $('pieces').children) b.setAttribute('aria-pressed', b.dataset.name === piece.name);
    await controls();
    build();
  }
  $('form').onsubmit = e => { e.preventDefault(); build(); };
  $('detail').onchange = () => build();
  $('again').onclick = async () => { seed = 1 + Math.floor(Math.random() * 99999); changed = {}; await controls(); build(); };
  $('save').onclick = () => stl && save(piece.name + '.stl', stl, 'model/stl');

  // ---- the viewer ----

  const view = (() => {
    const canvas = $('view');
    const gl = canvas.getContext('webgl2', { antialias: true });
    if (!gl) return { load: () => { throw new Error('this browser has no WebGL 2'); } };
    const program = (vs, fs) => {
      const p = gl.createProgram();
      for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
        const s = gl.createShader(type);
        gl.shaderSource(s, '#version 300 es\nprecision highp float;\n' + src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
        gl.attachShader(p, s);
      }
      gl.linkProgram(p);
      const u = {};
      for (let i = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) - 1; i >= 0; i--) { const n = gl.getActiveUniform(p, i).name; u[n] = gl.getUniformLocation(p, n); }
      return { p, u };
    };
    const VS = `layout(location=0) in vec3 a; layout(location=1) in vec3 n; uniform mat4 cam, sun; out vec3 P, N; out vec4 S;
      void main() { P = a; N = n; S = sun * vec4(a, 1.); gl_Position = cam * vec4(a, 1.); }`;
    const main = program(VS, `in vec3 P, N; in vec4 S; out vec4 o; uniform vec3 tint, eye, light; uniform float ground; uniform highp sampler2DShadow map;
      float lit() {
        vec3 s = S.xyz * .5 + .5;
        if (any(greaterThan(abs(s - .5), vec3(.5)))) return 1.;
        float sum = 0., a = 6.28 * fract(sin(dot(gl_FragCoord.xy, vec2(12.99, 78.23))) * 43758.5);
        for (int i = 0; i < 16; i++) {
          float r = sqrt((float(i) + .5) / 16.) * mix(.004, .010, ground), t = a + float(i) * 2.39996;
          sum += texture(map, vec3(s.xy + r * vec2(cos(t), sin(t)), s.z - .0022));
        }
        return sum / 16.;
      }
      void main() {
        vec3 back = vec3(.835, .82, .795), V = normalize(eye - P), n = normalize(ground > .5 ? vec3(0, 0, 1) : N);
        if (dot(n, V) < 0.) n = -n;
        float sh = lit(), d = max(0., dot(n, light));
        if (ground > .5) {
          float far = smoothstep(120., 420., length(P.xy));
          o = vec4(back * mix(mix(.62, 1., sh), 1., far), 1.); return;
        }
        vec3 sky = mix(vec3(.40, .36, .33), vec3(.62, .66, .72), n.z * .5 + .5);
        vec3 c = tint * (sky + vec3(1.02, .96, .86) * d * sh * .78);
        vec3 h = normalize(V + light);
        c += .10 * sh * pow(max(0., dot(n, h)), 40.) + .10 * pow(1. - max(0., dot(n, V)), 4.);
        o = vec4(pow(c, vec3(1.12)), 1.);
      }`);
    const depth = program('layout(location=0) in vec3 a; uniform mat4 cam; void main() { gl_Position = cam * vec4(a, 1.); }', 'void main() {}');

    const SIZE = 2048, map = gl.createTexture(), fb = gl.createFramebuffer();
    gl.bindTexture(gl.TEXTURE_2D, map);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, SIZE, SIZE);
    for (const [k, v] of [[gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE], [gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, map, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    const mesh = () => {
      const vao = gl.createVertexArray(), b = gl.createBuffer();
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
      return { vao, b, n: 0, set(d) { gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, d, gl.STATIC_DRAW); this.n = d.length / 6; } };
    };
    const model = mesh(), floor = mesh();
    const R = 2000;
    floor.set(new Float32Array([-R, -R, 0, 0, 0, 1, R, -R, 0, 0, 0, 1, R, R, 0, 0, 0, 1, -R, -R, 0, 0, 0, 1, R, R, 0, 0, 0, 1, -R, R, 0, 0, 0, 1]));

    // Column-major 4 x 4 matrices.
    const mul = (a, b) => { const o = new Float32Array(16); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k]; return o; };
    const sub = (a, b) => a.map((v, i) => v - b[i]), dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const unit = a => { const l = Math.hypot(...a); return a.map(v => v / l); };
    const look = (e, t) => {
      const z = unit(sub(e, t)), x = unit(cross([0, 0, 1], z)), y = cross(z, x);
      return new Float32Array([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, e), -dot(y, e), -dot(z, e), 1]);
    };
    const light = unit([-0.55, -0.6, 0.95]);
    let height = 100, radius = 80, tint = [0.93, 0.92, 0.9], sun = new Float32Array(16);
    let turn = 0.6, tilt = 0.32, zoom = 1, spinning = !matchMedia('(prefers-reduced-motion: reduce)').matches, dirty = true, last = 0;

    /** Read a binary STL, stand it on the table, and smooth its shading. */
    function load(bytes, colour) {
      const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.length), n = v.getUint32(80, true);
      const p = new Float32Array(n * 9);
      const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
      for (let t = 0; t < n; t++) for (let k = 0; k < 9; k++) {
        const x = p[t * 9 + k] = v.getFloat32(84 + t * 50 + 12 + k * 4, true);
        if (x < lo[k % 3]) lo[k % 3] = x;
        if (x > hi[k % 3]) hi[k % 3] = x;
      }
      const mid = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, lo[2]];
      for (let i = 0; i < p.length; i++) p[i] -= mid[i % 3];
      // STL lists every corner separately: find the shared ones by position.
      const ids = new Uint32Array(n * 3), seen = new Map(), bits = new Int32Array(p.buffer);
      for (let i = 0; i < n * 3; i++) {
        const key = bits[i * 3] + '_' + bits[i * 3 + 1] + '_' + bits[i * 3 + 2];
        let id = seen.get(key);
        if (id === undefined) seen.set(key, id = seen.size);
        ids[i] = id;
      }
      const sum = new Float32Array(seen.size * 3), face = new Float32Array(n * 3);
      for (let t = 0; t < n; t++) {
        const o = t * 9, ax = p[o + 3] - p[o], ay = p[o + 4] - p[o + 1], az = p[o + 5] - p[o + 2], bx = p[o + 6] - p[o], by = p[o + 7] - p[o + 1], bz = p[o + 8] - p[o + 2];
        const f = [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx];
        for (let k = 0; k < 3; k++) { face[t * 3 + k] = f[k]; for (let c = 0; c < 3; c++) sum[ids[t * 3 + c] * 3 + k] += f[k]; }
      }
      const d = new Float32Array(n * 18);
      for (let t = 0; t < n; t++) {
        const fx = face[t * 3], fy = face[t * 3 + 1], fz = face[t * 3 + 2], fl = Math.hypot(fx, fy, fz) || 1;
        for (let c = 0; c < 3; c++) {
          const s = ids[t * 3 + c] * 3, l = Math.hypot(sum[s], sum[s + 1], sum[s + 2]) || 1, o = t * 18 + c * 6;
          // Across a sharp edge, keep the face's own direction.
          const sharp = (sum[s] * fx + sum[s + 1] * fy + sum[s + 2] * fz) / (l * fl) < 0.55;
          d.set(p.subarray(t * 9 + c * 3, t * 9 + c * 3 + 3), o);
          d[o + 3] = sharp ? fx / fl : sum[s] / l; d[o + 4] = sharp ? fy / fl : sum[s + 1] / l; d[o + 5] = sharp ? fz / fl : sum[s + 2] / l;
        }
      }
      model.set(d);
      tint = colour;
      height = hi[2] - lo[2];
      radius = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], height) / 2;
      // The shadow only changes with the model.
      const c = [0, 0, height / 2], r = radius * 1.7, near = 1, far = radius * 6;
      sun = mul(new Float32Array([1 / r, 0, 0, 0, 0, 1 / r, 0, 0, 0, 0, -2 / (far - near), 0, 0, 0, -(far + near) / (far - near), 1]),
        look(c.map((x, i) => x + light[i] * radius * 3), c));
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.viewport(0, 0, SIZE, SIZE);
      gl.enable(gl.DEPTH_TEST);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.useProgram(depth.p);
      gl.uniformMatrix4fv(depth.u.cam, false, sun);
      gl.bindVertexArray(model.vao);
      gl.drawArrays(gl.TRIANGLES, 0, model.n);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      dirty = true;
      return n;
    }

    function draw() {
      const dpr = Math.min(devicePixelRatio || 1, 2), w = Math.round(canvas.clientWidth * dpr), h = Math.round(canvas.clientHeight * dpr);
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      const f = 1 / Math.tan(0.26), a = w / h, dist = radius * f * 1.18 / Math.min(1, a) * zoom;
      const at = [0, 0, height * 0.47];
      const eye = [at[0] + dist * Math.cos(tilt) * Math.sin(turn), at[1] - dist * Math.cos(tilt) * Math.cos(turn), Math.max(2, at[2] + dist * Math.sin(tilt))];
      const near = dist / 50, far = dist * 12;
      const cam = mul(new Float32Array([f / a, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, 2 * far * near / (near - far), 0]), look(eye, at));
      gl.viewport(0, 0, w, h);
      gl.clearColor(0.835, 0.82, 0.795, 1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.DEPTH_TEST);
      gl.useProgram(main.p);
      gl.uniformMatrix4fv(main.u.cam, false, cam);
      gl.uniformMatrix4fv(main.u.sun, false, sun);
      gl.uniform3fv(main.u.eye, eye);
      gl.uniform3fv(main.u.light, light);
      gl.uniform3fv(main.u.tint, tint);
      for (const [m, g] of [[model, 0], [floor, 1]]) {
        gl.uniform1f(main.u.ground, g);
        gl.bindVertexArray(m.vao);
        gl.drawArrays(gl.TRIANGLES, 0, m.n);
      }
    }
    function frame(now) {
      if (spinning && model.n && !busy) { turn += Math.min(50, now - last) * 0.00025; dirty = true; }
      last = now;
      if (dirty && canvas.clientWidth) { draw(); dirty = false; }
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);

    const held = new Map();
    let pinch = 0;
    canvas.onpointerdown = e => { canvas.setPointerCapture(e.pointerId); held.set(e.pointerId, [e.clientX, e.clientY]); spinning = false; pinch = 0; };
    canvas.onpointerup = canvas.onpointercancel = e => { held.delete(e.pointerId); pinch = 0; };
    const scale = k => { zoom = Math.max(0.35, Math.min(3, zoom * k)); dirty = true; };
    const orbit = (dx, dy) => { turn -= dx; tilt = Math.max(-0.05, Math.min(1.5, tilt + dy)); dirty = true; };
    canvas.onpointermove = e => {
      const p = held.get(e.pointerId);
      if (!p) return;
      held.set(e.pointerId, [e.clientX, e.clientY]);
      if (held.size > 1) {
        const [a, b] = [...held.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]);
        if (pinch) scale(pinch / d);
        pinch = d;
      } else orbit((e.clientX - p[0]) * 0.008, (e.clientY - p[1]) * 0.006);
    };
    canvas.addEventListener('wheel', e => { e.preventDefault(); scale(Math.exp(Math.max(-60, Math.min(60, e.deltaY)) * 0.002)); }, { passive: false });
    canvas.onkeydown = e => {
      const m = { ArrowLeft: [-0.1, 0], ArrowRight: [0.1, 0], ArrowUp: [0, 0.08], ArrowDown: [0, -0.08] }[e.key];
      if (m) { spinning = false; orbit(...m); e.preventDefault(); }
      else if (e.key === '+' || e.key === '=') scale(0.9);
      else if (e.key === '-') scale(1.1);
    };
    new ResizeObserver(() => { dirty = true; }).observe(canvas);
    return { load };
  })();

  py.ready.then(async () => {
    pieces = JSON.parse((await py.run({ code: DESCRIBE })).value);
    for (const p of pieces) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = p.title;
      b.dataset.name = p.name;
      b.onclick = () => { if (!busy) { seed = 0; choose(p.name); } };
      $('pieces').append(b);
    }
    seed = Math.max(0, Math.floor(+query.get('seed') || 0));
    if (query.get('detail')) $('detail').value = query.get('detail');
    setBusy(false);
    choose(query.get('piece') || 'orb');
  }, e => say('Python could not be started: ' + e.message, true));
})();
