/* What the browser versions of the command-line programs share: starting them
 * in workers, showing their output, and saving their files. */
(function () {
  'use strict';
  const here = new URL('.', document.currentScript.src);
  const decoder = () => new TextDecoder('utf-8', { fatal: false });
  const $ = id => document.getElementById(id);

  // One worker, one job at a time; starting or stopping a job ends the last one.
  class Jobs {
    constructor(make) { this.make = make; this.next = 1; this.jobs = new Map(); this.worker = null; }
    listen(w) {
      w.onmessage = ({ data }) => {
        const j = this.jobs.get(data.id);
        if (!j) return this.other && this.other(data);
        if (data.output) return j.onOutput && j.onOutput(data.output, data.where);
        this.jobs.delete(data.id);
        if (data.error !== undefined) j.reject(new Error(data.error)); else j.resolve(data);
      };
      w.onerror = e => {
        const err = new Error(e.message || 'the program could not be started');
        for (const j of this.jobs.values()) j.reject(err);
        this.jobs.clear();
        if (this.other) this.other({ failed: err.message });
      };
      return w;
    }
    run(job) {
      this.worker ||= this.listen(this.make());
      const { onOutput, ...send } = job;
      const id = this.next++;
      return new Promise((resolve, reject) => {
        this.jobs.set(id, { resolve, reject, onOutput });
        this.worker.postMessage({ id, ...send });
      });
    }
    stop() {
      if (!this.jobs.size) return;
      this.worker.terminate();
      this.worker = null;
      for (const j of this.jobs.values()) j.reject(Object.assign(new Error('stopped'), { stopped: true }));
      this.jobs.clear();
    }
  }

  /** A runner for WASI programs: wasi().run({ wasm, args, files, onOutput }). */
  function wasi() {
    const jobs = new Jobs(() => new Worker(new URL('worker.js', here)));
    const run = jobs.run.bind(jobs);
    jobs.run = job => run({ ...job, wasm: new URL(job.wasm, location.href).href });
    return jobs;
  }

  /** A Python program: python({ source, modules, main }, onProgress); await .ready. */
  function python(setup, onProgress = () => {}) {
    const jobs = new Jobs(() => new Worker(new URL('python.js', here), { type: 'module' }));
    jobs.ready = new Promise((resolve, reject) => {
      jobs.other = d => {
        if (d.progress) onProgress(d.progress);
        if (d.ready) resolve();
        if (d.failed) reject(new Error(d.failed));
      };
    });
    jobs.worker = jobs.listen(jobs.make());
    jobs.worker.postMessage({ setup: { ...setup, source: new URL(setup.source, location.href).href } });
    return jobs;
  }

  /** Append program output to a <pre>, as text. */
  function log(pre) {
    let dec = decoder();
    return {
      clear() { pre.textContent = ''; dec = decoder(); },
      write(bytes) {
        pre.textContent += dec.decode(bytes, { stream: true }).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
        pre.scrollTop = pre.scrollHeight;
      },
      line(s) { pre.textContent += s + '\n'; pre.scrollTop = pre.scrollHeight; },
    };
  }

  function save(name, data, type = 'application/octet-stream') {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([data], { type }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }

  const quote = args => args.map(a => /^[\w@%+=:,./-]+$/.test(a) ? a : `'${String(a).replace(/'/g, `'\\''`)}'`).join(' ');

  /** URL options, for links and screenshots. */
  const params = new URLSearchParams(location.search);

  // Opened from disk, a page may not start workers or load wasm. Say so.
  if (location.protocol === 'file:') {
    addEventListener('DOMContentLoaded', () => {
      const p = document.createElement('p');
      p.className = 'notice';
      p.textContent = 'This page needs a web server, because browsers do not let pages opened from disk load WebAssembly. Run npm start in the repository, or use the live site.';
      document.body.prepend(p);
    });
  }

  window.Shell = { $, wasi, python, log, save, quote, params, here };
})();
