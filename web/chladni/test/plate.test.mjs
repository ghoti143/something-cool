import test from 'node:test';
import assert from 'node:assert/strict';
import '../src/plate.js';

const P = globalThis.Plate;

test('the diagonals are always nodal lines', () => {
  for (const [n, m] of [[1, 2], [3, 5], [2.4, 6.1]]) {
    for (let x = 0; x <= 1; x += 0.05) assert.ok(Math.abs(P.displacement(n, m, x, x)) < 1e-12);
  }
  for (const [n, m] of [[1, 3], [2, 4], [3, 7]]) {          // n + m even: the other diagonal too
    for (let x = 0; x <= 1; x += 0.05) assert.ok(Math.abs(P.displacement(n, m, x, 1 - x)) < 1e-12);
  }
});

test('whole-number modes are symmetric through the centre, and mirror-symmetric when n + m is even', () => {
  for (const [n, m] of [[1, 2], [3, 4], [2, 7], [1, 3], [2, 6]]) {
    for (const [x, y] of [[0.13, 0.4], [0.31, 0.77], [0.05, 0.92]]) {
      const s = Math.abs(P.displacement(n, m, x, y));
      assert.ok(Math.abs(Math.abs(P.displacement(n, m, 1 - x, 1 - y)) - s) < 1e-12);
      if ((n + m) % 2 === 0) assert.ok(Math.abs(Math.abs(P.displacement(n, m, 1 - x, y)) - s) < 1e-12);
    }
  }
});

test('the lookup tables agree with the formula', () => {
  const t = P.tables(3, 5);
  for (const [x, y] of [[0.2, 0.7], [0.55, 0.1], [0.9, 0.9]]) {
    const ix = Math.round(x * P.TABLE), iy = Math.round(y * P.TABLE);
    const s = 0.5 * (t.cn[ix] * t.cm[iy] - t.cm[ix] * t.cn[iy]);
    assert.ok(Math.abs(s - P.displacement(3, 5, ix / P.TABLE, iy / P.TABLE)) < 1e-6);
  }
});

test('shaken sand gathers on the nodal lines and stays on the plate', () => {
  const count = 20000, rand = P.random(7), grains = new Float32Array(count * 2).map(() => rand());
  const t = P.tables(3, 5);
  const moving = () => {
    let sum = 0;
    for (let i = 0; i < count; i++) sum += Math.abs(P.displacement(3, 5, grains[2 * i], grains[2 * i + 1]));
    return sum / count;
  };
  const before = moving();
  for (let i = 0; i < 400; i++) P.shake(grains, count, t, 0.05, rand);
  const after = moving();
  console.log(`mean plate motion under a grain: ${before.toFixed(3)} -> ${after.toFixed(3)}`);
  assert.ok(after < before * 0.3);
  assert.ok(grains.every(v => v >= 0 && v <= 1));
});

test('higher modes sound higher', () => {
  assert.ok(P.pitch(1, 2) < P.pitch(2, 3) && P.pitch(2, 3) < P.pitch(3, 5) && P.pitch(3, 5) < P.pitch(8, 9));
  assert.ok(P.pitch(1, 2) > 60 && P.pitch(8, 9) < 1000);
});

test('shaking 150,000 grains fits easily in a frame', () => {
  const count = 150000, rand = P.random(1), grains = new Float32Array(count * 2).map(() => rand()), t = P.tables(4, 7);
  for (let i = 0; i < 20; i++) P.shake(grains, count, t, 0.03, rand);
  const start = performance.now();
  for (let i = 0; i < 50; i++) P.shake(grains, count, t, 0.03, rand);
  const ms = (performance.now() - start) / 50;
  console.log(`shake: ${ms.toFixed(2)} ms`);
  assert.ok(ms < 8);
});
