/*
 * The flock: a 3D boids simulation with no DOM and no allocation per step, so it runs in node for
 * the tests exactly as it runs in the page.
 *
 * Every step the birds are counting-sorted into a uniform grid whose cells are one neighbour radius
 * wide, and the bird arrays themselves are reordered into cell order. A bird's neighbours are then
 * in 27 cells, which (because cells are numbered x-first) are 9 contiguous runs of memory.
 *
 * Units are metres and seconds.
 */
(function (root) {
  'use strict';

  const DEFAULTS = {
    radius: 2.0,          // a bird reacts to others closer than this
    sepRadius: 0.85,       // and pushes away from any closer than this
    maxNeighbours: 18,    // it stops looking once it has found this many (see README)
    separation: 38,       // steering weights
    alignment: 1.3,
    cohesion: 1.7,
    cruise: 10,           // preferred speed, scaled by mood
    minSpeed: 6,          // hard limits on speed
    maxSpeed: 17,
    maxAccel: 32,         // limit on steering from the flock; the falcon can add more
    speedHold: 1.5,       // how firmly a bird returns to cruising speed
    level: 0.5,           // damping of vertical speed: starlings fly mostly level
    noise: 1.2,           // random wander
    swirl: 1.5,           // slow, flock-sized eddies that keep the shape changing (artistic licence)
    mood: 0.35,           // 0 calm ... 1 startled
    stride: 1,            // steering is recomputed for 1/stride of the birds each step
    floor: 6,             // birds stay above this height
    roost: { x: 0, y: 40, z: 160, rx: 70, ry: 30, rz: 30, pull: 5, gather: 1.5 },
    predator: { active: false, x: 0, y: 0, z: 0, dx: 0, dy: 0, dz: 1, radius: 16, stretch: 1, strength: 55 },
    alarm: { speed: 45, window: 0.25, refractory: 2, kick: 2, rate: 0.12 },
  };

  const MAX_X = 128, MAX_Y = 32, MAX_Z = 128;   // grid limits; anything beyond lands in the edge cells
  // The (y, z) offsets of the 9 rows of cells around a bird. The bird's own row comes first.
  const OY = [0, -1, 0, 1, -1, 1, -1, 0, 1], OZ = [0, -1, -1, -1, 0, 0, 1, 1, 1];

  function create(options) {
    const o = options || {};
    const capacity = o.capacity || 20000;
    const f = {
      capacity, count: 0, time: 0, frame: 0,
      rng: (o.seed || 1) * 2654435761 >>> 0 || 1,
      pos: new Float32Array(capacity * 3), vel: new Float32Array(capacity * 3), acc: new Float32Array(capacity * 3),
      aux: new Float32Array(capacity * 2),      // per bird: a random number, and when it was last alarmed
      id: new Uint32Array(capacity),            // stable identity, since sorting moves birds about
      spare: {                                  // the sort writes here, then the two sets swap
        pos: new Float32Array(capacity * 3), vel: new Float32Array(capacity * 3), acc: new Float32Array(capacity * 3),
        aux: new Float32Array(capacity * 2), id: new Uint32Array(capacity),
      },
      cell: new Uint32Array(capacity),
      start: new Uint32Array(MAX_X * MAX_Y * MAX_Z + 1),   // start[c] .. start[c + 1] are the birds in cell c
      grid: { nx: 1, ny: 1, nz: 1, ox: 0, oy: 0, oz: 0, size: 1 },
      checks: 0,                                // distance tests made by the last step
      pairs: 0,                                 // neighbours found by the last step
      params: JSON.parse(JSON.stringify(DEFAULTS)),
    };
    if (o.params) Object.assign(f.params, o.params);
    setCount(f, o.count || 0);
    return f;
  }

  function random(f) {                          // xorshift32: repeatable from the seed
    let s = f.rng;
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
    f.rng = s >>> 0;
    return f.rng / 4294967296;
  }

  /** Place bird i somewhere in the roost volume, circling its vertical axis. */
  function scatter(f, i) {
    const r = f.params.roost, p = f.pos, v = f.vel;
    let x, y, z;
    do { x = random(f) * 2 - 1; y = random(f) * 2 - 1; z = random(f) * 2 - 1; } while (x * x + y * y + z * z > 1);
    p[i * 3] = r.x + x * r.rx * 0.62; p[i * 3 + 1] = r.y + y * r.ry * 0.62; p[i * 3 + 2] = r.z + z * r.rz * 0.62;
    const flat = Math.hypot(x * r.rx, z * r.rz) + 1e-6, s = f.params.cruise;
    v[i * 3] = -z * r.rz / flat * s + random(f) - 0.5;
    v[i * 3 + 1] = random(f) - 0.5;
    v[i * 3 + 2] = x * r.rx / flat * s + random(f) - 0.5;
  }

  /**
   * Change the number of birds. New ones appear beside birds already flying (so they are part of
   * the flock at once); surplus ones are removed at random rather than from one end, because the
   * arrays are in spatial order and that would bite a corner off the flock.
   */
  function setCount(f, n) {
    n = Math.max(0, Math.min(f.capacity, n | 0));
    while (f.count > n) {
      const last = --f.count, i = Math.floor(random(f) * (last + 1));
      for (const a of [f.pos, f.vel, f.acc]) for (let k = 0; k < 3; k++) a[i * 3 + k] = a[last * 3 + k];
      f.aux[i * 2] = f.aux[last * 2]; f.aux[i * 2 + 1] = f.aux[last * 2 + 1];
      f.id[i] = f.id[last];
    }
    const had = f.count;
    while (f.count < n) {
      const i = f.count++;
      if (had < 8) scatter(f, i);
      else {
        const j = Math.floor(random(f) * had);
        for (let k = 0; k < 3; k++) {
          f.pos[i * 3 + k] = f.pos[j * 3 + k] + (random(f) - 0.5) * 2.4;
          f.vel[i * 3 + k] = f.vel[j * 3 + k];
        }
      }
      f.acc[i * 3] = f.acc[i * 3 + 1] = f.acc[i * 3 + 2] = 0;
      f.aux[i * 2] = random(f);
      f.aux[i * 2 + 1] = -1000;
      f.id[i] = i;
    }
  }

  /** Counting sort of the birds into grid cells. Afterwards the bird arrays are in cell order. */
  function sort(f) {
    const n = f.count, pos = f.pos, g = f.grid, size = f.params.radius, inv = 1 / size;
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (let i = 0; i < n * 3; i += 3) {
      const x = pos[i], y = pos[i + 1], z = pos[i + 2];
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (z < z0) z0 = z; if (z > z1) z1 = z;
    }
    if (!n) x0 = y0 = z0 = x1 = y1 = z1 = 0;
    // A bird far outside the limits shares an edge cell with others. That costs time, never
    // correctness: clamping cannot move two birds more than one cell apart if they weren't already.
    const nx = Math.min(MAX_X, Math.floor((x1 - x0) * inv) + 1), ny = Math.min(MAX_Y, Math.floor((y1 - y0) * inv) + 1);
    const nz = Math.min(MAX_Z, Math.floor((z1 - z0) * inv) + 1), cells = nx * ny * nz;
    g.nx = nx; g.ny = ny; g.nz = nz; g.ox = x0; g.oy = y0; g.oz = z0; g.size = size;

    const start = f.start, cell = f.cell;
    start.fill(0, 0, cells + 1);
    for (let i = 0; i < n; i++) {
      let cx = (pos[i * 3] - x0) * inv | 0, cy = (pos[i * 3 + 1] - y0) * inv | 0, cz = (pos[i * 3 + 2] - z0) * inv | 0;
      if (cx >= nx) cx = nx - 1;
      if (cy >= ny) cy = ny - 1;
      if (cz >= nz) cz = nz - 1;
      start[cell[i] = cx + nx * (cy + ny * cz)]++;
    }
    for (let c = 1; c < cells; c++) start[c] += start[c - 1];      // start[c] is now the END of cell c
    start[cells] = n;

    const s = f.spare, vel = f.vel, acc = f.acc, aux = f.aux, id = f.id;
    const pos2 = s.pos, vel2 = s.vel, acc2 = s.acc, aux2 = s.aux, id2 = s.id;
    for (let i = n - 1; i >= 0; i--) {                             // filling backwards leaves start[c] at the beginning
      const j = --start[cell[i]], a = i * 3, b = j * 3;
      pos2[b] = pos[a]; pos2[b + 1] = pos[a + 1]; pos2[b + 2] = pos[a + 2];
      vel2[b] = vel[a]; vel2[b + 1] = vel[a + 1]; vel2[b + 2] = vel[a + 2];
      acc2[b] = acc[a]; acc2[b + 1] = acc[a + 1]; acc2[b + 2] = acc[a + 2];
      aux2[j * 2] = aux[i * 2]; aux2[j * 2 + 1] = aux[i * 2 + 1];
      id2[j] = id[i];
    }
    s.pos = pos; s.vel = vel; s.acc = acc; s.aux = aux; s.id = id;
    f.pos = pos2; f.vel = vel2; f.acc = acc2; f.aux = aux2; f.id = id2;
  }

  /**
   * Every bird within `radius` of bird i, by index into the sorted arrays, written to `out`.
   * Returns how many. Call sort() first. This is the plain version of the search that steer()
   * has inlined; the tests compare both with a brute-force search.
   */
  function neighbours(f, i, out) {
    const { nx, ny, nz, ox, oy, oz, size } = f.grid, pos = f.pos, start = f.start, inv = 1 / size, r2 = size * size;
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    const cx = Math.min(nx - 1, (x - ox) * inv | 0), cy = Math.min(ny - 1, (y - oy) * inv | 0), cz = Math.min(nz - 1, (z - oz) * inv | 0);
    let found = 0;
    for (let r = 0; r < 9; r++) {
      const yy = cy + OY[r], zz = cz + OZ[r];
      if (yy < 0 || yy >= ny || zz < 0 || zz >= nz) continue;
      const row = nx * (yy + ny * zz);
      for (let j = start[row + Math.max(cx - 1, 0)], end = start[row + Math.min(cx + 1, nx - 1) + 1]; j < end; j++) {
        const dx = pos[j * 3] - x, dy = pos[j * 3 + 1] - y, dz = pos[j * 3 + 2] - z;
        if (j !== i && dx * dx + dy * dy + dz * dz < r2) out[found++] = j;
      }
    }
    return found;
  }

  /** Work out each bird's acceleration from its neighbours, the roost, the falcon and its nerves. */
  function steer(f, dt) {
    const P = f.params, n = f.count, pos = f.pos, vel = f.vel, acc = f.acc, aux = f.aux, id = f.id, start = f.start;
    const { nx, ny, nz, ox, oy, oz } = f.grid, inv = 1 / f.grid.size, time = f.time, frame = f.frame;
    const R2 = P.radius * P.radius, S = P.sepRadius, S2 = S * S, K = P.maxNeighbours;
    const mood = P.mood, wSep = P.separation, wAli = P.alignment, wCoh = P.cohesion;
    const cruise = P.cruise * (0.8 + 0.5 * mood), noise = P.noise * (0.5 + 1.5 * mood), swirl = P.swirl * (0.6 + mood);
    const stride = Math.max(1, P.stride | 0), maxA = P.maxAccel, floor = P.floor + 4;
    const ro = P.roost, irx = 1 / ro.rx, iry = 1 / ro.ry, irz = 1 / ro.rz;
    const kx = 4.8 * irx, ky = 4.8 * iry, kz = 4.8 * irz;        // eddies about 1.3 roost radii across
    const pr = P.predator, hunted = pr.active, pR = pr.radius, pS2 = pr.stretch * pr.stretch;
    const al = P.alarm, kick = al.kick * (0.5 + mood), lag = 1 / al.speed, fresh = al.window, beat = stride * dt + 1e-4;
    let rng = f.rng, checks = 0, pairs = 0;

    for (let i = 0; i < n; i++) {
      if (stride > 1 && (id[i] + frame) % stride) continue;
      const i3 = i * 3, x = pos[i3], y = pos[i3 + 1], z = pos[i3 + 2], vx = vel[i3], vy = vel[i3 + 1], vz = vel[i3 + 2];
      let cx = (x - ox) * inv | 0, cy = (y - oy) * inv | 0, cz = (z - oz) * inv | 0;
      if (cx >= nx) cx = nx - 1;
      if (cy >= ny) cy = ny - 1;
      if (cz >= nz) cz = nz - 1;
      const since = time - aux[i * 2 + 1];
      let canSpread = since > al.refractory;
      let found = 0, sx = 0, sy = 0, sz = 0, ax = 0, ay = 0, az = 0, px = 0, py = 0, pz = 0;
      let jolt = false, jx = 0, jy = 0, jz = 0;

      // The 8 outer rows are visited in an order that changes per bird and per step, so that the
      // neighbour limit doesn't always favour the same side.
      const turn = (i + frame) & 7;
      scan: for (let r = 0; r < 9; r++) {
        const o = r ? 1 + ((r - 1 + turn) & 7) : 0, yy = cy + OY[o], zz = cz + OZ[o];
        if (yy < 0 || yy >= ny || zz < 0 || zz >= nz) continue;
        const row = nx * (yy + ny * zz), end = start[row + (cx < nx - 1 ? cx + 1 : cx) + 1];
        let j = start[row + (cx > 0 ? cx - 1 : 0)];
        checks += end - j;
        for (; j < end; j++) {
          const j3 = j * 3, dx = pos[j3] - x, dy = pos[j3 + 1] - y, dz = pos[j3 + 2] - z, d2 = dx * dx + dy * dy + dz * dz;
          if (d2 >= R2 || j === i) continue;
          found++;
          sx += dx; sy += dy; sz += dz;
          ax += vel[j3]; ay += vel[j3 + 1]; az += vel[j3 + 2];
          if (d2 < S2) {                                         // too close: push apart, harder when nearer
            const d = Math.sqrt(d2) + 1e-6, w = (1 - d / S) / d;
            px -= dx * w; py -= dy * w; pz -= dz * w;
          }
          if (canSpread && time - aux[j * 2 + 1] < fresh) {      // a neighbour is flinching, or about to: so will this one,
            canSpread = false;                                   // as much later as a wave would take to cover the gap
            aux[i * 2 + 1] = aux[j * 2 + 1] + Math.sqrt(d2) * lag;
          }
          if (found >= K) { checks -= end - j - 1; break scan; }
        }
      }
      pairs += found;

      let fx = px * wSep, fy = py * wSep, fz = pz * wSep;
      if (found) {
        // Cohesion fades as the neighbourhood fills up, so a crowd doesn't collapse into a knot.
        const m = 1 / found, crowd = found / K, coh = wCoh * (1 - crowd * crowd) * m;
        fx += (ax * m - vx) * wAli + sx * coh;
        fy += (ay * m - vy) * wAli + sy * coh;
        fz += (az * m - vz) * wAli + sz * coh;
      }

      // Roost: a faint pull towards its middle everywhere, and a firm one outside the ellipsoid.
      const qx = (x - ro.x) * irx, qy = (y - ro.y) * iry, qz = (z - ro.z) * irz, q2 = qx * qx + qy * qy + qz * qz;
      let k = ro.gather;
      if (q2 > 1) { const q = Math.sqrt(q2); k += Math.min(18, ro.pull * (q - 1) * 4 + 1.5) / q; }
      fx -= qx * k; fy -= qy * k; fz -= qz * k;
      if (y < floor) fy += (floor - y) * 6;

      // Eddies: three slow standing waves, different in each part of the flock.
      const ex = x - ro.x, ey = y - ro.y, ez = z - ro.z;
      fx += swirl * (Math.sin(ez * kz + 0.31 * time) + Math.sin(ey * ky * 1.9 - 0.23 * time + 1.3));
      fy += swirl * 0.8 * Math.sin(ex * kx * 1.1 + 0.27 * time + 2.1);
      fz += swirl * (Math.sin(ex * kx - 0.29 * time + 0.7) + Math.sin(ey * ky * 1.6 + 0.19 * time));

      rng ^= rng << 13; rng ^= rng >>> 17; rng ^= rng << 5;      // one random number, three axes from its bits
      fx += ((rng & 1023) / 511.5 - 1) * noise;
      fy += ((rng >>> 10 & 1023) / 511.5 - 1) * noise * 0.4;
      fz += ((rng >>> 20 & 1023) / 511.5 - 1) * noise;

      const speed = Math.sqrt(vx * vx + vy * vy + vz * vz) + 1e-6, hold = (cruise - speed) * P.speedHold / speed;
      fx += vx * hold; fy += vy * hold - vy * P.level; fz += vz * hold;

      const m2 = fx * fx + fy * fy + fz * fz;
      if (m2 > maxA * maxA) { const k = maxA / Math.sqrt(m2); fx *= k; fy *= k; fz *= k; }

      // The falcon. Distance is measured with the direction along `d` (the watcher's line of sight)
      // shrunk by `stretch`, so the zone of fear is a rod pointing away from the camera.
      if (hunted) {
        const rx = x - pr.x, ry = y - pr.y, rz = z - pr.z, along = rx * pr.dx + ry * pr.dy + rz * pr.dz;
        const ux = rx - along * pr.dx, uy = ry - along * pr.dy, uz = rz - along * pr.dz;
        const d2 = ux * ux + uy * uy + uz * uz + along * along * pS2;
        if (d2 < pR * pR) {
          const d = Math.sqrt(d2) + 1e-6, near = 1 - d / pR, k = pr.strength * near / d, a = along * pS2;
          fx += (ux + a * pr.dx) * k; fy += (uy + a * pr.dy) * k; fz += (uz + a * pr.dz) * k;
          if (since > 1.2) { jolt = true; jx = ux; jy = uy; jz = uz; }
        }
      }
      if (jolt) {                                              // from the falcon: jump away from it, now
        aux[i * 2 + 1] = time;
        const k = kick / (Math.sqrt(jx * jx + jy * jy + jz * jz) + 1e-6);
        vel[i3] = vx + jx * k; vel[i3 + 1] = vy + jy * k * 0.5; vel[i3 + 2] = vz + jz * k;
      } else if (since >= 0 && since < beat) {                 // the wave has just arrived: a jink to one side
        const k = kick / speed;
        vel[i3] = vx + vz * k; vel[i3 + 2] = vz - vx * k;
      }
      acc[i3] = fx; acc[i3 + 1] = fy; acc[i3 + 2] = fz;
    }
    f.rng = rng >>> 0 || 1;
    f.checks = checks; f.pairs = pairs;

    // Now and then one bird takes fright at nothing, more often when the flock is nervous.
    if (n && random(f) < dt * al.rate * mood * mood * 8) startle(f, Math.floor(random(f) * n));
  }

  /**
   * Alarm bird i now. Each bird stores the moment the alarm reaches it: its neighbour's moment plus
   * the gap between them at the wave's speed. So word may pass down the arrays within one step, but
   * the flinch itself crosses the flock at a steady `alarm.speed`, the same in every direction.
   */
  function startle(f, i) { f.aux[i * 2 + 1] = f.time; }

  function integrate(f, dt) {
    const n3 = f.count * 3, pos = f.pos, vel = f.vel, acc = f.acc, lo = f.params.minSpeed, hi = f.params.maxSpeed;
    for (let i = 0; i < n3; i += 3) {
      let vx = vel[i] + acc[i] * dt, vy = vel[i + 1] + acc[i + 1] * dt, vz = vel[i + 2] + acc[i + 2] * dt;
      const s2 = vx * vx + vy * vy + vz * vz;
      if (s2 > hi * hi || s2 < lo * lo) {
        const s = Math.sqrt(s2);
        if (s < 1e-6) { vx = lo; vy = vz = 0; }
        else { const k = (s > hi ? hi : lo) / s; vx *= k; vy *= k; vz *= k; }
      }
      vel[i] = vx; vel[i + 1] = vy; vel[i + 2] = vz;
      pos[i] += vx * dt; pos[i + 1] += vy * dt; pos[i + 2] += vz * dt;
    }
  }

  function step(f, dt) {
    sort(f);
    steer(f, dt);
    integrate(f, dt);
    f.time += dt;
    f.frame++;
  }

  root.Flock = { DEFAULTS, create, setCount, sort, neighbours, steer, integrate, step, startle, random };
})(typeof globalThis !== 'undefined' ? globalThis : window);
