//! Stage 3: hydrology of the finished terrain. Reuses the flood from
//! `flow` to find rivers (drainage area), then sorts standing water into
//! ocean and lakes.

use crate::flow::{self, Flow, DX8, DY8};
use crate::util::Grid;

pub struct Hydro {
    /// Bare ground, lake beds included.
    pub terrain: Grid,
    /// What you would see from above: ground, with lakes filled to their
    /// spill level. Shading uses this so lakes are flat.
    pub surf: Grid,
    /// Lake depth (water surface minus bed) where a lake stands, else 0.
    pub lake: Grid,
    pub flow: Flow,
    pub sea: f32,
    pub hmax: f32,
    pub lake_count: usize,
    pub lake_cells: usize,
    pub land_cells: usize,
}

/// `wander` adds a little seeded randomness to flow directions (see
/// `flow::route`), which keeps rivers from running in ruler-straight grid
/// lines across smooth plains. Valleys still win: the weighting is steep.
pub fn analyze(terrain: Grid, sea: f32, wander: Option<u32>, threads: usize) -> Hydro {
    let (w, h) = (terrain.w, terrain.h);
    let n = w * h;
    let fl = flow::route(&terrain, sea, wander.map(|s| (s, 5.0)), threads);

    // Ocean = below sea level and connected to the map edge.
    let mut ocean = vec![false; n];
    let mut stack: Vec<usize> = Vec::new();
    for i in 0..n {
        let (x, y) = (i % w, i / w);
        if (x == 0 || y == 0 || x == w - 1 || y == h - 1) && terrain.d[i] < sea {
            ocean[i] = true;
            stack.push(i);
        }
    }
    while let Some(i) = stack.pop() {
        let (x, y) = ((i % w) as i32, (i / w) as i32);
        for k in 0..8 {
            let (nx, ny) = (x + DX8[k], y + DY8[k]);
            if nx < 0 || ny < 0 || nx >= w as i32 || ny >= h as i32 {
                continue;
            }
            let j = ny as usize * w + nx as usize;
            if !ocean[j] && terrain.d[j] < sea {
                ocean[j] = true;
                stack.push(j);
            }
        }
    }

    // Lakes = depressions the flood had to fill. Puddles of a few cells are
    // dropped: they are numerical noise, not geography.
    let min_cells = (n / 30_000).max(6);
    let min_depth = 0.0015f32;
    let mut label = vec![0u8; n]; // 0 unvisited, 1 rejected, 2 lake
    let mut lake = Grid::new(w, h);
    let mut surf = terrain.clone();
    let (mut lake_count, mut lake_cells) = (0usize, 0usize);
    let wet = |i: usize| !ocean[i] && fl.fill[i] > terrain.d[i] + 1e-5;
    let mut comp: Vec<usize> = Vec::new();
    for s in 0..n {
        if label[s] != 0 || !wet(s) {
            continue;
        }
        comp.clear();
        comp.push(s);
        label[s] = 1;
        let mut head = 0;
        let mut deepest = 0.0f32;
        while head < comp.len() {
            let i = comp[head];
            head += 1;
            deepest = deepest.max(fl.fill[i] - terrain.d[i]);
            let (x, y) = ((i % w) as i32, (i / w) as i32);
            for k in 0..8 {
                let (nx, ny) = (x + DX8[k], y + DY8[k]);
                if nx < 0 || ny < 0 || nx >= w as i32 || ny >= h as i32 {
                    continue;
                }
                let j = ny as usize * w + nx as usize;
                if label[j] == 0 && wet(j) {
                    label[j] = 1;
                    comp.push(j);
                }
            }
        }
        if comp.len() >= min_cells && deepest >= min_depth {
            lake_count += 1;
            lake_cells += comp.len();
            for &i in &comp {
                label[i] = 2;
                lake.d[i] = fl.fill[i] - terrain.d[i];
                surf.d[i] = fl.fill[i];
            }
        }
    }

    // Tidy the shores. Sediment reaches a lake along one-cell-wide flow
    // paths, so a half-filled lake bed is speckled with cells sitting
    // exactly at water level. Smooth the wet/dry mask (a small box blur and
    // a majority vote) and re-flood at the local lake level; cells well
    // above that level stay dry, so real shorelines do not move.
    if lake_cells > 0 {
        let mask: Vec<f32> = lake.d.iter().map(|&d| if d > 0.0 { 1.0 } else { 0.0 }).collect();
        let level: Vec<f32> =
            (0..n).map(|i| if lake.d[i] > 0.0 { fl.fill[i] } else { 0.0 }).collect();
        let bm = box_blur(&mask, w, h, 2);
        let bl = box_blur(&level, w, h, 2);
        lake_cells = 0;
        for i in 0..n {
            let mut depth = 0.0;
            if bm[i] > 0.5 && !ocean[i] {
                let local = bl[i] / bm[i];
                if terrain.d[i] <= local + 0.002 {
                    depth = (local - terrain.d[i]).max(0.0008);
                }
            }
            lake.d[i] = depth;
            surf.d[i] = terrain.d[i] + depth;
            if depth > 0.0 {
                lake_cells += 1;
            }
        }
    }

    let hmax = terrain.d.iter().cloned().fold(f32::MIN, f32::max);
    let land_cells = terrain.d.iter().filter(|&&v| v >= sea).count();
    Hydro { terrain, surf, lake, flow: fl, sea, hmax, lake_count, lake_cells, land_cells }
}

/// Two passes of a (2r+1) square box blur, edges clamped.
fn box_blur(src: &[f32], w: usize, h: usize, r: i32) -> Vec<f32> {
    let mut a = src.to_vec();
    let mut b = vec![0.0f32; w * h];
    let inv = 1.0 / (2 * r + 1) as f32;
    for _ in 0..2 {
        for y in 0..h {
            let row = &a[y * w..(y + 1) * w];
            let at = |x: i32| row[x.clamp(0, w as i32 - 1) as usize];
            let mut acc: f32 = (-r..=r).map(at).sum();
            for x in 0..w as i32 {
                b[y * w + x as usize] = acc * inv;
                acc += at(x + r + 1) - at(x - r);
            }
        }
        for x in 0..w {
            let at = |y: i32| b[y.clamp(0, h as i32 - 1) as usize * w + x];
            let mut acc: f32 = (-r..=r).map(at).sum();
            for y in 0..h as i32 {
                a[y as usize * w + x] = acc * inv;
                acc += at(y + r + 1) - at(y - r);
            }
        }
    }
    a
}
