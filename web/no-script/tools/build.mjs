// Generator for index.html. The shipped page has no JavaScript at all; this file only saves
// writing two hundred nested <div>s by hand. Run `node tools/build.mjs` after changing the
// tables below. The numbers (periods, gear teeth, phases) live here so the tests can check them.

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// ---- pure data and maths (imported by the tests) ----------------------------------------

export const YEAR_SECONDS = 30;          // one Earth year at 1x
export const EARTH_DAYS = 365.256;       // sidereal year
export const ECLIPTIC = 5;               // height of the planets above the plinth, in em
export const GEAR_MODULE = 0.125;        // em of pitch diameter per tooth
export const TILTS = { desk: 58, over: 0, eye: 78 };   // camera tilt per view, degrees

// r: orbit radius (em, not to scale), R: ball radius (em, not to scale), h: height of the arm,
// days: sidereal period, f: fraction of an orbit already travelled when the page loads.
export const PLANETS = [
  { id: 'mercury', name: 'Mercury', r: 3.6,  R: 0.5,  h: 2.9, days: 87.969,   f: 0.93, c: '#a39a8e' },
  { id: 'venus',   name: 'Venus',   r: 5.6,  R: 0.75, h: 2.5, days: 224.701,  f: 0.31, c: '#ecd49e' },
  { id: 'earth',   name: 'Earth',   r: 8.0,  R: 0.8,  h: 2.1, days: 365.256,  f: 0.58, c: '#4a8fd6' },
  { id: 'mars',    name: 'Mars',    r: 10.4, R: 0.6,  h: 1.7, days: 686.980,  f: 0.12, c: '#d2653a' },
  { id: 'jupiter', name: 'Jupiter', r: 14.6, R: 1.65, h: 1.3, days: 4332.59,  f: 0.70, c: '#ecc9a0' },
  { id: 'saturn',  name: 'Saturn',  r: 20.0, R: 1.35, h: 0.9, days: 10759.22, f: 0.88, c: '#e8d29c' },
];

// Moons. `days` is the real sidereal period; `seconds` is what the page uses at 1x.
// Earth's Moon keeps its true ratio to the year. Jupiter's four keep their true ratios to each
// other (Io : Europa : Ganymede is very nearly 1 : 2 : 4) but run about 500 times too slowly
// against the year, because Io really goes round 2,449 times per Jupiter orbit.
const IO_SECONDS = 2.5, IO_DAYS = 1.769138;
export const MOONS = [
  { id: 'moon',     name: 'Moon',     of: 'earth',   r: 1.35, R: 0.27, days: 27.321661, f: 0.40, c: '#dcd8cc', phases: true },
  { id: 'io',       name: 'Io',       of: 'jupiter', r: 1.95, R: 0.13, days: IO_DAYS,   f: 0.10, c: '#e9d26a' },
  { id: 'europa',   name: 'Europa',   of: 'jupiter', r: 2.2,  R: 0.12, days: 3.551181,  f: 0.55, c: '#e8e2d2' },
  { id: 'ganymede', name: 'Ganymede', of: 'jupiter', r: 2.5,  R: 0.15, days: 7.154553,  f: 0.80, c: '#b9a48c' },
  { id: 'callisto', name: 'Callisto', of: 'jupiter', r: 2.8,  R: 0.14, days: 16.689018, f: 0.30, c: '#8d8478' },
].map((m) => ({ ...m, seconds: m.of === 'jupiter' ? IO_SECONDS * m.days / IO_DAYS : YEAR_SECONDS * m.days / EARTH_DAYS }));

export const planetSeconds = (p) => YEAR_SECONDS * p.days / EARTH_DAYS;

// The speed control never changes a duration (that would make everything jump). Every orbit is
// three nested rotations instead, and the control only pauses or resumes layers 2 and 3.
// Layer rates are in units of the true rate; a speed setting is the sum of the running layers.
export const LAYER_RATES = [1, 1, 3];
export const SPEEDS = { 1: [true, false, false], 2: [true, true, false], 5: [true, true, true] };
export const speedOf = (running) => LAYER_RATES.reduce((s, rate, i) => s + (running[i] ? rate : 0), 0);

// Gear train. Angles follow CSS: degrees clockwise from "up". `at` is the direction from the
// parent gear's centre to this gear's centre.
const GEAR_SPEC = [
  { id: 'year',   teeth: 48 },
  { id: 'a',      teeth: 12, parent: 'year', at: 40 },
  { id: 'b',      teeth: 16, parent: 'year', at: 160 },
  { id: 'c',      teeth: 20, parent: 'year', at: 275 },
  { id: 'd',      teeth: 24, parent: 'c',    at: 250 },
];

