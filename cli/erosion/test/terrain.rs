//! Tests of the simulation itself: noise, flow routing, depression filling,
//! conservation of material in every erosion process, and bit-for-bit
//! determinism across thread counts. Small grids, so the suite is quick.

use erosion::erosion::{self as ero, DropletParams, StreamParams};
use erosion::flow::{self, DX8, DY8};
use erosion::hydro;
use erosion::noise;
use erosion::pipeline::{self, Config};
use erosion::png;
use erosion::render::{self, MapOpts, Sheet, Style};
use erosion::terrain;
use erosion::util::Grid;

fn total(g: &Grid) -> f64 {
    g.d.iter().map(|&v| v as f64).sum()
}

fn params() -> StreamParams {
    StreamParams { k: 2.0, m: 0.5, kc: 0.02, settle: 0.5, a_crit: 1e-5, jitter: Some((99, 2.0)), creep: 5e-8 }
}

#[test]
fn noise_is_deterministic_and_bounded() {
    let (mut lo, mut hi) = (f32::MAX, f32::MIN);
    for i in 0..200_000 {
        let x = (i % 997) as f32 * 0.0731 - 20.0;
        let y = (i / 997) as f32 * 0.119 - 11.0;
        let n = noise::gnoise(42, x, y);
        assert_eq!(n.to_bits(), noise::gnoise(42, x, y).to_bits(), "same input, same output");
        assert!((-1.0001..=1.0001).contains(&n), "gradient noise out of range: {n}");
        lo = lo.min(n);
        hi = hi.max(n);
        let f = noise::fbm(7, x, y, 6);
        assert!((-1.0001..=1.0001).contains(&f), "fbm out of range: {f}");
        let r = noise::ridged(7, x, y, 6);
        assert!((0.0..=1.0001).contains(&r), "ridged out of range: {r}");
    }
    // It must actually use its range, not sit near zero.
    assert!(lo < -0.6 && hi > 0.6, "noise range too narrow: {lo}..{hi}");
    // Zero at lattice points (a defining property of gradient noise).
    assert_eq!(noise::gnoise(3, 5.0, -8.0), 0.0);
    // A different seed gives a different field.
    let differ = (0..100)
        .filter(|&i| noise::gnoise(1, i as f32 * 0.37, 0.5) != noise::gnoise(2, i as f32 * 0.37, 0.5))
        .count();
    assert!(differ > 90);
}

#[test]
fn terrain_is_resolution_independent() {
    // The same world sampled on two grids agrees where the samples coincide.
    let a = terrain::base_height(11, 0.731, 0.412, 1.5);
    let b = terrain::base_height(11, 0.731, 0.412, 1.5);
    assert_eq!(a.to_bits(), b.to_bits());
    let [g, up, hard] = terrain::generate(96, 64, 1.5, 11, 3);
    let direct = terrain::base_height(11, (10.0 + 0.5) / 96.0 * 1.5, (20.0 + 0.5) / 64.0, 1.5);
    assert_eq!(g.d[20 * 96 + 10].to_bits(), direct.to_bits());
    assert!(up.d.iter().all(|&u| (0.0..=1.0).contains(&u)));
    assert!(hard.d.iter().all(|&k| k > 0.2 && k < 5.0));
    // There is both land and sea, and the map edge is under water.
    assert!(g.d.iter().any(|&v| v > 0.2) && g.d.iter().any(|&v| v < -0.1));
    assert!((0..96).all(|x| g.d[x] < 0.0 && g.d[63 * 96 + x] < 0.0));
}

#[test]
fn flow_on_a_tilted_plane_counts_cells() {
    // A plane dropping toward the west edge: every interior cell drains to
    // its west neighbour, so drainage area simply counts the cells upstream.
    let (w, h) = (40usize, 12usize);
    let mut g = Grid::new(w, h);
    for y in 0..h {
        for x in 0..w {
            g.d[y * w + x] = 1.0 + x as f32 * 0.01;
        }
    }
    let fl = flow::route(&g, 0.0, None, 2);
    for y in 1..h - 1 {
        for x in 1..w - 1 {
            let i = y * w + x;
            assert_eq!(fl.recv[i] as usize, i - 1, "cell ({x},{y}) should drain west");
            // Cells x..=w-2 of this row drain through here (the east edge
            // cell is an outlet of its own).
            assert_eq!(fl.area[i], (w - 1 - x) as f32, "area at ({x},{y})");
        }
        assert_eq!(fl.area[y * w], (w - 1) as f32, "west outlet collects the whole row");
    }
}

