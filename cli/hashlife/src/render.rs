//! Turning a region of the universe into pixels.
//!
//! Zoom is a power of two.  At zoom z >= 0 one pixel covers a 2^z x 2^z block
//! of cells, which is exactly one quadtree node of level z, so drawing never
//! descends below that level: a picture of a region 2^60 cells wide costs
//! about as much as one of 2^10 cells.  A pixel's brightness comes from the
//! node's population on a log scale, so a lone glider in a block of a
//! trillion cells still shows.  At negative zoom each cell is a 2^-z square.

use crate::hashlife::{Bounds, NodeId, Universe, MAX_LEVEL};

/// Most zoomed-in and zoomed-out levels the renderer accepts.
pub const MIN_ZOOM: i32 = -6;
pub const MAX_ZOOM: i32 = MAX_LEVEL as i32;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct View {
    /// Cell at the centre of the picture.
    pub cx: i128,
    pub cy: i128,
    /// One pixel is 2^zoom cells across (negative: 2^-zoom pixels per cell).
    pub zoom: i32,
}

impl View {
    /// The tightest power-of-two zoom that shows the whole bounding box in a
    /// `w` x `h` pixel picture, with a small margin.
    pub fn fit(bounds: Option<Bounds>, w: usize, h: usize, min_zoom: i32) -> View {
        let b = match bounds {
            Some(b) => b,
            None => return View { cx: 0, cy: 0, zoom: 0 },
        };
        let mut zoom = min_zoom;
        while zoom < MAX_ZOOM && (cells_to_pixels(b.width(), zoom) > w as u128 * 15 / 16 || cells_to_pixels(b.height(), zoom) > h as u128 * 15 / 16) {
            zoom += 1;
        }
        View { cx: b.x0 + (b.width() / 2) as i128, cy: b.y0 + (b.height() / 2) as i128, zoom }
    }

    /// Cells per pixel as a float (for captions).
    pub fn cells_per_pixel(&self) -> f64 {
        2f64.powi(self.zoom)
    }
}

fn cells_to_pixels(cells: u128, zoom: i32) -> u128 {
    if zoom >= 0 {
        (cells >> zoom) + 1
    } else {
        cells.saturating_mul(1 << -zoom)
    }
}

/// Brightness in (0, 1] for every pixel that contains a live cell, 0 for
/// empty pixels.  Row-major, `w * h` values.
pub fn raster(u: &mut Universe, view: View, w: usize, h: usize) -> Vec<f32> {
    let mut out = vec![0f32; w * h];
    if w == 0 || h == 0 {
        return out;
    }
    let zoom = view.zoom.clamp(MIN_ZOOM, MAX_ZOOM);
    let mut r = Raster { out: &mut out, w: w as i128, h: h as i128, zoom, px0: 0, py0: 0, ln_cap: 1.0 };
    if zoom >= 0 {
        // Snap to the 2^zoom grid so each pixel is exactly one node.
        r.px0 = (view.cx >> zoom) - r.w / 2;
        r.py0 = (view.cy >> zoom) - r.h / 2;
        r.ln_cap = (2.0 * zoom as f64 * std::f64::consts::LN_2).max(1e-9);
    } else {
        let s = 1i128 << -zoom;
        r.px0 = view.cx * s - r.w / 2;
        r.py0 = view.cy * s - r.h / 2;
    }
    let (root, origin) = (u.root(), u.origin());
    r.draw(u, root, origin, origin);
    out
}

struct Raster<'a> {
    out: &'a mut [f32],
    w: i128,
    h: i128,
    zoom: i32,
    /// Picture origin, in pixels, in the global pixel grid.
    px0: i128,
    py0: i128,
    /// ln(cells per pixel), the population that maps to full brightness.
    ln_cap: f64,
}

