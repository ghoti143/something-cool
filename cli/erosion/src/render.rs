//! Stage 4: cartography. Turns heights and hydrology into a shaded-relief
//! map: hypsometric tints, multi-directional hillshading with a cheap
//! ambient-occlusion term, rivers drawn as smooth tapering strokes, lakes,
//! bathymetry, contours, and a title block.

use crate::font;
use crate::hydro::Hydro;
use crate::util::{mix3, par_chunks, smoothstep, Grid};

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Style {
    Atlas,
    Night,
    Engraving,
}

type Rgb = [f32; 3];
type Stops = &'static [(f32, [u8; 3])];

pub struct Palette {
    pub land: Stops,
    pub sea: Stops,
    pub paper: Rgb,
    pub ink: Rgb,
    pub river: Rgb,
    pub lake: Rgb,
    pub shadow: Rgb,
    pub light: Rgb,
    pub contour: Rgb,
    pub coast: Rgb,
}

const ATLAS_LAND: Stops = &[
    (0.00, [158, 190, 148]),
    (0.06, [178, 203, 156]),
    (0.16, [208, 219, 168]),
    (0.28, [233, 226, 180]),
    (0.42, [224, 200, 152]),
    (0.56, [203, 170, 128]),
    (0.70, [180, 150, 124]),
    (0.82, [186, 172, 160]),
    (0.92, [226, 222, 216]),
    (1.00, [252, 252, 250]),
];
const ATLAS_SEA: Stops = &[
    (0.00, [201, 229, 232]),
    (0.12, [170, 212, 226]),
    (0.35, [128, 184, 213]),
    (0.65, [86, 143, 190]),
    (1.00, [52, 96, 152]),
];
const NIGHT_LAND: Stops = &[
    (0.00, [22, 38, 52]),
    (0.12, [26, 48, 62]),
    (0.30, [36, 62, 74]),
    (0.50, [58, 78, 84]),
    (0.70, [96, 98, 96]),
    (0.86, [150, 136, 118]),
    (1.00, [232, 214, 180]),
];
const NIGHT_SEA: Stops = &[
    (0.00, [14, 30, 46]),
    (0.20, [10, 22, 38]),
    (0.60, [6, 13, 26]),
    (1.00, [3, 7, 16]),
];
const PAPER_LAND: Stops = &[(0.0, [236, 226, 203]), (1.0, [240, 232, 212])];
const PAPER_SEA: Stops = &[(0.0, [231, 223, 201]), (1.0, [226, 218, 196])];

pub fn palette(style: Style) -> Palette {
    match style {
        Style::Atlas => Palette {
            land: ATLAS_LAND,
            sea: ATLAS_SEA,
            paper: [244.0, 239.0, 226.0],
            ink: [58.0, 52.0, 48.0],
            river: [58.0, 112.0, 168.0],
            lake: [150.0, 198.0, 222.0],
            shadow: [52.0, 54.0, 92.0],
            light: [255.0, 250.0, 226.0],
            contour: [122.0, 88.0, 58.0],
            coast: [50.0, 92.0, 132.0],
        },
        Style::Night => Palette {
            land: NIGHT_LAND,
            sea: NIGHT_SEA,
            paper: [8.0, 11.0, 18.0],
            ink: [176.0, 190.0, 200.0],
            river: [110.0, 226.0, 255.0],
            lake: [36.0, 110.0, 150.0],
            shadow: [2.0, 4.0, 12.0],
            light: [178.0, 214.0, 236.0],
            contour: [92.0, 170.0, 168.0],
            coast: [96.0, 200.0, 220.0],
        },
        Style::Engraving => Palette {
            land: PAPER_LAND,
            sea: PAPER_SEA,
            paper: [238.0, 229.0, 207.0],
            ink: [44.0, 34.0, 28.0],
            river: [44.0, 34.0, 28.0],
            lake: [226.0, 218.0, 196.0],
            shadow: [44.0, 34.0, 28.0],
            light: [246.0, 240.0, 222.0],
            contour: [44.0, 34.0, 28.0],
            coast: [44.0, 34.0, 28.0],
        },
    }
}

