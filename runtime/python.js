/* Runs the Python command-line programs, unmodified, in CPython compiled to
 * WebAssembly (Pyodide). A module worker.
 * in:  { setup: { source, modules, main } } once, then { id, argv, files, want, code }
 * out: { ready } or { failed }, { id, output, where }, { id, code, files, ms, value } or { id, error }
 *
 * `code`, if given, is Python run instead of the program's main(); its last
 * expression comes back as `value`. */
import { loadPyodide } from './vendor/pyodide/pyodide.mjs';

let py, current = 0, main;
const encoder = new TextEncoder();
const say = where => ({ write(bytes) { postMessage({ id: current, output: bytes.slice(), where }); return bytes.length; } });

async function setup({ source, modules, main: name }) {
  postMessage({ progress: 'Loading Python' });
  const [p, texts] = await Promise.all([
    loadPyodide({ indexURL: new URL('./vendor/pyodide/', import.meta.url).href }),
    Promise.all(modules.map(async m => {
      const r = await fetch(new URL(m, source));
      if (!r.ok) throw new Error(`could not load ${m} (${r.status})`);
      return [m, new Uint8Array(await r.arrayBuffer())];
    })),
  ]);
  py = p;
  py.setStdout(say('out'));
  py.setStderr(say('err'));
  postMessage({ progress: 'Loading numpy' });
  await py.loadPackage('numpy', { messageCallback() {}, errorCallback(m) { console.warn(m); } });
  for (const [m, data] of texts) {
    const path = '/app/' + m;
    py.FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
    py.FS.writeFile(path, data);
  }
  py.FS.mkdirTree('/work');
  py.FS.chdir('/work');
  main = name;
  postMessage({ progress: 'Starting the program' });
  py.runPython(`import sys; sys.path.insert(0, '/app'); from ${name} import main as _main
def _run(argv):
    try:
        return int(_main(list(argv)) or 0)
    except SystemExit as e:
        if isinstance(e.code, str):
            print(e.code, file=sys.stderr)
            return 1
        return int(e.code or 0)
    finally:
        sys.stdout.flush(); sys.stderr.flush()`);
  postMessage({ ready: true });
}

let queue = Promise.resolve();
onmessage = ({ data }) => {
  queue = queue.then(async () => {
    if (data.setup) {
      try { await setup(data.setup); } catch (e) { postMessage({ failed: String(e && e.message || e) }); }
      return;
    }
    const { id, argv, files = {}, want = [], code } = data;
    if (!py) return;
    current = id;
    try {
      for (const [n, d] of Object.entries(files)) py.FS.writeFile('/work/' + n, typeof d === 'string' ? encoder.encode(d) : d);
      const t = performance.now();
      let status = 0, value;
      if (code) value = py.runPython(code);
      else status = py.globals.get('_run')(argv);
      const ms = performance.now() - t, made = {};
      for (const n of want) if (py.FS.analyzePath('/work/' + n).exists) made[n] = py.FS.readFile('/work/' + n);
      postMessage({ id, code: status, files: made, ms, value }, Object.values(made).map(d => d.buffer));
    } catch (e) {
      // The last line of a traceback is the part a reader can use.
      postMessage({ id, error: String(e && e.message || e).trim().split('\n').pop() });
    }
  });
};
