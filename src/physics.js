/*
 * Schwarzschild light paths, solved once per frame into a small table.
 *
 * Units: the Schwarzschild radius is 1, and so is c. With u = 1/r, every light ray obeys
 *
 *     u'' = 3/2 u^2 - u        (' = d/dphi, phi = angle swept around the hole)
 *
 * A ray stays in one plane, and in that plane it is fixed by a single number: the
 * angle theta between the view direction and "straight up" (away from the hole).
 * So all light that reaches the camera is a 2D function u(theta, phi). We tabulate it
 * here and the shader looks it up, instead of marching a ray for every pixel.
 *
 * The camera is described by its radius r and by w, its outward speed relative to an
 * observer in free fall from infinity ("rain" frame). w = 1/sqrt(r) hovers in place,
 * w = 0 is free fall. The rain frame is regular at the horizon, so this one piece of
 * code covers the inside too.
 */
(function (root) {
  'use strict';

  const B_CRIT = 1.5 * Math.sqrt(3);      // impact parameter of the photon sphere (r = 1.5)
  const ESCAPED = 448, CAPTURED = 128;    // columns either side of the shadow's edge
  const COLS = ESCAPED + CAPTURED;
  const WIDTH = COLS + 1;                 // plus one column holding the ring bounds
  const STEPS = 256;                      // rows of phi
  const ROWS = STEPS + 1;                 // plus one row holding the total deflection
  const PHI_MAX = 3 * Math.PI;            // enough for three images of the disk
  const U_CAP = 50;
  const R_IN = 3, R_OUT = 13;             // the disk: innermost stable orbit, outer fade

  /** View angle in the camera's frame -> [cos, sin] in the rain frame. */
  function toRain(theta, w) {
    const c = Math.cos(theta), s = Math.sin(theta), k = 1 / (1 - w * c);
    return [(c - w) * k, s * Math.sqrt(1 - w * w) * k];
  }

  /** View angle of the shadow's edge, seen from radius r by a camera with speed w. */
  function shadowAngle(r, w) {
    const v = 1 / Math.sqrt(r), k = r / B_CRIT;
    // The critical ray has E/L = 1/B_CRIT:  k sin(a) - v cos(a) = 1.
    const lead = Math.asin(Math.min(1, 1 / Math.hypot(k, v)));
    const a = Math.atan2(v, k) + (r > 1.5 ? Math.PI - lead : lead);
    const c = Math.cos(a), s = Math.sin(a);
    return Math.atan2(s * Math.sqrt(1 - w * w), c + w);
  }

  /**
   * Trace one ray backwards from the camera.
   * emit(row, u, du) gets the path on the regular phi grid; returns the angle at which the
   * ray leaves to infinity, or Infinity if it ends in the hole.
   */
  function trace(r, w, theta, emit, phiLimit) {
    const dPhi = PHI_MAX / (STEPS - 1);
    const [c, s0] = toRain(theta, w);
    const s = Math.max(s0, 1e-5);
    let u = 1 / r;
    let du = -(c + 1 / Math.sqrt(r)) * u / s;
    let phi = 0, row = 0, end = 0, exit = Infinity;     // end: 0 flying, 1 escaped, 2 captured
    if (emit) emit(row, u, du);
    row++;
    while (row < STEPS || (!end && phi < phiLimit)) {
      if (end) {
        // Past its end a ray continues as a straight line in u, so that interpolation stays smooth.
        const uu = u + du * (row * dPhi - phi);
        const clipped = uu > U_CAP || uu < -U_CAP;
        if (emit) emit(row, clipped ? Math.sign(uu) * U_CAP : uu, clipped ? 0 : du);
        row++;
        continue;
      }
      const target = row * dPhi;
      while (phi < target - 1e-12 && !end) {
        const h = Math.min(
          target - phi,
          (u > 1 ? 0.01 : 0.08) * (Math.abs(u) + 0.05) / Math.max(Math.abs(du), 1e-9),
          (u > 1 ? 0.01 : 0.15) / Math.sqrt(1 + 1.5 * Math.abs(u)));   // finer inside the horizon
        // Classic RK4 on (u, du).
        const a1 = u * (1.5 * u - 1);
        const u2 = u + 0.5 * h * du, d2 = du + 0.5 * h * a1, a2 = u2 * (1.5 * u2 - 1);
        const u3 = u + 0.5 * h * d2, d3 = du + 0.5 * h * a2, a3 = u3 * (1.5 * u3 - 1);
        const u4 = u + h * d3, d4 = du + h * a3, a4 = u4 * (1.5 * u4 - 1);
        const un = u + h * (du + 2 * d2 + 2 * d3 + d4) / 6;
        const dn = du + h * (a1 + 2 * a2 + 2 * a3 + a4) / 6;
        if (un <= 0) { exit = phi + h * u / (u - un); end = 1; }
        else if (un >= 1 && dn > 0) end = 2;
        u = un; du = dn; phi += h;
      }
      if (!end) { if (emit && row < STEPS) emit(row, u, du); row++; }
    }
    return exit;
  }

  /** Angle for a table column. Cubic spacing resolves the logarithmic pile-up at the edge. */
  function columnAngle(i, edge) {
    if (i < ESCAPED) {
      const t = Math.max(i / (ESCAPED - 1), 1e-3);
      return edge * (1 - t * t * t);
    }
    const t = Math.max((i - ESCAPED) / (CAPTURED - 1), 1e-3);
    return edge + (Math.PI - edge) * t * t * t;
  }

  /** Fill `out` (Float32Array, WIDTH * ROWS * 2) with (u, du/dphi). Returns the shadow angle. */
  function buildTable(r, w, out) {
    const edge = shadowAngle(r, w);
    for (let i = 0; i < COLS; i++) {
      const captured = i >= ESCAPED;
      if (captured && r <= 1.5) {
        // Below the photon sphere, rays beyond the edge never get back out.
        for (let j = 0; j < ROWS; j++) { out[2 * (j * WIDTH + i)] = U_CAP; out[2 * (j * WIDTH + i) + 1] = 0; }
        continue;
      }
      const exit = trace(r, w, columnAngle(i, edge), (j, u, du) => {
        const o = 2 * (j * WIDTH + i);
        out[o] = u;
        out[o + 1] = du;
      }, captured ? 0 : 30);
      const o = 2 * (STEPS * WIDTH + i);
      out[o] = Number.isFinite(exit) ? exit : 30;
      out[o + 1] = 0;
    }
    ringBounds(edge, out);
    return edge;
  }

  /**
   * Light that passed behind the hole (phi > pi) shows the disk again as thin rings hugging the
   * shadow, often far thinner than a pixel. For each phi, store the view angles (relative to the
   * edge) where such a ring begins and ends, so the shader can work out exact pixel coverage.
   */
  function ringBounds(edge, out) {
    // Columns in order of increasing angle; along them u increases for any fixed phi > pi.
    const column = k => (k < ESCAPED ? ESCAPED - 1 - k : k);
    const offset = k => columnAngle(column(k), edge) - edge;
    for (let j = 0; j < STEPS; j++) {
      const u = k => out[2 * (j * WIDTH + column(k))];
      const find = level => {
        let lo = 0, hi = COLS - 1;
        if (u(lo) >= level) return offset(lo);
        if (u(hi) < level) return offset(hi);
        while (hi - lo > 1) { const m = (lo + hi) >> 1; if (u(m) < level) lo = m; else hi = m; }
        const a = u(lo), b = u(hi);
        return offset(lo) + (offset(hi) - offset(lo)) * (level - a) / (b - a);
      };
      const o = 2 * (j * WIDTH + COLS);
      out[o] = find(1 / R_OUT);
      out[o + 1] = find(1 / R_IN);
    }
  }

  root.Physics = {
    B_CRIT, ESCAPED, CAPTURED, COLS, WIDTH, STEPS, ROWS, PHI_MAX, R_IN, R_OUT,
    toRain, shadowAngle, trace, columnAngle, buildTable,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
