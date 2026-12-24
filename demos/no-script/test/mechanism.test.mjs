import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PLANETS, MOONS, YEAR_SECONDS, EARTH_DAYS, TILTS, LAYER_RATES, SPEEDS, speedOf, planetSeconds,
  gearTrain, gearAngle, GEAR_MODULE, rotX, rotZ, scale, mul, apply, page,
} from '../tools/build.mjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const css = readFileSync(fileURLToPath(new URL('../src/scene.css', import.meta.url)), 'utf8');
const html = page();
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} is not ${b}`);
const mod = (a, n) => ((a % n) + n) % n;

test('orbital periods keep their real ratios', () => {
  const years = { mercury: 0.2408, venus: 0.6152, earth: 1, mars: 1.8808, jupiter: 11.862, saturn: 29.457 };
  for (const p of PLANETS) near(planetSeconds(p) / YEAR_SECONDS, years[p.id], 2e-3);
  // Kepler's third law with the real distances (in Earth distances), as an independent check.
  const au = { mercury: 0.387, venus: 0.723, earth: 1, mars: 1.524, jupiter: 5.203, saturn: 9.537 };
  for (const p of PLANETS) near((p.days / EARTH_DAYS) / au[p.id] ** 1.5, 1, 0.01);
  const moon = MOONS.find((m) => m.id === 'moon');
  near(YEAR_SECONDS / moon.seconds, 13.37, 0.01);                 // sidereal months per year
  const [io, europa, ganymede] = ['io', 'europa', 'ganymede'].map((id) => MOONS.find((m) => m.id === id));
  near(europa.seconds / io.seconds, 2, 0.01);                     // the 1 : 2 : 4 resonance
  near(ganymede.seconds / io.seconds, 4, 0.05);
});

test('every body carries its period and starting phase in the page', () => {
  for (const p of PLANETS) {
    const T = planetSeconds(p);
    assert.ok(html.includes(`b-${p.id}" style="--T:${+T.toFixed(4)}s;--t0:${+(-p.f * T).toFixed(4)}s;--r:${p.r}em`), p.id);
  }
});

test('orbits do not collide', () => {
  const band = (p) => {
    const reach = Math.max(p.R, p.id === 'saturn' ? 2.4 : 0, ...MOONS.filter((m) => m.of === p.id).map((m) => m.r + m.R));
    return [p.r - reach, p.r + reach];
  };
  for (let i = 1; i < PLANETS.length; i++) assert.ok(band(PLANETS[i - 1])[1] < band(PLANETS[i])[0], PLANETS[i].id);
  assert.ok(band(PLANETS[0])[0] > 1.7, 'Mercury clears the lamp');
  assert.ok(band(PLANETS.at(-1))[1] <= 23.1, 'Saturn stays over the plinth');
});

test('speed settings are sums of layers, so changing speed never changes a duration', () => {
  assert.deepEqual(Object.entries(SPEEDS).map(([k, v]) => [Number(k), speedOf(v)]), [[1, 1], [2, 2], [5, 5]]);
  assert.deepEqual(LAYER_RATES, [1, 1, 3]);
  // The stylesheet must agree: layer 3 is three times as fast, and the buttons only set play states.
  assert.match(css, /\.l3 \{ animation-duration: calc\(var\(--T\) \/ 3\)/);
  assert.match(css, /#speed-2:checked\)\s*\{ --l2: running; \}/);
  assert.match(css, /#speed-5:checked\)\s*\{ --l2: running; --l3: running; \}/);
  const speedRules = css.split('\n').filter((l) => /#speed-/.test(l)).join('\n');
  assert.doesNotMatch(speedRules, /duration|--T/);
});

test('camera numbers in the stylesheet match the tilt table', () => {
  for (const [view, tilt] of Object.entries(TILTS)) {
    const sec = 1 / Math.cos(tilt * Math.PI / 180);
    const rule = view === 'desk' ? css.match(/\.app \{[\s\S]*?\}/)[0] : css.match(new RegExp(`#view-${view}:checked\\)\\s*\\{[^}]*\\}`))[0];
    assert.equal(Number(rule.match(/--tilt: ([\d.]+)deg/)[1]), tilt);
    near(Number(rule.match(/--sec: ([\d.]+)/)[1]), sec, 1e-3);
  }
});

test('gears mesh: where two wheels touch, a tooth always meets a gap', () => {
  const gears = gearTrain();
  const pairs = Object.values(gears).filter((g) => g.parent).map((g) => [gears[g.parent], g]);
  assert.equal(pairs.length, 4);
  for (const [a, b] of pairs) {
    near(Math.hypot(b.x - a.x, b.y - a.y), GEAR_MODULE * (a.teeth + b.teeth) / 2, 1e-9);   // pitch circles touch
    near(a.seconds / a.teeth, b.seconds / b.teeth, 1e-9);                                  // same tooth rate
    assert.equal(a.dir, -b.dir);
    const toB = b.at;                       // direction from a to b, degrees clockwise from up
    for (let t = 0; t < 120; t += 0.37) {
      // How far, in fractions of a tooth, the nearest tooth centre is from the line of centres.
      const offA = mod((toB - gearAngle(a, t)) / a.pitch, 1);
      const offB = mod((toB + 180 - gearAngle(b, t)) / b.pitch, 1);
      // a's tooth is `offA` short of the line, moving with a's rotation; b must show a gap
      // (half a tooth out of step), mirrored because it turns the other way.
      near(mod(offA + offB, 1), 0.5, 1e-6);
    }
  }
  for (const g of Object.values(gears)) assert.ok(g.delay <= 0 && g.delay > -g.seconds);
});

