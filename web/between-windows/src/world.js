/*
 * One scene, bigger than any window. Everything here is a pure function of the time and of where
 * the windows are on the screen, in screen coordinates. Each window computes the same world and
 * draws only the part behind its own glass, which is why the picture lines up across windows
 * without them ever sending each other a single particle.
 */
(function (root) {
  'use strict';
  const TAU = 2 * Math.PI;

  /** A repeatable random number in 0..1 for an integer. */
  function hash(i) {
    let x = Math.imul(i ^ 0x9e3779b9, 0x85ebca6b);
    x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35); x ^= x >>> 16;
    return (x >>> 0) / 4294967296;
  }

  /** Point i of n on an orb: a slowly turning, breathing sphere. Writes x, y and depth z (-1 back .. 1 front). */
  function orbPoint(i, n, t, orb, out) {
    const h = 1 - 2 * (i + 0.5) / n, ring = Math.sqrt(1 - h * h);
    const a = i * 2.399963 + t * 0.35 + orb.hue;              // golden-angle spiral, spinning
    const x = Math.cos(a) * ring, z = Math.sin(a) * ring;
    const r = orb.r * (1 + 0.05 * Math.sin(t * 1.3 + i * 0.37));
    out.x = orb.x + x * r;
    out.y = orb.y + (h * 0.877 - z * 0.48) * r;                // tilted toward the viewer
    out.z = h * 0.48 + z * 0.877;
    return out;
  }

  /**
   * Particle i of the stream between orbs a and b. Even particles travel a to b, odd ones b to a,
   * each on its own strand of a twisting bundle that is widest in the middle.
   * Writes x, y, depth z, and s: how far along from a (0) to b (1) it is.
   */
  function streamPoint(i, t, a, b, out) {
    const h1 = hash(i * 3 + 1), h2 = hash(i * 3 + 2), h3 = hash(i * 3 + 3);
    let s = (h1 + t * (0.05 + 0.06 * h2)) % 1;
    if (i & 1) s = 1 - s;
    const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1;
    const bulge = Math.sin(Math.PI * s), angle = h3 * TAU + s * 5 + t * 0.4;
    const off = Math.cos(angle) * bulge * (0.25 + 0.75 * h2) * Math.min(0.16 * len, 90 + 0.03 * len);
    out.x = a.x + dx * s - dy / len * off;
    out.y = a.y + dy * s + dx / len * off;
    out.z = Math.sin(angle) * bulge;
    out.s = s;
    return out;
  }

  /**
   * Who is here. Each window reports { id, x, y, w, h, hue, px, py } now and then; a window that
   * goes quiet for `patience` ms is forgotten.
   */
  class Peers {
    constructor(patience = 2500) { this.patience = patience; this.map = new Map(); }
    hear(state, now) { if (state && state.id) this.map.set(state.id, { ...state, heard: now }); }
    leave(id) { this.map.delete(id); }
    list(now) {
      for (const [id, p] of this.map) if (now - p.heard > this.patience) this.map.delete(id);
      return [...this.map.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
    }
  }

  /** The world for a set of windows: an orb at the centre of each, one where each pointer is, and the links between. */
  function scene(peers) {
    const orbs = peers.map(p => ({ id: p.id, x: p.x + p.w / 2, y: p.y + p.h / 2, r: Math.min(p.w, p.h) * 0.19, hue: p.hue }));
    const links = [];
    for (let i = 0; i < orbs.length; i++) for (let j = i + 1; j < orbs.length; j++) links.push([orbs[i], orbs[j]]);
    peers.forEach((p, i) => {
      if (p.px != null) links.push([orbs[i], { id: p.id + ':pointer', x: p.px, y: p.py, r: 0, hue: p.hue + 0.5 }]);
    });
    return { orbs, links };
  }

  root.World = { hash, orbPoint, streamPoint, Peers, scene };
})(typeof globalThis !== 'undefined' ? globalThis : this);
