//! The oblique view: a small heightfield ray marcher. Each pixel's ray walks
//! across the terrain until it dips below the surface; the hit is lit by a
//! low sun with soft cast shadows, draped with the map's own colours, and
//! faded into the sky with distance.

use crate::hydro::Hydro;
use crate::noise::{gnoise, hash};
use crate::render::{Layer, Style};
use crate::util::par_chunks;

pub struct ObliqueOpts {
    pub w: usize,
    pub h: usize,
    pub style: Style,
    /// Supersampling per axis (2 = four rays per pixel).
    pub aa: usize,
    pub threads: usize,
}

type V3 = [f32; 3];

#[inline]
fn norm(v: V3) -> V3 {
    let l = (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]).sqrt();
    [v[0] / l, v[1] / l, v[2] / l]
}
#[inline]
fn cross(a: V3, b: V3) -> V3 {
    [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}
#[inline]
fn dot(a: V3, b: V3) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

pub fn render_oblique(hy: &Hydro, tex: &Layer, o: &ObliqueOpts) -> Vec<u8> {
    let g = &hy.surf;
    let (gw, gh) = (g.w as f32, g.h as f32);
    let aspect = gw / gh;
    let sea = hy.sea;
    // Vertical scale: world heights (about 0..1) become this fraction of the
    // map's north-south extent. Exaggerated, as relief models always are.
    let zs = 0.075f32;
    let zmax = (hy.hmax - sea) * zs + 1e-3;
    let cell = 1.0 / gh;
    let night = o.style == Style::Night;

    // Height above sea level at a world position (sea floor outside the map).
    let height = |x: f32, y: f32| -> f32 {
        if x < 0.0 || y < 0.0 || x > aspect || y > 1.0 {
            return -0.03 * zs / 0.075;
        }
        (g.sample(x * gh - 0.5, y * gh - 0.5) - sea) * zs
    };

    // Camera south of the map, looking north and down.
    let eye: V3 = [aspect * 0.5 + 0.06, 1.68, 0.64];
    let target: V3 = [aspect * 0.5, 0.53, 0.0];
    let fwd = norm([target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]]);
    let right = norm(cross(fwd, [0.0, 0.0, 1.0]));
    let upv = cross(right, fwd);
    let tan_half = (17.0f32).to_radians().tan();
    let sun = if night { norm([-0.55, -0.50, 0.42]) } else { norm([-0.62, -0.38, 0.46]) };
    let (sun_col, amb_col): (V3, V3) = if night {
        ([0.80, 0.95, 1.15], [0.26, 0.32, 0.42])
    } else {
        ([1.02, 0.95, 0.84], [0.46, 0.50, 0.58])
    };
    let (horizon, zenith): (V3, V3) = match o.style {
        Style::Atlas => ([226.0, 232.0, 236.0], [112.0, 156.0, 204.0]),
        Style::Night => ([30.0, 46.0, 68.0], [3.0, 5.0, 12.0]),
        Style::Engraving => ([240.0, 232.0, 212.0], [222.0, 212.0, 188.0]),
    };
    let sky = |d: V3| -> V3 {
        let t = d[2].max(0.0).powf(0.55);
        let mut c = [
            horizon[0] + (zenith[0] - horizon[0]) * t,
            horizon[1] + (zenith[1] - horizon[1]) * t,
            horizon[2] + (zenith[2] - horizon[2]) * t,
        ];
        if night {
            // Stars: hash a fine grid of directions, light up a few cells.
            let (a, b) = ((d[0] / (d[2] + 0.4) * 260.0) as i32, (d[1] / (d[2] + 0.4) * 260.0) as i32);
            let hv = hash(77, a, b);
            if hv % 211 == 0 && d[2] > 0.02 {
                let s = 60.0 + (hv >> 12 & 0x7F) as f32;
                c = [c[0] + s, c[1] + s, c[2] + s * 1.1];
            }
        }
        c
    };

    let aa = o.aa.max(1);
    let (w, h) = (o.w, o.h);
    let mut img = vec![0u8; w * h * 3];
    let tex_at = |x: f32, y: f32| -> V3 {
        let u = (x / aspect * tex.w as f32 - 0.5).clamp(0.0, tex.w as f32 - 1.001);
        let v = (y * tex.h as f32 - 0.5).clamp(0.0, tex.h as f32 - 1.001);
        let (x0, y0) = (u as usize, v as usize);
        let (fx, fy) = (u - x0 as f32, v - y0 as f32);
        let p = |xx: usize, yy: usize| tex.px[yy * tex.w + xx];
        let (a, b, c, d) = (p(x0, y0), p(x0 + 1, y0), p(x0, y0 + 1), p(x0 + 1, y0 + 1));
        let mut out = [0.0; 3];
        for k in 0..3 {
            let t = a[k] + (b[k] - a[k]) * fx;
            let bt = c[k] + (d[k] - c[k]) * fx;
            out[k] = t + (bt - t) * fy;
        }
        out
    };

    // Soft shadow: march toward the sun and remember how closely the ray
    // grazed the terrain relative to the distance travelled.
    let shadow = |p: V3| -> f32 {
        let mut res = 1.0f32;
        let mut t = cell * 1.5;
        for _ in 0..64 {
            let q = [p[0] + sun[0] * t, p[1] + sun[1] * t, p[2] + sun[2] * t];
            if q[2] > zmax {
                break;
            }
            let hgt = height(q[0], q[1]).max(0.0);
            let clear = q[2] - hgt;
            if clear < 0.0 {
                return 0.0;
            }
            res = res.min(9.0 * clear / t);
            t += (clear * 0.6).max(cell * 1.2);
        }
        res.clamp(0.0, 1.0)
    };

    let trace = |px: f32, py: f32| -> V3 {
        let sx = (px / w as f32 * 2.0 - 1.0) * tan_half * w as f32 / h as f32;
        let sy = (1.0 - py / h as f32 * 2.0) * tan_half;
        let d = norm([
            fwd[0] + right[0] * sx + upv[0] * sy,
            fwd[1] + right[1] * sx + upv[1] * sy,
            fwd[2] + right[2] * sx + upv[2] * sy,
        ]);
        if d[2] >= -1e-4 {
            return sky(d);
        }
        // Enter the slab that can contain terrain; leave at the sea plane.
        let mut t = ((zmax - eye[2]) / d[2]).max(0.0);
        let t_sea = -eye[2] / d[2];
        let mut prev = t;
        let mut hit_land = false;
        while t < t_sea {
            let p = [eye[0] + d[0] * t, eye[1] + d[1] * t, eye[2] + d[2] * t];
            let hgt = height(p[0], p[1]);
            if p[2] < hgt {
                hit_land = true;
                break;
            }
            prev = t;
            // Step in proportion to clearance: big strides in open air,
            // careful ones when skimming a ridge.
            t += ((p[2] - hgt.max(0.0)) * 0.42).max(cell * 0.55);
        }
        let fog_of = |dist: f32| 1.0 - (-dist * if night { 0.20 } else { 0.24 }).exp();
        if hit_land {
            let (mut a, mut b) = (prev, t);
            for _ in 0..9 {
                let m = 0.5 * (a + b);
                let p = [eye[0] + d[0] * m, eye[1] + d[1] * m, eye[2] + d[2] * m];
                if p[2] < height(p[0], p[1]) {
                    b = m;
                } else {
                    a = m;
                }
            }
            let t = 0.5 * (a + b);
            let p = [eye[0] + d[0] * t, eye[1] + d[1] * t, eye[2] + d[2] * t];
            let e = cell;
            let n = norm([
                (height(p[0] - e, p[1]) - height(p[0] + e, p[1])) / (2.0 * e),
                (height(p[0], p[1] - e) - height(p[0], p[1] + e)) / (2.0 * e),
                1.0,
            ]);
            let ndl = dot(n, sun).max(0.0);
            let sh = if ndl > 0.0 { shadow([p[0], p[1], p[2] + cell * 0.5]) } else { 0.0 };
            let alb = tex_at(p[0], p[1]);
            let sky_vis = 0.55 + 0.45 * n[2];
            let mut c = [0.0; 3];
            for k in 0..3 {
                let light = amb_col[k] * sky_vis + sun_col[k] * ndl * sh;
                c[k] = alb[k] * light;
            }
            let f = fog_of(t);
            let hz = sky([d[0], d[1], 0.0]);
            [c[0] + (hz[0] - c[0]) * f, c[1] + (hz[1] - c[1]) * f, c[2] + (hz[2] - c[2]) * f]
        } else {
            // Sea surface: bathymetry colour seen through the water, sky
            // reflected off it more strongly at grazing angles (Fresnel),
            // with small ripples breaking up the sun's reflection.
            let p = [eye[0] + d[0] * t_sea, eye[1] + d[1] * t_sea, 0.0];
            let rip = 0.035;
            let n = norm([
                rip * gnoise(5, p[0] * 90.0, p[1] * 150.0),
                rip * gnoise(9, p[0] * 90.0 + 7.0, p[1] * 150.0),
                1.0,
            ]);
            let dn = dot(d, n);
            let r = [d[0] - 2.0 * dn * n[0], d[1] - 2.0 * dn * n[1], d[2] - 2.0 * dn * n[2]];
            let fres = 0.03 + 0.97 * (1.0 + dn).clamp(0.0, 1.0).powi(5);
            let body = tex_at(p[0].clamp(0.0, aspect), p[1].clamp(0.0, 1.0));
            let sh = 0.55 + 0.45 * shadow([p[0], p[1], 0.0005]);
            let refl = sky([r[0], r[1], r[2].abs()]);
            let glint = dot(norm(r), sun).max(0.0).powf(220.0) * 190.0 * sh;
            let mut c = [0.0; 3];
            for k in 0..3 {
                let base = body[k] * (amb_col[k] * 0.9 + sun_col[k] * 0.45) * sh;
                c[k] = base + (refl[k] - base) * fres + glint * sun_col[k];
            }
            let f = fog_of(t_sea);
            let hz = sky([d[0], d[1], 0.0]);
            [c[0] + (hz[0] - c[0]) * f, c[1] + (hz[1] - c[1]) * f, c[2] + (hz[2] - c[2]) * f]
        }
    };

    par_chunks(&mut img, w * 3, o.threads, |y, row| {
        for x in 0..w {
            let mut acc = [0.0f32; 3];
            for j in 0..aa {
                for i in 0..aa {
                    let c = trace(
                        x as f32 + (i as f32 + 0.5) / aa as f32,
                        y as f32 + (j as f32 + 0.5) / aa as f32,
                    );
                    for k in 0..3 {
                        acc[k] += c[k].clamp(0.0, 255.0);
                    }
                }
            }
            let inv = 1.0 / (aa * aa) as f32;
            for k in 0..3 {
                row[x * 3 + k] = (acc[k] * inv).round().clamp(0.0, 255.0) as u8;
            }
        }
    });
    img
}
