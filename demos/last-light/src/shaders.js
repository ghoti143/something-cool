/* GLSL for every pass. Order of use: noise + sky (once), scene, down/up (bloom), finish. */
(function (root) {
  'use strict';
  const { COLS, STEPS, ESCAPED, PHI_MAX, R_IN, R_OUT } = root.Physics;
  const f = x => (Number.isInteger(x) ? x + '.0' : String(x));

  const head = `#version 300 es
precision highp float;
precision highp int;
#define PI 3.14159265359
`;

  const vertex = `#version 300 es
void main() {                                   // one oversized triangle, no buffers
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

  const hash = `
uint mixBits(uint x) { x ^= x >> 16; x *= 0x7feb352du; x ^= x >> 15; x *= 0x846ca68bu; return x ^ (x >> 16); }
float hash1(uvec3 p) { return float(mixBits(p.x + mixBits(p.y + mixBits(p.z))) >> 8) / 16777216.0; }
vec3 hash3(uvec3 p) {
  uint h = mixBits(p.x + mixBits(p.y + mixBits(p.z)));
  uint i = mixBits(h + 0x9e3779b9u), j = mixBits(i + 0x9e3779b9u);
  return vec3(h >> 8, i >> 8, j >> 8) / 16777216.0;
}
`;

  /* Tileable noise for the gas: r = soft clouds, g = fine ridged filaments, b = broad patches. */
  const noise = head + hash + `
out vec4 o;
float cell(ivec2 p, ivec2 n, int s) { p = ((p % n) + n) % n; return hash1(uvec3(p, s)); }
float value(vec2 x, ivec2 n, int s) {
  ivec2 i = ivec2(floor(x)); vec2 t = fract(x); t = t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
  return mix(mix(cell(i, n, s), cell(i + ivec2(1, 0), n, s), t.x),
             mix(cell(i + ivec2(0, 1), n, s), cell(i + ivec2(1), n, s), t.x), t.y);
}
void main() {
  vec2 p = gl_FragCoord.xy / 1024.0;
  float a = 0.5, soft = 0.0, ridge = 0.0, sum = 0.0;
  ivec2 n = ivec2(4, 6);
  for (int i = 0; i < 7; i++) {
    soft += a * value(p * vec2(n), n, i);
    ridge += a * (1.0 - abs(2.0 * value(p * vec2(n * 2), n * 2, i + 20) - 1.0));
    sum += a; a *= 0.58; n *= 2;
  }
  float broad = 0.6 * value(p * vec2(3, 4), ivec2(3, 4), 50) + 0.4 * value(p * vec2(6, 9), ivec2(6, 9), 51);
  o = vec4(soft / sum, ridge / sum, broad, 1.0);
}`;

  /* The galaxy behind it all, baked to a cube map. */
  const sky = head + hash + `
uniform int uFace;
out vec4 o;
float value(vec3 x) {
  vec3 i = floor(x), t = fract(x); t = t * t * (3.0 - 2.0 * t);
  uvec3 c = uvec3(ivec3(i) + 4096);
  #define H(a, b, d) hash1(c + uvec3(a, b, d))
  return mix(mix(mix(H(0u,0u,0u), H(1u,0u,0u), t.x), mix(H(0u,1u,0u), H(1u,1u,0u), t.x), t.y),
             mix(mix(H(0u,0u,1u), H(1u,0u,1u), t.x), mix(H(0u,1u,1u), H(1u,1u,1u), t.x), t.y), t.z);
}
float fbm(vec3 p, int n) {
  float a = 0.5, s = 0.0;
  for (int i = 0; i < n; i++) { s += a * value(p); p = p.yzx * 2.03 + 17.3; a *= 0.53; }
  return s;
}
void main() {
  vec2 q = gl_FragCoord.xy / 1024.0 * 2.0 - 1.0;
  vec3 d = uFace == 0 ? vec3(1, -q.y, -q.x) : uFace == 1 ? vec3(-1, -q.y, q.x) :
           uFace == 2 ? vec3(q.x, 1, q.y)   : uFace == 3 ? vec3(q.x, -1, -q.y) :
           uFace == 4 ? vec3(q.x, -q.y, 1)  : vec3(-q.x, -q.y, -1);
  d = normalize(d);
  vec3 pole = normalize(vec3(0.42, 0.80, 0.43)), core = normalize(cross(pole, vec3(0.3, 0.1, 1.0)));
  vec3 warp = vec3(fbm(d * 2.1 + 3.0, 5), fbm(d * 2.1 + 31.0, 5), fbm(d * 2.1 + 57.0, 5)) - 0.5;
  float lat = dot(d, pole) + 0.16 * warp.x;
  float toCore = 0.5 + 0.5 * dot(d, core);
  float band = exp(-lat * lat * mix(48.0, 16.0, toCore * toCore));
  float clouds = fbm(d * 5.0 + warp * 2.2, 8);
  float dust = smoothstep(0.40, 0.72, fbm(d * 6.5 + warp * 3.0 + 90.0, 8)) * exp(-lat * lat * 60.0);
  vec3 col = band * (0.25 + 1.7 * clouds * clouds) *
             mix(vec3(0.20, 0.27, 0.46), vec3(0.86, 0.62, 0.42), toCore * toCore * smoothstep(0.35, 0.0, abs(lat)));
  col *= mix(vec3(1.0), vec3(0.10, 0.055, 0.035), dust);
  float haze = smoothstep(0.44, 0.85, fbm(d * 1.7 + warp * 1.4 + 11.0, 7));
  col += haze * vec3(0.035, 0.055, 0.12);
  float pink = smoothstep(0.60, 0.80, fbm(d * 7.0 + warp + 140.0, 6)) * band;
  col += pink * vec3(0.36, 0.07, 0.13);
  o = vec4(col * 0.42, 1.0);
}`;

  const scene = head + hash + `
uniform sampler2D uPaths;       // u, du/dphi over (view angle, phi)
uniform sampler2D uNoise;
uniform samplerCube uSky;
uniform vec2 uRes;
uniform mat3 uView;             // camera -> world
uniform vec3 uUp;               // unit vector from the hole to the camera
uniform float uR, uV, uW, uEdge, uFocal, uTime, uDoppler, uStar;
out vec4 o;

const float R_IN = ${f(R_IN)}, R_OUT = ${f(R_OUT)};

float column(float off) {               // inverse of Physics.columnAngle; off = angle past the edge
  return off < 0.0
    ? pow(min(-off / uEdge, 1.0), 1.0 / 3.0) * ${f(ESCAPED - 1)}
    : ${f(ESCAPED)} + pow(min(off / (PI - uEdge), 1.0), 1.0 / 3.0) * ${f(COLS - ESCAPED - 1)};
}

/* 1/r along the ray at angle phi: cubic Hermite in phi, linear across rays. */
float pathU(int c0, int c1, float fx, float phi) {
  float y = clamp(phi * ${f((STEPS - 1) / PHI_MAX)}, 0.0, ${f(STEPS - 1.001)});
  int j = int(y);
  float t = y - float(j);
  const float h = ${f(PHI_MAX / (STEPS - 1))};
  vec2 a = mix(texelFetch(uPaths, ivec2(c0, j), 0).rg, texelFetch(uPaths, ivec2(c1, j), 0).rg, fx);
  vec2 b = mix(texelFetch(uPaths, ivec2(c0, j + 1), 0).rg, texelFetch(uPaths, ivec2(c1, j + 1), 0).rg, fx);
  float s = 1.0 - t;
  return s * s * ((1.0 + 2.0 * t) * a.x + t * h * a.y) + t * t * ((3.0 - 2.0 * t) * b.x - s * h * b.y);
}

/* Planck's law at red, green and blue; brightness follows from temperature, as it should. */
vec3 blackbody(float kelvin) {
  vec3 x = vec3(22135.0, 26160.0, 31973.0) / max(kelvin, 400.0);
  return vec3(8.62, 19.87, 54.19) / (exp(min(x, 60.0)) - 1.0);
}

/* Each star is a point source: found through the lens, drawn as a round dot on screen, and
   brightened by the lens's true magnification. */
vec3 stars(vec3 s, vec3 dx, vec3 dy, float grid, uint seed, float gain) {
  vec3 a = abs(s);
  int axis = a.x > a.y && a.x > a.z ? 0 : a.y > a.z ? 1 : 2;
  vec3 q = axis == 0 ? s.yzx : axis == 1 ? s.zxy : s;
  vec2 uv = q.xy / abs(q.z);
  uint face = seed + uint(axis) * 2u + (q.z > 0.0 ? 1u : 0u);

  vec3 t1 = normalize(cross(s, a.y < 0.9 ? vec3(0, 1, 0) : vec3(1, 0, 0))), t2 = cross(s, t1);
  mat2 J = mat2(dot(dx, t1), dot(dx, t2), dot(dy, t1), dot(dy, t2));
  float det = J[0][0] * J[1][1] - J[1][0] * J[0][1];
  float px = 1.0 / (uFocal * uRes.y);
  float mag = min(px * px / max(abs(det), 1e-14), 14.0);
  if (abs(det) < 1e-14) return vec3(0.0);
  mat2 inv = mat2(J[1][1], -J[0][1], -J[1][0], J[0][0]) / det;

  vec3 sum = vec3(0.0);
  vec2 g = uv * grid;
  vec2 base = floor(g - 0.5);
  for (int k = 0; k < 4; k++) {
    vec2 c = base + vec2(k & 1, k >> 1);
    vec3 h = hash3(uvec3(ivec2(c) + 8192, face));
    vec2 p = (c + 0.15 + 0.7 * h.xy) / grid;
    if (max(abs(p.x), abs(p.y)) > 1.0) continue;
    vec3 dir = normalize(vec3(p, sign(q.z)));
    dir = axis == 0 ? dir.zxy : axis == 1 ? dir.yzx : dir;
    vec3 d = dir - s;
    vec2 e = inv * vec2(dot(d, t1), dot(d, t2)) / uStar;
    float flux = 0.018 / (h.z * h.z + 0.0035);             // few bright, many faint
    float tint = hash1(uvec3(ivec2(c) + 8192, face + 77u));
    vec3 col = mix(vec3(1.0, 0.66, 0.42), vec3(0.62, 0.76, 1.0), smoothstep(0.1, 0.75, tint));
    sum += col * flux * exp(-dot(e, e) * 1.1);
  }
  return sum * gain * min(mag, 14.0);
}

/* Gas at one point of the disk: rgb = emission, a = opacity. */
vec4 gas(vec3 p, vec3 px, vec3 py, float r, float shift) {
  float inner = smoothstep(R_IN, R_IN + 0.35, r);
  float outer = 1.0 - smoothstep(6.0, R_OUT, r);
  // Texture gradients from the position's own derivatives: no seam where the angle wraps.
  float a = atan(p.z, p.x) / (2.0 * PI);
  float rr = r * r * 2.0 * PI;
  vec2 gx = vec2((p.x * px.z - p.z * px.x) / rr, dot(p, px) / r);
  vec2 gy = vec2((p.x * py.z - p.z * py.x) / rr, dot(p, py) / r);
  float omega = sqrt(0.5 / (r * r * r)) / (2.0 * PI);       // Kepler, in turns
  float domega = -1.5 * omega / r;

  // Differential rotation would wind the pattern up forever, so cross-fade two copies.
  vec3 n = vec3(0.0);
  float w2 = 0.0;
  const float CYCLE = 70.0;
  for (int k = 0; k < 2; k++) {
    float ph = fract(uTime / CYCLE + 0.5 * float(k));
    float w = 1.0 - abs(2.0 * ph - 1.0);
    float t = (ph - 0.35) * CYCLE;
    float id = floor(uTime / CYCLE + 0.5 * float(k)) * 0.377 + float(k) * 0.41;
    float turn = a + omega * t;
    vec2 g1 = vec2(gx.x + domega * t * gx.y, gx.y), g2 = vec2(gy.x + domega * t * gy.y, gy.y);
    vec2 s1 = vec2(1.0, 0.16), s2 = vec2(2.0, 0.42);
    vec3 c = textureGrad(uNoise, vec2(turn, r) * s1 + id, g1 * s1, g2 * s1).rgb;
    vec3 e = textureGrad(uNoise, vec2(turn, r) * s2 + id * 1.7, g1 * s2, g2 * s2).rgb;
    n += w * vec3(c.r * 0.65 + e.r * 0.35, c.g * 0.4 + e.g * 0.6, c.b);
    w2 += w * w;
  }
  n = clamp((n - 0.5) / sqrt(w2) + 0.5, 0.0, 1.0);          // keep contrast constant through the fade

  float body = smoothstep(0.26, 0.74, n.r);
  float threads = smoothstep(0.42, 0.86, n.g);
  float patches = smoothstep(0.2, 0.8, n.b);
  float dens = (0.10 + 0.55 * body + 0.75 * threads * threads) * (0.45 + 0.85 * patches);
  dens = mix(dens, 0.75, 0.55 * (1.0 - smoothstep(R_IN, R_IN + 1.3, r)));     // smooth, hot inner rim
  float fade = inner * outer * outer;

  float x = R_IN / r;
  float kelvin = 4300.0 * pow(x, 0.60) * (0.90 + 0.22 * dens);
  float g = pow(shift, uDoppler);
  vec3 light = blackbody(kelvin * g) * (0.35 + 2.0 * dens * dens + 0.4 * dens);
  float alpha = clamp(fade * (0.25 + 1.25 * dens), 0.0, 0.985);
  return vec4(light * alpha * 26.0, alpha);
}

void main() {
  vec2 p = (gl_FragCoord.xy - 0.5 * uRes) / uRes.y;
  vec3 d = uView * normalize(vec3(p, uFocal));

  // Reduce to the ray's own plane: X points away from the hole, Y sideways.
  float c = dot(d, uUp);
  vec3 side = d - c * uUp;
  float s = max(length(side), 1e-6);
  vec3 X = uUp, Y = side / s;
  float theta = atan(s, c);

  float off = theta - uEdge, col = column(off);
  bool escaped = off < 0.0;
  float cf = floor(col);
  int c0 = int(cf), c1 = min(c0 + 1, escaped ? ${ESCAPED - 1} : ${COLS - 1});
  float fx = col - cf;

  // Conserved quantities, and the camera's own redshift.
  float k = 1.0 / (1.0 - uW * c), gw = sqrt(1.0 - uW * uW);
  float cr = (c - uW) * k, sr = s * gw * k;
  float energy = 1.0 + uV * cr;
  float toCamera = (1.0 + uW * cr) / (gw * max(energy, 1e-3));

  // Where does it end up?
  float exitPhi = mix(texelFetch(uPaths, ivec2(c0, ${STEPS}), 0).r, texelFetch(uPaths, ivec2(c1, ${STEPS}), 0).r, fx);
  vec3 S = X * cos(exitPhi) + Y * sin(exitPhi);
  vec3 Sx = dFdx(S), Sy = dFdy(S);

  // The ray's plane cuts the disk's plane (y = 0) every half turn.
  float phi0 = atan(-X.y, Y.y);
  if (phi0 <= 0.0) phi0 += PI;
  vec3 line = X * cos(phi0) + Y * sin(phi0);
  float axis = X.z * Y.x - X.x * Y.z;                       // spin axis . orbital plane normal
  float bz = -uR * sr / max(energy, 1e-3) * axis;

  float pixel = 0.7 * uFocal / (uRes.y * (dot(p, p) + uFocal * uFocal));   // half a pixel, in radians, slightly soft

  vec4 acc = vec4(0.0);
  for (int i = 0; i < 3; i++) {
    float phi = phi0 + float(i) * PI, u, cover;
    if (i == 0) {
      u = pathU(c0, c1, fx, phi);
      cover = step(1.0 / R_OUT, u) * step(u, 1.0 / R_IN);
    } else {
      // Thin rings: exact overlap of this pixel with the ring, sampled at the overlap's middle.
      float y = min(phi * ${f((STEPS - 1) / PHI_MAX)}, ${f(STEPS - 1.001)});
      int j = int(y);
      vec2 ring = mix(texelFetch(uPaths, ivec2(${COLS}, j), 0).rg, texelFetch(uPaths, ivec2(${COLS}, j + 1), 0).rg, y - float(j));
      float lo = max(off - pixel, ring.x), hi = min(off + pixel, ring.y);
      cover = max(hi - lo, 0.0) / (2.0 * pixel);
      float mid = clamp(0.5 * (lo + hi), ring.x, ring.y), cc = column(mid), cd = floor(cc);
      u = clamp(pathU(int(cd), min(int(cd) + 1, mid < 0.0 ? ${ESCAPED - 1} : ${COLS - 1}), cc - cd, phi), 1.0 / R_OUT, 1.0 / R_IN);
    }
    float r = 1.0 / clamp(u, 0.03, 1.0);
    vec3 hit = line * (i == 1 ? -r : r);
    vec3 hx = dFdx(hit), hy = dFdy(hit);
    if (cover > 0.0 && acc.a < 0.99) {
      float lim = 1.5;                                      // tame derivatives across silhouettes
      hx *= min(1.0, lim / max(length(hx), 1e-6));
      hy *= min(1.0, lim / max(length(hy), 1e-6));
      float emit = sqrt(1.0 - 1.5 / r) / max(1.0 - sqrt(0.5 / (r * r * r)) * bz, 0.05);
      vec4 g = gas(hit, hx, hy, r, clamp(emit * toCamera, 0.05, 6.0));
      acc += (1.0 - acc.a) * cover * g;
    }
  }

  vec3 rgb = acc.rgb;
  if (escaped && acc.a < 0.99) {
    float lx = max(dot(Sx, Sx), dot(Sy, Sy));
    vec3 lim = vec3(min(1.0, 0.3 / sqrt(max(lx, 1e-12))));
    vec3 bg = textureGrad(uSky, S, Sx * lim, Sy * lim).rgb;
    bg += (stars(S, Sx, Sy, 22.0, 1u, 0.55) + stars(S, Sx, Sy, 64.0, 100u, 0.09)) * (1.0 - smoothstep(0.004, 0.06, lx));
    float g = clamp(toCamera, 0.05, 3.0);
    bg *= pow(vec3(g), vec3(2.0, 2.7, 3.4));
    rgb += (1.0 - acc.a) * bg;
  }
  o = vec4(min(rgb, vec3(300.0)), 1.0);
}`;

  /* Bloom: 13-tap downsample, 9-tap tent upsample. */
  const down = head + `
uniform sampler2D uTex; uniform vec2 uTexel, uRes; uniform float uFirst; out vec4 o;
vec3 T(vec2 p, float x, float y) { return textureLod(uTex, p + uTexel * vec2(x, y), 0.0).rgb; }
float K(vec3 c) { return 1.0 / (1.0 + uFirst * max(c.r, max(c.g, c.b))); }
void main() {
  vec2 p = gl_FragCoord.xy / uRes;
  vec3 a = T(p,-2.,2.), b = T(p,0.,2.), c = T(p,2.,2.), d = T(p,-2.,0.), e = T(p,0.,0.), f = T(p,2.,0.),
       g = T(p,-2.,-2.), h = T(p,0.,-2.), i = T(p,2.,-2.), j = T(p,-1.,1.), k = T(p,1.,1.), l = T(p,-1.,-1.), m = T(p,1.,-1.);
  vec3 q0 = (j + k + l + m) * 0.25, q1 = (a + b + d + e) * 0.25, q2 = (b + c + e + f) * 0.25,
       q3 = (d + e + g + h) * 0.25, q4 = (e + f + h + i) * 0.25;
  float w0 = 0.5 * K(q0), w1 = 0.125 * K(q1), w2 = 0.125 * K(q2), w3 = 0.125 * K(q3), w4 = 0.125 * K(q4);
  o = vec4((q0 * w0 + q1 * w1 + q2 * w2 + q3 * w3 + q4 * w4) / (w0 + w1 + w2 + w3 + w4), 1.0);
}`;

  const up = head + `
uniform sampler2D uTex; uniform vec2 uTexel, uRes; uniform float uGain; out vec4 o;
vec3 T(vec2 p, float x, float y) { return textureLod(uTex, p + uTexel * vec2(x, y), 0.0).rgb; }
void main() {
  vec2 p = gl_FragCoord.xy / uRes;
  vec3 c = T(p,0.,0.) * 4.0 + (T(p,-1.,0.) + T(p,1.,0.) + T(p,0.,-1.) + T(p,0.,1.)) * 2.0
         + T(p,-1.,-1.) + T(p,1.,-1.) + T(p,-1.,1.) + T(p,1.,1.);
  o = vec4(c / 16.0 * uGain, 1.0);
}`;

  const finish = head + hash + `
uniform sampler2D uTex, uBloom; uniform vec2 uRes, uTexel; uniform float uExposure, uFade, uFrame, uTaps; out vec4 o;
vec3 film(vec3 c) {                              // ACES fit (Hill), keeps hot gas from clipping to flat colour
  c = mat3(0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777) * c;
  c = (c * (c + 0.0245786) - 0.000090537) / (c * (0.983729 * c + 0.4329510) + 0.238081);
  c = mat3(1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602) * c;
  return clamp(c, 0.0, 1.0);
}
void main() {
  vec2 p = gl_FragCoord.xy / uRes;
  vec3 c = vec3(0.0); float ws = 0.0;
  for (int k = 0; k < 4; k++) {                  // tone-weighted resolve: clean edges on bright gas
    vec2 q = (vec2(k & 1, k >> 1) - 0.5) * uTaps;
    vec3 t = textureLod(uTex, p + q * uTexel, 0.0).rgb;
    float w = 1.0 / (1.0 + max(t.r, max(t.g, t.b)) * uExposure);
    c += t * w; ws += w;
  }
  c /= ws;
  c = mix(c, textureLod(uBloom, p, 0.0).rgb, 0.06);
  vec2 q = p - 0.5;
  c *= 1.0 - 0.55 * dot(q, q);
  c = film(c * uExposure * uFade);
  c = mix(c * 12.92, 1.055 * pow(max(c, 1e-5), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
  float n = hash1(uvec3(gl_FragCoord.xy, uFrame));
  o = vec4(c + (n - 0.5) * (1.5 / 255.0 + 0.012 * (1.0 - c)) * step(0.001, uFade), 1.0);
}`;

  root.Shaders = { vertex, noise, sky, scene, down, up, finish };
})(typeof globalThis !== 'undefined' ? globalThis : this);
