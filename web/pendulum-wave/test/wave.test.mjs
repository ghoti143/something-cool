import test from 'node:test';
import assert from 'node:assert/strict';
import '../src/wave.js';

const W = globalThis.Wave;
const near = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol;
/** Distance between two phases on the circle, in turns. */
const apart = (a, b) => { const d = Math.abs(a - b) % 1; return Math.min(d, 1 - d); };

const CYCLES = [20, 37.3, 60, 300], COUNTS = [4, 16, 24];

test('each pendulum makes one more whole swing per cycle than the last, the slowest at half a swing a second', () => {
  assert.deepEqual(W.swings(60, 4), [30, 31, 32, 33]);
  assert.deepEqual(W.swings(300, 3), [150, 151, 152]);
  for (const T of CYCLES) assert.ok(W.swings(T, 24).every(Number.isInteger));
});

test('realignment: every pendulum is back on the rail at exactly x = 1, 2, 3', () => {
  for (const T of CYCLES) for (const x of [0, 1, 2, 3, 250]) {
    for (const n of W.swings(T, 24)) {
      assert.equal(W.phase(n, x), 0);
      assert.equal(W.displacement(n, x), 1);
    }
  }
});

test('and at no other time: neighbours differ in phase by frac(x), so only a whole x aligns them', () => {
  const ns = W.swings(60, 16);
  for (let i = 1; i < 2000; i++) {
    const x = i / 2000 * 3;
    if (Number.isInteger(x)) { assert.equal(W.groupsAt(ns, x), 1); continue; }
    assert.ok(near(apart(W.phase(ns[5], x), W.phase(ns[4], x)), apart(x, 0), 1e-9));
    assert.ok(W.groupsAt(ns, x) > 1, `aligned at x = ${x}`);
  }
  assert.ok(W.groupsAt(ns, 0.9999, 1e-6) > 1, 'a hair before unison they are still spread out');
});

test('at x = p/q the row splits into q evenly spaced groups, sorted by swings mod q', () => {
  for (const count of COUNTS) for (const T of CYCLES) {
    const ns = W.swings(T, count);
    for (const { p, q, x } of W.moments(8)) {
      assert.equal(W.groupsAt(ns, x), Math.min(q, count), `${count} pendulums at ${p}/${q}`);
      for (const n of ns) assert.ok(apart(W.phase(n, x), ((n * p) % q) / q) < 1e-9);
      // members of a group really are together: same residue, same place
      for (const a of ns) for (const b of ns) {
        if ((a - b) % q === 0) assert.ok(near(W.displacement(a, x), W.displacement(b, x), 1e-9));
      }
    }
  }
});

test('half way: alternate pendulums are on opposite sides', () => {
  const ns = W.swings(60, 16);
  ns.forEach(n => assert.ok(near(W.displacement(n, 0.5), n % 2 ? -1 : 1, 1e-12)));
});

test('at x = 1/N the row holds exactly one wave: phases step by 1/N', () => {
  for (const count of COUNTS) {
    const ns = W.swings(60, count);
    ns.forEach((n, k) => assert.ok(apart(W.phase(n, 1 / count) - W.phase(ns[0], 1 / count), k / count) < 1e-9));
    assert.equal(W.groupsAt(ns, 1 / count), count);
  }
});

test('strikes in a window are exactly the analytic touches m / n', () => {
  for (const n of [2, 30, 45, 173]) {
    const got = W.strikesBetween(n, 0, 3);
    assert.equal(got.length, 3 * n);
    got.forEach((x, m) => {
      assert.equal(x, m / n);
      assert.ok(near(W.displacement(n, x), 1, 1e-9), 'it is on the rail');
      assert.ok(W.sinceStrike(n, x) < 1e-12 || near(W.sinceStrike(n, x), 1 / n, 1e-12));
    });
  }
  assert.deepEqual(W.strikesBetween(4, 0.25, 0.75), [0.25, 0.5]);    // closed at the start, open at the end
  assert.deepEqual(W.strikesBetween(4, 0.2500001, 0.5), []);
  assert.deepEqual(W.strikesBetween(30, -0.05, 0.04), [-1 / 30, 0, 1 / 30]);
});

test('consecutive windows of any size miss nothing and repeat nothing', () => {
  let seed = 12345;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  for (const T of CYCLES) for (const n of W.swings(T, 24)) {
    const start = rnd() * 0.3, got = [];
    let x = start;
    while (x < 2.5) {
      // window lengths like a 25 ms timer with jitter, the odd stall, and some that are empty
      const next = x + (rnd() < 0.05 ? 0 : (0.01 + rnd() * (rnd() < 0.02 ? 2 : 0.05)) / T);
      W.strikesBetween(n, x, next, got);
      x = next;
    }
    assert.deepEqual(got, W.strikesBetween(n, start, x));
    const first = Math.ceil(start * n);
    assert.deepEqual(got, got.map((_, i) => (first + i) / n), `n = ${n}`);
    assert.equal(new Set(got).size, got.length);
  }
});

