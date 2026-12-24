(function () {
  'use strict';
  const { Wave, Chime } = window;
  const $ = id => document.getElementById(id);
  const query = new URLSearchParams(location.search);        // see README, "URL options"
  const num = (k, d) => (query.has(k) && isFinite(+query.get(k)) ? +query.get(k) : d);
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const mix = (a, b, t) => a + (b - a) * t;
  const TAU = Math.PI * 2, DEG = Math.PI / 180;
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;

  // ---------------------------------------------------------------- settings

  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('pendulum-wave') || '{}') || {}; } catch (e) { /* private mode */ }
  const remember = () => {
    try { localStorage.setItem('pendulum-wave', JSON.stringify({ n: N, cycle: T, scale: scale.id })); } catch (e) { /* fine */ }
  };

  let N = clamp(Math.round(num('n', +saved.n || 16)), 4, 24);            // pendulums
  let T = clamp(num('cycle', +saved.cycle || 60), 5, 3600);              // seconds per cycle
  let scale = Wave.scaleById(query.get('scale') || saved.scale);
  let ns = [], hz = [];                                                   // swings per cycle and pitch of each
  function retune() {
    ns = Wave.swings(T, N);
    hz = ns.map((_, k) => Wave.frequency(scale, k));
  }
  retune();

  // ---------------------------------------------------------------- the clock

  /*
   * x is the position in the cycle (0 = unison, 1 = the next one). It is never advanced frame
   * by frame: it is read off the wall clock from an anchor (x0 at time t0), and the anchor only
   * moves when you pause, jump or change the cycle length.
   */
  let playing = !query.has('paused') && !(calm && !query.has('at'));
  let holds = 0;                                             // drags in progress: time stands still
  let x0 = Wave.frac(num('at', calm ? 1 / N : 0.045)), t0 = performance.now();
  const running = () => playing && !holds;
  const xAt = t => (running() ? x0 + (t - t0) / (1000 * T) : x0);
  const timeOf = x => t0 + (x - x0) * 1000 * T;             // when x happens, on the page's clock
  function anchor(x) {
    const now = performance.now();
    x0 = x === undefined ? xAt(now) : x;
    t0 = now;
    resetSchedule();
  }

  // ---------------------------------------------------------------- sound

  /*
   * A look-ahead scheduler. A timer wakes every 25 ms, asks the maths which strikes fall in the
   * next slice of the cycle, and hands each to the audio clock with its exact start time. The
   * slices are consecutive half-open windows, so no strike is missed or played twice, and a
   * late timer costs nothing as long as it is not later than the look-ahead.
   */
  const AHEAD = 0.2;                 // seconds; hidden tabs only get a timer once a second, so they look further
  let chime = null, soundOn = false, xDone = x0;
  function resetSchedule() {
    if (chime) chime.flush();
    xDone = x0;
  }
  function schedule() {
    if (!soundOn || !running() || chime.ctx.state !== 'running') return;
    chime.sync();
    const now = performance.now();
    const until = xAt(now + 1000 * ((document.hidden ? 1.6 : AHEAD) + chime.lag()));
    const from = Math.max(xDone, xAt(now - 30));             // after a stall, skip rather than play a burst
    const level = 0.5 / Math.sqrt(N);
    for (let k = 0; k < N; k++) {
      for (const x of Wave.strikesBetween(ns[k], from, until)) {
        chime.play(hz[k], chime.timeAt(timeOf(x)), mix(-0.7, 0.7, k / (N - 1)), level);
      }
    }
    xDone = Math.max(xDone, until);
    document.documentElement.dataset.notes = chime.scheduled;
  }
  setInterval(schedule, 25);

  function setSound(on) {
    if (on && !chime) chime = Chime.create();
    if (!chime) { $('sound').textContent = 'No sound here'; $('sound').disabled = true; return; }
    soundOn = on;
    $('sound').setAttribute('aria-pressed', on);
    $('sound').textContent = on ? 'Sound on' : 'Turn sound on';
    chime.setOn(on).then(() => { anchor(); if (!on) setTimeout(() => !soundOn && chime.ctx.suspend(), 3000); });
  }

  // ---------------------------------------------------------------- layout

  const paper = $('paper'), view = $('view'), stage = $('stage');
  const bg = paper.getContext('2d'), ctx = view.getContext('2d');
  const INK = '#211d18';

  // Sharpness and trail detail step down if the device can't hold the frame rate.
  const LEVELS = [{ dpr: 3, trail: 36 }, { dpr: 2, trail: 24 }, { dpr: 1.5, trail: 14 }, { dpr: 1, trail: 8 }];
  let level = 0, dpr = 1, W = 0, H = 0, dirty = true;
  const fan = { px: 0, py: 0, R: 0, r0: 0, half: 0, bead: 0, gap: 0, r: [] };

  // Low notes are indigo, high notes ochre, by way of plum and vermilion: pigments, not neon.
  const STOPS = [[31, 59, 99], [122, 53, 88], [207, 69, 38], [224, 160, 48]];
  let rgb = [];
  function pigment(t) {
    const s = clamp(t, 0, 1) * (STOPS.length - 1), i = Math.min(STOPS.length - 2, Math.floor(s));
    return STOPS[i].map((c, j) => Math.round(mix(c, STOPS[i + 1][j], s - i)));
  }
  const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;

  new ResizeObserver(() => { dirty = true; }).observe(stage);
  addEventListener('resize', () => { dirty = true; });

  function layout() {
    dirty = false;
    dpr = query.has('dpr') ? clamp(num('dpr', 1), 0.5, 4) : Math.min(window.devicePixelRatio || 1, LEVELS[level].dpr);
    W = view.clientWidth; H = view.clientHeight;
    for (const c of [paper, view]) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }

    // The fan hangs from the top middle of the stage and is as wide as the stage allows.
    const s = stage.getBoundingClientRect();
    const top = 30, bottom = 46, side = 40;
    const tall = Math.max(60, s.height - top - bottom), wide = Math.max(40, s.width / 2 - side);
    fan.half = Math.asin(clamp(wide / tall, Math.sin(14 * DEG), Math.sin(44 * DEG)));
    fan.R = Math.min(tall, wide / Math.sin(fan.half));
    fan.px = s.left + s.width / 2;
    fan.py = s.top + top + (tall - fan.R) * 0.4;
    fan.r0 = fan.R * 0.36;
    fan.gap = (fan.R - fan.r0) / (N - 1);
    fan.bead = clamp(fan.gap * 0.46, 2.5, 15);
    // Drawn evenly spaced. Real lengths would go as 1/frequency², which crowds the short ones.
    fan.r = ns.map((_, k) => fan.R - fan.gap * k);
    rgb = ns.map((_, k) => pigment(k / (N - 1)));
    drawPaper();
  }

  /** Everything that does not move, drawn once: paper, grain, and the engraved instrument. */
  function drawPaper() {
    const { px, py, R, half } = fan;
    bg.setTransform(dpr, 0, 0, dpr, 0, 0);
    bg.fillStyle = '#efe6d3';
    bg.fillRect(0, 0, W, H);
    const glow = bg.createRadialGradient(px, py + R * 0.55, R * 0.1, px, py + R * 0.55, Math.max(W, H) * 0.8);
    glow.addColorStop(0, '#f4ecdb'); glow.addColorStop(0.45, '#ede3ce'); glow.addColorStop(1, '#d3c4a4');
    bg.fillStyle = glow;
    bg.fillRect(0, 0, W, H);

    // Paper grain: one small tile of noise, repeated.
    const tile = document.createElement('canvas');
    tile.width = tile.height = 128;
    const tc = tile.getContext('2d'), img = tc.createImageData(128, 128);
    let seed = 7;
    for (let i = 0; i < img.data.length; i += 4) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const v = seed >>> 24;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = v > 128 ? 255 : 60;
      img.data[i + 3] = Math.abs(v - 128) * 0.085;
    }
    tc.putImageData(img, 0, 0);
    bg.setTransform(1, 0, 0, 1, 0, 0);
    bg.fillStyle = bg.createPattern(tile, 'repeat');
    bg.fillRect(0, 0, paper.width, paper.height);
    bg.setTransform(dpr, 0, 0, dpr, 0, 0);

    const at = (r, a) => [px + r * Math.sin(a), py + r * Math.cos(a)];
    const line = (a, b) => { bg.moveTo(...a); bg.lineTo(...b); };
    bg.strokeStyle = INK;
    bg.lineCap = 'round';

    // A lighter plate behind the fan, like the face of an instrument.
    const rim = R + fan.bead + 12;
    bg.fillStyle = '#fffaf0';
    bg.globalAlpha = 0.42;
    bg.beginPath();
    bg.moveTo(px, py);
    bg.arc(px, py, rim, Math.PI / 2 - half, Math.PI / 2 + half);
    bg.fill();

    // The path of each pendulum.
    bg.globalAlpha = 0.17; bg.lineWidth = 1;
    bg.beginPath();
    for (const r of fan.r) { bg.moveTo(...at(r, half)); bg.arc(px, py, r, Math.PI / 2 - half, Math.PI / 2 + half); }
    bg.stroke();

    // A protractor under the longest one: a tick every 2 degrees, longer every 10.
    bg.globalAlpha = 0.55;
    bg.beginPath();
    bg.arc(px, py, rim, Math.PI / 2 - half, Math.PI / 2 + half);
    for (let d = -Math.floor(half / DEG / 2) * 2; d * DEG <= half; d += 2) {
      line(at(rim, d * DEG), at(rim + (d % 10 === 0 ? 10 : 5), d * DEG));
    }
    bg.stroke();

    // Plumb line, and the two ends of the swing.
    bg.globalAlpha = 0.3;
    bg.setLineDash([2, 5]);
    bg.beginPath();
    line(at(fan.r0 * 0.5, 0), at(rim, 0));
    bg.stroke();
    bg.setLineDash([]);
    bg.globalAlpha = 0.16;
    bg.beginPath();
    line(at(fan.r0 * 0.5, -half), at(rim, -half));
    line(at(fan.r0 * 0.5, half), at(rim, half));
    bg.stroke();

    // The beam they hang from.
    bg.globalAlpha = 1;
    bg.lineWidth = 3;
    bg.beginPath();
    line([px - 34, py], [px + 34, py]);
    bg.stroke();
    bg.fillStyle = '#b08a3c';
    bg.beginPath(); bg.arc(px, py, 6, 0, TAU); bg.fill();
    bg.lineWidth = 1.2; bg.stroke();
  }

  // ---------------------------------------------------------------- drawing

  const TRAIL = 0.42;                // seconds of motion smeared behind each bob
  const RING = 0.75;                 // seconds a strike's ripple lasts

  function draw(x) {
    const { px, py, half, bead } = fan;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.lineCap = 'round';

    const sinH = Math.sin(half), cosH = Math.cos(half);
    const steps = LEVELS[level].trail, dx = TRAIL / steps / T;
    const angle = new Float64Array(N), age = new Float64Array(N);
    for (let k = 0; k < N; k++) {
      angle[k] = half * Wave.displacement(ns[k], x);
      age[k] = Wave.sinceStrike(ns[k], x) * T;               // seconds since it touched the rail
    }

    // Strings, in one stroke.
    ctx.strokeStyle = INK; ctx.globalAlpha = 0.32; ctx.lineWidth = 0.8;
    ctx.beginPath();
    for (let k = 0; k < N; k++) {
      ctx.moveTo(px, py);
      ctx.lineTo(px + fan.r[k] * Math.sin(angle[k]), py + fan.r[k] * Math.cos(angle[k]));
    }
    ctx.stroke();

    for (let k = 0; k < N; k++) {
      const r = fan.r[k], n = ns[k], c = rgb[k];
      const flash = age[k] < 1.5 ? Math.exp(-age[k] / 0.2) : 0;

      // The bar it strikes, just outside the end of its swing. It kicks outward when hit.
      const off = bead + 5 + 4 * flash, bx = px + r * sinH + off * cosH, by = py + r * cosH - off * sinH;
      const len = Math.max(3, fan.gap * 0.3);
      ctx.globalAlpha = 0.3 + 0.7 * flash;
      ctx.strokeStyle = rgba(c, 1);
      ctx.lineWidth = 2.5 + 1.5 * flash;
      ctx.beginPath();
      ctx.moveTo(bx - len * sinH, by - len * cosH);
      ctx.lineTo(bx + len * sinH, by + len * cosH);
      ctx.stroke();

      // The strike itself: a bloom of pigment and a ripple spreading from the point of contact.
      if (age[k] < RING) {
        const cx = px + r * sinH, cy = py + r * cosH, t = age[k] / RING;
        const bloom = ctx.createRadialGradient(cx, cy, 0, cx, cy, bead * 2 + 38 * Math.sqrt(t));
        bloom.addColorStop(0, rgba(c, 0.5 * (1 - t) ** 2));
        bloom.addColorStop(1, rgba(c, 0));
        ctx.globalAlpha = 1;
        ctx.fillStyle = bloom;
        ctx.beginPath(); ctx.arc(cx, cy, bead * 2 + 38 * Math.sqrt(t), 0, TAU); ctx.fill();
        ctx.globalAlpha = 0.7 * (1 - t) ** 1.5;
        ctx.lineWidth = 1.4;
        ctx.beginPath(); ctx.arc(cx, cy, bead + 4 + 46 * Math.sqrt(t), 0, TAU); ctx.stroke();
      }

      // The trail: where the bob was over the last 0.4 seconds, fading and thinning.
      // Each piece is worked out from the time, like the bob itself, so it survives pausing.
      let a1 = angle[k];
      ctx.lineCap = 'butt';                                  // pieces meet edge to edge, so no beading
      for (let j = 1; j <= steps; j++) {
        const a0 = half * Wave.displacement(n, x - j * dx), f = 1 - (j - 0.5) / steps;
        ctx.globalAlpha = 0.55 * f * f;
        ctx.lineWidth = Math.max(1, 1.6 * bead * (0.2 + 0.8 * f));
        ctx.beginPath();
        ctx.arc(px, py, r, Math.PI / 2 - a1, Math.PI / 2 - a0, a0 > a1);
        ctx.stroke();
        a1 = a0;
      }
      ctx.lineCap = 'round';

      // The bob.
      const x1 = px + r * Math.sin(angle[k]), y1 = py + r * Math.cos(angle[k]), size = bead * (1 + 0.45 * flash);
      ctx.globalAlpha = 1;
      ctx.fillStyle = rgba(c, 1);
      ctx.beginPath(); ctx.arc(x1, y1, size, 0, TAU); ctx.fill();
      ctx.strokeStyle = INK; ctx.globalAlpha = 0.55; ctx.lineWidth = 0.9;
      ctx.stroke();
      ctx.globalAlpha = 0.35 + 0.6 * flash;
      ctx.fillStyle = '#fff6df';
      ctx.beginPath(); ctx.arc(x1 - size * 0.28, y1 - size * 0.3, size * (0.26 + 0.3 * flash), 0, TAU); ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  // ---------------------------------------------------------------- readouts and the ring

  const NAMES = ['', 'Unison', 'Two groups', 'Three groups', 'Four groups'];
  const shown = {};
  const put = (id, text) => { if (shown[id] !== text) { shown[id] = text; $(id).textContent = text; } };

  $('ticks').innerHTML = Wave.moments(6).map(m => {
    const a = m.x * TAU, r1 = 42 + (m.q === 1 ? -7 : 3.5), r2 = 42 + (m.q <= 4 ? 9 - m.q : 4.5);
    const p = r => `${(50 + r * Math.sin(a)).toFixed(2)}" y1="${(50 - r * Math.cos(a)).toFixed(2)}`;
    return `<line x1="${p(r1)}" x2="${p(r2).replace('y1', 'y2')}"/>`;
  }).join('');

  function hud(x) {
    const f = Wave.frac(x), left = Wave.untilUnison(x, T);
    put('unison', Wave.clock(left));
    const before = Wave.neighbour(x, 4, -1, -1e-9), after = Wave.neighbour(x, 4, 1);
    put('next', (x - before.x) * T < 0.7 ? NAMES[before.q] + ' now' : `${NAMES[after.q]} in ${Wave.clock((after.x - x) * T)}`);
    const pos = Math.round(f * 1000) / 1000;
    if (shown.pos !== pos) {
      shown.pos = pos;
      $('done').setAttribute('stroke-dasharray', `${pos} 1`);
      $('hand').setAttribute('transform', `rotate(${pos * 360} 50 50)`);
      $('ring').setAttribute('aria-valuenow', Math.round(pos * 100));
      $('ring').setAttribute('aria-valuetext', `${Wave.clock(left)} until unison`);
    }
  }

  function labels() {
    put('countOut', String(N));
    put('cycleOut', T + ' s');
    put('swings', `${ns[0]} to ${ns[N - 1]}`);
    const m = n => Wave.pendulumLength(n / T);
    const fmt = v => (v >= 10 ? v.toFixed(0) : v.toFixed(2));
    put('lengths', `${fmt(m(ns[N - 1]))} to ${fmt(m(ns[0]))} m`);
  }

  // ---------------------------------------------------------------- controls

  function setPlaying(on) {
    anchor();                                                // freeze x at this instant, then change state
    playing = on;
    anchor();
    $('pause').setAttribute('aria-pressed', !on);
    $('pause').textContent = on ? 'Pause' : 'Play';
  }

  /** Go to a moment. If things are moving, arrive a beat early so you see it come together. */
  function jump(target) {
    const lead = running() ? Math.min(1.5 / T, 0.02) : 0;
    anchor(Wave.frac(target - lead + 1));
  }
  function step(dir) {
    const lead = running() ? Math.min(1.5 / T, 0.02) : 0, x = xAt(performance.now());
    jump(Wave.neighbour(dir > 0 ? x + lead : x, 4, dir, dir > 0 ? 1e-6 : 1e-6).x);
  }

  const JUMPS = [['Unison', () => 1], ['One wave', () => 1 / N], ['Two groups', () => 1 / 2], ['Three', () => 1 / 3], ['Four', () => 1 / 4]];
  for (const [name, where] of JUMPS) {
    const b = document.createElement('button');
    b.textContent = name;
    b.addEventListener('click', () => jump(where()));
    $('jumps').append(b);
  }

  for (const s of Wave.scales) $('scale').append(new Option(s.name, s.id));
  $('scale').value = scale.id;
  $('count').value = N;
  $('cycle').value = T;

  function change(fn) {
    const x = xAt(performance.now());                        // keep our place in the cycle
    fn();
    retune();
    anchor(x);
    dirty = true;
    labels();
    remember();
  }
  $('count').addEventListener('input', e => change(() => { N = +e.target.value; }));
  $('cycle').addEventListener('input', e => change(() => { T = +e.target.value; }));
  $('scale').addEventListener('change', e => change(() => { scale = Wave.scaleById(e.target.value); }));
  $('sound').addEventListener('click', () => setSound(!soundOn));
  $('pause').addEventListener('click', () => setPlaying(!playing));

  // Dragging: on the ring, the angle is the position in the cycle; across the pendulums,
  // 50 px is one second. Either way time stands still under your finger.
  function drag(el, move) {
    let id = null, last = null;
    el.addEventListener('pointerdown', e => {
      if (id !== null || (e.pointerType === 'mouse' && e.button)) return;
      id = e.pointerId; last = e;
      el.setPointerCapture(id);
      anchor(); holds++; anchor();
      move(e, e);
    });
    el.addEventListener('pointermove', e => { if (e.pointerId === id) { move(e, last); last = e; } });
    const end = e => { if (e.pointerId === id) { id = null; anchor(); holds--; anchor(); } };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }
  drag($('ring'), e => {
    const b = $('ring').getBoundingClientRect();
    anchor(Wave.frac(Math.atan2(e.clientX - b.left - b.width / 2, -(e.clientY - b.top - b.height / 2)) / TAU + 1));
  });
  drag(stage, (e, last) => anchor(Wave.frac(x0 + (e.clientX - last.clientX) / 50 / T + 1)));
  $('ring').addEventListener('keydown', e => {
    const d = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: 10, PageDown: -10 }[e.key];
    if (!d) return;
    e.preventDefault(); e.stopPropagation();
    anchor(Wave.frac(xAt(performance.now()) + d / 100 + 1));
  });

  addEventListener('keydown', e => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = e.target.tagName, typing = tag === 'INPUT' || tag === 'SELECT';
    if (e.key === ' ' && tag !== 'BUTTON' && !typing) { e.preventDefault(); setPlaying(!playing); }
    else if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && !typing) { e.preventDefault(); step(e.key === 'ArrowRight' ? 1 : -1); }
    else if (e.key === 's' || e.key === 'S' || e.key === 'm' || e.key === 'M') setSound(!soundOn);
    else if (e.key === 'h' || e.key === 'H') { document.body.classList.toggle('bare'); dirty = true; }
    else if (e.key === 'f' || e.key === 'F') {
      if (document.fullscreenElement) document.exitFullscreen();
      else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen().catch(() => {});
    }
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) schedule(); });

  // ---------------------------------------------------------------- frames

  if (query.has('bare')) document.body.classList.add('bare');
  $('pause').setAttribute('aria-pressed', !playing);
  $('pause').textContent = playing ? 'Pause' : 'Play';
  labels();

  let frames = 0, lastFrame = 0, slow = 0, counted = 0, drawn = NaN;
  function tune(now) {
    const dt = now - lastFrame;
    lastFrame = now;
    if (dt > 250 || query.has('dpr')) return;                // a hidden tab is not a slow device
    slow += dt; counted++;
    if (counted < 90) return;
    if (slow / counted > 21 && level < LEVELS.length - 1) { level++; dirty = true; }
    slow = counted = 0;
  }
  function frame(now) {
    tune(now);
    const x = xAt(now);
    if (dirty || x !== drawn) {                              // paused and untouched: nothing to redraw
      if (dirty) layout();
      draw(x);
      hud(x);
      drawn = x;
    }
    document.documentElement.dataset.frames = ++frames;
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
