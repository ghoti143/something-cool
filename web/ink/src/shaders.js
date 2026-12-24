/*
 * GLSL. One simulation step runs, in order: stir (move the flow along itself, and let the brushes
 * drag it), curl + confine (keep the whirls alive), divergence + pressure x N + project (make the
 * flow incompressible), then carry + settle (move the ink). `develop` turns ink into a picture.
 *
 * Positions are in "tank units": y runs 0 to 1 up the tank and x runs 0 to aspect, so a circle is
 * a circle. Velocities are tank units per second. fluid.js has the same formulas in JavaScript.
 */
(function (root) {
  'use strict';

  const BRUSHES = 8;

  const head = `#version 300 es
precision highp float;
precision highp sampler2D;
`;

  const fullscreen = `#version 300 es
void main() {                                   // one oversized triangle, no buffers
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

  // Your pointer, taps and the scripted hands all arrive as the same thing: a short list of brushes.
  const brushes = `
uniform int uCount;
uniform vec4 uSeg[${BRUSHES}];      // where each brush moved this step: from xy to zw
uniform vec4 uShape[${BRUSHES}];    // reach, grip (share of the water's velocity it takes over), tip, dye rate x dt
uniform vec4 uInk[${BRUSHES}];      // the mix of inks it lays down
uniform vec3 uPush[${BRUSHES}];     // its velocity (xy), and its strength as a source (z)
float nearness(vec2 p, vec4 seg, float radius) {           // 1 on the stroke, falling off as a bell
  vec2 a = seg.xy, ab = seg.zw - a;
  float t = clamp(dot(p - a, ab) / max(dot(ab, ab), 1e-9), 0.0, 1.0);
  vec2 d = p - a - ab * t;
  return exp(-dot(d, d) / (radius * radius));
}
`;

  // The flow moves itself along (semi-Lagrangian), loses a little speed, and is dragged by brushes.
  const stir = head + brushes + `
uniform sampler2D uVel;
uniform vec2 uAspect;
uniform float uDt, uKeep;
out vec2 o;
void main() {
  vec2 uv = gl_FragCoord.xy / vec2(textureSize(uVel, 0)), p = uv * uAspect;
  vec2 v = texture(uVel, uv - uDt * texture(uVel, uv).xy / uAspect).xy * uKeep;
  for (int i = 0; i < ${BRUSHES}; i++) {
    if (i >= uCount) break;
    v = mix(v, uPush[i].xy, uShape[i].y * nearness(p, uSeg[i], uShape[i].x));
  }
  o = v;
}`;

  const fetchers = `
uniform sampler2D uVel;
ivec2 size, cell;
vec2 vel(int dx, int dy) { return texelFetch(uVel, clamp(cell + ivec2(dx, dy), ivec2(0), size - 1), 0).xy; }
`;

  const curl = head + fetchers + `
out float o;
void main() {
  size = textureSize(uVel, 0); cell = ivec2(gl_FragCoord.xy);
  o = 0.5 * (vel(1, 0).y - vel(-1, 0).y - vel(0, 1).x + vel(0, -1).x);
}`;

  // Vorticity confinement: push along the rim of each whirl, the way it already turns.
  const confine = head + `
uniform sampler2D uVel, uCurl;
uniform float uDt, uStrength;
out vec2 o;
void main() {
  ivec2 size = textureSize(uCurl, 0), c = ivec2(gl_FragCoord.xy);
  #define W(dx, dy) abs(texelFetch(uCurl, clamp(c + ivec2(dx, dy), ivec2(0), size - 1), 0).x)
  vec2 grad = 0.5 * vec2(W(1, 0) - W(-1, 0), W(0, 1) - W(0, -1));
  float w = texelFetch(uCurl, c, 0).x;
  o = texelFetch(uVel, c, 0).xy + uDt * uStrength * w * vec2(grad.y, -grad.x) / (length(grad) + 1e-5);
}`;

  // Solid walls: a neighbour outside the tank counts as the mirror image of this cell.
  const divergence = head + fetchers + `
out float o;
void main() {
  size = textureSize(uVel, 0); cell = ivec2(gl_FragCoord.xy);
  vec2 v = vel(0, 0);
  float l = cell.x > 0 ? vel(-1, 0).x : -v.x, r = cell.x < size.x - 1 ? vel(1, 0).x : -v.x;
  float b = cell.y > 0 ? vel(0, -1).y : -v.y, t = cell.y < size.y - 1 ? vel(0, 1).y : -v.y;
  o = 0.5 * (r - l + t - b);
}`;

  const pressureAt = `
uniform sampler2D uPressure;
ivec2 size, cell;
float P(int dx, int dy) { return texelFetch(uPressure, clamp(cell + ivec2(dx, dy), ivec2(0), size - 1), 0).x; }
`;

  // One Jacobi iteration. uKeep < 1 on the first one fades last frame's answer, used as the first guess.
  const pressure = head + pressureAt + `
uniform sampler2D uDiv;
uniform float uKeep;
out float o;
void main() {
  size = textureSize(uPressure, 0); cell = ivec2(gl_FragCoord.xy);
  o = (uKeep * (P(-1, 0) + P(1, 0) + P(0, -1) + P(0, 1)) - texelFetch(uDiv, cell, 0).x) * 0.25;
}`;

  const project = head + pressureAt + `
uniform sampler2D uVel;
out vec2 o;
void main() {
  size = textureSize(uPressure, 0); cell = ivec2(gl_FragCoord.xy);
  vec2 v = texelFetch(uVel, cell, 0).xy - 0.5 * vec2(P(1, 0) - P(-1, 0), P(0, 1) - P(0, -1));
  if (cell.x == 0 || cell.x == size.x - 1) v.x = 0.0;      // nothing flows through the walls
  if (cell.y == 0 || cell.y == size.y - 1) v.y = 0.0;
  o = v;
}`;

  /*
   * What carries the ink: the simulated flow, plus the exact outward flow of every spreading drop
   * (see sourceSpeed in fluid.js). Drops push ink but are not fed into the pressure solve; the
   * closed-form answer is sharper than a few Jacobi iterations could make it.
   */
  const flow = brushes + `
uniform sampler2D uVel;
uniform vec2 uAspect;
uniform float uDt;
vec2 flow(vec2 p) {
  vec2 v = texture(uVel, p / uAspect).xy;
  for (int i = 0; i < ${BRUSHES}; i++) {
    if (i >= uCount) break;
    if (uPush[i].z <= 0.0) continue;
    vec2 d = p - uSeg[i].zw;
    float r2 = dot(d, d), s2 = uShape[i].z * uShape[i].z;
    v += d * (uPush[i].z * s2 * (1.0 - exp(-r2 / s2)) / (2.0 * max(r2, 1e-7)));
  }
  return v;
}
`;

  // MacCormack advection, first half: where was this ink a moment ago?
  const carry = head + flow + `
uniform sampler2D uDye;
out vec4 o;
void main() {
  vec2 p = gl_FragCoord.xy / vec2(textureSize(uDye, 0)) * uAspect;
  o = texture(uDye, (p - uDt * flow(p)) / uAspect);
}`;

  // Second half: correct by half the round-trip error, stay within the range of the cells the
  // value came from, then let the brushes replace what is under them with their own ink.
  const settle = head + flow + `
uniform sampler2D uDye, uCarried;
uniform vec2 uFade;                // old ink thins out: multiply by x, then take away y
out vec4 o;
void main() {
  ivec2 size = textureSize(uDye, 0);
  vec2 uv = gl_FragCoord.xy / vec2(size), p = uv * uAspect, moved = uDt * flow(p) / uAspect;
  vec4 c = texture(uCarried, uv) + 0.5 * (texture(uDye, uv) - texture(uCarried, uv + moved));
  vec2 st = (uv - moved) * vec2(size) - 0.5;
  ivec2 i = clamp(ivec2(floor(st)), ivec2(0), size - 1), j = min(i + 1, size - 1);
  vec4 a = texelFetch(uDye, i, 0), b = texelFetch(uDye, ivec2(j.x, i.y), 0), e = texelFetch(uDye, ivec2(i.x, j.y), 0), f = texelFetch(uDye, j, 0);
  c = clamp(c, min(min(a, b), min(e, f)), max(max(a, b), max(e, f)));
  c = max(c * uFade.x - uFade.y, 0.0);
  for (int k = 0; k < ${BRUSHES}; k++) {
    if (k >= uCount) break;
    c = mix(c, uInk[k], (1.0 - exp(-uShape[k].w)) * smoothstep(0.34, 0.46, nearness(p, uSeg[k], uShape[k].z)));   // a firm edge, like a loaded brush
  }
  o = c;
}`;

  // A whole drop landing at once: every ring of water keeps its area as it is pushed out (dropSource in fluid.js).
  const stamp = head + `
uniform sampler2D uDye;
uniform vec2 uAspect;
uniform vec3 uDrop;                // centre, radius
uniform vec4 uInk;
out vec4 o;
void main() {
  ivec2 size = textureSize(uDye, 0);
  vec2 p = gl_FragCoord.xy / vec2(size) * uAspect, d = p - uDrop.xy;
  float r2 = dot(d, d), R2 = uDrop.z * uDrop.z;
  vec4 old = texture(uDye, (uDrop.xy + d * sqrt(max(1.0 - R2 / max(r2, 1e-9), 0.0))) / uAspect);
  o = mix(uInk, old, smoothstep(-1.0, 1.0, (sqrt(r2) - uDrop.z) * float(size.y)));
}`;

  const copy = head + `
uniform sampler2D uTex;
uniform vec2 uRes;
out vec4 o;
void main() { o = texture(uTex, gl_FragCoord.xy / uRes); }`;

  /*
   * Ink to picture. The amount of ink is treated as a thin raised layer: its slope gives a soft
   * emboss and a wet glint, its edges gather pigment (as a drying wash does), it throws a faint
   * shadow on the ground beneath, and the paper's grain shows through.
   */
  const develop = head + `
uniform sampler2D uDye;
uniform vec2 uRes, uAspect;
uniform vec3 uGround, uInks[4];
uniform float uOpaque, uFade;
out vec4 o;

float hash(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}
float amount(vec2 uv) { return min(dot(texture(uDye, uv), vec4(1.0)), 1.0); }

void main() {
  vec2 uv = gl_FragCoord.xy / uRes, p = uv * uAspect;
  vec2 e = max(1.25 / vec2(textureSize(uDye, 0)), 0.0026 / uAspect);    // the same relief however fine the grid
  vec4 c = max(texture(uDye, uv), 0.0);
  float h = min(dot(c, vec4(1.0)), 1.0);
  vec2 slope = 0.5 * vec2(amount(uv + vec2(e.x, 0)) - amount(uv - vec2(e.x, 0)), amount(uv + vec2(0, e.y)) - amount(uv - vec2(0, e.y)));
  float edge = smoothstep(0.0, 0.35, length(slope));

  // Paper: long soft fibres plus a fine tooth. The same grain makes pigment settle unevenly.
  float fibre = noise(p * vec2(90.0, 520.0)) * 0.5 + noise(p * vec2(700.0, 160.0)) * 0.5;
  float tooth = noise(p * 900.0) * 0.6 + noise(p * 2100.0) * 0.4;
  float cloud = noise(p * 5.0) * 0.6 + noise(p * 13.0) * 0.4;
  vec3 ground = uGround * (1.0 + 0.05 * (fibre - 0.5) + 0.05 * (tooth - 0.5) + 0.07 * (cloud - 0.5));
  float lift = amount(uv + vec2(-0.004, 0.006) / uAspect);          // ink up and to the left casts a shadow here
  ground *= 1.0 - 0.2 * max(lift - h, 0.0);

  float settle = (1.0 + 0.55 * edge) * (1.0 + 0.22 * (tooth - 0.5) + 0.3 * (cloud - 0.5));
  vec3 absorbed = vec3(0.0), paint = vec3(0.0);
  for (int i = 0; i < 4; i++) { absorbed += c[i] * -log(max(uInks[i], 0.003)); paint += c[i] * uInks[i]; }
  vec3 wash = ground * exp(-absorbed * settle);                     // transparent ink: Beer-Lambert
  float cover = 1.0 - exp(-4.0 * dot(c, vec4(1.0)));
  vec3 gouache = mix(ground, paint / max(dot(c, vec4(1.0)), 1e-4) * (0.93 + 0.14 * tooth) * (1.0 - 0.12 * edge), cover);
  vec3 col = mix(wash, gouache, uOpaque);

  vec3 n = normalize(vec3(-slope * 3.0, 1.0)), light = normalize(vec3(-0.45, 0.6, 0.66));
  col *= 1.0 + 0.55 * (dot(n, light) - light.z);
  col += 0.1 * h * pow(max(dot(n, normalize(light + vec3(0, 0, 1))), 0.0), 60.0) * edge;

  vec2 q = uv - 0.5;
  col *= 1.0 - 0.32 * dot(q, q);
  col = mix(uGround, col, uFade);
  col = mix(col * 12.92, 1.055 * pow(max(col, 0.0), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, col));
  o = vec4(col + (hash(gl_FragCoord.xy + 7.0) - 0.5) / 255.0, 1.0);
}`;

  root.Shaders = { BRUSHES, fullscreen, stir, curl, confine, divergence, pressure, project, carry, settle, stamp, copy, develop };
})(globalThis);
