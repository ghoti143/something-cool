"""Hidden-line removal.

Two methods, both exact up to the sampling they are given:

* FloatingHorizon: for surfaces drawn as front-to-back profiles (terrain).
  The silhouette of everything drawn so far is kept as a height per screen
  column; a new profile is visible only where it rises above that.
* Sphere tracing against a signed distance function, for solid objects: a
  point on a curve is hidden when the ray from it towards the eye runs into
  the scene. The same test towards the light gives cast shadows. Visibility
  changes along a curve are then located by bisection, not just to the
  nearest sample.
"""
import numpy as np


class FloatingHorizon:
    """Upper envelope of profiles sampled on a shared screen-x grid.

    Heights are "elevation on the page" (bigger = higher up). Profiles must be
    fed nearest-first.
    """

    def __init__(self, xs):
        self.xs = np.asarray(xs, dtype=float)
        self.h = np.full(len(self.xs), -np.inf)

    def visible(self, e, update=True, draw=None):
        """Visible parts of the profile `e` (one elevation per grid column).

        Returns a list of (x, elevation) arrays. Both the profile and the
        horizon are piecewise linear on the grid, so where they cross inside
        a column gap the crossing is found by linear interpolation: the ends
        of the visible runs are exact for that model, not snapped to columns.
        `draw` masks columns that occlude but should not be inked.
        """
        e = np.asarray(e, dtype=float)
        q = e if draw is None else np.where(draw, e, -np.inf)
        with np.errstate(invalid="ignore"):
            diff = q - self.h
        # -inf minus -inf is nan: an undefined profile over empty sky is "hidden".
        diff = np.where(np.isnan(diff), -np.inf, diff)
        vis = diff > 0
        runs = []
        if vis.any():
            pad = np.concatenate([[False], vis, [False]])
            starts = np.flatnonzero(pad[1:] & ~pad[:-1])      # first visible column
            ends = np.flatnonzero(pad[:-1] & ~pad[1:]) - 1    # last visible column
            xs = self.xs
            for a, b in zip(starts, ends):
                px = [xs[a:b + 1]]
                pe = [e[a:b + 1]]
                if a > 0:
                    cx, ce = self._cross(a - 1, a, e, diff)
                    if cx is not None:
                        px.insert(0, [cx])
                        pe.insert(0, [ce])
                if b < len(xs) - 1:
                    cx, ce = self._cross(b + 1, b, e, diff)
                    if cx is not None:
                        px.append([cx])
                        pe.append([ce])
                x = np.concatenate(px)
                if len(x) >= 2:
                    runs.append(np.column_stack([x, np.concatenate(pe)]))
        if update:
            np.maximum(self.h, e, out=self.h)
        return runs

    def _cross(self, hid, vis, e, diff):
        """Point between a hidden column and a visible one where diff = 0."""
        dh, dv = diff[hid], diff[vis]
        if not np.isfinite(dh) or not np.isfinite(e[hid]):
            return None, None           # nothing to interpolate towards
        t = dh / (dh - dv)              # fraction of the way from hid to vis
        x = self.xs[hid] + t * (self.xs[vis] - self.xs[hid])
        return x, e[hid] + t * (e[vis] - e[hid])

    def clip_polyline(self, pts, step=0.2):
        """Visible parts of an arbitrary polyline (x, elevation) behind the
        current horizon, e.g. a sun setting behind the ridges. The polyline is
        resampled every `step` and crossings are linearly interpolated."""
        pts = np.asarray(pts, dtype=float)
        seg = np.hypot(*np.diff(pts, axis=0).T)
        s = np.concatenate([[0.0], np.cumsum(seg)])
        if s[-1] <= 0:
            return []
        m = max(2, int(np.ceil(s[-1] / step)) + 1)
        u = np.linspace(0.0, s[-1], m)
        x = np.interp(u, s, pts[:, 0])
        e = np.interp(u, s, pts[:, 1])
        h = np.interp(x, self.xs, self.h, left=-np.inf, right=-np.inf)
        diff = e - h
        vis = diff > 0
        out = []
        pad = np.concatenate([[False], vis, [False]])
        starts = np.flatnonzero(pad[1:] & ~pad[:-1])
        ends = np.flatnonzero(pad[:-1] & ~pad[1:]) - 1
        for a, b in zip(starts, ends):
            xx, ee = list(x[a:b + 1]), list(e[a:b + 1])
            if a > 0 and np.isfinite(diff[a - 1]):
                t = diff[a - 1] / (diff[a - 1] - diff[a])
                xx.insert(0, x[a - 1] + t * (x[a] - x[a - 1]))
                ee.insert(0, e[a - 1] + t * (e[a] - e[a - 1]))
            if b < m - 1 and np.isfinite(diff[b + 1]):
                t = diff[b + 1] / (diff[b + 1] - diff[b])
                xx.append(x[b + 1] + t * (x[b] - x[b + 1]))
                ee.append(e[b + 1] + t * (e[b] - e[b + 1]))
            if len(xx) >= 2:
                out.append(np.column_stack([xx, ee]))
        return out


