/*
 * The geometry and optics of the path tracer, in plain JavaScript.
 *
 * The fragment shader (shaders.js) does the same things in GLSL, function for function. This copy
 * exists for two reasons: the tests run it in node, and the page uses it to find what you clicked on
 * (so it can focus there). `?debug=depth` lets the two be compared: see the README.
 *
 * Conventions: vectors are [x, y, z]; y is up; directions are unit length; a miss returns INF.
 */
(function (root) {
  'use strict';

  const INF = 1e30;
  const TMIN = 1e-4;                       // ignore hits closer than this: they are the surface we just left

  const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const len = a => Math.hypot(a[0], a[1], a[2]);
  const norm = a => mul(a, 1 / len(a));

  // ---------------------------------------------------------------- intersections

  /** Distance along the ray o + t·d to a sphere, nearest hit in front (which may be from inside). */
  function raySphere(o, d, c, r) {
    const oc = sub(o, c), b = dot(oc, d), h = b * b - (dot(oc, oc) - r * r);
    if (h < 0) return INF;
    const s = Math.sqrt(h);
    if (-b - s > TMIN) return -b - s;
    return -b + s > TMIN ? -b + s : INF;
  }

  /** A box of half-size `half`, turned by `rot` radians about the vertical axis through its centre. */
  function rayBox(o, d, c, half, rot) {
    const cs = Math.cos(rot), sn = Math.sin(rot);
    const turn = v => [cs * v[0] - sn * v[2], v[1], sn * v[0] + cs * v[2]];
    const lo = turn(sub(o, c)), ld = turn(d);
    let near = -INF, far = INF, nearAxis = 0, farAxis = 0;
    for (let k = 0; k < 3; k++) {
      const t0 = (-half[k] - lo[k]) / ld[k], t1 = (half[k] - lo[k]) / ld[k];
      const a = Math.min(t0, t1), b = Math.max(t0, t1);
      if (a > near) { near = a; nearAxis = k; }
      if (b < far) { far = b; farAxis = k; }
    }
    if (!(near <= far) || far < TMIN) return { t: INF, n: [0, 1, 0] };
    const entering = near > TMIN, axis = entering ? nearAxis : farAxis;
    const ln = [0, 0, 0];
    ln[axis] = (entering ? -1 : 1) * Math.sign(ld[axis]);
    return { t: entering ? near : far, n: [cs * ln[0] + sn * ln[2], ln[1], -sn * ln[0] + cs * ln[2]] };
  }

  /** An upright capped cylinder: radius r, half-height hh. */
  function rayCylinder(o, d, c, r, hh) {
    const oc = sub(o, c);
    let t = INF, n = [0, 1, 0];
    const a = d[0] * d[0] + d[2] * d[2];
    if (a > 1e-8) {
      const b = oc[0] * d[0] + oc[2] * d[2], q = b * b - a * (oc[0] * oc[0] + oc[2] * oc[2] - r * r);
      if (q > 0) {
        const s = Math.sqrt(q);
        for (const ts of [(-b - s) / a, (-b + s) / a]) {
          if (ts > TMIN && ts < t && Math.abs(oc[1] + ts * d[1]) < hh) {
            t = ts;
            n = [(oc[0] + ts * d[0]) / r, 0, (oc[2] + ts * d[2]) / r];
          }
        }
      }
    }
    if (Math.abs(d[1]) > 1e-8) {
      for (const side of [-1, 1]) {
        const tc = (side * hh - oc[1]) / d[1];
        const x = oc[0] + tc * d[0], z = oc[2] + tc * d[2];
        if (tc > TMIN && tc < t && x * x + z * z < r * r) { t = tc; n = [0, side, 0]; }
      }
    }
    return { t, n };
  }

  /**
   * The paper sweep photographers call an infinity cove: a floor (y = 0) that curves up through a
   * quarter cylinder of radius R into a wall (z = wallZ). There is no corner, so there is no horizon line.
   */
  function rayBackdrop(o, d, wallZ, R) {
    const zc = wallZ + R;                  // the cove's axis runs along x through (y = R, z = zc)
    let t = INF, n = [0, 1, 0];
    if (d[1] < 0) {
      const tf = -o[1] / d[1];
      if (tf > TMIN && o[2] + tf * d[2] >= zc) { t = tf; n = [0, 1, 0]; }
    }
    if (d[2] < 0) {
      const tw = (wallZ - o[2]) / d[2];
      if (tw > TMIN && tw < t && o[1] + tw * d[1] >= R) { t = tw; n = [0, 0, 1]; }
    }
    const oy = o[1] - R, oz = o[2] - zc, a = d[1] * d[1] + d[2] * d[2];
    if (a > 1e-9) {
      const b = oy * d[1] + oz * d[2], h = b * b - a * (oy * oy + oz * oz - R * R);
      if (h > 0) {
        const tc = (-b + Math.sqrt(h)) / a;                    // the far root: we are inside the cylinder
        const py = oy + tc * d[1], pz = oz + tc * d[2];
        if (tc > TMIN && tc < t && py < 0 && pz < 0) { t = tc; n = [0, -py / R, -pz / R]; }
      }
    }
    return { t, n };
  }

  /** Nearest hit among the objects and the backdrop. `id` is the object's index, or objects.length for the backdrop. */
  function intersect(scene, o, d) {
    let best = { t: INF, n: [0, 1, 0], id: -1 };
    scene.objects.forEach((ob, id) => {
      let h;
      if (ob.type === 'sphere') {
        const t = raySphere(o, d, ob.c, ob.r);
        h = { t, n: t < INF ? mul(sub(add(o, mul(d, t)), ob.c), 1 / ob.r) : [0, 1, 0] };
      } else if (ob.type === 'box') h = rayBox(o, d, ob.c, ob.half, ob.rot);
      else h = rayCylinder(o, d, ob.c, ob.r, ob.hh);
      if (h.t < best.t) best = { t: h.t, n: h.n, id };
    });
    const b = rayBackdrop(o, d, scene.wallZ, scene.cove);
    if (b.t < best.t) best = { t: b.t, n: b.n, id: scene.objects.length };
    return best;
  }

  // ---------------------------------------------------------------- surfaces

  const reflect = (d, n) => sub(d, mul(n, 2 * dot(d, n)));

  /**
   * Snell's law. `d` arrives at a surface whose normal `n` faces it; eta = n₁ / n₂ (the index we are
   * leaving over the index we are entering). Returns null when the light cannot get out: total internal reflection.
   */
  function refract(d, n, eta) {
    const cosi = -dot(d, n), k = 1 - eta * eta * (1 - cosi * cosi);
    return k < 0 ? null : add(mul(d, eta), mul(n, eta * cosi - Math.sqrt(k)));
  }

  /** Schlick's approximation to Fresnel reflectance: f0 head-on, rising to 1 at a glancing angle. */
  const schlick = (cos, f0) => f0 + (1 - f0) * (1 - cos) ** 5;
  const f0FromIor = ior => ((ior - 1) / (ior + 1)) ** 2;

  /**
   * How much of the light reflects off a glass surface. `cosi` is the cosine on the incoming side,
   * eta as in refract(). Schlick needs the angle on the thin (air) side, so going from glass to air
   * we use the refracted angle; past the critical angle everything reflects.
   */
  function dielectric(cosi, eta, ior) {
    const sin2t = eta * eta * (1 - cosi * cosi);
    if (sin2t >= 1) return 1;
    return schlick(eta > 1 ? Math.sqrt(1 - sin2t) : cosi, f0FromIor(ior));
  }

  // ---------------------------------------------------------------- sampling

  /** Square to disk without the crowding at the centre that polar coordinates give (Shirley and Chiu). */
  function concentricDisk(u, v) {
    const a = 2 * u - 1, b = 2 * v - 1;
    if (a === 0 && b === 0) return [0, 0];
    const wide = Math.abs(a) > Math.abs(b);
    const r = wide ? a : b, phi = wide ? Math.PI / 4 * b / a : Math.PI / 2 - Math.PI / 4 * a / b;
    return [r * Math.cos(phi), r * Math.sin(phi)];
  }

  /**
   * A direction around +z with probability proportional to cos θ: a disk sample lifted onto the
   * hemisphere. A matte surface's cosine factor then cancels against the probability, leaving only its colour.
   */
  function cosineSample(u, v) {
    const [x, y] = concentricDisk(u, v);
    return [x, y, Math.sqrt(Math.max(0, 1 - x * x - y * y))];
  }

  /**
   * Pick a microfacet normal for a rough (possibly brushed) metal, from those the viewer can actually
   * see (Heitz 2018). `v` is the direction back to the viewer in the surface's frame (z = normal);
   * ax and ay are the roughness along and across the brushing.
   */
  function sampleVNDF(v, ax, ay, u1, u2) {
    const vh = norm([ax * v[0], ay * v[1], v[2]]);
    const lensq = vh[0] * vh[0] + vh[1] * vh[1];
    const t1 = lensq > 1e-12 ? mul([-vh[1], vh[0], 0], 1 / Math.sqrt(lensq)) : [1, 0, 0];
    const t2 = cross(vh, t1);
    const r = Math.sqrt(u1), phi = 2 * Math.PI * u2, s = 0.5 * (1 + vh[2]);
    const p1 = r * Math.cos(phi);
    const p2 = (1 - s) * Math.sqrt(Math.max(0, 1 - p1 * p1)) + s * r * Math.sin(phi);
    const nh = add(add(mul(t1, p1), mul(t2, p2)), mul(vh, Math.sqrt(Math.max(0, 1 - p1 * p1 - p2 * p2))));
    return norm([ax * nh[0], ay * nh[1], Math.max(0, nh[2])]);
  }

  /** Smith's shadowing term for GGX: the fraction of microfacets a direction can see. */
  function smithG1(w, ax, ay) {
    const k = (ax * ax * w[0] * w[0] + ay * ay * w[1] * w[1]) / (w[2] * w[2]);
    return 2 / (1 + Math.sqrt(1 + k));
  }

  /**
   * Sample n of a 4-D low-discrepancy sequence (Roberts' R4, built on a generalised golden ratio),
   * in 32-bit fixed point so it stays exact however many samples have been taken.
   */
  const R4 = [3679390609, 3152041523, 2700274807, 2313257605];
  const rSequence = (n, k, offset = 0) => ((Math.imul(n, R4[k]) + offset) >>> 0) / 4294967296;

  // ---------------------------------------------------------------- camera

  /**
   * A camera orbiting `target`. Azimuth 0 looks straight at the backdrop; `fov` is the vertical field
   * of view in radians.
   */
  function camera({ az, el, dist, target, fov, aspect }) {
    const ce = Math.cos(el);
    const back = [Math.sin(az) * ce, Math.sin(el), Math.cos(az) * ce];
    const eye = add(target, mul(back, dist));
    const fwd = mul(back, -1);
    const right = norm(cross(fwd, [0, 1, 0]));
    const up = cross(right, fwd);
    const tanY = Math.tan(fov / 2);
    return { eye, fwd, right, up, tanX: tanY * aspect, tanY };
  }

  /** The ray through a point on the image; x and y run from -1 to 1, y up. A pinhole: everything sharp. */
  function cameraRay(cam, x, y) {
    return { o: cam.eye, d: norm(add(cam.fwd, add(mul(cam.right, x * cam.tanX), mul(cam.up, y * cam.tanY)))) };
  }

  /**
   * The same, through a lens of the given radius: start somewhere on the lens (lx, ly in the unit
   * disk) and aim at the point where the pinhole ray crosses the plane of focus.
   */
  function lensRay(cam, x, y, lx, ly, radius, focus) {
    const pin = cameraRay(cam, x, y);
    const sharp = add(cam.eye, mul(pin.d, focus / dot(pin.d, cam.fwd)));
    const o = add(cam.eye, add(mul(cam.right, lx * radius), mul(cam.up, ly * radius)));
    return { o, d: norm(sub(sharp, o)) };
  }

  // ---------------------------------------------------------------- lights and film

  /** A rectangular light at `at`, facing `toward`: its centre, two half-edge vectors and its normal. */
  function rectLight({ at, toward, width, height }) {
    const n = norm(sub(toward, at));
    const side = norm(cross(n, Math.abs(n[1]) > 0.99 ? [1, 0, 0] : [0, 1, 0]));
    return { c: at, u: mul(side, width / 2), v: mul(cross(side, n), height / 2), n, area: width * height };
  }

  /** Stephen Hill's fit of the ACES film curve: scene light in, display-ready (but still linear) colour out. */
  function aces(rgb) {
    const mat = (m, v) => [0, 1, 2].map(r => m[r][0] * v[0] + m[r][1] * v[1] + m[r][2] * v[2]);
    const v = mat([[0.59719, 0.35458, 0.04823], [0.07600, 0.90834, 0.01566], [0.02840, 0.13383, 0.83777]], rgb)
      .map(x => (x * (x + 0.0245786) - 0.000090537) / (x * (0.983729 * x + 0.4329510) + 0.238081));
    return mat([[1.60475, -0.53108, -0.07367], [-0.10208, 1.10813, -0.00605], [-0.00327, -0.07276, 1.07602]], v)
      .map(x => Math.min(1, Math.max(0, x)));
  }

  root.Optics = {
    INF, TMIN, add, sub, mul, dot, cross, len, norm,
    raySphere, rayBox, rayCylinder, rayBackdrop, intersect,
    reflect, refract, schlick, f0FromIor, dielectric,
    concentricDisk, cosineSample, sampleVNDF, smithG1, R4, rSequence,
    camera, cameraRay, lensRay, rectLight, aces,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
