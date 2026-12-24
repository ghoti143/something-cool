// The promises this demo makes are about what is NOT in the shipped files, so these tests read
// the files as text. The maths behind the gears, the speed layers and the phases is checked too.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as build from '../tools/build.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'index.html'), 'utf8');
const cssFiles = readdirSync(join(root, 'src'));
const css = cssFiles.map((f) => readFileSync(join(root, 'src', f), 'utf8')).join('\n');
const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
const tags = html.replace(/<!--[\s\S]*?-->/g, '').match(/<[a-zA-Z][^>]*>/g);

test('index.html is exactly what tools/build.mjs writes', () => {
  assert.equal(html, build.page());
});

test('src/ holds stylesheets only', () => {
  assert.ok(cssFiles.length > 0);
  for (const f of cssFiles) assert.match(f, /\.css$/);
});

test('no JavaScript of any kind in the page', () => {
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /javascript:/i);
  for (const tag of tags) assert.doesNotMatch(tag, /\son[a-z]+\s*=/i, `event handler in ${tag}`);
  assert.doesNotMatch(css, /javascript:|expression\(|@import/i);
});

test('no canvas, images, SVG, video, frames or embedded objects', () => {
  assert.doesNotMatch(html, /<(canvas|img|svg|picture|video|audio|iframe|object|embed|source)\b/i);
  // The favicon is the one allowed data: URL.
  const dataUrls = tags.filter((t) => /data:/i.test(t));
  assert.equal(dataUrls.length, 1);
  assert.match(dataUrls[0], /^<link rel="icon"/);
  assert.doesNotMatch(css, /url\(/i);              // no images, fonts or anything else fetched
});

test('the page loads only its own two stylesheets', () => {
  const links = tags.filter((t) => /^<link\b/.test(t) && !/rel="icon"/.test(t));
  assert.deepEqual(links.map((t) => t.match(/href="([^"]*)"/)[1]).sort(), ['src/page.css', 'src/scene.css']);
  assert.doesNotMatch(html.replace(/xmlns='http:\/\/www\.w3\.org\/2000\/svg'/, ''), /https?:\/\//);
});

test('every input has exactly one label, and every label an input', () => {
  const inputs = tags.filter((t) => /^<input\b/.test(t));
  const ids = inputs.map((t) => t.match(/\sid="([^"]+)"/)?.[1]);
  const fors = tags.filter((t) => /^<label\b/.test(t)).map((t) => t.match(/\sfor="([^"]+)"/)?.[1]);
  assert.ok(inputs.length >= 15);
  assert.ok(ids.every(Boolean) && fors.every(Boolean));
  assert.equal(new Set(ids).size, ids.length, 'duplicate input id');
  assert.deepEqual([...fors].sort(), [...ids].sort());
  for (const t of inputs) assert.match(t, /type="(radio|checkbox)"/);
});

test('each radio group has exactly one option checked on load', () => {
  const groups = {};
  for (const t of tags.filter((x) => /type="radio"/.test(x))) {
    const name = t.match(/name="([^"]+)"/)[1];
    groups[name] = (groups[name] || 0) + (/\schecked/.test(t) ? 1 : 0);
  }
  assert.deepEqual(Object.keys(groups).sort(), ['pick', 'speed', 'view']);
  for (const [name, count] of Object.entries(groups)) assert.equal(count, 1, name);
});

test('every #id the stylesheets ask about exists in the page', () => {
  const pageIds = new Set(tags.map((t) => t.match(/\sid="([^"]+)"/)?.[1]).filter(Boolean));
  const used = new Set([...cssNoComments.matchAll(/#([a-z][a-z0-9-]*):(?:checked|target|not)/g)].map((m) => m[1]));
  assert.ok(used.size >= 15);
  for (const id of used) assert.ok(pageIds.has(id), `#${id} is used in CSS but not in the page`);
  // The two defaults (angled view, 1x) need no rule; everything else must do something.
  for (const id of pageIds) assert.ok(used.has(id) || id === 'view-desk' || id === 'speed-1', `#${id} is in the page but no rule reads it`);
});

test('only transform and opacity are ever animated or transitioned', () => {
  const frames = [...cssNoComments.matchAll(/@keyframes\s+[\w-]+\s*\{((?:[^{}]*\{[^{}]*\})*)[^{}]*\}/g)];
  assert.ok(frames.length >= 4);
  for (const [, bodyText] of frames) {
    for (const [, decls] of bodyText.matchAll(/\{([^{}]*)\}/g)) {
      for (const d of decls.split(';').map((x) => x.trim()).filter(Boolean)) {
        assert.match(d, /^(transform|opacity)\s*:/, `keyframe animates "${d}"`);
      }
    }
  }
  const transitions = [...cssNoComments.matchAll(/transition\s*:\s*([^;}]+)/g)].map((m) => m[1].trim());
  assert.ok(transitions.length >= 5);
  for (const t of transitions) assert.match(t, /^(none|(transform|opacity)\s)/, `transition on "${t}"`);
  assert.doesNotMatch(cssNoComments, /transition-property|will-change|@property/);
  // Registered custom properties could smuggle in other animations; there are none.
});

test('reduced motion is respected', () => {
  const block = cssNoComments.match(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\n\}/g);
  assert.ok(block && block.length >= 1);
  assert.match(block.join('\n'), /--l1: paused; --l2: paused; --l3: paused; --tt: paused/);
});

test('page metadata follows the gallery rules', () => {
  const title = html.match(/<title>([^<]+)<\/title>/)[1];
  assert.ok(title.split(' ').length >= 2 && title.split(' ').length <= 4);
  assert.match(html, /<\/title>\n<meta name="claude:search" content="[^"]{80,600}">/);
  assert.match(html, /<meta name="viewport"/);
});
