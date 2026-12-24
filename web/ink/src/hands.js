/*
 * The invisible hands that work the tank when nobody else does. A hand does what a paper marbler
 * does: lets a few drops fall on one spot so they spread into rings, then draws a stylus through
 * them. Everything here is plain data in, plain data out; main.js turns the "brushes" into
 * shader uniforms, and treats your pointer as one more brush.
 *
 * Positions inside a gesture are fractions of the tank (0 to 1 each way), so the script does not
 * depend on the window's shape. Brushes come out in tank units: y from 0 to 1, x from 0 to aspect.
 */
(function (root) {
  'use strict';

  const TAU = Math.PI * 2;
  const mix = (a, b, t) => a + (b - a) * t;
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const INKS = 4, CLEAR = -1;      // "clear" is a drop of plain water: it pushes ink aside and leaves a gap

  /** A brush that does nothing; gestures fill in what they need. */
  const blank = () => ({
    ax: 0, ay: 0, bx: 0, by: 0,    // it moved from a to b during this step
    vx: 0, vy: 0,                  // its velocity, which the water under it takes up
    reach: 0.04, grip: 0,          // how wide it drags the water, and how firmly (per second)
    tip: 0.015, ink: CLEAR,        // how wide it lays ink, and which ink
    rate: 0,                       // how fast it replaces what is under it with its ink (per second)
    source: 0,                     // liquid arriving per unit area per second: a spreading drop
  });

  /** `only: 'stroke'` makes a hand that never drops ink or rests; `pace` speeds its strokes up. */
  function hand(seed, { only = '', pace = 1 } = {}) {
    const rnd = root.Inks.rng(seed);
    const between = (a, b) => mix(a, b, rnd());
    const anInk = () => Math.floor(rnd() * INKS);
    let gesture = null, t = 0, made = 0, last = null;

    function drops() {
      const a = anInk(), b = rnd() < 0.6 ? CLEAR : (a + 1 + Math.floor(rnd() * (INKS - 1))) % INKS;
      const n = 3 + Math.floor(rnd() * 5), life = 0.55, gap = 0.2;
      return { kind: 'drops', x: between(0.14, 0.86), y: between(0.2, 0.8), inks: [a, b], life, period: life + gap,
        sigma: between(0.03, 0.05), strength: between(9, 15), dur: n * (life + gap) };
    }

    function stroke(aspect) {
      const unit = Math.min(1, aspect), pick = rnd();
      let path;
      if (pick < 0.45) {                                   // a spiral, wound in or out
        const cx = between(0.25, 0.75), cy = between(0.3, 0.7), a0 = rnd() * TAU, turns = between(1.2, 2.6) * (rnd() < 0.5 ? -1 : 1);
        const r0 = between(0.03, 0.1), r1 = between(0.14, 0.3), out = rnd() < 0.5;
        path = u => { const r = mix(out ? r0 : r1, out ? r1 : r0, u) * unit, a = a0 + turns * TAU * u; return [cx * aspect + r * Math.cos(a), cy + r * Math.sin(a)]; };
      } else if (pick < 0.8) {                             // a wavy pass from one side to the other
        const c = between(0.25, 0.75), amp = between(0.05, 0.18), waves = between(1, 3), phase = rnd() * TAU, flip = rnd() < 0.5, upright = rnd() < 0.3;
        path = u => {
          const along = mix(0.07, 0.93, flip ? 1 - u : u), across = c + amp * Math.sin(waves * TAU * u + phase);
          return upright ? [across * aspect, along] : [along * aspect, across];
        };
      } else {                                             // one straight cut
        const p = [between(0.1, 0.9), between(0.1, 0.9)], a = rnd() * TAU, len = between(0.35, 0.6);
        const q = [clamp(p[0] + len * Math.cos(a), 0.06, 0.94), clamp(p[1] + len * Math.sin(a), 0.06, 0.94)];
        path = u => [mix(p[0], q[0], u) * aspect, mix(p[1], q[1], u)];
      }
      let length = 0;
      for (let i = 1, p = path(0); i <= 48; i++) { const q = path(i / 48); length += Math.hypot(q[0] - p[0], q[1] - p[1]); p = q; }
      const inked = rnd() < 0.4;
      return { kind: 'stroke', path, dur: clamp(length / between(0.25, 0.45), 0.8, 12) / pace, ink: inked ? anInk() : CLEAR, inked,
        reach: between(0.025, 0.05) * unit, tip: between(0.008, 0.016) * unit };
    }

    function next(aspect) {
      made++;
      if (only === 'stroke') return stroke(aspect);
      if (made % 2 === 0) return { kind: 'rest', dur: between(0.3, 1.1) };
      return made === 1 || rnd() < 0.42 ? drops() : stroke(aspect);
    }

    /** Advance by dt seconds. Returns this step's brush, or null while the hand is lifted. */
    function step(dt, aspect) {
      if (!gesture || t >= gesture.dur) { gesture = next(aspect); t = 0; last = null; }
      const g = gesture, unit = Math.min(1, aspect), margin = 0.02;
      t += dt;
      if (g.kind === 'rest') return null;
      const b = blank();
      if (g.kind === 'drops') {
        const k = Math.floor((t - dt) / g.period), age = t - dt - k * g.period;
        if (age > g.life) return null;
        b.ax = b.bx = g.x * aspect; b.ay = b.by = g.y;
        b.ink = g.inks[k % 2];
        b.tip = g.sigma * unit;
        b.source = g.strength * clamp(Math.min(age, g.life - age) / 0.08, 0, 1);   // ease in and out
        return b;
      }
      const u = clamp(t / g.dur, 0, 1), eased = u * u * (3 - 2 * u);              // slow start, slow finish
      const p = g.path(eased).map((v, i) => clamp(v, margin, (i ? 1 : aspect) - margin));
      const from = last || p;
      last = p;
      b.ax = from[0]; b.ay = from[1]; b.bx = p[0]; b.by = p[1];
      b.vx = (p[0] - from[0]) / dt; b.vy = (p[1] - from[1]) / dt;
      b.reach = g.reach; b.grip = 26;
      b.tip = g.tip; b.ink = g.ink; b.rate = g.inked ? 45 : 0;
      return b;
    }

    return { step, reset() { gesture = null; made = 0; } };
  }

  /**
   * The picture the page opens on: a few sets of rings, each made by letting drops fall on one
   * spot in turn. Returned as a list of whole drops to stamp, oldest first.
   */
  function opening(seed) {
    const rnd = root.Inks.rng(seed ^ 0x5bd1e995), out = [];
    const sites = [], count = 4 + Math.floor(rnd() * 2);
    for (let s = 0; s < count; s++) {
      // Spread the sites across the tank, with some scatter, rather than leave it to chance.
      const a = Math.floor(rnd() * INKS), b = rnd() < 0.5 ? CLEAR : (a + 1 + Math.floor(rnd() * (INKS - 1))) % INKS;
      sites.push({ x: (s + 0.5) / count + (rnd() - 0.5) * 0.12, y: mix(0.26, 0.74, s % 2 ? rnd() * 0.45 : 0.55 + rnd() * 0.45),
        inks: [a, b], n: 6 + Math.floor(rnd() * 7), r: mix(0.036, 0.058, rnd()) });
    }
    // Take turns between the sites, so each set of rings is squeezed by its neighbours' later drops.
    for (let i = 0; i < 12; i++) for (const s of sites) if (i < s.n) out.push({ x: s.x, y: s.y, r: s.r, ink: s.inks[i % 2] });
    return out;
  }

  root.Hands = { hand, opening, blank, INKS, CLEAR };
})(globalThis);
