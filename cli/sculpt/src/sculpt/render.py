"""A small software renderer: z-buffer rasteriser plus studio lighting, in numpy.

Pipeline (a miniature deferred renderer):
  1. project vertices, rasterise triangles into a z-buffer that remembers which
     triangle won each pixel and where in it (barycentrics);
  2. rebuild position and smooth normal per pixel; pixels that miss every
     object get the point where the view ray meets the table;
  3. rasterise the same triangles from the key light into a shadow map and
     look it up with a rotated disc of taps for soft edges;
  4. screen-space ambient occlusion from the position buffer, which is what
     gives the crevices and the contact shadow on the table;
  5. light, tone-map, and average 2x2 supersamples.

There is no per-triangle Python loop.  Triangles are bucketed by the size of
their screen bounding box (1, 2, 4, 8 ... pixels) and each bucket is tested
against its little pixel block in one broadcast; winners are resolved with a
sort.  A million small triangles cost about as much as a few numpy passes.
"""
from __future__ import annotations

import numpy as np

from .mesh import Mesh


def _norm(v):
    v = np.asarray(v, dtype=np.float64)
    return v / np.linalg.norm(v)


def rasterise(sx, sy, q, faces, width, height, front_only=True):
    """Z-buffer.  q is any quantity linear in screen space where smaller = nearer.

    Returns (qbuf, tri, b1, b2): per pixel the winning q, triangle index (-1 if
    none) and the barycentric weights of that triangle's 2nd and 3rd corners.
    """
    qbuf = np.full(width * height, np.inf, dtype=np.float32)
    tri = np.full(width * height, -1, dtype=np.int32)
    b1 = np.zeros(width * height, dtype=np.float32)
    b2 = np.zeros(width * height, dtype=np.float32)
    f0, f1, f2 = faces[:, 0], faces[:, 1], faces[:, 2]
    x0, y0, x1, y1, x2, y2 = sx[f0], sy[f0], sx[f1], sy[f1], sx[f2], sy[f2]
    area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0)
    # Screen y points down, so triangles that are counter-clockwise seen from
    # outside come out with negative area.
    keep = (area < -1e-9) if front_only else (np.abs(area) > 1e-9)
    xmin = np.maximum(np.ceil(np.minimum(np.minimum(x0, x1), x2) - 0.5), 0)
    xmax = np.minimum(np.floor(np.maximum(np.maximum(x0, x1), x2) - 0.5), width - 1)
    ymin = np.maximum(np.ceil(np.minimum(np.minimum(y0, y1), y2) - 0.5), 0)
    ymax = np.minimum(np.floor(np.maximum(np.maximum(y0, y1), y2) - 0.5), height - 1)
    keep &= (xmin <= xmax) & (ymin <= ymax) & np.isfinite(area)
    ids = np.flatnonzero(keep)
    size = (np.maximum(xmax - xmin, ymax - ymin)[ids] + 1).astype(np.int64)
    bucket = np.ceil(np.log2(size)).astype(np.int64)
    for bk in np.unique(bucket):
        S = 1 << int(bk)
        members = ids[bucket == bk]
        ar = np.arange(S, dtype=np.float32)
        step = max(1, 1_500_000 // (S * S))
        for lo in range(0, len(members), step):
            t = members[lo:lo + step]
            px = xmin[t, None, None].astype(np.float32) + ar[None, None, :]
            py = ymin[t, None, None].astype(np.float32) + ar[None, :, None]
            cx = px + 0.5 - x0[t, None, None]
            cy = py + 0.5 - y0[t, None, None]
            inv = (1.0 / area[t])[:, None, None]
            w1 = (cx * (y2[t] - y0[t])[:, None, None] - cy * (x2[t] - x0[t])[:, None, None]) * inv
            w2 = (cy * (x1[t] - x0[t])[:, None, None] - cx * (y1[t] - y0[t])[:, None, None]) * inv
            inside = ((w1 >= 0) & (w2 >= 0) & (w1 + w2 <= 1)
                      & (px <= xmax[t, None, None]) & (py <= ymax[t, None, None]))
            ti, yi, xi = np.nonzero(inside)
            if len(ti) == 0:
                continue
            tt = t[ti]
            fw1, fw2 = w1[ti, yi, xi], w2[ti, yi, xi]
            pix = ((ymin[tt] + yi) * width + xmin[tt] + xi).astype(np.int64)
            fq = (q[f0[tt]] + fw1 * (q[f1[tt]] - q[f0[tt]]) + fw2 * (q[f2[tt]] - q[f0[tt]])).astype(np.float32)
            closer = fq < qbuf[pix]
            pix, fq, tt, fw1, fw2 = pix[closer], fq[closer], tt[closer], fw1[closer], fw2[closer]
            if len(pix) == 0:
                continue
            # Several fragments may land on one pixel: sort by pixel then depth
            # and keep the first of each run.
            order = np.lexsort((fq, pix))
            pix_s = pix[order]
            first = order[np.r_[True, pix_s[1:] != pix_s[:-1]]]
            qbuf[pix[first]] = fq[first]
            tri[pix[first]] = tt[first]
            b1[pix[first]] = fw1[first]
            b2[pix[first]] = fw2[first]
    return qbuf, tri, b1, b2


def _box_blur(img, r):
    """Box blur of radius r along both axes using running sums (edge-clamped)."""
    if r < 1:
        return img
    out = img.astype(np.float32)
    for axis in (0, 1):
        pad = [(0, 0)] * out.ndim
        pad[axis] = (r + 1, r)
        c = np.cumsum(np.pad(out, pad, mode="edge"), axis=axis, dtype=np.float64)
        n = out.shape[axis]
        hi = np.take(c, np.arange(2 * r + 1, 2 * r + 1 + n), axis=axis)
        lo = np.take(c, np.arange(0, n), axis=axis)
        out = ((hi - lo) / (2 * r + 1)).astype(np.float32)
    return out


def _hash(shape):
    """Fixed per-pixel pseudo-random numbers in [0, 1) (no seed: renders are repeatable)."""
    yy, xx = np.mgrid[0:shape[0], 0:shape[1]].astype(np.float32)
    v = np.sin(xx * 12.9898 + yy * 78.233) * 43758.5453
    return v - np.floor(v)


class Scene:
    """Objects standing on the plane z = 0, lit like a product photograph."""

    def __init__(self):
        self.v, self.n, self.f, self.tint = [], [], [], []
        self._count = 0

    def add(self, mesh: Mesh, tint=(0.93, 0.92, 0.90), at=(0.0, 0.0), turn=0.0):
        """Place a mesh at (x, y) on the table, turned `turn` degrees about z."""
        a = np.deg2rad(turn)
        rot = np.array([[np.cos(a), -np.sin(a), 0], [np.sin(a), np.cos(a), 0], [0, 0, 1]])
        self.v.append(mesh.v @ rot.T + [at[0], at[1], 0.0])
        self.n.append(mesh.vertex_normals() @ rot.T)
        self.f.append(mesh.f + self._count)
        self.tint.append(np.tile(np.asarray(tint, dtype=np.float32), (len(mesh.f), 1)))
        self._count += len(mesh.v)

    def bounds(self):
        v = np.concatenate(self.v)
        return v.min(axis=0), v.max(axis=0)

    def auto_camera(self, azimuth=32.0, elevation=20.0, fov=24.0, margin=1.12, aspect=1.0):
        """Eye position that frames everything, looking at the middle of the scene."""
        lo, hi = self.bounds()
        centre = (lo + hi) / 2
        radius = np.linalg.norm(hi - lo) / 2
        half = np.deg2rad(fov) / 2
        half = min(half, np.arctan(np.tan(half) * aspect))
        dist = radius / np.sin(half) * margin
        az, el = np.deg2rad(azimuth), np.deg2rad(elevation)
        eye = centre + dist * np.array([np.sin(az) * np.cos(el), -np.cos(az) * np.cos(el), np.sin(el)])
        return eye, centre, fov

    def render(self, width, height, eye, target, fov=24.0, ss=2,
               key=(-0.55, -0.45, 0.72), backdrop=(0.84, 0.82, 0.79), ao_samples=14,
               shadow_taps=10, shadow_res=None):
        """Return an (height, width, 3) uint8 image."""
        W, H = width * ss, height * ss
        V = np.concatenate(self.v)
        N = np.concatenate(self.n).astype(np.float32)
        F = np.concatenate(self.f)
        tint = np.concatenate(self.tint)
        eye = np.asarray(eye, dtype=np.float64)
        fwd = _norm(np.asarray(target) - eye)
        right = _norm(np.cross(fwd, [0, 0, 1]))
        up = np.cross(right, fwd)
        focal = (H / 2) / np.tan(np.deg2rad(fov) / 2)

        # ---- 1. camera pass ------------------------------------------------
        rel = V - eye
        zc = rel @ fwd
        if zc.min() <= 1e-3:
            raise ValueError("camera is inside or behind the scene")
        sx = (W / 2 + focal * (rel @ right) / zc).astype(np.float32)
        sy = (H / 2 - focal * (rel @ up) / zc).astype(np.float32)
        inv_z = (1.0 / zc).astype(np.float32)
        # -1/z is linear across a triangle on screen and smallest for the nearest point.
        _, tri, b1, b2 = rasterise(sx, sy, -inv_z, F, W, H, front_only=True)
        hit = tri >= 0
        t = tri[hit]
        # Perspective-correct barycentrics: weight by 1/z of each corner.
        w0 = (1 - b1[hit] - b2[hit]) * inv_z[F[t, 0]]
        w1 = b1[hit] * inv_z[F[t, 1]]
        w2 = b2[hit] * inv_z[F[t, 2]]
        ws = w0 + w1 + w2
        w0, w1, w2 = (w0 / ws)[:, None], (w1 / ws)[:, None], (w2 / ws)[:, None]
        P = np.zeros((W * H, 3), dtype=np.float32)
        Nb = np.zeros((W * H, 3), dtype=np.float32)
        alb = np.ones((W * H, 3), dtype=np.float32)
        P[hit] = w0 * V[F[t, 0]] + w1 * V[F[t, 1]] + w2 * V[F[t, 2]]
        nn = w0 * N[F[t, 0]] + w1 * N[F[t, 1]] + w2 * N[F[t, 2]]
        Nb[hit] = nn / np.maximum(np.linalg.norm(nn, axis=1, keepdims=True), 1e-9)
        alb[hit] = tint[t]

        # ---- 2. the table ----------------------------------------------------
        py, px = np.divmod(np.arange(W * H), W)
        dx = ((px + 0.5 - W / 2) / focal).astype(np.float32)
        dy = (-(py + 0.5 - H / 2) / focal).astype(np.float32)
        ray = (fwd.astype(np.float32)[None, :] + dx[:, None] * right.astype(np.float32)
               + dy[:, None] * up.astype(np.float32))
        ray /= np.linalg.norm(ray, axis=1, keepdims=True)
        lo, hi = self.bounds()
        reach = 6 * np.linalg.norm(hi - lo)
        with np.errstate(divide="ignore", invalid="ignore"):
            tg = np.where(ray[:, 2] < -1e-6, -eye[2] / ray[:, 2], np.inf)
        ground = ~hit & (tg < reach)
        P[ground] = eye.astype(np.float32) + ray[ground] * tg[ground, None].astype(np.float32)
        Nb[ground] = (0, 0, 1)
        geo = hit | ground

        # ---- 3. shadow map from the key light --------------------------------
        L = _norm(key)
        lx = _norm(np.cross([0, 0, 1], L))
        ly = np.cross(L, lx)
        u, v, d = V @ lx, V @ ly, -(V @ L)
        pad = 0.04 * max(np.ptp(u), np.ptp(v)) + 1e-6
        if shadow_res is None:
            # About 0.2 mm per texel: plenty under a 2.6 mm penumbra.
            shadow_res = int(np.clip(max(np.ptp(u), np.ptp(v)) / 0.2, 512, 2048))
        u0, v0 = u.min() - pad, v.min() - pad
        scale = (shadow_res - 1) / max(np.ptp(u) + 2 * pad, np.ptp(v) + 2 * pad)
        # Closed solids cast the same shadow from one set of faces as from
        # both, so cull half of them; which half does not matter.
        smap, _, _, _ = rasterise(((u - u0) * scale).astype(np.float32), ((v - v0) * scale).astype(np.float32),
                                  d.astype(np.float32), F, shadow_res, shadow_res, front_only=True)
        smap = smap.reshape(shadow_res, shadow_res)
        gi = np.flatnonzero(geo)
        Pg, Ng = P[gi], Nb[gi]
        # Lift the lookup point off the surface so it does not shadow itself.
        Pl = Pg + Ng * 0.6
        su = (Pl @ lx.astype(np.float32) - u0) * scale
        sv = (Pl @ ly.astype(np.float32) - v0) * scale
        sd = -(Pl @ L.astype(np.float32)) - 0.25
        jitter = _hash((H, W)).ravel()[gi] * (2 * np.pi)
        cj, sj = np.cos(jitter), np.sin(jitter)
        soft = 2.6 * scale                                   # penumbra radius: 2.6 mm on the table
        lit = np.zeros(len(gi), dtype=np.float32)
        for k in range(shadow_taps):
            # Sunflower spiral of taps, rotated differently at every pixel.
            r = soft * np.sqrt((k + 0.5) / shadow_taps)
            a = k * 2.39996
            ox, oy = r * np.cos(a), r * np.sin(a)
            iu = np.rint(su + ox * cj - oy * sj).astype(np.int64)
            iv = np.rint(sv + ox * sj + oy * cj).astype(np.int64)
            inside = (iu >= 0) & (iu < shadow_res) & (iv >= 0) & (iv < shadow_res)
            depth = smap[np.clip(iv, 0, shadow_res - 1), np.clip(iu, 0, shadow_res - 1)]
            lit += (~inside) | (sd <= depth)
        lit /= shadow_taps

        # ---- 4. ambient occlusion (half resolution, then blurred) ------------
        P3, N3 = P.reshape(H, W, 3), Nb.reshape(H, W, 3)
        geo2 = geo.reshape(H, W)
        st = max(ss, 1)
        Pa, Na, ga = P3[::st, ::st], N3[::st, ::st], geo2[::st, ::st]
        h2, w2_ = ga.shape
        depth_a = np.maximum((Pa - eye.astype(np.float32)) @ fwd.astype(np.float32), 1.0)
        jit = _hash((h2, w2_)) * (2 * np.pi)
        yy, xx = np.mgrid[0:h2, 0:w2_]
        ao = np.zeros((h2, w2_), dtype=np.float32)
        for world_r, weight in ((5.0, 0.55), (16.0, 0.45)):
            rad_px = world_r * (focal / st) / depth_a
            acc = np.zeros((h2, w2_), dtype=np.float32)
            for k in range(ao_samples):
                r = rad_px * np.sqrt((k + 0.5) / ao_samples)
                a = jit + k * 2.39996
                qx = np.clip(np.rint(xx + r * np.cos(a)).astype(np.int64), 0, w2_ - 1)
                qy = np.clip(np.rint(yy + r * np.sin(a)).astype(np.int64), 0, h2 - 1)
                vec = Pa[qy, qx] - Pa
                vv = np.einsum("ijk,ijk->ij", vec, vec)
                vn = np.einsum("ijk,ijk->ij", vec, Na)
                # Occluder counts by how far it rises above the tangent plane,
                # fading out beyond the sampling radius.
                occ = np.maximum(vn - 0.03 * world_r, 0) / (vv + 0.02 * world_r * world_r) * world_r
                acc += np.where(ga[qy, qx], np.minimum(occ, 1.5), 0)
            ao += weight * np.clip(acc / ao_samples * 1.6, 0, 1)
        ao = _box_blur(1 - ao, 2)
        ao = np.repeat(np.repeat(ao, st, axis=0), st, axis=1)[:H, :W]
        ao = _box_blur(ao, 1).ravel()[gi] ** 1.25

        # ---- 5. lighting -----------------------------------------------------
        Vw = -ray[gi]
        Lk = L.astype(np.float32)
        Lf = _norm((0.75, -0.35, 0.35)).astype(np.float32)       # fill, from the right
        Lr = _norm((0.2, 0.9, 0.45)).astype(np.float32)          # rim, from behind
        key_c = np.array([1.00, 0.97, 0.92], dtype=np.float32) * 0.80
        fill_c = np.array([0.80, 0.88, 1.00], dtype=np.float32) * 0.16
        rim_c = np.array([1.00, 0.98, 0.95], dtype=np.float32) * 0.22
        sky_c = np.array([0.92, 0.95, 1.00], dtype=np.float32) * 0.40
        bounce_c = np.array([1.00, 0.95, 0.88], dtype=np.float32) * 0.26

        def wrap(n_dot_l, w):
            return np.clip((n_dot_l + w) / (1 + w), 0, 1)

        ndk = Ng @ Lk
        hemi = (0.5 + 0.5 * Ng[:, 2])[:, None]
        ambient = (bounce_c + (sky_c - bounce_c) * hemi) * ao[:, None]
        # Wrapped diffuse softens the terminator, as light scattering inside
        # porcelain or resin does.
        diffuse = (ambient + key_c * (wrap(ndk, 0.25) * lit)[:, None]
                   + fill_c * (wrap(Ng @ Lf, 0.5) * (0.5 + 0.5 * ao))[:, None]
                   + rim_c * (np.clip(Ng @ Lr, 0, 1) ** 2 * ao)[:, None])
        half = Lk + Vw
        half /= np.linalg.norm(half, axis=1, keepdims=True)
        spec = np.clip(np.einsum("ij,ij->i", Ng, half), 0, 1) ** 48 * lit * 0.10
        fres = (1 - np.clip(np.einsum("ij,ij->i", Ng, Vw), 0, 1)) ** 4 * 0.10 * ao
        colour = alb[gi] * diffuse + (spec + fres)[:, None]

        # Backdrop: a soft vertical gradient with a vignette.  The table is a
        # pure shadow catcher: backdrop colour times how much light the table
        # keeps, so there is no horizon line (a seamless studio sweep).
        nx = (px + 0.5) / W - 0.5
        ny = (py + 0.5) / H - 0.5
        vign = 1 - 0.55 * (nx * nx * 1.1 + (ny + 0.08) ** 2 * 1.6)
        back = np.asarray(backdrop, dtype=np.float32)[None, :] * (vign * (1.02 - 0.10 * ny))[:, None].astype(np.float32)
        img = back.copy()
        up_n = np.array([0, 0, 1], dtype=np.float32)
        full = (bounce_c + (sky_c - bounce_c)) + key_c * wrap(float(up_n @ Lk), 0.25) + fill_c * wrap(float(up_n @ Lf), 0.5)
        img[gi] = colour
        gmask = ground[gi]
        ratio = diffuse[gmask] / full
        # Fade the table's shading out with distance so it melts into the backdrop.
        centre = (lo + hi) / 2
        dist = np.linalg.norm(Pg[gmask, :2] - centre[:2].astype(np.float32), axis=1)
        fade = np.clip((dist / (0.5 * np.linalg.norm(hi - lo)) - 1.2) / 2.0, 0, 1)[:, None]
        img[gi[gmask]] = back[gi[gmask]] * (ratio * (1 - fade) + fade)

        # ---- tone map, downsample, dither ------------------------------------
        img = img.reshape(H, W, 3)
        img = img.reshape(height, ss, width, ss, 3).mean(axis=(1, 3))
        # Soft knee: linear up to 0.7, then an exponential roll-off that
        # approaches but never reaches white, so highlights keep their shape.
        knee = 0.7
        img = np.where(img > knee, knee + (1 - knee) * (1 - np.exp(-(img - knee) / (1 - knee))), img)
        img = np.clip(img, 0, 1) ** (1 / 2.2)
        img += (_hash((height, width))[:, :, None] - 0.5) / 255.0  # hides banding in the gradient
        return (np.clip(img, 0, 1) * 255 + 0.5).astype(np.uint8)
