"""Pen-travel optimisation: the order and direction in which strokes are drawn.

A plot is a list of strokes. The pen has to be lifted and carried from the end
of one stroke to the start of the next, and on a busy drawing that wasted
"pen-up" travel can be longer than the drawing itself. Choosing the order is a
travelling-salesman problem with a twist: each stroke can be drawn from either
end. Two classic heuristics, both deterministic:

1. greedy nearest neighbour: from where the pen is, go to the closest unused
   stroke end (so a stroke is reversed if its tail is closer than its head);
2. 2-opt: repeatedly reverse a run of consecutive strokes (order and
   direction) when that shortens the two jumps at the run's boundaries.

Neither changes any stroke's geometry, only order and direction.
"""
import numpy as np

HOME = (0.0, 0.0)


def _d(a, b):
    return np.hypot(a[..., 0] - b[..., 0], a[..., 1] - b[..., 1])


def travel_length(paths, home=HOME):
    """Pen-up distance: home -> first stroke, between strokes, last -> home."""
    if not paths:
        return 0.0
    home = np.asarray(home, dtype=float)
    s = np.array([p[0] for p in paths])
    e = np.array([p[-1] for p in paths])
    return float(_d(home, s[0]) + _d(e[:-1], s[1:]).sum() + _d(e[-1], home))


def greedy_order(S, E, home=HOME):
    """Nearest-neighbour tour over stroke end points.

    Returns (order, flip): stroke indices in drawing order, and whether each
    is drawn backwards. End points live in a uniform grid with about two per
    cell, so "nearest unused end" is a search over a few cells instead of all
    2n ends; the grid is what makes this near-linear instead of quadratic.
    """
    n = len(S)
    if n == 0:
        return np.zeros(0, dtype=int), np.zeros(0, dtype=bool)
    P = np.vstack([S, E])               # end id i<n: head of i; i>=n: tail of i-n
    px = P[:, 0].tolist()
    py = P[:, 1].tolist()
    x0 = float(P[:, 0].min())
    y0 = float(P[:, 1].min())
    w = float(P[:, 0].max()) - x0
    h = float(P[:, 1].max()) - y0
    cs = max(np.sqrt(max(w * h, 1e-9) / n), max(w, h) / 2000.0, 1e-6)
    inv = 1.0 / cs
    cells = {}
    for i in range(2 * n):
        cells.setdefault((int((px[i] - x0) * inv), int((py[i] - y0) * inv)), []).append(i)
    used = [False] * n
    alive = np.ones(2 * n, dtype=bool)   # only for the brute-force fallback
    PX, PY = P[:, 0], P[:, 1]
    MAX_RING = 6

    def nearest(x, y):
        cx = int(np.floor((x - x0) * inv))
        cy = int(np.floor((y - y0) * inv))
        best, bd = -1, float("inf")
        for r in range(MAX_RING + 1):
            if r == 0:
                keys = ((cx, cy),)
            else:
                keys = [(cx + i, cy - r) for i in range(-r, r + 1)]
                keys += [(cx + i, cy + r) for i in range(-r, r + 1)]
                keys += [(cx - r, cy + j) for j in range(-r + 1, r)]
                keys += [(cx + r, cy + j) for j in range(-r + 1, r)]
            for k in keys:
                lst = cells.get(k)
                if not lst:
                    continue
                dirty = False
                for e in lst:
                    if used[e if e < n else e - n]:
                        dirty = True
                        continue
                    dx = px[e] - x
                    dy = py[e] - y
                    dd = dx * dx + dy * dy
                    if dd < bd or (dd == bd and e < best):
                        bd, best = dd, e
                if dirty:   # drop dead ends so cells shrink as we go
                    cells[k] = [e for e in lst if not used[e if e < n else e - n]]
            # Anything in ring r+1 or beyond is at least r cells away.
            if best >= 0 and bd <= (r * cs) ** 2:
                return best
        # Sparse neighbourhood (e.g. jumping to a far cluster): exact scan.
        dd = (PX - x) ** 2 + (PY - y) ** 2
        dd[~alive] = np.inf
        return int(np.argmin(dd))

    order = np.empty(n, dtype=int)
    flip = np.zeros(n, dtype=bool)
    x, y = float(home[0]), float(home[1])
    for k in range(n):
        e = nearest(x, y)
        i = e if e < n else e - n
        used[i] = True
        alive[i] = alive[i + n] = False
        order[k] = i
        flip[k] = e >= n
        other = i + n if e < n else i     # we leave from the opposite end
        x, y = px[other], py[other]
    return order, flip