#[test]
fn water_always_flows_downhill_and_is_all_accounted_for() {
    let [g, _, _] = terrain::generate(160, 120, 160.0 / 120.0, 5, 2);
    for jitter in [None, Some((7u32, 1.0f32))] {
        let fl = flow::route(&g, 0.0, jitter, 3);
        let n = g.d.len();
        assert_eq!(fl.order.len(), n, "every cell is visited exactly once");
        let mut outlet_area = 0.0f64;
        for i in 0..n {
            let r = fl.recv[i] as usize;
            if r == i {
                let (x, y) = (i % g.w, i / g.w);
                assert!(x == 0 || y == 0 || x == g.w - 1 || y == g.h - 1, "only edge cells are outlets");
                outlet_area += fl.area[i] as f64;
            } else {
                assert!(fl.fill[r] <= fl.fill[i], "receiver is higher than its donor");
                assert!(fl.rank[r] < fl.rank[i], "receiver must come first in the order");
                let (dx, dy) = ((r % g.w) as i32 - (i % g.w) as i32, (r / g.w) as i32 - (i / g.w) as i32);
                assert!(dx.abs() <= 1 && dy.abs() <= 1, "receiver must be a neighbour");
            }
        }
        // Every cell's unit of rain leaves through exactly one outlet.
        assert_eq!(outlet_area, n as f64);
    }
}

#[test]
fn depression_filling_leaves_no_interior_pits() {
    let [mut g, _, _] = terrain::generate(140, 100, 1.4, 21, 2);
    // Dig some deliberate holes, one of them below sea level.
    for &(cx, cy, depth) in &[(40usize, 40usize, 0.3f32), (90, 55, 0.6), (70, 30, 2.0)] {
        for y in cy - 4..=cy + 4 {
            for x in cx - 4..=cx + 4 {
                g.d[y * g.w + x] -= depth;
            }
        }
    }
    let sea = 0.0;
    let fl = flow::route(&g, sea, None, 2);
    let mut filled_cells = 0;
    for y in 1..g.h - 1 {
        for x in 1..g.w - 1 {
            let i = y * g.w + x;
            assert!(fl.fill[i] >= g.d[i], "filling never lowers the ground");
            assert!(fl.fill[i] >= sea, "water surface never below sea level");
            if fl.fill[i] > g.d[i].max(sea) {
                filled_cells += 1;
            }
            // No pit: some neighbour is at the same level or lower.
            let has_exit = (0..8).any(|k| {
                let j = (y as i32 + DY8[k]) as usize * g.w + (x as i32 + DX8[k]) as usize;
                fl.fill[j] <= fl.fill[i]
            });
            assert!(has_exit, "interior pit left at ({x},{y})");
        }
    }
    assert!(filled_cells > 50, "the dug holes should have been filled ({filled_cells})");

    // Lakes found by the hydrology stage sit exactly on that filled surface.
    let hy = hydro::analyze(g.clone(), sea, None, 2);
    assert!(hy.lake_count >= 1);
    for i in 0..g.d.len() {
        if hy.lake.d[i] > 0.0 {
            // Lake surfaces are above their beds and never above the spill
            // level the flood found (allowing the shore-tidying tolerance).
            assert!(hy.surf.d[i] > hy.terrain.d[i]);
            assert!(hy.surf.d[i] <= hy.flow.fill[i] + 0.003);
        } else {
            assert_eq!(hy.surf.d[i], hy.terrain.d[i]);
        }
    }
}

/// Stated tolerance: the books balance to within 0.1% of the material moved.
const TOL: f64 = 1e-3;

#[test]
fn river_erosion_conserves_mass() {
    let [mut g, up, hard] = terrain::generate(128, 96, 128.0 / 96.0, 3, 2);
    let uplift: Vec<f32> = up.d.iter().map(|&u| 0.06 * u).collect();
    let p = params();
    for use_uplift in [false, true] {
        for _ in 0..6 {
            let before = total(&g);
            let m = ero::stream_power_step(
                &mut g,
                if use_uplift { Some(&uplift) } else { None },
                Some(&hard.d),
                0.0,
                &p,
                2,
            );
            let after = total(&g);
            assert!(m.eroded > 1.0, "the step should erode something");
            // What was eroded was either laid down again or carried off the
            // map / into the sea.
            assert!(
                (m.eroded - m.deposited - m.exported).abs() <= TOL * m.eroded,
                "eroded {} != deposited {} + exported {}",
                m.eroded,
                m.deposited,
                m.exported
            );
            // And the terrain itself changed by exactly uplift minus export.
            let expect = m.uplift - m.exported;
            assert!(
                ((after - before) - expect).abs() <= TOL * m.eroded,
                "terrain changed by {} but the ledger says {}",
                after - before,
                expect
            );
            if !use_uplift {
                assert_eq!(m.uplift, 0.0);
                assert!(after <= before + TOL * m.eroded, "without uplift, erosion never adds material");
            }
        }
    }
}

