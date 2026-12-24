//! The whole simulation, start to finish, with timings.
//!
//! Erosion runs coarse-to-fine. The big valleys only need a coarse grid to
//! find their course, and a coarse step is 16x cheaper than a full one, so
//! most stream-power steps run at quarter resolution, some at half, and only
//! the last few (plus the raindrops) at full size. Between levels only the
//! *change* made by erosion is upsampled and added to a freshly sampled base
//! terrain, so no fine detail of the original fractal is lost to resampling.

use crate::erosion::{self, DropletParams, Mass, StreamParams};
use crate::terrain;
use crate::util::Grid;
use std::time::Instant;

#[derive(Clone)]
pub struct Config {
    pub seed: u64,
    /// Simulation grid.
    pub gw: usize,
    pub gh: usize,
    /// Erosion strength multiplier (1 = default look).
    pub strength: f32,
    /// Total stream-power steps across all levels.
    pub iterations: usize,
    /// Raindrops per grid cell.
    pub droplets: f32,
    pub sea: f32,
    pub threads: usize,
}

pub struct Timing {
    pub stage: String,
    pub secs: f64,
    pub note: String,
}

pub struct World {
    pub base: Grid,
    pub eroded: Grid,
    pub mass: Mass,
    pub timings: Vec<Timing>,
}

/// Grid sizes from coarse to full. Small grids skip the coarse levels.
pub fn levels(gw: usize, gh: usize) -> Vec<(usize, usize)> {
    let mut v = vec![(gw, gh)];
    let mut d = 2;
    while v.len() < 3 && gh / d >= 160 {
        v.insert(0, (gw.div_ceil(d), gh.div_ceil(d)));
        d *= 2;
    }
    v
}

pub fn build(cfg: &Config) -> World {
    let aspect = cfg.gw as f32 / cfg.gh as f32;
    let seed32 = (cfg.seed ^ (cfg.seed >> 32)) as u32;
    let th = cfg.threads;
    let mut timings = Vec::new();
    let mut mass = Mass::default();

    let lv = levels(cfg.gw, cfg.gh);
    // Split the steps: most on the coarse grid, a few on the fine one.
    let shares: &[f32] = match lv.len() {
        1 => &[1.0],
        2 => &[0.7, 0.3],
        _ => &[0.6, 0.3, 0.1],
    };
    let mut sp = StreamParams {
        k: 2.0 * cfg.strength,
        m: 0.5,
        kc: 0.02,
        settle: 0.5,
        a_crit: 1e-5,
        jitter: None,
        creep: 5e-8,
    };
    let upl = 0.06;

    let t0 = Instant::now();
    let [base_full, uplift_full, hard_full] = terrain::generate(cfg.gw, cfg.gh, aspect, seed32, th);
    let secs = t0.elapsed().as_secs_f64();
    timings.push(Timing {
        stage: "terrain".into(),
        secs,
        note: format!("{:.1} M cells/s", (cfg.gw * cfg.gh) as f64 / secs / 1e6),
    });

    let mut delta: Option<Grid> = None;
    let mut h = Grid::new(1, 1);
    for (li, &(w, hh)) in lv.iter().enumerate() {
        let t = Instant::now();
        let [base, rate, hard] = if li == lv.len() - 1 {
            [base_full.clone(), uplift_full.clone(), hard_full.clone()]
        } else {
            terrain::generate(w, hh, aspect, seed32, th)
        };
        h = base.clone();
        if let Some(d) = &delta {
            let up = d.resample(w, hh, true, th);
            for (a, b) in h.d.iter_mut().zip(&up.d) {
                *a += b;
            }
        }
        let steps = ((cfg.iterations as f32 * shares[li]).round() as usize).max(1);
        // The crust keeps rising while the rivers cut: mountains "grow" and
        // are worn down at the same time, and what is left is the balance.
        let uplift: Vec<f32> = rate.d.iter().map(|&r| upl * r).collect();
        // Random flow directions only on the coarsest level: that is where
        // the river network is laid out. Finer levels inherit its valleys
        // and must follow them, not re-roll the dice.
        for it in 0..steps {
            // Flow directions start out nearly random (rivers wander and
            // merge into trees) and become steadily more obedient to slope
            // as valleys cut in. Finer levels inherit the valleys and only
            // get a little randomness, for small tributaries.
            let t = it as f32 / steps as f32;
            let q = if li == 0 { 0.4 + 4.0 * t.powf(1.5) } else { 4.0 };
            sp.jitter = Some((seed32 ^ (li as u32 * 7919 + 13), q));
            let m = erosion::stream_power_step(&mut h, Some(&uplift), Some(&hard.d), cfg.sea, &sp, th);
            mass.add(&m);
            erosion::thermal_step(&mut h, 16.0, 0.5, th);
        }
        let secs = t.elapsed().as_secs_f64();
        timings.push(Timing {
            stage: format!("rivers {}x{}", w, hh),
            secs,
            note: format!(
                "{} steps, {:.1} M cell-steps/s",
                steps,
                (w * hh * steps) as f64 / secs / 1e6
            ),
        });
        let mut d = h.clone();
        for (a, b) in d.d.iter_mut().zip(&base.d) {
            *a -= b;
        }
        delta = Some(d);
    }

    let count = (cfg.droplets * (cfg.gw * cfg.gh) as f32) as usize;
    if count > 0 {
        let t = Instant::now();
        let dp = DropletParams::new(count, cfg.seed.wrapping_mul(0x9E37_79B9).wrapping_add(17), cfg.strength);
        let m = erosion::droplets(&mut h, cfg.sea, &dp, th);
        mass.add(&m);
        erosion::thermal_step(&mut h, 16.0, 0.5, th);
        let secs = t.elapsed().as_secs_f64();
        timings.push(Timing {
            stage: "raindrops".into(),
            secs,
            note: format!("{} droplets, {:.2} M droplets/s", count, count as f64 / secs / 1e6),
        });
    }

    World { base: base_full, eroded: h, mass, timings }
}