# --------------------------------------------------------------------------
# Signed-distance scenes


def sd_sphere(p, c, r):
    return np.sqrt(((p - c) ** 2).sum(axis=1)) - r


def sd_torus_z(p, c, R, r):
    """Torus around the z axis through c: major radius R, tube radius r."""
    q = p - c
    ring = np.hypot(q[:, 0], q[:, 1]) - R
    return np.hypot(ring, q[:, 2]) - r


def blocked(sdf, origins, direction, tmax=20.0, hit=4e-4, max_iter=96):
    """For each origin, does the ray origin + t*direction (t in (0, tmax))
    hit the scene? Sphere tracing: the SDF value is a safe step, because no
    surface is closer than that in any direction. Rays that have finished are
    dropped from the working set, so the cost follows the hard cases only."""
    n = len(origins)
    res = np.zeros(n, dtype=bool)
    if n == 0:
        return res
    d = np.asarray(direction, dtype=float)
    idx = np.arange(n)
    t = np.zeros(n)
    for _ in range(max_iter):
        dist = sdf(origins[idx] + t[idx, None] * d)
        h = dist < hit
        res[idx[h]] = True
        t[idx] += np.maximum(dist, hit)
        idx = idx[~h & (t[idx] < tmax)]
        if len(idx) == 0:
            break
    return res


def visible_runs(curve, params, t0, t1, samples, predicate, refine=12):
    """Cut a family of parametric curves into the runs where predicate holds.

    curve(param, t) -> anything predicate and the caller understand (here:
    3D points and normals), evaluated for arrays of equal length.
    predicate(param, t) -> boolean array.

    Every curve is sampled at `samples` points; each change of state between
    neighbouring samples is then pinned down by `refine` rounds of bisection
    (2**-12 of a sample gap), all transitions of all curves at once. Returns,
    per curve, a list of 1D arrays of t values (run end points included).
    """
    params = np.asarray(params)
    m = len(params)
    ts = np.linspace(t0, t1, samples)
    P = np.repeat(params, samples, axis=0)
    T = np.tile(ts, m)
    mask = predicate(P, T).reshape(m, samples)
    ci, si = np.nonzero(mask[:, 1:] != mask[:, :-1])
    lo = ts[si].copy()
    hi = ts[si + 1].copy()
    lo_state = mask[ci, si]
    pc = params[ci]
    for _ in range(refine):
        mid = 0.5 * (lo + hi)
        st = predicate(pc, mid)
        same = st == lo_state
        lo = np.where(same, mid, lo)
        hi = np.where(same, hi, mid)
    # Take the end of the bracket that is on the "true" side.
    cross = np.where(lo_state, lo, hi)
    crossing = {}
    for c, s, x in zip(ci.tolist(), si.tolist(), cross.tolist()):
        crossing[(c, s)] = x
    out = []
    for c in range(m):
        row = mask[c]
        runs = []
        if row.any():
            pad = np.concatenate([[False], row, [False]])
            starts = np.flatnonzero(pad[1:] & ~pad[:-1])
            ends = np.flatnonzero(pad[:-1] & ~pad[1:]) - 1
            for a, b in zip(starts.tolist(), ends.tolist()):
                tt = ts[a:b + 1]
                if a > 0:
                    tt = np.concatenate([[crossing[(c, a - 1)]], tt])
                if b < samples - 1:
                    tt = np.concatenate([tt, [crossing[(c, b)]]])
                if len(tt) >= 2:
                    runs.append(tt)
        out.append(runs)
    return out
