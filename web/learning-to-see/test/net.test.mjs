import test from 'node:test';
import assert from 'node:assert/strict';
import '../src/net.js';
import '../src/targets.js';
import '../src/trainer.js';
import '../src/engine.js';

const { Net, Targets, Trainer, Engine } = globalThis;

/** A small network with random inputs and targets already loaded, in double precision. */
function fixture(Type, sizes = [6, 7, 5, 3], n = 9) {
  const net = Net.create({ sizes, seed: 4, Type }), ws = Net.workspace(net, n), rand = Net.rng(11);
  const enc = Net.encoder({ freqs: sizes[0] / 2, sigma: 2, seed: 5 });
  for (let s = 0; s < n; s++) enc.encode(rand(), rand(), ws.a[0], s * sizes[0]);
  for (const b of net.b) for (let i = 0; i < b.length; i++) b[i] = rand() - 0.5;   // biases are zero at birth; test them too
  const want = new Type(n * 3).map(() => rand());
  const loss = () => { Net.forward(net, ws, n); return Net.backward(net, ws, want, n); };
  return { net, ws, want, n, loss };
}

test('backpropagation matches finite differences for every weight and bias', () => {
  const { net, loss } = fixture(Float64Array);
  loss();
  const analytic = [...net.gW, ...net.gb].map(g => Float64Array.from(g)), params = [...net.W, ...net.b];
  let worst = 0, checked = 0, live = 0;
  params.forEach((p, k) => {
    for (let i = 0; i < p.length; i++) {
      const keep = p[i], h = 1e-5;
      p[i] = keep + h; const up = loss();
      p[i] = keep - h; const down = loss();
      p[i] = keep;
      const numeric = (up - down) / (2 * h), a = analytic[k][i];
      worst = Math.max(worst, Math.abs(numeric - a) / Math.max(1e-8, Math.abs(numeric) + Math.abs(a)));
      checked++; if (a !== 0) live++;
    }
  });
  console.log(`gradient check: ${checked} parameters, ${live} with a non-zero gradient, worst relative error ${worst.toExponential(2)}`);
  assert.equal(checked, net.count);
  assert.ok(live > checked * 0.5, 'most of the network should be receiving gradient');
  assert.ok(worst < 1e-6, `worst relative error ${worst}`);
});

test('the loss returned by backward is the mean squared error of the outputs', () => {
  const { net, ws, want, n } = fixture(Float64Array);
  const Y = Net.forward(net, ws, n);
  let sum = 0;
  for (let i = 0; i < n * 3; i++) sum += (Y[i] - want[i]) ** 2;
  assert.ok(Math.abs(Net.backward(net, ws, want, n) - sum / (n * 3)) < 1e-15);
  assert.ok(Y.subarray(0, n * 3).every(v => v > 0 && v < 1), 'sigmoid outputs are colours in 0..1');
});

test('single precision, as used in the page, gives the same gradients to about six digits', () => {
  const a = fixture(Float64Array), b = fixture(Float32Array);
  // Same seeds give the same starting weights, up to rounding to 32 bits.
  a.loss(); b.loss();
  for (let l = 0; l < a.net.layers; l++) {
    for (let i = 0; i < a.net.gW[l].length; i++) assert.ok(Math.abs(a.net.gW[l][i] - b.net.gW[l][i]) < 1e-5);
  }
});

test('Adam: the first step moves every parameter by the learning rate, against its gradient', () => {
  const p = new Float64Array([1, 1, 1, 1]), g = new Float64Array([5, -0.002, 300, -1e-4]);
  Net.adamArray(p, g, new Float64Array(4), new Float64Array(4), 1, 0.01, 0.9, 0.999, 1e-12);
  [0.99, 1.01, 0.99, 1.01].forEach((want, i) => assert.ok(Math.abs(p[i] - want) < 1e-9, `${p[i]} vs ${want}`));
});

test('Adam: three steps agree with the published update rule worked out separately', () => {
  const lr = 0.1, b1 = 0.9, b2 = 0.999, eps = 1e-8, grads = [0.5, -1.5, 0.25];
  const p = new Float64Array([2]), m = new Float64Array(1), v = new Float64Array(1);
  let pm = 0, pv = 0, expect = 2;
  grads.forEach((g, k) => {
    const t = k + 1;
    Net.adamArray(p, new Float64Array([g]), m, v, t, lr, b1, b2, eps);
    pm = b1 * pm + (1 - b1) * g; pv = b2 * pv + (1 - b2) * g * g;
    expect -= lr * (pm / (1 - b1 ** t)) / (Math.sqrt(pv / (1 - b2 ** t)) + eps);
    assert.ok(Math.abs(p[0] - expect) < 1e-12);
    assert.ok(Math.abs(m[0] - pm) < 1e-15 && Math.abs(v[0] - pv) < 1e-15);
  });
  // By hand: 2 - 0.1 = 1.9, then + 0.1 * 0.552632 / sqrt(1.250500) = 1.949419,
  // then + 0.1 * 0.256458 / sqrt(0.854104) = 1.977169.
  assert.ok(Math.abs(p[0] - 1.977169) < 2e-6, String(p[0]));
});

