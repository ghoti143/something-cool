/*
 * The still life: seven solids on a paper sweep, and four ways of lighting and dressing them.
 * Lengths are in decimetres (the glass ball is 20 cm across), so the camera's lens can be a real one.
 *
 * Geometry never changes between presets; only materials, lights, paper and camera do. pack() turns
 * a preset into the flat arrays the shader reads as uniforms.
 */
(function (root) {
  'use strict';

  const objects = [
    { name: 'Glass ball', type: 'sphere', c: [-0.25, 1.0, 0.25], r: 1.0 },
    { name: 'Brushed ball', type: 'sphere', c: [1.8, 0.74, -0.95], r: 0.74 },
    { name: 'Plinth', type: 'cylinder', c: [-2.15, 0.3, -1.2], r: 0.86, hh: 0.3 },
    { name: 'Matte ball', type: 'sphere', c: [-2.15, 1.16, -1.2], r: 0.56 },
    { name: 'Mirror ball', type: 'sphere', c: [1.3, 0.37, 1.25], r: 0.37 },
    { name: 'Glazed bead', type: 'sphere', c: [-1.3, 0.29, 1.55], r: 0.29 },
    { name: 'Block', type: 'box', c: [0.55, 1.25, -2.7], half: [0.5, 1.25, 0.5], rot: 0.6 },
  ];

  const scene = { objects, wallZ: -9, cove: 4 };

  // Materials. `rough` is perceptual (squared before use); `brushed` stretches the highlight across the grain.
  const matte = color => ({ kind: 0, color });
  const gloss = (color, rough = 0.05) => ({ kind: 1, color, rough });
  const metal = (color, rough = 0, brushed = 0) => ({ kind: 2, color, rough, brushed });
  const glass = (color = [1, 1, 1], density = 0, ior = 1.5) => ({ kind: 3, color, density, ior });

  const GOLD = [1.0, 0.78, 0.34], COPPER = [0.97, 0.64, 0.54], SILVER = [0.96, 0.95, 0.93], STEEL = [0.72, 0.73, 0.75];

  /*
   * Each preset: paper (colour and finish of the sweep), sky (a soft fill: colour at the horizon and
   * overhead), up to two rectangular lights (radiance in arbitrary units), one material per object,
   * and where the camera starts. `focus` is the index of the object the lens starts focused on.
   */
  const presets = [
    {
      name: 'Daylight', tone: 'light', exposure: 1.0,
      paper: matte([0.82, 0.78, 0.72]),
      sky: { horizon: [0.20, 0.23, 0.28], top: [0.09, 0.13, 0.21] },
      lights: [
        { at: [-4.5, 6.5, 3.5], toward: [0, 0.6, 0], width: 6, height: 4.5, color: [1.0, 0.95, 0.88], power: 8.5 },
        { at: [6.5, 7.5, -4.5], toward: [0.5, 0.8, 0], width: 1.4, height: 5, color: [1.0, 0.84, 0.66], power: 16 },
      ],
      materials: [glass(), metal(GOLD, 0.42, 0.85), matte([0.86, 0.84, 0.80]), matte([0.78, 0.33, 0.20]),
        metal(SILVER), gloss([0.03, 0.20, 0.24], 0.03), matte([0.30, 0.40, 0.36])],
      view: { az: -14, el: 9, dist: 10.5, fstop: 4, focus: 0 },
    },
    {
      name: 'Golden hour', tone: 'light', exposure: 1.0,
      paper: matte([0.82, 0.66, 0.52]),
      sky: { horizon: [0.34, 0.30, 0.40], top: [0.12, 0.18, 0.40] },
      lights: [
        { at: [9, 3.2, 3], toward: [0, 0.7, 0], width: 4.4, height: 4.4, color: [1.0, 0.62, 0.30], power: 22 },
      ],
      materials: [glass([1.0, 0.72, 0.36], 0.5), metal(COPPER, 0.38, 0.85), matte([0.90, 0.84, 0.76]), matte([0.20, 0.30, 0.46]),
        metal(GOLD), gloss([0.50, 0.08, 0.06], 0.03), matte([0.86, 0.62, 0.42])],
      view: { az: -22, el: 8, dist: 10.8, fstop: 4, focus: 0 },
    },
    {
      name: 'Noir', tone: 'dark', exposure: 1.3,
      paper: gloss([0.035, 0.035, 0.04], 0.06),
      sky: { horizon: [0.012, 0.014, 0.02], top: [0.004, 0.005, 0.008] },
      lights: [
        { at: [0.5, 7, 1.5], toward: [0, 0.5, -0.5], width: 6, height: 3.5, color: [1.0, 0.97, 0.94], power: 10 },
        { at: [-7, 7, -4], toward: [-0.5, 0.9, 0], width: 1.2, height: 5, color: [0.55, 0.75, 1.0], power: 26 },
      ],
      materials: [glass(), metal(STEEL, 0.40, 0.85), matte([0.07, 0.07, 0.075]), gloss([0.62, 0.03, 0.04], 0.04),
        metal(SILVER), metal(GOLD, 0.12), matte([0.07, 0.07, 0.075])],
      view: { az: 12, el: 7, dist: 10.8, fstop: 4, focus: 0 },
    },
    {
      name: 'Sorbet', tone: 'light', exposure: 1.0,
      paper: matte([0.86, 0.62, 0.62]),
      sky: { horizon: [0.34, 0.28, 0.32], top: [0.22, 0.20, 0.30] },
      lights: [
        { at: [1.5, 9, 3], toward: [0, 0.5, 0], width: 7, height: 6, color: [1.0, 0.96, 0.94], power: 9 },
      ],
      materials: [glass([0.62, 0.95, 0.84], 0.45), gloss([0.96, 0.80, 0.36], 0.08), matte([0.93, 0.90, 0.86]), gloss([0.36, 0.56, 0.86], 0.1),
        metal(SILVER), gloss([0.93, 0.90, 0.86], 0.04), matte([0.42, 0.72, 0.66])],
      view: { az: -8, el: 14, dist: 11, fstop: 4, focus: 0 },
    },
  ];

  const TYPES = { sphere: 0, box: 1, cylinder: 2 };

  /** Flatten a preset into the arrays the shader reads: four numbers per object in each. */
  function pack(preset) {
    const n = objects.length;
    const geo = new Float32Array(n * 4), dim = new Float32Array(n * 4), col = new Float32Array(n * 4), mat = new Float32Array(n * 4);
    objects.forEach((o, i) => {
      const m = preset.materials[i];
      geo.set([...o.c, TYPES[o.type]], i * 4);
      if (o.type === 'sphere') dim.set([o.r, 0, 0, 0], i * 4);
      else if (o.type === 'cylinder') dim.set([o.r, o.hh, 0, 0], i * 4);
      else dim.set([...o.half, o.rot], i * 4);
      col.set([...m.color, m.kind], i * 4);
      mat.set(surface(m), i * 4);
    });
    const p = preset.paper;
    return { geo, dim, col, mat, paper: [...p.color, p.kind], paperMat: surface(p) };
  }

  /** Roughness along and across the grain, refractive index, absorption density. */
  function surface(m) {
    const alpha = Math.max(1e-3, (m.rough || 0) ** 2), stretch = Math.sqrt(1 - 0.9 * (m.brushed || 0));
    return [m.rough ? alpha * stretch : 0, m.rough ? alpha / stretch : 0, m.ior || 1.5, m.density || 0];
  }

  root.Scene = { scene, objects, presets, pack, surface };
})(typeof globalThis !== 'undefined' ? globalThis : this);