const mod = (a, n) => ((a % n) + n) % n;

// Works out position, period, direction and starting angle of every gear so that teeth meet gaps.
// A gear's angle at time t is  dir * 360 * (t - delay) / seconds.
export function gearTrain(spec = GEAR_SPEC, m = GEAR_MODULE) {
  const out = {};
  for (const g of spec) {
    const pitch = 360 / g.teeth;
    if (!g.parent) {
      out[g.id] = { ...g, x: 0, y: 0, dir: -1, seconds: YEAR_SECONDS, angle0: 0, pitch };
      continue;
    }
    const p = out[g.parent];
    const dist = m * (p.teeth + g.teeth) / 2;
    const rad = g.at * Math.PI / 180;
    const ratio = p.teeth / g.teeth;
    // When the parent has a tooth pointing along `at`, this gear needs a gap pointing back.
    const angle0 = -ratio * p.angle0 + g.at + 180 - pitch / 2 + ratio * g.at;
    out[g.id] = {
      ...g, pitch,
      x: p.x + dist * Math.sin(rad), y: p.y - dist * Math.cos(rad),
      dir: -p.dir, seconds: p.seconds / ratio, angle0: mod(angle0, 360),
    };
  }
  for (const g of Object.values(out)) {
    const d = mod(-g.dir * g.angle0 * g.seconds / 360, g.seconds);
    g.delay = d < 1e-9 ? 0 : d - g.seconds;                                // in (-seconds, 0]
    g.tip = m * (g.teeth / 2 + 1);                                         // outer radius, em
    g.root = (g.teeth / 2 - 1.1) / (g.teeth / 2 + 1);                      // root circle / tip
  }
  return out;
}
export const gearAngle = (g, t) => g.dir * 360 * (t - g.delay) / g.seconds;

// ---- 3x3 matrices, CSS conventions (x right, y down, z towards the viewer) --------------
// Used by the tests to prove the day-and-night construction; see README "Real phases".
const rad = (d) => d * Math.PI / 180;
export const rotZ = (d) => { const c = Math.cos(rad(d)), s = Math.sin(rad(d)); return [[c, -s, 0], [s, c, 0], [0, 0, 1]]; };
export const rotX = (d) => { const c = Math.cos(rad(d)), s = Math.sin(rad(d)); return [[1, 0, 0], [0, c, -s], [0, s, c]]; };
export const scale = (x, y, z) => [[x, 0, 0], [0, y, 0], [0, 0, z]];
export const mul = (...ms) => ms.reduce((a, b) => a.map((row) => b[0].map((_, j) => row.reduce((s, v, k) => s + v * b[k][j], 0))));
export const apply = (m, v) => m.map((row) => row[0] * v[0] + row[1] * v[1] + row[2] * v[2]);

// ---- HTML ---------------------------------------------------------------------------------

const n = (x, d = 4) => String(+x.toFixed(d));
const layers = (cls, inner, pad) =>
  `${pad}<div class="w ${cls} l1"><div class="w ${cls} l2"><div class="w ${cls} l3">\n${inner}\n${pad}</div></div></div>`;

// The lit and unlit halves of a ball. Both chains re-apply the turntable and the orbit angle
// inside the camera-facing frame, which is why they repeat the three speed layers.
function phaseParts(pad) {
  const chain = (leaf) => `<div class="w re-turn"><div class="w re l1"><div class="w re l2"><div class="w re l3">${leaf}</div></div></div></div>`;
  return [
    `${pad}<div class="ball"><div class="w sec">${chain('<div class="shade"></div>')}</div></div>`,
    `${pad}<div class="w tframe">${chain('<div class="term term-dark"></div><div class="term term-lit"></div>')}</div>`,
  ].join('\n');
}