test('Adam: walks to the bottom of a bowl', () => {
  const p = new Float64Array([3, -4]), m = new Float64Array(2), v = new Float64Array(2), g = new Float64Array(2);
  for (let t = 1; t <= 2000; t++) {
    g[0] = 2 * (p[0] - 1); g[1] = 20 * (p[1] + 2);           // gradient of (x - 1)^2 + 10 (y + 2)^2
    Net.adamArray(p, g, m, v, t, 0.02, 0.9, 0.999, 1e-8);
  }
  assert.ok(Math.abs(p[0] - 1) < 1e-3 && Math.abs(p[1] + 2) < 1e-3, `${p[0]}, ${p[1]}`);
});

test('net.adam counts steps and changes every weight that has a gradient', () => {
  const { net, loss } = fixture(Float32Array);
  loss();
  const before = Float32Array.from(net.W[0]);
  Net.adam(net, 0.01);
  assert.equal(net.t, 1);
  net.W[0].forEach((w, i) => { if (net.gW[0][i] !== 0) assert.ok(Math.abs(Math.abs(w - before[i]) - 0.01) < 1e-4); });
});

test('Fourier features: sin and cos pairs of unit length; without them, plain recentred coordinates', () => {
  const enc = Net.encoder({ freqs: 16, sigma: 6, seed: 3 }), out = new Float64Array(32);
  assert.equal(enc.size, 32);
  enc.encode(0.3, 0.8, out, 0);
  for (let k = 0; k < 16; k++) assert.ok(Math.abs(out[2 * k] ** 2 + out[2 * k + 1] ** 2 - 1) < 1e-12);
  const spread = Math.sqrt(enc.B.reduce((s, b) => s + b * b, 0) / enc.B.length);
  assert.ok(spread > 3.5 && spread < 8.5, `frequencies should have a spread near sigma = 6, got ${spread}`);
  const plain = Net.encoder({ freqs: 0 }), xy = new Float64Array(2);
  plain.encode(0.25, 1, xy, 0);
  assert.deepEqual([...xy], [-0.5, 1]);
});

test('psnr: an error ten times smaller is ten decibels better', () => {
  assert.ok(Math.abs(Net.psnr(0.01) - 20) < 1e-12 && Math.abs(Net.psnr(0.001) - 30) < 1e-12);
});

const small = { size: 24, hidden: 24, depth: 2, freqs: 12, sigma: 3, batch: 48, lr: 0.01, seed: 2 };

test('training makes the loss fall: a 24 x 24 picture is learned in 600 steps', () => {
  const t = Trainer.create(small);
  t.setTarget(Targets.raster(Targets.flower, 24));
  t.paintAll();
  const before = t.imageLoss;
  for (let i = 0; i < 600; i++) t.trainStep();
  t.paintAll();
  console.log(`loss ${before.toFixed(4)} -> ${t.imageLoss.toFixed(4)} (${Net.psnr(t.imageLoss).toFixed(1)} dB)`);
  assert.ok(t.imageLoss < before / 8, `${before} -> ${t.imageLoss}`);
  assert.equal(t.step, 600);
});

test('Fourier features matter: on a hard-edged picture they beat raw coordinates', () => {
  const run = freqs => {
    const t = Trainer.create({ ...small, size: 32, freqs });
    t.setTarget(Targets.raster(Targets.tiles, 32));
    for (let i = 0; i < 800; i++) t.trainStep();
    t.paintAll();
    return t.imageLoss;
  };
  const withF = run(12), without = run(0);
  console.log(`with features ${Net.psnr(withF).toFixed(1)} dB, without ${Net.psnr(without).toFixed(1)} dB`);
  assert.ok(withF < without * 0.6, `${withF} vs ${without}`);
});

test('training is repeatable from a seed, and a new target does not reset the network', () => {
  const run = () => {
    const t = Trainer.create(small);
    t.setTarget(Targets.raster(Targets.sunset, 24));
    for (let i = 0; i < 20; i++) t.trainStep();
    return t;
  };
  const a = run(), b = run();
  assert.deepEqual(a.getWeights(), b.getWeights());
  a.setTarget(Targets.raster(Targets.tiles, 24));
  assert.equal(a.step, 20);
  assert.deepEqual(a.getWeights(), b.getWeights());
});

