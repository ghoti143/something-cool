/* Runs WASI command-line programs off the main thread.
 * in:  { id, wasm, args, files }
 * out: { id, output, where } while running, then { id, code, files, ms } or { id, error } */
importScripts('wasi.js');
const modules = new Map();
const load = url => {
  if (!modules.has(url)) {
    modules.set(url, fetch(url).then(r => {
      if (!r.ok) throw new Error(`could not load ${url} (${r.status})`);
      return r.arrayBuffer();
    }).then(b => WebAssembly.compile(b)));
  }
  return modules.get(url);
};
onmessage = async ({ data: { id, wasm, args, files } }) => {
  try {
    const module = await load(wasm);
    const t = performance.now();
    const r = await Wasi.run(module, { args, files, onOutput: (output, where) => postMessage({ id, output, where }) });
    // Hand back copies the page can own, without the untouched inputs.
    const made = {};
    for (const [name, data] of r.files) if (!(name in (files || {}))) made[name] = data.slice();
    postMessage({ id, code: r.code, files: made, ms: performance.now() - t }, Object.values(made).map(d => d.buffer));
  } catch (e) {
    postMessage({ id, error: String(e && e.message || e) });
  }
};
