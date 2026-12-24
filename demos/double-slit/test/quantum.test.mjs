import test from 'node:test';
import assert from 'node:assert/strict';
import '../src/quantum.js';

const Q = globalThis.Quantum;
const close = (got, want, tol, what) => assert.ok(Math.abs(got - want) <= tol * Math.abs(want), `${what}: got ${got}, expected ${want} within ${tol * 100}%`);

test('every grid level runs below the stability limit, even on top of the tallest potential', () => {
  Q.LEVELS.forEach((_, level) => {
    const g = Q.grid(level);
    assert.ok(g.dt < 0.85 * Q.stableDt(g.dx, Q.V_MAX), `level ${level}: dt ${g.dt} vs limit ${Q.stableDt(g.dx, Q.V_MAX)}`);
    assert.equal(g.nx % 16, 0); assert.equal(g.ny % 16, 0);          // the page sums the grid in 4x4 blocks, twice
    close(g.nx * g.dx, Q.LX, 1e-12, 'domain width');
  });
});

test('free space: total probability is conserved over 1600 steps', () => {
  const sim = Q.simulation({ nx: 256, ny: 96, absorb: false }).launch({ x0: 50, y0: 40, kx: 0.5, ky: 0.05, sx: 8, sy: 8 });
  const start = sim.probability();
  close(start, 1, 1e-3, 'a launched packet holds probability 1');
  // Visscher's own density, R(t)^2 + I(t + dt/2) I(t - dt/2), is conserved to rounding error...
  const exact = () => {
    const before = sim.im.slice();
    sim.step();
    let sum = 0;
    for (let n = 0; n < sim.re.length; n++) sum += sim.re[n] ** 2 + sim.im[n] * before[n];
    return sum;
  };
  const first = exact();
  let worst = 0;
  for (let i = 0; i < 16; i++) {
    sim.step(99);
    worst = Math.max(worst, Math.abs(exact() / first - 1));
    close(sim.probability(), start, 1e-5, 'the measure the page shows');     // ...and R(t)^2 + I(t)^2, with I stepped back half a step, barely moves
  }
  console.log(`norm drift over 1600 steps: ${worst.toExponential(1)}`);
  assert.ok(worst < 1e-10, `drifted by ${worst}`);
});

test('a free packet moves at the group velocity hbar k / m', () => {
  const k = 0.4, sim = Q.simulation({ nx: 256, ny: 64, absorb: false }).launch({ x0: 60, y0: 32, kx: k, ky: 0, sx: 10, sy: 10 });
  const a = sim.moments();
  sim.step(1600);
  const b = sim.moments(), v = (b.x - a.x) / sim.time;
  console.log(`velocity ${v.toFixed(5)}; hbar k / m = ${k}`);
  close(v, k, 0.003, 'against hbar k / m');
  assert.ok(Math.abs(b.y - a.y) < 0.01, 'and it does not drift sideways');
});

test('a free packet spreads at the analytic rate', () => {
  const s0 = 6, sim = Q.simulation({ nx: 200, ny: 200, absorb: false }).launch({ x0: 100, y0: 100, kx: 0, ky: 0, sx: s0, sy: s0 });
  close(sim.moments().varX, s0 * s0, 0.01, 'starting variance');
  sim.step(1400);                                                       // t = 252: it grows to about 3.6x its width
  const want = s0 * s0 + (sim.time / (2 * s0)) ** 2, m = sim.moments();
  console.log(`variance after t = ${sim.time}: ${m.varX.toFixed(1)}; analytic ${want.toFixed(1)}`);
  close(m.varX, want, 0.02, 'variance along x');
  close(m.varY, want, 0.02, 'variance along y');
});

test('tunnelling: less gets through a taller barrier, and the totals add up', () => {
  const k = 0.6, energy = k * k / 2, through = [];
  for (const height of [0, 0.5, 1, 1.4, 2.5].map(f => f * energy)) {
    const sim = Q.simulation({ nx: 320, ny: 48, absorb: false, field: { bx: 160.5, bw: 2.5, bv: height } });       // five cells wide
    sim.launch({ x0: 80, y0: 24, kx: k, ky: 0, sx: 16, sy: 1e4 }).step(1350);      // sy huge: a plane wave across y
    const all = sim.probability(), right = sim.probability(163) / all, left = sim.probability(0, 158) / all;
    close(left + right, 1, 0.02, 'reflected + transmitted');
    through.push(right);
  }
  console.log(`transmission at V/E = 0, 0.5, 1, 1.4, 2.5: ${through.map(t => t.toFixed(3)).join(', ')}`);
  for (let i = 1; i < through.length; i++) assert.ok(through[i] < through[i - 1], `barrier ${i} let more through than barrier ${i - 1}`);
  assert.ok(through[0] > 0.995, 'no barrier: everything passes');
  assert.ok(through[3] > 0.01 && through[3] < 0.5, 'a barrier above the energy still leaks: that is tunnelling');
  // Plane-wave formula for a rectangular barrier, V > E: T = 1 / (1 + V^2 sinh^2(kappa w) / (4 E (V - E))).
  const V = 1.4 * energy, kappa = Math.sqrt(2 * (V - energy)), T = 1 / (1 + V * V * Math.sinh(kappa * 5) ** 2 / (4 * energy * (V - energy)));
  close(through[3], T, 0.15, 'against the textbook formula');
});

