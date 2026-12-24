//! Stage 2: wearing the mountains down. Three processes, each with its own
//! bookkeeping so tests can check that no material appears or vanishes:
//!
//! * `stream_power_step` - rivers cut down in proportion to discharge and
//!   slope (the stream power law), and drop their load where the valley
//!   flattens, in lakes and in the sea. This is what draws drainage networks.
//! * `thermal_step` - slopes steeper than the talus angle slump downhill.
//! * `droplets` - a light pass of individual raindrops for fine gullies.

use crate::flow::{self, DIST8, DX8, DY8};
use crate::util::{par_chunks, par_map, Grid, Rng};

/// Material ledger, in units of (height x one cell). `eroded` should equal
/// `deposited + exported`; total height change equals `uplift - exported`.
#[derive(Default, Clone, Copy, Debug)]
pub struct Mass {
    pub eroded: f64,
    pub deposited: f64,
    /// Sediment that left through the map edge.
    pub exported: f64,
    pub uplift: f64,
}

impl Mass {
    pub fn add(&mut self, o: &Mass) {
        self.eroded += o.eroded;
        self.deposited += o.deposited;
        self.exported += o.exported;
        self.uplift += o.uplift;
    }
}

pub struct StreamParams {
    /// Erodibility times time step. Larger cuts deeper per step.
    pub k: f32,
    /// Drainage-area exponent (0.5 is the textbook value for n = 1).
    pub m: f32,
    /// Transport capacity coefficient: how much sediment a unit of
    /// discharge can carry down a unit slope in one step.
    pub kc: f32,
    /// Fraction of the excess load dropped per cell.
    pub settle: f32,
    /// Critical drainage area (world units). Below it a cell is hillslope,
    /// not channel: erosion no longer depends on area, so slopes are planar
    /// and the result does not depend on grid resolution.
    pub a_crit: f32,
    /// Seed for randomised flow directions (see `flow::route`), if wanted.
    pub jitter: Option<(u32, f32)>,
    /// Soil creep diffusivity per step, in world units (map height = 1).
    pub creep: f32,
}

/// One implicit step of the stream power law, dh/dt = U - K A^m S, followed
/// by sediment routing. `uplift` is added to land cells first; `hardness`
/// divides the erodibility cell by cell.
///
/// The implicit solve (Braun and Willett, 2013) visits cells from the outlets
/// upstream, so each cell's new height only needs its receiver's new height.
/// It is unconditionally stable, which is why a few dozen large steps are
/// enough to carve whole valley systems.
pub fn stream_power_step(
    g: &mut Grid,
    uplift: Option<&[f32]>,
    hardness: Option<&[f32]>,
    sea: f32,
    p: &StreamParams,
    threads: usize,
) -> Mass {
    let (w, hgt) = (g.w, g.h);
    let n = w * hgt;
    let dx = 1.0 / hgt as f32; // world units per cell (map height is 1)
    let fl = flow::route(g, sea, p.jitter, threads);
    let mut mass = Mass::default();
    let h = &mut g.d;
    let mut ero = vec![0.0f32; n];
    let eps = 1e-7f32;

    // Incision, outlets first.
    for &iu in &fl.order {
        let i = iu as usize;
        let r = fl.recv[i] as usize;
        if r == i {
            continue; // map edge: fixed base level
        }
        if fl.fill[i] <= sea + eps && h[i] < sea {
            continue; // sea floor: no uplift, no rivers
        }
        let mut hi = h[i];
        if let Some(u) = uplift {
            hi += u[i];
            mass.uplift += u[i] as f64;
        }
        if fl.fill[i] > h[i] + eps {
            h[i] = hi; // lake bed: rises with the crust, but is not incised
            continue;
        }
        // A river cannot cut below the water surface it flows into.
        let base = h[r].max(fl.fill[r]);
        if base >= hi {
            h[i] = hi;
            continue;
        }
        let k8 = if (r as i32 - i as i32).abs() == 1 || (r as i32 - i as i32).abs() == w as i32 {
            1.0
        } else {
            std::f32::consts::SQRT_2
        };
        let a_world = fl.area[i] * dx * dx;
        let a_eff = a_world + p.a_crit;
        let am = if p.m == 0.5 { a_eff.sqrt() } else { a_eff.powf(p.m) };
        let soft = hardness.map_or(1.0, |hd| 1.0 / hd[i]);
        let f = p.k * soft * am / (k8 * dx);
        let hn = (hi + f * base) / (1.0 + f);
        ero[i] = hi - hn;
        h[i] = hn;
    }

    // Sediment, sources first. Each cell passes on what it cannot drop.
    let mut qs = vec![0.0f32; n];
    let mut min_donor = vec![f32::INFINITY; n];
    for &iu in fl.order.iter().rev() {
        let i = iu as usize;
        let r = fl.recv[i] as usize;
        let mut load = qs[i] + ero[i];
        mass.eroded += ero[i] as f64;
        if r == i {
            mass.exported += load as f64;
            continue;
        }
        let mut dep = 0.0f32;
        if fl.fill[i] > h[i] + eps {
            if fl.fill[i] <= sea + eps {
                // The sea takes everything a river brings it. (Building
                // deltas along one-cell flow paths looked worse than none.)
                mass.exported += load as f64;
                continue;
            }
            // A lake traps sediment until it is full.
            dep = load.min(fl.fill[i] - h[i]);
        } else {
            let k8 = if (r as i32 - i as i32).abs() == 1 || (r as i32 - i as i32).abs() == w as i32
            {
                1.0
            } else {
                std::f32::consts::SQRT_2
            };
            let base = h[r].max(fl.fill[r]);
            let slope = ((h[i] - base) / (k8 * dx)).max(0.0);
            let cap = p.kc * fl.area[i] * slope;
            if load > cap {
                // Never build above the lowest cell that drains into this
                // one, or the deposit would dam its own river.
                let max_rise = if min_donor[i].is_finite() {
                    (min_donor[i] - h[i] - 1e-6).max(0.0)
                } else {
                    ero[i]
                };
                dep = ((load - cap) * p.settle).min(max_rise);
            }
        }
        h[i] += dep;
        load -= dep;
        mass.deposited += dep as f64;
        qs[r] += load;
        if h[i] < min_donor[r] {
            min_donor[r] = h[i];
        }
    }
    diffuse(g, &fl.fill, sea, p.creep * (hgt * hgt) as f32, threads);
    mass
}

