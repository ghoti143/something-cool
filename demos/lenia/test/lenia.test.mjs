import test from 'node:test';
import assert from 'node:assert/strict';
import '../src/lenia.js';
import '../src/species.js';

const { kernel, growth, world, step, measure, gap, stamp } = globalThis.Lenia;
const { list, fit, populate } = globalThis.Species;
const gliders = list.filter(s => s.scene === 'shoal'), soups = list.filter(s => s.scene === 'soup');

/** Net movement of the centre of mass over n generations, following it in short hops across the wrap. */
function travel(wd, sp, n) {
  let p = measure(wd), x = 0, y = 0;
  for (let i = 1; i <= n; i++) {
    step(wd, sp);
    if (i % 5 === 0 || i === n) {
      const q = measure(wd);
      let dx = q.x - p.x, dy = q.y - p.y;
      dx -= Math.round(dx / wd.w) * wd.w; dy -= Math.round(dy / wd.h) * wd.h;
      x += dx; y += dy; p = q;
    }
  }
  return { x, y, distance: Math.hypot(x, y), heading: Math.atan2(y, x), mass: p.mass };
}
const turn = (a, b) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));

test('kernel: weights sum to 1, lie within R, and are mirror-symmetric', () => {
  for (const sp of list) {
    const k = sp.kernel, seen = new Map();
    let sum = 0;
    for (let i = 0; i < k.count; i++) {
      const [dx, dy, w] = k.taps.subarray(i * 3, i * 3 + 3);
      assert.ok(Math.hypot(dx, dy) < sp.R && w > 0);
      sum += w; seen.set(dx + ',' + dy, w);
    }
    assert.ok(Math.abs(sum - 1) < 1e-5, `${sp.name}: sums to ${sum}`);
    for (const [key, w] of seen) {
      const [dx, dy] = key.split(',').map(Number);
      assert.equal(seen.get(-dx + ',' + dy), w);
      assert.equal(seen.get(dy + ',' + dx), w);
    }
    assert.ok(k.count > 150 && k.count < 480, `${sp.name}: ${k.count} taps`);
  }
});

test('kernel: the taps that are trimmed away carry almost none of the weight', () => {
  const full = kernel(13, [1], 0), trimmed = kernel(13, [1]);
  const kept = new Set();
  for (let i = 0; i < trimmed.count; i++) kept.add(trimmed.taps[i * 3] + ',' + trimmed.taps[i * 3 + 1]);
  let lost = 0;
  for (let i = 0; i < full.count; i++) if (!kept.has(full.taps[i * 3] + ',' + full.taps[i * 3 + 1])) lost += full.taps[i * 3 + 2];
  console.log(`trimmed kernel: ${trimmed.count} of ${full.count} taps, dropping ${(lost * 100).toFixed(2)}% of the weight`);
  assert.ok(trimmed.count < full.count * 0.8 && lost < 0.004);
});

test('growth: +1 at mu, -1 far away, symmetric about mu', () => {
  assert.equal(growth(0.15, 0.15, 0.015), 1);
  assert.ok(growth(0, 0.15, 0.015) < -0.999999 && growth(0.4, 0.15, 0.015) < -0.999999);
  assert.ok(Math.abs(growth(0.14, 0.15, 0.015) - growth(0.16, 0.15, 0.015)) < 1e-12);
  assert.ok(Math.abs(growth(0.165, 0.15, 0.015) - (2 * Math.exp(-0.5) - 1)) < 1e-12);
});