fn ramp(stops: Stops, t: f32) -> Rgb {
    let t = t.clamp(0.0, 1.0);
    for win in stops.windows(2) {
        let (a, b) = (win[0], win[1]);
        if t <= b.0 {
            let f = (t - a.0) / (b.0 - a.0);
            return [
                a.1[0] as f32 + (b.1[0] as f32 - a.1[0] as f32) * f,
                a.1[1] as f32 + (b.1[1] as f32 - a.1[1] as f32) * f,
                a.1[2] as f32 + (b.1[2] as f32 - a.1[2] as f32) * f,
            ];
        }
    }
    let l = stops[stops.len() - 1].1;
    [l[0] as f32, l[1] as f32, l[2] as f32]
}

pub struct MapOpts {
    pub w: usize,
    pub h: usize,
    pub style: Style,
    pub contours: bool,
    pub rivers: bool,
    /// Hillshade strength: 1 for a map, lower when a 3D view will light it.
    pub relief: f32,
    pub threads: usize,
}

pub struct Layer {
    pub w: usize,
    pub h: usize,
    pub px: Vec<Rgb>,
}

/// Separable box blur, repeated: three passes approximate a Gaussian.
fn blur(src: &[f32], w: usize, h: usize, radius: usize, passes: usize, threads: usize) -> Vec<f32> {
    let mut a = src.to_vec();
    if radius == 0 {
        return a;
    }
    let mut b = vec![0.0f32; w * h];
    let r = radius as i32;
    let inv = 1.0 / (2 * radius + 1) as f32;
    for _ in 0..passes {
        {
            let a = &a;
            par_chunks(&mut b, w, threads, |y, row| {
                let line = &a[y * w..(y + 1) * w];
                let at = |x: i32| line[x.clamp(0, w as i32 - 1) as usize];
                let mut acc = 0.0;
                for x in -r..=r {
                    acc += at(x);
                }
                for x in 0..w as i32 {
                    row[x as usize] = acc * inv;
                    acc += at(x + r + 1) - at(x - r);
                }
            });
        }
        // Vertical pass: running sums per column, walked row by row so
        // memory access stays sequential.
        let mut acc = vec![0.0f32; w];
        let rowat = |y: i32| (y.clamp(0, h as i32 - 1) as usize) * w;
        for y in -r..=r {
            let o = rowat(y);
            for x in 0..w {
                acc[x] += b[o + x];
            }
        }
        for y in 0..h as i32 {
            let o = y as usize * w;
            let (oa, os) = (rowat(y + r + 1), rowat(y - r));
            for x in 0..w {
                a[o + x] = acc[x] * inv;
                acc[x] += b[oa + x] - b[os + x];
            }
        }
    }
    a
}