function body(b, T, kind, extra = '', pad = '        ') {
  const p2 = pad + '    ';
  const vars = [`--T:${n(T)}s`, `--t0:${n(-b.f * T)}s`, `--r:${b.r}em`, `--R:${b.R}em`, `--c:${b.c}`];
  if (kind === 'planet') vars.push(`--sT:${n(T)}s`, `--st0:${n(-b.f * T)}s`, `--drop:${n(ECLIPTIC - b.h, 2)}em`);
  const face = [];
  if (kind === 'planet' || b.phases) face.push(phaseParts(p2 + '    '));
  else face.push(`${p2}    <div class="ball"></div>`);
  face.push(`${p2}    <div class="gloss g-${b.id}"></div>`);
  if (kind === 'planet' || b.phases) {
    face.push(`${p2}    <div class="mark m-${b.id}"></div>`);
    face.push(`${p2}    <div class="w tagpos"><span class="tag t-${b.id}">${b.name}</span></div>`);
  }
  const carried = [
    extra,
    `${p2}<div class="w unturn">`,
    kind === 'planet' ? `${p2}  <div class="post dk"></div>` : '',
    `${p2}  <div class="w face">`,
    face.join('\n'),
    `${p2}  </div>`,
    `${p2}</div>`,
  ].filter(Boolean).join('\n');
  const onArm = [
    kind === 'planet' ? `${pad}  <div class="arm dk"></div><div class="arm arm2 dk"></div>` : '',
    b.id === 'moon' ? `${pad}  <div class="arm"></div>` : '',
    kind === 'planet' ? `${pad}  <div class="cast"></div>` : '',
    b.id === 'earth' ? `${pad}  <div class="pointer dk"></div>` : '',
    layers('out', carried, pad + '  '),
  ].filter(Boolean).join('\n');
  return `${pad}<div class="w body ${kind} b-${b.id}" style="${vars.join(';')}">\n${layers('spin', onArm, pad)}\n${pad}</div>`;
}

function scene() {
  const gears = Object.values(gearTrain()).map((g) =>
    `        <div class="w gear" style="--x:${n(g.x)}em;--y:${n(g.y)}em;--d:${n(g.tip * 2)}em;--T:${n(g.seconds)}s;--t0:${n(g.delay)}s;--tooth:${n(g.pitch)}deg;--root:${n(g.root * 100, 2)}%">` +
    `<div class="w spin ${g.dir > 0 ? 'cw ' : ''}l1"><div class="w spin ${g.dir > 0 ? 'cw ' : ''}l2"><div class="w spin ${g.dir > 0 ? 'cw ' : ''}l3"><div class="wheel wheel-${g.id} dk"></div></div></div></div></div>`);
  const hubs = PLANETS.map((p, i) => `        <div class="hub dk" style="--z:${p.h}em;--d:${n(1.3 + 0.16 * (PLANETS.length - 1 - i))}em"></div>`).reverse();
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
    .map((m, i) => `<span class="mo" style="--a:${-(i * 30 + 15)}deg">${m}</span>`).join('');
  const grooves = PLANETS.map((p) => `radial-gradient(circle closest-side, #0000 calc(${n(p.r / 22.4 * 100, 3)}% - .06em), #d9b25c99 calc(${n(p.r / 22.4 * 100, 3)}% - .03em) calc(${n(p.r / 22.4 * 100, 3)}% + .03em), #0000 calc(${n(p.r / 22.4 * 100, 3)}% + .06em))`).join(', ');
  const bodies = PLANETS.map((p) => {
    let extra = MOONS.filter((m) => m.of === p.id).map((m) => body(m, m.seconds, 'moon', '', '              ')).join('\n');
    if (p.id === 'saturn') extra = '              <div class="ring"></div>';
    return body(p, planetSeconds(p), 'planet', extra);
  });
  return `
      <div class="w turn">
        <div class="floor-shadow"></div>
        <div class="w unturn"><div class="base dk"></div><div class="side dk"></div></div>
        <div class="top" style="--grooves:${grooves}"><div class="deck"></div>${months}</div>
        <div class="dim"></div>
${gears.join('\n')}
${hubs.join('\n')}
        <div class="w unturn"><div class="column dk"></div><div class="stalk dk"></div></div>
        <div class="w sun">
          <div class="w unturn"><div class="w face">
            <div class="halo"></div>
            <div class="sunball"></div>
          </div></div>
        </div>
${bodies.join('\n')}
      </div>`;
}

const FACTS = {
  mercury: 'Mercury goes round the Sun in 88 days, at 0.39 of Earth’s distance.',
  venus: 'Venus takes 225 days, at 0.72 of Earth’s distance.',
  earth: 'Earth takes 365¼ days. The long pointer under its arm shows the month on the rim.',
  mars: 'Mars takes 687 days, at 1.52 times Earth’s distance.',
  jupiter: 'Jupiter takes 11.9 years. Its four large moons are Io, Europa, Ganymede and Callisto.',
  saturn: 'Saturn takes 29.5 years. Its rings stay tilted the same way all the way round.',
  moon: 'The Moon circles Earth every 27.3 days. Light the lamp to see its phases.',
};