/// Mass-conserving diffusion between neighbouring cells. On land this is
/// soil creep: it rounds ridge crests and erases rills narrower than a
/// hillslope, which is what sets the spacing of valleys. Under lakes it is
/// much stronger, spreading sediment over the lake bed as still water does.
/// Every exchange is symmetric (what one cell gives, its neighbour gets).
pub fn diffuse(g: &mut Grid, fill: &[f32], sea: f32, creep: f32, threads: usize) {
    let (w, hgt) = (g.w, g.h);
    let creep = creep.min(0.2);
    let src = &g.d;
    let mut out = vec![0.0f32; w * hgt];
    par_chunks(&mut out, w, threads, |y, row| {
        for (x, o) in row.iter_mut().enumerate() {
            let i = y * w + x;
            let hi = src[i];
            let wet_i = fill[i] > hi + 1e-6 && fill[i] > sea + 1e-6;
            let land_i = hi >= sea;
            let mut acc = 0.0;
            let mut pair = |j: usize| {
                let hj = src[j];
                let wet_j = fill[j] > hj + 1e-6 && fill[j] > sea + 1e-6;
                let c = if wet_i && wet_j {
                    0.2
                } else if land_i && hj >= sea {
                    creep
                } else {
                    0.0
                };
                acc += c * (hj - hi);
            };
            if x > 0 {
                pair(i - 1);
            }
            if x + 1 < w {
                pair(i + 1);
            }
            if y > 0 {
                pair(i - w);
            }
            if y + 1 < hgt {
                pair(i + w);
            }
            *o = hi + acc;
        }
    });
    g.d = out;
}

