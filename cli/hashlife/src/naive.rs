//! A deliberately simple Life stepper on a dense grid.
//!
//! It exists as an independent reference: the tests and the `check` command
//! compare Hashlife's answers against it cell for cell.

use crate::hashlife::Rule;
use std::collections::HashSet;

/// Advance a set of live cells by `gens` generations, one at a time.
pub fn run(cells: &[(i64, i64)], gens: u32, rule: Rule) -> Vec<(i64, i64)> {
    if cells.is_empty() {
        return Vec::new();
    }
    // A pattern grows by at most one cell per generation in each direction,
    // so a margin of `gens` (plus one for neighbour lookups) is always enough.
    let m = gens as i64 + 1;
    let x0 = cells.iter().map(|c| c.0).min().unwrap() - m;
    let y0 = cells.iter().map(|c| c.1).min().unwrap() - m;
    let w = (cells.iter().map(|c| c.0).max().unwrap() + m - x0 + 1) as usize;
    let h = (cells.iter().map(|c| c.1).max().unwrap() + m - y0 + 1) as usize;
    let mut grid = vec![0u8; w * h];
    for &(x, y) in cells {
        grid[(y - y0) as usize * w + (x - x0) as usize] = 1;
    }
    let mut next = vec![0u8; w * h];
    for _ in 0..gens {
        for y in 1..h - 1 {
            for x in 1..w - 1 {
                let i = y * w + x;
                let count = grid[i - w - 1] + grid[i - w] + grid[i - w + 1] + grid[i - 1] + grid[i + 1]
                    + grid[i + w - 1] + grid[i + w] + grid[i + w + 1];
                let mask = if grid[i] == 1 { rule.survive } else { rule.birth };
                next[i] = (mask >> count & 1) as u8;
            }
        }
        std::mem::swap(&mut grid, &mut next);
    }
    let mut out = Vec::new();
    for y in 0..h {
        for x in 0..w {
            if grid[y * w + x] == 1 {
                out.push((x as i64 + x0, y as i64 + y0));
            }
        }
    }
    out
}

/// Same cells regardless of order?
pub fn same(a: &[(i64, i64)], b: &[(i64, i64)]) -> bool {
    let sa: HashSet<_> = a.iter().collect();
    let sb: HashSet<_> = b.iter().collect();
    sa == sb
}
