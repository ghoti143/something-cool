/*
 * The whole renderer: a signed-distance-field ray marcher that turns a camera and a time into a grid
 * of coloured characters. It touches no DOM, no canvas and no terminal, so the same file runs in
 * node (run.js), on the page's main thread, and inside the page's worker threads.
 *
 * Everything hot works on module-level numbers and typed arrays. Nothing is allocated per pixel:
 * functions "return" colours and normals by setting the variables declared just below.
 */
(function (root) {
  'use strict';

  function factory() {
    const { sqrt, sin, cos, abs, atan2, min, max, exp, floor, PI } = Math;

    // ---------------------------------------------------------------- distance functions
    // Each returns the distance from (x, y, z) to a surface: negative inside, zero on it.

    const sdSphere = (x, y, z, r) => sqrt(x * x + y * y + z * z) - r;

    /** A ring lying flat in the xz plane: R is the ring radius, r the tube radius. */
    function sdTorus(x, y, z, R, r) {
      const q = sqrt(x * x + z * z) - R;
      return sqrt(q * q + y * y) - r;
    }

    /** An axis-aligned box with half-sizes bx, by, bz. Exact both outside and inside. */
    function sdBox(x, y, z, bx, by, bz) {
      const qx = abs(x) - bx, qy = abs(y) - by, qz = abs(z) - bz;
      const ox = max(qx, 0), oy = max(qy, 0), oz = max(qz, 0);
      return sqrt(ox * ox + oy * oy + oz * oz) + min(max(qx, qy, qz), 0);
    }

    /** Smooth minimum: like min(a, b), but the two surfaces melt together over a width k. */
    function smin(a, b, k) {
      const h = max(k - abs(a - b), 0) / k;
      return min(a, b) - h * h * k * 0.25;
    }

    // ---------------------------------------------------------------- shared state
    let map = null;                 // the current scene's distance function
    let cur = null;                 // the current scene
    let cr = 0, cg = 0, cb = 0;     // colour result of a trace (linear light)
    let ar = 0, ag = 0, ab = 0;     // albedo result of scene.color()
    let er = 0, eg = 0, eb = 0;     // emitted light result of scene.color()
    let nx = 0, ny = 1, nz = 0;     // normal result
    let aux = 0;                    // extra value a map() may leave behind (the tunnel's glow distance)
    let time = 0;
    // camera: position, then right / up / forward axes
    let cox = 0, coy = 0, coz = 0, rxx = 1, rxy = 0, rxz = 0, upx = 0, upy = 1, upz = 0, fwx = 0, fwy = 0, fwz = -1;

    const BOUND = 1.7;              // objects of the orbit scenes live inside this sphere
    const FLOOR = -1.72;            // and stand over a glossy floor at this height
    const LX = 0.5145, LY = 0.7717, LZ = 0.3730;   // direction to the key light (unit length)

    /** A 256-entry colour ramp from the cosine palette a + b cos(2 pi (c t + d)), stored squared (linear light). */
    function palette(a, b, c, d) {
      const p = new Float32Array(768);
      for (let i = 0; i < 256; i++) for (let k = 0; k < 3; k++) {
        const v = min(max(a[k] + b[k] * cos(2 * PI * (c[k] * i / 256 + d[k])), 0), 1);
        p[i * 3 + k] = v * v;
      }
      return p;
    }
    function pal(p, t) {            // t wraps; sets the albedo
      const i = (floor(t * 256) & 255) * 3;
      ar = p[i]; ag = p[i + 1]; ab = p[i + 2];
    }

    function orbit(az, el, dist, ty) {
      const ce = cos(el);
      cox = dist * ce * sin(az); coy = ty + dist * sin(el); coz = dist * ce * cos(az);
      lookAlong(-cox, ty - coy, -coz, 0);
    }
    /** Point the camera along (fx, fy, fz), rolled by `roll` radians. */
    function lookAlong(fx, fy, fz, roll) {
      let l = 1 / sqrt(fx * fx + fy * fy + fz * fz);
      fwx = fx * l; fwy = fy * l; fwz = fz * l;
      l = 1 / sqrt(fwx * fwx + fwz * fwz);
      const ax = -fwz * l, az = fwx * l;                                   // forward x world-up
      const bx = -az * fwy, by = az * fwx - ax * fwz, bz = ax * fwy;       // right x forward
      const c = cos(roll), s = sin(roll);
      rxx = ax * c + bx * s; rxy = by * s; rxz = az * c + bz * s;
      upx = bx * c - ax * s; upy = by * c; upz = bz * c - az * s;
    }

    // ---------------------------------------------------------------- scenes
    // setup(t) runs once per frame; map() runs millions of times, so it only reads plain numbers.

    // Trefoil knot. Take the circular cross-section of a torus, turn it by 1.5 x the angle
    //    around the ring, and put a strand at +/- an offset. After one lap the two strands have
    //    swapped places, so they are one closed curve: a (2,3) torus knot.
    let kTw = 0;
    const knotPal = palette([.56, .44, .40], [.44, .42, .40], [1, 1, 1], [0, .12, .26]);
    const knot = {
      name: 'Knot', spin: 0.22, el: 0.40, dist: 4.0, elMin: 0.03, elMax: 1.35,
      sky: [0.004, 0.006, 0.022], horizon: [0.075, 0.03, 0.05], floor: [0.05, 0.028, 0.048], key: [3.2, 2.7, 2.2],
      setup(t) { kTw = t * 0.55; },
      map(x, y, z) {
        const r = sqrt(x * x + z * z), ang = 1.5 * atan2(z, x) + kTw, c = cos(ang), s = sin(ang), px = r - 1;
        const qx = abs(abs(c * px + s * y) - 0.38) - 0.125, qy = abs(c * y - s * px) - 0.125;
        const ox = max(qx, 0), oy = max(qy, 0);
        const d = sqrt(ox * ox + oy * oy) + min(max(qx, qy), 0) - 0.09, rho2 = px * px + y * y;
        // The twist stretches space by up to sqrt(1 + (1.5 rho / r)^2), rho being the distance from the
        // ring's centre line, so the true distance is shorter than d by that factor. Near the axis that
        // gets tiny; there, fall back on the plain torus that encloses the whole knot.
        return max(d * 0.85 / sqrt(1 + 2.25 * rho2 / (r * r)), sqrt(rho2) - 0.64);
      },
      color(x, y, z) {
        // u runs once along the whole knot (two laps of the ring), and slides with the twist
        const a = atan2(z, x), ang = 1.5 * a + kTw, side = cos(ang) * (sqrt(x * x + z * z) - 1) + sin(ang) * y;
        const u = (a + (side < 0 ? 2 * PI : 0) - 2 * kTw) / (4 * PI);
        pal(knotPal, u);
        const stripe = 0.8 + 0.2 * min(max(sin(u * 2 * PI * 24) * 3 + 1.2, 0), 1);
        ar *= stripe; ag *= stripe; ab *= stripe; er = eg = eb = 0;
      },
      camera(f) { orbit(f.az, f.el, f.dist, -0.15); },
    };

    // Metaballs: seven spheres on looping paths, joined with a smooth minimum.
    const NB = 7, bp = new Float64Array(NB * 4);
    const blobPal = palette([.55, .45, .42], [.45, .45, .42], [1, 1, 1], [.02, .36, .62]);
    const blobs = {
      name: 'Blobs', spin: 0.18, el: 0.32, dist: 4.1, elMin: 0.03, elMax: 1.35,
      sky: [0.004, 0.012, 0.018], horizon: [0.015, 0.07, 0.085], floor: [0.02, 0.045, 0.055], key: [3.0, 2.9, 2.6],
      setup(t) {
        for (let i = 0; i < NB; i++) {
          const a = i * 2.399, s = 0.55 + 0.11 * i;
          bp[i * 4] = 0.98 * sin(t * s * 0.9 + a);
          bp[i * 4 + 1] = 0.8 * sin(t * s * 0.7 + a * 1.7) - 0.1;
          bp[i * 4 + 2] = 0.98 * cos(t * s * 0.8 + a * 2.3);
          bp[i * 4 + 3] = 0.34 + 0.13 * sin(i * 1.9 + 1);
        }
      },
      map(x, y, z) {
        let d = 1e9;
        for (let i = 0; i < NB * 4; i += 4) {
          const ax = x - bp[i], ay = y - bp[i + 1], az = z - bp[i + 2];
          const b = sqrt(ax * ax + ay * ay + az * az) - bp[i + 3];
          const h = max(0.55 - abs(d - b), 0) * 1.8181818;          // smin(d, b, 0.55), written out
          d = min(d, b) - h * h * 0.1375;
        }
        return d;
      },
      color(x, y, z) {
        // every ball has its own colour; mix them by how close each one is
        let r = 0, g = 0, b = 0, sum = 0;
        for (let i = 0; i < NB; i++) {
          const ax = x - bp[i * 4], ay = y - bp[i * 4 + 1], az = z - bp[i * 4 + 2];
          const d = max(sqrt(ax * ax + ay * ay + az * az) - bp[i * 4 + 3], 0) + 0.04, w = 1 / (d * d * d);
          pal(blobPal, i / NB);
          r += ar * w; g += ag * w; b += ab * w; sum += w;
        }
        ar = r / sum; ag = g / sum; ab = b / sum; er = eg = eb = 0;
      },
      camera(f) { orbit(f.az, f.el, f.dist, -0.2); },
    };

    // Gyroid: the surface sin x cos y + sin y cos z + sin z cos x = 0, given thickness and cut to a ball.
    let gyK = 3, gyPh = 0;
    const gyroid = {
      name: 'Gyroid', spin: 0.2, el: 0.34, dist: 3.9, elMin: 0.03, elMax: 1.35,
      sky: [0.012, 0.008, 0.004], horizon: [0.10, 0.055, 0.018], floor: [0.06, 0.038, 0.02], key: [3.1, 2.8, 2.4],
      setup(t) { gyK = 3.5 + 0.5 * sin(t * 0.23); gyPh = t * 0.45; },
      map(x, y, z) {
        const X = x * gyK + gyPh, Y = y * gyK, Z = z * gyK;
        const g = sin(X) * cos(Y) + sin(Y) * cos(Z) + sin(Z) * cos(X);
        // |gradient of g| is at most about 1.5 gyK, so dividing by it gives a safe distance
        return max((abs(g) - 0.32) / (gyK * 1.5), sqrt(x * x + y * y + z * z) - 1.42);
      },
      color(x, y, z) {
        const X = x * gyK + gyPh, Y = y * gyK, Z = z * gyK;
        const g = sin(X) * cos(Y) + sin(Y) * cos(Z) + sin(Z) * cos(X);
        const cut = x * x + y * y + z * z > 1.99;                       // where the ball slices through
        if (cut) { ar = 0.9; ag = 0.82; ab = 0.66; }
        else if (g > 0) { ar = 0.82; ag = 0.11; ab = 0.035; }           // one face vermilion
        else { ar = 0.02; ag = 0.27; ab = 0.36; }                       // the other deep teal
        er = eg = eb = 0;
      },
      camera(f) { orbit(f.az, f.el, f.dist, -0.2); },
    };

    // Tunnel: the camera flies along a winding tube with glowing ribs and four rails.
    const pathX = z => 1.15 * sin(0.31 * z) + 0.5 * sin(0.17 * z + 1);
    const pathY = z => 0.85 * cos(0.23 * z);
    const RIB = 2.6;
    const ribPal = palette([.5, .42, .45], [.5, .42, .45], [1, 1, 1], [.0, .22, .52]);
    const tunnel = {
      name: 'Tunnel', spin: 0, el: 0, dist: 1, elMin: -1, elMax: 1, inside: true,
      setup() {},
      map(x, y, z) {
        const ox = x - pathX(z), oy = y - pathY(z), r = sqrt(ox * ox + oy * oy);
        const zz = z - RIB * floor(z / RIB + 0.5), rr = r - 1.62;
        const rib = sqrt(rr * rr + zz * zz) - 0.2;
        const ax = abs(ox) - 1.06, ay = abs(oy) - 1.06;
        const rail = sqrt(ax * ax + ay * ay) - 0.1;
        aux = rib;
        return min(1.62 - r, rib, rail) * 0.8;
      },
      color(x, y, z) {
        const ox = x - pathX(z), oy = y - pathY(z), r = sqrt(ox * ox + oy * oy);
        const zz = z - RIB * floor(z / RIB + 0.5), rr = r - 1.62;
        const rib = sqrt(rr * rr + zz * zz) - 0.2;
        const ax = abs(ox) - 1.06, ay = abs(oy) - 1.06, rail = sqrt(ax * ax + ay * ay) - 0.1;
        if (rib < 1.62 - r && rib < rail) {
          pal(ribPal, floor(z / RIB + 0.5) * 0.137 + time * 0.05);
          er = ar * 0.55; eg = ag * 0.55; eb = ab * 0.55;
        } else if (rail < 1.62 - r) {
          ar = 0.5; ag = 0.5; ab = 0.55;
          const dash = sin(z * 2.4 - time * 5) > 0.55 ? 1.6 : 0.03;         // pulses running down the rails
          er = dash; eg = dash * 0.85; eb = dash * 0.6;
        } else {
          const tile = (floor(z * 1.54) + floor(atan2(oy, ox) * 3.82)) & 1; // checker plates on the wall
          ar = ag = 0.05 + 0.07 * tile; ab = ar * 1.25; er = eg = eb = 0;
        }
      },
      camera(f) {
        const z = -f.t * 2.3;
        cox = pathX(z); coy = pathY(z); coz = z;
        const z2 = z - 1.6, fx = pathX(z2) - cox, fy = pathY(z2) - coy, fz = z2 - z;
        // look down the tube, then turn by the dragged angles
        const l = 1 / sqrt(fx * fx + fy * fy + fz * fz), yaw = atan2(fx * l, -fz * l) - f.az, pitch = Math.asin(fy * l) + f.el;
        lookAlong(sin(yaw) * cos(pitch), sin(pitch), -cos(yaw) * cos(pitch), 0.45 * sin(f.t * 0.37) - 0.35 * cos(0.31 * z));
      },
    };

    const scenes = [gyroid, knot, blobs, tunnel];

    // ---------------------------------------------------------------- lighting helpers

    function normal(x, y, z) {
      // four samples at the corners of a tiny tetrahedron
      const e = 0.003;
      const a = map(x + e, y - e, z - e), b = map(x - e, y - e, z + e), c = map(x - e, y + e, z - e), d = map(x + e, y + e, z + e);
      const gx = a - b - c + d, gy = -a - b + c + d, gz = -a + b - c + d, l = 1 / (sqrt(gx * gx + gy * gy + gz * gz) + 1e-12);
      nx = gx * l; ny = gy * l; nz = gz * l;
    }

    /** How much of the key light reaches (x, y, z): 0 in full shadow, 1 in the open, soft in between. */
    function shadow(x, y, z, t, k) {
      // nothing casts shadows outside the bounding sphere, so only walk the part of the ray inside it
      const b = x * LX + y * LY + z * LZ, c = x * x + y * y + z * z - BOUND * BOUND, disc = b * b - c;
      if (disc <= 0) return 1;
      const sq = sqrt(disc), end = sq - b;
      if (end <= 0) return 1;
      t = max(t, -b - sq);
      let res = 1;
      for (let i = 0; i < 28 && t < end; i++) {
        const h = map(x + LX * t, y + LY * t, z + LZ * t);
        if (h < 0.002) return 0;
        const s = k * h / t;
        if (s < res) res = s;
        t += h < 0.03 ? 0.03 : h > 0.3 ? 0.3 : h;
      }
      return res * res * (3 - 2 * res);
    }

    /** Ambient occlusion: step out along the normal and see how much less room there is than expected. */
    function occlusion(x, y, z) {
      const a = 0.07 - map(x + nx * 0.07, y + ny * 0.07, z + nz * 0.07);
      const b = 0.18 - map(x + nx * 0.18, y + ny * 0.18, z + nz * 0.18);
      const c = 0.36 - map(x + nx * 0.36, y + ny * 0.36, z + nz * 0.36);
      const o = 1 - (a * 2.4 + b * 1.2 + c * 0.6);
      return o < 0.05 ? 0.05 : o > 1 ? 1 : o;
    }

    /** March inside the bounding sphere. Returns the hit distance, or -1. */
    function march(ox, oy, oz, dx, dy, dz) {
      const b = ox * dx + oy * dy + oz * dz, c = ox * ox + oy * oy + oz * oz - BOUND * BOUND, disc = b * b - c;
      if (disc <= 0) return -1;
      const sq = sqrt(disc), end = sq - b;
      let t = max(-b - sq, 0);
      for (let i = 0; i < 80 && t < end; i++) {
        const d = map(ox + dx * t, oy + dy * t, oz + dz * t);
        if (d < 0.0012 * t) return t;
        t += d;
      }
      return -1;
    }

    function skyColor(dy) {
      const s = cur.sky, h = cur.horizon, k = dy <= 0 ? 0 : sqrt(sqrt(dy));
      cr = h[0] + (s[0] - h[0]) * k; cg = h[1] + (s[1] - h[1]) * k; cb = h[2] + (s[2] - h[2]) * k;
    }

    /** Light the surface point (x, y, z) seen along (dx, dy, dz). `full` adds shadows and occlusion. */
    function surface(x, y, z, dx, dy, dz, full) {
      normal(x, y, z);
      cur.color(x, y, z);
      const key = cur.key, sky = cur.horizon, ndl = nx * LX + ny * LY + nz * LZ, ndv = nx * dx + ny * dy + nz * dz;
      const sh = ndl <= 0 ? 0 : full ? shadow(x + nx * 0.012, y + ny * 0.012, z + nz * 0.012, 0.03, 9) : 1;
      const ao = full ? occlusion(x, y, z) : 0.8;
      const dif = ndl > 0 ? ndl * sh : 0, up = (0.5 + 0.5 * ny) * ao, down = (0.5 - 0.5 * ny) * ao * 0.35;
      // highlight: the mirror direction against the light, raised to the 32nd power
      let sp = (dx - 2 * ndv * nx) * LX + (dy - 2 * ndv * ny) * LY + (dz - 2 * ndv * nz) * LZ;
      sp = sp > 0 ? sp * sp : 0; sp *= sp; sp *= sp; sp *= sp; sp *= sp * sh;
      let fr = 1 + ndv; fr = fr < 0 ? 0 : fr > 1 ? 1 : fr; fr = fr * fr * fr * ao * 0.55;   // grazing angles pick up the sky
      const f = cur.floor;
      cr = ar * (key[0] * dif + (0.22 + sky[0] * 3) * up + f[0] * 4 * down) + key[0] * sp * 0.5 + (sky[0] * 3 + 0.05) * fr;
      cg = ag * (key[1] * dif + (0.22 + sky[1] * 3) * up + f[1] * 4 * down) + key[1] * sp * 0.5 + (sky[1] * 3 + 0.05) * fr;
      cb = ab * (key[2] * dif + (0.22 + sky[2] * 3) * up + f[2] * 4 * down) + key[2] * sp * 0.5 + (sky[2] * 3 + 0.05) * fr;
    }

    /** One camera ray for the orbit scenes: the object, or the glossy floor, or the sky. Sets cr, cg, cb. */
    function traceOrbit(ox, oy, oz, dx, dy, dz) {
      const t = march(ox, oy, oz, dx, dy, dz);
      if (t >= 0) { surface(ox + dx * t, oy + dy * t, oz + dz * t, dx, dy, dz, true); return; }
      if (dy > -1e-4) { skyColor(dy); return; }

      const tf = (FLOOR - oy) / dy, fx = ox + dx * tf, fz = oz + dz * tf, r2 = fx * fx + fz * fz;
      const pool = exp(-r2 * 0.022);                     // the floor is lit in a pool and fades into the horizon
      if (pool < 0.004) { skyColor(0); return; }
      const f = cur.floor, key = cur.key, hz = cur.horizon;
      const sh = shadow(fx, FLOOR, fz, 0.05, 20);
      let fr = 1 + dy; fr = 0.16 + 0.7 * fr * fr * fr * fr * fr;          // more mirror-like at grazing angles
      // mirror image of the object in the floor
      const tr = march(fx, FLOOR, fz, dx, -dy, dz);
      if (tr >= 0) surface(fx + dx * tr, FLOOR - dy * tr, fz + dz * tr, dx, -dy, dz, false);
      else skyColor(-dy);
      const lit = LY * (0.12 + 0.88 * sh);
      const r = f[0] * (key[0] * lit + 0.3) + cr * fr, g = f[1] * (key[1] * lit + 0.3) + cg * fr, b = f[2] * (key[2] * lit + 0.3) + cb * fr;
      cr = hz[0] + (r - hz[0]) * pool; cg = hz[1] + (g - hz[1]) * pool; cb = hz[2] + (b - hz[2]) * pool;
    }

    /** One camera ray inside the tunnel: a headlamp, fog, and glow gathered from the ribs on the way. */
    function traceInside(ox, oy, oz, dx, dy, dz) {
      let t = 0.02, hit = false, glow = 0;
      for (let i = 0; i < 90 && t < 34; i++) {
        const d = map(ox + dx * t, oy + dy * t, oz + dz * t);
        if (d < 0.0015 * t) { hit = true; break; }
        glow += d / ((1 + aux * aux * 30) * (1 + 0.03 * t * t));     // strong near a rib, fading with distance
        t += d;
      }
      let r = 0, g = 0, b = 0;
      if (hit) {
        const x = ox + dx * t, y = oy + dy * t, z = oz + dz * t;
        normal(x, y, z);
        cur.color(x, y, z);
        const ndv = -(nx * dx + ny * dy + nz * dz), lamp = (ndv > 0 ? ndv : 0) * 1.5 / (1 + 0.06 * t * t);
        const ao = occlusion(x, y, z), fog = exp(-0.11 * t);
        r = (ar * (lamp + 0.06) * ao + er) * fog; g = (ag * (lamp + 0.08) * ao + eg) * fog; b = (ab * (lamp + 0.14) * ao + eb) * fog;
      }
      // tint the gathered glow with the colour of the ribs passing the camera
      pal(ribPal, floor(oz / RIB + 0.5) * 0.137 - 0.3 + time * 0.05);
      cr = r + (ar + 0.1) * glow * 0.6; cg = g + (ag + 0.1) * glow * 0.6; cb = b + (ab + 0.14) * glow * 0.6;
    }

    // ---------------------------------------------------------------- frame

    /**
     * Render rows y0, y0 + step, y0 + 2 step ... of a w x h picture into `out` (3 bytes per pixel,
     * rows packed one after another). Rendering every `step`-th row lets several threads share a
     * frame evenly. frame = { scene, t, az, el, dist, pixelAspect }; pixelAspect is a pixel's
     * width / height (1 for half blocks, 0.5 when one pixel is one whole character cell).
     */
    function render(out, w, h, y0, step, frame) {
      cur = scenes[frame.scene]; map = cur.map; time = frame.t;
      cur.setup(frame.t);
      cur.camera(frame);
      const inside = !!cur.inside, aspect = w * (frame.pixelAspect || 1) / h;
      // keep the subject in view on tall screens by fitting the narrower side
      const sx = aspect > 1 ? aspect : 1, sy = aspect > 1 ? 1 : 1 / aspect, focal = inside ? 0.95 : 2.1;
      const fx = fwx * focal, fy = fwy * focal, fz = fwz * focal, ox = cox, oy = coy, oz = coz;
      let o = 0;
      for (let y = y0; y < h; y += step) {
        const v = (1 - 2 * (y + 0.5) / h) * sy;
        const bx = fx + upx * v, by = fy + upy * v, bz = fz + upz * v;
        for (let x = 0; x < w; x++) {
          const u = (2 * (x + 0.5) / w - 1) * sx;
          let dx = bx + rxx * u, dy = by + rxy * u, dz = bz + rxz * u;
          const l = 1 / sqrt(dx * dx + dy * dy + dz * dz);
          dx *= l; dy *= l; dz *= l;
          if (inside) traceInside(ox, oy, oz, dx, dy, dz); else traceOrbit(ox, oy, oz, dx, dy, dz);
          // a slight darkening towards the corners, then exposure and gamma 2
          const vg = 1 - 0.16 * (u * u + v * v) / (sx * sx + sy * sy) * 2;
          out[o++] = 255.99 * sqrt(1 - exp(-cr * vg * 1.25));
          out[o++] = 255.99 * sqrt(1 - exp(-cg * vg * 1.25));
          out[o++] = 255.99 * sqrt(1 - exp(-cb * vg * 1.25));
        }
      }
      return out;
    }

    // ---------------------------------------------------------------- pixels -> characters

    const RAMP = ' .:-=+*#%@';     // darkest to brightest
    const HALF = 0x2580;           // the upper-half block character

    /** A grid of cells: a character code, a foreground colour and a background colour each. */
    function makeCells(cols, rows) {
      const n = cols * rows;
      return { cols, rows, ch: new Uint16Array(n), fg: new Uint8Array(n * 3), bg: new Uint8Array(n * 3) };
    }

    /**
     * Two rows of pixels become one row of text: each cell is an upper-half block whose foreground
     * colour is the top pixel and whose background colour is the bottom pixel.
     * `px` is cols x (2 rows) pixels, 3 bytes each.
     */
    function packHalfBlocks(px, cells) {
      const { cols, rows, ch, fg, bg } = cells, stride = cols * 3;
      for (let r = 0, c = 0; r < rows; r++) {
        let top = r * 2 * stride, bot = top + stride;
        for (let x = 0; x < cols; x++, c++, top += 3, bot += 3) {
          const i = c * 3;
          ch[c] = HALF;
          fg[i] = px[top]; fg[i + 1] = px[top + 1]; fg[i + 2] = px[top + 2];
          bg[i] = px[bot]; bg[i + 1] = px[bot + 1]; bg[i + 2] = px[bot + 2];
        }
      }
      return cells;
    }

    /**
     * One pixel becomes one character. Brightness picks the character from RAMP; the foreground is
     * the pixel's colour pushed towards full strength (the character's ink already carries most of
     * the brightness) and the background is a dim version of it. `px` is cols x rows pixels.
     */
    function asciiCells(px, cells) {
      const { ch, fg, bg } = cells, n = cells.cols * cells.rows, last = RAMP.length - 1;
      for (let c = 0, i = 0; c < n; c++, i += 3) {
        const r = px[i], g = px[i + 1], b = px[i + 2], m = r > g ? (r > b ? r : b) : (g > b ? g : b);
        const lum = (r * 0.299 + g * 0.587 + b * 0.114) / 255;
        ch[c] = RAMP.charCodeAt(min(last, floor(lum * (1.25 - 0.25 * lum) * (last + 0.999))));
        const k = m > 0 ? (50 + 205 * sqrt(lum)) / m : 0;
        fg[i] = r * k; fg[i + 1] = g * k; fg[i + 2] = b * k;
        bg[i] = r * 0.2; bg[i + 1] = g * 0.2; bg[i + 2] = b * 0.2;
      }
      return cells;
    }

    // ---------------------------------------------------------------- characters -> terminal

    const NUM = []; for (let i = 0; i < 256; i++) NUM.push(';' + i);
    const cube = v => (v * 5 + 127) / 255 | 0;                       // 0-255 -> 0-5 for the 256-colour cube
    const color256 = (r, g, b) => 16 + 36 * cube(r) + 6 * cube(g) + cube(b);

    /**
     * The escape codes that draw a grid of cells, starting at terminal row `top` (1 = first).
     * Colours are only sent when they change from the previous cell, which is most of the saving.
     * depth 24 uses "ESC[38;2;r;g;bm" true colour, depth 256 the 6x6x6 colour cube.
     */
    function toAnsi(cells, depth, top) {
      const { cols, rows, ch, fg, bg } = cells, deep = depth !== 256;
      let s = '', c = 0;
      for (let r = 0; r < rows; r++) {
        s += '\x1b[' + (r + (top || 1)) + ';1H';
        let pf = -1, pb = -1;                                        // colours in force; unknown at each row start
        for (let x = 0; x < cols; x++, c++) {
          const i = c * 3;
          const f = deep ? fg[i] << 16 | fg[i + 1] << 8 | fg[i + 2] : color256(fg[i], fg[i + 1], fg[i + 2]);
          const b = deep ? bg[i] << 16 | bg[i + 1] << 8 | bg[i + 2] : color256(bg[i], bg[i + 1], bg[i + 2]);
          if (f !== pf || b !== pb) {
            let e = '';
            if (f !== pf) e = deep ? ';38;2' + NUM[fg[i]] + NUM[fg[i + 1]] + NUM[fg[i + 2]] : ';38;5;' + f;
            if (b !== pb) e += deep ? ';48;2' + NUM[bg[i]] + NUM[bg[i + 1]] + NUM[bg[i + 2]] : ';48;5;' + b;
            s += '\x1b[' + e.slice(1) + 'm';
            pf = f; pb = b;
          }
          s += String.fromCharCode(ch[c]);
        }
        s += '\x1b[0m';
      }
      return s;
    }

    return { sdSphere, sdTorus, sdBox, smin, scenes, render, makeCells, packHalfBlocks, asciiCells, toAnsi, RAMP, HALF, BOUND };
  }

  const api = factory();
  // The page starts worker threads from this text, so it needs no second copy of the renderer
  // and still works when opened straight from disk.
  api.source = '(' + factory.toString() + ')()';
  root.Term = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