/// Rivers as anti-aliased strokes. D8 flow paths are staircases, so river
/// nodes are first relaxed toward the midpoint of their upstream and
/// downstream neighbours; then each link is drawn as a segment whose width
/// grows with drainage area (a stand-in for discharge under uniform rain).
fn river_layer(hy: &Hydro, w: usize, h: usize) -> Vec<f32> {
    let g = &hy.terrain;
    let (gw, gh) = (g.w, g.h);
    let n = gw * gh;
    let fl = &hy.flow;
    let thr = 0.0010 * (gh * gh) as f32;
    let is_river =
        |i: usize| fl.area[i] >= thr && g.d[i] >= hy.sea && hy.lake.d[i] <= 0.0;
    let cells: Vec<u32> = (0..n).filter(|&i| is_river(i)).map(|i| i as u32).collect();
    const NONE: u32 = u32::MAX;
    let mut up = vec![NONE; n];
    for &iu in &cells {
        let i = iu as usize;
        let r = fl.recv[i] as usize;
        if r != i && (up[r] == NONE || fl.area[i] > fl.area[up[r] as usize]) {
            up[r] = iu;
        }
    }
    let mut pos: Vec<[f32; 2]> =
        (0..n).map(|i| [(i % gw) as f32 + 0.5, (i / gw) as f32 + 0.5]).collect();
    for _ in 0..8 {
        let old = pos.clone();
        for &iu in &cells {
            let i = iu as usize;
            let r = fl.recv[i] as usize;
            if up[i] == NONE || r == i {
                continue;
            }
            let (a, b) = (old[up[i] as usize], old[r]);
            pos[i] = [
                0.25 * a[0] + 0.5 * old[i][0] + 0.25 * b[0],
                0.25 * a[1] + 0.5 * old[i][1] + 0.25 * b[1],
            ];
        }
    }
    let (sx, sy) = (w as f32 / gw as f32, h as f32 / gh as f32);
    let unit = h as f32 / 1350.0;
    let radius = |i: usize| (0.5 * unit * (fl.area[i] / thr).powf(0.36)).min(4.5 * unit);
    let mut buf = vec![0.0f32; w * h];
    for &iu in &cells {
        let i = iu as usize;
        let r = fl.recv[i] as usize;
        if r == i {
            continue;
        }
        let (x0, y0) = (pos[i][0] * sx, pos[i][1] * sy);
        let (x1, y1) = (pos[r][0] * sx, pos[r][1] * sy);
        let r0 = radius(i);
        let r1 = if is_river(r) { radius(r) } else { r0 };
        let rm = r0.max(r1) + 1.5;
        let (bx0, bx1) = ((x0.min(x1) - rm).floor().max(0.0) as usize, (x0.max(x1) + rm).ceil());
        let (by0, by1) = ((y0.min(y1) - rm).floor().max(0.0) as usize, (y0.max(y1) + rm).ceil());
        let (dx, dy) = (x1 - x0, y1 - y0);
        let l2 = (dx * dx + dy * dy).max(1e-9);
        for py in by0..(by1 as usize).min(h) {
            for px in bx0..(bx1 as usize).min(w) {
                let (qx, qy) = (px as f32 + 0.5 - x0, py as f32 + 0.5 - y0);
                let t = ((qx * dx + qy * dy) / l2).clamp(0.0, 1.0);
                let d = ((qx - t * dx).powi(2) + (qy - t * dy).powi(2)).sqrt();
                let rr = r0 + (r1 - r0) * t;
                // Rivers thinner than a pixel fade out instead of aliasing.
                let (rad, alpha) = if rr < 0.55 { (0.55, rr / 0.55) } else { (rr, 1.0) };
                let c = (rad + 0.5 - d).clamp(0.0, 1.0) * alpha;
                let o = &mut buf[py * w + px];
                if c > *o {
                    *o = c;
                }
            }
        }
    }
    buf
}

/// Distance in pixels from each sea pixel to the nearest land (two-pass
/// chamfer transform). Drives the coastal glow and engraved waterlines.
fn coast_distance(hz: &[f32], w: usize, h: usize, sea: f32) -> Vec<f32> {
    const D: f32 = std::f32::consts::SQRT_2;
    let mut d: Vec<f32> = hz.iter().map(|&z| if z >= sea { 0.0 } else { 1e9 }).collect();
    for y in 0..h {
        for x in 0..w {
            let i = y * w + x;
            let mut v = d[i];
            if x > 0 {
                v = v.min(d[i - 1] + 1.0);
            }
            if y > 0 {
                v = v.min(d[i - w] + 1.0);
                if x > 0 {
                    v = v.min(d[i - w - 1] + D);
                }
                if x + 1 < w {
                    v = v.min(d[i - w + 1] + D);
                }
            }
            d[i] = v;
        }
    }
    for y in (0..h).rev() {
        for x in (0..w).rev() {
            let i = y * w + x;
            let mut v = d[i];
            if x + 1 < w {
                v = v.min(d[i + 1] + 1.0);
            }
            if y + 1 < h {
                v = v.min(d[i + w] + 1.0);
                if x + 1 < w {
                    v = v.min(d[i + w + 1] + D);
                }
                if x > 0 {
                    v = v.min(d[i + w - 1] + D);
                }
            }
            d[i] = v;
        }
    }
    d
}