test('weights copied into a second trainer make it paint the same picture', () => {
  const a = Trainer.create(small), b = Trainer.create(small);
  const px = Targets.raster(Targets.sunset, 24);
  a.setTarget(px); b.setTarget(px);
  for (let i = 0; i < 50; i++) a.trainStep();
  b.setWeights(a.getWeights());
  a.paintAll(); b.paintAll();
  assert.deepEqual(a.image, b.image);
  assert.equal(a.getWeights().length, a.weights);
});

test('the painting is refreshed in 64 passes that together touch every pixel exactly once', () => {
  const order = Trainer.bayerOrder();
  assert.equal(new Set(order.map(([x, y]) => y * 8 + x)).size, 64);
  // The first four passes sit on a 4-pixel lattice: evenly spread, not bunched.
  assert.deepEqual(order.slice(0, 4).map(([x, y]) => [x % 4, y % 4]), [[0, 0], [0, 0], [0, 0], [0, 0]]);
  const t = Trainer.create({ ...small, size: 20 });          // a size that is not a multiple of 8
  t.image.fill(7);
  t.paintAll();
  assert.ok(t.image.every((v, i) => i % 4 === 3 || v !== 7), 'no pixel was left unpainted');
  assert.ok(Number.isFinite(t.imageLoss));
});

test('neuron tiles: one 48 x 48 picture per shown neuron, each scaled to its own strongest response', () => {
  const t = Trainer.create(small);
  t.paintTiles();
  assert.equal(t.tiles.length, small.depth * t.shown * 48 * 48);
  let lit = 0;
  for (let k = 0; k < small.depth * t.shown; k++) {
    const top = Math.max(...t.tiles.subarray(k * 2304, (k + 1) * 2304));
    assert.ok(top === 255 || top === 0, `tile ${k} peaks at ${top}`);
    if (top) lit++;
  }
  assert.ok(lit > small.depth * t.shown / 2, 'most neurons respond somewhere');
});

test('the pictures: colours stay in range, repeat exactly, and are not flat', () => {
  for (const { id, f } of Targets.list) {
    let lo = 1, hi = 0;
    for (let j = 0; j < 40; j++) for (let i = 0; i < 40; i++) for (const c of f((i + 0.5) / 40, (j + 0.5) / 40)) { lo = Math.min(lo, c); hi = Math.max(hi, c); }
    assert.ok(lo >= 0 && hi <= 1, `${id}: ${lo}..${hi}`);
    assert.deepEqual(Targets.raster(f, 16, 2), Targets.raster(f, 16, 2));
    if (id !== 'draw') assert.ok(hi - lo > 0.7, `${id} should have contrast`);
  }
  assert.equal(Targets.raster(Targets.sunset, 8).length, 8 * 8 * 4);
});

test('the source text handed to workers rebuilds working modules', () => {
  const scope = {};
  new Function('self', Net.source + Trainer.source + Engine.source)(scope);
  const t = scope.Trainer.create(small);
  t.setTarget(Targets.raster(Targets.flower, 24));
  assert.ok(Number.isFinite(t.trainStep()));
  assert.equal(typeof scope.Engine.serve, 'function');
});

test('engines: a trainer and a painter, talking only by messages, produce a picture and a falling loss', () => {
  let clock = 0;
  const now = () => clock += 0.5, inbox = [], frames = [];
  const cfg = { ...small }, target = Targets.raster(Targets.flower, 24);
  const painter = Engine.create(m => { if (m.type === 'frame') frames.push(m); }, now);
  const trainer = Engine.create(m => { inbox.push(m); if (m.type === 'weights') painter.handle(m); }, now);
  trainer.handle({ type: 'start', run: 1, cfg, target, roles: { train: true }, stopAt: 300 });
  painter.handle({ type: 'start', run: 1, cfg, target, roles: { paint: true } });
  let guard = 0;
  while ((trainer.tick(16, 14) | painter.tick(16, 14)) && ++guard < 10000);
  const stats = inbox.filter(m => m.type === 'stats'), last = stats.at(-1), final = frames.at(-1);
  assert.equal(last.step, 300);
  assert.equal(last.running, false);
  assert.ok(last.loss < stats[0].loss / 3, `${stats[0].loss} -> ${last.loss}`);
  assert.ok(final.settled && final.step === 300 && final.tiles);
  assert.ok(Math.abs(final.imageLoss - last.loss) < last.loss, 'whole-picture error agrees roughly with the running batch loss');
  const points = stats.flatMap(m => m.points);
  assert.ok(points.length > 40 && points.length < 600, 'the loss curve is thinned, not every step');
  // Messages from an old run are ignored.
  painter.handle({ type: 'weights', run: 0, step: 999, data: new Float32Array(final.image.length) });
  assert.equal(painter.tick(16, 14), false);
});
