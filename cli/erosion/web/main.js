/* Erosion in the browser: erosion.wasm is the command-line program; it writes
 * a PNG, and the page shows it. */
(function () {
  'use strict';
  const { $, wasi, save, quote, params, log } = Shell;
  const jobs = wasi(), out = log($('log')), img = $('map');
  let png = null, name = '', timer = 0, run = 0;

  const say = (text, bad = false, work = false) => {
    $('status').textContent = text;
    $('status').className = 'status' + (bad ? ' bad' : '') + (work ? ' busy' : '');
  };

  async function make() {
    jobs.stop();
    const mine = ++run;
    const seed = String(Math.max(0, Math.floor(+$('seed').value || 0))), view = $('view').value;
    name = `erosion-${seed}.png`;
    const args = ['erosion', '--seed', seed, '--size', $('size').value, '--style', $('style').value, '--erosion', $('erosion').value];
    if (view === 'oblique') args.push('--view', 'oblique');
    if (view === 'both') args.push('--before-after');
    args.push('-o', name);
    $('cmd').textContent = quote(args);
    $('save').disabled = true;
    out.clear();
    img.classList.add('old');
    const t0 = performance.now();
    const tick = () => say(`Raising mountains and running rivers: ${((performance.now() - t0) / 1000).toFixed(0)} s`, false, true);
    clearInterval(timer);
    tick();
    timer = setInterval(tick, 1000);
    try {
      // One thread: a page needs special server headers before it may share
      // memory between threads. The result does not depend on the count.
      const r = await jobs.run({ wasm: 'erosion.wasm', args: [...args, '--threads', '1'], onOutput: b => mine === run && out.write(b) });
      if (mine !== run) return;
      if (r.code !== 0) throw new Error('see the output below');
      png = r.files[name];
      const old = img.src;
      img.src = URL.createObjectURL(new Blob([png], { type: 'image/png' }));
      if (old) URL.revokeObjectURL(old);
      await img.decode();
      img.alt = `Shaded-relief map of the island grown from seed ${seed}`;
      img.hidden = false;
      img.classList.remove('old');
      $('save').disabled = false;
      say(`Island ${seed}, made in ${(r.ms / 1000).toFixed(1)} s.`);
    } catch (e) {
      if (mine === run && !e.stopped) say('Something went wrong: ' + e.message, true);
    } finally {
      if (mine === run) { clearInterval(timer); document.documentElement.dataset.done = run; }
    }
  }
  $('form').onsubmit = e => { e.preventDefault(); make(); };
  $('again').onclick = () => { $('seed').value = Math.floor(Math.random() * 100000); make(); };
  $('save').onclick = () => png && save(name, png, 'image/png');
  for (const k of ['seed', 'style', 'view', 'size', 'erosion']) if (params.get(k)) $(k).value = params.get(k);
  make();
})();