/// Coverage of a periodic line pattern (period 1, ink fraction `duty`)
/// averaged over a pixel footprint `pw` wide in phase units. Exact box
/// filtering: lines stay crisp when wide and melt to an even grey when they
/// would be finer than a pixel, with no moire.
#[inline]
fn line_coverage(phase: f32, pw: f32, duty: f32) -> f32 {
    let integ = |t: f32| {
        let f = t.floor();
        f * duty + (t - f).min(duty)
    };
    let pw = pw.max(1e-4);
    ((integ(phase + 0.5 * pw) - integ(phase - 0.5 * pw)) / pw).clamp(0.0, 1.0)
}

/// Render the map itself (no frame) at w x h pixels.
pub fn render_map(hy: &Hydro, o: &MapOpts) -> Layer {
    let (w, h) = (o.w, o.h);
    let th = o.threads;
    let sea = hy.sea;
    let (gw, gh) = (hy.surf.w, hy.surf.h);
    let hz = hy.surf.resample(w, h, true, th).d;
    let ld = hy.lake.resample(w, h, false, th).d;

    // Ambient occlusion, cheaply: how far a point sits below the average of
    // its surroundings at two scales. Valleys darken, crests lift.
    let clamped: Vec<f32> = hy.surf.d.iter().map(|&v| v.max(sea)).collect();
    let b1 = blur(&clamped, gw, gh, (gh / 150).max(1), 3, th);
    let b2 = blur(&clamped, gw, gh, (gh / 45).max(2), 3, th);
    let mut ao = Grid::new(gw, gh);
    for i in 0..gw * gh {
        ao.d[i] = 0.6 * (b1[i] - clamped[i]) / 0.035 + 0.4 * (b2[i] - clamped[i]) / 0.10;
    }
    drop((b1, b2));

    let rivers = if o.rivers { river_layer(hy, w, h) } else { vec![0.0; w * h] };
    let glow = if o.style == Style::Night && o.rivers {
        blur(&rivers, w, h, (h / 300).max(1), 2, th)
    } else {
        Vec::new()
    };
    let cd = coast_distance(&hz, w, h, sea);
    let pal = palette(o.style);
    let range = (hy.hmax - sea).max(1e-6);
    let unit = h as f32 / 1350.0;
    let ve = 0.30; // vertical exaggeration for shading
    let style = o.style;

    // Light directions (pointing at the light): NW main, W and N fill.
    let l_nw = [-0.5f32, -0.5, 0.707_106_8];
    let l_w = [-0.707_106_8f32, 0.0, 0.707_106_8];
    let l_n = [0.0f32, -0.707_106_8, 0.707_106_8];

    let mut px = vec![[0.0f32; 3]; w * h];
    let (hz, ld, cd, rivers, glow, ao, pal) = (&hz, &ld, &cd, &rivers, &glow, &ao, &pal);
    par_chunks(&mut px, w, th, |y, row| {
        let ym = y.saturating_sub(1);
        let yp = (y + 1).min(h - 1);
        let v = (y as f32 + 0.5) * gh as f32 / h as f32 - 0.5;
        for (x, out) in row.iter_mut().enumerate() {
            let xm = x.saturating_sub(1);
            let xp = (x + 1).min(w - 1);
            let i = y * w + x;
            let z = hz[i];
            // Gradient in height per pixel, then as world slope.
            let gx = (hz[y * w + xp] - hz[y * w + xm]) / (xp - xm).max(1) as f32;
            let gy = (hz[yp * w + x] - hz[ym * w + x]) / (yp - ym).max(1) as f32;
            let gpx = (gx * gx + gy * gy).sqrt();
            let (sxw, syw) = (gx * h as f32 * ve, gy * h as f32 * ve);
            let inv = 1.0 / (sxw * sxw + syw * syw + 1.0).sqrt();
            let nrm = [-sxw * inv, -syw * inv, inv];
            let dot = |l: [f32; 3]| (nrm[0] * l[0] + nrm[1] * l[1] + nrm[2] * l[2]).max(0.0);
            let s = 0.62 * dot(l_nw) + 0.19 * dot(l_w) + 0.19 * dot(l_n);
            let rel = s / 0.707_106_8 - 1.0;
            let sh = (-rel).clamp(0.0, 1.0);
            let hl = (rel / 0.414).clamp(0.0, 1.0);
            let u = (x as f32 + 0.5) * gw as f32 / w as f32 - 0.5;
            let aov = ao.sample(u, v);
            let e = ((z - sea) / range).clamp(0.0, 1.0);
            let slope = gpx * h as f32;

            // Fraction of this pixel that is land: a one-pixel ramp across
            // the shoreline, from the height and its gradient.
            let land_cov = if gpx > 1e-9 {
                (0.5 + (z - sea) / gpx).clamp(0.0, 1.0)
            } else if z >= sea {
                1.0
            } else {
                0.0
            };
            // Lake coverage and shoreline from the 3x3 neighbourhood: the
            // share of wet pixels gives a soft edge, and "about half wet"
            // marks the shore for a thin outline.
            let mut wet = 0.0;
            for yy in [ym, y, yp] {
                for xx in [xm, x, xp] {
                    if ld[yy * w + xx] > 0.0 {
                        wet += 1.0 / 9.0;
                    }
                }
            }
            let lake_cov = smoothstep(0.2, 0.8, wet);
            let lake_edge = (1.0 - (wet - 0.5).abs() * 2.6).clamp(0.0, 1.0);

            let mut c: Rgb;
            match style {
                Style::Atlas | Style::Night => {
                    let night = style == Style::Night;
                    // ---- land
                    let mut land = ramp(pal.land, e.powf(0.85));
                    if !night {
                        // Bare rock on steep ground, kept subtle.
                        let rock = smoothstep(2.5, 7.0, slope) * smoothstep(0.25, 0.6, e) * 0.35;
                        land = mix3(land, [150.0, 138.0, 128.0], rock);
                    }
                    let k = o.relief * (0.72 + 0.28 * e);
                    land = mix3(land, pal.shadow, (sh.powf(0.9) * 0.52 * k).min(0.9));
                    land = mix3(land, pal.light, hl * if night { 0.30 } else { 0.42 } * k);
                    let occ = aov.clamp(-0.6, 1.0);
                    let f = 1.0 - o.relief * if occ > 0.0 { 0.30 * occ } else { 0.12 * occ };
                    land = [land[0] * f, land[1] * f, land[2] * f];
                    if o.contours {
                        let lv = e * 20.0;
                        let pw = gpx / range * 20.0; // levels per pixel
                        if pw > 1e-6 && pw < 0.7 {
                            let d = (lv - lv.round()).abs() / pw; // pixels to nearest line
                            let index = (lv.round() as i32) % 5 == 0;
                            let half = if index { 0.85 } else { 0.5 } * unit.max(0.6);
                            let a = (half + 0.5 - d).clamp(0.0, 1.0)
                                * smoothstep(0.7, 0.35, pw)
                                * if night { 0.42 } else { 0.30 }
                                * if index { 1.25 } else { 1.0 };
                            land = mix3(land, pal.contour, a.min(1.0));
                        }
                    }
                    // ---- sea
                    let depth = (sea - z).max(0.0);
                    let mut water = ramp(pal.sea, 1.0 - (-depth * 6.0).exp());
                    let ks = 0.30 * o.relief;
                    water = mix3(water, pal.shadow, sh * ks);
                    water = mix3(water, pal.light, hl * ks * 0.6);
                    // A pale band hugging the shore, like the shallow-water
                    // tint on printed charts.
                    let dpx = cd[i] / unit;
                    let band = (-dpx / 9.0).exp() * if night { 0.22 } else { 0.38 };
                    let bandc = if night { pal.coast } else { [226.0, 242.0, 240.0] };
                    water = mix3(water, bandc, band);
                    if o.contours {
                        let lv = depth * 22.0;
                        let pw = gpx * 22.0;
                        if pw > 1e-6 && pw < 0.6 && depth > 0.01 {
                            let d = (lv - lv.round()).abs() / pw;
                            let a = (1.0 - d).clamp(0.0, 1.0) * smoothstep(0.6, 0.3, pw);
                            water = mix3(water, pal.coast, a * if night { 0.20 } else { 0.14 });
                        }
                    }
                    c = mix3(water, land, land_cov);
                    // Coastline: a thin dark stroke where coverage is partial.
                    if gpx > 1e-9 {
                        let d = ((z - sea) / gpx).abs();
                        let a = (1.1 * unit.max(0.7) - d).clamp(0.0, 1.0);
                        c = mix3(c, pal.coast, a * if night { 0.85 } else { 0.55 });
                    }
                    // ---- lakes and rivers
                    if lake_cov > 0.0 {
                        let lk = mix3(pal.lake, pal.coast, (ld[i] * 30.0).min(1.0) * 0.18);
                        c = mix3(c, lk, lake_cov);
                        c = mix3(c, pal.coast, lake_edge * 0.45);
                    }
                    let rv = rivers[i] * land_cov * (1.0 - lake_cov);
                    if night {
                        let gl = glow[i] * land_cov;
                        c = [
                            c[0] + pal.river[0] * gl * 0.55,
                            c[1] + pal.river[1] * gl * 0.55,
                            c[2] + pal.river[2] * gl * 0.55,
                        ];
                        c = mix3(c, pal.river, rv * 0.9);
                    } else {
                        c = mix3(c, pal.river, rv * 0.88);
                    }
                }
                Style::Engraving => {
                    // Relief from line weight alone, as on engraved plates:
                    // horizontal rules, pushed up the sheet in proportion
                    // to elevation so they bend over the mountains, and
                    // swelling where the slope faces away from the light.
                    let dark = (0.16 + 0.72 * sh - 0.12 * hl + 0.20 * aov.clamp(0.0, 1.0))
                        .clamp(0.05, 0.9)
                        * o.relief.min(1.0);
                    let (period, lift) = (4.6f32, 60.0f32);
                    let phase = y as f32 / (period * unit) - lift * e / period;
                    let dpx_ = -lift * gx / range / period;
                    let dpy_ = 1.0 / (period * unit) - lift * gy / range / period;
                    let pw = (dpx_ * dpx_ + dpy_ * dpy_).sqrt();
                    let ink = line_coverage(phase, pw, dark);
                    let land = mix3(ramp(pal.land, e), pal.ink, ink * 0.88);
                    // Sea: waterlines parallel to the coast, thinning out.
                    let dpx = cd[i] / unit;
                    let ph = (dpx / 2.4).max(0.0).powf(0.62);
                    let dph = 0.62 * ph / dpx.max(0.5) / unit;
                    let fade = (-ph / 3.2).exp();
                    let wl = line_coverage(ph + 0.5, dph, 0.34) * fade;
                    let water = mix3(ramp(pal.sea, (dpx / 300.0).min(1.0)), pal.ink, wl * 0.75);
                    c = mix3(water, land, land_cov);
                    if gpx > 1e-9 {
                        let d = ((z - sea) / gpx).abs();
                        c = mix3(c, pal.ink, (1.2 * unit.max(0.7) - d).clamp(0.0, 1.0) * 0.9);
                    }
                    if lake_cov > 0.0 {
                        // Lakes: fine horizontal ruling.
                        let rule = line_coverage(y as f32 / (5.0 * unit.max(0.6)), 1.0 / (5.0 * unit.max(0.6)), 0.28);
                        c = mix3(c, mix3(pal.lake, pal.ink, rule * 0.6), lake_cov);
                        c = mix3(c, pal.ink, lake_edge * 0.8);
                    }
                    c = mix3(c, pal.ink, rivers[i] * land_cov * (1.0 - lake_cov) * 0.92);
                }
            }
            *out = c;
        }
    });
    Layer { w, h, px }
}