/// Thermal erosion: wherever the drop to the lowest neighbour is steeper
/// than the talus slope, move part of the excess down. Two passes over a
/// snapshot (decide, then apply) make it parallel and order independent.
/// `talus` is a slope in world units (height per map height).
pub fn thermal_step(g: &mut Grid, talus: f32, rate: f32, threads: usize) -> f64 {
    let (w, hgt) = (g.w, g.h);
    let dx = 1.0 / hgt as f32;
    let src = &g.d;
    let mut moves: Vec<(u32, f32)> = vec![(u32::MAX, 0.0); w * hgt];
    par_chunks(&mut moves, w, threads, |y, row| {
        if y == 0 || y == hgt - 1 {
            return;
        }
        for x in 1..w - 1 {
            let i = y * w + x;
            let mut best = 0.0f32;
            let mut bj = u32::MAX;
            let mut bd = 1.0;
            for k in 0..8 {
                let j = (y as i32 + DY8[k]) as usize * w + (x as i32 + DX8[k]) as usize;
                let s = (src[i] - src[j]) / DIST8[k];
                if s > best {
                    best = s;
                    bj = j as u32;
                    bd = DIST8[k];
                }
            }
            let excess = best * bd - talus * dx * bd;
            if bj != u32::MAX && excess > 0.0 {
                row[x] = (bj, excess * 0.5 * rate);
            }
        }
    });
    let mut out = vec![0.0f32; w * hgt];
    {
        let moves = &moves;
        par_chunks(&mut out, w, threads, |y, row| {
            for x in 0..w {
                let i = y * w + x;
                let mut v = src[i] - moves[i].1;
                for k in 0..8 {
                    let (nx, ny) = (x as i32 + DX8[k], y as i32 + DY8[k]);
                    if nx < 0 || ny < 0 || nx >= w as i32 || ny >= hgt as i32 {
                        continue;
                    }
                    let j = ny as usize * w + nx as usize;
                    if moves[j].0 == i as u32 {
                        v += moves[j].1;
                    }
                }
                row[x] = v;
            }
        });
    }
    g.d = out;
    moves.iter().map(|m| m.1 as f64).sum()
}

pub struct DropletParams {
    pub count: usize,
    pub seed: u64,
    /// 0 = always turn straight downhill, 1 = never turn.
    pub inertia: f32,
    pub capacity: f32,
    pub min_slope: f32,
    pub erode: f32,
    pub deposit: f32,
    pub evaporate: f32,
    pub gravity: f32,
    pub radius: i32,
}

impl DropletParams {
    pub fn new(count: usize, seed: u64, strength: f32) -> DropletParams {
        DropletParams {
            count,
            seed,
            inertia: 0.08,
            capacity: 0.5,
            min_slope: 0.006,
            erode: 0.25 * strength.min(2.0),
            deposit: 0.3,
            evaporate: 0.012,
            gravity: 5.0,
            radius: 2,
        }
    }
}

/// Bilinear height and gradient at a point strictly inside the grid.
#[inline]
fn height_grad(d: &[f32], w: usize, x: f32, y: f32) -> (f32, f32, f32) {
    let (xi, yi) = (x as usize, y as usize);
    let (fx, fy) = (x - xi as f32, y - yi as f32);
    let i = yi * w + xi;
    let (a, b, c, e) = (d[i], d[i + 1], d[i + w], d[i + w + 1]);
    let gx = (b - a) * (1.0 - fy) + (e - c) * fy;
    let gy = (c - a) * (1.0 - fx) + (e - b) * fx;
    let hh = a * (1.0 - fx) * (1.0 - fy) + b * fx * (1.0 - fy) + c * (1.0 - fx) * fy + e * fx * fy;
    (hh, gx, gy)
}

