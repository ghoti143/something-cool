import test from 'node:test';
import assert from 'node:assert/strict';
import '../src/inks.js';
import '../src/hands.js';

const { Inks, Hands } = globalThis;
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} vs ${b}`);

test('every palette has a ground and four inks that can be told apart', () => {
  assert.ok(Inks.list.length >= 3);
  for (const p of Inks.list) {
    assert.match(p.ground, /^#[0-9a-f]{6}$/);
    assert.equal(p.inks.length, Hands.INKS);
    const all = [p.ground, ...p.inks].map(Inks.linear);
    for (let i = 0; i < all.length; i++) for (let j = 0; j < i; j++) {
      assert.ok(Math.hypot(...all[i].map((c, k) => Inks.encode(c) - Inks.encode(all[j][k]))) > 0.15, `${p.name}: ${i} and ${j} are too alike`);
    }
  }
});

test('hex to linear light and back', () => {
  assert.deepEqual(Inks.linear('#000000'), [0, 0, 0]);
  assert.deepEqual(Inks.linear('#ffffff'), [1, 1, 1]);
  close(Inks.linear('#808080')[0], 0.2158605, 1e-6);
  for (const v of [0, 1, 17, 128, 254, 255]) close(Inks.encode(Inks.linear('#' + v.toString(16).padStart(2, '0').repeat(3))[1]) * 255, v, 1e-6);
});

test('transparent ink: none shows the ground, a full dose on white shows the ink, two inks multiply', () => {
  const ground = Inks.linear('#f1e9d8'), inks = Inks.list[0].inks.map(Inks.linear);
  assert.deepEqual(Inks.transparent(ground, inks, [0, 0, 0, 0]), ground);
  Inks.transparent([1, 1, 1], inks, [0, 1, 0, 0]).forEach((c, k) => close(c, inks[1][k], 1e-12));
  const a = Inks.transparent(ground, inks, [0, 1, 0, 0]), b = Inks.transparent(ground, inks, [0, 0, 1, 0]), both = Inks.transparent(ground, inks, [0, 1, 1, 0]);
  both.forEach((c, k) => { close(c, a[k] * b[k] / ground[k], 1e-12); assert.ok(c <= Math.min(a[k], b[k])); });
});

test('opaque paint: none shows the ground, a thick coat hides it, even pale paint on a dark ground', () => {
  const p = Inks.list.find(q => q.opaque), ground = Inks.linear(p.ground), inks = p.inks.map(Inks.linear);
  assert.deepEqual(Inks.opaque(ground, inks, [0, 0, 0, 0]), ground);
  const coat = Inks.opaque(ground, inks, [1, 0, 0, 0]);
  coat.forEach((c, k) => close(c, inks[0][k], 0.02));
  assert.ok(Inks.luminance(coat) > Inks.luminance(ground) * 10);
});

test('the random number generator repeats for a seed and is roughly uniform', () => {
  const a = Inks.rng(42), b = Inks.rng(42), c = Inks.rng(43);
  const xs = Array.from({ length: 4000 }, () => a());
  assert.deepEqual(xs.slice(0, 50), Array.from({ length: 50 }, () => b()));
  assert.notEqual(xs[0], c());
  assert.ok(xs.every(x => x >= 0 && x < 1));
  close(xs.reduce((s, x) => s + x) / xs.length, 0.5, 0.03);
});

for (const aspect of [16 / 9, 0.5]) {
  test(`the hands stay in the tank and keep a sane pace (aspect ${aspect.toFixed(2)})`, () => {
    const hand = Hands.hand(5), dt = 1 / 60, seen = { drops: 0, strokes: 0, lifted: 0, clear: 0 };
    let fastest = 0;
    for (let i = 0; i < 60 * 240; i++) {
      const b = hand.step(dt, aspect);
      if (!b) { seen.lifted++; continue; }
      for (const [x, y] of [[b.ax, b.ay], [b.bx, b.by]]) assert.ok(x > 0 && x < aspect && y > 0 && y < 1, `brush at ${x}, ${y}`);
      assert.ok(Number.isInteger(b.ink) && b.ink >= Hands.CLEAR && b.ink < Hands.INKS);
      assert.ok(b.reach > 0 && b.tip > 0 && b.rate >= 0 && b.source >= 0);
      close(Math.hypot(b.bx - b.ax - b.vx * dt, b.by - b.ay - b.vy * dt), 0, 1e-9);
      fastest = Math.max(fastest, Math.hypot(b.vx, b.vy));
      seen[b.source > 0 ? 'drops' : 'strokes']++;
      if (b.ink === Hands.CLEAR) seen.clear++;
    }
    console.log(`4 minutes of one hand: ${JSON.stringify(seen)}, fastest ${fastest.toFixed(2)} tank heights a second`);
    assert.ok(seen.drops > 300 && seen.strokes > 300 && seen.lifted > 300 && seen.clear > 0);
    assert.ok(fastest > 0.2 && fastest < 3);
  });
}

test('a hand repeats exactly for a seed, and differs between seeds', () => {
  const run = seed => { const h = Hands.hand(seed), out = []; for (let i = 0; i < 2000; i++) out.push(h.step(1 / 60, 1.6)); return JSON.stringify(out); };
  assert.equal(run(9), run(9));
  assert.notEqual(run(9), run(10));
});

test('the opening picture: several sets of rings, drops alternating at each site, all inside the tank', () => {
  for (let seed = 0; seed < 40; seed++) {
    const drops = Hands.opening(seed), sites = new Map();
    for (const d of drops) {
      assert.ok(d.x > 0.03 && d.x < 0.97 && d.y > 0.2 && d.y < 0.8 && d.r > 0.02 && d.r < 0.07);
      const key = d.x + ',' + d.y;
      sites.set(key, [...(sites.get(key) || []), d.ink]);
    }
    assert.ok(sites.size >= 4);
    for (const inks of sites.values()) {
      assert.ok(inks.length >= 5);
      for (let i = 1; i < inks.length; i++) assert.notEqual(inks[i], inks[i - 1], 'two drops of one ink in a row would merge into one');
      assert.ok(inks[0] >= 0);
    }
    assert.deepEqual(Hands.opening(seed), drops);
  }
});
