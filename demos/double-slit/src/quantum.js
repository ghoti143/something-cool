/*
 * The physics, with no DOM or WebGL in it: the finite-difference scheme, a plain JavaScript solver
 * that runs it (the reference the tests check, and the twin of what the GPU does), the scenes, and
 * the analysis of the pattern on the detector.
 *
 * Units: hbar = m = 1. Lengths are in "units"; the whole domain is LX x LY of them whatever the grid
 * resolution. The Schrodinger equation is then   i dpsi/dt = -1/2 laplacian(psi) + V psi.
 */
(function (root) {
  'use strict';

  const LX = 640, LY = 384;          // the domain, in units
  const PAD = 32;                    // width of the absorbing layer around it (hidden on screen)
  const SIGMA = 0.35;                // strongest absorption, per unit time
  const V_MAX = 2;                   // ceiling for the smooth potential (keeps the time step stable)
  const DETECTOR = LX - PAD - 6;     // x of the detector column
  const WALL_X = PAD + 190;          // x of the slit wall's centre line
  const DT = 0.18;                   // time step, in units of dx^2
  const LEVELS = [[480, 288], [640, 384], [960, 576]];      // grid resolutions the page can run at

  /** Grid spacing and time step for a resolution. dt = 0.18 dx^2 is about half the free-space stability limit. */
  function grid(level) {
    const [nx, ny] = LEVELS[level], dx = LX / nx;
    return { nx, ny, dx, dt: DT * dx * dx };
  }
  /** The scheme is stable while dt * (largest eigenvalue of H) < 2; with this Laplacian the largest is 16/(3 dx^2) + V. */
  const stableDt = (dx, vMax) => 2 / (16 / (3 * dx * dx) + vMax);

  /*
   * The formulas, each written once as text that is both valid JavaScript and valid GLSL, so the
   * solver below and the shaders in shaders.js run literally the same arithmetic.
   *
   * kernel:   Visscher's staggered leapfrog (1991). The real part R lives at times t, the imaginary
   *           part I at t + dt/2, and they are updated in turn:
   *               R <- R + dt * H I        I <- I - dt * H R        H = -1/2 laplacian + V
   *           `s` is the part being updated, `o` the other part, oL..oU its neighbours and oLL..oUU
   *           the ones two cells away; the I update passes a negative dt. The Laplacian is the
   *           fourth-order one (weights -1/12, 4/3, -5/2, 4/3, -1/12 along each axis): with the usual
   *           five-point stencil a wave of 10 cells per wavelength travels 6% too slowly, and that
   *           shows up directly as fringes spaced 6% too wide. The scheme is explicit, second-order
   *           in time, and conserves a discrete norm exactly while V is real.
   * sigma:    the absorbing layer: a damping rate that rises as the square of the depth into the border.
   * potential: a harmonic well (strength w2 = omega^2 / 2) plus a flat barrier of half-width bw.
   * envelope, phase: a Gaussian wave packet  amp * exp(-(r - r0)^2 / 4s^2) * exp(i k.(r - r0)).
   * flux:     probability current along x, Im(conj(psi) dpsi/dx), with a fourth-order centred difference
   *           (`a` and `b` are the two parts of psi; L, R, LL, RR the cells to the left and right).
   */
  const text = {
    kernel: '(s + dt * (inv * (2.5 * o - (oL + oR + oD + oU) * 2.0 / 3.0 + (oLL + oRR + oDD + oUU) / 24.0) + v * o)) * damp',
    sigma: 'sig * (pow(max(0.0, 1.0 - min(x, lx - x) / pad), 2.0) + pow(max(0.0, 1.0 - min(y, ly - y) / pad), 2.0))',
    potential: `min(${V_MAX}.0, w2 * ((x - cx) * (x - cx) + (y - cy) * (y - cy)) + (abs(x - bx) < bw ? bv : 0.0))`,
    envelope: 'amp * exp(-(x - x0) * (x - x0) / (4.0 * sx * sx) - (y - y0) * (y - y0) / (4.0 * sy * sy))',
    phase: 'kx * (x - x0) + ky * (y - y0)',
    flux: '(a * (8.0 * (bR - bL) - bRR + bLL) - b * (8.0 * (aR - aL) - aRR + aLL)) / (12.0 * dx)',
  };

  const maths = 'const { abs, min, max, pow, exp } = Math;';
  const fn = (args, expr) => new Function(...args.split(','), `${maths} return ${expr};`);
  const sigmaAt = fn('x,y,lx,ly,pad,sig', text.sigma);
  const potentialAt = fn('x,y,w2,cx,cy,bx,bw,bv', text.potential);
  const envelopeAt = fn('x,y,x0,y0,sx,sy,amp', text.envelope);
  const phaseAt = fn('x,y,x0,y0,kx,ky', text.phase);
  const fluxAt = fn('a,b,aLL,aL,aR,aRR,bLL,bL,bR,bRR,dx', text.flux);
  /* One half of a time step over the whole grid. The two outermost rings of cells are never written: psi = 0 there. */
  const sweep = new Function('self', 'other', 'V', 'S', 'solid', 'nx', 'ny', 'dt', 'inv', `${maths}
    const adt = abs(dt);
    for (let j = 2; j < ny - 2; j++) for (let n = j * nx + 2, end = n + nx - 4; n < end; n++) {
      if (solid[n]) { self[n] = 0.0; continue; }
      const s = self[n], o = other[n], oL = other[n - 1], oR = other[n + 1], oD = other[n - nx], oU = other[n + nx];
      const oLL = other[n - 2], oRR = other[n + 2], oDD = other[n - 2 * nx], oUU = other[n + 2 * nx];
      const v = V[n], damp = 1.0 - adt * S[n];
      self[n] = ${text.kernel};
    }`);

  const NO_FIELD = { w2: 0, cx: 0, cy: 0, bx: -1e3, bw: 0, bv: 0 };
  /** Amplitude that makes a packet's total probability exactly 1 (in the continuum). */
  const amplitude = p => 1 / Math.sqrt(2 * Math.PI * p.sx * p.sy);

  /**
   * The reference solver. `walls(x, y)` says where psi is pinned to zero (infinitely hard walls),
   * `field` holds the smooth potential's numbers, `absorb: false` turns the absorbing border off.
   */
  function simulation({ nx, ny, dx = 1, dt = DT * dx * dx, pad = PAD, absorb = true, field = NO_FIELD, walls = null, detector = -1 }) {
    const n = nx * ny, lx = nx * dx, ly = ny * dx, inv = 1 / (dx * dx);
    const re = new Float64Array(n), im = new Float64Array(n), V = new Float64Array(n), S = new Float64Array(n);
    const solid = new Uint8Array(n), screen = new Float64Array(ny);
    const f = { ...NO_FIELD, ...field };
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const x = (i + 0.5) * dx, y = (j + 0.5) * dx, k = j * nx + i;
      V[k] = potentialAt(x, y, f.w2, f.cx, f.cy, f.bx, f.bw, f.bv);
      S[k] = absorb ? sigmaAt(x, y, lx, ly, pad, SIGMA) : 0;
      solid[k] = walls && walls(x, y) ? 1 : 0;
    }
    const col = detector < 0 ? -1 : Math.floor(detector / dx);
    const still = new Float64Array(n), imNow = new Float64Array(n);
    /* R and I are stored half a step apart; step I back to R's time before squaring, or reflections
       (standing waves) make the total wobble by a fraction of a percent. */
    const density = () => {
      imNow.set(im);
      sweep(imNow, re, V, still, solid, nx, ny, dt / 2, inv);
      for (let k = 0; k < n; k++) imNow[k] = re[k] * re[k] + imNow[k] * imNow[k];
      return imNow;
    };
    const sim = {
      nx, ny, dx, dt, re, im, V, solid, screen, time: 0,
      /** Replace the wavefunction with a packet {x0, y0, kx, ky, sx, sy}. */
      launch(p) {
        const amp = amplitude(p);
        for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
          const x = (i + 0.5) * dx, y = (j + 0.5) * dx, k = j * nx + i;
          const edge = i < 2 || j < 2 || i > nx - 3 || j > ny - 3 || solid[k];
          const a = edge ? 0 : envelopeAt(x, y, p.x0, p.y0, p.sx, p.sy, amp), ph = phaseAt(x, y, p.x0, p.y0, p.kx, p.ky);
          re[k] = a * Math.cos(ph); im[k] = a * Math.sin(ph);
        }
        sweep(im, re, V, S, solid, nx, ny, -dt / 2, inv);       // carry I forward to t = dt/2
        sim.time = 0;
        return sim;
      },
      step(count = 1) {
        for (let c = 0; c < count; c++) {
          sweep(re, im, V, S, solid, nx, ny, dt, inv);
          sweep(im, re, V, S, solid, nx, ny, -dt, inv);
          if (col > 0) for (let j = 2, k = 2 * nx + col; j < ny - 2; j++, k += nx) {
            screen[j] += fluxAt(re[k], im[k], re[k - 2], re[k - 1], re[k + 1], re[k + 2], im[k - 2], im[k - 1], im[k + 1], im[k + 2], dx) * dt;
          }
        }
        sim.time += count * dt;
        return sim;
      },
      /** Probability inside x0 <= x < x1 (everywhere by default). */
      probability(x0 = -Infinity, x1 = Infinity) {
        const p = density();
        let sum = 0;
        for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
          const x = (i + 0.5) * dx;
          if (x >= x0 && x < x1) sum += p[j * nx + i];
        }
        return sum * dx * dx;
      },
      /** Centre and variance of the probability density. */
      moments() {
        const d = density();
        let m = 0, mx = 0, my = 0, mxx = 0, myy = 0;
        for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
          const p = d[j * nx + i], x = (i + 0.5) * dx, y = (j + 0.5) * dx;
          m += p; mx += p * x; my += p * y; mxx += p * x * x; myy += p * y * y;
        }
        const x = mx / m, y = my / m;
        return { norm: m * dx * dx, x, y, varX: mxx / m - x * x, varY: myy / m - y * y };
      },
    };
    return sim;
  }

  // ---------------------------------------------------------------- scenes

  /** A wall across the whole domain at WALL_X with `count` openings `gap` wide, `spacing` apart. */
  function slitWall(count, spacing, gap) {
    const rects = [], half = 3;
    let y = 0;
    for (let i = 0; i < count; i++) {
      const mid = LY / 2 + (i - (count - 1) / 2) * spacing;
      rects.push({ x0: WALL_X - half, x1: WALL_X + half, y0: y, y1: mid - gap / 2 });
      y = mid + gap / 2;
    }
    rects.push({ x0: WALL_X - half, x1: WALL_X + half, y0: y, y1: LY });
    return rects;
  }
  const beam = { x0: PAD + 78, y0: LY / 2, sx: 22, sy: 50, dir: [1, 0] };
  const CORRAL = { x: PAD + 288, y: LY / 2, r: 126, posts: 60 };
  const WELL = { cx: PAD + 288, cy: LY / 2, omega: 0.004 };

  /*
   * Each scene: hard walls as rectangles and discs (in units), an optional smooth potential, the
   * packet that is launched on a loop (`dir` is the unit direction; the energy control sets |k|),
   * and how long to wait before launching again when nothing escapes.
   */
  const presets = [
    { id: 'double', name: 'Double slit', slits: 2, gap: 10, d: 56, k: 0.6, packet: beam, walls: s => slitWall(2, s, 10) },
    { id: 'single', name: 'Single slit', slits: 1, gap: 14, k: 0.6, packet: beam, walls: () => slitWall(1, 0, 14) },
    { id: 'grating', name: 'Grating', slits: 5, gap: 8, d: 34, k: 0.6, packet: beam, walls: s => slitWall(5, s, 8) },
    { id: 'tunnel', name: 'Tunnelling', k: 0.6, packet: { ...beam, x0: PAD + 150, sy: 56 }, walls: () => [],
      field: { bx: PAD + 280.5, bw: 2.5, bv: 0.24 } },
    { id: 'corral', name: 'Quantum corral', k: 0.55, life: 3600,
      packet: { x0: CORRAL.x - 60, y0: CORRAL.y + 22, sx: 13, sy: 13, dir: [1, 0] },
      walls: () => Array.from({ length: CORRAL.posts }, (_, i) => {
        const a = (i + 0.5) / CORRAL.posts * 2 * Math.PI;
        return { x: CORRAL.x + CORRAL.r * Math.cos(a), y: CORRAL.y + CORRAL.r * Math.sin(a), r: 3.6 };
      }) },
    // A coherent state: with sigma^2 = 1/(2 omega) the packet keeps its shape and follows the
    // classical ellipse, x = -A cos(omega t), y = (k / omega) sin(omega t).
    { id: 'well', name: 'Harmonic well', k: 0.4, life: 4 * Math.PI / WELL.omega,
      packet: { x0: WELL.cx - 110, y0: WELL.cy, sx: Math.sqrt(0.5 / WELL.omega), sy: Math.sqrt(0.5 / WELL.omega), dir: [0, 1] },
      walls: () => [], field: { w2: 0.5 * WELL.omega * WELL.omega, cx: WELL.cx, cy: WELL.cy } },
  ];

  /** Paint shapes into a LX x LY mask, one byte per unit square: 255 inside a wall. */
  function rasterize(shapes) {
    const mask = new Uint8Array(LX * LY);
    for (const s of shapes) {
      if (s.r) stamp(mask, s.x, s.y, s.r, 255);
      else for (let j = Math.max(0, Math.round(s.y0)); j < Math.min(LY, Math.round(s.y1)); j++) {
        mask.fill(255, j * LX + Math.max(0, Math.round(s.x0)), j * LX + Math.min(LX, Math.round(s.x1)));
      }
    }
    return mask;
  }
  /** Set a disc of the mask to `value`: the brush for drawing (255) and erasing (0). */
  function stamp(mask, x, y, r, value) {
    for (let j = Math.max(0, Math.floor(y - r)); j <= Math.min(LY - 1, Math.ceil(y + r)); j++) {
      for (let i = Math.max(0, Math.floor(x - r)); i <= Math.min(LX - 1, Math.ceil(x + r)); i++) {
        if ((i + 0.5 - x) ** 2 + (j + 0.5 - y) ** 2 <= r * r) mask[j * LX + i] = value;
      }
    }
  }
  /** Read a mask as a walls(x, y) function for the reference solver. */
  const wallsFrom = mask => (x, y) => mask[Math.min(LY - 1, Math.floor(y)) * LX + Math.min(LX - 1, Math.floor(x))] > 127;

  // ---------------------------------------------------------------- the pattern on the detector

  /** Far-field, small-angle spacing of two-slit fringes: wavelength x distance / slit separation. */
  const fringeSpacing = (wavelength, distance, separation) => wavelength * distance / separation;

  /**
   * Measure the fringe spacing in an intensity profile sampled every `dy`: smooth it a little, find
   * the maxima taller than 12% of the tallest, and average the gaps either side of the one nearest
   * the middle. Returns null unless there is a clear peak with a neighbour on both sides.
   */
  function measureFringes(profile, dy) {
    const n = profile.length, w = Math.max(1, Math.round(2 / dy)), p = new Float64Array(n);
    let top = 0;
    for (let i = 0; i < n; i++) {
      let sum = 0, count = 0;
      for (let k = Math.max(0, i - w); k <= Math.min(n - 1, i + w); k++) { sum += profile[k]; count++; }
      top = Math.max(top, p[i] = sum / count);
    }
    if (!(top > 0)) return null;
    const peaks = [];
    for (let i = 1; i < n - 1; i++) {
      if (p[i] > p[i - 1] && p[i] >= p[i + 1] && p[i] > 0.12 * top) {
        const curve = p[i - 1] - 2 * p[i] + p[i + 1];                       // parabola through three points
        peaks.push((i + (curve ? 0.5 * (p[i - 1] - p[i + 1]) / curve : 0)) * dy);
      }
    }
    if (peaks.length < 3) return null;
    const mid = (n - 1) * dy / 2;
    let c = 0;
    peaks.forEach((y, i) => { if (Math.abs(y - mid) < Math.abs(peaks[c] - mid)) c = i; });
    if (c === 0 || c === peaks.length - 1) return null;
    return { spacing: (peaks[c + 1] - peaks[c - 1]) / 2, peaks };
  }

  /** A small seeded random number generator (mulberry32). */
  function random(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  /**
   * The Born rule: draw `count` detection positions from a distribution (negative entries count as
   * zero). Returns fractional indices into `weights`, each spread evenly across its bin.
   */
  function sampleHits(weights, count, rand) {
    let total = 0;
    for (const w of weights) total += Math.max(0, w);
    const hits = [];
    if (!(total > 0)) return hits;
    for (let h = 0; h < count; h++) {
      let u = rand() * total, i = 0;
      for (; i < weights.length - 1; i++) { u -= Math.max(0, weights[i]); if (u < 0) break; }
      hits.push(i + rand());
    }
    return hits;
  }

  /**
   * What the numbers mean for an electron if one unit of length is one nanometre: the equation has
   * no scale of its own, so choosing the mass and the length fixes the energy and time units.
   */
  const electron = k => ({
    wavelength: 2 * Math.PI / k,          // nm
    energy: 38.10 * k * k,                // meV: hbar^2 / (2 m_e) = 38.10 meV nm^2
    timeUnit: 8.64,                       // fs: m_e nm^2 / hbar
  });

  root.Quantum = {
    LX, LY, PAD, SIGMA, V_MAX, DT, DETECTOR, WALL_X, LEVELS, NO_FIELD, text, presets,
    grid, stableDt, amplitude, simulation, slitWall, rasterize, stamp, wallsFrom,
    fringeSpacing, measureFringes, random, sampleHits, electron,
  };
})(typeof window !== 'undefined' ? window : globalThis);
