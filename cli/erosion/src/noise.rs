//! Gradient noise and the fractal sums built on it. Everything is a pure
//! function of (seed, x, y), which is what makes terrain generation trivially
//! parallel and resolution independent: any grid just samples the same field.

/// Sixteen unit gradient directions (22.5 degree steps). Unit length matters:
/// it bounds the raw noise by sqrt(2)/2, so the scaled output is in [-1, 1].
const GRAD: [(f32, f32); 16] = [
    (1.0, 0.0),
    (0.923_879_5, 0.382_683_4),
    (0.707_106_8, 0.707_106_8),
    (0.382_683_4, 0.923_879_5),
    (0.0, 1.0),
    (-0.382_683_4, 0.923_879_5),
    (-0.707_106_8, 0.707_106_8),
    (-0.923_879_5, 0.382_683_4),
    (-1.0, 0.0),
    (-0.923_879_5, -0.382_683_4),
    (-0.707_106_8, -0.707_106_8),
    (-0.382_683_4, -0.923_879_5),
    (0.0, -1.0),
    (0.382_683_4, -0.923_879_5),
    (0.707_106_8, -0.707_106_8),
    (0.923_879_5, -0.382_683_4),
];

/// Integer lattice hash (a few rounds of multiply-xorshift).
#[inline]
pub fn hash(seed: u32, x: i32, y: i32) -> u32 {
    let mut h = seed
        ^ (x as u32).wrapping_mul(0x9E37_79B1)
        ^ (y as u32).wrapping_mul(0x85EB_CA77);
    h ^= h >> 15;
    h = h.wrapping_mul(0x2C1B_3C6D);
    h ^= h >> 12;
    h = h.wrapping_mul(0x297A_2D39);
    h ^= h >> 15;
    h
}

#[inline]
fn fade(t: f32) -> f32 {
    // Quintic: zero first and second derivative at lattice points, so the
    // hillshade (a derivative) shows no grid creases.
    t * t * t * (t * (t * 6.0 - 15.0) + 10.0)
}

/// 2D gradient noise in [-1, 1].
#[inline]
pub fn gnoise(seed: u32, x: f32, y: f32) -> f32 {
    let xf = x.floor();
    let yf = y.floor();
    let (xi, yi) = (xf as i32, yf as i32);
    let (fx, fy) = (x - xf, y - yf);
    let dot = |ix: i32, iy: i32, dx: f32, dy: f32| {
        let g = GRAD[(hash(seed, ix, iy) >> 28) as usize];
        g.0 * dx + g.1 * dy
    };
    let a = dot(xi, yi, fx, fy);
    let b = dot(xi + 1, yi, fx - 1.0, fy);
    let c = dot(xi, yi + 1, fx, fy - 1.0);
    let d = dot(xi + 1, yi + 1, fx - 1.0, fy - 1.0);
    let (u, v) = (fade(fx), fade(fy));
    let top = a + (b - a) * u;
    let bot = c + (d - c) * u;
    (top + (bot - top) * v) * std::f32::consts::SQRT_2
}

/// Each octave is rotated (about 37 degrees) so lattice axes of different
/// octaves never line up; otherwise ridges favour the grid directions.
const ROT: (f32, f32) = (0.798_635_5, 0.601_815);

/// Fractal Brownian motion, normalised to [-1, 1].
pub fn fbm(seed: u32, mut x: f32, mut y: f32, octaves: u32) -> f32 {
    let (mut amp, mut sum, mut norm) = (1.0f32, 0.0f32, 0.0f32);
    for o in 0..octaves {
        sum += amp * gnoise(seed.wrapping_add(o.wrapping_mul(1013)), x, y);
        norm += amp;
        amp *= 0.5;
        let nx = (x * ROT.0 - y * ROT.1) * 2.0;
        y = (x * ROT.1 + y * ROT.0) * 2.0;
        x = nx;
    }
    sum / norm
}

/// Ridged multifractal (after Musgrave), normalised to [0, 1]. Each octave is
/// 1-|noise| squared, giving sharp crests, and is weighted by the octave
/// below it, so detail piles up on ridges and valleys stay smooth.
pub fn ridged(seed: u32, mut x: f32, mut y: f32, octaves: u32) -> f32 {
    let (mut amp, mut sum, mut norm, mut weight) = (1.0f32, 0.0f32, 0.0f32, 1.0f32);
    for o in 0..octaves {
        let n = 1.0 - gnoise(seed.wrapping_add(o.wrapping_mul(7919)), x, y).abs();
        let s = n * n;
        sum += s * amp * weight;
        norm += amp;
        weight = (s * 2.0).clamp(0.0, 1.0);
        amp *= 0.5;
        let nx = (x * ROT.0 - y * ROT.1) * 2.0;
        y = (x * ROT.1 + y * ROT.0) * 2.0;
        x = nx;
    }
    sum / norm
}
