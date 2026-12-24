import test from 'node:test';
import assert from 'node:assert/strict';
import '../src/optics.js';
import '../src/scene.js';

const O = globalThis.Optics, S = globalThis.Scene;
const near = (a, b, eps = 1e-9, msg) => assert.ok(Math.abs(a - b) <= eps, msg || `${a} is not within ${eps} of ${b}`);
const nearVec = (a, b, eps = 1e-9) => a.forEach((v, i) => near(v, b[i], eps, `[${a}] vs [${b}]`));

// A small repeatable random number generator, so failures can be reproduced.
function rng(seed) {
  return () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const randomDir = r => { const z = 2 * r() - 1, a = 2 * Math.PI * r(), s = Math.sqrt(1 - z * z); return [s * Math.cos(a), s * Math.sin(a), z]; };

test('ray–sphere: head-on, grazing, missing, from inside, and behind', () => {
  near(O.raySphere([0, 0, 5], [0, 0, -1], [0, 0, 0], 1), 4);
  near(O.raySphere([0, 0, 0], [0, 0, -1], [0, 0, 0], 1), 1);                 // from the centre: the far wall
  assert.equal(O.raySphere([0, 1.001, 5], [0, 0, -1], [0, 0, 0], 1), O.INF);
  assert.equal(O.raySphere([0, 0, 5], [0, 0, 1], [0, 0, 0], 1), O.INF);      // pointing away
  near(O.raySphere([0, 0.6, 5], [0, 0, -1], [0, 0, 0], 1), 5 - 0.8);         // a 3-4-5 triangle
});

test('ray–sphere: every hit lies on the sphere, and a ray leaving the surface does not hit it again', () => {
  const r = rng(1);
  for (let i = 0; i < 2000; i++) {
    const c = [r() * 4 - 2, r() * 4 - 2, r() * 4 - 2], rad = 0.2 + r() * 2;
    const o = [r() * 10 - 5, r() * 10 - 5, r() * 10 - 5], d = randomDir(r);
    const t = O.raySphere(o, d, c, rad);
    if (t === O.INF) continue;
    const p = O.add(o, O.mul(d, t));
    near(O.len(O.sub(p, c)), rad, 1e-9);
    const n = O.norm(O.sub(p, c));
    if (O.dot(d, n) < -0.05) assert.equal(O.raySphere(O.add(p, O.mul(n, 1e-6)), O.reflect(d, n), c, rad), O.INF);
  }
});

test('box and cylinder: hits lie on the surface and the normal faces outwards there', () => {
  const r = rng(2);
  let boxHits = 0, cylHits = 0;
  for (let i = 0; i < 4000; i++) {
    const o = O.mul(randomDir(r), 6), d = O.norm(O.sub([r() - 0.5, r() - 0.5, r() - 0.5], o));
    const half = [0.5, 1.25, 0.7], rot = 0.6;
    const b = O.rayBox(o, d, [0, 0, 0], half, rot);
    if (b.t < O.INF) {
      boxHits++;
      const p = O.add(o, O.mul(d, b.t));
      const local = [Math.cos(rot) * p[0] - Math.sin(rot) * p[2], p[1], Math.sin(rot) * p[0] + Math.cos(rot) * p[2]];
      near(Math.max(...local.map((v, k) => Math.abs(v) / half[k])), 1, 1e-9);      // on a face, not beyond one
      near(O.len(b.n), 1, 1e-12);
      assert.ok(O.dot(b.n, d) < 0, 'seen from outside, the normal faces the viewer');
    }
    const c = O.rayCylinder(o, d, [0, 0, 0], 0.86, 0.3);
    if (c.t < O.INF) {
      cylHits++;
      const p = O.add(o, O.mul(d, c.t)), radial = Math.hypot(p[0], p[2]);
      assert.ok(radial <= 0.86 + 1e-9 && Math.abs(p[1]) <= 0.3 + 1e-9);
      assert.ok(Math.abs(radial - 0.86) < 1e-9 || Math.abs(Math.abs(p[1]) - 0.3) < 1e-9, 'on the side or on a cap');
      assert.ok(O.dot(c.n, d) < 0);
    }
  }
  assert.ok(boxHits > 500 && cylHits > 300, `${boxHits} box and ${cylHits} cylinder hits`);
});

test('the paper sweep has no gaps and no crease', () => {
  const wallZ = -9, R = 4, r = rng(3);
  for (let i = 0; i < 4000; i++) {                 // from inside the studio, every ray going down or back lands on it
    const o = [r() * 10 - 5, 0.2 + r() * 6, -4 + r() * 14], d = randomDir(r);
    const h = O.rayBackdrop(o, d, wallZ, R);
    if (d[1] < -0.02 || d[2] < -0.02) assert.ok(h.t < O.INF, `ray from [${o}] along [${d}] fell through`);
    if (h.t === O.INF) continue;
    const p = O.add(o, O.mul(d, h.t));
    assert.ok(p[1] > -1e-9 && p[2] > wallZ - 1e-9);
    near(O.len(h.n), 1, 1e-9);
    assert.ok(O.dot(h.n, d) < 1e-9, 'the normal faces into the room');
  }
  // Where the curve meets the floor and the wall, its normal is theirs.
  const low = O.rayBackdrop([0, 2, 0], O.norm([0, -2 + 1e-4, wallZ + R - 1e-4]), wallZ, R);
  nearVec(low.n, [0, 1, 0], 1e-3);
  const high = O.rayBackdrop([0, 2, 0], O.norm([0, R - 2 - 1e-4, wallZ + 1e-7]), wallZ, R);
  nearVec(high.n, [0, 0, 1], 1e-2);
});

test('Schlick: f0 head-on, 1 at a glancing angle, and in between it only rises', () => {
  const f0 = O.f0FromIor(1.5);
  near(f0, 0.04, 1e-12);
  near(O.schlick(1, f0), f0, 1e-15);
  near(O.schlick(0, f0), 1, 1e-15);
  for (let c = 1; c > 0; c -= 0.01) assert.ok(O.schlick(c - 0.01, f0) > O.schlick(c, f0));
  // It is an approximation: check it against the exact Fresnel equations for glass.
  for (let deg = 0; deg <= 85; deg += 5) {
    const ci = Math.cos(deg * Math.PI / 180), st = Math.sin(deg * Math.PI / 180) / 1.5, ct = Math.sqrt(1 - st * st);
    const rs = ((ci - 1.5 * ct) / (ci + 1.5 * ct)) ** 2, rp = ((ct - 1.5 * ci) / (ct + 1.5 * ci)) ** 2;
    near(O.schlick(ci, f0), (rs + rp) / 2, 0.045, `Schlick is off by more than 0.045 at ${deg}°`);
  }
});

test("Snell's law: n₁ sin θ₁ = n₂ sin θ₂, in the plane of incidence, unit length", () => {
  const r = rng(4), n = [0, 1, 0];
  for (let i = 0; i < 2000; i++) {
    const d = randomDir(r);
    if (d[1] > -1e-3) continue;                                       // must arrive from above
    for (const [n1, n2] of [[1, 1.5], [1.5, 1], [1, 1.33], [1.33, 1.5]]) {
      const out = O.refract(d, n, n1 / n2);
      const sin1 = Math.hypot(d[0], d[2]);
      if (n1 * sin1 / n2 > 1) { assert.equal(out, null); continue; }
      assert.ok(out, 'a ray below the critical angle must get through');
      near(O.len(out), 1, 1e-12);
      near(n1 * sin1, n2 * Math.hypot(out[0], out[2]), 1e-12);
      assert.ok(out[1] < 0, 'it carries on downwards');
      near(O.dot(O.cross(d, n), out), 0, 1e-12, 'bent out of the plane of incidence');
    }
  }
});

test('refraction: straight through head-on, and total internal reflection past the critical angle', () => {
  nearVec(O.refract([0, -1, 0], [0, 1, 0], 1 / 1.5), [0, -1, 0]);
  const critical = Math.asin(1 / 1.5);                                // 41.8° for glass
  const at = a => [Math.sin(a), -Math.cos(a), 0];
  assert.ok(O.refract(at(critical - 0.01), [0, 1, 0], 1.5));
  assert.equal(O.refract(at(critical + 0.01), [0, 1, 0], 1.5), null);
  near(O.dielectric(Math.cos(critical + 0.01), 1.5, 1.5), 1);
  near(O.dielectric(1, 1.5, 1.5), 0.04, 1e-12);                       // the same 4% leaving as entering
  near(O.dielectric(1, 1 / 1.5, 1.5), 0.04, 1e-12);
  // Light is reversible: the share reflected at an interface is the same from either side.
  const inAir = 0.9, sinGlass = Math.sqrt(1 - inAir * inAir) / 1.5, inGlass = Math.sqrt(1 - sinGlass * sinGlass);
  near(O.dielectric(inAir, 1 / 1.5, 1.5), O.dielectric(inGlass, 1.5, 1.5), 1e-12);
});

test('cosine-weighted hemisphere: unit vectors, mean height 2/3, mean height squared 1/2, no sideways lean', () => {
  const r = rng(5), n = 200000;
  let z = 0, z2 = 0, x = 0, y = 0;
  for (let i = 0; i < n; i++) {
    const v = O.cosineSample(r(), r());
    near(O.len(v), 1, 1e-9);
    assert.ok(v[2] >= 0);
    z += v[2]; z2 += v[2] * v[2]; x += v[0]; y += v[1];
  }
  near(z / n, 2 / 3, 0.003);               // E[cos θ] = ∫ cos θ · (cos θ / π) dω = 2/3
  near(z2 / n, 1 / 2, 0.003);
  near(x / n, 0, 0.005); near(y / n, 0, 0.005);
});

test('concentric disk: uniform over the unit disk', () => {
  const r = rng(6), n = 100000;
  let inner = 0, r2 = 0;
  for (let i = 0; i < n; i++) {
    const [x, y] = O.concentricDisk(r(), r()), d2 = x * x + y * y;
    assert.ok(d2 <= 1 + 1e-12);
    r2 += d2; if (d2 < 0.25) inner++;
  }
  near(inner / n, 0.25, 0.005);            // the inner half-radius disk holds a quarter of the area
  near(r2 / n, 0.5, 0.005);
});

test('microfacet sampling: unit normals above the surface, a mirror when smooth, and it conserves energy', () => {
  const r = rng(7);
  nearVec(O.sampleVNDF(O.norm([0.3, 0.2, 0.9]), 1e-6, 1e-6, 0.3, 0.7), [0, 0, 1], 1e-5);
  for (const [ax, ay] of [[0.2, 0.2], [0.05, 0.5], [0.6, 0.1]]) {
    for (const v of [[0, 0, 1], O.norm([0.7, 0, 0.7]), O.norm([0.1, 0.95, 0.2])]) {
      // The weight of each sample is G1 of the outgoing direction (zero if it dips below the
      // surface). Its mean is the fraction of light reflected by a white surface: never more than 1.
      let sum = 0;
      const n = 20000;
      for (let i = 0; i < n; i++) {
        const h = O.sampleVNDF(v, ax, ay, r(), r());
        near(O.len(h), 1, 1e-9);
        assert.ok(h[2] >= 0 && O.dot(v, h) >= -1e-9, 'a visible normal faces the viewer');
        const l = O.reflect(O.mul(v, -1), h);
        if (l[2] > 1e-5) { const g = O.smithG1(l, ax, ay); assert.ok(g > 0 && g <= 1); sum += g; }
      }
      assert.ok(sum / n <= 1 && sum / n > 0.5, `albedo ${sum / n} for alpha ${ax}, ${ay}`);
    }
  }
});

test('the low-discrepancy sequence covers the unit interval more evenly than chance', () => {
  for (let k = 0; k < 4; k++) {
    const bins = new Array(64).fill(0), n = 6400;
    for (let i = 0; i < n; i++) { const u = O.rSequence(i, k, 12345 * (k + 1)); assert.ok(u >= 0 && u < 1); bins[Math.floor(u * 64)]++; }
    assert.ok(Math.max(...bins) - Math.min(...bins) <= 16, `dimension ${k}: bins range ${Math.min(...bins)}–${Math.max(...bins)}, expected 100 each (chance alone would spread them over about 75–125)`);
  }
  near(O.rSequence(1, 0), 0.8566748838545029, 1e-9);                  // 1/φ₄, φ₄ the root of x⁵ = x + 1
  near(1.1673039782614187 ** 5, 1.1673039782614187 + 1, 1e-12);
});

test('camera: the centre ray looks at the target, the frame is square to it, and the field of view is right', () => {
  const fov = 2 * Math.atan(12 / 52), target = [0.1, 0.85, 0];       // a 52 mm lens on a 36 x 24 mm sensor
  for (const [az, el] of [[0, 0.2], [-0.3, 0.15], [1.2, 1.0], [-1.39, 0.03]]) {
    const cam = O.camera({ az, el, dist: 10.5, target, fov, aspect: 1.5 });
    near(O.len(O.sub(cam.eye, target)), 10.5, 1e-12);
    const c = O.cameraRay(cam, 0, 0);
    nearVec(O.add(c.o, O.mul(c.d, 10.5)), target, 1e-12);
    for (const a of [cam.fwd, cam.right, cam.up]) near(O.len(a), 1, 1e-12);
    near(O.dot(cam.fwd, cam.right), 0, 1e-12); near(O.dot(cam.fwd, cam.up), 0, 1e-12); near(O.dot(cam.right, cam.up), 0, 1e-12);
    near(cam.right[1], 0, 1e-12, 'the horizon is level');
    assert.ok(cam.up[1] > 0);
    near(Math.acos(O.dot(O.cameraRay(cam, 0, 1).d, O.cameraRay(cam, 0, -1).d)), fov, 1e-12);
    near(Math.acos(O.dot(O.cameraRay(cam, 1, 0).d, O.cameraRay(cam, -1, 0).d)), 2 * Math.atan(18 / 52), 1e-12);
    assert.ok(O.dot(O.cameraRay(cam, 1, 0).d, cam.right) > 0 && O.dot(O.cameraRay(cam, 0, 1).d, cam.up) > 0);
  }
  nearVec(O.camera({ az: 0, el: 0, dist: 5, target: [0, 0, 0], fov, aspect: 1 }).eye, [0, 0, 5], 1e-12);
});

test('thin lens: every ray for one pixel meets at the plane of focus, and spreads elsewhere', () => {
  const cam = O.camera({ az: -0.25, el: 0.16, dist: 10.5, target: [0.1, 0.85, 0], fov: 0.45, aspect: 1.78 });
  const r = rng(8), focus = 9.3, radius = 0.093;                     // f/2.8
  for (let i = 0; i < 200; i++) {
    const x = r() * 2 - 1, y = r() * 2 - 1;
    const pin = O.cameraRay(cam, x, y);
    const sharp = O.add(pin.o, O.mul(pin.d, focus / O.dot(pin.d, cam.fwd)));
    near(O.dot(O.sub(sharp, cam.eye), cam.fwd), focus, 1e-9);
    const [lx, ly] = O.concentricDisk(r(), r());
    const ray = O.lensRay(cam, x, y, lx, ly, radius, focus);
    const t = focus / O.dot(ray.d, cam.fwd);                          // the ray's origin is in the lens plane, depth 0
    nearVec(O.add(ray.o, O.mul(ray.d, t)), sharp, 1e-9);
    // At twice the distance the blur circle is as wide as the lens itself.
    const far = O.add(ray.o, O.mul(ray.d, 2 * t)), pinFar = O.add(pin.o, O.mul(pin.d, 2 * focus / O.dot(pin.d, cam.fwd)));
    near(O.len(O.sub(far, pinFar)), radius * Math.hypot(lx, ly), 1e-9);
  }
});

test('the scene: nothing floats, sinks or overlaps, and each preset dresses every object', () => {
  const { objects, presets, scene, pack } = S;
  const bottom = o => o.c[1] - (o.type === 'sphere' ? o.r : o.type === 'box' ? o.half[1] : o.hh);
  const reach = o => (o.type === 'sphere' ? o.r : o.type === 'box' ? Math.hypot(o.half[0], o.half[2]) : o.r);
  objects.forEach((a, i) => {
    if (a.name === 'Matte ball') near(bottom(a), 0.6, 1e-9, 'the matte ball sits on the plinth');
    else near(bottom(a), 0, 1e-9, `${a.name} rests on the floor`);
    assert.ok(a.c[2] - reach(a) > scene.wallZ + scene.cove, `${a.name} stands on the flat part of the sweep`);
    objects.slice(i + 1).forEach(b => {
      if ((a.name === 'Plinth' && b.name === 'Matte ball')) return;
      assert.ok(Math.hypot(a.c[0] - b.c[0], a.c[2] - b.c[2]) > reach(a) + reach(b), `${a.name} and ${b.name} overlap`);
    });
  });
  for (const p of presets) {
    assert.equal(p.materials.length, objects.length);
    const u = pack(p);
    for (const arr of [u.geo, u.dim, u.col, u.mat]) assert.ok(arr.length === objects.length * 4 && arr.every(Number.isFinite));
    assert.ok(p.lights.length >= 1 && p.lights.length <= 2);
    for (const m of [...p.materials, p.paper]) assert.ok(m.color.every(c => c >= 0 && c <= 1), 'nothing reflects more light than it receives');
    for (const l of p.lights) {
      const L = O.rectLight(l);
      near(O.dot(L.u, L.v), 0, 1e-12); near(O.dot(L.u, L.n), 0, 1e-12); near(O.len(L.n), 1, 1e-12);
      near(4 * O.len(L.u) * O.len(L.v), l.width * l.height, 1e-9);
      assert.ok(O.dot(L.n, O.sub(l.toward, l.at)) > 0, 'it faces what it is aimed at');
      assert.ok(l.at[1] - l.height / 2 > 0 && l.at[2] > scene.wallZ, 'the light is inside the studio, above the floor');
    }
    assert.ok(objects[p.view.focus]);
  }
});

test('picking: a ray from the camera to each object finds that object first (or one in front of it)', () => {
  const { objects, presets, scene } = S;
  const v = presets[0].view, cam = O.camera({ az: v.az * Math.PI / 180, el: v.el * Math.PI / 180, dist: v.dist, target: [0.1, 0.85, 0], fov: 0.45, aspect: 1.78 });
  objects.forEach((o, i) => {
    const d = O.norm(O.sub(o.c, cam.eye)), hit = O.intersect(scene, cam.eye, d);
    assert.ok(hit.t < O.len(O.sub(o.c, cam.eye)), 'something is hit before the centre');
    if (o.name !== 'Block') assert.equal(hit.id, i, `${o.name} is hidden behind ${objects[hit.id]?.name}`);
  });
  assert.equal(O.intersect(scene, cam.eye, O.cameraRay(cam, 0.9, -0.9).d).id, objects.length);   // a corner of the frame: paper
});

test('film curve: black stays black, white is reached, brighter in is never darker out', () => {
  nearVec(O.aces([0, 0, 0]), [0, 0, 0], 1e-3);
  assert.ok(O.aces([50, 50, 50]).every(c => c > 0.98));
  let last = -1;
  for (let x = 0; x < 20; x += 0.05) { const y = O.aces([x, x, x])[1]; assert.ok(y >= last); last = y; }
});
