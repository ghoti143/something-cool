/*
 * GLSL. `trace` is the path tracer: each call adds a few more samples per pixel to a running total.
 * `show` divides the total by the number of samples and develops it for the screen. `probe` averages
 * the ray counter so the page can report rays per second.
 *
 * The intersection, Fresnel, refraction and sampling routines here have line-for-line twins in
 * optics.js, which is where they are tested.
 */
(function (root) {
  'use strict';

  const fullscreen = `#version 300 es
void main() {
  gl_Position = vec4(vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4.0 - 1.0, 0.0, 1.0);
}`;

  const trace = (objects, lights) => `#version 300 es
precision highp float;
precision highp int;
#define N ${objects}
#define LIGHTS ${lights}
const float INF = 1e30, TMIN = 1e-4, OFFSET = 4e-4, PI = 3.14159265359;

uniform sampler2D uPrev;                 // running total: rgb = light, a = rays traced
uniform vec2 uRes;                       // size of the region being rendered
uniform float uKeep;                     // 1: add to the total, 0: start again
uniform int uSpp, uBounces, uDebug;
uniform uint uIndex, uTick;              // samples taken so far (never reset), frame number

uniform vec3 uEye, uFwd, uRight, uUp;    // right and up are scaled by the tangent of the half field of view
uniform vec3 uLensX, uLensY;             // unit right and up, scaled by the lens radius
uniform float uFocus;

uniform vec4 uGeo[N], uDim[N], uCol[N], uMat[N];
uniform vec4 uPaper, uPaperMat;
uniform vec2 uCove;                      // wall z, cove radius
uniform vec3 uSkyHorizon, uSkyTop;
uniform int uLights;
uniform vec3 uLc[LIGHTS], uLu[LIGHTS], uLv[LIGHTS], uLn[LIGHTS], uLe[LIGHTS];
uniform float uClamp;

out vec4 total;

// ------------------------------------------------------------ random numbers

uint state;
uint pcg(uint v) {                        // PCG hash (Jarzynski and Olano's survey): good and cheap
  v = v * 747796405u + 2891336453u;
  uint w = ((v >> ((v >> 28u) + 4u)) ^ v) * 277803737u;
  return (w >> 22u) ^ w;
}
float rnd() { state = pcg(state); return float(state >> 8) * (1.0 / 16777216.0); }
float unit(uint v) { return float(v >> 8) * (1.0 / 16777216.0); }

// ------------------------------------------------------------ shapes

float sphere(vec3 oc, vec3 d, float r) {
  float b = dot(oc, d), h = b * b - (dot(oc, oc) - r * r);
  if (h < 0.0) return INF;
  h = sqrt(h);
  if (-b - h > TMIN) return -b - h;
  return -b + h > TMIN ? -b + h : INF;
}

float box(vec3 oc, vec3 d, vec3 half_, float rot, out vec3 n) {
  float c = cos(rot), s = sin(rot);
  vec3 lo = vec3(c * oc.x - s * oc.z, oc.y, s * oc.x + c * oc.z);
  vec3 ld = vec3(c * d.x - s * d.z, d.y, s * d.x + c * d.z);
  vec3 t0 = (-half_ - lo) / ld, t1 = (half_ - lo) / ld;
  vec3 a = min(t0, t1), b = max(t0, t1);
  float tNear = max(a.x, max(a.y, a.z)), tFar = min(b.x, min(b.y, b.z));
  if (!(tNear <= tFar) || tFar < TMIN) return INF;
  bool entering = tNear > TMIN;
  vec3 ln = entering ? -sign(ld) * vec3(equal(a, vec3(tNear))) : sign(ld) * vec3(equal(b, vec3(tFar)));
  n = normalize(vec3(c * ln.x + s * ln.z, ln.y, -s * ln.x + c * ln.z));
  return entering ? tNear : tFar;
}

float cylinder(vec3 oc, vec3 d, float r, float hh, out vec3 n) {
  float t = INF, a = dot(d.xz, d.xz);
  if (a > 1e-8) {
    float b = dot(oc.xz, d.xz), q = b * b - a * (dot(oc.xz, oc.xz) - r * r);
    if (q > 0.0) {
      q = sqrt(q);
      float ts = (-b - q) / a;
      if (!(ts > TMIN && abs(oc.y + ts * d.y) < hh)) ts = (-b + q) / a;
      if (ts > TMIN && abs(oc.y + ts * d.y) < hh) { t = ts; n = vec3(oc.x + ts * d.x, 0.0, oc.z + ts * d.z) / r; }
    }
  }
  if (abs(d.y) > 1e-8) {
    for (float side = -1.0; side < 2.0; side += 2.0) {
      float tc = (side * hh - oc.y) / d.y;
      vec2 p = oc.xz + tc * d.xz;
      if (tc > TMIN && tc < t && dot(p, p) < r * r) { t = tc; n = vec3(0.0, side, 0.0); }
    }
  }
  return t;
}

// The paper sweep: floor, quarter-cylinder cove, wall. See rayBackdrop in optics.js.
float backdrop(vec3 o, vec3 d, out vec3 n) {
  float wallZ = uCove.x, R = uCove.y, zc = wallZ + R, t = INF;
  if (d.y < 0.0) {
    float tf = -o.y / d.y;
    if (tf > TMIN && o.z + tf * d.z >= zc) { t = tf; n = vec3(0.0, 1.0, 0.0); }
  }
  if (d.z < 0.0) {
    float tw = (wallZ - o.z) / d.z;
    if (tw > TMIN && tw < t && o.y + tw * d.y >= R) { t = tw; n = vec3(0.0, 0.0, 1.0); }
  }
  vec2 oc = o.yz - vec2(R, zc);
  float a = dot(d.yz, d.yz);
  if (a > 1e-9) {
    float b = dot(oc, d.yz), h = b * b - a * (dot(oc, oc) - R * R);
    if (h > 0.0) {
      float tc = (-b + sqrt(h)) / a;
      vec2 p = oc + tc * d.yz;
      if (tc > TMIN && tc < t && p.x < 0.0 && p.y < 0.0) { t = tc; n = vec3(0.0, -p / R); }
    }
  }
  return t;
}

float object(int i, vec3 o, vec3 d, out vec3 n) {
  vec3 oc = o - uGeo[i].xyz;
  int type = int(uGeo[i].w);
  if (type == 0) {
    float t = sphere(oc, d, uDim[i].x);
    n = (oc + t * d) / uDim[i].x;
    return t;
  }
  if (type == 1) return box(oc, d, uDim[i].xyz, uDim[i].w, n);
  return cylinder(oc, d, uDim[i].x, uDim[i].y, n);
}

// Nearest surface. id is the object's index, or N for the paper.
float scene(vec3 o, vec3 d, out vec3 n, out int id) {
  float t = backdrop(o, d, n);
  id = N;
  for (int i = 0; i < N; i++) {
    vec3 ni;
    float ti = object(i, o, d, ni);
    if (ti < t) { t = ti; n = ni; id = i; }
  }
  return t;
}

// Is anything in the way? Only the objects can be: the sweep is concave and the lights are inside it.
bool blocked(vec3 o, vec3 d, float reach) {
  for (int i = 0; i < N; i++) {
    vec3 ni;
    if (object(i, o, d, ni) < reach) return true;
  }
  return false;
}

// ------------------------------------------------------------ lights

// A softbox is brightest in the middle and falls off towards its edges.
vec3 emitted(int i, vec2 uv) {
  float edge = max(abs(uv.x), abs(uv.y));
  return uLe[i] * (1.0 - 0.5 * smoothstep(0.15, 1.0, edge));
}

// Lights shine from one face only and are invisible from behind, like a softbox out of shot.
float light(int i, vec3 o, vec3 d, out vec2 uv) {
  float dn = dot(d, uLn[i]);
  if (dn > -1e-6) return INF;
  float t = dot(uLc[i] - o, uLn[i]) / dn;
  if (t < TMIN) return INF;
  vec3 q = o + d * t - uLc[i];
  uv = vec2(dot(q, uLu[i]) / dot(uLu[i], uLu[i]), dot(q, uLv[i]) / dot(uLv[i], uLv[i]));
  return max(abs(uv.x), abs(uv.y)) < 1.0 ? t : INF;
}

vec3 sky(vec3 d) {
  return mix(uSkyHorizon, uSkyTop, sqrt(clamp(d.y, 0.0, 1.0)));
}

// ------------------------------------------------------------ sampling

vec2 concentricDisk(vec2 u) {
  vec2 p = 2.0 * u - 1.0;
  if (p == vec2(0.0)) return p;
  bool wide = abs(p.x) > abs(p.y);
  float r = wide ? p.x : p.y, phi = wide ? PI / 4.0 * p.y / p.x : PI / 2.0 - PI / 4.0 * p.x / p.y;
  return r * vec2(cos(phi), sin(phi));
}

vec3 cosineSample(vec2 u) {
  vec2 p = concentricDisk(u);
  return vec3(p, sqrt(max(0.0, 1.0 - dot(p, p))));
}

vec3 sampleVNDF(vec3 v, float ax, float ay, vec2 u) {
  vec3 vh = normalize(vec3(ax * v.x, ay * v.y, v.z));
  float lensq = dot(vh.xy, vh.xy);
  vec3 t1 = lensq > 1e-12 ? vec3(-vh.y, vh.x, 0.0) * inversesqrt(lensq) : vec3(1.0, 0.0, 0.0);
  vec3 t2 = cross(vh, t1);
  float r = sqrt(u.x), phi = 2.0 * PI * u.y, s = 0.5 * (1.0 + vh.z);
  float p1 = r * cos(phi);
  float p2 = (1.0 - s) * sqrt(max(0.0, 1.0 - p1 * p1)) + s * r * sin(phi);
  vec3 nh = p1 * t1 + p2 * t2 + sqrt(max(0.0, 1.0 - p1 * p1 - p2 * p2)) * vh;
  return normalize(vec3(ax * nh.x, ay * nh.y, max(0.0, nh.z)));
}

float smithG1(vec3 w, float ax, float ay) {
  float k = (ax * ax * w.x * w.x + ay * ay * w.y * w.y) / (w.z * w.z);
  return 2.0 / (1.0 + sqrt(1.0 + k));
}

float schlick(float c, float f0) { return f0 + (1.0 - f0) * pow(1.0 - c, 5.0); }

// Reflect off a rough surface: choose a microfacet, mirror in it. Returns false if the result points
// into the surface. t is the brushing direction; weight is the shadowing left after importance sampling.
bool roughReflect(vec3 d, vec3 n, vec3 t, vec2 alpha, out vec3 outDir, out float weight, out float cosH) {
  if (alpha.x <= 0.0) {
    outDir = reflect(d, n); weight = 1.0; cosH = -dot(d, n);
    return true;
  }
  vec3 b = cross(n, t);
  vec3 v = vec3(-dot(d, t), -dot(d, b), -dot(d, n));
  vec3 h = sampleVNDF(v, alpha.x, alpha.y, vec2(rnd(), rnd()));
  vec3 l = reflect(-v, h);
  if (l.z <= 1e-5) return false;
  cosH = dot(v, h);
  weight = smithG1(l, alpha.x, alpha.y);
  outDir = normalize(l.x * t + l.y * b + l.z * n);
  return true;
}

// ------------------------------------------------------------ one path

float rays;

vec3 path(vec3 o, vec3 d) {
  vec3 L = vec3(0.0), T = vec3(1.0);
  bool sharp = true;                     // did the last bounce come off a mirror-like lobe?
  bool scattered = false;                // has the path left a matte surface yet?
  for (int bounce = 0; bounce < uBounces; bounce++) {
    vec3 n; int id;
    float t = scene(o, d, n, id);
    rays += 1.0;

    // Lights are found two ways: by aiming at them from matte surfaces (below), and by running into
    // them. Count the second only when the first was not tried, or the light would be counted twice.
    int hitLight = -1; vec2 luv;
    for (int i = 0; i < uLights; i++) {
      vec2 uv;
      float tl = light(i, o, d, uv);
      if (tl < t) { t = tl; hitLight = i; luv = uv; }
    }
    vec3 found = vec3(0.0);
    bool done = false;
    if (hitLight >= 0) { if (sharp) found = emitted(hitLight, luv); done = true; }
    else if (t >= INF) { found = sky(d); done = true; }
    if (done) {
      found *= T;
      if (scattered) found *= min(1.0, uClamp / max(found.r, max(found.g, max(found.b, 1e-6))));
      return L + found;
    }

    vec3 p = o + d * t;
    bool inside = dot(d, n) > 0.0;
    vec3 nf = inside ? -n : n;
    vec4 col = id == N ? uPaper : uCol[id];
    vec4 mat = id == N ? uPaperMat : uMat[id];
    int kind = int(col.a);
    if (id == N && n.y < 0.999) kind = 0;                          // a glossy sheet lies on the floor only; the wall stays matte

    // The grain of a brushed surface runs in circles around the object's vertical axis, as if turned on a lathe.
    vec3 around = id == N ? vec3(1.0, 0.0, 0.0) : cross(vec3(0.0, 1.0, 0.0), p - uGeo[min(id, N - 1)].xyz);
    around -= nf * dot(around, nf);
    vec3 tangent = dot(around, around) > 1e-8 ? normalize(around) : normalize(cross(nf, vec3(0.0, 0.0, 1.0)));

    if (kind == 3) {                     // glass
      if (inside) T *= exp(-mat.w * t * (1.0 - col.rgb));          // Beer–Lambert: colour deepens with thickness
      float eta = inside ? mat.z : 1.0 / mat.z;
      float cosi = -dot(d, nf), sin2t = eta * eta * (1.0 - cosi * cosi);
      float f0 = (mat.z - 1.0) / (mat.z + 1.0); f0 *= f0;
      float F = sin2t >= 1.0 ? 1.0 : schlick(inside ? sqrt(1.0 - sin2t) : cosi, f0);
      if (rnd() < F) { d = reflect(d, nf); o = p + nf * OFFSET; }
      else { d = normalize(eta * d + (eta * cosi - sqrt(1.0 - sin2t)) * nf); o = p - nf * OFFSET; }
      sharp = true;
      continue;
    }

    if (kind == 2) {                     // metal: the colour is the reflectance, rising to white at a glancing angle
      vec3 r; float w, cosH;
      if (!roughReflect(d, nf, tangent, mat.xy, r, w, cosH)) break;
      T *= w * (col.rgb + (1.0 - col.rgb) * pow(1.0 - cosH, 5.0));
      d = r; o = p + nf * OFFSET; sharp = true;
    } else {
      if (kind == 1) {                   // glazed: a clear coat reflects a Fresnel share, the rest reaches the colour below
        // The reflection is faint but can be very bright, so follow it more often than its share
        // (at least one path in four) and weight both choices to keep the average right.
        float F = schlick(-dot(d, nf), 0.04), q = max(F, 0.25);
        vec3 r; float w, cosH;
        if (rnd() < q) {
          if (!roughReflect(d, nf, tangent, mat.xy, r, w, cosH)) break;
          T *= w * F / q;
          d = r; o = p + nf * OFFSET; sharp = true;
          continue;
        }
        T *= (1.0 - F) / (1.0 - q);
      }
      // Matte. First aim straight at a light (next-event estimation)...
      o = p + nf * OFFSET;
      if (uLights > 0) {
        int i = min(int(rnd() * float(uLights)), uLights - 1);
        vec2 uv = vec2(rnd(), rnd()) * 2.0 - 1.0;
        vec3 toLight = uLc[i] + uLu[i] * uv.x + uLv[i] * uv.y - o;
        float dist2 = dot(toLight, toLight), dist = sqrt(dist2);
        vec3 wi = toLight / dist;
        float cosS = dot(nf, wi), cosL = -dot(uLn[i], wi);
        if (cosS > 0.0 && cosL > 0.0) {
          rays += 1.0;
          if (!blocked(o, wi, dist - 2.0 * OFFSET)) {
            float area = 4.0 * length(uLu[i]) * length(uLv[i]);
            vec3 direct = T * col.rgb * emitted(i, uv) * (cosS * cosL * area / (PI * dist2) * float(uLights));
            if (scattered) direct *= min(1.0, uClamp / max(direct.r, max(direct.g, max(direct.b, 1e-6))));
            L += direct;
          }
        }
      }
      // ...then carry on in a cosine-weighted direction, which cancels the cosine and the 1/π.
      vec3 b = cross(nf, tangent);
      vec3 s = cosineSample(vec2(rnd(), rnd()));
      d = normalize(s.x * tangent + s.y * b + s.z * nf);
      T *= col.rgb;
      sharp = false; scattered = true;
    }

    // Russian roulette: dim paths are ended at random, and the survivors boosted to make up for it.
    if (bounce > 2) {
      float keep = clamp(max(T.r, max(T.g, T.b)), 0.05, 1.0);
      if (rnd() > keep) break;
      T /= keep;
    }
  }
  return L;
}

void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  uint pixel = pcg(uint(px.x) + pcg(uint(px.y)));
  state = pcg(pixel + uTick);
  rays = 0.0;

  if (uDebug == 1) {                     // distance and id of the first surface, for checking against optics.js
    vec2 ndc = (gl_FragCoord.xy / uRes) * 2.0 - 1.0;
    vec3 n; int id;
    float t = scene(uEye, normalize(uFwd + ndc.x * uRight + ndc.y * uUp), n, id);
    total = vec4(t, float(id), 0.0, 1.0);
    return;
  }

  // The first four dimensions (where in the pixel, where on the lens) follow a low-discrepancy
  // sequence, shifted per pixel, so they cover their ranges evenly instead of clumping.
  uvec4 shift = uvec4(pcg(pixel + 1u), pcg(pixel + 2u), pcg(pixel + 3u), pcg(pixel + 4u));
  vec3 sum = vec3(0.0);
  for (int s = 0; s < uSpp; s++) {
    uvec4 q = (uIndex + uint(s)) * uvec4(3679390609u, 3152041523u, 2700274807u, 2313257605u) + shift;
    vec2 ndc = ((gl_FragCoord.xy - 0.5 + vec2(unit(q.x), unit(q.y))) / uRes) * 2.0 - 1.0;
    vec3 pin = normalize(uFwd + ndc.x * uRight + ndc.y * uUp);
    vec2 lens = concentricDisk(vec2(unit(q.z), unit(q.w)));
    vec3 o = uEye + uLensX * lens.x + uLensY * lens.y;
    vec3 d = normalize(uEye + pin * (uFocus / dot(pin, uFwd)) - o);
    vec3 c = path(o, d);
    if (!(c.r >= 0.0 && c.g >= 0.0 && c.b >= 0.0)) c = vec3(0.0);     // never let one bad number poison the total
    sum += c;
  }
  vec4 before = uKeep > 0.5 ? texelFetch(uPrev, px, 0) : vec4(0.0);
  total = before + vec4(sum, rays);
}`;

  const show = `#version 300 es
precision highp float;
uniform sampler2D uTotal;
uniform vec2 uRes, uRegion;              // canvas size; size of the rendered region of uTotal
uniform float uSamples, uExposure, uFade, uDebug;
out vec4 color;

vec3 texel(ivec2 p) { return texelFetch(uTotal, clamp(p, ivec2(0), ivec2(uRegion) - 1), 0).rgb; }

// Stephen Hill's fit of the ACES film curve: highlights roll off to white instead of clipping.
vec3 aces(vec3 v) {
  v = mat3(0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777) * v;
  v = (v * (v + 0.0245786) - 0.000090537) / (v * (0.983729 * v + 0.4329510) + 0.238081);
  return clamp(mat3(1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602) * v, 0.0, 1.0);
}

void main() {
  vec2 uv = gl_FragCoord.xy / uRes;
  // The region may be smaller than the canvas while the camera moves: enlarge it smoothly.
  vec2 at = uv * uRegion - 0.5, f = fract(at);
  ivec2 i = ivec2(floor(at));
  vec3 c = mix(mix(texel(i), texel(i + ivec2(1, 0)), f.x), mix(texel(i + ivec2(0, 1)), texel(i + 1), f.x), f.y) / uSamples;
  if (uDebug > 0.5) { color = vec4(vec3(c.r * uSamples / 30.0), 1.0); return; }

  c = aces(c * uExposure * 1.8);
  c = mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));   // sRGB encoding
  vec2 v = uv - 0.5;
  c *= 1.0 - 0.55 * dot(v, v) * dot(v, v) * 4.0;                                       // corners fall off, as through a real lens
  float grain = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  color = vec4(c * uFade + (grain - 0.5) / 255.0, 1.0);                                // dither away banding
}`;

  // Average the ray counter (alpha) over a 16 x 16 grid of the rendered region into one pixel.
  const probe = `#version 300 es
precision highp float;
uniform sampler2D uTotal;
uniform vec2 uRegion;
out vec4 mean;
void main() {
  float sum = 0.0;
  for (int y = 0; y < 16; y++) for (int x = 0; x < 16; x++) {
    sum += texelFetch(uTotal, ivec2((vec2(x, y) + 0.5) / 16.0 * uRegion), 0).a;
  }
  mean = vec4(sum / 256.0);
}`;

  root.Shaders = { fullscreen, trace, show, probe };
})(typeof globalThis !== 'undefined' ? globalThis : this);