function radio(name, id, label, checked = false) {
  return `<input class="ctl" type="radio" name="${name}" id="${id}"${checked ? ' checked' : ''}><label for="${id}">${label}</label>`;
}
function check(id, label, cls = '') {
  return `<input class="ctl${cls ? ' ' + cls : ''}" type="checkbox" id="${id}"><label for="${id}"${cls ? ` class="${cls}"` : ''}>${label}</label>`;
}
const hand = (T, t0) => `<div class="w centre" style="--T:${T}s;--t0:${t0}s"><div class="w spin cw l1"><div class="w spin cw l2"><div class="w spin cw l3"><i class="hand"></i></div></div></div></div>`;

export function page() {
  const earth = PLANETS.find((p) => p.id === 'earth');
  const picks = [...PLANETS, MOONS[0]];
  const monthLetters = [...'JFMAMJJASOND'].map((c, i) => `<span style="--a:${i * 30 + 15}deg">${c}</span>`).join('');
  const yearDigits = [...'0123456789'].map((c, i) => `<span style="--a:${i * 36}deg">${c}</span>`).join('');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Clockwork orrery</title>
<meta name="claude:search" content="A brass and walnut clockwork orrery built from HTML and CSS only, with no JavaScript, canvas or images. Six planets and five moons circle a lamp on geared arms; you change the camera angle, speed, pause it, point out a planet, or light the lamp to see real day, night and Moon phases. A warm, museum-style 3D model on a pale plaster background.">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="A 3D clockwork orrery made with HTML and CSS only. No JavaScript.">
<meta name="theme-color" content="#2a1c13">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='7' fill='%232a1c13'/%3E%3Ccircle cx='16' cy='16' r='10' fill='none' stroke='%23d4aa52' stroke-width='1.5'/%3E%3Ccircle cx='16' cy='16' r='4' fill='%23f0cf7a'/%3E%3Ccircle cx='24.7' cy='11' r='2.6' fill='%233d7cc0'/%3E%3C/svg%3E">
<link rel="stylesheet" href="src/page.css">
<link rel="stylesheet" href="src/scene.css">
</head>
<body>
<!-- This file is written by tools/build.mjs. There is no JavaScript anywhere on the page:
     every control is a radio button or checkbox, and the stylesheets read their state. -->
<i id="bare" class="opt"></i><i id="still" class="opt"></i><i id="poster" class="opt"></i>
<div class="app">
  <div class="night"></div>

  <main class="stage" role="img" aria-label="A model of the solar system: six planets on brass arms turning around a central lamp, above a walnut base with a calendar ring.">
    <div class="lens">
    <div class="w rig">${scene()}
    </div>
    </div>
  </main>

  <figure class="dialbox dial-left">
    <div class="dial dial-month">${monthLetters}${hand(YEAR_SECONDS, n(-earth.f * YEAR_SECONDS))}</div>
    <figcaption>Month on Earth</figcaption>
  </figure>
  <figure class="dialbox dial-right">
    <div class="dial dial-years">${yearDigits}${hand(YEAR_SECONDS * 10, 0)}</div>
    <figcaption>Years gone by</figcaption>
  </figure>

  <aside class="panel">
    <header>
      <h1>Clockwork orrery</h1>
      <p>The solar system out to Saturn, built and driven by HTML and CSS alone. This page has no JavaScript at all; every control is a radio button or a checkbox.</p>
    </header>

    <fieldset>
      <legend>View</legend>
      <div class="row">${radio('view', 'view-desk', 'Angled', true)}${radio('view', 'view-over', 'Overhead')}${radio('view', 'view-eye', 'Eye level')}</div>
    </fieldset>

    <fieldset>
      <legend>Speed</legend>
      <div class="row">${radio('speed', 'speed-1', '1×', true)}${radio('speed', 'speed-2', '2×')}${radio('speed', 'speed-5', '5×')}${check('motion', 'Play', 'rm-only')}${check('pause', 'Pause')}</div>
    </fieldset>

    <fieldset>
      <legend>Room</legend>
      <div class="row">${check('lamp', 'Light the lamp')}${check('hold', 'Hold turntable')}</div>
    </fieldset>

    <fieldset>
      <legend>Point out</legend>
      <div class="row">${radio('pick', 'pick-none', 'Nothing', true)}${picks.map((p) => radio('pick', `pick-${p.id}`, p.name)).join('')}</div>
      <p class="fact f-none">Pick a name to find it on the model. Hovering over a ball shows its name too.</p>
${picks.map((p) => `      <p class="fact f-${p.id}">${FACTS[p.id]}</p>`).join('\n')}
    </fieldset>

    <p class="note">Sizes and distances are squeezed to fit; the periods are real. At 1× a year lasts ${YEAR_SECONDS} seconds.</p>
  </aside>
</div>
</body>
</html>
`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'index.html');
  writeFileSync(out, page());
  console.log('wrote', out);
}
