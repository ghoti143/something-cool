import test from 'node:test';
import assert from 'node:assert/strict';
import '../src/physics.js';

const P = globalThis.Physics;
const hover = r => 1 / Math.sqrt(r);
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? ''} got ${a}, expected ${b}`);

/** Independent route to the escape angle: quadrature of dphi = du / sqrt(1/b^2 - u^2 + u^3). */
function exitByQuadrature(r, theta) {
  const b = r * Math.sin(theta) / Math.sqrt(1 - 1 / r);
  let peri = 0, hi = 2 / 3;                       // smallest positive root = closest approach
  for (let i = 0; i < 200; i++) {
    const m = (peri + hi) / 2;
    if (1 / (b * b) - m * m + m ** 3 > 0) peri = m; else hi = m;
  }
  // u = peri - q^2 removes the square-root singularity at closest approach.
  const f = q => {
    const u = peri - q * q;
    const g = (peri + u) - (peri * peri + peri * u + u * u);
    return 2 / Math.sqrt(g);
  };
  const integrate = (a, c, n = 20000) => {
    const h = (c - a) / n;
    let s = f(a) + f(c);
    for (let i = 1; i < n; i++) s += f(a + i * h) * (i % 2 ? 4 : 2);
    return s * h / 3;
  };
  const full = integrate(0, Math.sqrt(peri));
  const cam = integrate(0, Math.sqrt(peri - 1 / r));
  return theta > Math.PI / 2 ? full + cam : full - cam;
}

test('shadow size matches the textbook formula for a hovering observer', () => {
  for (const r of [1.2, 1.6, 2, 3, 6, 20, 1000]) {
    const s = P.B_CRIT * Math.sqrt(1 - 1 / r) / r;
    const expected = r > 1.5 ? Math.PI - Math.asin(s) : Math.asin(s);
    near(P.shadowAngle(r, hover(r)), expected, 1e-9, `r=${r}`);
  }
});

test('at the photon sphere the shadow fills exactly half the sky', () => {
  near(P.shadowAngle(1.5, hover(1.5)), Math.PI / 2, 1e-6);
});

test('falling in: the shadow grows smoothly through the horizon to half the sky', () => {
  let last = Math.PI;
  for (let r = 10; r > 1e-6; r *= 0.98) {
    const a = P.shadowAngle(r, 0);
    assert.ok(a < last && last - a < (r > 9.9 ? 4 : 0.06), `jump at r=${r}: ${last} -> ${a}`);
    last = a;
  }
  near(last, Math.PI / 2, 2e-3);
});

test('bending agrees with direct quadrature, weak and strong', () => {
  for (const r of [6, 14, 40]) {
    const edge = P.shadowAngle(r, hover(r));
    for (const theta of [0.5, 1.2, 2, edge - 0.1, edge - 1e-2, edge - 1e-4]) {
      near(P.trace(r, hover(r), theta, null, 30), exitByQuadrature(r, theta), 2e-3, `r=${r} theta=${theta}`);
    }
  }
});

test('energy and angular momentum are conserved along the path', () => {
  for (const [r, w] of [[14, hover(14)], [5, 0], [0.8, 0], [0.2, 0]]) {
    const edge = P.shadowAngle(r, w);
    for (const f of [0.3, 0.7, 0.97]) {
      const [c, s] = P.toRain(edge * f, w);
      const expected = ((1 + c / Math.sqrt(r)) / (r * s)) ** 2;
      P.trace(r, w, edge * f, (j, u, du) => {
        if (u > 0) near((du * du + u * u - u ** 3) / expected, 1, 2e-3, `r=${r} f=${f} row=${j}`);
      }, 30);
    }
  }
});

test('the edge separates light from dark, inside and out', () => {
  for (const [r, w] of [[20, hover(20)], [4, 0], [2, 0]]) {
    const edge = P.shadowAngle(r, w);
    assert.ok(Number.isFinite(P.trace(r, w, edge - 1e-6, null, 60)));
    assert.equal(P.trace(r, w, edge + 1e-6, null, 60), Infinity);
  }
  for (const r of [0.9, 0.3, 0.05]) {
    assert.ok(Number.isFinite(P.trace(r, 0, P.shadowAngle(r, 0) - 1e-6, null, 60)), `inside r=${r}`);
  }
});

test('ring bounds match rays traced directly', () => {
  const out = new Float32Array(P.WIDTH * P.ROWS * 2);
  for (const [r, w] of [[14, hover(14)], [5, 0], [0.6, 0]]) {
    const edge = P.buildTable(r, w, out);
    for (const row of [110, 160, 200, 250]) {
      const [a, b] = [0, 1].map(k => out[2 * (row * P.WIDTH + P.COLS) + k]);
      assert.ok(a < b, `r=${r} row=${row}: ${a} < ${b}`);
      const at = off => { let v; P.trace(r, w, edge + off, (j, u) => { if (j === row) v = u; }, 0); return v; };
      near(at(a), 1 / P.R_OUT, 0.01, `outer r=${r} row=${row}`);
      near(at(b), 1 / P.R_IN, 0.01, `inner r=${r} row=${row}`);
    }
  }
});

test('the table is finite everywhere and quick enough to rebuild per frame', () => {
  const out = new Float32Array(P.WIDTH * P.ROWS * 2);
  for (const r of [60, 14, 3, 1.4, 1, 0.5, 0.04]) {
    P.buildTable(r, 0, out);
    assert.ok(out.every(Number.isFinite), `r=${r}`);
  }
  const t = performance.now();
  for (let i = 0; i < 20; i++) P.buildTable(14 + i * 0.01, hover(14), out);
  const ms = (performance.now() - t) / 20;
  console.log(`table: ${ms.toFixed(2)} ms`);
  assert.ok(ms < 30);
});
