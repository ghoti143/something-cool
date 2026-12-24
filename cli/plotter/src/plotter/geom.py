"""Stroke geometry: clipping, simplification, merging.

Everything here works on polylines stored as (N, 2) float arrays in
millimetres, page coordinates (origin top-left, y down, like SVG).
"""
import numpy as np


def path_length(p):
    """Length of one polyline in mm."""
    if len(p) < 2:
        return 0.0
    d = np.diff(p, axis=0)
    return float(np.hypot(d[:, 0], d[:, 1]).sum())


def total_length(paths):
    return float(sum(path_length(p) for p in paths))


def clip_polyline(pts, rect):
    """Clip one polyline to an axis-aligned rectangle (xmin, ymin, xmax, ymax).

    Liang-Barsky, vectorised over all segments at once: each segment is the
    parametric line P0 + t*(P1-P0), t in [0, 1], and each of the four edges
    trims the [t0, t1] interval. A polyline that leaves and re-enters the
    rectangle comes back as several pieces, which is why a list is returned.
    """
    pts = np.asarray(pts, dtype=float)
    if len(pts) < 2:
        return []
    xmin, ymin, xmax, ymax = rect
    x, y = pts[:, 0], pts[:, 1]
    # Fast path: most strokes never touch the margin.
    if x.min() >= xmin and x.max() <= xmax and y.min() >= ymin and y.max() <= ymax:
        return [pts]
    if x.max() < xmin or x.min() > xmax or y.max() < ymin or y.min() > ymax:
        return []

    p0 = pts[:-1]
    d = pts[1:] - p0
    n = len(d)
    t0 = np.zeros(n)
    t1 = np.ones(n)
    ok = np.ones(n, dtype=bool)
    edges = ((-d[:, 0], p0[:, 0] - xmin), (d[:, 0], xmax - p0[:, 0]),
             (-d[:, 1], p0[:, 1] - ymin), (d[:, 1], ymax - p0[:, 1]))
    with np.errstate(divide="ignore", invalid="ignore"):
        for p, q in edges:
            # Parallel to this edge and on its outside: nothing survives.
            ok &= ~((p == 0) & (q < 0))
            r = q / p
            t0 = np.where(p < 0, np.maximum(t0, r), t0)   # entering
            t1 = np.where(p > 0, np.minimum(t1, r), t1)   # leaving
    ok &= t0 < t1
    if not ok.any():
        return []

    a = p0 + t0[:, None] * d
    b = p0 + t1[:, None] * d
    # Untrimmed ends must be the original vertices bit-for-bit, so that
    # consecutive segments still share a point and can be chained.
    a[t0 == 0] = p0[t0 == 0]
    b[t1 == 1] = pts[1:][t1 == 1]
    # Segment i continues the piece started by segment i-1 only if neither
    # was trimmed at their shared vertex.
    cont = np.zeros(n, dtype=bool)
    cont[1:] = ok[1:] & ok[:-1] & (t1[:-1] == 1) & (t0[1:] == 0)
    starts = np.flatnonzero(ok & ~cont)
    ends = np.flatnonzero(ok & ~np.append(cont[1:], False))
    out = []
    for s, e in zip(starts, ends):
        piece = np.vstack([a[s:s + 1], pts[s + 1:e + 1], b[e:e + 1]])
        # Kill 1e-16 overshoot from the divisions so "inside" is exact.
        np.clip(piece[:, 0], xmin, xmax, out=piece[:, 0])
        np.clip(piece[:, 1], ymin, ymax, out=piece[:, 1])
        out.append(piece)
    return out


def clip_paths(paths, rect):
    out = []
    for p in paths:
        out.extend(clip_polyline(p, rect))
    return out


