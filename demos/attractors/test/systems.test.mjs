import test from 'node:test';
import assert from 'node:assert/strict';
import '../src/systems.js';

const { list, rk4, analyze, SEEDS } = globalThis.Systems;

for (const sys of list) {
  test(`${sys.name}: the orbit stays bounded, and the analysis is sane`, () => {
    const a = analyze(sys);
    assert.ok([...a.center, a.radius, a.rate].every(Number.isFinite));
    assert.ok(a.radius > 0 && a.rate > 0);
    assert.equal(a.seeds.length, SEEDS * 3);
    let far = 0;
    for (let i = 0; i < a.seeds.length; i += 3) far = Math.max(far, Math.hypot(a.seeds[i], a.seeds[i + 1], a.seeds[i + 2]));
    assert.ok(far < 3.5, `seeds reach ${far} radii; particles are recycled at 4`);
  });

  test(`${sys.name}: it is chaotic (nearby orbits separate)`, () => {
    let p = sys.start, q;
    for (let i = 0; i < 4000; i++) p = rk4(sys, p, sys.h);
    q = [p[0] + 1e-9, p[1], p[2]];
    let gap = 0;
    for (let i = 0; i < 60000 && gap < 1e-3; i++) {
      p = rk4(sys, p, sys.h); q = rk4(sys, q, sys.h);
      gap = Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
    }
    assert.ok(gap >= 1e-3, `a 1e-9 nudge only grew to ${gap}`);
  });
}

test('analysing all seven is quick enough to do at page load', () => {
  const t = performance.now();
  list.forEach(analyze);
  const ms = performance.now() - t;
  console.log(`analysis: ${ms.toFixed(0)} ms`);
  assert.ok(ms < 1500);
});