test('step: an empty world stays empty, values stay in 0..1, and the world really is a torus', () => {
  const sp = list[0], blank = world(40, 40);
  step(blank, sp);
  assert.ok(blank.a.every(v => v === 0));

  // The same creature placed mid-world and placed across the corner must evolve identically.
  const a = world(64, 56), b = world(64, 56);
  stamp(a, sp.cells, 30, 30);
  stamp(b, sp.cells, 30 + 33, 30 + 27);
  for (let i = 0; i < 40; i++) { step(a, sp); step(b, sp); }
  let worst = 0;
  for (let y = 0; y < 56; y++) {
    for (let x = 0; x < 64; x++) worst = Math.max(worst, Math.abs(a.a[y * 64 + x] - b.a[(y + 27) % 56 * 64 + (x + 33) % 64]));
  }
  assert.ok(worst < 1e-5, `shifted copies differ by ${worst}`);
  assert.ok(a.a.every(v => v >= 0 && v <= 1));
  assert.ok(measure(a).mass > 50);
});

test('step: skipping cells with nothing in reach gives exactly the same result as adding up every tap', () => {
  const sp = list[0], fast = world(70, 60), slow = world(70, 60);
  for (const wd of [fast, slow]) { stamp(wd, sp.cells, 20, 20); stamp(wd, sp.cells, 66, 5, 2); }
  const k = sp.kernel;
  for (let n = 0; n < 30; n++) {
    step(fast, sp);
    const next = new Float32Array(slow.a.length);
    for (let y = 0; y < 60; y++) {
      for (let x = 0; x < 70; x++) {
        let sum = 0;
        for (let i = 0; i < k.count; i++) sum += k.taps[i * 3 + 2] * slow.a[(y + k.taps[i * 3 + 1] + 60) % 60 * 70 + (x + k.taps[i * 3] + 70) % 70];
        next[y * 70 + x] = Math.min(1, Math.max(0, slow.a[y * 70 + x] + growth(sum, sp.mu, sp.sigma) / sp.T));
      }
    }
    slow.a = next;
  }
  assert.deepEqual(fast.a, slow.a);
});

test('Orbium: the published cells and parameters give a glider that is still swimming after 1000 generations', () => {
  const sp = list[0];
  assert.deepEqual([sp.R, sp.T, sp.mu, sp.sigma, sp.rings], [13, 10, 0.15, 0.015, [1]]);
  const wd = world(96, 96);
  stamp(wd, sp.cells, 48, 48);
  const masses = [], legs = [];
  for (let leg = 0; leg < 5; leg++) {
    const t = travel(wd, sp, 200);
    masses.push(t.mass); legs.push(t);
  }
  console.log(`Orbium: mass ${masses.map(m => m.toFixed(1)).join(', ')}; ${(legs[4].distance / 200).toFixed(3)} cells per generation`);
  for (const m of masses) assert.ok(Math.abs(m / sp.unit - 1) < 0.05, `mass ${m}`);
  for (const t of legs) {
    assert.ok(t.distance > 100, `moved only ${t.distance} cells in 200 generations`);
    assert.ok(turn(t.heading, sp.heading) < 0.05, `heading ${t.heading}, listed as ${sp.heading}`);
  }
});

for (const sp of gliders) {
  test(`${sp.name}: survives being turned to any angle, and swims the way it was pointed`, () => {
    for (let k = 0; k < 8; k++) {
      const angle = 0.2 + k * 0.785, wd = world(72, 72);
      stamp(wd, sp.cells, 36, 36, angle - sp.heading);       // exactly what the creature brush does
      for (let i = 0; i < 150; i++) step(wd, sp);            // let the resampled copy settle
      const t = travel(wd, sp, 250);
      assert.ok(Math.abs(t.mass / sp.unit - 1) < 0.08, `angle ${angle}: mass ${t.mass}`);
      assert.ok(t.distance > 20, `angle ${angle}: moved ${t.distance}`);
      assert.ok(turn(t.heading, angle) < 0.2, `angle ${angle}: went ${t.heading}`);
    }
  });

  for (const [seed, w, h] of [[1, 184, 104], [2, 104, 208]]) {
    test(`${sp.name}: the opening shoal (seed ${seed}, ${w} x ${h}) is intact and moving after 500 generations`, () => {
      const wd = world(w, h), count = populate(wd, sp, seed);
      assert.ok(count >= 4, `only ${count} creatures`);
      const start = measure(wd).mass;
      for (let leg = 0; leg < 2; leg++) {
        for (let i = 0; i < 230; i++) step(wd, sp);
        const t = travel(wd, sp, 20);
        const each = t.mass / count / sp.unit;
        console.log(`${sp.name} ${w}x${h}: ${count} creatures, ${each.toFixed(3)} of a creature's mass each at generation ${wd.age}, moved ${t.distance.toFixed(1)} cells in 20`);
        assert.ok(each > 0.92 && each < 1.1, `mass per creature ${each} (started at ${start / count / sp.unit})`);
        assert.ok(t.distance > 1.5, `the shoal moved only ${t.distance} cells in 20 generations`);
      }
    });
  }
}

