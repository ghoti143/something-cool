#!/usr/bin/env node
/*
 * The terminal front end: `node demos/terminal/run.js`.
 * It asks src/render.js for a grid of coloured characters and writes it out as ANSI escape codes.
 *
 *   --scene gyroid|knot|blobs|tunnel (or 1-4)   --mode half|ascii   --colors 24|256
 *   --fps N (default 30)   --cols N --rows N (default: the terminal's size)
 *   --frames N   render N frames at a fixed time step, print timings to stderr, and exit
 */
'use strict';
const T = require('./src/render.js');

const args = process.argv.slice(2);
function opt(name, fallback) {
  const i = args.indexOf('--' + name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
}
if (args.includes('--help') || args.includes('-h')) {
  console.log('usage: node run.js [--scene gyroid|knot|blobs|tunnel] [--mode half|ascii] [--colors 24|256]\n' +
              '                   [--fps N] [--cols N] [--rows N] [--frames N]\n' +
              'keys:  1-4 scene   m mode   arrows turn   space pause   q quit');
  process.exit(0);
}

const out = process.stdout;
const names = T.scenes.map(s => s.name.toLowerCase());
const sceneArg = String(opt('scene', '1')).toLowerCase();
let scene = names.indexOf(sceneArg) >= 0 ? names.indexOf(sceneArg) : Math.min(names.length, Math.max(1, parseInt(sceneArg, 10) || 1)) - 1;
let mode = opt('mode', 'half') === 'ascii' ? 'ascii' : 'half';
const trueColor = /truecolor|24bit/i.test(process.env.COLORTERM || '');
const depth = +opt('colors', out.isTTY && !trueColor ? 256 : 24) === 256 ? 256 : 24;
const fps = Math.min(120, Math.max(1, +opt('fps', 30) || 30));
const frameLimit = parseInt(opt('frames', '0'), 10) || 0;
const live = !frameLimit && out.isTTY;

let cols = 0, rows = 0, px = null, cells = null;
function resize() {
  // one row is kept for the status line
  cols = Math.max(8, parseInt(opt('cols', out.columns || 80), 10));
  rows = Math.max(2, parseInt(opt('rows', (out.rows || 24) - 1), 10));
  px = new Uint8Array(cols * rows * (mode === 'half' ? 2 : 1) * 3);
  cells = T.makeCells(cols, rows);
}

let t = 0, az = 0.6, el = T.scenes[scene].el, paused = false, frames = 0, shown = 0, rate = 0, since = Date.now(), workMs = 0;
function setScene(i) { scene = (i + names.length) % names.length; el = T.scenes[scene].el; az = T.scenes[scene].spin ? 0.6 : 0; }

function draw() {
  const sc = T.scenes[scene], h = mode === 'half' ? rows * 2 : rows, t0 = process.hrtime.bigint();
  T.render(px, cols, h, 0, 1, { scene, t, az: az + t * sc.spin, el, dist: sc.dist, pixelAspect: mode === 'half' ? 1 : 0.5 });
  if (mode === 'half') T.packHalfBlocks(px, cells); else T.asciiCells(px, cells);
  let s = T.toAnsi(cells, depth, 1);
  workMs += Number(process.hrtime.bigint() - t0) / 1e6;
  if (live) {
    const info = ` ${sc.name}  ${cols}x${rows}  ${rate.toFixed(0)} fps  ${Math.round(rate * cols * rows / 1000)}k chars/s   1-4 scene  m mode  arrows turn  space pause  q quit`;
    s += `\x1b[${rows + 1};1H\x1b[2m${info.slice(0, cols)}\x1b[0m\x1b[K`;
  }
  frames++; shown++;
  return out.write(s);
}

const restore = () => out.write('\x1b[0m\x1b[?25h\x1b[?1049l');   // colours off, cursor back, leave the alternate screen
function quit(code) {
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  restore();
  process.exit(code);
}

resize();
out.write('\x1b[?1049h\x1b[?25l\x1b[2J');                         // alternate screen, hide the cursor, clear
// a pipe that closes early (`| head`) should end the program quietly, not with a stack trace
out.on('error', e => { if (e.code === 'EPIPE') process.exit(0); else throw e; });

if (frameLimit) {
  for (let i = 0; i < frameLimit; i++) { draw(); t += 1 / 30; }
  restore();
  const ms = workMs / frameLimit;
  process.stderr.write(`${frameLimit} frames of ${names[scene]}, ${cols}x${rows} ${mode}: ${ms.toFixed(2)} ms each, ` +
                       `${Math.round(cols * rows * 1000 / ms).toLocaleString('en-US')} characters per second\n`);
  out.end();          // exit once everything has been written
} else {
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('data', key => {
      const k = key.toString();
      if (k === 'q' || k === 'Q' || k === '\x03' || k === '\x1b') quit(0);
      else if (k >= '1' && k <= String(names.length)) setScene(+k - 1);
      else if (k === 'n' || k === '\t') setScene(scene + 1);
      else if (k === 'm' || k === 'M') { mode = mode === 'half' ? 'ascii' : 'half'; resize(); }
      else if (k === ' ' || k === 'p') paused = !paused;
      else if (k === '\x1b[D') az -= 0.15;
      else if (k === '\x1b[C') az += 0.15;
      else if (k === '\x1b[A') el = Math.min(T.scenes[scene].elMax, el + 0.1);
      else if (k === '\x1b[B') el = Math.max(T.scenes[scene].elMin, el - 0.1);
    });
  }
  process.on('SIGINT', () => quit(0));
  process.on('SIGTERM', () => quit(0));
  out.on('resize', () => { resize(); out.write('\x1b[2J'); });

  let last = Date.now();
  const tick = () => {
    const now = Date.now();
    if (!paused) t += Math.min(0.1, (now - last) / 1000);
    last = now;
    if (now - since >= 500) { rate = shown * 1000 / (now - since); shown = 0; since = now; }
    const next = () => setTimeout(tick, Math.max(0, 1000 / fps - (Date.now() - now)));
    // if the terminal can't keep up, wait for it rather than queueing frames
    if (draw()) next(); else out.once('drain', next);
  };
  tick();
}