/// Where the map panels sit on the sheet.
pub struct Layout {
    pub margin: usize,
    pub bottom: usize,
    pub gap: usize,
    pub pw: usize,
    pub ph: usize,
}

pub fn layout(w: usize, h: usize, panels: usize, frame: bool) -> Layout {
    if !frame {
        let gap = if panels > 1 { (h / 200).max(2) } else { 0 };
        return Layout { margin: 0, bottom: 0, gap, pw: (w - gap * (panels - 1)) / panels, ph: h };
    }
    let margin = (h as f32 * 0.032).round() as usize;
    let bottom = (h as f32 * 0.082).round() as usize;
    let gap = margin;
    Layout {
        margin,
        bottom,
        gap,
        pw: (w - 2 * margin - gap * (panels - 1)) / panels,
        ph: h - margin - bottom,
    }
}

fn to_u8(c: Rgb) -> [u8; 3] {
    [
        c[0].round().clamp(0.0, 255.0) as u8,
        c[1].round().clamp(0.0, 255.0) as u8,
        c[2].round().clamp(0.0, 255.0) as u8,
    ]
}

fn rect(img: &mut [u8], iw: usize, x0: usize, y0: usize, x1: usize, y1: usize, c: [u8; 3]) {
    for y in y0..y1 {
        for x in x0..x1 {
            let o = (y * iw + x) * 3;
            img[o..o + 3].copy_from_slice(&c);
        }
    }
}