#[test]
fn raindrop_erosion_conserves_mass() {
    let [mut g, _, _] = terrain::generate(128, 96, 128.0 / 96.0, 9, 2);
    let before = total(&g);
    let m = ero::droplets(&mut g, 0.0, &DropletParams::new(20_000, 5, 1.0), 3);
    let after = total(&g);
    assert!(m.eroded > 0.01, "droplets should move material (moved {})", m.eroded);
    assert!((m.eroded - m.deposited - m.exported).abs() <= TOL * m.eroded);
    assert!(
        ((before - after) - m.exported).abs() <= TOL * m.eroded,
        "terrain lost {} but droplets carried {} off the map",
        before - after,
        m.exported
    );
}

#[test]
fn thermal_erosion_and_creep_conserve_mass_and_reduce_cliffs() {
    let (w, h) = (64usize, 48usize);
    let mut g = Grid::new(w, h);
    for y in 0..h {
        for x in 0..w {
            // A mesa with vertical sides.
            g.d[y * w + x] = if (20..44).contains(&x) && (14..34).contains(&y) { 1.0 } else { 0.1 };
        }
    }
    let before = total(&g);
    let steepest = |g: &Grid| {
        let mut s = 0.0f32;
        for y in 0..h {
            for x in 0..w - 1 {
                s = s.max((g.d[y * w + x] - g.d[y * w + x + 1]).abs());
            }
        }
        s * h as f32
    };
    let s0 = steepest(&g);
    let mut moved = 0.0;
    for _ in 0..40 {
        moved += ero::thermal_step(&mut g, 4.0, 0.5, 3);
    }
    assert!(moved > 0.0);
    assert!((total(&g) - before).abs() < 1e-3, "thermal erosion changed the total");
    assert!(steepest(&g) < 0.5 * s0, "cliffs should have slumped");

    let fill: Vec<f32> = g.d.clone(); // no standing water
    for _ in 0..10 {
        ero::diffuse(&mut g, &fill, 0.0, 0.15, 2);
    }
    assert!((total(&g) - before).abs() < 1e-3, "creep changed the total");
}

fn full_run(seed: u64, threads: usize) -> Vec<u8> {
    let (w, h) = (560usize, 400usize);
    let lay = render::layout(w, h, 1, true);
    let cfg = Config {
        seed,
        gw: lay.pw,
        gh: lay.ph,
        strength: 1.0,
        iterations: 14,
        droplets: 0.3,
        sea: 0.0,
        threads,
    };
    assert!(pipeline::levels(cfg.gw, cfg.gh).len() >= 2, "the test should cover the multigrid path");
    let world = pipeline::build(&cfg);
    let hy = hydro::analyze(world.eroded, 0.0, Some(seed as u32), threads);
    let layer = render::render_map(
        &hy,
        &MapOpts { w: lay.pw, h: lay.ph, style: Style::Atlas, contours: true, rivers: true, relief: 1.0, threads },
    );
    let sheet = Sheet { w, h, style: Style::Atlas, frame: true, title: "TEST", subtitle: "SEED", top_m: 1000, km: 160.0 };
    let rgb = render::compose(&sheet, &[(&layer, "")]);
    png::encode_rgb(w, h, &rgb, threads)
}

#[test]
fn same_seed_same_bytes_on_one_and_four_threads() {
    let one = full_run(12, 1);
    let four = full_run(12, 4);
    assert_eq!(one.len(), four.len());
    assert!(one == four, "PNG bytes differ between 1 and 4 threads");
    // And the output is a real picture of a different world for another seed.
    let other = full_run(13, 4);
    assert!(other != four);
    let (w, h, px) = png::decode(&four).expect("our own PNG must decode");
    assert_eq!((w, h), (560, 400));
    let distinct: std::collections::HashSet<&[u8]> = px.chunks(3).collect();
    assert!(distinct.len() > 2000, "image looks blank ({} colours)", distinct.len());
}

#[test]
fn oblique_view_is_deterministic_across_threads() {
    use erosion::oblique::{render_oblique, ObliqueOpts};
    let cfg = Config { seed: 4, gw: 256, gh: 160, strength: 1.0, iterations: 8, droplets: 0.0, sea: 0.0, threads: 2 };
    let world = pipeline::build(&cfg);
    let hy = hydro::analyze(world.eroded, 0.0, None, 2);
    let tex = |t| {
        render::render_map(
            &hy,
            &MapOpts { w: 256, h: 160, style: Style::Night, contours: false, rivers: true, relief: 0.4, threads: t },
        )
    };
    let a = render_oblique(&hy, &tex(1), &ObliqueOpts { w: 240, h: 135, style: Style::Night, aa: 1, threads: 1 });
    let b = render_oblique(&hy, &tex(4), &ObliqueOpts { w: 240, h: 135, style: Style::Night, aa: 1, threads: 4 });
    assert!(a == b);
    // Top rows are sky, and somewhere below there is terrain of another colour.
    assert!(a.chunks(3).take(240).all(|p| p == &a[0..3] || p[2] >= p[0]));
    let distinct: std::collections::HashSet<&[u8]> = a.chunks(3).collect();
    assert!(distinct.len() > 500);
}