impl Raster<'_> {
    fn draw(&mut self, u: &mut Universe, n: NodeId, x: i128, y: i128) {
        let level = u.level(n) as i32;
        if u.is_empty_node(n) {
            return;
        }
        // Node extent in global pixel coordinates [lo, hi).
        let (lx, ly, hx, hy) = if self.zoom >= 0 {
            let size = if level >= self.zoom { 1i128 << (level - self.zoom) } else { 1 };
            ((x >> self.zoom), (y >> self.zoom), (x >> self.zoom) + size, (y >> self.zoom) + size)
        } else {
            let s = 1i128 << -self.zoom;
            (x * s, y * s, (x + (1i128 << level)) * s, (y + (1i128 << level)) * s)
        };
        if hx <= self.px0 || hy <= self.py0 || lx >= self.px0 + self.w || ly >= self.py0 + self.h {
            return;
        }
        if level <= self.zoom.max(0) {
            let value = if self.zoom <= 0 {
                // Individual cells: a warm amber rather than full white.
                0.62
            } else {
                // Log scale: one cell -> 0, every cell alive -> 1.
                (u.population_f64(n).ln() / self.ln_cap).clamp(0.0, 1.0) as f32
            };
            // Keep even a single cell clearly above the background.
            let value = 0.12 + 0.88 * value;
            for py in ly.max(self.py0)..hy.min(self.py0 + self.h) {
                for px in lx.max(self.px0)..hx.min(self.px0 + self.w) {
                    let i = ((py - self.py0) * self.w + (px - self.px0)) as usize;
                    // A root smaller than a pixel can land on the same pixel
                    // more than once; keep the brightest.
                    self.out[i] = self.out[i].max(value);
                }
            }
            return;
        }
        let half = 1i128 << (level - 1);
        let [a, b, c, d] = u.children(n);
        self.draw(u, a, x, y);
        self.draw(u, b, x + half, y);
        self.draw(u, c, x, y + half);
        self.draw(u, d, x + half, y + half);
    }
}

pub type Rgb = [u8; 3];

/// Background of renders: a very dark blue rather than black.
pub const BACKGROUND: Rgb = [6, 9, 20];

/// "Ember over deep water": sparse regions are blue, then teal, amber and
/// coral, with the densest packing close to white.
pub fn colour(t: f32) -> Rgb {
    if t <= 0.0 {
        return BACKGROUND;
    }
    const STOPS: [(f32, [f32; 3]); 6] = [
        (0.00, [70.0, 124.0, 255.0]),
        (0.22, [44.0, 176.0, 244.0]),
        (0.45, [30.0, 214.0, 190.0]),
        (0.65, [252.0, 200.0, 76.0]),
        (0.85, [255.0, 112.0, 78.0]),
        (1.00, [255.0, 244.0, 228.0]),
    ];
    let t = t.min(1.0);
    for pair in STOPS.windows(2) {
        let ((t0, c0), (t1, c1)) = (pair[0], pair[1]);
        if t <= t1 {
            let f = (t - t0) / (t1 - t0);
            return [
                (c0[0] + (c1[0] - c0[0]) * f) as u8,
                (c0[1] + (c1[1] - c0[1]) * f) as u8,
                (c0[2] + (c1[2] - c0[2]) * f) as u8,
            ];
        }
    }
    [255, 244, 228]
}

/// Render to an RGB buffer.  `scale` enlarges every pixel to a square block,
/// which keeps small pictures crisp.
pub fn render_rgb(u: &mut Universe, view: View, w: usize, h: usize, scale: usize) -> Vec<u8> {
    let (lw, lh) = (w.div_ceil(scale), h.div_ceil(scale));
    let values = raster(u, view, lw, lh);
    let mut rgb = vec![0u8; w * h * 3];
    for y in 0..h {
        for x in 0..w {
            let c = colour(values[(y / scale) * lw + x / scale]);
            rgb[(y * w + x) * 3..(y * w + x) * 3 + 3].copy_from_slice(&c);
        }
    }
    rgb
}
