import test from 'node:test';
import assert from 'node:assert/strict';
import '../src/flock.js';
import '../src/scene.js';

const { Flock, Scene } = globalThis;
const dist = (p, i, j) => Math.hypot(p[i * 3] - p[j * 3], p[i * 3 + 1] - p[j * 3 + 1], p[i * 3 + 2] - p[j * 3 + 2]);
const speed = (f, i) => Math.hypot(f.vel[i * 3], f.vel[i * 3 + 1], f.vel[i * 3 + 2]);

/** A flock with nothing acting on it but the three boid rules: no wander, no eddies, no roost. */
function bare(birds) {
  const f = Flock.create({ capacity: birds.length });
  Object.assign(f.params, { noise: 0, swirl: 0, mood: 0, floor: -1e9 });
  Object.assign(f.params.roost, { rx: 1e6, ry: 1e6, rz: 1e6, gather: 0 });
  Flock.setCount(f, birds.length);
  birds.forEach(([p, v], i) => { f.pos.set(p, i * 3); f.vel.set(v, i * 3); f.id[i] = i; });
  return f;
}
/** Sorting moves birds around; find one again by its identity. */
const find = (f, id) => f.id.indexOf(id);

/** A flock in its roost, as the page makes it. */
function inRoost(count, seed, aspect = 16 / 9) {
  const f = Flock.create({ capacity: count, seed });
  Object.assign(f.params.roost, Scene.roost(Scene.camera(aspect), count));
  f.params.stride = 2;
  Flock.setCount(f, count);
  return f;
}

// ---------------------------------------------------------------- the grid

function sameAsBruteForce(f) {
  Flock.sort(f);
  const n = f.count, out = new Int32Array(n), r = f.params.radius;
  let pairs = 0;
  for (let i = 0; i < n; i++) {
    const found = Array.from(out.subarray(0, Flock.neighbours(f, i, out))).sort((a, b) => a - b);
    const truth = [];
    for (let j = 0; j < n; j++) if (j !== i && dist(f.pos, i, j) < r) truth.push(j);
    assert.deepEqual(found, truth, `bird ${i}`);
    pairs += truth.length;
  }
  return pairs;
}

test('the grid finds exactly the neighbours a brute-force search finds', () => {
  const f = inRoost(1500, 11);
  for (let i = 0; i < 120; i++) Flock.step(f, 1 / 60);      // a real, clumpy flock rather than uniform noise
  const pairs = sameAsBruteForce(f);
  assert.ok(pairs > 1500, `only ${pairs} pairs: the test flock is too sparse to mean much`);
});

test('...also when birds are crammed into a few cells, or strewn far beyond the grid limits', () => {
  const crammed = bare(Array.from({ length: 400 }, (_, i) => [[Math.sin(i) * 2.5, Math.cos(i * 1.7) * 2.5, Math.sin(i * 2.3) * 2.5], [8, 0, 0]]));
  assert.ok(sameAsBruteForce(crammed) > 10000);
  assert.ok(crammed.grid.nx * crammed.grid.ny * crammed.grid.nz <= 27);
  // 600 m of birds in a line along each axis, about 1.5 m apart: far more cells than the grid allows.
  const line = axis => Array.from({ length: 400 }, (_, i) => { const p = [Math.sin(i), Math.cos(i), Math.sin(i * 3)]; p[axis] += i * 1.5; return [p, [8, 0, 0]]; });
  const strewn = bare([...line(0), ...line(1), ...line(2)]);
  const pairs = sameAsBruteForce(strewn);
  assert.ok(strewn.grid.nx * strewn.grid.size < 500 && strewn.grid.ny * strewn.grid.size < 500, 'the grid should have hit its limits');
  assert.ok(pairs > 1000);
});

test('the steering pass sees the same pairs, when nothing limits it', () => {
  const f = inRoost(1200, 5);
  for (let i = 0; i < 100; i++) Flock.step(f, 1 / 60);
  f.params.stride = 1; f.params.maxNeighbours = 1e9;
  const pairs = sameAsBruteForce(f);                         // leaves the flock sorted
  Flock.steer(f, 1 / 60);
  assert.equal(f.pairs, pairs);
  assert.ok(f.checks >= pairs && f.checks < 1200 * 1200 / 4, `${f.checks} distance tests`);
});