pub struct Sheet<'a> {
    pub w: usize,
    pub h: usize,
    pub style: Style,
    pub frame: bool,
    pub title: &'a str,
    pub subtitle: &'a str,
    /// Highest elevation in nominal metres, for the legend.
    pub top_m: u32,
    /// Nominal kilometres spanned by the panel height, for the scale bar.
    pub km: f32,
}

/// Lay the panels out on a sheet with margins, neatlines, labels, a scale
/// bar and an elevation key. Returns 8-bit RGB.
pub fn compose(sheet: &Sheet, panels: &[(&Layer, &str)]) -> Vec<u8> {
    let (w, h) = (sheet.w, sheet.h);
    let pal = palette(sheet.style);
    let lay = layout(w, h, panels.len(), sheet.frame);
    let paper = to_u8(pal.paper);
    let ink = to_u8(pal.ink);
    let mut img = vec![0u8; w * h * 3];
    for p in img.chunks_mut(3) {
        p.copy_from_slice(&paper);
    }
    for (k, (layer, _)) in panels.iter().enumerate() {
        let x0 = lay.margin + k * (lay.pw + lay.gap);
        let y0 = lay.margin;
        for y in 0..layer.h.min(lay.ph) {
            for x in 0..layer.w.min(lay.pw) {
                let o = ((y0 + y) * w + x0 + x) * 3;
                img[o..o + 3].copy_from_slice(&to_u8(layer.px[y * layer.w + x]));
            }
        }
        if sheet.frame {
            // Neatline: a fine rule tight on the map and a second one a few
            // pixels out, the classic double border.
            let t = (h / 900).max(1);
            let off = (h / 220).max(3);
            let (x1, y1) = (x0 + lay.pw, y0 + lay.ph);
            for (d, tt) in [(0usize, t), (off, t)] {
                rect(&mut img, w, x0 - d - tt, y0 - d - tt, x1 + d + tt, y0 - d, ink);
                rect(&mut img, w, x0 - d - tt, y1 + d, x1 + d + tt, y1 + d + tt, ink);
                rect(&mut img, w, x0 - d - tt, y0 - d, x0 - d, y1 + d, ink);
                rect(&mut img, w, x1 + d, y0 - d, x1 + d + tt, y1 + d, ink);
            }
        }
    }
    if !sheet.frame {
        return img;
    }

    let s_big = (h / 420).max(1);
    let s_small = (h / 640).max(1);
    let strip_y = lay.margin + lay.ph;
    let mid = strip_y + lay.bottom / 2 + (h / 300);
    let big_h = 7 * s_big;
    let small_h = 7 * s_small;
    if panels.len() == 1 {
        let ty = mid - (big_h + small_h + 3 * s_small) / 2;
        font::draw_text(&mut img, w, h, lay.margin as i32, ty as i32, sheet.title, s_big, 3, ink, 0.95);
        font::draw_text(
            &mut img,
            w,
            h,
            lay.margin as i32,
            (ty + big_h + 3 * s_small) as i32,
            sheet.subtitle,
            s_small,
            2,
            ink,
            0.7,
        );
    } else {
        for (k, (_, label)) in panels.iter().enumerate() {
            let x0 = lay.margin + k * (lay.pw + lay.gap);
            font::draw_text(&mut img, w, h, x0 as i32, (mid - big_h / 2) as i32, label, s_big, 3, ink, 0.95);
        }
    }

    // Right side of the strip: elevation key, then scale bar to its left.
    let right = w - lay.margin;
    let key_w = (w as f32 * 0.16) as usize;
    let key_h = (h / 110).max(4);
    let key_x = right - key_w;
    let key_y = mid - key_h - s_small;
    let mut cursor = right;
    if sheet.style != Style::Engraving && panels.len() == 1 {
        let sea_w = key_w / 4;
        for x in 0..key_w {
            let c = if x < sea_w {
                ramp(pal.sea, 1.0 - x as f32 / sea_w as f32)
            } else {
                ramp(pal.land, ((x - sea_w) as f32 / (key_w - sea_w) as f32).powf(0.85))
            };
            rect(&mut img, w, key_x + x, key_y, key_x + x + 1, key_y + key_h, to_u8(c));
        }
        let t = (h / 900).max(1);
        rect(&mut img, w, key_x, key_y - t, right, key_y, ink);
        rect(&mut img, w, key_x, key_y + key_h, right, key_y + key_h + t, ink);
        rect(&mut img, w, key_x - t, key_y - t, key_x, key_y + key_h + t, ink);
        rect(&mut img, w, right, key_y - t, right + t, key_y + key_h + t, ink);
        let ly = (key_y + key_h + 3 * s_small) as i32;
        let zero_x = key_x + sea_w;
        rect(&mut img, w, zero_x, key_y, zero_x + t, key_y + key_h + 2 * s_small, ink);
        font::draw_text(&mut img, w, h, zero_x as i32 - (2 * s_small) as i32, ly, "0", s_small, 2, ink, 0.8);
        let top = format!("{} M", sheet.top_m);
        let tw = font::text_width(&top, s_small, 2);
        font::draw_text(&mut img, w, h, (right - tw) as i32, ly, &top, s_small, 2, ink, 0.8);
        font::draw_text(&mut img, w, h, key_x as i32, ly, "SEA", s_small, 2, ink, 0.8);
        cursor = key_x - lay.margin;
    }

    // Scale bar: four alternating segments.
    let seg_km = {
        // Pick a round segment length so the bar is roughly 12% of the width.
        let want = sheet.km * (w as f32 * 0.12) / lay.ph as f32 / 4.0;
        [1.0f32, 2.0, 5.0, 10.0, 20.0, 25.0, 50.0, 100.0]
            .iter()
            .cloned()
            .min_by(|a, b| (a - want).abs().partial_cmp(&(b - want).abs()).unwrap())
            .unwrap()
    };
    let seg_px = (seg_km / sheet.km * lay.ph as f32).round() as usize;
    let bar_w = seg_px * 4;
    if panels.len() == 1 && cursor > bar_w + lay.margin {
        let bx = cursor - bar_w;
        let bh = (h / 220).max(3);
        let by = key_y + key_h - bh;
        let t = (h / 900).max(1);
        for s in 0..4 {
            if s % 2 == 0 {
                rect(&mut img, w, bx + s * seg_px, by, bx + (s + 1) * seg_px, by + bh, ink);
            }
        }
        rect(&mut img, w, bx, by - t, bx + bar_w, by, ink);
        rect(&mut img, w, bx, by + bh, bx + bar_w, by + bh + t, ink);
        rect(&mut img, w, bx - t, by - t, bx, by + bh + t, ink);
        rect(&mut img, w, bx + bar_w, by - t, bx + bar_w + t, by + bh + t, ink);
        let ly = (key_y + key_h + 3 * s_small) as i32;
        font::draw_text(&mut img, w, h, bx as i32 - (2 * s_small) as i32, ly, "0", s_small, 2, ink, 0.8);
        let lab = format!("{} KM", (seg_km * 4.0) as u32);
        let tw = font::text_width(&lab, s_small, 2);
        font::draw_text(&mut img, w, h, (bx + bar_w - tw / 2) as i32, ly, &lab, s_small, 2, ink, 0.8);
    }
    img
}
