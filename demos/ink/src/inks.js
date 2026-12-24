/*
 * Palettes and the colour maths, kept free of the DOM so node can test them.
 *
 * The dye texture does not hold colours. It holds four numbers per cell: how much of each of the
 * palette's four inks is there (0 to 1, and never more than 1 in total). Colour is worked out
 * only when the picture is drawn, which is why changing palette recolours ink already in the tank.
 */
(function (root) {
  'use strict';

  const list = [
    { name: 'Suminagashi', ground: '#f1e9d8', inks: ['#1b1c26', '#23427c', '#d6402a', '#6f9c90'] },
    { name: 'Tide', ground: '#e4efe8', inks: ['#0d6470', '#2b3c9e', '#35a583', '#ee6748'] },
    { name: 'Persimmon', ground: '#f6e2c3', inks: ['#e0541c', '#6a1e4d', '#d49c14', '#1e5747'] },
    { name: 'Saffron', ground: '#ecb42c', inks: ['#bd1659', '#a81c1c', '#45277a', '#178a9c'] },
    // Marbling paint is opaque and floats on the surface, so here pale paint can cover a dark ground.
    { name: 'Endpaper', ground: '#18263f', inks: ['#f0e3c6', '#d2982b', '#b03829', '#5cb0aa'], opaque: true },
  ];

  /** '#rrggbb' to linear-light RGB, 0 to 1. All mixing is done in linear light. */
  function linear(hex) {
    const n = parseInt(hex.slice(1), 16);
    return [n >> 16 & 255, n >> 8 & 255, n & 255].map(v => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
  }
  /** One linear channel back to a display value, 0 to 1. */
  const encode = c => (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.max(c, 0) ** (1 / 2.4) - 0.055);

  /** How strongly an ink absorbs red, green and blue: the colour it shows at full strength is exp(-A). */
  const absorbance = rgb => rgb.map(c => -Math.log(Math.max(c, 0.003)));

  /**
   * Transparent ink over a ground (the Beer-Lambert law): each ink removes its share of the light,
   * and the shares multiply. Two inks overlap to something darker than either, as real ones do.
   */
  function transparent(ground, inks, amount) {
    return ground.map((g, k) => g * Math.exp(-inks.reduce((s, ink, i) => s + amount[i] * absorbance(ink)[k], 0)));
  }

  /** Opaque paint: the paints present are averaged, and cover the ground more as they get thicker. */
  function opaque(ground, inks, amount) {
    const total = amount.reduce((s, a) => s + a, 0);
    if (total <= 0) return ground.slice();
    const cover = 1 - Math.exp(-4 * total);
    return ground.map((g, k) => g + (inks.reduce((s, ink, i) => s + amount[i] * ink[k], 0) / total - g) * cover);
  }

  /** Light text on dark grounds, dark on light: relative luminance of the ground decides. */
  const luminance = rgb => 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];

  /** A small seeded random number generator (mulberry32), so a seed always gives the same picture. */
  function rng(seed) {
    let a = seed >>> 0;
    return () => {
      a = a + 0x6d2b79f5 >>> 0;
      let t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }

  root.Inks = { list, linear, encode, absorbance, transparent, opaque, luminance, rng };
})(globalThis);
