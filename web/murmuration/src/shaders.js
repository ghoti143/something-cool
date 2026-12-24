/*
 * GLSL. The sky is painted once into a texture (and again when the window changes shape); each
 * frame is that picture plus one instanced draw call for the birds.
 */
(function () {
  'use strict';

  const fullscreen = `#version 300 es
    void main() { gl_Position = vec4(vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4.0 - 1.0, 0.0, 1.0); }`;

  // ---------------------------------------------------------------- the evening

  const sky = `#version 300 es
    precision highp float;
    uniform vec2 uRes;
    uniform vec4 uCam;        // focal length, aspect, sin and cos of the camera's upward tilt
    uniform vec2 uSun;        // azimuth and elevation of the sun, radians
    uniform float uSeed;
    out vec4 color;

    float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
    float noise(vec2 p) {
      vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
      return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
    }
    float fbm(vec2 p) {
      float a = 0.5, s = 0.0;
      for (int i = 0; i < 6; i++) { s += a * noise(p); p = p * 2.03 + 17.7; a *= 0.5; }
      return s;
    }

    vec3 direction(float az, float el) { return vec3(sin(az) * cos(el), sin(el), cos(az) * cos(el)); }

    // Sky, sun and cloud in direction (az, el), el >= 0.
    vec3 air(float az, float el) {
      vec3 d = direction(az, el), sun = direction(uSun.x, uSun.y);
      float e = el / 0.6, away = length(d - sun);     // the angle from the sun, near enough; acos is too coarse for the disc
      vec3 c = mix(vec3(0.97, 0.57, 0.29), vec3(0.99, 0.72, 0.47), smoothstep(0.0, 0.10, e));
      c = mix(c, vec3(0.93, 0.79, 0.70), smoothstep(0.06, 0.34, e));
      c = mix(c, vec3(0.72, 0.74, 0.80), smoothstep(0.26, 0.70, e));
      c = mix(c, vec3(0.45, 0.56, 0.74), smoothstep(0.62, 1.25, e));
      // The glow hugs the horizon: wide sideways, shallow upwards.
      float side = abs(az - uSun.x);
      vec3 glow = vec3(1.0, 0.50, 0.16) * 0.20 * exp(-side * 2.2 - e * 9.0)
                + vec3(1.0, 0.66, 0.30) * 0.42 * exp(-away * 5.0)
                + vec3(1.0, 0.84, 0.50) * 0.72 * exp(-away * 16.0);
      c += glow * (1.0 - c);                                                        // screened on, so it never clips

      // Two decks of thin cloud on flat planes, so they bunch into streaks towards the horizon.
      vec2 p = d.xz / (d.y + 0.05);
      float lit = exp(-away * 1.8);
      float low = smoothstep(0.50, 0.80, fbm(p * vec2(0.30, 1.55) + uSeed)) * smoothstep(0.005, 0.10, d.y);
      vec3 lowTone = mix(vec3(0.55, 0.47, 0.57), vec3(1.0, 0.63, 0.40), lit);
      lowTone = mix(lowTone, vec3(0.50, 0.50, 0.60), smoothstep(0.1, 0.5, d.y) * 0.6);
      c = mix(c, lowTone, low * 0.62);
      c = mix(c, vec3(1.0, 0.96, 0.80), (1.0 - smoothstep(0.0132, 0.0150, away)) * (1.0 - 0.4 * low));   // the disc, veiled by cloud
      float high = smoothstep(0.42, 0.85, fbm(p * vec2(0.11, 0.9) + 31.0 + uSeed)) * smoothstep(0.08, 0.3, d.y);
      c = mix(c, mix(vec3(0.93, 0.80, 0.80), vec3(1.0, 0.84, 0.70), lit), high * 0.26);
      return c;
    }

    // Height of the far shore's skyline, radians above the horizon.
    float hills(float az) { return 0.020 + 0.016 * fbm(vec2(az * 2.6 + uSeed, 3.0)); }
    float trees(float az) {
      float t = 0.007 + 0.013 * fbm(vec2(az * 26.0, uSeed)) + 0.005 * noise(vec2(az * 190.0, 1.0)) + 0.0025 * noise(vec2(az * 700.0, 2.0));
      float poplar = pow(noise(vec2(az * 60.0 + 9.0, 5.0)), 6.0) * 0.015 * (0.5 + 0.5 * noise(vec2(az * 420.0, 8.0)));
      return t + poplar;
    }

    vec3 world(float az, float el, float soft) {
      vec3 c = air(az, max(el, 0.0));
      c = mix(c, mix(vec3(0.60, 0.40, 0.37), c, 0.30), (1.0 - smoothstep(-soft, soft, el - hills(az))));
      c = mix(c, vec3(0.13, 0.09, 0.11), (1.0 - smoothstep(-soft, soft, el - trees(az))));
      return c;
    }

    // Reeds at the water's edge, in picture space: x in picture heights, y up from the bottom.
    float reeds(vec2 p, float density, float tall, float seed) {
      float x = p.x * density, cell = floor(x), m = 0.0;
      for (float k = -3.0; k <= 3.0; k++) {
        float i = cell + k, r = hash(vec2(i, seed));
        float h = tall * (0.25 + 0.75 * hash(vec2(i, seed + 7.0))) * (0.35 + 0.9 * noise(vec2(i * 0.045, seed)));
        float t = p.y / h;
        if (t > 1.0) continue;
        float lean = (r - 0.5) * 2.4, at = i + 0.5 + (hash(vec2(i, seed + 3.0)) - 0.5) + lean * t * t;
        float w = 0.05 + 0.05 * (1.0 - t);
        float plume = hash(vec2(i, seed + 5.0)) < 0.3 ? 0.22 * sin(3.14159 * clamp((t - 0.72) / 0.28, 0.0, 1.0)) : 0.0;
        m = max(m, 1.0 - smoothstep(w + plume - 0.02, w + plume + 0.04, abs(x - at)));
      }
      return m;
    }

    void main() {
      vec2 ndc = gl_FragCoord.xy / uRes * 2.0 - 1.0;
      vec3 v = vec3(ndc.x * uCam.y / uCam.x, ndc.y / uCam.x, 1.0);
      vec3 d = normalize(vec3(v.x, v.y * uCam.w + uCam.z, uCam.w - v.y * uCam.z));
      float az = atan(d.x, d.z), el = asin(d.y), soft = 1.6 / (uCam.x * uRes.y);
      vec3 c;
      if (el >= 0.0) c = world(az, el, soft);
      else {
        // Still water: the same scene upside down, smeared by ripples that shrink with distance.
        float far = 1.7 / -d.y;
        vec2 w = d.xz * far;
        float ripple = noise(vec2(w.x * 0.35, w.y * 2.6)) - 0.5 + 0.5 * (noise(vec2(w.x * 1.3, w.y * 9.0)) - 0.5);
        float up = -el * (1.0 + 0.9 * ripple) + 0.004 * ripple;
        c = world(az + 0.012 * ripple * min(1.0, -el * 30.0), up, soft * 3.0);
        c = mix(c, vec3(0.34, 0.30, 0.38), 0.20 + 0.25 * smoothstep(0.0, 0.14, -el));
        c *= 0.92 - 0.10 * ripple;
        float path = exp(-abs(az - uSun.x) * 26.0) * smoothstep(0.35, 0.8, noise(vec2(w.x * 0.5, w.y * 6.0)));
        c += vec3(1.0, 0.72, 0.42) * 0.55 * path * smoothstep(0.0, 0.01, -el);
      }
      vec2 p = vec2(gl_FragCoord.x, gl_FragCoord.y) / uRes.y;
      c = mix(c, vec3(0.30, 0.21, 0.22), reeds(p + vec2(3.1, 0.0), 95.0, 0.105, 11.0) * 0.9);
      c = mix(c, vec3(0.085, 0.06, 0.075), reeds(p, 62.0, 0.15, 2.0));
      c *= 1.0 - 0.16 * dot(ndc, ndc);                                            // lens falloff
      color = vec4(c, 1.0);
    }`;

  // Copy the painted sky to the screen, with a little film grain so it isn't perfectly smooth.
  const show = `#version 300 es
    precision highp float;
    uniform sampler2D uSky;
    uniform float uFrame;
    out vec4 color;
    void main() {
      vec3 c = texelFetch(uSky, ivec2(gl_FragCoord.xy), 0).rgb;
      vec2 p = fract((gl_FragCoord.xy + uFrame * vec2(37.0, 17.0)) * vec2(0.1031, 0.1030));
      p += dot(p, p.yx + 33.33);
      color = vec4(c + (fract((p.x + p.y) * p.y) - 0.5) * 0.022, 1.0);
    }`;

  // ---------------------------------------------------------------- the birds

  // One instance per bird, twelve vertices each: two triangular wings that pivot at the shoulder
  // and a slim body that always turns its broad side to the camera.
  const bird = `#version 300 es
    precision highp float;
    layout(location = 0) in vec3 aPos;
    layout(location = 1) in vec3 aVel;
    layout(location = 2) in vec3 aAcc;
    layout(location = 3) in vec2 aAux;      // a random number per bird, and when it was last alarmed
    uniform vec4 uCam;                      // focal length, aspect, sin and cos of the tilt
    uniform float uEyeY, uPixels, uTime, uSpan, uBeat, uFlap;
    uniform vec2 uDepth;                    // distance to the front and the back of the flock
    uniform vec3 uInk, uHaze;
    out vec4 vColor;

    // (along the body, wing: -1 left tip, +1 right tip, across the body), in wingspans
    const vec3 SHAPE[12] = vec3[12](
      vec3(0.17, 0.0, 0.0), vec3(-0.11, 0.0, 0.0), vec3(-0.09, -1.0, 0.0),
      vec3(0.17, 0.0, 0.0), vec3(-0.09, 1.0, 0.0), vec3(-0.11, 0.0, 0.0),
      vec3(0.30, 0.0, 0.0), vec3(0.03, 0.0, 0.075), vec3(0.03, 0.0, -0.075),
      vec3(0.03, 0.0, 0.075), vec3(-0.36, 0.0, 0.0), vec3(0.03, 0.0, -0.075));

    void main() {
      vec3 s = SHAPE[gl_VertexID];
      vec3 eye = vec3(0.0, uEyeY, 0.0);
      float seed = aAux.x, dist = length(aPos - eye);

      // Never smaller than about two pixels across: distant birds fade instead of vanishing.
      float span = uSpan, px = span * uPixels / dist, grow = max(1.0, 2.4 / px);
      span *= grow;

      vec3 fwd = normalize(aVel);
      vec3 right = normalize(cross(vec3(0.0, 1.0, 0.0), fwd) + vec3(1e-4, 0.0, 0.0));
      vec3 up = cross(fwd, right);

      // Bank into the turn, and roll hard for a moment when alarmed: a rolled bird shows the
      // watcher the whole of its wings, which is what makes a dark wave cross the flock.
      float age = uTime - aAux.y;
      float flinch = age > 0.0 && age < 0.7 ? sin(3.14159 * age / 0.7) : 0.0;
      float roll = clamp(atan(dot(aAcc, right), 9.8) * 1.3, -1.2, 1.2) + 1.25 * flinch * flinch;
      vec3 r = right * cos(roll) + up * sin(roll), u = up * cos(roll) - right * sin(roll);

      // Bursts of flapping with short glides between.
      float glide = smoothstep(0.5, 0.8, sin(uTime * (0.9 + seed) + seed * 90.0));
      float beat = sin(uTime * 6.2832 * uBeat * (0.9 + 0.2 * seed) + seed * 40.0);
      float lift = mix(beat * 0.95, 0.15, glide) * uFlap + 0.1;

      vec3 across = normalize(cross(fwd, aPos - eye));
      vec3 p = aPos + span * (fwd * s.x + across * s.z + 0.5 * s.y * cos(lift) * r + 0.5 * abs(s.y) * sin(lift) * u);

      vec3 h = p - eye;
      float depth = h.y * uCam.z + h.z * uCam.w;
      gl_Position = vec4(h.x * uCam.x / uCam.y, (h.y * uCam.w - h.z * uCam.z) * uCam.x, depth - 2.0, depth);
      vColor = vec4(mix(uInk, uHaze, 0.34 * smoothstep(uDepth.x, uDepth.y, dist)), 0.95 / pow(grow, 1.5));
    }`;

  const ink = `#version 300 es
    precision mediump float;
    in vec4 vColor;
    out vec4 color;
    void main() { color = vColor; }`;

  window.Shaders = { fullscreen, sky, show, bird, ink };
})();
