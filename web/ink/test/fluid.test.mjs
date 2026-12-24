import test from 'node:test';
import assert from 'node:assert/strict';
import '../src/fluid.js';

const F = globalThis.Fluid;
const W = 48, H = 40, N = W * H;
const grid = fn => Float32Array.from({ length: N }, (_, k) => fn(k % W + 0.5, Math.floor(k / W) + 0.5));
const close = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ''} ${a} vs ${b}`);

// A smooth flow that squeezes and stretches: the kind of mess a brush stroke leaves behind.
const messyU = grid((x, y) => Math.sin(x * 0.31) * Math.cos(y * 0.23) + 0.4 * Math.sin(y * 0.5));
const messyV = grid((x, y) => Math.cos(x * 0.27 + 1) * Math.sin(y * 0.36) + 0.3 * Math.cos(x * 0.4));

test('bilinear sampling returns cell values at cell centres and blends between them', () => {
  const f = grid((x, y) => 3 * x - 2 * y);
  close(F.sample(f, W, H, 10.5, 7.5), 3 * 10.5 - 2 * 7.5, 1e-4);
  close(F.sample(f, W, H, 10.9, 7.2), 3 * 10.9 - 2 * 7.2, 1e-4, 'a linear field is reproduced exactly');
  close(F.sample(f, W, H, -50, 7.5), f[7 * W], 1e-6, 'clamped at the edge');
});

test('advection leaves a constant field constant, whatever the flow', () => {
  const flat = new Float32Array(N).fill(0.7);
  for (const scheme of [F.advect, F.maccormack]) {
    const out = scheme(flat, messyU, messyV, W, H, 2.5);
    assert.ok(out.every(x => Math.abs(x - 0.7) < 1e-6));
  }
});

test('advection with no flow changes nothing', () => {
  const f = grid((x, y) => Math.sin(x) + y);
  const still = new Float32Array(N);
  assert.deepEqual(F.advect(f, still, still, W, H, 1), f);
  assert.deepEqual(F.maccormack(f, still, still, W, H, 1), f);
});

test('advection moves ink downstream by speed x time', () => {
  const blob = grid((x, y) => Math.exp(-((x - 12) ** 2 + (y - 20) ** 2) / 18));
  const u = new Float32Array(N).fill(2), v = new Float32Array(N);
  let f = blob;
  for (let i = 0; i < 8; i++) f = F.maccormack(f, u, v, W, H, 1);      // 16 cells to the right
  let sum = 0, cx = 0;
  f.forEach((x, k) => { sum += x; cx += x * (k % W + 0.5); });
  close(cx / sum, 28, 0.1, 'centre of the blob');
});

test('MacCormack keeps a blob sharper than plain advection, and never overshoots', () => {
  const blob = grid((x, y) => Math.exp(-((x - 10) ** 2 + (y - 20) ** 2) / 6));
  const u = new Float32Array(N).fill(0.37), v = new Float32Array(N).fill(0.11);
  let plain = blob, sharp = blob;
  for (let i = 0; i < 60; i++) { plain = F.advect(plain, u, v, W, H, 1); sharp = F.maccormack(sharp, u, v, W, H, 1); }
  const peak = f => f.reduce((m, x) => Math.max(m, x), 0);
  console.log(`peak after 60 steps: plain ${peak(plain).toFixed(3)}, MacCormack ${peak(sharp).toFixed(3)} (started at ${peak(blob).toFixed(3)})`);
  assert.ok(peak(sharp) > peak(plain) * 1.5);
  assert.ok(sharp.every(x => x >= 0 && x <= peak(blob) + 1e-6), 'limited to the range it started with');
});

test('projection removes most of the divergence, and more with more iterations', () => {
  const before = F.rms(F.divergence(messyU, messyV, W, H));
  const left = n => { const { u, v } = F.project(messyU, messyV, W, H, n); return F.rms(F.divergence(u, v, W, H)); };
  const a = left(20), b = left(80), c = left(600);
  console.log(`rms divergence: ${before.toFixed(4)} -> ${a.toFixed(4)} (20 iterations), ${b.toFixed(4)} (80), ${c.toFixed(4)} (600)`);
  assert.ok(a < before * 0.5, 'the 20 iterations the page uses');
  assert.ok(b < a && c < b);
  assert.ok(c < before * 0.12);
});

test('projection leaves an incompressible whirl almost alone', () => {
  // A whirl built from a stream function is divergence-free, and this one is at rest near the walls.
  const psi = (x, y) => 40 * Math.exp(-((x - W / 2) ** 2 + (y - H / 2) ** 2) / 40);
  const u = grid((x, y) => (psi(x, y + 0.5) - psi(x, y - 0.5))), v = grid((x, y) => -(psi(x + 0.5, y) - psi(x - 0.5, y)));
  const out = F.project(u, v, W, H, 200);
  let change = 0, size = 0;
  for (let k = 0; k < N; k++) { change += (out.u[k] - u[k]) ** 2 + (out.v[k] - v[k]) ** 2; size += u[k] ** 2 + v[k] ** 2; }
  console.log(`whirl changed by ${(100 * Math.sqrt(change / size)).toFixed(2)}%`);
  assert.ok(Math.sqrt(change / size) < 0.03);
});

test('nothing flows through the walls after projection', () => {
  const { u, v } = F.project(messyU, messyV, W, H, 5);
  for (let j = 0; j < H; j++) { assert.equal(u[j * W], 0); assert.equal(u[j * W + W - 1], 0); }
  for (let i = 0; i < W; i++) { assert.equal(v[i], 0); assert.equal(v[(H - 1) * W + i], 0); }
});

test('curl is zero for a uniform stream and 2 x the spin rate for a rigid turn', () => {
  const flat = new Float32Array(N).fill(1);
  assert.ok(F.curl(flat, flat, W, H).every(x => x === 0));
  const u = grid((x, y) => -0.1 * (y - H / 2)), v = grid((x, y) => 0.1 * (x - W / 2));
  close(F.curl(u, v, W, H)[20 * W + 20], 0.2, 1e-6);
});

test('vorticity confinement tightens a whirl: its core spins faster, the same way round', () => {
  const u = grid((x, y) => -(y - H / 2) * Math.exp(-((x - W / 2) ** 2 + (y - H / 2) ** 2) / 30));
  const v = grid((x, y) => (x - W / 2) * Math.exp(-((x - W / 2) ** 2 + (y - H / 2) ** 2) / 30));
  const out = F.confine(u, v, W, H, 3, 1 / 60);
  // Circulation around the core: the sum of the vorticity within 4 cells of the centre.
  const core = (a, b) => F.curl(a, b, W, H).reduce((s, c, k) => s + (Math.hypot(k % W + 0.5 - W / 2, Math.floor(k / W) + 0.5 - H / 2) < 4 ? c : 0), 0);
  assert.ok(core(u, v) > 0);
  assert.ok(core(out.u, out.v) > core(u, v) * 1.001, `${core(out.u, out.v)} vs ${core(u, v)}`);
});

test("a spreading drop's outward flow has exactly the divergence of its source", () => {
  const S = 12, sigma = 0.04, h = 1e-5;
  const flow = (x, y) => { const r = Math.hypot(x, y), s = F.sourceSpeed(r, S, sigma); return [s * x / r, s * y / r]; };
  for (const [x, y] of [[0.01, 0.005], [0.03, -0.02], [0.05, 0.06], [-0.1, 0.02]]) {
    const div = (flow(x + h, y)[0] - flow(x - h, y)[0] + flow(x, y + h)[1] - flow(x, y - h)[1]) / (2 * h);
    close(div, S * Math.exp(-(x * x + y * y) / (sigma * sigma)), 1e-4, `at (${x}, ${y})`);
  }
  close(2 * Math.PI * 5 * F.sourceSpeed(5, S, sigma), Math.PI * S * sigma * sigma, 1e-9, 'far away, all the liquid passes through every circle');
  assert.equal(F.sourceSpeed(0, S, sigma), 0);
});

test('a whole drop pushes the water aside without squeezing it', () => {
  const C = [0.3, 0.4], R = 0.1;
  const [x, y] = F.dropMap(0.3 + 0.24, 0.4 + 0.07, ...C, R);
  close(Math.hypot(x - C[0], y - C[1]), Math.sqrt(0.24 ** 2 + 0.07 ** 2 + R * R), 1e-12, 'a ring at distance d moves to sqrt(d^2 + R^2)');
  const back = F.dropSource(x, y, ...C, R);
  close(back[0], 0.54, 1e-12); close(back[1], 0.47, 1e-12);
  assert.equal(F.dropSource(0.32, 0.41, ...C, R), null, 'inside the drop there is only new ink');
  // Area is preserved: the map's Jacobian determinant is 1 everywhere.
  const h = 1e-6;
  for (const [px, py] of [[0.35, 0.4], [0.1, 0.9], [0.31, 0.38]]) {
    const a = F.dropMap(px + h, py, ...C, R), b = F.dropMap(px - h, py, ...C, R), c = F.dropMap(px, py + h, ...C, R), d = F.dropMap(px, py - h, ...C, R);
    const det = ((a[0] - b[0]) * (c[1] - d[1]) - (a[1] - b[1]) * (c[0] - d[0])) / (4 * h * h);
    close(det, 1, 1e-5, `determinant at (${px}, ${py})`);
  }
});
