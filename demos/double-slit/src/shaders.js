/*
 * GLSL. Each simulation sub-step is three passes: sim (R), sim (I), detect (add the flux through the
 * detector column). Then measure sums the probability for the readout and the glow, and show draws.
 * The arithmetic of the solver comes from Quantum.text, the same text the JavaScript reference runs.
 */
(function (root) {
  'use strict';
  const Q = root.Quantum, T = Q.text;
  const f = x => (Number.isInteger(x) ? x + '.0' : String(x));

  const head = `#version 300 es
precision highp float;
precision highp int;
const float lx = ${f(Q.LX)}, ly = ${f(Q.LY)}, pad = ${f(Q.PAD)}, sig = ${f(Q.SIGMA)};
`;

  const fullscreen = `#version 300 es
void main() {                                   // one oversized triangle, no buffers
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

  /* Shared by sim, launch and measure: where psi is pinned to zero, and the smooth potential. */
  const world = `
uniform sampler2D uPsi, uWall;
uniform float uDx;
uniform vec3 uWell, uBar;                       // (w2, cx, cy) and (bx, bw, bv): see Quantum.text.potential
bool pinned(ivec2 ij, vec2 xy) {
  ivec2 n = textureSize(uPsi, 0);
  return ij.x < 2 || ij.y < 2 || ij.x > n.x - 3 || ij.y > n.y - 3 || texture(uWall, xy / vec2(lx, ly)).r > 0.5;
}
float potential(float x, float y) {
  float w2 = uWell.x, cx = uWell.y, cy = uWell.z, bx = uBar.x, bw = uBar.y, bv = uBar.z;
  return ${T.potential};
}
/* H applied to one part of psi (0 = real, 1 = imaginary), folded into the leapfrog update of the other. */
float advance(ivec2 ij, float s, int part, float dt, float v, float damp) {
  #define AT(a, b) texelFetch(uPsi, ij + ivec2(a, b), 0)[part]
  float o = AT(0, 0), oL = AT(-1, 0), oR = AT(1, 0), oD = AT(0, -1), oU = AT(0, 1);
  float oLL = AT(-2, 0), oRR = AT(2, 0), oDD = AT(0, -2), oUU = AT(0, 2);
  float inv = 1.0 / (uDx * uDx);
  return ${T.kernel};
}
`;

  /* Half a time step: uPart 0 updates the real part from the imaginary one, 1 the reverse (with -dt). */
  const sim = head + world + `
uniform int uPart;
uniform float uDt;
out vec4 psi;
void main() {
  ivec2 ij = ivec2(gl_FragCoord.xy);
  float x = gl_FragCoord.x * uDx, y = gl_FragCoord.y * uDx;             // cell centre, in units
  if (pinned(ij, vec2(x, y))) { psi = vec4(0.0); return; }
  vec2 c = texelFetch(uPsi, ij, 0).rg;
  float damp = 1.0 - abs(uDt) * (${T.sigma});
  float next = advance(ij, c[uPart], 1 - uPart, uDt, potential(x, y), damp);
  psi = uPart == 0 ? vec4(next, c.g, 0.0, 1.0) : vec4(c.r, next, 0.0, 1.0);
}`;

  /* Replace the wavefunction with a Gaussian packet. */
  const launch = head + world + `
uniform vec2 uStart, uK, uSize;
uniform float uAmp;
out vec4 psi;
void main() {
  float x = gl_FragCoord.x * uDx, y = gl_FragCoord.y * uDx;
  if (pinned(ivec2(gl_FragCoord.xy), vec2(x, y))) { psi = vec4(0.0); return; }
  float x0 = uStart.x, y0 = uStart.y, kx = uK.x, ky = uK.y, sx = uSize.x, sy = uSize.y, amp = uAmp;
  float phase = ${T.phase};
  psi = vec4((${T.envelope}) * vec2(cos(phase), sin(phase)), 0.0, 1.0);
}`;

  /* Add this sub-step's probability flux through the detector column to the running total (1 x ny). */
  const detect = head + `
uniform sampler2D uPsi, uSum;
uniform int uColumn;
uniform float uDt, uDx;
out vec4 total;
void main() {
  int j = int(gl_FragCoord.y);
  #define P(k) texelFetch(uPsi, ivec2(uColumn + (k), j), 0).rg
  vec2 c = P(0), l = P(-1), ll = P(-2), r = P(1), rr = P(2);
  float a = c.r, b = c.g, aL = l.r, aLL = ll.r, aR = r.r, aRR = rr.r, bL = l.g, bLL = ll.g, bR = r.g, bRR = rr.g, dx = uDx;
  total = vec4(texelFetch(uSum, ivec2(0, j), 0).r + (${T.flux}) * uDt);
}`;

  /*
   * Sum 4 x 4 blocks. uMode 0 reads psi and writes probability, first stepping the imaginary part
   * back half a step so both parts belong to the same instant; uMode 1 just sums.
   */
  const measure = head + world + `
uniform sampler2D uTex;
uniform int uMode;
uniform float uDt;
out vec4 sum;
void main() {
  ivec2 base = ivec2(gl_FragCoord.xy) * 4;
  float s = 0.0;
  for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++) {
    ivec2 ij = base + ivec2(i, j);
    if (uMode == 1) { s += texelFetch(uTex, ij, 0).r; continue; }
    vec2 xy = (vec2(ij) + 0.5) * uDx;
    if (pinned(ij, xy)) continue;
    vec2 c = texelFetch(uPsi, ij, 0).rg;
    float im = advance(ij, c.g, 0, 0.5 * uDt, potential(xy.x, xy.y), 1.0);
    s += c.r * c.r + im * im;
  }
  sum = vec4(s);
}`;

  /*
   * The picture. Everything is laid out in "plate" coordinates: a runs along the flight from 0 to
   * PLATE_W (the field, then the photographic plate, then the intensity curve) and c across it from
   * 0 to the field's height. On tall screens the plate is turned so that a points up.
   */
  const FW = Q.LX - 2 * Q.PAD, FH = Q.LY - 2 * Q.PAD;
  const layout = { FW, FH, det: Q.DETECTOR - Q.PAD, p0: FW + 8, p1: FW + 50, c0: FW + 56, c1: FW + 104, W: FW + 104 };
  const show = head + `
uniform sampler2D uPsi, uWall, uGlow, uSum, uPlate;
uniform vec2 uRes, uOrigin;
uniform float uScale, uTurned, uDx, uRef, uExposure, uPeak, uFade, uAim;
uniform vec3 uWell, uBar;
uniform vec4 uArrow;
out vec4 color;
const float FW = ${f(FW)}, FH = ${f(FH)}, DET = ${f(layout.det)}, P0 = ${f(layout.p0)}, P1 = ${f(layout.p1)}, C0 = ${f(layout.c0)}, C1 = ${f(layout.c1)}, W = ${f(layout.W)};
const vec3 PANEL = vec3(0.016, 0.047, 0.043), LINE = vec3(0.42, 0.62, 0.55), AMBER = vec3(1.0, 0.66, 0.26);

vec4 smoothFetch(sampler2D t, vec2 g) {         // bilinear by hand: float textures need not filter
  g -= 0.5;
  ivec2 i = ivec2(floor(g)), m = textureSize(t, 0) - 1;
  vec2 w = g - vec2(i);
  #define S(a, b) texelFetch(t, clamp(i + ivec2(a, b), ivec2(0), m), 0)
  return mix(mix(S(0, 0), S(1, 0), w.x), mix(S(0, 1), S(1, 1), w.x), w.y);
}
float box(vec2 p, vec2 lo, vec2 hi) {           // signed distance to a rectangle
  vec2 d = abs(p - 0.5 * (lo + hi)) - 0.5 * (hi - lo);
  return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
}
float segment(vec2 p, vec2 a, vec2 b) {
  vec2 d = b - a;
  return length(p - a - d * clamp(dot(p - a, d) / max(dot(d, d), 1e-6), 0.0, 1.0));
}
/* Phase to colour: a closed loop of cool phosphor tones (ice, mint, deep teal, azure), so wave crests read as stripes. */
vec3 phaseColor(float ph) {
  vec4 w = 0.5 + 0.5 * cos(ph - vec4(0.0, 1.5708, 3.1416, 4.7124));
  w *= w * w;
  return (w.x * vec3(0.93, 1.0, 0.90) + w.y * vec3(0.30, 0.98, 0.66) + w.z * vec3(0.0, 0.40, 0.48) + w.w * vec3(0.10, 0.62, 1.0)) / (w.x + w.y + w.z + w.w);
}
float exposed(float y) { return max(0.0, smoothFetch(uSum, vec2(0.5, y / uDx)).r) / max(uPeak, 1e-12); }

void main() {
  vec2 q = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y) - uOrigin;
  vec2 p = uTurned > 0.5 ? vec2(W - q.y / uScale, q.x / uScale) : q / uScale;
  float a = p.x, c = p.y, px = 1.0 / uScale;
  vec3 col = PANEL;

  float dField = box(p, vec2(0.0), vec2(FW, FH));
  if (dField < 0.0) {
    vec2 xy = p + pad;
    vec2 psi = smoothFetch(uPsi, xy / uDx).rg;
    float rho = dot(psi, psi) / uRef * uExposure;
    float halo = smoothFetch(uGlow, xy / uDx / 4.0).r / 16.0 / uRef * uExposure;
    col = vec3(0.004, 0.016, 0.015);
    col += phaseColor(atan(psi.y, psi.x)) * (1.0 - exp(-3.0 * pow(rho, 0.5)));
    col = mix(col, vec3(1.0, 1.0, 0.94), 0.5 * smoothstep(0.5, 2.2, rho));
    col += vec3(0.10, 0.42, 0.36) * (1.0 - exp(-1.2 * pow(halo, 0.5))) * 0.35;
    // graticule every 32 units
    vec2 g = abs(fract(p / 32.0 + 0.5) - 0.5) * 32.0;
    col += LINE * 0.085 * smoothstep(1.0 * px, 0.0, min(g.x, g.y));
    // the smooth potential: contour lines for the well, a tinted slab for the barrier
    float well = uWell.x * dot(xy - uWell.yz, xy - uWell.yz);
    if (uWell.x > 0.0) {
      float level = well / 0.012, w = fwidth(level);
      col += AMBER * 0.22 * smoothstep(1.5 * w, 0.0, abs(fract(level + 0.5) - 0.5)) * smoothstep(0.9, 0.5, w);
    }
    float slab = abs(xy.x - uBar.x) - uBar.y;
    if (uBar.z > 0.0) col = mix(col, AMBER, 0.30 * smoothstep(px, 0.0, slab) + 0.55 * smoothstep(1.2 * px, 0.0, abs(slab)));
    // hard walls: a pale engraved fill with a bright rim
    float wall = texture(uWall, xy / vec2(lx, ly)).r;
    col = mix(col, vec3(0.20, 0.30, 0.28), smoothstep(0.42, 0.58, wall));
    col = mix(col, vec3(0.86, 0.97, 0.92), smoothstep(0.30, 0.5, wall) * smoothstep(0.78, 0.5, wall));
    // the detector
    col = mix(col, AMBER, 0.55 * smoothstep(1.2 * px, 0.0, abs(a - DET)));
  }
  col = mix(col, LINE, 0.55 * smoothstep(1.2 * px, 0.0, abs(dField)));
  // tick marks around the field, every 32 units
  if (dField > 0.0 && dField < 5.0 * px) {
    vec2 g = abs(fract(p / 32.0 + 0.5) - 0.5) * 32.0;
    float along = (c < 0.0 || c > FH) ? g.x : g.y;
    col = mix(col, LINE, 0.5 * smoothstep(1.0 * px, 0.0, along) * step(max(-a, a - FW), 5.0 * px));
  }

  // the plate: one dot per simulated detection
  float dPlate = box(p, vec2(P0, 0.0), vec2(P1, FH));
  if (dPlate < 0.0) {
    float hit = texture(uPlate, vec2((a - P0) / (P1 - P0), c / FH)).r;
    col = vec3(0.030, 0.026, 0.018) + vec3(1.0, 0.72, 0.34) * hit * 1.7 + vec3(1.0) * max(0.0, hit - 0.5);
  }
  col = mix(col, AMBER * 0.7, 0.5 * smoothstep(1.2 * px, 0.0, abs(dPlate)));

  // the curve: total probability that has crossed the detector at each height
  if (a > C0 - 2.0 && a < C1 + 2.0 && c > 0.0 && c < FH) {
    float h = exposed(c + pad), slope = (exposed(c + pad + px) - exposed(c + pad - px)) * 0.5 * (C1 - C0) / px;
    float d = (C0 + h * (C1 - C0) * 0.96 - a) / sqrt(1.0 + slope * slope);
    col += AMBER * 0.20 * smoothstep(-px, px, d) * step(C0, a) * (0.35 + 0.65 * (a - C0) / (C1 - C0));
    col = mix(col, vec3(1.0, 0.80, 0.50), smoothstep(1.4 * px, 0.3 * px, abs(d)) * step(1e-9, uPeak));
    col = mix(col, AMBER * 0.6, 0.45 * smoothstep(1.0 * px, 0.0, abs(a - C0)));
  }

  // the launch arrow while dragging
  if (uAim > 0.0) {
    vec2 tip = uArrow.zw, back = normalize(uArrow.xy - tip + 1e-4), side = vec2(-back.y, back.x);
    float d = min(segment(p, uArrow.xy, tip), min(segment(p, tip, tip + (back + 0.55 * side) * 9.0 * px), segment(p, tip, tip + (back - 0.55 * side) * 9.0 * px)));
    d = min(d, abs(length(p - uArrow.xy) - uAim));
    col = mix(col, vec3(1.0, 0.97, 0.9), 0.9 * smoothstep(1.6 * px, 0.4 * px, d));
  }

  col *= uFade;
  col += (fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) / 255.0;   // dither
  color = vec4(col, 1.0);
}`;

  root.Shaders = { fullscreen, sim, launch, detect, measure, show, layout };
})(typeof window !== 'undefined' ? window : globalThis);
