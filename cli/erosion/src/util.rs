//! Small shared pieces: the height grid, interpolation, and a tiny
//! deterministic thread pool built on `std::thread::scope`.

use std::sync::Mutex;

/// A rectangular grid of f32 values, row-major. Cell (i, j) is a sample at
/// the *centre* of the cell, so resampling between resolutions stays aligned.
#[derive(Clone)]
pub struct Grid {
    pub w: usize,
    pub h: usize,
    pub d: Vec<f32>,
}

impl Grid {
    pub fn new(w: usize, h: usize) -> Grid {
        Grid { w, h, d: vec![0.0; w * h] }
    }

    #[inline]
    pub fn at(&self, x: i32, y: i32) -> f32 {
        let x = x.clamp(0, self.w as i32 - 1) as usize;
        let y = y.clamp(0, self.h as i32 - 1) as usize;
        self.d[y * self.w + x]
    }

    /// Bilinear sample at cell coordinates (integers are cell centres).
    #[inline]
    pub fn sample(&self, u: f32, v: f32) -> f32 {
        let u = u.clamp(0.0, self.w as f32 - 1.0);
        let v = v.clamp(0.0, self.h as f32 - 1.0);
        let x0 = (u as usize).min(self.w - 2);
        let y0 = (v as usize).min(self.h - 2);
        let fx = u - x0 as f32;
        let fy = v - y0 as f32;
        let i = y0 * self.w + x0;
        let a = self.d[i] + (self.d[i + 1] - self.d[i]) * fx;
        let b = self.d[i + self.w] + (self.d[i + self.w + 1] - self.d[i + self.w]) * fx;
        a + (b - a) * fy
    }

    /// Catmull-Rom bicubic sample; keeps ridges crisp when upsampling.
    pub fn sample_cubic(&self, u: f32, v: f32) -> f32 {
        let xf = u.floor();
        let yf = v.floor();
        let fx = u - xf;
        let fy = v - yf;
        let wx = cubic_weights(fx);
        let wy = cubic_weights(fy);
        let (xi, yi) = (xf as i32, yf as i32);
        let mut s = 0.0;
        for (j, wyj) in wy.iter().enumerate() {
            let mut r = 0.0;
            for (i, wxi) in wx.iter().enumerate() {
                r += wxi * self.at(xi + i as i32 - 1, yi + j as i32 - 1);
            }
            s += wyj * r;
        }
        s
    }

    /// Resample to another resolution (same world extent).
    pub fn resample(&self, w: usize, h: usize, cubic: bool, threads: usize) -> Grid {
        if w == self.w && h == self.h {
            return self.clone();
        }
        let mut out = Grid::new(w, h);
        let sx = self.w as f32 / w as f32;
        let sy = self.h as f32 / h as f32;
        par_chunks(&mut out.d, w, threads, |y, row| {
            let v = (y as f32 + 0.5) * sy - 0.5;
            for (x, o) in row.iter_mut().enumerate() {
                let u = (x as f32 + 0.5) * sx - 0.5;
                *o = if cubic { self.sample_cubic(u, v) } else { self.sample(u, v) };
            }
        });
        out
    }
}

#[inline]
fn cubic_weights(t: f32) -> [f32; 4] {
    let t2 = t * t;
    let t3 = t2 * t;
    [
        -0.5 * t3 + t2 - 0.5 * t,
        1.5 * t3 - 2.5 * t2 + 1.0,
        -1.5 * t3 + 2.0 * t2 + 0.5 * t,
        0.5 * t3 - 0.5 * t2,
    ]
}

/// Run `f(chunk_index, chunk)` over fixed-size chunks of `data` on `threads`
/// threads. Every chunk is a pure function of its index, and chunk boundaries
/// do not depend on the thread count, so results are identical for 1 or N
/// threads. Workers pull chunks from a shared iterator (cheap work stealing).
pub fn par_chunks<T: Send, F: Fn(usize, &mut [T]) + Sync>(
    data: &mut [T],
    chunk: usize,
    threads: usize,
    f: F,
) {
    let chunk = chunk.max(1);
    if threads <= 1 || data.len() <= chunk {
        for (i, c) in data.chunks_mut(chunk).enumerate() {
            f(i, c);
        }
        return;
    }
    let it = Mutex::new(data.chunks_mut(chunk).enumerate());
    std::thread::scope(|s| {
        for _ in 0..threads {
            s.spawn(|| loop {
                let next = it.lock().unwrap().next();
                match next {
                    Some((i, c)) => f(i, c),
                    None => break,
                }
            });
        }
    });
}

/// Parallel map over 0..n, results returned in index order.
pub fn par_map<R: Send, F: Fn(usize) -> R + Sync>(n: usize, threads: usize, f: F) -> Vec<R> {
    let mut out: Vec<Option<R>> = (0..n).map(|_| None).collect();
    par_chunks(&mut out, 1, threads, |i, c| c[0] = Some(f(i)));
    out.into_iter().map(|o| o.unwrap()).collect()
}

#[inline]
pub fn smoothstep(a: f32, b: f32, x: f32) -> f32 {
    let t = ((x - a) / (b - a)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

#[inline]
pub fn mix3(a: [f32; 3], b: [f32; 3], t: f32) -> [f32; 3] {
    [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
}

/// SplitMix64: tiny, fast, good enough, and trivially seedable per droplet so
/// that each droplet's path is independent of which thread simulates it.
pub struct Rng(pub u64);

impl Rng {
    #[inline]
    pub fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    /// Uniform in [0, 1).
    #[inline]
    pub fn f32(&mut self) -> f32 {
        (self.next_u64() >> 40) as f32 / (1u64 << 24) as f32
    }
}