test('sorting keeps every bird, and each keeps its own position and velocity', () => {
  const f = inRoost(800, 2);
  const before = new Map();
  for (let i = 0; i < 800; i++) before.set(f.id[i], [...f.pos.subarray(i * 3, i * 3 + 3), ...f.vel.subarray(i * 3, i * 3 + 3), f.aux[i * 2]]);
  Flock.sort(f);
  assert.equal(new Set(f.id.subarray(0, 800)).size, 800);
  for (let i = 0; i < 800; i++) {
    assert.deepEqual([...f.pos.subarray(i * 3, i * 3 + 3), ...f.vel.subarray(i * 3, i * 3 + 3), f.aux[i * 2]], before.get(f.id[i]));
  }
  for (let c = 0; c < f.grid.nx * f.grid.ny * f.grid.nz; c++) assert.ok(f.start[c] <= f.start[c + 1]);
});

// ---------------------------------------------------------------- the three rules

test('separation: two birds flying too close move apart', () => {
  const f = bare([[[0, 50, 0], [10, 0, 0]], [[0, 50, 0.3], [10, 0, 0]]]);
  const gaps = [];
  for (let i = 0; i < 240; i++) { Flock.step(f, 1 / 60); if (i % 20 === 19) gaps.push(dist(f.pos, 0, 1)); }
  assert.ok(gaps[0] > 0.3, `gap after a third of a second: ${gaps[0]}`);
  assert.ok(gaps.at(-1) > 0.75 * f.params.sepRadius, `gap after 4 s: ${gaps.at(-1)}`);
  assert.ok(gaps.at(-1) < f.params.radius, 'cohesion should keep them together');
});

test('alignment: a bird turns to its neighbours\' heading', () => {
  const sheet = [];                                          // a sheet of birds wide enough that it can't fly out of it
  for (let a = -12; a <= 12; a++) for (let b = -12; b <= 12; b++) sheet.push([[a * 1.1, 50, b * 1.1], [10, 0, 0]]);
  const f = bare([[[0, 50.9, 0], [8, 0, 6]], ...sheet]);     // bird 0 is flying 37 degrees across the others
  const angle = () => { const i = find(f, 0); return Math.acos(f.vel[i * 3] / speed(f, i)) * 180 / Math.PI; };
  const first = angle(), seen = [];
  for (let i = 0; i < 120; i++) { Flock.step(f, 1 / 60); if (i % 30 === 29) seen.push(angle()); }
  assert.equal(Math.round(first), 37);
  assert.ok(seen.every((a, k) => a < (k ? seen[k - 1] : first)) && seen.at(-1) < 5, `angle to the sheet's heading: ${seen.map(a => a.toFixed(1))}`);
});

test('cohesion: a bird at the edge of a group drifts in', () => {
  const group = [];
  for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) group.push([[a, 50, b], [10, 0, 0]]);
  const f = bare([[[1, 50, 3.8], [10, 0, 0]], ...group]);
  f.params.separation = 0;                                   // so that only cohesion moves it sideways
  f.params.alignment = 0;
  const side = () => f.pos[find(f, 0) * 3 + 2];
  for (let i = 0; i < 60; i++) Flock.step(f, 1 / 60);
  assert.ok(side() < 3.5, `started 3.8 m to the side, now ${side()}`);
});

test('speeds stay between the limits, whatever happens', () => {
  const f = inRoost(3000, 9);
  f.params.mood = 1;
  Object.assign(f.params.predator, { active: true, x: f.params.roost.x, y: f.params.roost.y, z: f.params.roost.z, radius: 40, strength: 160 });
  const { minSpeed, maxSpeed } = f.params;
  for (let s = 0; s < 240; s++) {
    Flock.step(f, s % 7 ? 1 / 60 : 1 / 30);
    for (let i = 0; i < f.count; i++) {
      const v = speed(f, i);
      assert.ok(v > minSpeed - 1e-3 && v < maxSpeed + 1e-3, `step ${s}, bird ${i}: ${v} m/s`);
    }
  }
});

// ---------------------------------------------------------------- the flock as a whole

