"""Flowform: a pile of pebbles shaded purely by how close the lines are.

There are no outlines and no cross-hatching. Every stroke is a streamline of
a direction field: on a pebble the field follows cuts through its rounded
surface, on the ground it drifts like sand. Streamlines are placed so the gap
between neighbours equals a target that depends on tone: half a millimetre in
the deepest shadow, several millimetres in full light (the evenly-spaced
streamline method of Jobard and Lefer, with the spacing made variable). A
pebble's edge exists only because lines stop there.
"""
import math

import numpy as np

from ..noise import Noise, smoothstep
from ..pipeline import Layer

TITLE = "Flowform"
ORIENTATION = "portrait"

RES = 0.4          # field grid, mm
STEP = 0.5         # integration step, mm
D_MIN, D_MAX = 0.48, 4.2   # line spacing in full shadow / full light, mm


def _fields(rng, W, H, margin):
    """Rasterise region ids, direction and target spacing on a grid."""
    nz = Noise(rng)
    nx, ny = int(W / RES) + 2, int(H / RES) + 2
    X, Y = np.meshgrid(np.arange(nx) * RES, np.arange(ny) * RES)
    region = np.zeros((ny, nx), dtype=np.int32)
    # Ground: a slow drifting field, lightly toned.
    ang = rng.uniform(0, np.pi) + 1.3 * nz.fbm(X * 0.006 + 3, Y * 0.006 - 5, octaves=2)
    cosf, sinf = np.cos(ang), np.sin(ang)
    dark = 0.16 + 0.10 * nz.fbm(X * 0.012, Y * 0.012, octaves=3)

    light = np.array([-0.50, -0.62, 0.60])
    light /= np.linalg.norm(light)
    # Pebbles: flattened ellipsoids, later ones lie on top of earlier ones.
    stones = []
    n = int(rng.integers(6, 9))
    tries = 0
    while len(stones) < n and tries < 400:
        tries += 1
        a = rng.uniform(24, 46)
        b = a * rng.uniform(0.62, 0.92)
        cx = rng.uniform(margin + 0.6 * a, W - margin - 0.6 * a)
        cy = rng.uniform(margin + 0.6 * a, H - margin - 0.6 * a)
        # Overlap is welcome, but not burying a pebble completely.
        if any(math.hypot(cx - s[0], cy - s[1]) < 0.62 * (a + s[2]) for s in stones):
            continue
        stones.append((cx, cy, a, b, rng.uniform(0, np.pi)))
    shadow = np.zeros_like(dark)
    for k, (cx, cy, a, b, rot) in enumerate(stones):
        cr, sr = math.cos(rot), math.sin(rot)

        def local(px, py):
            dx, dy = px - cx, py - cy
            return (cr * dx + sr * dy) / a, (-sr * dx + cr * dy) / b

        u, v = local(X, Y)
        rr = u * u + v * v
        inside = rr < 1.0
        hz = np.sqrt(np.clip(1.0 - rr, 0.0025, 1.0))
        c = 0.55 * b                               # how much the pebble domes
        # Surface normal of the ellipsoid, rotated back to the page.
        nlx, nly, nlz = u / a, v / b, hz / c
        nxp = cr * nlx - sr * nly
        nyp = sr * nlx + cr * nly
        norm = np.sqrt(nxp ** 2 + nyp ** 2 + nlz ** 2)
        lam = np.clip((nxp * light[0] + nyp * light[1] + nlz * light[2]) / norm, 0.0, 1.0)
        d_st = np.clip(1.0 - lam, 0.0, 1.0) ** 1.15 * 0.93 + 0.04
        # Strokes follow slices of the dome by parallel planes: the level
        # curves of g = ax*u + ay*v + az*hz, drawn perpendicular to grad g.
        th = rng.uniform(0, 2 * np.pi)
        ax, ay, az = math.cos(th), math.sin(th), rng.uniform(0.5, 1.1)
        gu = (ax - az * u / hz) / a
        gv = (ay - az * v / hz) / b
        tx = cr * (-gv) - sr * gu
        ty = sr * (-gv) + cr * gu
        tn = np.sqrt(tx * tx + ty * ty) + 1e-12
        # This pebble shades whatever lies under it, down and to the right.
        us, vs = local(X - 0.20 * a, Y - 0.24 * a)
        sh = smoothstep(1.22, 0.78, np.sqrt(us * us + vs * vs))
        shadow = np.where(inside, 0.0, np.maximum(shadow, sh))
        region[inside] = k + 1
        cosf = np.where(inside, tx / tn, cosf)
        sinf = np.where(inside, ty / tn, sinf)
        dark = np.where(inside, d_st, dark)
    dark = np.clip(dark + 0.72 * shadow * (1.0 - dark), 0.0, 1.0)
    dsep = D_MIN + (D_MAX - D_MIN) * (1.0 - dark) ** 1.7
    return nx, ny, region, cosf, sinf, dsep


