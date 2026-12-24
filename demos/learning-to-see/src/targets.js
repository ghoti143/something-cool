/*
 * The pictures the network is asked to paint. Each one is a plain function from a position
 * (x, y in 0..1, y downwards) to a colour, so there are no image files: the pictures are worked
 * out in code and sampled onto a small grid of pixels.
 */
(function (root) {
  'use strict';

  const clamp = (v, lo, hi) => v < lo ? lo : v > hi ? hi : v;
  const mix = (a, b, t) => a + (b - a) * t;
  const step = (lo, hi, v) => { const t = clamp((v - lo) / (hi - lo), 0, 1); return t * t * (3 - 2 * t); };
  const hex = h => [parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255];
  const blend = (a, b, t) => [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)];

  /** Colour at position t along a list of [position, colour] stops. */
  function ramp(stops, t) {
    if (t <= stops[0][0]) return stops[0][1];
    for (let i = 1; i < stops.length; i++) {
      if (t <= stops[i][0]) return blend(stops[i - 1][1], stops[i][1], (t - stops[i - 1][0]) / (stops[i][0] - stops[i - 1][0]));
    }
    return stops[stops.length - 1][1];
  }

  // Repeatable pseudo-random numbers from integer coordinates, and smooth noise built on them.
  function hash(i, j) {
    let h = Math.imul(i | 0, 374761393) + Math.imul(j | 0, 668265263);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  }
  function noise(x, y) {
    const i = Math.floor(x), j = Math.floor(y), u = x - i, v = y - j;
    const su = u * u * (3 - 2 * u), sv = v * v * (3 - 2 * v);
    return mix(mix(hash(i, j), hash(i + 1, j), su), mix(hash(i, j + 1), hash(i + 1, j + 1), su), sv);
  }
  const fbm = (x, y) => (noise(x, y) + 0.5 * noise(2 * x + 9, 2 * y + 4) + 0.25 * noise(4 * x + 3, 4 * y + 7)) / 1.75;

  // ---- Sunset over water ------------------------------------------------------------------

  const SKY = [[0, hex('#121843')], [0.3, hex('#43286b')], [0.58, hex('#b23a6c')], [0.8, hex('#f0693d')], [1, hex('#ffc65c')]];
  const HORIZON = 0.6, SUN = [0.5, 0.47, 0.105];

  function sky(x, y) {
    let c = ramp(SKY, clamp(y / HORIZON, 0, 1));
    const d = Math.hypot(x - SUN[0], y - SUN[1]);
    c = blend(c, hex('#ffd27a'), 0.55 * Math.exp(-d * d / 0.035));                 // glow
    // Long thin clouds, lit from below.
    const cloud = step(0.5, 0.72, fbm(x * 2.6 + 3, y * 21)) * step(0.5, 0.2, Math.abs(y - 0.24) * 2.6);
    c = blend(c, blend(hex('#5a2f6e'), hex('#ff8f6b'), clamp(y / 0.42, 0, 1)), 0.7 * cloud);
    const disc = step(SUN[2] + 0.006, SUN[2] - 0.006, d);
    return blend(c, blend(hex('#fff6cf'), hex('#ffd45e'), clamp((y - SUN[1]) / SUN[2] * 0.5 + 0.5, 0, 1)), disc);
  }

  function land(x, y, c) {
    const far = HORIZON - 0.02 - 0.3 * Math.pow(fbm(x * 2.6 + 1.5, 0.5), 2), near = HORIZON - 0.004 - 0.2 * Math.pow(fbm(x * 4.6 + 7.3, 2.5), 2);
    c = blend(c, blend(hex('#7c3a6a'), hex('#c2536c'), clamp((y - far) / 0.12, 0, 1)), step(far - 0.004, far + 0.004, y));
    return blend(c, hex('#2a163e'), step(near - 0.004, near + 0.004, y));
  }

  function sunset(x, y) {
    if (y < HORIZON) return land(x, y, sky(x, y));
    // Water: the scene above, mirrored, darkened and broken into ripples that widen towards us.
    const depth = (y - HORIZON) / (1 - HORIZON);
    const ripple = Math.sin(60 * Math.pow(depth, 0.55) + 6 * noise(x * 5, depth * 9));
    const mx = x + 0.012 * ripple * (0.3 + depth);
    let c = land(mx, HORIZON - (y - HORIZON) * 0.95, sky(mx, HORIZON - (y - HORIZON) * 0.95));
    c = blend(c, hex('#141a45'), 0.28 + 0.34 * depth);
    const path = step(0.04 + 0.22 * depth, 0, Math.abs(x - SUN[0])) * (0.25 + 0.75 * step(-0.2, 0.5, ripple));
    c = blend(c, hex('#ffe09a'), 0.8 * path * (1 - 0.35 * depth));
    // A dark headland in the foreground.
    const shore = 0.93 - 0.2 * step(0.55, 0, x) * (0.6 + 0.4 * noise(x * 9, 3)) - 0.03 * noise(x * 14, 8);
    return blend(c, hex('#100a1c'), step(shore - 0.005, shore + 0.005, y));
  }

  // ---- Flower -----------------------------------------------------------------------------

  /** Outline of a ring of n petals: how far the flower reaches in direction `a`. */
  const petals = (a, n, turn) => 0.34 + 0.66 * Math.pow(Math.abs(Math.cos((a + turn) * n / 2)), 0.55);

  function flower(x, y) {
    const cx = 0.5, cy = 0.43, dx = x - cx, dy = y - cy, r = Math.hypot(dx, dy), a = Math.atan2(dy, dx);
    let c = blend(hex('#0e3b36'), hex('#05201f'), clamp(r * 1.5, 0, 1));
    c = blend(c, hex('#1c6a55'), 0.5 * step(0.45, 0.75, fbm(x * 3 + 2, y * 3)));
    // Stem and two leaves.
    const sx = cx + 0.05 * Math.sin((y - cy) * 5.5);
    c = blend(c, hex('#5aa646'), step(0.016, 0.01, Math.abs(x - sx)) * step(cy, cy + 0.05, y));
    for (const side of [-1, 1]) {
      const lx = (x - sx) * side - 0.13, ly = y - (side < 0 ? 0.8 : 0.72) + 0.45 * lx;
      const leaf = step(1, 0.9, (lx * lx) / 0.0169 + (ly * ly) / 0.0022);
      c = blend(c, blend(hex('#3c8f3f'), hex('#9bd45c'), clamp(0.5 - ly * 14, 0, 1)), leaf);
    }
    // Two rings of eight petals, the front ring turned by half a petal.
    const rings = [[0.4, 0, '#b3164f', '#ff7aa5'], [0.3, Math.PI / 8, '#e8336f', '#ffd0dc']];
    for (const [size, turn, deep, pale] of rings) {
      const edge = size * petals(a, 8, turn), t = r / edge;
      const shade = Math.pow(Math.abs(Math.cos((a + turn) * 4)), 0.7);          // dark creases between petals
      const col = blend(hex(deep), hex(pale), clamp(t * t * (0.35 + 0.65 * shade), 0, 1));
      c = blend(c, col, step(1.02, 0.97, t));
    }
    // Golden centre with a ring of darker dots.
    const dots = step(0.35, 0.6, Math.cos(a * 14) * Math.cos(r * 150));
    const heart = blend(hex('#ffcf3a'), hex('#b86a12'), 0.75 * dots * step(0.02, 0.05, r) + 0.35 * step(0.06, 0.09, r));
    return blend(c, heart, step(0.092, 0.084, r));
  }

  // ---- Tiles: a grid of hard-edged shapes --------------------------------------------------

  const INKS = ['#f4ecd8', '#e23d28', '#1f4fa8', '#f2b632', '#15171c', '#2f8f83'].map(hex);

  function tiles(x, y) {
    const n = 4, i = Math.min(n - 1, Math.floor(x * n)), j = Math.min(n - 1, Math.floor(y * n));
    const u = x * n - i, v = y * n - j, k = Math.floor(hash(i + 11, j + 5) * 6);
    const a = INKS[Math.floor(hash(i, j) * 6)];
    let b = INKS[Math.floor(hash(i + 31, j + 17) * 6)];
    if (b === a) b = INKS[(INKS.indexOf(a) + 3) % 6];
    const cu = hash(j, i) < 0.5 ? u : 1 - u, cv = hash(i + 3, j + 8) < 0.5 ? v : 1 - v, soft = 0.03;
    let t;
    if (k === 0) t = step(1 + soft, 1 - soft, Math.hypot(cu, cv));                               // quarter disc
    else if (k === 1) t = step(-soft, soft, Math.sin(Math.hypot(cu, cv) * 5 * Math.PI) * 0.3);   // quarter rings
    else if (k === 2) t = step(0.42 + soft, 0.42 - soft, Math.hypot(u - 0.5, v - 0.5));          // disc
    else if (k === 3) t = step(-soft, soft, Math.sin((cu + cv) * 4 * Math.PI) * 0.3);            // diagonal stripes
    else if (k === 4) t = step(-soft, soft, cu - cv);                                            // half square
    else t = step(0.5 + soft, 0.5 - soft, Math.hypot(u - 0.5, cv));                              // half disc
    return blend(a, b, t);
  }

  /** Blank drawing paper. */
  const paper = () => [0.969, 0.957, 0.925];

  const list = [
    { id: 'sunset', name: 'Sunset', f: sunset },
    { id: 'flower', name: 'Flower', f: flower },
    { id: 'tiles', name: 'Tiles', f: tiles },
    { id: 'draw', name: 'Draw', f: paper },
  ];

  /**
   * Sample picture `f` onto a size x size grid as 8-bit RGBA. Each pixel is the average of
   * ss x ss samples, which keeps edges smooth instead of jagged.
   */
  function raster(f, size, ss) {
    ss = ss || 3;
    const out = new Uint8ClampedArray(size * size * 4), k = 255 / (ss * ss);
    for (let j = 0; j < size; j++) {
      for (let i = 0; i < size; i++) {
        let r = 0, g = 0, b = 0;
        for (let v = 0; v < ss; v++) {
          for (let u = 0; u < ss; u++) {
            const c = f((i + (u + 0.5) / ss) / size, (j + (v + 0.5) / ss) / size);
            r += c[0]; g += c[1]; b += c[2];
          }
        }
        const at = (j * size + i) * 4;
        out[at] = r * k; out[at + 1] = g * k; out[at + 2] = b * k; out[at + 3] = 255;
      }
    }
    return out;
  }

  root.Targets = { list, raster, sunset, flower, tiles, paper };
})(typeof globalThis !== 'undefined' ? globalThis : this);
