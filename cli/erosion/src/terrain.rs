//! Stage 1: the uneroded world. A continent mask decides land and sea, a
//! "tectonic" mask lays down curved mountain belts, and ridged multifractal
//! noise gives those belts crests. The result deliberately looks like noise:
//! it has no drainage. Erosion is what turns it into a landscape.

use crate::noise::{fbm, ridged};
use crate::util::{par_chunks, smoothstep, Grid};

/// Height of the uneroded terrain at a world position. World space is
/// x in [0, aspect], y in [0, 1]; sea level is 0 by default and summits are
/// around 1. Pure function: any resolution samples the same world.
pub fn base_height(seed: u32, x: f32, y: f32, aspect: f32) -> f32 {
    sample(seed, x, y, aspect).0
}

/// (height, uplift rate, rock hardness) at a world position. The uplift rate, 0..1, says
/// how fast the crust rises there while erosion is running: high in broad
/// massifs and along the mountain belts, low toward the coast. Rivers cut
/// against it, and the balance between the two is the final relief.
pub fn sample(seed: u32, x: f32, y: f32, aspect: f32) -> (f32, f32, f32) {
    let s = |k: u32| seed.wrapping_mul(0x9E37_79B1).wrapping_add(k.wrapping_mul(0x632B_E5AB));

    // Domain warping: look the noise up at a position displaced by other
    // noise. Straight features become swirls, as if the crust had been folded.
    let wx = fbm(s(1), x * 1.3, y * 1.3, 4);
    let wy = fbm(s(2), x * 1.3 + 5.2, y * 1.3 + 1.3, 4);
    let px = x + 0.22 * wx;
    let py = y + 0.22 * wy;

    // Continent: low-frequency noise pushed under water near the map edge
    // (superellipse distance), so every river has a sea to reach.
    let cx = (x / aspect * 2.0 - 1.0).abs();
    let cy = (y * 2.0 - 1.0).abs();
    let d = (cx.powi(3) + cy.powi(3)).cbrt();
    let cont = 0.04 + 1.0 * fbm(s(3), px * 1.3, py * 1.3, 6) + 0.38 * (1.0 - d) - 1.2 * d.powi(5);
    let land = smoothstep(-0.02, 0.22, cont);

    // Tectonic uplift mask: mountain belts follow the zero contour of a
    // smooth noise field, which gives long curved ranges with basins between
    // them instead of evenly sprinkled bumps.
    let b = fbm(s(4), px * 1.7, py * 1.7, 3);
    let belt = (-(b * b) / (0.14 * 0.14)).exp();
    let b2 = fbm(s(5), px * 2.6 + 9.0, py * 2.6, 3);
    let belt2 = 0.55 * (-(b2 * b2) / (0.10 * 0.10)).exp();
    let range = 0.22 + 0.78 * belt.max(belt2);

    let r = ridged(s(6), px * 3.2, py * 3.2, 9);
    let hills = fbm(s(7), px * 5.0, py * 5.0, 8);

    let h_land = 0.04 + cont.max(0.0) * 0.30 + range * (0.10 + 0.90 * r) * 0.80 + 0.05 * hills;
    let height = land * h_land + cont.min(0.0) * 0.6 + 0.012 * hills;

    // Uplift is nearly uniform inside each highland block and low outside,
    // with a quick transition. A smoothly peaked uplift map would simply
    // print its own shape into the relief; a blocky one lets the rivers
    // decide where the ridges and valleys go.
    let zone = (-(b * b) / (0.22 * 0.22)).exp().max(0.9 * (-(b2 * b2) / (0.16 * 0.16)).exp());
    let plateau = smoothstep(0.45, 0.75, zone);
    let uplift = if cont > 0.0 { 0.32 + 0.68 * plateau } else { 0.0 };

    // Rock hardness: how easily rivers cut here, as a multiplier on
    // erodibility. Hard and soft patches at every scale are what give an
    // eroded slope its texture; uniform rock erodes into featureless planes.
    let hard = (0.9 * fbm(s(9), px * 9.0, py * 9.0, 7) + 0.5 * (ridged(s(10), px * 23.0, py * 23.0, 4) - 0.5))
        .exp2();
    (height, uplift, hard)
}

/// Sample height, uplift and hardness on a w x h grid (parallel rows).
pub fn generate(w: usize, h: usize, aspect: f32, seed: u32, threads: usize) -> [Grid; 3] {
    let mut all = vec![(0.0f32, 0.0f32, 0.0f32); w * h];
    par_chunks(&mut all, w, threads, |j, row| {
        let y = (j as f32 + 0.5) / h as f32;
        for (i, o) in row.iter_mut().enumerate() {
            let x = (i as f32 + 0.5) / w as f32 * aspect;
            *o = sample(seed, x, y, aspect);
        }
    });
    let mut out = [Grid::new(w, h), Grid::new(w, h), Grid::new(w, h)];
    for (i, b) in all.iter().enumerate() {
        out[0].d[i] = b.0;
        out[1].d[i] = b.1;
        out[2].d[i] = b.2;
    }
    out
}
