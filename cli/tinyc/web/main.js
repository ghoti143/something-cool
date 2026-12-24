/* Mote in the browser: mote.wasm turns the text into an ELF file, and
 * mote-emu.wasm loads that file and runs it. Both are the project's own Rust
 * programs, started exactly as they would be from a shell. */
(function () {
  'use strict';
  const { $, wasi, save, quote, params } = Shell;
  const EXAMPLES = [
    ['mandelbrot', 'Mandelbrot set in colour', t => [t.cols, t.rows - 1]],
    ['ripples', 'Ripples, an animation', t => [240, 1, t.cols, t.rows - 1]],
    ['maze', 'A random maze', t => [1 + Math.random() * 9999 | 0, Math.min(38, (t.cols - 3) >> 1), Math.max(6, (t.rows - 4) >> 1)]],
    ['hello', 'Hello, world', () => []],
    ['hello_syscall', 'Hello, in one system call', () => []],
    ['primes', 'Primes below two million', () => []],
    ['queens', 'The n queens puzzle', () => []],
    ['sort', 'Sorting', () => []],
    ['fib', 'Fibonacci, recursively', () => []],
    ['fizzbuzz', 'FizzBuzz', () => []],
  ];
  const jobs = wasi();
  const term = new Term($('term'));
  let elf = null, run = 0;

  for (const [name, label] of EXAMPLES) $('example').add(new Option(label, name));

  const say = (text, bad = false, busy = false) => {
    $('status').textContent = text;
    $('status').className = 'status' + (bad ? ' bad' : '') + (busy ? ' busy' : '');
  };
  const args = () => (($('args').value.match(/"[^"]*"|\S+/g)) || []).map(a => a.replace(/^"|"$/g, ''));
  const time = ms => ms < 1 ? (ms * 1000).toFixed(0) + ' µs' : ms.toFixed(ms < 10 ? 2 : 0) + ' ms';

  async function go() {
    jobs.stop();
    const mine = ++run;
    const name = $('example').value, dumping = $('dump').getAttribute('aria-pressed') === 'true';
    const file = name + '.mote', argv = args();
    $('cmd').textContent = `mote ${file} -o ${name} && ./${quote([name, ...argv])}`;
    term.clear();
    elf = null;
    $('save').disabled = true;
    $('stop').disabled = false;
    $('facts').hidden = true;
    say('Compiling', false, true);
    try {
      let report = '', listing = '';
      const dec = new TextDecoder(), files = { [file]: $('source').value };
      const c = await jobs.run({
        wasm: 'mote.wasm', args: ['mote', '--time', file, '-o', name], files,
        onOutput(b, where) { if (where === 'err') report += dec.decode(b); },
      });
      if (mine !== run) return;
      if (c.code !== 0) {
        term.write(report.replace(/^error/m, '\x1b[1;31merror\x1b[0m'));
        say('It did not compile. The terminal shows where.', true);
        return;
      }
      elf = c.files[name];
      $('save').disabled = false;
      $('f-size').textContent = elf.length.toLocaleString('en') + ' bytes';
      const total = /total +([\d.]+) *(\S+)/.exec(report);
      $('f-time').textContent = total ? `${total[1]} ${total[2]}` : time(c.ms);
      if (dumping) {
        await jobs.run({ wasm: 'mote.wasm', args: ['mote', '--dump', file], files, onOutput(b, w) { if (w === 'out') listing += dec.decode(b); } });
        if (mine !== run) return;
        $('listing').textContent = listing;
      }
      say('Running', false, true);
      let err = '';
      const r = await jobs.run({
        wasm: 'mote-emu.wasm', args: ['mote-emu', '--stats', name, ...argv], files: { [name]: elf },
        onOutput(b, where) {
          if (mine !== run) return;
          if (where === 'out') term.write(b); else err += dec.decode(b);
        },
      });
      if (mine !== run) return;
      const stats = /(\d+) instructions in ([\d.]+) s, (\d+) million a second\n/.exec(err);
      const own = err.replace(/\d+ instructions in .*\n/, '');
      if (own) term.write('\x1b[31m' + own + '\x1b[0m');
      if (stats) {
        $('f-ops').textContent = Number(stats[1]).toLocaleString('en');
        // Too short a run says nothing about speed.
        $('f-speed').textContent = Number(stats[2]) > 0.02 ? stats[3] + ' million a second' : 'too quick to say';
      }
      $('f-exit').textContent = r.code;
      $('facts').hidden = false;
      say(`Done in ${time(r.ms)}.`);
    } catch (e) {
      if (mine === run) say(e.stopped ? 'Stopped.' : 'Something went wrong: ' + e.message, !e.stopped);
    } finally {
      if (mine === run) { $('stop').disabled = true; document.documentElement.dataset.done = run; }
    }
  }

  async function example(name) {
    const e = EXAMPLES.find(x => x[0] === name) || EXAMPLES[0];
    $('example').value = e[0];
    const r = await fetch('../examples/' + e[0] + '.mote');
    if (!r.ok) return say('Could not load that example.', true);
    $('source').value = await r.text();
    $('source').scrollTop = 0;
    $('args').value = params.get('args') && name === params.get('example') ? params.get('args') : e[2](term).join(' ');
    go();
  }

  $('example').onchange = () => example($('example').value);
  $('run').onclick = go;
  $('stop').onclick = () => jobs.stop();
  $('args').onkeydown = e => { if (e.key === 'Enter') go(); };
  $('save').onclick = () => elf && save($('example').value, elf);
  $('dump').onclick = () => {
    const on = $('dump').getAttribute('aria-pressed') !== 'true';
    $('dump').setAttribute('aria-pressed', on);
    $('listing').hidden = !on;
    $('term').hidden = on;
    if (on) go();
  };
  $('source').onkeydown = e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); go(); }
  };

  // Wait for the font, so the first picture fits the terminal exactly.
  Promise.race([document.fonts.load("14px 'JetBrains Mono'"), new Promise(r => setTimeout(r, 1500))])
    .catch(() => {}).then(() => { term.layout(); example(params.get('example') || 'mandelbrot'); });
})();
