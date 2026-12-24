//! Built-in patterns and pattern generators.
//!
//! The RLE files live in `patterns/` and are compiled into the binary, so the
//! program works from any directory.  Each is checked against a known fact
//! about its behaviour in `test/engine.rs`.

use crate::rle::{self, Pattern};

pub struct Builtin {
    pub name: &'static str,
    pub blurb: &'static str,
    pub rle: &'static str,
}

pub const BUILTINS: &[Builtin] = &[
    Builtin { name: "glider", blurb: "smallest spaceship, c/4 diagonal", rle: include_str!("../patterns/glider.rle") },
    Builtin { name: "lwss", blurb: "lightweight spaceship, c/2", rle: include_str!("../patterns/lwss.rle") },
    Builtin { name: "pentadecathlon", blurb: "period-15 oscillator", rle: include_str!("../patterns/pentadecathlon.rle") },
    Builtin { name: "gun", blurb: "Gosper glider gun, one glider per 30 generations", rle: include_str!("../patterns/gosper-gun.rle") },
    Builtin { name: "r-pentomino", blurb: "5 cells, settles at generation 1103", rle: include_str!("../patterns/r-pentomino.rle") },
    Builtin { name: "acorn", blurb: "7 cells, settles at generation 5206", rle: include_str!("../patterns/acorn.rle") },
    Builtin { name: "diehard", blurb: "7 cells, vanishes at generation 130", rle: include_str!("../patterns/diehard.rle") },
    Builtin { name: "rabbits", blurb: "9 cells, settles at generation 17331", rle: include_str!("../patterns/rabbits.rle") },
    Builtin { name: "infinite-10", blurb: "10 cells that grow forever (switch engine)", rle: include_str!("../patterns/infinite-10.rle") },
    Builtin { name: "infinite-5x5", blurb: "5x5 box that grows forever", rle: include_str!("../patterns/infinite-5x5.rle") },
    Builtin { name: "infinite-1row", blurb: "a single row, 39 wide, that grows forever", rle: include_str!("../patterns/infinite-1row.rle") },
    Builtin { name: "breeder", blurb: "Gosper's breeder: quadratic growth", rle: include_str!("../patterns/breeder.rle") },
    Builtin { name: "spacefiller", blurb: "fills the plane at the speed limit", rle: include_str!("../patterns/spacefiller.rle") },
];

/// Deterministic 64-bit generator (SplitMix64) so soups depend only on the seed.
pub struct Rng(pub u64);

impl Rng {
    pub fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E3779B97F4A7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58476D1CE4E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D049BB133111EB);
        z ^ (z >> 31)
    }
}

/// A `w` x `h` rectangle where each cell is alive with probability
/// `percent`/100.
pub fn soup(w: i64, h: i64, percent: u32, seed: u64) -> Pattern {
    let mut rng = Rng(seed);
    let mut cells = Vec::new();
    let threshold = (percent.min(100) as u64) * (u32::MAX as u64 / 100);
    for y in 0..h {
        for x in 0..w {
            if (rng.next() >> 32) < threshold {
                cells.push((x, y));
            }
        }
    }
    let mut p = Pattern::new(cells);
    p.comments.push(format!("{}x{} random soup, {}% density, seed {}", w, h, percent, seed));
    p
}

/// `n` Gosper guns on an anti-diagonal.  Every gun fires to the south-east,
/// so the streams run side by side and never meet: population grows by
/// exactly 5n every 30 generations, forever.
pub fn guns(n: i64) -> Pattern {
    let gun = rle::parse(BUILTINS.iter().find(|b| b.name == "gun").unwrap().rle).unwrap();
    let mut cells = Vec::new();
    for i in 0..n {
        for &(x, y) in &gun.cells {
            cells.push((x + i * 48, y + (n - 1 - i) * 48));
        }
    }
    let mut p = Pattern::new(cells);
    p.comments.push(format!("{} Gosper glider guns firing in parallel", n));
    p
}

/// Resolve a pattern argument: a built-in name, `soup:WxH[:percent]`,
/// `guns:N`, or a path to an RLE (or Life 1.05 `.lif`) file.
pub fn load(spec: &str, seed: u64) -> Result<Pattern, String> {
    if let Some(b) = BUILTINS.iter().find(|b| b.name == spec) {
        return rle::parse(b.rle);
    }
    if let Some(rest) = spec.strip_prefix("soup:") {
        let mut parts = rest.split(':');
        let dims = parts.next().unwrap_or("");
        let percent: u32 = match parts.next() {
            Some(p) => p.parse().map_err(|_| format!("bad soup density '{}': expected a percentage", p))?,
            None => 37,
        };
        let (w, h) = dims
            .split_once('x')
            .and_then(|(w, h)| Some((w.parse::<i64>().ok()?, h.parse::<i64>().ok()?)))
            .ok_or_else(|| format!("bad soup size '{}': expected e.g. soup:256x256 or soup:512x512:30", dims))?;
        if w < 1 || h < 1 || w * h > 64_000_000 {
            return Err("soup size must be between 1x1 and 64 million cells".to_string());
        }
        if percent > 100 {
            return Err("soup density is a percentage from 0 to 100".to_string());
        }
        return Ok(soup(w, h, percent, seed));
    }
    if let Some(rest) = spec.strip_prefix("guns:") {
        let n: i64 = rest.parse().map_err(|_| format!("bad gun count '{}': expected e.g. guns:16", rest))?;
        if !(1..=4096).contains(&n) {
            return Err("gun count must be between 1 and 4096".to_string());
        }
        return Ok(guns(n));
    }
    let text = std::fs::read_to_string(spec).map_err(|e| {
        format!("'{}' is not a built-in pattern (see `hashlife list`) and could not be read as a file: {}", spec, e)
    })?;
    if text.starts_with("#Life 1.05") {
        rle::parse_life105(&text)
    } else {
        rle::parse(&text).map_err(|e| format!("{}: {}", spec, e))
    }
}
