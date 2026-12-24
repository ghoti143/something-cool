/* The plotter program in the browser. Python produces the SVG; this page reads
 * the strokes back out of it and draws them in the order the pen would. */
(function () {
  'use strict';
  const { $, python, save, quote, params, log } = Shell;
  const out = log($('log')), canvas = $('paper'), g = canvas.getContext('2d');
  const MODULES = ['__init__', 'cli', 'export', 'geom', 'hidden', 'noise', 'optimize', 'pipeline', 'pieces/__init__',
                   ...['ridgeline', 'flowform', 'orbs', 'moire', 'circuit', 'harmonograph'].map(p => 'pieces/' + p)];
  const PLAY = 24;                                 // seconds a whole drawing takes on screen
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let files = null, name = '', busy = true;
  let art = null, done = 0, playing = false, travel = false, last = 0;
  const ink = document.createElement('canvas'), ig = ink.getContext('2d');
  let inked = 0, inkedPart = 0;

  const say = (text, bad = false, work = false) => {
    $('status').textContent = text;
    $('status').className = 'status' + (bad ? ' bad' : '') + (work ? ' busy' : '');
  };
  const py = python({ source: '../src/', modules: MODULES.map(m => `plotter/${m}.py`), main: 'plotter.cli' }, t => say(t, false, true));

  function setBusy(on) {
    busy = on;
    for (const id of ['go', 'again']) $(id).disabled = on;
    for (const id of ['svg', 'gcode', 'hpgl', 'pause', 'progress']) $(id).disabled = on || !files;
  }

  async function make() {
    if (busy) return;
    setBusy(true);
    playing = false;
    const piece = $('piece').value, seed = String(Math.max(0, Math.floor(+$('seed').value || 0)));
    name = `${piece}-${seed}`;
    const argv = [piece, '--seed', seed, '--paper', 'a4', '-o', name + '.svg', '--gcode', name + '.gcode', '--hpgl', name + '.hpgl'];
    $('cmd').textContent = quote(['plot.py', ...argv]);
    out.clear();
    say('Working out the strokes', false, true);
    try {
      const want = ['svg', 'gcode', 'hpgl'].map(e => `${name}.${e}`);
      const r = await py.run({ argv, want, onOutput: b => out.write(b) });
      if (r.code !== 0) throw new Error('see the output below');
      files = r.files;
      art = read(new TextDecoder().decode(files[name + '.svg']));
      say(`${art.strokes.length.toLocaleString('en')} strokes, ${(art.total / 1000).toFixed(1)} metres of line, planned in ${(r.ms / 1000).toFixed(1)} s.`);
      restart(still ? 1 : 0);
      setPlaying(!still);
    } catch (e) {
      say('Something went wrong: ' + e.message, true);
    }
    setBusy(false);
    document.documentElement.dataset.done = Number(document.documentElement.dataset.done || 0) + 1;
  }

  // Strokes as flat [x, y, ...] in millimetres, with the pen-down distance at
  // which each one starts.
  function read(svg) {
    const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
    const box = doc.documentElement.getAttribute('viewBox').split(' ').map(Number);
    const strokes = [];
    let total = 0;
    for (const layer of doc.querySelectorAll('g')) {
      const colour = layer.getAttribute('stroke'), width = +layer.getAttribute('stroke-width');
      for (const line of layer.querySelectorAll('polyline')) {
        const p = Float32Array.from(line.getAttribute('points').split(/[ ,]+/).map(Number));
        let length = 0;
        for (let i = 2; i < p.length; i += 2) length += Math.hypot(p[i] - p[i - 2], p[i + 1] - p[i - 1]);
        strokes.push({ p, colour, width, start: total, length });
        total += length;
      }
    }
    return { box, strokes, total };
  }

  /** Match the canvas to the sheet, which some pieces turn upright. */
  function fit() {
    const [w, h] = art ? art.box.slice(2) : [297, 210];
    canvas.style.aspectRatio = `${w} / ${h}`;
    canvas.style.width = `min(100%, ${Math.round(80 * w / h)}vh)`;
    const px = Math.round(canvas.clientWidth * Math.min(devicePixelRatio || 1, 2.5));
    if (!px || (canvas.width === px && canvas.height === Math.round(px * h / w))) return false;
    canvas.width = px;
    canvas.height = Math.round(px * h / w);
    g.fillStyle = '#fdfcf8';
    g.fillRect(0, 0, canvas.width, canvas.height);
    return true;
  }

  function restart(at) {
    fit();
    inked = inkedPart = 0;
    ink.width = canvas.width; ink.height = canvas.height;
    const s = canvas.width / art.box[2];
    ig.setTransform(s, 0, 0, s, 0, 0);
    ig.lineCap = ig.lineJoin = 'round';
    ig.globalCompositeOperation = 'multiply';
    done = at * art.total;
    draw();
  }

  /** Lay down ink up to `done` millimetres; returns where the pen is. */
  function advance() {
    let pen = null;
    while (inked < art.strokes.length) {
      const s = art.strokes[inked], upto = done - s.start;
      if (upto <= 0) break;
      ig.strokeStyle = s.colour;
      ig.lineWidth = s.width;
      ig.beginPath();
      // Continue from the vertex before the last one drawn.
      let at = 0, i = 2;
      for (; i < s.p.length; i += 2) {
        const d = Math.hypot(s.p[i] - s.p[i - 2], s.p[i + 1] - s.p[i - 1]);
        if (at + d > inkedPart) break;
        at += d;
      }
      const point = (k, f) => [s.p[k - 2] + (s.p[k] - s.p[k - 2]) * f, s.p[k - 1] + (s.p[k + 1] - s.p[k - 1]) * f];
      let from = true;
      for (; i < s.p.length; i += 2) {
        const d = Math.hypot(s.p[i] - s.p[i - 2], s.p[i + 1] - s.p[i - 1]) || 1e-9;
        if (from) { ig.moveTo(...point(i, Math.max(0, (inkedPart - at) / d))); from = false; }
        const f = Math.min(1, (upto - at) / d);
        pen = point(i, f);
        ig.lineTo(...pen);
        at += d;
        if (f < 1) break;
      }
      ig.stroke();
      if (upto < s.length) { inkedPart = upto; break; }
      inked++;
      inkedPart = 0;
    }
    return pen;
  }

  function draw() {
    if (!art) return;
    const pen = advance(), s = canvas.width / art.box[2];
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.fillStyle = '#fdfcf8';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(ink, 0, 0);
    g.setTransform(s, 0, 0, s, 0, 0);
    if (travel) {
      g.strokeStyle = '#d2452bb0';
      g.lineWidth = 0.25;
      g.beginPath();
      for (let i = 1; i <= Math.min(inked, art.strokes.length - 1); i++) {
        const a = art.strokes[i - 1].p, b = art.strokes[i].p;
        g.moveTo(a[a.length - 2], a[a.length - 1]);
        g.lineTo(b[0], b[1]);
      }
      g.stroke();
    }
    if (pen && done < art.total) {
      g.fillStyle = art.strokes[Math.min(inked, art.strokes.length - 1)].colour;
      g.beginPath(); g.arc(pen[0], pen[1], 1.3, 0, 7); g.fill();
      g.strokeStyle = '#00000050'; g.lineWidth = 0.3;
      g.beginPath(); g.arc(pen[0], pen[1], 3, 0, 7); g.stroke();
    }
    $('progress').value = done / art.total;
    $('where').textContent = `Stroke ${Math.min(inked + 1, art.strokes.length).toLocaleString('en')} of ${art.strokes.length.toLocaleString('en')}`;
  }

  function setPlaying(on) {
    if (on && done >= art.total) restart(0);
    playing = on;
    last = performance.now();
    $('pause').textContent = on ? 'Pause' : 'Play';
  }
  function frame(now) {
    if (playing && art) {
      done = Math.min(art.total, done + art.total / PLAY * Math.min(0.1, (now - last) / 1000));
      last = now;
      draw();
      if (done >= art.total) setPlaying(false);
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  new ResizeObserver(() => { if (fit() && art) restart(done / art.total); }).observe(canvas);

  $('form').onsubmit = e => { e.preventDefault(); make(); };
  $('piece').onchange = make;
  $('again').onclick = () => { $('seed').value = Math.floor(Math.random() * 100000); make(); };
  $('pause').onclick = () => setPlaying(!playing);
  $('progress').oninput = () => { if (art) { setPlaying(false); restart(+$('progress').value); } };
  $('travel').onclick = () => { travel = !travel; $('travel').setAttribute('aria-pressed', travel); draw(); };
  const types = { svg: 'image/svg+xml', gcode: 'text/plain', hpgl: 'text/plain' };
  for (const e of Object.keys(types)) $(e).onclick = () => files && save(`${name}.${e}`, files[`${name}.${e}`], types[e]);

  for (const k of ['piece', 'seed']) if (params.get(k)) $(k).value = params.get(k);
  py.ready.then(() => { setBusy(false); make(); }, e => say('Python could not be started: ' + e.message, true));
})();