def two_opt(S, E, order, flip, home=HOME, max_evals=None):
    """2-opt with stroke reversal, starting from the tour (order, flip).

    Positions 1..n hold the strokes, 0 and n+1 are the fixed home point.
    Reversing positions a..b flips every stroke in the run, so the jumps
    inside the run keep their length and only the two boundary jumps change;
    that makes the gain of every possible run ending at a given jump a single
    vectorised expression. Jumps are visited longest-first, a fixed number of
    times (not a time limit), so the result is deterministic.
    """
    n = len(order)
    if n < 2:
        return order, flip
    home = np.asarray(home, dtype=float)
    order = order.copy()
    flip = flip.copy()
    s = np.where(flip[:, None], E[order], S[order])
    e = np.where(flip[:, None], S[order], E[order])
    PS = np.vstack([home, s, home])
    PE = np.vstack([home, e, home])
    if max_evals is None:
        # Each evaluation costs O(n); cap total work at ~3e7 point distances.
        max_evals = int(min(6 * (n + 1), max(300, 3e7 / n)))
    evals = 0
    improved = True
    while improved and evals < max_evals:
        improved = False
        J = _d(PE[:-1], PS[1:])            # J[k]: jump into position k+1
        for c in np.argsort(-J, kind="stable"):
            if evals >= max_evals:
                break
            i = int(c) + 1                 # the jump (i-1) -> i
            Ji = J[i - 1]
            if Ji < 1e-9:
                continue
            evals += 1
            best, move = -1e-9, None
            if i <= n:                     # reverse i..j for j in i..n
                j = np.arange(i, n + 1)
                dA = _d(PE[i - 1], PE[j]) + _d(PS[i], PS[j + 1]) - Ji - J[j]
                k = int(np.argmin(dA))
                if dA[k] < best:
                    best, move = dA[k], (i, int(j[k]))
            if i >= 2:                     # reverse j..i-1 for j in 1..i-1
                j = np.arange(1, i)
                dB = _d(PE[j - 1], PE[i - 1]) + _d(PS[j], PS[i]) - J[j - 1] - Ji
                k = int(np.argmin(dB))
                if dB[k] < best:
                    best, move = dB[k], (int(j[k]), i - 1)
            if move is None:
                continue
            a, b = move
            seg_s = PE[a:b + 1][::-1].copy()
            seg_e = PS[a:b + 1][::-1].copy()
            PS[a:b + 1] = seg_s
            PE[a:b + 1] = seg_e
            order[a - 1:b] = order[a - 1:b][::-1].copy()
            flip[a - 1:b] = ~flip[a - 1:b][::-1]
            J = _d(PE[:-1], PS[1:])
            improved = True
    return order, flip


def apply_order(paths, order, flip):
    return [paths[i][::-1] if f else paths[i] for i, f in zip(order, flip)]


def optimise(paths, home=HOME, two_opt_pass=True):
    """Reorder and reverse strokes to shorten pen-up travel.

    Returns (new_paths, info). Guarantee: the result is never worse than the
    input order, because the input order is itself a candidate.
    """
    n = len(paths)
    before = travel_length(paths, home)
    info = {"before": before, "greedy": before, "after": before}
    if n < 2:
        return list(paths), info
    S = np.array([p[0] for p in paths], dtype=float)
    E = np.array([p[-1] for p in paths], dtype=float)
    order, flip = greedy_order(S, E, home)
    cand = apply_order(paths, order, flip)
    greedy = travel_length(cand, home)
    info["greedy"] = greedy
    if greedy > before:                   # rare, but keep the promise
        order, flip = np.arange(n), np.zeros(n, dtype=bool)
        cand = list(paths)
    best = min(greedy, before)
    if two_opt_pass:
        o2, f2 = two_opt(S, E, order, flip, home)
        cand2 = apply_order(paths, o2, f2)
        t2 = travel_length(cand2, home)
        if t2 <= best:
            cand, best = cand2, t2
    info["after"] = best
    return cand, info