test('the flock stays in its roost, in the picture and above the ground, for five minutes', () => {
  const cam = Scene.camera(16 / 9), f = inRoost(2500, 4), r = f.params.roost, horizon = -Math.tan(cam.pitch) * cam.f;
  let worst = 0, lowest = Infinity, unseen = 0, samples = 0;
  for (let s = 0; s < 18000; s++) {
    Flock.step(f, 1 / 60);
    if (s % 600 === 599) {
      for (let i = 0; i < f.count; i++) {
        const x = f.pos[i * 3], y = f.pos[i * 3 + 1], z = f.pos[i * 3 + 2], q = Math.hypot((x - r.x) / r.rx, (y - r.y) / r.ry, (z - r.z) / r.rz);
        assert.ok(Number.isFinite(q));
        const p = Scene.project(cam, x, y, z);
        if (Math.abs(p.x) > 1 || p.y > 1 || p.y < horizon) unseen++;
        worst = Math.max(worst, q); lowest = Math.min(lowest, y);
        samples++;
      }
    }
  }
  console.log(`furthest bird: ${worst.toFixed(2)} roost radii; out of the picture: ${(unseen / samples * 100).toFixed(2)}% of the time; lowest: ${lowest.toFixed(1)} m`);
  assert.ok(worst < 3.5, `a bird reached ${worst} roost radii`);
  assert.ok(unseen / samples < 0.02);
  assert.ok(lowest > 0, 'a bird went below the ground');
});

test('birds flee the falcon', () => {
  const f = inRoost(3000, 6), c = [0, 0, 0];
  for (let i = 0; i < 300; i++) Flock.step(f, 1 / 60);
  for (let i = 0; i < f.count; i++) for (let k = 0; k < 3; k++) c[k] += f.pos[i * 3 + k] / f.count;
  const near = () => { let n = 0; for (let i = 0; i < f.count; i++) if (Math.hypot(f.pos[i * 3] - c[0], f.pos[i * 3 + 1] - c[1], f.pos[i * 3 + 2] - c[2]) < 8) n++; return n; };
  // Find the busiest spot near the middle to put the falcon in.
  let best = 0;
  for (let i = 0; i < f.count; i += 50) {
    const old = c.slice();
    for (let k = 0; k < 3; k++) c[k] = f.pos[i * 3 + k];
    if (near() > best) best = near(); else c.splice(0, 3, ...old);
  }
  assert.ok(best > 20, `only ${best} birds near the busiest sampled spot`);
  Object.assign(f.params.predator, { active: true, x: c[0], y: c[1], z: c[2], radius: 16 });
  for (let i = 0; i < 45; i++) Flock.step(f, 1 / 60);
  assert.ok(near() < best * 0.15, `${best} birds within 8 m before, ${near()} after 0.75 s`);
});

test('one bird\'s alarm crosses the flock as a wave, faster than a bird flies, then dies out', () => {
  const f = inRoost(4000, 3);
  f.params.mood = 0;                                         // nothing takes fright by itself
  for (let i = 0; i < 300; i++) Flock.step(f, 1 / 60);
  const alarmed = since => { let n = 0; for (let i = 0; i < f.count; i++) if (f.aux[i * 2 + 1] > since) n++; return n; };
  assert.equal(alarmed(0), 0);
  // Start at one end of the flock, and see how far from that spot the alarm has got 1.5 s later.
  let a = 0;
  for (let i = 0; i < f.count; i++) if (f.pos[i * 3] < f.pos[a * 3]) a = i;
  const origin = Array.from(f.pos.subarray(a * 3, a * 3 + 3)), t0 = f.time;
  Flock.startle(f, a);
  for (let i = 0; i < 90; i++) Flock.step(f, 1 / 60);
  let reach = 0;
  for (let i = 0; i < f.count; i++) {
    if (f.aux[i * 2 + 1] >= t0 && f.aux[i * 2 + 1] <= f.time) reach = Math.max(reach, Math.hypot(f.pos[i * 3] - origin[0], f.pos[i * 3 + 1] - origin[1], f.pos[i * 3 + 2] - origin[2]));
  }
  for (let i = 0; i < 90; i++) Flock.step(f, 1 / 60);
  const share = alarmed(t0 - 1e-3) / f.count;
  console.log(`alarm travelled ${reach.toFixed(0)} m in 1.5 s (${(reach / 1.5).toFixed(0)} m/s; birds fly at up to ${f.params.maxSpeed}); it reached ${(share * 100).toFixed(0)}% of the flock`);
  assert.ok(reach / 1.5 > f.params.maxSpeed * 1.5, 'a wave, not a bird carrying the news');
  assert.ok(share > 0.25);
  for (let i = 0; i < 300; i++) Flock.step(f, 1 / 60);       // five seconds on, nobody is still passing it round
  assert.equal(alarmed(f.time - 1), 0);
});

