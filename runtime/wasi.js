/* Enough of WASI (the system interface of WebAssembly programs) to run an
 * ordinary command-line program in a browser: arguments, standard output, a
 * clock, and files that live in a Map.
 *
 *   const r = await Wasi.run(module, { args: ['score', '--seed', '7'], files, onOutput });
 *   r.code            exit status
 *   r.files.get('score.wav')   a file the program wrote (Uint8Array)
 *
 * Loaded by worker.js in the browser and by the tests in Node. */
(function (root) {
  'use strict';
  const OK = 0, BADF = 8, EXIST = 20, INVAL = 28, NOENT = 44, NOSYS = 52, SPIPE = 70;
  const ROOT = 3;                           // the one pre-opened directory, "/"

  class Exit { constructor(code) { this.code = code; } }

  // Paths are flat: "./out/a.png", "/out/a.png" and "out/a.png" are one file.
  const tidy = path => path.split('/').filter(p => p && p !== '.').join('/');

  function imports(opts, state) {
    const { args = [], onOutput = () => {} } = opts;
    const files = state.files;
    const enc = new TextEncoder(), dec = new TextDecoder();
    const fds = new Map([[0, 'in'], [1, 'out'], [2, 'err'], [ROOT, 'dir']]);
    let nextFd = ROOT + 1;
    let view = null, bytes = null;
    // Memory can move whenever it grows, so refresh the views when it has.
    const mem = () => {
      const buf = state.instance.exports.memory.buffer;
      if (!view || view.buffer !== buf) { view = new DataView(buf); bytes = new Uint8Array(buf); }
      return view;
    };
    const str = (p, n) => { mem(); return dec.decode(bytes.slice(p, p + n)); };
    const strings = list => {
      const enced = list.map(a => enc.encode(a + '\0'));
      return {
        sizes(count, size) {
          mem().setUint32(count, enced.length, true);
          view.setUint32(size, enced.reduce((n, e) => n + e.length, 0), true);
          return OK;
        },
        get(ptrs, buf) {
          mem();
          for (const e of enced) {
            view.setUint32(ptrs, buf, true);
            bytes.set(e, buf);
            ptrs += 4; buf += e.length;
          }
          return OK;
        },
      };
    };
    const argv = strings(args), env = strings([]);
    const now = () => BigInt(Math.round((performance.timeOrigin + performance.now()) * 1e6));

    // An open file grows by doubling; `size` is how much of `data` counts.
    const grow = (f, need) => {
      if (need <= f.data.length) return;
      const d = new Uint8Array(Math.max(need, f.data.length * 2, 4096));
      d.set(f.data.subarray(0, f.size));
      f.data = d;
    };
    const eachVec = (iovs, n, fn) => {
      mem();
      let total = 0;
      for (let i = 0; i < n; i++) {
        const p = view.getUint32(iovs + i * 8, true), len = view.getUint32(iovs + i * 8 + 4, true);
        const done = fn(p, len);
        total += done;
        if (done < len) break;
      }
      return total;
    };
    const filestat = (ptr, type, size) => {
      mem();
      bytes.fill(0, ptr, ptr + 64);
      view.setUint8(ptr + 16, type);
      view.setBigUint64(ptr + 24, 1n, true);
      view.setBigUint64(ptr + 32, BigInt(size), true);
      return OK;
    };
    const seekTo = (f, off, whence, out) => {
      const base = whence === 0 ? 0 : whence === 1 ? f.pos : f.file.size;
      const pos = base + Number(off);
      if (pos < 0) return INVAL;
      f.pos = pos;
      mem().setBigUint64(out, BigInt(pos), true);
      return OK;
    };

    const calls = {
      args_sizes_get: argv.sizes, args_get: argv.get,
      environ_sizes_get: env.sizes, environ_get: env.get,
      proc_exit(code) { throw new Exit(code); },
      clock_res_get(id, out) { mem().setBigUint64(out, 1000n, true); return OK; },
      clock_time_get(id, precision, out) { mem().setBigUint64(out, now(), true); return OK; },
      random_get(p, n) {
        mem();
        for (let i = 0; i < n; i += 65536) crypto.getRandomValues(bytes.subarray(p + i, p + Math.min(n, i + 65536)));
        return OK;
      },
      sched_yield: () => OK,
      // Only ever called to sleep. A worker may simply wait: nothing else runs
      // in it, and the page stays responsive.
      poll_oneoff(subs, events, n, out) {
        mem();
        let wait = Infinity, index = 0;
        for (let i = 0; i < n; i++) {
          const s = subs + i * 48;
          if (view.getUint8(s + 8) !== 0) return NOSYS;
          let t = view.getBigUint64(s + 24, true);
          if (view.getUint16(s + 40, true) & 1) t = t > now() ? t - now() : 0n;
          if (Number(t) < wait) { wait = Number(t); index = i; }
        }
        const until = performance.now() + wait / 1e6;
        while (performance.now() < until);
        bytes.fill(0, events, events + 32);
        view.setBigUint64(events, view.getBigUint64(subs + index * 48, true), true);
        view.setUint32(out, 1, true);
        return OK;
      },

      fd_write(fd, iovs, n, out) {
        const f = fds.get(fd);
        if (f === undefined || f === 'in' || f === 'dir') return BADF;
        let total;
        if (f === 'out' || f === 'err') {
          total = eachVec(iovs, n, (p, len) => { if (len) onOutput(bytes.slice(p, p + len), f); return len; });
        } else {
          total = eachVec(iovs, n, (p, len) => {
            if (f.append) f.pos = f.file.size;
            grow(f.file, f.pos + len);
            f.file.data.set(bytes.subarray(p, p + len), f.pos);
            f.pos += len;
            f.file.size = Math.max(f.file.size, f.pos);
            return len;
          });
        }
        view.setUint32(out, total, true);
        return OK;
      },
      fd_read(fd, iovs, n, out) {
        const f = fds.get(fd);
        if (f === undefined || f === 'dir') return BADF;
        const total = typeof f === 'string' ? 0 : eachVec(iovs, n, (p, len) => {
          const part = f.file.data.subarray(f.pos, Math.min(f.file.size, f.pos + len));
          bytes.set(part, p);
          f.pos += part.length;
          return part.length;
        });
        mem().setUint32(out, total, true);
        return OK;
      },
      fd_seek(fd, off, whence, out) {
        const f = fds.get(fd);
        return f === undefined ? BADF : typeof f === 'string' ? SPIPE : seekTo(f, off, whence, out);
      },
      fd_tell(fd, out) {
        const f = fds.get(fd);
        return f === undefined ? BADF : typeof f === 'string' ? SPIPE : seekTo(f, 0, 1, out);
      },
      fd_close(fd) { return fds.delete(fd) ? OK : BADF; },
      fd_sync: () => OK,
      fd_datasync: () => OK,
      fd_fdstat_get(fd, p) {
        const f = fds.get(fd);
        if (f === undefined) return BADF;
        mem();
        bytes.fill(0, p, p + 24);
        view.setUint8(p, f === 'dir' ? 3 : typeof f === 'string' ? 2 : 4);
        view.setBigUint64(p + 8, ~0n & 0x1FFFFFFFn, true);
        view.setBigUint64(p + 16, 0x1FFFFFFFn, true);
        return OK;
      },
      fd_fdstat_set_flags: () => OK,
      fd_filestat_get(fd, p) {
        const f = fds.get(fd);
        if (f === undefined) return BADF;
        return f === 'dir' ? filestat(p, 3, 0) : typeof f === 'string' ? filestat(p, 2, 0) : filestat(p, 4, f.file.size);
      },
      fd_prestat_get(fd, p) {
        if (fd !== ROOT) return BADF;
        mem().setUint32(p, 0, true);
        view.setUint32(p + 4, 1, true);
        return OK;
      },
      fd_prestat_dir_name(fd, p) { if (fd !== ROOT) return BADF; mem(); bytes[p] = 47; return OK; },

      path_open(dir, dirflags, pathPtr, pathLen, oflags, rights, inheriting, fdflags, out) {
        const name = tidy(str(pathPtr, pathLen));
        let file = files.get(name);
        if (!file) {
          if (!(oflags & 1)) return NOENT;
          file = { data: new Uint8Array(0), size: 0 };
          files.set(name, file);
        } else if (oflags & 4) return EXIST;
        if (oflags & 8) { file.data = new Uint8Array(0); file.size = 0; }
        fds.set(nextFd, { file, pos: 0, append: !!(fdflags & 1) });
        mem().setUint32(out, nextFd++, true);
        return OK;
      },
      path_filestat_get(dir, flags, pathPtr, pathLen, p) {
        const name = tidy(str(pathPtr, pathLen));
        if (name === '') return filestat(p, 3, 0);
        const f = files.get(name);
        return f ? filestat(p, 4, f.size) : NOENT;
      },
      path_create_directory: () => OK,      // directories are implied by names
      path_unlink_file(dir, p, n) { return files.delete(tidy(str(p, n))) ? OK : NOENT; },
    };
    // Anything else a program asks for reports "not implemented", as WASI allows.
    return new Proxy(calls, { get: (t, k) => t[k] || (() => NOSYS), has: () => true });
  }

  async function run(module, opts = {}) {
    const state = { instance: null, files: new Map() };
    for (const [name, data] of Object.entries(opts.files || {})) {
      const d = typeof data === 'string' ? new TextEncoder().encode(data) : data;
      state.files.set(tidy(name), { data: d.slice(), size: d.length });
    }
    const wasi = imports(opts, state);
    const table = {};
    for (const { module: m, name } of WebAssembly.Module.imports(module)) (table[m] ||= {})[name] = wasi[name];
    state.instance = await WebAssembly.instantiate(module, table);
    let code = 0;
    try {
      state.instance.exports._start();
    } catch (e) {
      if (!(e instanceof Exit)) throw e;
      code = e.code;
    }
    const files = new Map();
    for (const [name, f] of state.files) files.set(name, f.data.subarray(0, f.size));
    return { code, files };
  }

  root.Wasi = { run };
})(typeof self !== 'undefined' ? self : globalThis);