test('windows that end exactly on a strike hand it to the next window, once', () => {
  for (const n of [30, 31, 37, 45]) {
    for (let m = 1; m < 3 * n; m++) {
      const edge = m / n;
      const a = W.strikesBetween(n, edge - 0.5 / n, edge), b = W.strikesBetween(n, edge, edge + 0.5 / n);
      assert.deepEqual([a, b], [[], [edge]]);
    }
  }
});

test('pendulums that strike together get bit-identical times, so the chord is one instant', () => {
  for (const T of CYCLES) {
    const ns = W.swings(T, 24);
    for (const { q, x } of W.moments(6)) {
      const hits = ns.map(n => W.strikesBetween(n, x - 1e-4, x + 1e-4));
      ns.forEach((n, k) => assert.deepEqual(hits[k], n % q === 0 ? [x] : [], `n = ${n} at ${x}`));
    }
    // the unison: everyone, at exactly 1
    ns.forEach(n => assert.deepEqual(W.strikesBetween(n, 1 - 1e-4, 1 + 1e-4), [1]));
  }
});

test('time since the last strike runs from 0 up to one swing, then starts again', () => {
  const n = 32;
  assert.equal(W.sinceStrike(n, 0), 0);
  assert.ok(near(W.sinceStrike(n, 0.01), 0.01));
  assert.ok(near(W.sinceStrike(n, 1 / n + 0.003), 0.003));
  assert.ok(near(W.sinceStrike(n, -0.002), 1 / n - 0.002), 'also when wound back past zero');
});

test('the moments are the fractions in lowest terms, in order', () => {
  assert.deepEqual(W.moments(4).map(m => `${m.p}/${m.q}`), ['0/1', '1/4', '1/3', '1/2', '2/3', '3/4']);
  assert.equal(W.moments(6).length, 12);
});

test('stepping to the next and previous moment, across the end of a cycle', () => {
  assert.deepEqual(W.neighbour(0.3, 4), { p: 1, q: 3, x: 1 / 3 });
  assert.deepEqual(W.neighbour(0.8, 4), { p: 0, q: 1, x: 1 });
  assert.deepEqual(W.neighbour(2.5, 4), { p: 2, q: 3, x: 2 + 2 / 3 });
  assert.deepEqual(W.neighbour(0.3, 4, -1), { p: 1, q: 4, x: 0.25 });
  assert.deepEqual(W.neighbour(0, 4, -1), { p: 3, q: 4, x: -0.25 });
  assert.deepEqual(W.neighbour(1.1, 4, -1), { p: 0, q: 1, x: 1 });
});

test('countdown to unison', () => {
  assert.equal(W.untilUnison(0, 60), 60);
  assert.equal(W.untilUnison(0.75, 60), 15);
  assert.equal(W.untilUnison(2.5, 90), 45);
  assert.equal(W.clock(75.2), '1:16');
  assert.equal(W.clock(60), '1:00');
  assert.equal(W.clock(0), '0:00');
});

test('note frequencies: equal temperament from A440', () => {
  assert.equal(W.midiToHz(69), 440);
  assert.ok(near(W.midiToHz(60), 261.6255653, 1e-6));
  assert.ok(near(W.midiToHz(81), 880, 1e-9));
});

test('every scale climbs, stays in its scale, and gains an octave per lap', () => {
  for (const s of W.scales.filter(s => s.steps)) {
    const f = Array.from({ length: 24 }, (_, k) => W.frequency(s, k));
    assert.ok(near(f[0], 110, 1e-9), `${s.name} starts on A2`);
    for (let k = 1; k < 24; k++) assert.ok(f[k] > f[k - 1]);
    for (let k = 0; k < 24; k++) {
      assert.ok(s.steps.includes((W.midiNote(s, k) - 45) % 12), `${s.name} note ${k}`);
      if (k + s.steps.length < 24) assert.ok(near(f[k + s.steps.length] / f[k], 2, 1e-9));
    }
    assert.ok(f[23] < 4200, `${s.name} tops out at ${f[23].toFixed(0)} Hz`);
  }
});

test('the harmonic series is whole multiples of 55 Hz', () => {
  const s = W.scaleById('harmonics');
  for (let k = 0; k < 24; k++) assert.ok(near(W.frequency(s, k), 55 * (k + 2), 1e-9));
  assert.equal(W.scaleById('nonsense').id, 'major');
});

test('real pendulum lengths: a seconds pendulum (0.5 Hz) is about 99.4 cm', () => {
  assert.ok(near(W.pendulumLength(0.5), 0.9936, 2e-4));
  assert.ok(near(W.pendulumLength(1) * 4, W.pendulumLength(0.5), 1e-12), 'twice as fast is a quarter the length');
});