/// Particle erosion (the widely used scheme described by Hans Beyer, 2015):
/// each droplet rolls downhill with some inertia, picks sediment up while it
/// is fast and under capacity, and drops it when it slows or climbs.
///
/// Parallel and deterministic: droplets are simulated in fixed-size batches
/// against a read-only snapshot of the terrain, each writing its edits to a
/// private list; the lists are then applied in droplet order. Batch and
/// sub-batch sizes depend only on the grid, never on the thread count.
pub fn droplets(g: &mut Grid, sea: f32, p: &DropletParams, threads: usize) -> Mass {
    let (w, hgt) = (g.w, g.h);
    let n = w * hgt;
    // Heights are scaled so a droplet behaves the same on any resolution:
    // finer grids give proportionally narrower and shallower gullies.
    let hs = hgt as f32 / 512.0;
    let max_steps = ((40.0 * hs) as usize).clamp(24, 72);
    let batch = (n / 256).clamp(16, 8192);
    const SUBS: usize = 16;
    let sub = batch.div_ceil(SUBS);

    // Erosion brush: a cone of weights, so a droplet scoops a smooth groove
    // rather than a one-cell slot.
    let mut brush: Vec<(i32, i32, f32)> = Vec::new();
    let mut wsum = 0.0;
    for dy in -p.radius..=p.radius {
        for dx in -p.radius..=p.radius {
            let d = ((dx * dx + dy * dy) as f32).sqrt();
            let wt = p.radius as f32 - d;
            if wt > 0.0 {
                brush.push((dx, dy, wt));
                wsum += wt;
            }
        }
    }
    for b in brush.iter_mut() {
        b.2 /= wsum;
    }

    let mut mass = Mass::default();
    let mut done = 0usize;
    while done < p.count {
        let this = batch.min(p.count - done);
        let snapshot = &g.d;
        let brush = &brush;
        let results = par_map(SUBS, threads, |s| {
            let lo = (s * sub).min(this);
            let hi = ((s + 1) * sub).min(this);
            let mut edits: Vec<(u32, f32)> = Vec::with_capacity((hi - lo) * 64);
            let mut m = Mass::default();
            for dnum in (done + lo)..(done + hi) {
                let mut rng = Rng(p.seed ^ (dnum as u64).wrapping_mul(0xD6E8_FEB8_6659_FD93));
                let mut x = rng.f32() * (w as f32 - 1.001);
                let mut y = rng.f32() * (hgt as f32 - 1.001);
                let (mut dirx, mut diry) = (0.0f32, 0.0f32);
                let (mut vel, mut water, mut sed) = (1.0f32, 1.0f32, 0.0f32);
                let mut alive = true;
                for _ in 0..max_steps {
                    let (h0, gx, gy) = height_grad(snapshot, w, x, y);
                    if h0 < sea {
                        break; // rain on the sea does nothing
                    }
                    dirx = dirx * p.inertia - gx * (1.0 - p.inertia);
                    diry = diry * p.inertia - gy * (1.0 - p.inertia);
                    let len = (dirx * dirx + diry * diry).sqrt();
                    if len < 1e-12 {
                        break; // perfectly flat: the drop just sits and dries
                    }
                    dirx /= len;
                    diry /= len;
                    let (ox, oy) = (x, y);
                    x += dirx;
                    y += diry;
                    if x < 0.0 || y < 0.0 || x >= w as f32 - 1.0 || y >= hgt as f32 - 1.0 {
                        m.exported += sed as f64;
                        alive = false;
                        break;
                    }
                    let (h1, _, _) = height_grad(snapshot, w, x, y);
                    let dh = h1 - h0;
                    let (xi, yi) = (ox as usize, oy as usize);
                    let (fx, fy) = (ox - xi as f32, oy - yi as f32);
                    let node = yi * w + xi;
                    let cap = (-dh).max(p.min_slope / hs) * vel * water * p.capacity;
                    if sed > cap || dh > 0.0 {
                        // Uphill: fill the hollow behind us. Otherwise drop
                        // a fraction of the excess.
                        let amt = if dh > 0.0 { dh.min(sed) } else { (sed - cap) * p.deposit };
                        sed -= amt;
                        m.deposited += amt as f64;
                        edits.push((node as u32, amt * (1.0 - fx) * (1.0 - fy)));
                        edits.push((node as u32 + 1, amt * fx * (1.0 - fy)));
                        edits.push(((node + w) as u32, amt * (1.0 - fx) * fy));
                        edits.push(((node + w + 1) as u32, amt * fx * fy));
                    } else {
                        // Never dig deeper than the step down, or the drop
                        // would leave a pit behind it.
                        let amt = ((cap - sed) * p.erode).min(-dh);
                        for &(bx, by, bw) in brush.iter() {
                            let (cx, cy) = (xi as i32 + bx, yi as i32 + by);
                            if cx < 0 || cy < 0 || cx >= w as i32 || cy >= hgt as i32 {
                                continue;
                            }
                            let d = amt * bw;
                            edits.push(((cy as usize * w + cx as usize) as u32, -d));
                            sed += d;
                            m.eroded += d as f64;
                        }
                    }
                    vel = (vel * vel - dh * hs * p.gravity).max(0.0).sqrt();
                    water *= 1.0 - p.evaporate;
                    if h1 < sea {
                        break; // reached the coast
                    }
                }
                if alive && sed > 0.0 {
                    // Whatever is still carried settles where the drop ends
                    // (a beach, a lake bed, a valley floor).
                    let (xi, yi) = (x as usize, y as usize);
                    let (fx, fy) = (x - xi as f32, y - yi as f32);
                    let node = yi * w + xi;
                    m.deposited += sed as f64;
                    edits.push((node as u32, sed * (1.0 - fx) * (1.0 - fy)));
                    edits.push((node as u32 + 1, sed * fx * (1.0 - fy)));
                    edits.push(((node + w) as u32, sed * (1.0 - fx) * fy));
                    edits.push(((node + w + 1) as u32, sed * fx * fy));
                }
            }
            (edits, m)
        });
        for (edits, m) in results {
            for (i, d) in edits {
                g.d[i as usize] += d;
            }
            mass.add(&m);
        }
        done += this;
    }
    mass
}