def point_segment_distance(pts, a, b):
    """Distance from each point to the segment a-b (not the infinite line)."""
    d = b - a
    l2 = float(d @ d)
    if l2 == 0.0:
        return np.hypot(pts[:, 0] - a[0], pts[:, 1] - a[1])
    t = np.clip(((pts - a) @ d) / l2, 0.0, 1.0)
    proj = a + t[:, None] * d
    return np.hypot(pts[:, 0] - proj[:, 0], pts[:, 1] - proj[:, 1])


def rdp(pts, eps):
    """Ramer-Douglas-Peucker simplification.

    Keeps the end points, and guarantees every dropped vertex lies within
    `eps` of the segment that replaced it. Iterative (explicit stack) because
    a harmonograph stroke has ~100k vertices and would blow the recursion
    limit; the distance test is vectorised per span.
    """
    pts = np.asarray(pts, dtype=float)
    n = len(pts)
    if n < 3 or eps <= 0:
        return pts
    keep = np.zeros(n, dtype=bool)
    keep[0] = keep[-1] = True
    stack = [(0, n - 1)]
    while stack:
        a, b = stack.pop()
        if b - a < 2:
            continue
        dist = point_segment_distance(pts[a + 1:b], pts[a], pts[b])
        i = int(np.argmax(dist))
        if dist[i] > eps:
            k = a + 1 + i
            keep[k] = True
            stack.append((a, k))
            stack.append((k, b))
    return pts[keep]


def simplify_paths(paths, eps):
    return [rdp(p, eps) for p in paths]


def merge_paths(paths, tol=0.05):
    """Join strokes whose end points coincide (within `tol` mm).

    Clipping and hidden-line removal cut curves into pieces; two pieces that
    meet end-to-end should be one pen stroke, not a lift and a drop on the
    same spot. End points are bucketed on a `tol` grid and the 3x3
    neighbourhood is searched, so matching is O(n) overall.
    """
    paths = [np.asarray(p, dtype=float) for p in paths if len(p) >= 2]
    n = len(paths)
    if n < 2:
        return paths
    inv = 1.0 / tol
    buckets = {}

    def key(pt):
        return (int(np.floor(pt[0] * inv)), int(np.floor(pt[1] * inv)))

    for i, p in enumerate(paths):
        buckets.setdefault(key(p[0]), []).append((i, 0))
        buckets.setdefault(key(p[-1]), []).append((i, 1))
    used = [False] * n
    tol2 = tol * tol

    def find(pt):
        kx, ky = key(pt)
        best = None
        bd = tol2
        for ix in (kx - 1, kx, kx + 1):
            for iy in (ky - 1, ky, ky + 1):
                for (j, end) in buckets.get((ix, iy), ()):
                    if used[j]:
                        continue
                    q = paths[j][0] if end == 0 else paths[j][-1]
                    dd = (q[0] - pt[0]) ** 2 + (q[1] - pt[1]) ** 2
                    if dd <= bd:
                        bd = dd
                        best = (j, end)
        return best

    out = []
    for i in range(n):
        if used[i]:
            continue
        used[i] = True
        chain = [paths[i]]
        # Grow forwards from the tail, then backwards from the head.
        while True:
            hit = find(chain[-1][-1])
            if hit is None:
                break
            j, end = hit
            used[j] = True
            chain.append(paths[j] if end == 0 else paths[j][::-1])
        while True:
            hit = find(chain[0][0])
            if hit is None:
                break
            j, end = hit
            used[j] = True
            chain.insert(0, paths[j] if end == 1 else paths[j][::-1])
        if len(chain) == 1:
            out.append(chain[0])
        else:
            parts = [chain[0]] + [c[1:] for c in chain[1:]]
            out.append(np.vstack(parts))
    return out


def circle(cx, cy, r, n=None):
    """Closed polygonal circle; n defaults to ~0.25 mm chords."""
    if n is None:
        n = max(12, int(np.ceil(2 * np.pi * r / 0.25)))
    t = np.linspace(0.0, 2 * np.pi, n + 1)
    return np.column_stack([cx + r * np.cos(t), cy + r * np.sin(t)])
