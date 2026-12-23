/*
 * The seven systems. Each `eq` is dx/dt, dy/dt, dz/dt written so that the same text is valid
 * JavaScript and valid GLSL: the CPU (tests, seeding) and the GPU run literally the same formulas.
 */
(function (root) {
  'use strict';

  const list = [
    { name: 'Lorenz', eq: ['10.0*(y-x)', 'x*(28.0-z)-y', 'x*y-2.6666667*z'],
      show: ['10(y − x)', 'x(28 − z) − y', 'xy − 8z/3'], start: [1, 1, 1], h: 0.005,
      colors: [[0.03, 0.12, 0.95], [0.08, 0.75, 1.0], [1.0, 0.88, 0.7]] },
    { name: 'Thomas', eq: ['sin(y)-0.208186*x', 'sin(z)-0.208186*y', 'sin(x)-0.208186*z'],
      show: ['sin y − 0.208x', 'sin z − 0.208y', 'sin x − 0.208z'], start: [1.1, 1.1, -0.01], h: 0.05,
      colors: [[0.9, 0.06, 0.3], [1.0, 0.45, 0.08], [1.0, 0.95, 0.65]] },
    { name: 'Aizawa', eq: ['(z-0.7)*x-3.5*y', '3.5*x+(z-0.7)*y', '0.6+0.95*z-z*z*z/3.0-(x*x+y*y)*(1.0+0.25*z)+0.1*z*x*x*x'],
      show: ['(z − 0.7)x − 3.5y', '3.5x + (z − 0.7)y', '0.6 + 0.95z − z³/3 − (x² + y²)(1 + 0.25z) + 0.1zx³'], start: [0.1, 0, 0], h: 0.01,
      colors: [[0.03, 0.55, 0.45], [0.45, 1.0, 0.35], [1.0, 1.0, 0.8]] },
    { name: 'Halvorsen', eq: ['-1.4*x-4.0*y-4.0*z-y*y', '-1.4*y-4.0*z-4.0*x-z*z', '-1.4*z-4.0*x-4.0*y-x*x'],
      show: ['−1.4x − 4y − 4z − y²', '−1.4y − 4z − 4x − z²', '−1.4z − 4x − 4y − x²'], start: [-1.48, -1.51, 2.04], h: 0.004,
      colors: [[0.4, 0.06, 0.95], [1.0, 0.25, 0.6], [1.0, 0.85, 0.7]] },
    { name: 'Dadras', eq: ['y-3.0*x+2.7*y*z', '1.7*y-x*z+z', '2.0*x*y-9.0*z'],
      show: ['y − 3x + 2.7yz', '1.7y − xz + z', '2xy − 9z'], start: [1.1, 2.1, -2], h: 0.005,
      colors: [[0.95, 0.3, 0.04], [1.0, 0.75, 0.25], [0.8, 0.95, 1.0]] },
    { name: 'Chen–Lee', eq: ['5.0*x-y*z', '-10.0*y+x*z', '-0.38*z+x*y/3.0'],
      show: ['5x − yz', '−10y + xz', '−0.38z + xy/3'], start: [1, 0, 4.5], h: 0.003,
      colors: [[0.06, 0.25, 0.95], [0.55, 0.4, 1.0], [1.0, 0.82, 0.9]] },
    { name: 'Rössler', eq: ['-y-z', 'x+0.2*y', '0.2+z*(x-5.7)'],
      show: ['−y − z', 'x + 0.2y', '0.2 + z(x − 5.7)'], start: [1, 1, 0], h: 0.02,
      colors: [[0.0, 0.5, 0.65], [0.25, 0.9, 0.75], [1.0, 0.9, 0.6]] },
  ];

  const SEEDS = 128 * 128;   // points on the attractor that new particles start from

  const field = sys => sys.f || (sys.f = new Function('x', 'y', 'z', `const { sin } = Math; return [${sys.eq.join(',')}];`));

  /** One classic Runge-Kutta step of size h. */
  function rk4(sys, p, h) {
    const f = field(sys);
    const at = (k, s) => f(p[0] + k[0] * s, p[1] + k[1] * s, p[2] + k[2] * s);
    const k1 = f(p[0], p[1], p[2]), k2 = at(k1, h / 2), k3 = at(k2, h / 2), k4 = at(k3, h);
    return p.map((v, i) => v + h / 6 * (k1[i] + 2 * k2[i] + 2 * k3[i] + k4[i]));
  }

  /**
   * Follow one long orbit to learn where the attractor sits and how fast it flows, so that every
   * system can be shown at the same size and pace. Returns its centre, radius (2.2 x RMS),
   * rate (time scale giving a mean speed of one radius per unit time) and seed points, already
   * in normalised coordinates: (p - center) / radius.
   */
  function analyze(sys) {
    const f = field(sys), every = 6, n = SEEDS * every;
    let p = sys.start;
    for (let i = 0; i < 4000; i++) p = rk4(sys, p, sys.h);
    const pts = new Float32Array(SEEDS * 3), sum = [0, 0, 0];
    let speed = 0;
    for (let i = 0; i < n; i++) {
      p = rk4(sys, p, sys.h);
      if (i % every === 0) {
        pts.set(p, i / every * 3);
        for (let k = 0; k < 3; k++) sum[k] += p[k];
        speed += Math.hypot(...f(...p));
      }
    }
    const center = sum.map(s => s / SEEDS);
    let sq = 0;
    for (let i = 0; i < pts.length; i++) sq += (pts[i] - center[i % 3]) ** 2;
    const radius = 2.2 * Math.sqrt(sq / SEEDS);
    const seeds = pts.map((v, i) => (v - center[i % 3]) / radius);
    return { center, radius, rate: radius / (speed / SEEDS), seeds };
  }

  root.Systems = { list, SEEDS, field, rk4, analyze };
})(typeof globalThis !== 'undefined' ? globalThis : this);
