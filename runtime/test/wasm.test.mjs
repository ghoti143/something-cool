// The committed .wasm programs, run through runtime/wasi.js, against what the
// command-line versions are known to produce.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import '../wasi.js';

const root = new URL('../../', import.meta.url);
const file = p => new Uint8Array(readFileSync(new URL(p, root)));
const text = p => readFileSync(new URL(p, root), 'utf8');
const load = p => new WebAssembly.Module(file(p));

async function run(module, args, files) {
  const out = { out: [], err: [] };
  const r = await Wasi.run(module, { args, files, onOutput: (b, where) => out[where].push(Buffer.from(b)) });
  return { ...r, stdout: Buffer.concat(out.out).toString(), stderr: Buffer.concat(out.err).toString() };
}

const mote = load('cli/tinyc/web/mote.wasm'), emu = load('cli/tinyc/web/mote-emu.wasm');
async function compile(source) {
  const r = await run(mote, ['mote', 'p.mote', '-o', 'p'], { 'p.mote': source });
  assert.equal(r.code, 0, r.stderr);
  return r.files.get('p');
}

test('Mote: every test program compiles and runs under emulation as it does on Linux', async () => {
  const dir = 'cli/tinyc/test/cases/';
  const names = readdirSync(new URL(dir, root)).filter(f => f.endsWith('.mote')).map(f => f.slice(0, -5));
  assert.ok(names.length > 15);
  for (const n of names) {
    const opt = (ext, dflt) => existsSync(new URL(dir + n + ext, root)) ? text(dir + n + ext) : dflt;
    const args = opt('.args', '').split('\n').filter(Boolean);
    const r = await run(emu, ['p', 'p', ...args], { p: await compile(text(dir + n + '.mote')) });
    assert.equal(r.stdout, opt('.out', ''), n);
    assert.equal(r.stderr, opt('.err', ''), n);
    assert.equal(r.code, Number(opt('.code', '0')), n);
  }
});

test('Mote: the examples print their recorded output', async () => {
  const args = { ripples: ['2', '1', '40', '12'], mandelbrot: ['60', '20'] };
  for (const f of readdirSync(new URL('cli/tinyc/examples/', root))) {
    const n = f.replace('.mote', '');
    const r = await run(emu, ['p', 'p', ...(args[n] || [])], { p: await compile(text('cli/tinyc/examples/' + f)) });
    assert.equal(r.stdout, text(`cli/tinyc/test/examples/${n}.out`), n);
  }
});

test('Mote: a mistake is reported with its place, and a crash like a signal', async () => {
  const bad = await run(mote, ['mote', 'p.mote', '-o', 'p'], { 'p.mote': 'println(x)\n' });
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /unknown variable `x`[\s\S]*p\.mote:1:9/);
  const wrong = await run(emu, ['p', 'p'], { p: 'not a program' });
  assert.equal(wrong.code, 125);
  assert.match(wrong.stderr, /not an ELF file/);
});

test('Score: writes a sound WAV file, the same one every time', async () => {
  const m = load('cli/score/web/score.wasm');
  const go = seed => run(m, ['score', '--seed', seed, '--duration', '10', '--rate', '16000', '-o', 'a.wav', '--print-score']);
  const [a, b, c] = [await go('7'), await go('7'), await go('8')];
  assert.equal(a.code, 0, a.stderr);
  assert.match(a.stdout, /^SCORE +seed 7/);
  const wav = Buffer.from(a.files.get('a.wav'));
  assert.equal(wav.toString('latin1', 0, 4) + wav.toString('latin1', 8, 12), 'RIFFWAVE');
  assert.equal(wav.readUInt32LE(4) + 8, wav.length);
  assert.ok(wav.equals(Buffer.from(b.files.get('a.wav'))));
  assert.ok(!wav.equals(Buffer.from(c.files.get('a.wav'))));
  let peak = 0;
  for (let i = 44; i + 1 < wav.length; i += 2) peak = Math.max(peak, Math.abs(wav.readInt16LE(i)));
  assert.ok(peak > 3000 && peak < 32767, 'peak ' + peak);
});

test('Erosion: writes a PNG of the size asked for', async () => {
  const m = load('cli/erosion/web/erosion.wasm');
  const r = await run(m, ['erosion', '--seed', '3', '--size', '320x200', '--threads', '1', '-o', 'map.png']);
  assert.equal(r.code, 0, r.stderr);
  const png = Buffer.from(r.files.get('map.png'));
  assert.equal(png.toString('latin1', 1, 4), 'PNG');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [320, 200]);
  const idat = [];
  for (let p = 8; p < png.length; p += 12 + png.readUInt32BE(p)) {
    if (png.toString('latin1', p + 4, p + 8) === 'IDAT') idat.push(png.subarray(p + 8, p + 8 + png.readUInt32BE(p)));
  }
  assert.equal(inflateSync(Buffer.concat(idat)).length, 200 * (1 + 320 * 3));
});

test('Hashlife: exact populations far into the future, and bad input explained', async () => {
  const { exports: h } = await WebAssembly.instantiate(load('cli/hashlife/web/hashlife.wasm'), {});
  const give = (s, rle, seed = 1) => {
    const b = new TextEncoder().encode(s);
    const p = h.input(b.length);
    new Uint8Array(h.memory.buffer, p, b.length).set(b);
    return h.load(rle, seed);
  };
  const said = () => new TextDecoder().decode(new Uint8Array(h.memory.buffer, h.text_ptr(), h.text_len()).slice());
  assert.equal(give('gun', 0), 1);
  assert.equal(h.set_speed(50), 1);
  for (let i = 0; i < 2; i++) assert.equal(h.step(), 1);
  h.stats();
  const [gen, pop] = said().split('|').slice(0, 2).map(s => BigInt(s.replace(/,/g, '')));
  assert.equal(gen, 2n ** 51n);
  // 5 cells every 30 generations, on top of what a direct count gives.
  const extra = pop - gen / 30n * 5n;
  assert.ok(extra >= 30n && extra < 80n, 'offset ' + extra);
  assert.equal(give('bob$2bo$3o!', 1), 1);
  h.stats();
  assert.equal(said().split('|')[1], '5');
  h.fit(64, 64);
  const px = new Uint8Array(h.memory.buffer, h.draw(64, 64), 64 * 64 * 4).slice();
  let lit = 0;
  for (let i = 0; i < px.length; i += 4) if (px[i] > 60) lit++;
  assert.equal(lit, 5 * 64, 'five cells at 8 pixels each way');
  assert.equal(give('nonsense', 0), 0);
  assert.match(said(), /not a built-in pattern/);
});
