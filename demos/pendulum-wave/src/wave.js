/*
 * The maths of a pendulum wave, with no DOM and no audio in it, so node can test it.
 *
 * Time is measured in cycles: x = 0 is unison, x = 1 is the next unison. Pendulum k makes
 * n = base + k whole swings per cycle, so its phase is simply frac(n * x). Everything on screen
 * and everything you hear is a pure function of x: nothing is stepped or accumulated, so the
 * pendulums cannot drift and must realign when x reaches a whole number.
 */
(function (root) {
  'use strict';

  const TAU = Math.PI * 2;
  const frac = v => v - Math.floor(v);
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);

  // ---------------------------------------------------------------- tuning

  const TEMPO = 0.5;        // swings per second of the slowest pendulum, whatever the cycle length
  const GRAVITY = 9.80665;  // m/s², standard gravity

  /** Whole swings per cycle for each of `count` pendulums: base, base + 1, base + 2, ... */
  function swings(cycleSeconds, count) {
    const base = Math.max(2, Math.round(cycleSeconds * TEMPO));
    return Array.from({ length: count }, (_, k) => base + k);
  }

  /** Length in metres of a real (small-angle) pendulum that swings `hz` times a second. */
  const pendulumLength = hz => GRAVITY / (TAU * hz) ** 2;

  // ---------------------------------------------------------------- motion

  /** Where in its swing a pendulum is, in turns: 0 = touching the rail, 0.5 = far side. */
  const phase = (n, x) => frac(n * x);

  /** Displacement from the centre line, from +1 (on the rail) to -1. */
  const displacement = (n, x) => Math.cos(TAU * frac(n * x));

  /** Cycles since this pendulum last touched the rail. Multiply by the cycle length for seconds. */
  const sinceStrike = (n, x) => frac(n * x) / n;

  // ---------------------------------------------------------------- strikes

  /*
   * A pendulum touches the rail whenever n * x is a whole number m, that is at x = m / n.
   * This returns those times for xa <= x < xb. The window is half-open and the test for
   * membership is the same comparison on the same number (m / n) at both ends, so chopping time
   * into consecutive windows of any sizes yields every strike exactly once. Because m / n is a
   * correctly rounded division, two pendulums that strike together (16/48 and 17/51, say) get
   * bit-identical times.
   */
  function strikesBetween(n, xa, xb, out = []) {
    let m = Math.ceil(xa * n) + 0;      // + 0 turns -0 into 0
    while ((m - 1) / n >= xa) m--;      // xa * n may have rounded across a whole number
    while (m / n < xa) m++;
    for (; m / n < xb; m++) out.push(m / n);
    return out;
  }

  // ---------------------------------------------------------------- patterns

  /*
   * At x = p/q (in lowest terms) a pendulum's phase is frac(n p / q), which depends only on
   * n mod q. So the row falls into q groups, each group in step, the groups evenly spaced.
   * q = 1 is unison; q = 2 is every other pendulum on opposite sides; and so on.
   */
  function moments(maxQ) {
    const list = [];
    for (let q = 1; q <= maxQ; q++) {
      for (let p = 0; p < q; p++) if (gcd(p, q) === 1) list.push({ p, q, x: p / q });
    }
    return list.sort((a, b) => a.x - b.x);
  }

  /** The first moment strictly after x (or before it, with dir = -1), as an unwrapped x. */
  function neighbour(x, maxQ, dir = 1, eps = 1e-9) {
    const whole = Math.floor(x), f = x - whole, list = moments(maxQ);
    if (dir > 0) {
      const m = list.find(m => m.x > f + eps);
      return m ? { ...m, x: whole + m.x } : { p: 0, q: 1, x: whole + 1 };
    }
    const m = list.slice().reverse().find(m => m.x < f - eps);
    return m ? { ...m, x: whole + m.x } : { ...list[list.length - 1], x: whole - 1 + list[list.length - 1].x };
  }

  /** How many distinct phases the pendulums occupy at x (phases closer than tol count as one). */
  function groupsAt(ns, x, tol = 1e-6) {
    const ph = ns.map(n => phase(n, x)).sort((a, b) => a - b);
    let groups = 0;
    for (let i = 0; i < ph.length; i++) {
      const prev = i ? ph[i - 1] : ph[ph.length - 1] - 1;   // the circle wraps
      if (ph[i] - prev > tol) groups++;
    }
    return Math.max(1, groups);
  }

  /** Seconds until the next unison. */
  const untilUnison = (x, cycleSeconds) => (Math.floor(x) + 1 - x) * cycleSeconds;

  // ---------------------------------------------------------------- notes

  const ROOT = 45;            // MIDI A2, 110 Hz: the longest pendulum's note
  const scales = [
    { id: 'major', name: 'Major pentatonic', steps: [0, 2, 4, 7, 9] },
    { id: 'minor', name: 'Minor pentatonic', steps: [0, 3, 5, 7, 10] },
    { id: 'hirajoshi', name: 'Hirajoshi', steps: [0, 2, 3, 7, 8] },
    { id: 'dorian', name: 'Dorian', steps: [0, 2, 3, 5, 7, 9, 10] },
    { id: 'whole', name: 'Whole tone', steps: [0, 2, 4, 6, 8, 10] },
    { id: 'harmonics', name: 'Harmonic series', steps: null },
  ];
  const scaleById = id => scales.find(s => s.id === id) || scales[0];

  const midiToHz = m => 440 * 2 ** ((m - 69) / 12);

  /** MIDI note of pendulum k: climb the scale one step per pendulum, an octave per lap. */
  const midiNote = (scale, k) => ROOT + 12 * Math.floor(k / scale.steps.length) + scale.steps[k % scale.steps.length];

  /** Pitch of pendulum k in Hz. The harmonic series is harmonics 2, 3, 4, ... of A1 (55 Hz). */
  function frequency(scale, k) {
    return scale.steps ? midiToHz(midiNote(scale, k)) : midiToHz(ROOT - 12) * (k + 2);
  }

  /** 75.2 -> "1:16". Rounds up, so a countdown reaches 0:00 only at the moment itself. */
  function clock(seconds) {
    const s = Math.max(0, Math.ceil(seconds - 1e-6));
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }

  root.Wave = {
    TEMPO, frac, swings, pendulumLength, phase, displacement, sinceStrike, strikesBetween,
    moments, neighbour, groupsAt, untilUnison, scales, scaleById, midiToHz, midiNote, frequency, clock,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