test('gears do not overlap anything they do not drive', () => {
  const gs = Object.values(gearTrain());
  for (const a of gs) for (const b of gs) {
    if (a === b || a.parent === b.id || b.parent === a.id) continue;
    assert.ok(Math.hypot(a.x - b.x, a.y - b.y) > a.tip + b.tip, `${a.id} / ${b.id}`);
  }
});

// ---- the day-and-night construction ----------------------------------------------------------

// A point on the sphere is in darkness when it faces away from the Sun.
// camera space: x right, y down, z towards the viewer. theta = turntable + orbit angle (CSS degrees).
function reference(tilt, theta, sx, sy) {
  const z = Math.sqrt(1 - sx * sx - sy * sy);                       // the visible hemisphere
  const away = apply(mul(rotX(tilt), rotZ(theta)), [1, 0, 0]);      // from the Sun, through the planet
  return sx * away[0] + sy * away[1] + z * away[2];                 // > 0 means night
}

// What the page draws at screen point (sx, sy) of a ball of radius 1.
function drawn(tilt, theta, sx, sy) {
  // 1. .shade: the half-plane x > 0, under  scaleY(sec) rotate(theta).
  const sec = 1 / Math.cos(tilt * Math.PI / 180);
  const inv = apply(mul(rotZ(-theta), scale(1, 1 / sec, 1)), [sx, sy, 0]);
  let dark = inv[0] > 0;
  // 2. .term: a disc in the plane x = 0 of the Sun-facing frame, under scaleZ(.25) rotateX(tilt) rotateZ(theta).
  //    Find the point of that plane which lands on (sx, sy); it only shows if it is in front of the ball's disc.
  const M = mul(scale(1, 1, 0.25), rotX(tilt), rotZ(theta));
  const [a, b, c, d] = [M[0][1], M[0][2], M[1][1], M[1][2]];        // columns for local y and z
  const det = a * d - b * c;
  if (Math.abs(det) > 1e-9) {
    const ly = (sx * d - b * sy) / det, lz = (a * sy - c * sx) / det;
    const depth = M[2][1] * ly + M[2][2] * lz;
    if (ly * ly + lz * lz <= 1 && depth > 0) {
      // Its front (dark) face looks along local +x; we see that face when +x points at us.
      dark = M[2][0] > 0;
    }
  }
  return dark;
}

test('the two CSS shapes reproduce the true terminator for every view and orbit position', () => {
  let checked = 0, wrong = 0;
  for (const tilt of [...Object.values(TILTS), 20, 40, 70]) {
    for (let theta = 3; theta < 360; theta += 11) {
      for (let i = 0; i < 400; i++) {
        const r = Math.sqrt((i + 0.5) / 400) * 0.985, ang = i * 2.399963;
        const sx = r * Math.cos(ang), sy = r * Math.sin(ang);
        const ref = reference(tilt, theta, sx, sy);
        if (Math.abs(ref) < 0.02) continue;                         // within a hair of the edge
        checked++;
        if (drawn(tilt, theta, sx, sy) !== (ref > 0)) wrong++;
      }
    }
  }
  assert.ok(checked > 60000);
  assert.equal(wrong, 0);
});

test('the stylesheet really uses those transforms', () => {
  assert.match(css, /\.sec \{ transform: scaleY\(var\(--sec\)\)/);
  assert.match(css, /\.tframe \{ transform: translateZ\(calc\(var\(--R\) \* \.012\)\) scaleZ\(\.25\) rotateX\(var\(--tilt\)\)/);
  assert.match(css, /\.term-dark \{ transform: rotateY\(90deg\)/);
  assert.match(css, /\.term-lit \{ transform: rotateY\(-90deg\)/);
  assert.match(css, /\.shade \{ position: absolute; left: 0;/);
});

test('a planet inside its nested wrappers always faces the camera', () => {
  // rig tilt, turntable, three orbit layers, the same three undone, turntable undone, tilt undone.
  for (const [tilt, turn, a1, a2, a3] of [[58, 33, 10, 200, 77], [78, 301, 359, 1, 180], [0, 5, 90, 45, 270]]) {
    const m = mul(rotX(tilt), rotZ(turn), rotZ(-a1), rotZ(-a2), rotZ(-a3), rotZ(a1), rotZ(a2), rotZ(a3), rotZ(-turn), rotX(-tilt));
    m.forEach((row, i) => row.forEach((v, j) => near(v, i === j ? 1 : 0, 1e-12)));
  }
});
