/*
 * The worlds on offer: a rule (kernel rings, mu, sigma), and how to fill a slide with it.
 * Pure data and pure functions, shared by the page and the node tests.
 *
 * Only Orbium is a catalogued Lenia species; its parameters are the published ones and its cells
 * are reproduced from the published pattern (not checked digit by digit against the source)
 * (Bert Chan, "Lenia: Biology of Artificial Life", 2019). The ring glider and the two soups were
 * found for this demo by random search over rules with several kernel rings, and are named descriptively.
 */
(function (root) {
  'use strict';
  const { random, stamp, blob, gap, kernel } = root.Lenia;

  const list = [
    {
      name: 'Orbium', scene: 'shoal', R: 13, T: 10, mu: 0.15, sigma: 0.015, rings: [1],
      about: 'The best-known Lenia creature: a glider that holds its shape while it swims.',
      heading: 1.184,      // direction the cells below travel in, radians from +x towards +y (measured)
      unit: 71,            // matter in one settled creature, for the head count
      apart: 40,           // least distance between shoal members, centre to centre, in cells
      cells: [
      [0,0,0,0,0,0,.1,.14,.1,0,0,.03,.03,0,0,.3,0,0,0,0],
      [0,0,0,0,0,.08,.24,.3,.3,.18,.14,.15,.16,.15,.09,.2,0,0,0,0],
      [0,0,0,0,0,.15,.34,.44,.46,.38,.18,.14,.11,.13,.19,.18,.45,0,0,0],
      [0,0,0,0,.06,.13,.39,.5,.5,.37,.06,0,0,0,.02,.16,.68,0,0,0],
      [0,0,0,.11,.17,.17,.33,.4,.38,.28,.14,0,0,0,0,0,.18,.42,0,0],
      [0,0,.09,.18,.13,.06,.08,.26,.32,.32,.27,0,0,0,0,0,0,.82,0,0],
      [.27,0,.16,.12,0,0,0,.25,.38,.44,.45,.34,0,0,0,0,0,.22,.17,0],
      [0,.07,.2,.02,0,0,0,.31,.48,.57,.6,.57,0,0,0,0,0,0,.49,0],
      [0,.59,.19,0,0,0,0,.2,.57,.69,.76,.76,.49,0,0,0,0,0,.36,0],
      [0,.58,.19,0,0,0,0,0,.67,.83,.9,.92,.87,.12,0,0,0,0,.22,.07],
      [0,0,.46,0,0,0,0,0,.7,.93,1,1,1,.61,0,0,0,0,.18,.11],
      [0,0,.82,0,0,0,0,0,.47,1,1,.98,1,.96,.27,0,0,0,.19,.1],
      [0,0,.46,0,0,0,0,0,.25,1,1,.84,.92,.97,.54,.14,.04,.1,.21,.05],
      [0,0,0,.4,0,0,0,0,.09,.8,1,.82,.8,.85,.63,.31,.18,.19,.2,.01],
      [0,0,0,.36,.1,0,0,0,.05,.54,.86,.79,.74,.72,.6,.39,.28,.24,.13,0],
      [0,0,0,.01,.3,.07,0,0,.08,.36,.64,.7,.64,.6,.51,.39,.29,.19,.04,0],
      [0,0,0,0,.1,.24,.14,.1,.15,.29,.45,.53,.52,.46,.4,.31,.21,.08,0,0],
      [0,0,0,0,0,.08,.21,.21,.22,.29,.36,.39,.37,.33,.26,.18,.09,0,0,0],
      [0,0,0,0,0,0,.03,.13,.19,.22,.24,.24,.23,.18,.13,.05,0,0,0,0],
      [0,0,0,0,0,0,0,0,.02,.06,.08,.09,.07,.05,.01,0,0,0,0,0],
    ],
    },
    {
      name: 'Ring glider', scene: 'shoal', R: 13, T: 10, mu: 0.2816, sigma: 0.0475, rings: [1, 1],
      about: 'A slower, heavier swimmer under a two-ring kernel: a hollow ring with a bead inside.',
      heading: 1.572, unit: 185, apart: 44,
      cells: [
      [0,0,0,0,0,0,0,.01,.29,.38,.26,0,0,0,0,0,0,0,0],
      [0,0,0,0,0,0,.2,.58,.73,.75,.71,.54,.16,0,0,0,0,0,0],
      [0,0,0,0,0,.26,.72,.81,.52,.38,.54,.8,.7,.28,0,0,0,0,0],
      [0,0,0,.14,.5,.75,.8,.28,0,0,0,.3,.79,.79,.56,.2,0,0,.05],
      [.36,.17,.27,.64,.94,.75,.2,0,0,0,0,0,.18,.73,.98,.7,.36,.3,.47],
      [.67,.49,.67,.97,.87,.14,0,0,.14,.24,.12,0,0,.09,.91,.99,.75,.61,.75],
      [.89,.79,.95,1,.28,0,0,0,.71,.82,.71,0,0,0,.21,1,.99,.87,.94],
      [1,.98,1,1,.12,0,0,0,1,1,1,0,0,0,.08,1,1,1,1],
      [1,1,1,1,.42,0,0,0,1,1,1,0,0,0,.41,1,1,1,1],
      [1,1,1,1,.8,.1,0,0,.56,.9,.61,0,0,.15,.8,1,1,1,1],
      [1,1,1,1,1,.67,.02,0,.04,.22,.06,0,.05,.69,1,1,1,1,1],
      [.57,1,1,1,1,.99,.57,0,0,0,0,0,.5,.98,1,1,1,1,.68],
      [.21,1,1,1,1,1,.9,.36,0,0,0,.29,.79,1,1,1,1,1,.31],
      [.01,.89,1,1,1,1,.99,.74,.51,.42,.5,.7,.93,1,1,1,1,1,.06],
      [0,.32,1,1,1,1,1,.95,.89,.87,.89,.95,1,1,1,1,1,.45,0],
      [0,.01,.56,1,1,1,1,1,1,1,1,1,1,1,1,1,.66,.05,0],
      [0,0,.08,.58,1,1,1,1,1,1,1,1,1,1,1,.63,.12,0,0],
      [0,0,0,.07,.43,.85,1,1,1,1,1,1,1,.87,.47,.09,0,0,0],
      [0,0,0,0,.02,.2,.45,.66,.8,.84,.8,.67,.47,.23,.03,0,0,0,0],
      [0,0,0,0,0,0,.01,.09,.17,.2,.18,.1,.03,0,0,0,0,0,0],
    ],
    },
    {
      name: 'Tissue', scene: 'soup', R: 13, T: 10, mu: 0.1358, sigma: 0.0146, rings: [0.5, 1],
      about: 'No individuals here: the whole slide is one restless sheet of cells that jostle and never settle.',
    },
    {
      name: 'Ferment', scene: 'soup', R: 13, T: 10, mu: 0.15, sigma: 0.018, rings: [1, 0, 1],
      about: 'A kernel with a gap in it: lumps bud, split, swallow each other and never find a pattern they can keep.',
    },
  ];
  for (const sp of list) sp.kernel = kernel(sp.R, sp.rings);

  /**
   * World size in cells for a view of width x height CSS pixels: about 4 pixels per cell, but
   * never more than `budget` cells in all (the GPU cost of a generation is cells x kernel taps),
   * and never so small that a creature could reach round the torus and touch itself.
   */
  function fit(width, height, budget) {
    let w = width / 4, h = height / 4;
    const shrink = Math.sqrt(budget / (w * h));
    if (shrink < 1) { w *= shrink; h *= shrink; }
    const grow = 104 / Math.min(w, h);
    if (grow > 1) { w *= grow; h *= grow; }
    return [Math.round(w), Math.round(h)];
  }

  /**
   * Fill an empty world. The same seed always gives the same slide.
   *
   * Shoal: creatures scattered at random but not too close, all facing the same way. That is deliberate. Gliders
   * that share a heading never meet, so the shoal swims on indefinitely, whereas gliders released in
   * random directions soon collide, and under these rules a collision usually grows into a
   * spreading tangle that takes over the slide (paint a few in across the shoal to watch that).
   *
   * Soup: random soft blobs everywhere; these rules turn any such start into the same kind of texture.
   */
  function populate(wd, sp, seed) {
    const rnd = random(seed);
    wd.a.fill(0);
    if (sp.scene === 'soup') {
      for (let n = Math.ceil(wd.w * wd.h / (sp.R * sp.R * 1.5)); n > 0; n--) {
        blob(wd, rnd() * wd.w, rnd() * wd.h, sp.R * (0.25 + rnd() * 0.6), 0.3 + rnd() * 0.7);
      }
      return 0;
    }
    // Darts: try random places and keep those at least `apart` cells (wrapping) from all kept so far.
    const angle = rnd() * 2 * Math.PI, mirror = rnd() < 0.5, placed = [];
    for (let tries = wd.w * wd.h / 40; tries > 0; tries--) {
      const p = { x: rnd() * wd.w, y: rnd() * wd.h };
      if (placed.every(q => gap(p, q, wd.w, wd.h) >= sp.apart)) placed.push(p);
    }
    for (const p of placed) stamp(wd, sp.cells, p.x, p.y, angle, mirror);
    const count = placed.length;
    return count;
  }

  root.Species = { list, fit, populate };
})(globalThis);
