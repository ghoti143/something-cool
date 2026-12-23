/*
 * A Chladni plate: sand on a square plate that vibrates in one of its standing-wave modes.
 * The plate's displacement for mode (n, m), with free edges, is approximately
 *
 *     s(x, y) = cos(n pi x) cos(m pi y) - cos(m pi x) cos(n pi y)        x, y in 0..1
 *
 * Sand is thrown about wherever the plate moves and stays put where it doesn't, so it
 * collects on the nodal lines, where s = 0. n and m needn't be whole numbers here, which
 * is what lets one figure flow into the next.
 */
(function (root) {
  'use strict';

  const TABLE = 2048;

  /** Displacement at (x, y), scaled to -1..1. */
  function displacement(n, m, x, y) {
    const a = Math.PI * x, b = Math.PI * y;
    return 0.5 * (Math.cos(n * a) * Math.cos(m * b) - Math.cos(m * a) * Math.cos(n * b));
  }

  /** Cosine tables for one mode, so that moving a grain costs four lookups and no trigonometry. */
  function tables(n, m, out) {
    out = out || { cn: new Float32Array(TABLE + 1), cm: new Float32Array(TABLE + 1) };
    for (let i = 0; i <= TABLE; i++) {
      out.cn[i] = Math.cos(n * Math.PI * i / TABLE);
      out.cm[i] = Math.cos(m * Math.PI * i / TABLE);
    }
    return out;
  }

  /** A small, fast random number generator, so runs can be repeated exactly. */
  function random(seed) {
    let s = seed >>> 0 || 1;
    return () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return (s >>> 0) / 4294967296; };
  }

  /**
   * Shake `count` grains (x, y pairs in `grains`) once. Each hops a random distance in proportion
   * to how hard the plate is moving beneath it; `energy` is how hard the plate is being driven.
   */
  function shake(grains, count, t, energy, rand) {
    const { cn, cm } = t;
    for (let i = 0, end = count * 2; i < end; i += 2) {
      let x = grains[i], y = grains[i + 1];
      const ix = (x * TABLE) | 0, iy = (y * TABLE) | 0;
      const s = 0.5 * (cn[ix] * cm[iy] - cm[ix] * cn[iy]);
      const hop = (s < 0 ? -s : s) * energy + 0.0022;      // a little restlessness keeps the lines soft, not hair-thin
      x += (rand() - 0.5) * hop;
      y += (rand() - 0.5) * hop;
      // Grains bounce off the plate's edges.
      grains[i] = x < 0 ? -x : x > 1 ? 2 - x : x;
      grains[i + 1] = y < 0 ? -y : y > 1 ? 2 - y : y;
    }
  }

  /**
   * The pitch for a mode. A real plate's frequency grows as n^2 + m^2, which would span more than
   * four octaves here; the exponent squeezes that into a comfortable range while keeping the order.
   */
  const pitch = (n, m) => 82.4 * ((n * n + m * m) / 5) ** 0.6;

  root.Plate = { TABLE, displacement, tables, random, shake, pitch };
})(typeof globalThis !== 'undefined' ? globalThis : this);
