// The Python programs in the committed copy of Pyodide, as the pages run them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadPyodide } from '../vendor/pyodide/pyodide.mjs';

const at = p => fileURLToPath(new URL(p, import.meta.url));
const py = await loadPyodide({ indexURL: at('../vendor/pyodide/') });
await py.loadPackage('numpy', { messageCallback() {} });
let printed = '';
const dec = new TextDecoder();
for (const set of ['setStdout', 'setStderr']) py[set]({ write(b) { printed += dec.decode(b); return b.length; } });
py.FS.mkdirTree('/work');
py.FS.chdir('/work');

function install(name) {
  // Only the modules the page lists, so a forgotten one fails here too.
  const page = readFileSync(at(`../../cli/${name}/web/main.js`), 'utf8');
  const copy = dir => {
    py.FS.mkdirTree(`/app/${dir}`);
    for (const f of readdirSync(at(`../../cli/${name}/src/${dir}`))) {
      if (f === '__pycache__') continue;
      const p = `${dir}/${f}`, full = at(`../../cli/${name}/src/${p}`);
      if (statSync(full).isDirectory()) copy(p);
      else if (page.includes(`'${f.replace('.py', '')}'`) || page.includes(`'${dir.split('/').pop()}/${f.replace('.py', '')}'`)) {
        py.FS.writeFile(`/app/${p}`, readFileSync(full));
      }
    }
  };
  copy(name);
  py.runPython(`import sys\nif '/app' not in sys.path: sys.path.insert(0, '/app')\nfrom ${name}.cli import main as ${name}_main`);
  return (...argv) => {
    printed = '';
    py.globals.set('argv', py.toPy(argv));
    return py.runPython(`
def go():
    try: return int(${name}_main(argv) or 0)
    except SystemExit as e: return e.code if isinstance(e.code, int) else int(bool(e.code))
go()`);
  };
}

test('Modem: bytes survive a noisy, echoing room, and noise alone is refused', () => {
  const modem = install('modem');
  const data = Uint8Array.from({ length: 300 }, (_, i) => (i * 73) & 255);
  py.FS.writeFile('in', data);
  assert.equal(modem('send', 'in', '-o', 'a.wav'), 0, printed);
  assert.equal(modem('channel', 'a.wav', '-o', 'b.wav', '--snr', '10dB', '--echo', '--drift', '60ppm', '--offset', '0.4s'), 0, printed);
  assert.equal(modem('receive', 'b.wav', '-o', 'out'), 0, printed);
  assert.deepEqual(py.FS.readFile('out'), data);
  assert.equal(modem('channel', 'a.wav', '-o', 'c.wav', '--snr', '-40dB'), 0, printed);
  assert.equal(modem('receive', 'c.wav', '-o', 'out2'), 1);
});

test('Sculpt: the STL is watertight', () => {
  const sculpt = install('sculpt');
  assert.equal(sculpt('make', 'knot', '-o', 'k.stl'), 0, printed);
  assert.match(printed, /watertight, manifold, normals out/);
  const stl = py.FS.readFile('k.stl');
  assert.equal(new DataView(stl.buffer, stl.byteOffset).getUint32(80, true) * 50 + 84, stl.length);
});

test('Plotter: every piece on the page draws, and stays on the paper', () => {
  const plotter = install('plotter');
  const page = readFileSync(at('../../cli/plotter/web/index.html'), 'utf8');
  const names = [...page.matchAll(/<option value="(\w+)"/g)].map(m => m[1]);
  assert.equal(names.length, 6);
  for (const n of names) {
    assert.equal(plotter(n, '--seed', '4', '-o', 'a.svg', '--gcode', 'a.gcode', '--hpgl', 'a.hpgl', '--paper', 'a4'), 0, printed);
    const svg = py.FS.readFile('a.svg', { encoding: 'utf8' });
    const [w, h] = /viewBox="0 0 (\d+) (\d+)"/.exec(svg).slice(1).map(Number);
    assert.equal(w * h, 297 * 210, n);
    const strokes = [...svg.matchAll(/points="([^"]+)"/g)];
    assert.ok(strokes.length > 0, n);
    for (const [, s] of strokes) for (const xy of s.split(' ')) {
      const [x, y] = xy.split(',').map(Number);
      assert.ok(x >= 0 && x <= w && y >= 0 && y <= h, `${n}: ${xy}`);
    }
  }
});
