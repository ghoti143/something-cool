//! Flow routing: where does water go, and how much of it?
//!
//! One pass of Priority-Flood (Barnes, Lehman and Mulla, 2014) from the map
//! edge does three jobs at once: it fills depressions (giving lake surfaces),
//! it yields an order in which every cell comes after the cell it drains to,
//! and from that order each cell picks a downhill receiver. Accumulating
//! drainage area is then a single linear sweep.

use crate::noise::hash;
use crate::util::{par_chunks, Grid};
use std::cmp::Reverse;
use std::collections::{BinaryHeap, VecDeque};

pub const DX8: [i32; 8] = [1, 1, 0, -1, -1, -1, 0, 1];
pub const DY8: [i32; 8] = [0, 1, 1, 1, 0, -1, -1, -1];
pub const DIST8: [f32; 8] = [
    1.0,
    std::f32::consts::SQRT_2,
    1.0,
    std::f32::consts::SQRT_2,
    1.0,
    std::f32::consts::SQRT_2,
    1.0,
    std::f32::consts::SQRT_2,
];

pub struct Flow {
    /// Cells in flood order: outlets first, every cell after its receiver.
    pub order: Vec<u32>,
    /// Position of each cell in `order`.
    pub rank: Vec<u32>,
    /// The neighbour each cell drains to (itself on the map edge).
    pub recv: Vec<u32>,
    /// Water surface: terrain raised to the spill level of any depression,
    /// and never below sea level.
    pub fill: Vec<f32>,
    /// Number of cells draining through each cell, itself included.
    pub area: Vec<f32>,
}

/// Map an f32 to a u32 with the same ordering, so (height, index) packs into
/// one u64 heap key. Ties break on the index, never on insertion order
/// subtleties, which keeps the flood deterministic.
#[inline]
fn key(f: f32) -> u32 {
    let b = f.to_bits();
    if b >> 31 == 0 {
        b | 0x8000_0000
    } else {
        !b
    }
}

/// Route flow over `g`. With `jitter = Some((seed, q))` each cell picks among
/// its downhill neighbours at random, weighted by slope^q, instead of
/// always the steepest. On a smooth slope plain steepest descent gives
/// parallel rills that never meet; the random choice makes paths wander and
/// merge like real tributaries, and once a channel has cut in, its slope
/// dominates the weights and the choice becomes effectively deterministic.
/// The random number is a hash of (seed, cell), so results do not depend on
/// threads or visiting order.
pub fn route(g: &Grid, sea: f32, jitter: Option<(u32, f32)>, threads: usize) -> Flow {
    let (w, h) = (g.w, g.h);
    let n = w * h;
    let mut fill = vec![0.0f32; n];
    let mut rank = vec![u32::MAX; n];
    let mut queued = vec![false; n];
    let mut order: Vec<u32> = Vec::with_capacity(n);
    let mut heap: BinaryHeap<Reverse<u64>> = BinaryHeap::with_capacity(2 * (w + h) + 1024);
    // Cells found below the current water level go in a plain FIFO: they are
    // all at the same (flood) level, so no heap ordering is needed. This is
    // the Barnes "pit queue" and it keeps the sea and lakes off the heap.
    let mut pit: VecDeque<u32> = VecDeque::new();

    let mut seed = |i: usize, heap: &mut BinaryHeap<Reverse<u64>>| {
        if !queued[i] {
            queued[i] = true;
            fill[i] = g.d[i].max(sea);
            heap.push(Reverse(((key(fill[i]) as u64) << 32) | i as u64));
        }
    };
    for x in 0..w {
        seed(x, &mut heap);
        seed((h - 1) * w + x, &mut heap);
    }
    for y in 0..h {
        seed(y * w, &mut heap);
        seed(y * w + w - 1, &mut heap);
    }

    loop {
        let i = if let Some(i) = pit.pop_front() {
            i as usize
        } else if let Some(Reverse(k)) = heap.pop() {
            (k & 0xFFFF_FFFF) as usize
        } else {
            break;
        };
        rank[i] = order.len() as u32;
        order.push(i as u32);
        let level = fill[i];
        let (x, y) = ((i % w) as i32, (i / w) as i32);
        for k in 0..8 {
            let (nx, ny) = (x + DX8[k], y + DY8[k]);
            if nx < 0 || ny < 0 || nx >= w as i32 || ny >= h as i32 {
                continue;
            }
            let j = ny as usize * w + nx as usize;
            if queued[j] {
                continue;
            }
            queued[j] = true;
            let hj = g.d[j].max(sea);
            if hj <= level {
                fill[j] = level;
                pit.push_back(j as u32);
            } else {
                fill[j] = hj;
                heap.push(Reverse(((key(hj) as u64) << 32) | j as u64));
            }
        }
    }

    // Receivers. The flood pops cells in non-decreasing water level, so any
    // neighbour with a lower surface was popped earlier. Pick the steepest
    // descent on the filled surface; on flats (lakes, sea) head for the
    // neighbour flooded earliest, which is the way to the outlet.
    let mut recv = vec![0u32; n];
    let jq = jitter.map_or(1.0, |j| j.1);
    {
        let (fill, rank) = (&fill, &rank);
        par_chunks(&mut recv, w, threads, |y, row| {
            for (x, r) in row.iter_mut().enumerate() {
                let i = y * w + x;
                if x == 0 || y == 0 || x == w - 1 || y == h - 1 {
                    *r = i as u32;
                    continue;
                }
                let mut best = i;
                let mut best_slope = 0.0f32;
                let mut flat = i;
                let mut flat_rank = rank[i];
                let mut cand = [(0usize, 0.0f32); 8];
                let mut nc = 0;
                let mut total = 0.0f32;
                for k in 0..8 {
                    let j = (y as i32 + DY8[k]) as usize * w + (x as i32 + DX8[k]) as usize;
                    if rank[j] >= rank[i] {
                        continue;
                    }
                    let s = (fill[i] - fill[j]) / DIST8[k];
                    if s > best_slope {
                        best_slope = s;
                        best = j;
                    }
                    if s > 0.0 {
                        total += s.powf(jq);
                        cand[nc] = (j, total);
                        nc += 1;
                    }
                    if rank[j] < flat_rank {
                        flat_rank = rank[j];
                        flat = j;
                    }
                }
                if let (Some((seed, _)), true) = (jitter, nc > 1) {
                    let u = (hash(seed, x as i32, y as i32) >> 8) as f32 / (1u32 << 24) as f32 * total;
                    for c in cand.iter().take(nc) {
                        best = c.0;
                        if u < c.1 {
                            break;
                        }
                    }
                }
                *r = if best != i { best as u32 } else { flat as u32 };
            }
        });
    }

    // Drainage area: walk the order backwards (sources first) and hand each
    // cell's total to its receiver.
    let mut area = vec![1.0f32; n];
    for &i in order.iter().rev() {
        let r = recv[i as usize];
        if r != i {
            area[r as usize] += area[i as usize];
        }
    }

    Flow { order, rank, recv, fill, area }
}
