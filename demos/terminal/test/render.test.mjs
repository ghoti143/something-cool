import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import '../src/render.js';

const T = globalThis.Term;
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} is not ${b}`);
const ESC = '\x1b';

test('sphere distance: negative inside, zero on the surface, straight-line distance outside', () => {
  near(T.sdSphere(0, 0, 0, 1), -1);
  near(T.sdSphere(1, 0, 0, 1), 0);
  near(T.sdSphere(0, -3, 0, 1), 2);
  near(T.sdSphere(3, 4, 12, 2), 11);          // |(3, 4, 12)| = 13
});

test('torus distance at known points (ring radius 2, tube radius 0.5, lying in the xz plane)', () => {
  near(T.sdTorus(2, 0, 0, 2, 0.5), -0.5);     // on the centre line of the tube
  near(T.sdTorus(2.5, 0, 0, 2, 0.5), 0);      // outer equator
  near(T.sdTorus(0, 0, -1.5, 2, 0.5), 0);     // inner equator, another side
  near(T.sdTorus(2, 0.5, 0, 2, 0.5), 0);      // top of the tube
  near(T.sdTorus(0, 0, 0, 2, 0.5), 1.5);      // the middle of the hole
  near(T.sdTorus(5, 4, 0, 2, 0.5), 4.5);      // 3 out and 4 up from the centre line: 5 away
  near(T.sdTorus(0, 7, 0, 2, 0.5), Math.hypot(2, 7) - 0.5);
});

test('box distance: faces, edges, corners and the inside', () => {
  near(T.sdBox(3, 0, 0, 1, 1, 1), 2);
  near(T.sdBox(4, 5, 0, 1, 1, 1), 5);         // 3 and 4 past an edge
  near(T.sdBox(2, 3, 7, 1, 1, 1), Math.hypot(1, 2, 6));
  near(T.sdBox(0, 0.75, 0, 1, 1, 1), -0.25);
});

test('smooth minimum equals min when the surfaces are far apart, and dips below it when they meet', () => {
  near(T.smin(1, 5, 0.5), 1);
  near(T.smin(5, 1, 0.5), 1);
  near(T.smin(1, 1, 0.5), 1 - 0.125);         // deepest blend is k/4
  assert.ok(T.smin(1, 1.2, 0.5) < 1);
});

test('every scene: marching by the reported distance never steps through the surface', () => {
  // If a distance function overestimates, rays tunnel through thin parts. Walk rays through each
  // scene with small fixed steps and check no step of size d from a point lands on the far side.
  for (const [index, scene] of T.scenes.entries()) {
    if (scene.inside) continue;
    scene.setup(1.7);
    let worst = 0, hits = 0;
    for (let k = 0; k < 400; k++) {
      const a = k * 2.399963, y0 = -1.2 + 2.4 * ((k * 0.618) % 1), dir = [Math.cos(a), 0.3 * Math.sin(k), Math.sin(a)];
      const len = Math.hypot(...dir), d = dir.map(v => v / len), o = [-2.5 * d[0], y0, -2.5 * d[2]];
      let last = scene.map(o[0], o[1], o[2]), lastT = 0;
      for (let t = 0.004; t < 5; t += 0.004) {
        const here = scene.map(o[0] + d[0] * t, o[1] + d[1] * t, o[2] + d[2] * t);
        if (last > 0 && here <= 0) { hits++; lastT = t; }
        // from any point outside, the surface must be at least map() away along this ray
        if (here > 0) {
          const ahead = scene.map(o[0] + d[0] * (t + here), o[1] + d[1] * (t + here), o[2] + d[2] * (t + here));
          if (ahead < -0.02) worst = Math.min(worst, ahead);
        }
        last = here;
      }
    }
    assert.ok(hits > 20, `${scene.name}: test rays should hit the object (${hits})`);
    assert.equal(worst, 0, `${scene.name} (scene ${index}): a step overshot by ${-worst}`);
  }
});

test('half-block packer: two pixel rows become one row of cells, top pixel in the foreground', () => {
  // 2 columns x 4 pixel rows -> 2 columns x 2 character rows
  const px = Uint8Array.from([
    255, 0, 0,   0, 255, 0,        // row 0: red, green
    0, 0, 255,   10, 20, 30,       // row 1: blue, dark
    1, 2, 3,     4, 5, 6,          // row 2
    7, 8, 9,     250, 251, 252,    // row 3
  ]);
  const cells = T.packHalfBlocks(px, T.makeCells(2, 2));
  assert.deepEqual([...cells.ch], [0x2580, 0x2580, 0x2580, 0x2580]);
  assert.equal(String.fromCharCode(cells.ch[0]), '▀');
  assert.deepEqual([...cells.fg], [255, 0, 0, 0, 255, 0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual([...cells.bg], [0, 0, 255, 10, 20, 30, 7, 8, 9, 250, 251, 252]);
});

test('ASCII cells: brighter pixels get denser characters, black gets a space', () => {
  const px = Uint8Array.from([0, 0, 0, 40, 40, 40, 128, 128, 128, 255, 255, 255, 0, 200, 0]);
  const cells = T.asciiCells(px, T.makeCells(5, 1));
  const rank = [...cells.ch].map(c => T.RAMP.indexOf(String.fromCharCode(c)));
  assert.equal(rank[0], 0);
  assert.equal(rank[3], T.RAMP.length - 1);
  assert.ok(rank[0] < rank[1] && rank[1] < rank[2] && rank[2] < rank[3], rank.join());
  assert.ok(cells.fg[13] > cells.fg[12] && cells.fg[13] > cells.fg[14], 'a green pixel keeps a green foreground');
});

test('ANSI output for a tiny frame, in true colour', () => {
  const px = Uint8Array.from([255, 0, 0, 0, 0, 255]);          // one cell: red over blue
  const s = T.toAnsi(T.packHalfBlocks(px, T.makeCells(1, 1)), 24, 1);
  assert.equal(s, `${ESC}[1;1H${ESC}[38;2;255;0;0;48;2;0;0;255m▀${ESC}[0m`);
});

test('ANSI output only sends a colour when it changes, and starts each row at its own line', () => {
  const px = Uint8Array.from([
    9, 9, 9,  9, 9, 9,  9, 9, 9,       // tops
    1, 1, 1,  1, 1, 1,  2, 2, 2,       // bottoms: the third cell differs in background only
    9, 9, 9,  9, 9, 9,  9, 9, 9,
    1, 1, 1,  1, 1, 1,  1, 1, 1,
  ]);
  const s = T.toAnsi(T.packHalfBlocks(px, T.makeCells(3, 2)), 24, 5);
  assert.equal(s,
    `${ESC}[5;1H${ESC}[38;2;9;9;9;48;2;1;1;1m▀▀${ESC}[48;2;2;2;2m▀${ESC}[0m` +
    `${ESC}[6;1H${ESC}[38;2;9;9;9;48;2;1;1;1m▀▀▀${ESC}[0m`);
});

test('ANSI output in 256 colours uses the 6x6x6 cube', () => {
  const px = Uint8Array.from([255, 0, 0, 0, 0, 255]);
  const s = T.toAnsi(T.packHalfBlocks(px, T.makeCells(1, 1)), 256, 1);
  assert.equal(s, `${ESC}[1;1H${ESC}[38;5;196;48;5;21m▀${ESC}[0m`);   // 196 = pure red, 21 = pure blue
});

test('rendering is deterministic, fills every pixel, and interleaved bands add up to the whole frame', () => {
  const w = 40, h = 24, frame = { scene: 0, t: 2, az: 0.6, el: 0.4, dist: 4, pixelAspect: 1 };
  for (let scene = 0; scene < T.scenes.length; scene++) {
    const f = { ...frame, scene, el: T.scenes[scene].el, dist: T.scenes[scene].dist };
    const whole = T.render(new Uint8Array(w * h * 3).fill(7), w, h, 0, 1, f);
    assert.deepEqual(T.render(new Uint8Array(w * h * 3), w, h, 0, 1, f), whole);
    assert.ok(new Set(whole).size > 30, `${T.scenes[scene].name} should not be a flat picture`);
    // three "threads", each rendering every third row
    const joined = new Uint8Array(w * h * 3);
    for (let k = 0; k < 3; k++) {
      const band = T.render(new Uint8Array(Math.ceil((h - k) / 3) * w * 3), w, h, k, 3, f);
      for (let y = k, o = 0; y < h; y += 3, o += w * 3) joined.set(band.subarray(o, o + w * 3), y * w * 3);
    }
    assert.deepEqual(joined, whole);
  }
});

test('the source text handed to worker threads rebuilds an identical renderer', () => {
  const copy = new Function('return ' + T.source)();
  const f = { scene: 2, t: 1, az: 0.3, el: 0.3, dist: 4, pixelAspect: 1 };
  assert.deepEqual(copy.render(new Uint8Array(16 * 16 * 3), 16, 16, 0, 1, f), T.render(new Uint8Array(16 * 16 * 3), 16, 16, 0, 1, f));
});

test('run.js --frames 3 exits with code 0 and prints escape codes', () => {
  const run = fileURLToPath(new URL('../run.js', import.meta.url));
  const r = spawnSync(process.execPath, [run, '--frames', '3', '--cols', '40', '--rows', '12', '--scene', 'blobs'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout;
  assert.ok(out.startsWith(`${ESC}[?1049h${ESC}[?25l`), 'enters the alternate screen and hides the cursor');
  assert.ok(out.endsWith(`${ESC}[0m${ESC}[?25h${ESC}[?1049l`), 'restores the cursor and the screen');
  assert.equal(out.split(`${ESC}[1;1H`).length - 1, 3, 'three frames');
  assert.equal(out.split('▀').length - 1, 3 * 40 * 12, 'every cell of every frame is a half block');
  assert.ok(/\x1b\[38;2;\d+;\d+;\d+;48;2;\d+;\d+;\d+m/.test(out), 'true-colour escape codes');
  assert.match(r.stderr, /3 frames of blobs, 40x12 half/);
});

test('run.js --mode ascii --colors 256 draws ramp characters with 256-colour codes', () => {
  const run = fileURLToPath(new URL('../run.js', import.meta.url));
  const r = spawnSync(process.execPath, [run, '--frames', '1', '--cols', '30', '--rows', '10', '--mode', 'ascii', '--colors', '256', '--scene', '3'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(/\x1b\[38;5;\d+/.test(r.stdout) && !r.stdout.includes('38;2;'));
  const text = r.stdout.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
  assert.equal(text.length, 300);
  assert.ok([...text].every(c => T.RAMP.includes(c)));
});