test('the flock can grow and shrink while flying, and a seed repeats exactly', () => {
  const run = () => {
    const f = inRoost(500, 21);
    f.capacity = 500;
    for (let i = 0; i < 30; i++) Flock.step(f, 1 / 60);
    Flock.setCount(f, 200);
    for (let i = 0; i < 30; i++) Flock.step(f, 1 / 60);
    Flock.setCount(f, 480);
    for (let i = 0; i < 30; i++) Flock.step(f, 1 / 60);
    return f;
  };
  const f = run(), g = run();
  assert.equal(f.count, 480);
  assert.ok(f.pos.subarray(0, 480 * 3).every(Number.isFinite) && f.vel.subarray(0, 480 * 3).every(Number.isFinite));
  assert.deepEqual(f.pos, g.pos);
  Flock.setCount(f, 1e9);
  assert.equal(f.count, 500, 'never more than the capacity');
});

test('a step for 20,000 birds is quick enough for 60 frames a second', () => {
  const f = inRoost(20000, 8);
  for (let i = 0; i < 120; i++) Flock.step(f, 1 / 60);
  const times = [];
  let checks = 0;
  for (let i = 0; i < 60; i++) { const t = performance.now(); Flock.step(f, 1 / 60); times.push(performance.now() - t); checks += f.checks; }
  times.sort((a, b) => a - b);
  const median = times[30];
  console.log(`20,000 birds: ${median.toFixed(2)} ms a step (median), ${(checks / 60 / 1e6).toFixed(2)} million distance tests a step, ${(checks / 60 / median / 1e3).toFixed(0)} million a second`);
  assert.ok(median < 16.7, `${median} ms`);
});

// ---------------------------------------------------------------- the camera

test('the camera: unproject undoes project, and the horizon is where the sky shader draws it', () => {
  const cam = Scene.camera(16 / 9);
  for (const [x, y, d] of [[0, 0, 100], [-0.8, 0.6, 40], [0.95, -0.3, 300]]) {
    const p = Scene.unproject(cam, x, y, d), back = Scene.project(cam, ...p);
    assert.ok(Math.abs(back.x - x) < 1e-9 && Math.abs(back.y - y) < 1e-9 && Math.abs(back.depth - d) < 1e-9);
  }
  const far = Scene.project(cam, 0, cam.eyeY, 1e7);          // a point at eye height, very far away
  assert.ok(Math.abs(far.y + Math.tan(cam.pitch) * cam.f) < 1e-6);
  const r = Scene.ray(cam, 0.3, -0.2);
  assert.ok(Math.abs(Math.hypot(...r) - 1) < 1e-12);
});

for (const aspect of [0.5, 0.875, 16 / 9, 3]) {
  test(`the roost fits in the picture, above the horizon, at aspect ${aspect.toFixed(2)}`, () => {
    const cam = Scene.camera(aspect), horizon = -Math.tan(cam.pitch) * cam.f;
    for (const count of [1000, 20000, 60000]) {
      const r = Scene.roost(cam, count);
      for (const [sx, sy, sz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
        const p = Scene.project(cam, r.x + sx * r.rx, r.y + sy * r.ry, r.z + sz * r.rz);
        assert.ok(Math.abs(p.x) < 0.9 && p.y < 0.95 && p.y > horizon + 0.05, `${count} birds: (${p.x.toFixed(2)}, ${p.y.toFixed(2)})`);
      }
      assert.ok(r.y - r.ry > 5, 'the roost should clear the ground');
    }
  });
}