for (const sp of soups) {
  test(`${sp.name}: the soup neither dies nor fills the slide, and is still changing after 500 generations`, () => {
    const wd = world(152, 96);
    populate(wd, sp, 5);
    const shares = [];
    for (let leg = 0; leg < 2; leg++) {
      for (let i = 0; i < 240; i++) step(wd, sp);
      const before = Float32Array.from(wd.a);
      for (let i = 0; i < 10; i++) step(wd, sp);
      const mass = measure(wd).mass;
      let change = 0;
      for (let i = 0; i < before.length; i++) change += Math.abs(before[i] - wd.a[i]);
      shares.push(mass / before.length);
      console.log(`${sp.name}: ${(shares[leg] * 100).toFixed(1)}% of the slide at generation ${wd.age}, ${(change / mass * 100).toFixed(0)}% of it rearranged in 10 generations`);
      assert.ok(shares[leg] > 0.08 && shares[leg] < 0.35);
      assert.ok(change / mass > 0.15, `only ${change / mass} of the matter moved`);
    }
    assert.ok(Math.abs(shares[1] / shares[0] - 1) < 0.15, 'the amount of matter is still drifting');
  });
}

test('populate: the same seed gives the same slide, and shoal members keep clear of one another', () => {
  for (const sp of list) {
    const a = world(200, 120), b = world(200, 120), c = world(200, 120);
    populate(a, sp, 7); populate(b, sp, 7); populate(c, sp, 8);
    assert.deepEqual(a.a, b.a);
    assert.notDeepEqual(a.a, c.a);
    // Two creatures only feel each other when some cell has both within R, so centres this far apart are safe.
    if (sp.apart) assert.ok(sp.apart >= Math.hypot(sp.cells.length, sp.cells[0].length) / 2 * 2 * 0.72 + sp.R, sp.name);
  }
});

test('fit: world sizes respect the cell budget, the window shape and the minimum size', () => {
  for (const [w, h] of [[1280, 720], [390, 780], [700, 900], [3840, 2160], [2000, 300]]) {
    for (const budget of [20000, 60000, 110000]) {
      const [cw, ch] = fit(w, h, budget);
      assert.ok(Math.min(cw, ch) >= 104, `${w}x${h}: ${cw}x${ch}`);
      if (Math.min(cw, ch) > 104) {
        assert.ok(cw * ch <= budget * 1.01, `${cw}x${ch} exceeds ${budget}`);
        assert.ok(Math.abs(cw / ch / (w / h) - 1) < 0.02);
      }
    }
  }
  assert.deepEqual(fit(1280, 720, 110000), [320, 180]);
  assert.deepEqual(fit(390, 780, 60000), [104, 208]);
});

test('measure and gap: positions wrap correctly', () => {
  const wd = world(50, 40);
  wd.a[0] = 1; wd.a[49] = 1;                                 // two cells either side of the x wrap
  const m = measure(wd);
  assert.equal(m.mass, 2);
  assert.ok(Math.abs(m.x - 49.5) < 1e-6 && m.y < 1e-6, `centre at ${m.x}, ${m.y}`);
  assert.ok(Math.abs(gap({ x: 1, y: 1 }, { x: 49, y: 39 }, 50, 40) - Math.hypot(2, 2)) < 1e-12);
});