test('hard walls hold everything; the absorbing border swallows what reaches it', () => {
  const p = { x0: 60, y0: 48, kx: 0.6, ky: 0, sx: 10, sy: 12 };
  const boxed = Q.simulation({ nx: 192, ny: 96, absorb: false, walls: x => x > 120 && x < 126 }).launch(p).step(1700);
  close(boxed.probability(), 1, 1e-4, 'probability with a wall in the way');
  assert.ok(boxed.probability(126) < 1e-8, 'nothing gets behind a hard wall');
  for (const k of [0.35, 0.6, 0.85]) {
    // Long enough to reach the border on the right, too short for anything thrown back to reach the one on the left.
    const open = Q.simulation({ nx: 192, ny: 96 }).launch({ ...p, kx: k }).step(Math.round(200 / k / 0.18));
    const left = open.probability();
    console.log(`k = ${k}: ${(left * 100).toFixed(3)}% reflected by the absorbing border`);
    assert.ok(left < 0.005, `k = ${k}: ${left} came back`);
  }
});

test('harmonic well: a coherent state returns to where it started after one period', () => {
  const omega = 0.02, A = 30, s = Math.sqrt(0.5 / omega);
  const sim = Q.simulation({ nx: 128, ny: 128, absorb: false, field: { w2: omega * omega / 2, cx: 64, cy: 64 } });
  sim.launch({ x0: 64 - A, y0: 64, kx: 0, ky: 0.3, sx: s, sy: s });
  const steps = Math.round(2 * Math.PI / omega / sim.dt);
  sim.step(steps >> 1);
  const half = sim.moments();
  assert.ok(Math.abs(half.x - (64 + A)) < 1.5, `half a period: x = ${half.x}, expected ${64 + A}`);
  close(half.varX, s * s, 0.05, 'it keeps its width');
  sim.step(steps - (steps >> 1));
  const full = sim.moments();
  assert.ok(Math.hypot(full.x - (64 - A), full.y - 64) < 1.5, `one period: back at (${full.x}, ${full.y})`);
});

test('scenes: slits are where they should be, and every scene is launchable', () => {
  const mask = Q.rasterize(Q.slitWall(2, 56, 10)), open = [];
  for (let j = 0; j < Q.LY; j++) if (!mask[j * Q.LX + Q.WALL_X]) open.push(j);
  assert.equal(open.length, 20);
  assert.equal(open[10] - open[0], 56);
  assert.equal((open[0] + open[19] + 1) / 2, Q.LY / 2);
  for (const s of Q.presets) {
    const walls = Q.wallsFrom(Q.rasterize(s.walls(s.d)));
    assert.ok(!walls(s.packet.x0, s.packet.y0), `${s.name}: the packet starts inside a wall`);
    assert.ok(s.k * s.k / 2 < Q.V_MAX);
  }
});

test('fringe measurement recovers a known spacing, and refuses when there is no pattern', () => {
  const dy = 0.75, profile = Float64Array.from({ length: 400 }, (_, i) => {
    const y = i * dy - 150;
    return Math.cos(Math.PI * y / 41.3) ** 2 * Math.exp(-y * y / 2e4);
  });
  close(Q.measureFringes(profile, dy).spacing, 41.3, 0.01, 'spacing');
  assert.equal(Q.measureFringes(profile.map((_, i) => Math.exp(-((i - 200) ** 2) / 900)), dy), null);
  assert.equal(Q.measureFringes(new Float64Array(100), dy), null);
});

test('detections follow the distribution they are drawn from', () => {
  const hits = Q.sampleHits([0, 1, -5, 3], 20000, Q.random(7)), bins = [0, 0, 0, 0];
  for (const h of hits) bins[Math.floor(h)]++;
  assert.equal(bins[0] + bins[2], 0);
  close(bins[3] / bins[1], 3, 0.06, 'ratio of the two live bins');
  assert.deepEqual(Q.sampleHits([0, 0], 5, Q.random(1)), []);
});

test('the real thing: two slits give fringes spaced by wavelength x distance / separation', () => {
  const scene = Q.presets[0], g = Q.grid(0), k = scene.k;
  const sim = Q.simulation({ ...g, walls: Q.wallsFrom(Q.rasterize(scene.walls(scene.d))), detector: Q.DETECTOR });
  sim.launch({ ...scene.packet, kx: k, ky: 0 }).step(Math.round(1050 / g.dt));
  const arrived = sim.screen.reduce((a, b) => a + b, 0) * g.dx;
  const found = Q.measureFringes(sim.screen, g.dx);
  const want = Q.fringeSpacing(2 * Math.PI / k, Q.DETECTOR - Q.WALL_X, scene.d);
  console.log(`fringe spacing ${found && found.spacing.toFixed(1)}; predicted ${want.toFixed(1)}; ${(arrived * 100).toFixed(1)}% reached the detector; ${(sim.probability() * 100).toFixed(2)}% still in the box`);
  assert.ok(found, 'no fringes found');
  close(found.spacing, want, 0.05, 'spacing');
  assert.ok(arrived > 0.02 && arrived < 0.5);
});
