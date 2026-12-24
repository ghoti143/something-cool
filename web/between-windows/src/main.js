(function () {
  'use strict';
  const { World } = window;
  const $ = id => document.getElementById(id);
  const query = new URLSearchParams(location.search);
  const canvas = $('view'), ctx = canvas.getContext('2d');
  const KEY = 'between-windows';

  // ---------------------------------------------------------------- this window

  const id = Math.random().toString(36).slice(2, 10);
  const me = { id, hue: query.has('hue') ? +query.get('hue') : Math.random() * 6.283, px: null, py: null };
  const pinned = query.has('at') ? query.get('at').split(',').map(Number) : null;   // ?at=x,y: pretend to be there (tests, screenshots)

  /** Where this window's page sits on the screen, in CSS pixels. */
  function measure() {
    const frame = (outerWidth - innerWidth) / 2;               // side border; the rest of the height difference is the top bar
    me.x = pinned ? pinned[0] : window.mozInnerScreenX ?? screenX + frame;
    me.y = pinned ? pinned[1] : window.mozInnerScreenY ?? screenY + (outerHeight - innerHeight) - frame;
    me.w = innerWidth; me.h = innerHeight;
  }

  // ---------------------------------------------------------------- the other windows

  // Windows only tell each other where they are. Two routes, because browsers differ on which
  // one works for pages opened straight from disk.
  const peers = new World.Peers();
  const channel = 'BroadcastChannel' in window ? new BroadcastChannel(KEY) : null;
  const hear = msg => {
    if (!msg || msg.id === id) return;
    if (msg.gone) peers.leave(msg.id);
    else { peers.hear(msg, Date.now()); if (msg.hello) sent = ''; }       // a newcomer: answer at once
  };
  if (channel) channel.onmessage = e => hear(e.data);
  addEventListener('storage', e => { if (e.key === KEY && e.newValue) try { hear(JSON.parse(e.newValue)); } catch {} });
  function say(msg) {
    channel?.postMessage(msg);
    try { localStorage.setItem(KEY, JSON.stringify(msg)); } catch {}
  }
  let sent = '', lastSent = 0;
  function report(now) {
    const text = [me.x, me.y, me.w, me.h, me.px, me.py].join();
    if (text === sent && now - lastSent < 400) return;
    say({ ...me, hello: !lastSent });
    sent = text; lastSent = now;
  }
  setInterval(() => { measure(); report(Date.now()); }, 400);              // keeps going when the window is covered
  addEventListener('pagehide', () => say({ id, gone: true }));

  // ---------------------------------------------------------------- drawing

  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const shown = new Map();                                    // other windows, eased toward where they say they are
  const p = {};
  let dpr = 1;
  const color = (hue, light, alpha) => `hsl(${(hue * 57.2958) % 360} 95% ${light}% / ${alpha})`;

  function dots(n, at, cx, cy, fills) {
    // Two passes, back then front, so each needs only one colour change.
    for (let pass = 0; pass < 2; pass++) {
      ctx.fillStyle = fills[pass];
      for (let i = 0; i < n; i++) {
        at(i);
        if ((p.z > 0) !== (pass === 1)) continue;
        const x = p.x - cx, y = p.y - cy;
        if (x < -4 || y < -4 || x > me.w + 4 || y > me.h + 4) continue;
        const size = 1.1 + 0.9 * p.z;
        ctx.fillRect(x, y, size, size);
      }
    }
  }

  function frame() {
    const now = Date.now();
    measure();
    report(now);
    if (canvas.width !== Math.round(me.w * dpr) || canvas.height !== Math.round(me.h * dpr) || dpr !== Math.min(devicePixelRatio || 1, 2)) {
      dpr = Math.min(devicePixelRatio || 1, 2);
      canvas.width = Math.round(me.w * dpr); canvas.height = Math.round(me.h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Everyone, with this window exact and the others eased (their reports arrive in steps).
    const all = peers.list(now).map(peer => {
      const s = shown.get(peer.id) || { ...peer };
      for (const k of ['x', 'y', 'w', 'h']) s[k] += (peer[k] - s[k]) * 0.4;
      s.px = peer.px; s.py = peer.py;
      shown.set(peer.id, s);
      return s;
    });
    for (const k of shown.keys()) if (!all.some(s => s.id === k)) shown.delete(k);
    all.push(me);
    all.sort((a, b) => (a.id < b.id ? -1 : 1));
    const { orbs, links } = World.scene(all);
    const t = calm ? 0 : (now % 1e8) / 1000;                   // the shared clock: every window reads the same one

    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = calm ? '#05060a' : 'rgb(5 6 10 / 0.3)';   // short trails
    ctx.fillRect(0, 0, me.w, me.h);
    ctx.globalCompositeOperation = 'lighter';

    for (const o of orbs) {
      const x = o.x - me.x, y = o.y - me.y, glow = ctx.createRadialGradient(x, y, 0, x, y, o.r * 2.4);
      glow.addColorStop(0, color(o.hue, 60, 0.16));
      glow.addColorStop(0.4, color(o.hue, 50, 0.05));
      glow.addColorStop(1, color(o.hue, 50, 0));
      ctx.fillStyle = glow;
      ctx.fillRect(x - o.r * 2.4, y - o.r * 2.4, o.r * 4.8, o.r * 4.8);
      dots(900, i => World.orbPoint(i, 900, t, o, p), me.x, me.y, [color(o.hue, 55, 0.45), color(o.hue, 72, 0.95)]);
    }
    for (const [a, b] of links) {
      // Each particle carries the colour of the orb it left.
      const n = b.r ? 800 : 420;
      for (const [parity, o] of [[0, a], [1, b]]) {
        dots(n / 2, i => World.streamPoint(i * 2 + parity, t, a, b, p), me.x, me.y, [color(o.hue, 55, 0.4), color(o.hue, 70, 0.9)]);
      }
    }

    const n = orbs.length;
    if ($('count').textContent !== String(n)) {
      $('count').textContent = n;
      $('hint').textContent = n > 1
        ? 'Drag the windows around. The scene stays put on your screen; each window is only a view of it.'
        : 'This scene is bigger than its window. Open a second one and pull them apart.';
    }
    document.documentElement.dataset.frames = (+document.documentElement.dataset.frames || 0) + 1;
    document.documentElement.dataset.windows = n;
    requestAnimationFrame(frame);
  }

  // ---------------------------------------------------------------- input

  canvas.addEventListener('pointermove', e => { me.px = Math.round(me.x + e.clientX); me.py = Math.round(me.y + e.clientY); });
  for (const type of ['pointerleave', 'pointercancel']) canvas.addEventListener(type, () => { me.px = me.py = null; });
  $('open').addEventListener('click', () => {
    const w = Math.min(560, screen.availWidth / 2), left = screenX + outerWidth + 24 + w > screen.availWidth ? Math.max(0, screenX - w - 24) : screenX + outerWidth + 24;
    const win = window.open(location.href, '_blank', `popup,width=${w},height=${Math.min(600, outerHeight)},left=${left},top=${screenY + 40}`);
    if (!win) $('hint').textContent = "The new window was blocked. Open this page's address in a second browser window yourself; it works the same.";
  });
  addEventListener('keydown', e => { if (e.key.toLowerCase() === 'h') document.body.classList.toggle('bare'); });

  if (query.has('bare')) document.body.classList.add('bare');
  measure();
  requestAnimationFrame(frame);
})();
