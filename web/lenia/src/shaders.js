/* GLSL. Each frame: brush (pointer edits), step (one generation, repeated), tally (for the readouts), show. */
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

  const f = x => (Number.isInteger(x) ? x + '.0' : String(x));

  /**
   * One generation. The kernel taps from Lenia.kernel() are baked in as constants, so this adds up
   * exactly the cells the CPU reference adds up, and the growth rule is the same text. The state
   * texture repeats at its edges, which is what makes the world a torus. Output 0 is the new
   * matter; output 1 keeps the ring sum so the picture can show the field each creature feels;
   * output 2 is a slowly fading record of where matter has been, drawn as each creature's wake.
   */
  const step = (kernel, growth) => `${head}
uniform sampler2D uState, uTrail;
uniform vec2 uTexel;
uniform float uMu, uSigma, uDt, uKeep;
layout(location = 0) out vec4 oMatter;
layout(location = 1) out vec4 oField;
layout(location = 2) out vec4 oTrail;
const vec3 K[${kernel.count}] = vec3[${kernel.count}](${Array.from({ length: kernel.count }, (_, i) =>
    `vec3(${f(kernel.taps[i * 3])},${f(kernel.taps[i * 3 + 1])},${kernel.taps[i * 3 + 2].toExponential(6)})`).join(',')});
void main() {
  vec2 p = gl_FragCoord.xy;
  float u = 0.0;
  for (int i = 0; i < ${kernel.count}; i++) u += K[i].z * textureLod(uState, (p + K[i].xy) * uTexel, 0.0).r;
  float mu = uMu, sigma = uSigma;
  float a = textureLod(uState, p * uTexel, 0.0).r;
  a = clamp(a + uDt * (${growth}), 0.0, 1.0);
  oMatter = vec4(a);
  oField = vec4(u);
  oTrail = vec4(max(a, textureLod(uTrail, p * uTexel, 0.0).r * uKeep));
}`;

  /**
   * Pointer edits, applied to the whole state in one cheap pass. Mode 0 adds (or, with a negative
   * amount, removes) a soft round blob; mode 1 presses in a creature from a small texture, turned
   * to face any way. Distances wrap, so a brush at the edge paints across it. Mirrors Lenia.blob/stamp.
   */
  const brush = `${head}
uniform sampler2D uState, uStamp;
uniform vec2 uSize, uPos, uRot, uStampSize;
uniform float uRadius, uAmount;
uniform int uMode;
out vec4 o;
void main() {
  vec2 p = floor(gl_FragCoord.xy);
  float a = texelFetch(uState, ivec2(p), 0).r;
  vec2 d = mod(p - uPos + uSize * 0.5, uSize) - uSize * 0.5;
  if (uMode == 0) {
    float q = length(d) / uRadius;
    if (q < 1.0) { float k = 1.0 - q * q; a = clamp(a + uAmount * k * k, 0.0, 1.0); }
  } else {
    vec2 l = vec2(uRot.x * d.x + uRot.y * d.y, uRot.x * d.y - uRot.y * d.x);
    vec2 uv = (l + uStampSize * 0.5) / uStampSize;
    if (uv == clamp(uv, 0.0, 1.0)) a = max(a, textureLod(uStamp, uv, 0.0).r);
  }
  o = vec4(a);
}`;

  /** Add the matter up in 16 x 16 blocks, so the readouts need only a tiny read-back. */
  const tally = `${head}
uniform sampler2D uState;
out vec4 o;
void main() {
  ivec2 base = ivec2(gl_FragCoord.xy) * 16, size = textureSize(uState, 0);
  float sum = 0.0;
  for (int y = 0; y < 16; y++) for (int x = 0; x < 16; x++) {
    ivec2 q = base + ivec2(x, y);
    if (q.x < size.x && q.y < size.y) sum += texelFetch(uState, q, 0).r;
  }
  o = vec4(sum, 0.0, 0.0, 1.0);
}`;

  /**
   * The picture. The world is only a few hundred cells across, so it is enlarged with a smooth
   * (cubic B-spline) filter that also yields the slope of the matter for free. Then it is lit the
   * way a microscope would:
   *  - brightfield: light passes up through the slide and each "dye" absorbs its own colours
   *    (Beer-Lambert), so thin matter is a pale tint and dense matter goes nearly black;
   *  - the slope brightens one flank and darkens the other, as differential interference contrast does;
   *  - darkfield (uDark = 1) shows the same quantities as scattered light on a dark ground.
   * Blue-green dye = matter. Rose dye = where the growth rule is currently adding matter, which is
   * the membrane a creature keeps rebuilding, and a fainter rose where matter used to be: its wake. The ring sum (the field each creature senses) tints
   * a body's crowded interior pale aqua and leaves a faint straw-coloured aura just outside it.
   */
  const show = `${head}
uniform sampler2D uState, uField, uTrail;
uniform vec2 uRes, uOrigin;
uniform float uScale, uMu, uSigma, uDark, uFade, uTime, uWake;
out vec4 o;

float hash(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
float cloud(vec2 p) {
  vec2 i = floor(p), t = p - i; t = t * t * (3.0 - 2.0 * t);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), t.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), t.x), t.y);
}

// Out-of-focus specks on the glass: one faint soft-edged ring per grid square.
float motes(vec2 p) {
  vec2 i = floor(p), t = p - i;
  vec2 centre = 0.25 + 0.5 * vec2(hash(i), hash(i + 17.0));
  float size = 0.05 + 0.2 * hash(i + 31.0), d = length(t - centre) / size;
  return smoothstep(1.0, 0.8, d) * (0.45 + 0.55 * smoothstep(0.4, 0.9, d)) * step(0.45, hash(i + 5.0));
}

// Smoothed matter at continuous cell coordinates: x = value, yz = slope per cell.
vec3 matter(vec2 c) {
  vec2 q = c - 0.5, i = floor(q), t = q - i;
  ivec2 size = textureSize(uState, 0), base = ivec2(i) - 1;
  vec2 t2 = t * t, t3 = t2 * t, s = 1.0 - t;
  vec4 wx = vec4(s.x * s.x * s.x, 3.0 * t3.x - 6.0 * t2.x + 4.0, -3.0 * t3.x + 3.0 * t2.x + 3.0 * t.x + 1.0, t3.x) / 6.0;
  vec4 wy = vec4(s.y * s.y * s.y, 3.0 * t3.y - 6.0 * t2.y + 4.0, -3.0 * t3.y + 3.0 * t2.y + 3.0 * t.y + 1.0, t3.y) / 6.0;
  vec4 dx = vec4(-s.x * s.x, 3.0 * t2.x - 4.0 * t.x, -3.0 * t2.x + 2.0 * t.x + 1.0, t2.x) / 2.0;
  vec4 dy = vec4(-s.y * s.y, 3.0 * t2.y - 4.0 * t.y, -3.0 * t2.y + 2.0 * t.y + 1.0, t2.y) / 2.0;
  vec3 sum = vec3(0.0);
  for (int y = 0; y < 4; y++) for (int x = 0; x < 4; x++) {
    ivec2 k = base + ivec2(x, y);
    k = ((k % size) + size) % size;
    float a = texelFetch(uState, k, 0).r;
    sum += a * vec3(wx[x] * wy[y], dx[x] * wy[y], wx[x] * dy[y]);
  }
  return sum;
}

void main() {
  vec2 px = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y);            // row 0 of the world at the top
  vec2 c = uOrigin + px * uScale;
  vec3 m = matter(c);
  float a = m.x;
  vec2 st = c / vec2(textureSize(uField, 0));
  float u = textureLod(uField, st, 0.0).r;
  vec2 e = 1.3 / vec2(textureSize(uField, 0));                         // a small blur keeps wakes soft
  float was = 0.3 * textureLod(uTrail, st, 0.0).r + 0.175 * (textureLod(uTrail, st + e, 0.0).r + textureLod(uTrail, st - e, 0.0).r
            + textureLod(uTrail, st + vec2(e.x, -e.y), 0.0).r + textureLod(uTrail, st - vec2(e.x, -e.y), 0.0).r);
  float wake = max(was - a, 0.0);                                      // where matter was, and no longer is
  wake *= wake * uWake;
  float grow = exp(-(u - uMu) * (u - uMu) / (2.0 * uSigma * uSigma));  // 1 where the rule adds matter fastest
  float aura = smoothstep(0.0, uMu, u) * (1.0 - smoothstep(uMu, uMu * 1.6, u));   // just outside a body
  float inside = smoothstep(uMu, uMu * 1.9, u);                        // crowded: the interior of a body
  float relief = dot(m.yz, vec2(-0.62, -0.78)) * 2.0;                 // lit from the upper left

  vec2 v = (gl_FragCoord.xy - 0.5 * uRes) / length(uRes);
  float rim = smoothstep(0.16, 0.6, length(v));                      // the field of view darkens outward
  float mottle = cloud(gl_FragCoord.xy / 190.0) * 0.6 + cloud(gl_FragCoord.xy / 47.0 + 7.0) * 0.4;
  float grain = hash(gl_FragCoord.xy + fract(uTime) * 61.0) - 0.5;
  float dust = motes(gl_FragCoord.xy / 230.0) + motes(gl_FragCoord.xy / 410.0 + 3.7);

  // Brightfield: what each dye removes from white light, per colour channel.
  vec3 ground = mix(vec3(0.972, 0.950, 0.888), vec3(0.60, 0.70, 0.68), rim) * (0.96 + 0.05 * mottle) * (1.0 - 0.05 * dust);
  vec3 dye = a * vec3(2.3, 0.62, 0.5) + a * a * a * vec3(1.7, 1.9, 1.15)
           + grow * (0.35 + 0.65 * a) * vec3(0.08, 0.9, 0.45)
           + inside * vec3(0.85, 0.2, 0.15) + aura * vec3(0.02, 0.08, 0.24)
           + wake * vec3(0.10, 0.55, 0.32);
  vec3 bright = ground * exp(-dye) * (1.0 + clamp(relief, -0.4, 0.55));
  bright += vec3(1.0, 0.98, 0.94) * pow(clamp(relief * 1.4, 0.0, 1.0), 3.0) * 0.35 * a;   // wet highlight

  // Darkfield: the same quantities as light scattered towards the eye.
  vec3 glow = a * vec3(0.03, 0.42, 0.40) + a * a * a * vec3(0.55, 0.62, 0.38)
            + grow * (0.2 + 0.8 * a) * vec3(0.85, 0.30, 0.12)
            + inside * vec3(0.0, 0.07, 0.09) + aura * vec3(0.03, 0.02, 0.0)
            + wake * vec3(0.38, 0.12, 0.05);
  vec3 dark = vec3(0.016, 0.034, 0.045) * (1.0 - 0.75 * rim) * (0.9 + 0.2 * mottle + 0.5 * dust)
            + (1.0 - exp(-glow * (1.3 + clamp(relief, -0.5, 1.0) * 1.1)));

  vec3 col = mix(bright, dark, uDark) + grain * 0.012;
  o = vec4(mix(mix(vec3(0.965, 0.945, 0.885), vec3(0.016, 0.034, 0.045), uDark), col, uFade), 1.0);
}`;

  root.Shaders = { fullscreen, step, brush, tally, show };
})(globalThis);