def generate(rng, W, H, margin):
    nx, ny, region, cosf, sinf, dsep = _fields(rng, W, H, margin)
    # memoryviews hand back plain Python floats quickly; the tracer below is
    # a scalar loop and numpy scalars would triple its running time.
    reg = memoryview(np.ascontiguousarray(region).ravel())
    fc = memoryview(np.ascontiguousarray(cosf, dtype=np.float64).ravel())
    fs = memoryview(np.ascontiguousarray(sinf, dtype=np.float64).ravel())
    fd = memoryview(np.ascontiguousarray(dsep, dtype=np.float64).ravel())
    inv = 1.0 / RES
    # Drawing area: slightly beyond the margin so the clipper trims a clean edge.
    x_lo, y_lo, x_hi, y_hi = margin - 0.5, margin - 0.5, W - margin + 0.5, H - margin + 0.5

    def cell(x, y):
        return int(y * inv + 0.5) * nx + int(x * inv + 0.5)

    # Buckets of already-drawn points, 1 mm cells: "is anything within r of
    # here" only has to look at a few buckets.
    gw, gh = int(W) + 3, int(H) + 3
    grid = [None] * (gw * gh)

    def clear(x, y, r, lid, idx, skip):
        """True if no drawn point is within r, ignoring the last `skip`
        points of the line being traced (it is always close to itself)."""
        r2 = r * r
        for cy in range(max(0, int(y - r)), min(gh - 1, int(y + r)) + 1):
            row = cy * gw
            for cx in range(max(0, int(x - r)), min(gw - 1, int(x + r)) + 1):
                b = grid[row + cx]
                if b:
                    for (px, py, pl, pi) in b:
                        dx = px - x
                        dy = py - y
                        if dx * dx + dy * dy < r2 and (pl != lid or abs(pi - idx) > skip):
                            return False
        return True

    def put(x, y, lid, idx):
        k = int(y) * gw + int(x)
        b = grid[k]
        if b is None:
            grid[k] = [(x, y, lid, idx)]
        else:
            b.append((x, y, lid, idx))
        return k

    def march(x, y, sign, lid, added):
        """Follow the field one way from (x, y) until the line would crowd
        another, leave its region, or leave the sheet."""
        k0 = cell(x, y)
        r0 = reg[k0]
        pc, ps = fc[k0] * sign, fs[k0] * sign
        pts = []
        idx = 0
        for _ in range(1400):
            k = cell(x, y)
            vx, vy = fc[k], fs[k]
            if vx * pc + vy * ps < 0:          # the field has no arrowhead: keep heading
                vx, vy = -vx, -vy
            mx, my = x + vx * STEP * 0.5, y + vy * STEP * 0.5   # midpoint rule
            if not (x_lo < mx < x_hi and y_lo < my < y_hi):
                break
            k = cell(mx, my)
            wx, wy = fc[k], fs[k]
            if wx * vx + wy * vy < 0:
                wx, wy = -wx, -wy
            qx, qy = x + wx * STEP, y + wy * STEP
            if not (x_lo < qx < x_hi and y_lo < qy < y_hi):
                break
            k = cell(qx, qy)
            if reg[k] != r0:
                # Stop exactly on the pebble's edge: bisect the last step.
                lo, hi = 0.0, 1.0
                for _b in range(6):
                    mid = 0.5 * (lo + hi)
                    if reg[cell(x + wx * STEP * mid, y + wy * STEP * mid)] == r0:
                        lo = mid
                    else:
                        hi = mid
                if lo > 0.05:
                    pts.append((x + wx * STEP * lo, y + wy * STEP * lo))
                break
            idx += sign
            d = fd[k]
            if not clear(qx, qy, 0.5 * d, lid, idx, int(d / STEP) + 2):
                break
            added.append(put(qx, qy, lid, idx))
            pts.append((qx, qy))
            x, y, pc, ps = qx, qy, wx, wy
        return pts

    lines = []
    queue = []

    def start(x, y):
        """Trace a full streamline through a seed point, if there is room."""
        if not (x_lo < x < x_hi and y_lo < y < y_hi):
            return
        k = cell(x, y)
        lid = len(lines) + 1
        if not clear(x, y, 0.92 * fd[k], lid, 0, 0):
            return
        added = [put(x, y, lid, 0)]
        fwd = march(x, y, 1, lid, added)
        back = march(x, y, -1, lid, added)
        pts = back[::-1] + [(x, y)] + fwd
        if len(pts) < 4:                        # a speck: take it back out
            for kk in reversed(added):
                grid[kk].pop()
            return
        lines.append(pts)
        queue.append(pts)

    def drain():
        # New lines are seeded one target-spacing to either side of existing
        # ones, which is what keeps neighbours evenly apart.
        while queue:
            pts = queue.pop(0)
            for i in range(0, len(pts), 2):
                x, y = pts[i]
                j = min(i + 1, len(pts) - 1)
                tx, ty = pts[j][0] - pts[j - 1][0], pts[j][1] - pts[j - 1][1]
                tl = math.hypot(tx, ty) or 1.0
                if x_lo < x < x_hi and y_lo < y < y_hi:
                    d = fd[cell(x, y)]
                    for side in (1.0, -1.0):
                        start(x - side * d * ty / tl, y + side * d * tx / tl)

    start(W / 2, H / 2)
    drain()
    # Pockets the growth could not reach (lines stop at edges, so a pebble
    # can be walled off): sweep a lattice of extra seeds.
    yy = y_lo + 0.7
    while yy < y_hi:
        xx = x_lo + 0.7
        while xx < x_hi:
            start(xx, yy)
            drain()
            xx += 1.3
        yy += 1.3
    return [Layer("sepia", [np.array(p) for p in lines])]
