import test from 'node:test';
import assert from 'node:assert/strict';
import '../src/world.js';

const W = globalThis.World;
const a = { x: 100, y: 200, r: 80, hue: 1 }, b = { x: 900, y: 500, r: 60, hue: 4 };

test('the world is a pure function of time and positions, so every window agrees', () => {
  for (let i = 0; i < 50; i++) {
    assert.deepEqual(W.streamPoint(i, 12.5, a, b, {}), W.streamPoint(i, 12.5, a, b, {}));
    assert.deepEqual(W.orbPoint(i, 500, 12.5, a, {}), W.orbPoint(i, 500, 12.5, a, {}));
  }
});

test('moving every orb moves every particle by exactly the same amount', () => {
  const shift = o => ({ ...o, x: o.x + 37, y: o.y - 11 });
  for (let i = 0; i < 50; i++) {
    const p = W.streamPoint(i, 3, a, b, {}), q = W.streamPoint(i, 3, shift(a), shift(b), {});
    assert.ok(Math.abs(q.x - p.x - 37) < 1e-9 && Math.abs(q.y - p.y + 11) < 1e-9);
  }
});

test('streams begin and end at their orbs and stay in a bundle between', () => {
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  for (let i = 0; i < 2000; i++) {
    const p = W.streamPoint(i, i * 0.37, a, b, {});
    assert.ok(p.s >= 0 && p.s <= 1);
    const along = ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / len;
    const across = Math.abs((p.x - a.x) * (b.y - a.y) - (p.y - a.y) * (b.x - a.x)) / len;
    assert.ok(along > -1e-6 && along < len + 1e-6);
    assert.ok(across <= Math.sin(Math.PI * p.s) * 0.16 * len + 1e-6);
  }
});

test('particles flow both ways', () => {
  const s = i => [W.streamPoint(i, 10, a, b, {}).s, W.streamPoint(i, 10.1, a, b, {}).s];
  const [e0, e1] = s(4), [o0, o1] = s(5);
  assert.ok((e1 - e0 + 1) % 1 < 0.5 && (o0 - o1 + 1) % 1 < 0.5);
});

test('orb points stay on their sphere', () => {
  for (let i = 0; i < 500; i++) {
    const p = W.orbPoint(i, 500, 7, a, {});
    assert.ok(Math.hypot(p.x - a.x, p.y - a.y) <= a.r * 1.06 && Math.abs(p.z) <= 1);
  }
});

test('windows that go quiet are forgotten; links join every pair, plus pointers', () => {
  const peers = new W.Peers(1000);
  peers.hear({ id: 'b', x: 0, y: 0, w: 400, h: 300, hue: 1 }, 0);
  peers.hear({ id: 'a', x: 500, y: 0, w: 400, h: 300, hue: 2, px: 600, py: 100 }, 0);
  peers.hear({ id: 'c', x: 0, y: 400, w: 400, h: 300, hue: 3 }, 900);
  assert.deepEqual(peers.list(950).map(p => p.id), ['a', 'b', 'c']);
  const { orbs, links } = W.scene(peers.list(950));
  assert.equal(orbs.length, 3);
  assert.equal(links.length, 4);
  assert.deepEqual([orbs[0].x, orbs[0].y], [700, 150]);
  assert.deepEqual(peers.list(1500).map(p => p.id), ['c']);
});
