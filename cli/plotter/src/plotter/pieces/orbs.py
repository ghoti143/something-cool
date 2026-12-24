"""Orbs: a ball resting in a ring, shaded only by hatch lines, with shadows.

Everything is line density: each solid carries families of curves on its
surface (rings around the torus tube, parallels on the spheres). A base set
is always drawn; curves halfway between them appear only where the surface is
darker than a threshold, quarter-way curves where it is darker still, so tone
is built from doubling line density. A curve is drawn only where it faces the
viewer and nothing is in front of it (hidden-line removal by ray tests
against the scene), and "dark" includes cast shadows, found by the same ray
test aimed at the light. The floor is drawn only where it is in shadow.
"""
import numpy as np

from ..hidden import blocked, sd_sphere, sd_torus_z, visible_runs
from ..pipeline import Layer

TITLE = "Orbs"
ORIENTATION = "landscape"

EPS = 2e-3                     # start rays this far off the surface
THRESH = [-1.0, 0.32, 0.56, 0.82]   # darkness needed for hatch level 0..3


def _unit(v):
    v = np.asarray(v, dtype=float)
    return v / np.linalg.norm(v)


def generate(rng, W, H, margin):
    # ---- scene (z up, the floor is z = 0) -------------------------------
    R = 1.0
    r = rng.uniform(0.30, 0.38)
    rho = rng.uniform(0.66, 0.78)                # ball seated in the ring
    torus_c = np.array([0.0, 0.0, r])
    ball_c = np.array([0.0, 0.0, r + np.sqrt((rho + r) ** 2 - R ** 2)])
    spheres = [(ball_c, rho)]

    def sdf(p):
        d = sd_torus_z(p, torus_c, R, r)
        for c, sr in spheres:
            d = np.minimum(d, sd_sphere(p, c, sr))
        return d

    # ---- camera (orthographic) and light --------------------------------
    az = rng.uniform(0, 2 * np.pi)
    el = np.radians(rng.uniform(27, 36))
    eye = np.array([np.cos(az) * np.cos(el), np.sin(az) * np.cos(el), np.sin(el)])
    right = _unit(np.cross([0, 0, 1.0], eye))
    up = np.cross(eye, right)
    # Light from the upper left of the picture, a little behind the viewer.
    laz = rng.uniform(0.9, 1.5)
    lel = np.radians(rng.uniform(34, 46))
    light = _unit(np.cos(lel) * (-np.sin(laz) * right + np.cos(laz) * np.cross(right, [0, 0, 1.0]) * -1)
                  + np.sin(lel) * np.array([0, 0, 1.0]))

    scale = min((W - 2 * margin) / 4.8, (H - 2 * margin) / 2.75)   # mm per scene unit
    centre3 = np.array([0.0, 0.0, 0.50])
    shift = np.array([W * 0.46, H * 0.50])   # leave room for the shadows on the right

    def project(p):
        q = p - centre3
        return np.column_stack([shift[0] + scale * (q @ right), shift[1] - scale * (q @ up)])

    # One to three marbles on the floor, kept apart and inside the sheet.
    for _ in range(int(rng.integers(1, 4))):
        for _try in range(60):
            sr = rng.uniform(0.18, 0.32)
            a = rng.uniform(0, 2 * np.pi)
            dist = R + r + sr + rng.uniform(0.12, 0.9)
            c = np.array([dist * np.cos(a), dist * np.sin(a), sr])
            q = project(c[None, :])[0]
            edge = margin + sr * scale + 3
            if not (edge < q[0] < W - edge and edge < q[1] < H - edge):
                continue
            if all(np.linalg.norm(c - c2) > sr + r2 + 0.15 for c2, r2 in spheres[1:]):
                spheres.append((c, sr))
                break

    def lit(p, n):
        """Darkness in [0, 1]: Lambert term, or full shade inside a cast shadow."""
        lam = np.clip(n @ light, 0.0, 1.0)
        dark = 1.0 - (0.10 + 0.90 * lam)
        return dark

    def make_pred(curve, level):
        thr = THRESH[level]

        def pred(param, t):
            p, n = curve(param, t)
            ok = (n @ eye) > 0.0                       # back faces are hidden
            idx = np.flatnonzero(ok)
            if len(idx):
                hid = blocked(sdf, p[idx] + EPS * n[idx], eye)
                ok[idx[hid]] = False
            if level > 0:
                idx = np.flatnonzero(ok)
                if len(idx):
                    dark = lit(p[idx], n[idx]) >= thr
                    # Not dark by angle alone: it may still be in a cast shadow.
                    ask = idx[~dark]
                    if len(ask):
                        sh = blocked(sdf, p[ask] + EPS * n[ask], light)
                        ok[ask[~sh]] = False
            return ok
        return pred

    # ---- curve families --------------------------------------------------
    def torus_ring(phi, t):
        cp, sp = np.cos(phi), np.sin(phi)
        ct, st = np.cos(t), np.sin(t)
        n = np.column_stack([cp * ct, sp * ct, st])
        p = torus_c + np.column_stack([cp * R, sp * R, np.zeros_like(t)]) + r * n
        return p, n

    def sphere_family(c, sr, axis):
        a = _unit(axis)
        b = _unit(np.cross(a, [0.3, 0.5, 0.8]))
        cc = np.cross(a, b)

        def f(theta, t):
            n = (np.cos(theta)[:, None] * a
                 + np.sin(theta)[:, None] * (np.cos(t)[:, None] * b + np.sin(t)[:, None] * cc))
            return c + sr * n, n
        return f

    def trace(curve, base, t0, t1, samples, levels=4, keep=None):
        """Hatch one family. `base` are the level-0 parameters, evenly spaced."""
        step = base[1] - base[0]
        out = []
        for level in range(levels):
            if level == 0:
                params = base
            else:   # the odd multiples of step / 2**level: between all previous lines
                m = 2 ** level
                params = (base[:, None] + step * np.arange(1, m, 2)[None, :] / m).ravel()
            if keep is not None:
                params = params[keep(params)]
            runs = visible_runs(curve, params, t0, t1, samples, make_pred(curve, level))
            for prm, rr in zip(params, runs):
                for tt in rr:
                    p, _ = curve(np.full(len(tt), prm), tt)
                    out.append(project(p))
        return out

    ink = []
    n_tor = int(rng.integers(52, 64))
    ink += trace(torus_ring, np.arange(n_tor) * 2 * np.pi / n_tor, 0.0, 2 * np.pi, 121)
    for i, (c, sr) in enumerate(spheres):
        # Parallels around an axis leaning away from the light look best: the
        # lines then follow the terminator instead of fighting it.
        axis = light + rng.normal(0, 0.6, 3)
        nb = max(8, int(round(sr * 30)))
        base = (np.arange(nb) + 0.5) * np.pi / nb
        fam = sphere_family(c, sr, axis)
        samples = int(np.clip(sr * scale * 2 * np.pi / 0.7, 80, 400))
        # Small marbles get one hatch level fewer, and circles too tight for
        # a pen (right at the poles) are left out.
        ink += trace(fam, base, 0.0, 2 * np.pi, samples, levels=4 if sr > 0.5 else 3,
                     keep=lambda th, sr=sr: np.sin(th) * sr * scale > 1.6)

    # ---- floor: hatched only where a shadow falls ------------------------
    # Lines run along the picture's horizontal; their spacing on the floor is
    # chosen to be an even pitch on paper after foreshortening.
    floor_n = np.array([0.0, 0.0, 1.0])
    depth = _unit(np.cross(floor_n, right))      # floor direction away from the viewer
    pitch = 0.95 / (scale * abs(depth @ up))
    ext = R + r + 2.6
    offs = np.arange(-ext, ext, pitch)

    def floor_line(off, t):
        p = off[:, None] * depth + t[:, None] * right
        p[:, 2] = 0.0
        return p, np.broadcast_to(floor_n, p.shape)

    def floor_pred(off, t):
        p, n = floor_line(off, t)
        o = p + EPS * n
        ok = sdf(o) > 0.0                        # not underneath a solid
        idx = np.flatnonzero(ok)
        if len(idx):
            sh = blocked(sdf, o[idx], light)
            ok[idx[~sh]] = False
        idx = np.flatnonzero(ok)
        if len(idx):
            hid = blocked(sdf, o[idx], eye)
            ok[idx[hid]] = False
        return ok

    shadow = []
    runs = visible_runs(floor_line, offs, -ext, ext, int(2 * ext * scale / 0.8), floor_pred)
    for off, rr in zip(offs, runs):
        for tt in rr:
            p, _ = floor_line(np.full(len(tt), off), tt)
            shadow.append(project(p))
    return [Layer("black", ink), Layer("blue", shadow)]
