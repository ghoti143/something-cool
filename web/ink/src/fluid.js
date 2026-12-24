/*
 * A reference version, in plain JavaScript, of the maths the shaders run. The page never calls the
 * grid functions (the GPU does that work); they exist so the formulas can be checked in node, and
 * each one is written the same way as the shader of the same name in shaders.js.
 *
 * Fields are Float32Arrays of w x h cells, row by row. Cell (i, j) has its centre at (i + 0.5,
 * j + 0.5). Lengths are in cells, so the grid spacing is 1 and drops out of every formula.
 */
(function (root) {
  'use strict';

  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

  /** Bilinear sample at (x, y), clamped at the edges: what a LINEAR, CLAMP_TO_EDGE texture does. */
  function sample(f, w, h, x, y) {
    x = clamp(x - 0.5, 0, w - 1); y = clamp(y - 0.5, 0, h - 1);
    const i = Math.floor(x), j = Math.floor(y);
    const i1 = Math.min(i + 1, w - 1), j1 = Math.min(j + 1, h - 1), a = x - i, b = y - j;
    return (f[j * w + i] * (1 - a) + f[j * w + i1] * a) * (1 - b) + (f[j1 * w + i] * (1 - a) + f[j1 * w + i1] * a) * b;
  }

  /** Semi-Lagrangian advection: each cell takes the value found a step upstream. */
  function advect(f, u, v, w, h, dt) {
    const out = new Float32Array(f.length);
    for (let j = 0, k = 0; j < h; j++) for (let i = 0; i < w; i++, k++) out[k] = sample(f, w, h, i + 0.5 - dt * u[k], j + 0.5 - dt * v[k]);
    return out;
  }

  /**
   * MacCormack advection (Selle et al. 2008). Step forward, step that result backward, and use
   * half the round-trip error as a correction. The result is then limited to the range of the four
   * cells it came from, so the scheme cannot invent new highs or lows. Far less blurry than
   * `advect` for the price of one more pass, which is what keeps thin filaments of ink thin.
   */
  function maccormack(f, u, v, w, h, dt) {
    const hat = advect(f, u, v, w, h, dt), out = new Float32Array(f.length);
    for (let j = 0, k = 0; j < h; j++) for (let i = 0; i < w; i++, k++) {
      const back = sample(hat, w, h, i + 0.5 + dt * u[k], j + 0.5 + dt * v[k]);
      const x = clamp(i - dt * u[k], 0, w - 1), y = clamp(j - dt * v[k], 0, h - 1);
      const i0 = Math.floor(x), j0 = Math.floor(y), i1 = Math.min(i0 + 1, w - 1), j1 = Math.min(j0 + 1, h - 1);
      const a = f[j0 * w + i0], b = f[j0 * w + i1], c = f[j1 * w + i0], d = f[j1 * w + i1];
      out[k] = clamp(hat[k] + 0.5 * (f[k] - back), Math.min(a, b, c, d), Math.max(a, b, c, d));
    }
    return out;
  }

  /**
   * Divergence by central differences (times the grid spacing). The tank has solid walls: a
   * neighbour that would lie outside counts as the mirror image, i.e. minus the normal velocity.
   */
  function divergence(u, v, w, h) {
    const out = new Float32Array(u.length);
    for (let j = 0, k = 0; j < h; j++) for (let i = 0; i < w; i++, k++) {
      const l = i > 0 ? u[k - 1] : -u[k], r = i < w - 1 ? u[k + 1] : -u[k];
      const b = j > 0 ? v[k - w] : -v[k], t = j < h - 1 ? v[k + w] : -v[k];
      out[k] = 0.5 * (r - l + t - b);
    }
    return out;
  }

  /** Jacobi iterations for the pressure: laplacian(p) = div, with no flow through the walls. */
  function jacobi(p, div, w, h, iterations) {
    let next = new Float32Array(p.length);
    for (let n = 0; n < iterations; n++) {
      for (let j = 0, k = 0; j < h; j++) for (let i = 0; i < w; i++, k++) {
        const l = p[i > 0 ? k - 1 : k], r = p[i < w - 1 ? k + 1 : k], b = p[j > 0 ? k - w : k], t = p[j < h - 1 ? k + w : k];
        next[k] = (l + r + b + t - div[k]) * 0.25;
      }
      [p, next] = [next, p];
    }
    return p;
  }

  /** Subtract the pressure gradient, and stop the flow through the walls. */
  function subtractGradient(u, v, p, w, h) {
    const U = new Float32Array(u.length), V = new Float32Array(v.length);
    for (let j = 0, k = 0; j < h; j++) for (let i = 0; i < w; i++, k++) {
      const l = p[i > 0 ? k - 1 : k], r = p[i < w - 1 ? k + 1 : k], b = p[j > 0 ? k - w : k], t = p[j < h - 1 ? k + w : k];
      U[k] = i === 0 || i === w - 1 ? 0 : u[k] - 0.5 * (r - l);
      V[k] = j === 0 || j === h - 1 ? 0 : v[k] - 0.5 * (t - b);
    }
    return { u: U, v: V };
  }

  /** The projection step: remove (most of) the part of the flow that squeezes or stretches the water. */
  function project(u, v, w, h, iterations) {
    const p = jacobi(new Float32Array(u.length), divergence(u, v, w, h), w, h, iterations);
    return subtractGradient(u, v, p, w, h);
  }

  /** Vorticity (times the grid spacing): positive where the water turns anticlockwise. */
  function curl(u, v, w, h) {
    const out = new Float32Array(u.length);
    for (let j = 0, k = 0; j < h; j++) for (let i = 0; i < w; i++, k++) {
      out[k] = 0.5 * (v[i < w - 1 ? k + 1 : k] - v[i > 0 ? k - 1 : k] - u[j < h - 1 ? k + w : k] + u[j > 0 ? k - w : k]);
    }
    return out;
  }

  /**
   * Vorticity confinement (Fedkiw, Stam and Jensen 2001): push along the rim of each whirl, in the
   * direction it already turns, to give back the spin that the blurry advection step takes away.
   */
  function confine(u, v, w, h, strength, dt) {
    const c = curl(u, v, w, h), U = Float32Array.from(u), V = Float32Array.from(v);
    for (let j = 0, k = 0; j < h; j++) for (let i = 0; i < w; i++, k++) {
      const gx = 0.5 * (Math.abs(c[i < w - 1 ? k + 1 : k]) - Math.abs(c[i > 0 ? k - 1 : k]));
      const gy = 0.5 * (Math.abs(c[j < h - 1 ? k + w : k]) - Math.abs(c[j > 0 ? k - w : k]));
      const n = Math.hypot(gx, gy) + 1e-5;
      U[k] += dt * strength * c[k] * gy / n;
      V[k] -= dt * strength * c[k] * gx / n;
    }
    return { u: U, v: V };
  }

  /**
   * A drop of ink landing on the water is a source: new liquid arrives at rate
   * s(r) = S exp(-r^2 / sigma^2) per unit area and pushes everything else outward. The outward
   * speed that makes the flow's divergence equal s is known exactly:
   * the liquid arriving inside radius r, divided by the circumference.
   */
  function sourceSpeed(r, S, sigma) {
    const x = r * r / (sigma * sigma);
    return r < 1e-6 ? 0 : S * sigma * sigma * -Math.expm1(-x) / (2 * r);
  }

  /**
   * Where a point ends up when a whole drop of radius R lands at (cx, cy) in one go. Rings of
   * water keep their area, so a point at distance d moves out to sqrt(d^2 + R^2). `dropSource`
   * is the inverse: where the ink now at a point came from (null if it is the new drop itself).
   */
  function dropMap(x, y, cx, cy, R) {
    const dx = x - cx, dy = y - cy, d2 = dx * dx + dy * dy;
    if (d2 === 0) return [cx + R, cy];
    const k = Math.sqrt(1 + R * R / d2);
    return [cx + dx * k, cy + dy * k];
  }
  function dropSource(x, y, cx, cy, R) {
    const dx = x - cx, dy = y - cy, d2 = dx * dx + dy * dy;
    if (d2 <= R * R) return null;
    const k = Math.sqrt(1 - R * R / d2);
    return [cx + dx * k, cy + dy * k];
  }

  /** Root-mean-square of a field: how the tests measure "how much divergence is left". */
  const rms = f => Math.sqrt(f.reduce((s, x) => s + x * x, 0) / f.length);

  root.Fluid = { sample, advect, maccormack, divergence, jacobi, subtractGradient, project, curl, confine, sourceSpeed, dropMap, dropSource, rms };
})(globalThis);
