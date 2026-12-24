/*
 * Lenia, the pure part: kernel, growth rule, a CPU reference stepper, measurements and seeding.
 * No DOM and no WebGL in here, so node can run it. The GPU shader is generated from the same
 * kernel taps and the same growth text, which is what makes the node tests meaningful.
 *
 * One generation of Lenia, for every cell at once:
 *   U  = K * A                       how much matter lies on a ring around the cell (0..1)
 *   A' = clamp(A + G(U) / T, 0, 1)   grow if that is close to mu, shrink otherwise
 */
(function (root) {
  'use strict';

  /** Growth as text that is valid JavaScript and valid GLSL: +1 at u = mu, falling to -1 either side. */
  const GROWTH = '2.0*exp(-(u-mu)*(u-mu)/(2.0*sigma*sigma))-1.0';
  const growth = new Function('u', 'mu', 'sigma', `const { exp } = Math; return ${GROWTH};`);

  /** Smooth bump on 0 < r < 1, peaking at 1 when r = 0.5. This is Lenia's standard kernel shell. */
  const shell = r => (r > 0 && r < 1 ? Math.exp(4 - 1 / (r * (1 - r))) : 0);

  /**
   * The neighbourhood: concentric rings of radius R cells in all, with relative heights `rings`.
   * Returned as a flat list of taps [dx, dy, weight, ...] whose weights sum to 1. Taps lighter
   * than `cutoff` of the heaviest are dropped (they carry about a thousandth of the total and cost a
   * texture read each); CPU and GPU use this same trimmed list.
   */
  function kernel(R, rings = [1], cutoff = 0.02) {
    const raw = [];
    let peak = 0, total = 0;
    for (let dy = -R; dy <= R; dy++) {
      for (let dx = -R; dx <= R; dx++) {
        const r = Math.hypot(dx, dy) / R * rings.length;
        const k = Math.floor(r);
        const w = k < rings.length ? rings[k] * shell(r - k) : 0;
        if (w > 0) { raw.push(dx, dy, w); peak = Math.max(peak, w); }
      }
    }
    const taps = [];
    for (let i = 0; i < raw.length; i += 3) if (raw[i + 2] >= cutoff * peak) { taps.push(raw[i], raw[i + 1], raw[i + 2]); total += raw[i + 2]; }
    for (let i = 2; i < taps.length; i += 3) taps[i] /= total;
    return { R, taps: Float32Array.from(taps), count: taps.length / 3 };
  }

  /** A toroidal world of w x h cells. `a` is the matter, `u` the ring sums from the last step. */
  function world(w, h) {
    return { w, h, a: new Float32Array(w * h), u: new Float32Array(w * h), next: new Float32Array(w * h), pad: null, age: 0 };
  }

  /**
   * Which cells have any matter within R of them (in the square sense), by sliding a window along
   * rows and then columns. Everywhere else the ring sum is exactly zero and nothing can appear, so
   * the reference stepper skips those cells; in a sparse world that is most of them.
   */
  function reach(wd, R) {
    const { w, h, a } = wd, n = w * h;
    const rows = wd.rows || (wd.rows = new Uint8Array(n)), near = wd.near || (wd.near = new Uint8Array(n));
    for (let y = 0; y < h; y++) {
      let live = 0;
      for (let x = -R; x <= R; x++) if (a[y * w + (x % w + w) % w] > 0) live++;
      for (let x = 0; x < w; x++) {
        rows[y * w + x] = live > 0 ? 1 : 0;
        if (a[y * w + ((x - R) % w + w) % w] > 0) live--;
        if (a[y * w + (x + R + 1) % w] > 0) live++;
      }
    }
    for (let x = 0; x < w; x++) {
      let live = 0;
      for (let y = -R; y <= R; y++) live += rows[(y % h + h) % h * w + x];
      for (let y = 0; y < h; y++) {
        near[y * w + x] = live > 0 ? 1 : 0;
        live += rows[(y + R + 1) % h * w + x] - rows[((y - R) % h + h) % h * w + x];
      }
    }
    return near;
  }

  /**
   * Advance one generation on the CPU. The world is first copied into a frame padded by R on each
   * side, so the inner loop needs no wrap-around arithmetic.
   */
  function step(wd, sp) {
    const { w, h, a, u, next } = wd;
    const k = sp.kernel || (sp.kernel = kernel(sp.R, sp.rings));
    const R = k.R, pw = w + 2 * R, ph = h + 2 * R;
    if (!wd.pad || wd.pad.length !== pw * ph) wd.pad = new Float32Array(pw * ph);
    const pad = wd.pad, near = reach(wd, R);
    for (let y = 0; y < ph; y++) {
      const sy = ((y - R) % h + h) % h;
      for (let x = 0; x < pw; x++) pad[y * pw + x] = a[sy * w + ((x - R) % w + w) % w];
    }
    if (!k.offsets || k.stride !== pw) {
      k.stride = pw;
      k.offsets = new Int32Array(k.count);
      k.weights = new Float32Array(k.count);
      for (let i = 0; i < k.count; i++) { k.offsets[i] = k.taps[i * 3 + 1] * pw + k.taps[i * 3]; k.weights[i] = k.taps[i * 3 + 2]; }
    }
    const { offsets, weights, count } = k, { mu, sigma } = sp, dt = 1 / sp.T;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const c = (y + R) * pw + x + R;
        let sum = 0;
        if (near[y * w + x]) for (let i = 0; i < count; i++) sum += weights[i] * pad[c + offsets[i]];
        const v = a[y * w + x] + dt * growth(sum, mu, sigma);
        u[y * w + x] = sum;
        next[y * w + x] = v < 0 ? 0 : v > 1 ? 1 : v;
      }
    }
    wd.a = next; wd.next = a; wd.age++;
    return wd;
  }

  /**
   * Total matter and where it is. On a torus the ordinary mean position is meaningless (a creature
   * crossing the edge would "jump"), so each axis is averaged as an angle on a circle.
   */
  function measure(wd) {
    const { w, h, a } = wd;
    let mass = 0, cx = 0, sx = 0, cy = 0, sy = 0, peak = 0;
    for (let y = 0; y < h; y++) {
      const ay = y / h * 2 * Math.PI, cyy = Math.cos(ay), syy = Math.sin(ay);
      for (let x = 0; x < w; x++) {
        const v = a[y * w + x];
        if (v === 0) continue;
        const ax = x / w * 2 * Math.PI;
        mass += v; cx += v * Math.cos(ax); sx += v * Math.sin(ax); cy += v * cyy; sy += v * syy;
        if (v > peak) peak = v;
      }
    }
    const turn = t => (t < 0 ? t + 2 * Math.PI : t) / (2 * Math.PI);
    return { mass, peak, x: turn(Math.atan2(sx, cx)) * w, y: turn(Math.atan2(sy, cy)) * h };
  }

  /** Shortest distance between two points on a w x h torus. */
  function gap(p, q, w, h) {
    const dx = Math.abs(p.x - q.x), dy = Math.abs(p.y - q.y);
    return Math.hypot(Math.min(dx, w - dx), Math.min(dy, h - dy));
  }

  /** Small seeded generator (mulberry32) so that every world can be reproduced from one number. */
  function random(seed) {
    let s = seed >>> 0;
    return () => {
      s = s + 0x6d2b79f5 >>> 0;
      let t = Math.imul(s ^ s >>> 15, 1 | s);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }

  /** Read a pattern (rows of cell values) at a fractional position, zero outside. */
  function sample(cells, x, y) {
    const h = cells.length, w = cells[0].length;
    const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
    const at = (i, j) => (i >= 0 && j >= 0 && i < w && j < h ? cells[j][i] : 0);
    return (at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx) * (1 - fy) + (at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx) * fy;
  }

  /**
   * Write a creature into the world centred on (x, y), turned by `angle` radians and optionally
   * mirrored. Cells take the larger of what is there and the stamp, so stamps never erase.
   */
  function stamp(wd, cells, x, y, angle = 0, mirror = false) {
    const ph = cells.length, pw = cells[0].length;
    const reach = Math.ceil(Math.hypot(pw, ph) / 2) + 1, c = Math.cos(angle), s = Math.sin(angle);
    const ix = Math.round(x), iy = Math.round(y);
    for (let j = -reach; j <= reach; j++) {
      for (let i = -reach; i <= reach; i++) {
        const lx = c * i + s * j, ly = -s * i + c * j;
        const v = sample(cells, (mirror ? -lx : lx) + (pw - 1) / 2, ly + (ph - 1) / 2);
        if (v <= 0) continue;
        const k = ((iy + j) % wd.h + wd.h) % wd.h * wd.w + ((ix + i) % wd.w + wd.w) % wd.w;
        if (v > wd.a[k]) wd.a[k] = v;
      }
    }
  }

  /** A soft round blob of raw matter: what the "matter" brush paints. */
  function blob(wd, x, y, radius, amount) {
    const reach = Math.ceil(radius);
    for (let j = -reach; j <= reach; j++) {
      for (let i = -reach; i <= reach; i++) {
        const d = Math.hypot(i, j) / radius;
        if (d >= 1) continue;
        const k = ((Math.round(y) + j) % wd.h + wd.h) % wd.h * wd.w + ((Math.round(x) + i) % wd.w + wd.w) % wd.w;
        const f = (1 - d * d) * (1 - d * d);
        wd.a[k] = Math.min(1, Math.max(0, wd.a[k] + amount * f));
      }
    }
  }

  root.Lenia = { GROWTH, growth, shell, kernel, world, step, measure, gap, random, sample, stamp, blob };
})(globalThis);
