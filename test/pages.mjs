// Opens every page of the site in a real browser and checks that it works:
//
//   node test/pages.mjs [chromium|firefox|webkit] [page...]
//
// A page passes if nothing it loads is missing, it reports no errors, it does
// not scroll sideways on a phone, and it gets going: demos must draw frames,
// and the command-line programs must finish a run without an error message.
// Needs Playwright, which the workflow installs.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const playwright = createRequire(import.meta.url)('playwright');
const [engine = 'chromium', ...only] = process.argv.slice(2);
const PATIENCE = 90_000;            // software rendering is slow
const AT_ONCE = 2;

const pages = ['index.html',
  ...readdirSync(join(root, 'web')).map(d => `web/${d}/index.html`),
  ...readdirSync(join(root, 'cli')).map(d => `cli/${d}/web/index.html`),
].filter(p => existsSync(join(root, p)) && (!only.length || only.some(o => p.includes(o))));

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.wasm': 'application/wasm', '.json': 'application/json', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml' };
const server = createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname));
  try {
    const body = await readFile(join(root, path));
    res.writeHead(200, { 'content-type': TYPES[extname(path)] || 'application/octet-stream' }).end(body);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/`;

const browser = await playwright[engine].launch({
  // Firefox only offers WebGL without a graphics card when told to, and only
  // in a window: run it under xvfb-run on a machine without a screen.
  headless: engine !== 'firefox',
  firefoxUserPrefs: { 'webgl.force-enabled': true, 'webgl.disabled': false, 'webgl.disable-fail-if-major-performance-caveat': true },
  args: engine === 'chromium' ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] : [],
});

async function check(path) {
  const problems = [];
  const context = await browser.newContext({ viewport: { width: 390, height: 700 } });
  const page = await context.newPage();
  // Web fonts come from another site; its bad days are not this site's bugs.
  await page.route(/fonts\.(googleapis|gstatic)\.com/, r => r.abort());
  page.on('pageerror', e => problems.push('error: ' + e.message));
  page.on('console', m => {
    if (m.type() === 'error' && !/fonts\.g/.test(m.text() + m.location().url)) problems.push(`console: ${m.text()} ${m.location().url.replace(base, '')}`.trim());
  });
  page.on('response', r => { if (r.status() >= 400) problems.push(`${r.status()}: ${r.url().replace(base, '')}`); });
  const t = Date.now();
  try {
    await page.goto(base + path, { timeout: PATIENCE });
    const source = await readFile(join(root, path), 'utf8');
    const program = path.startsWith('cli/');
    if (program || path.startsWith('web/') && source.includes('<script')) {
      await page.waitForFunction(() => {
        const d = document.documentElement.dataset;
        return d.done || +d.frames >= 3 || document.querySelector('.status.bad');
      }, null, { timeout: PATIENCE }).catch(async () => {
        const text = (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ').slice(0, 200);
        problems.push('never got going. It says: ' + text);
      });
    }
    if (program) {
      const bad = await page.evaluate(() => document.querySelector('.status.bad')?.textContent);
      if (bad) problems.push('says: ' + bad);
    }
    if (path === 'index.html') {
      const broken = await page.evaluate(async () => {
        const out = [];
        for (const i of document.images) { i.loading = 'eager'; await i.decode().catch(() => out.push(i.getAttribute('src'))); }
        for (const a of document.querySelectorAll('a[href]')) {
          if (a.origin === location.origin && !(await fetch(a.href)).ok) out.push(a.getAttribute('href'));
        }
        return out;
      });
      if (broken.length) problems.push('broken: ' + broken.join(', '));
    }
    if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) problems.push('scrolls sideways at phone width');
  } catch (e) {
    problems.push(e.message.split('\n')[0]);
  }
  await context.close().catch(() => {});
  return { problems: [...new Set(problems)], seconds: ((Date.now() - t) / 1000).toFixed(1) };
}

let failed = 0;
const queue = [...pages];
await Promise.all(Array.from({ length: AT_ONCE }, async () => {
  for (let path; (path = queue.shift());) {
    const { problems, seconds } = await check(path);
    console.log(`${problems.length ? 'FAIL' : 'ok  '} ${path} (${seconds} s)`);
    for (const p of problems) console.log('     ' + p);
    if (problems.length) {
      failed++;
      // On GitHub, also show it on the run's summary page.
      if (process.env.GITHUB_ACTIONS) console.log(`::error title=${path} in ${engine}::${problems.join(' | ').replace(/[\r\n]+/g, ' ').slice(0, 900)}`);
    }
  }
}));
await browser.close();
server.close();
console.log(`${engine}: ${pages.length - failed} of ${pages.length} pages work`);
process.exit(failed || !pages.length ? 1 : 0);
