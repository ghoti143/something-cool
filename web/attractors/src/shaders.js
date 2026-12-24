/* GLSL. Order of use each frame: sim (move particles), draw (streaks), down/up (bloom), finish. */
(function (root) {
  'use strict';

  const head = `#version 300 es
precision highp float;
precision highp int;
`;

  const fullscreen = `#version 300 es
void main() {                                   // one oversized triangle, no buffers
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

  const hash = `
uint mixBits(uint x) { x ^= x >> 16; x *= 0x7feb352du; x ^= x >> 15; x *= 0x846ca68bu; return x ^ (x >> 16); }
vec3 hash3(uvec3 p) {
  uint h = mixBits(p.x + mixBits(p.y + mixBits(p.z)));
  uint i = mixBits(h + 0x9e3779b9u), j = mixBits(i + 0x9e3779b9u);
  return vec3(h >> 8, i >> 8, j >> 8) / 16777216.0;
}
`;

  /**
   * The vector fields, generated from the same text the CPU runs. Particles live in normalised
   * coordinates (attractor centred, radius 1), which is what lets one system flow into another:
   * during a morph the velocity is simply a blend of the two fields.
   */
  function flow(systems, info) {
    const f = x => (Number.isInteger(x) ? x + '.0' : String(x));
    return systems.map((s, i) => `
vec3 field${i}(vec3 p) { float x = p.x, y = p.y, z = p.z; return vec3(${s.eq.join(', ')}); }`).join('') + `
vec3 flow(int k, vec3 q) {${systems.map((s, i) => `
  if (k == ${i}) return field${i}(vec3(${info[i].center.map(f)}) + q * ${f(info[i].radius)}) * ${f(info[i].rate / info[i].radius)};`).join('')}
  return vec3(0.0);
}
uniform int uA, uB;
uniform float uMix;
vec3 velocity(vec3 q) {
  if (uMix <= 0.0) return flow(uA, q);
  if (uMix >= 1.0) return flow(uB, q);
  return mix(flow(uA, q), flow(uB, q), uMix);
}
`;
  }

  /* One Runge-Kutta step for every particle. State texel: xyz = position, w = age. */
  const sim = (systems, info, seedSide) => head + hash + flow(systems, info) + `
uniform sampler2D uState, uSeeds;
uniform int uValid;             // rows that held live particles last frame
uniform float uDt;
uniform uint uFrame;
out vec4 o;
void main() {
  ivec2 id = ivec2(gl_FragCoord.xy);
  vec3 rnd = hash3(uvec3(id, uFrame));
  float life = 40.0 + 80.0 * hash3(uvec3(id, 7u)).x;

  // Rows that are new this frame clone a live particle; chaos pulls the twins apart in moments.
  bool clone = id.y >= uValid;
  vec4 s = texelFetch(uState, ivec2(id.x, id.y % uValid), 0);
  vec3 q = s.xyz;
  float age = s.w;
  if (clone) { q += (rnd - 0.5) * 0.004; age = min(age, rnd.z * life); }

  vec3 k1 = velocity(q);
  vec3 k2 = velocity(q + 0.5 * uDt * k1);
  vec3 k3 = velocity(q + 0.5 * uDt * k2);
  vec3 k4 = velocity(q + uDt * k3);
  q += uDt / 6.0 * (k1 + 2.0 * k2 + 2.0 * k3 + k4);
  age += uDt;

  // Escaped (or NaN), or old: start again from a point known to lie on the attractor.
  if (!(dot(q, q) < 16.0) || age > life) {
    int k = uMix > 0.5 ? uB : uA;
    ivec2 seed = ivec2(int(rnd.x * ${seedSide}.0), k * ${seedSide} + int(rnd.y * ${seedSide}.0));
    q = texelFetch(uSeeds, seed, 0).xyz + (hash3(uvec3(id, uFrame + 99u)) - 0.5) * 0.02;
    age = 0.0;
  }
  o = vec4(q, age);
}`;

  /* Each particle is a short streak from where it was to where it is: two vertices, no buffers. */
  const draw = (systems, info, side) => head + flow(systems, info) + `
uniform sampler2D uState;
uniform mat4 uCamera;
uniform vec2 uRes;
uniform vec3 uSlow, uMid, uFast;
uniform float uEnergy, uStreak;
out vec3 vColor;
void main() {
  int id = gl_VertexID >> 1;
  vec4 s = texelFetch(uState, ivec2(id % ${side}, id / ${side}), 0);
  vec3 v = velocity(s.xyz);
  float speed = length(v);
  bool tail = (gl_VertexID & 1) == 1;
  vec4 a = uCamera * vec4(s.xzy, 1.0), b = uCamera * vec4((s.xyz - v * uStreak).xzy, 1.0);
  gl_Position = tail ? b : a;

  // A streak spreads one particle's light over its length, so long streaks aren't brighter.
  float pixels = length((a.xy / a.w - b.xy / b.w) * 0.5 * uRes);
  float t = clamp(speed * 0.42, 0.0, 1.0);
  vec3 color = t < 0.5 ? mix(uSlow, uMid, t * 2.0) : mix(uMid, uFast, t * 2.0 - 1.0);
  vColor = color * uEnergy / max(pixels, 1.0) * (tail ? 0.25 : 1.75) * smoothstep(0.0, 0.6, s.w);
}`;

  const paint = head + `
in vec3 vColor; out vec4 o;
void main() { o = vec4(vColor, 1.0); }`;

  /* Bloom: 13-tap downsample, 9-tap tent upsample. */
  const down = head + `
uniform sampler2D uTex; uniform vec2 uTexel, uRes; out vec4 o;
vec3 T(vec2 p, float x, float y) { return textureLod(uTex, p + uTexel * vec2(x, y), 0.0).rgb; }
void main() {
  vec2 p = gl_FragCoord.xy / uRes;
  vec3 a = T(p,-2.,2.), b = T(p,0.,2.), c = T(p,2.,2.), d = T(p,-2.,0.), e = T(p,0.,0.), f = T(p,2.,0.),
       g = T(p,-2.,-2.), h = T(p,0.,-2.), i = T(p,2.,-2.), j = T(p,-1.,1.), k = T(p,1.,1.), l = T(p,-1.,-1.), m = T(p,1.,-1.);
  o = vec4((j + k + l + m) * 0.125 + (a + c + g + i) * 0.03125 + (b + d + f + h) * 0.0625 + e * 0.125, 1.0);
}`;

  const up = head + `
uniform sampler2D uTex; uniform vec2 uTexel, uRes; out vec4 o;
vec3 T(vec2 p, float x, float y) { return textureLod(uTex, p + uTexel * vec2(x, y), 0.0).rgb; }
void main() {
  vec2 p = gl_FragCoord.xy / uRes;
  vec3 c = T(p,0.,0.) * 4.0 + (T(p,-1.,0.) + T(p,1.,0.) + T(p,0.,-1.) + T(p,0.,1.)) * 2.0
         + T(p,-1.,-1.) + T(p,1.,-1.) + T(p,-1.,1.) + T(p,1.,1.);
  o = vec4(c / 16.0, 1.0);
}`;

  const finish = head + hash + `
uniform sampler2D uTex, uBloom; uniform vec2 uRes; uniform vec3 uTint; uniform float uFade; uniform uint uFrame; out vec4 o;
vec3 film(vec3 c) {                              // ACES fit (Hill): dense regions burn through to white
  c = mat3(0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777) * c;
  c = (c * (c + 0.0245786) - 0.000090537) / (c * (0.983729 * c + 0.4329510) + 0.238081);
  c = mat3(1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602) * c;
  return clamp(c, 0.0, 1.0);
}
void main() {
  vec2 p = gl_FragCoord.xy / uRes, q = p - 0.5;
  vec3 c = textureLod(uTex, p, 0.0).rgb + textureLod(uBloom, p, 0.0).rgb * 0.22;
  c += uTint * 0.014 * exp(-dot(q, q) * 5.0);    // a breath of the system's colour behind it
  c = film(c * uFade * (1.0 - 0.7 * dot(q, q)));
  c = mix(c * 12.92, 1.055 * pow(max(c, 1e-5), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
  o = vec4(c + (hash3(uvec3(gl_FragCoord.xy, uFrame)).x - 0.5) / 255.0, 1.0);
}`;

  root.Shaders = { fullscreen, sim, draw, paint, down, up, finish };
})(typeof globalThis !== 'undefined' ? globalThis : this);
