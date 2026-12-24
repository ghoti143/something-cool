"""Circuit: a made-up circuit board grown on a grid.

The sheet is split recursively into blocks; a block gets a chip. Every chip
pin then grows a trace, all traces advancing one grid step per round like a
crystal, turning only by 45 degrees. Neighbouring pins share their sequence
of turns, which is what produces the parallel bundles. A trace that runs out
of room ends in a via. No two traces ever touch or cross: every grid node is
owned by one trace, and a diagonal step is refused if the other diagonal of
the same grid square is taken.
"""
import numpy as np

from ..geom import circle
from ..pipeline import Layer

TITLE = "Circuit"
ORIENTATION = "portrait"

DIRS = [(1, 0), (1, 1), (0, 1), (-1, 1), (-1, 0), (-1, -1), (0, -1), (1, -1)]


def _split(rng, x0, y0, x1, y1, depth, out):
    """Recursive binary split of the node rectangle [x0, x1) x [y0, y1)."""
    w, h = x1 - x0, y1 - y0
    if depth == 0 or (w < 26 and h < 26) or (depth < 3 and rng.random() < 0.12):
        out.append((x0, y0, x1, y1))
        return
    if w > h:
        c = x0 + int(w * rng.uniform(0.36, 0.64))
        _split(rng, x0, y0, c, y1, depth - 1, out)
        _split(rng, c, y0, x1, y1, depth - 1, out)
    else:
        c = y0 + int(h * rng.uniform(0.36, 0.64))
        _split(rng, x0, y0, x1, c, depth - 1, out)
        _split(rng, x0, c, x1, y1, depth - 1, out)


class Walker:
    __slots__ = ("x", "y", "d0", "d", "pts", "turns", "limit", "cone", "alive", "since", "pad")

    def __init__(self, x, y, d, turns, limit, cone, pad):
        self.x, self.y, self.d0, self.d = x, y, d, d
        self.pts = [(x, y)]
        self.turns = turns        # shared list of turn decisions (a "bus")
        self.limit = limit
        self.cone = cone          # how far the heading may stray from d0, in 45s
        self.alive = True
        self.since = 0            # steps since the last turn
        self.pad = pad            # radius of the pad the trace starts on


def generate(rng, W, H, margin):
    g = 2.0                                        # grid pitch, mm
    cols = int((W - 2 * margin - 2) / g)
    rows = int((H - 2 * margin - 2) / g)
    x_off = (W - (cols - 1) * g) / 2
    y_off = (H - (rows - 1) * g) / 2

    def mm(p):
        return (x_off + p[0] * g, y_off + p[1] * g)

    occ = [[False] * rows for _ in range(cols)]
    diag = {}                                      # grid square -> which diagonal is used
    chips, traces = [], []
    walkers = []

    def free(x, y):
        return 0 <= x < cols and 0 <= y < rows and not occ[x][y]

    blocks = []
    _split(rng, 0, 0, cols, rows, 5, blocks)
    for (bx0, by0, bx1, by1) in blocks:
        bw, bh = bx1 - bx0, by1 - by0
        if bw < 13 or bh < 13 or rng.random() < 0.1:
            continue
        cw = int(rng.integers(4, max(5, min(bw - 9, 15))))
        chh = int(rng.integers(4, max(5, min(bh - 9, 15))))
        if rng.random() < 0.5:                    # long thin packages look right
            if cw > chh:
                chh = max(3, chh // 2)
            else:
                cw = max(3, cw // 2)
        x0 = bx0 + int(rng.integers(4, bw - cw - 3))
        y0 = by0 + int(rng.integers(4, bh - chh - 3))
        x1, y1 = x0 + cw, y0 + chh                # body covers nodes x0..x1, y0..y1
        for x in range(x0 - 1, x1 + 2):
            for y in range(y0 - 1, y1 + 2):
                if 0 <= x < cols and 0 <= y < rows:
                    occ[x][y] = True
        # Body outline, an inner frame, the pin-1 dot and a few "label" bars.
        e = 0.42
        ax, ay = mm((x0 - e, y0 - e))
        bx, by = mm((x1 + e, y1 + e))
        chips.append(np.array([(ax, ay), (bx, ay), (bx, by), (ax, by), (ax, ay)]))
        i = 0.55 * g
        if bx - ax > 4 * i and by - ay > 4 * i:
            chips.append(np.array([(ax + i, ay + i), (bx - i, ay + i), (bx - i, by - i),
                                   (ax + i, by - i), (ax + i, ay + i)]))
            chips.append(circle(ax + 2.1 * i, ay + 2.1 * i, 0.45, 14))
            ly = (ay + by) / 2
            for k in range(int(rng.integers(1, 4))):
                yy = ly - 0.5 + k * 1.0
                if yy < by - 1.6 * i:
                    chips.append(np.array([(ax + 3.4 * i, yy),
                                           (ax + 3.4 * i + (bx - ax - 5 * i) * rng.uniform(0.4, 1.0), yy)]))
        # Pins: on the two long sides (DIP) or all four (quad).
        quad = rng.random() < 0.45
        sides = []
        if quad or cw >= chh:
            sides += [[(x, y0 - 1, 6) for x in range(x0, x1 + 1)],
                      [(x, y1 + 1, 2) for x in range(x0, x1 + 1)]]
        if quad or chh > cw:
            sides += [[(x0 - 1, y, 4) for y in range(y0, y1 + 1)],
                      [(x1 + 1, y, 0) for y in range(y0, y1 + 1)]]
        for side in sides:
            k = 0
            while k < len(side):
                n = int(rng.integers(2, 7))       # pins in this bus
                turns = []
                run = int(rng.integers(10, 55))
                for (px, py, d) in side[k:k + n]:
                    dx, dy = DIRS[d]
                    # Stub from the body edge out to the pad, and the pad.
                    sx, sy = mm((px - dx * (1 - e), py - dy * (1 - e)))
                    qx, qy = mm((px, py))
                    chips.append(np.array([(sx, sy), (qx - dx * 0.5, qy - dy * 0.5)]))
                    chips.append(circle(qx, qy, 0.5, 14))
                    wk = Walker(px, py, d, turns, run + int(rng.integers(-3, 9)), 1, 0.5)
                    walkers.append(wk)
                k += n

    def grow(ws):
        """Advance all walkers in lockstep until none can move."""
        active = list(ws)
        step = 0
        while active:
            nxt = []
            for wk in active:
                tl = wk.turns
                while len(tl) <= step:
                    tl.append(int(rng.choice([0, 0, 0, 0, 0, 0, 0, 1, -1])))
                want = tl[step] if wk.since >= 2 else 0
                moved = False
                for turn in (want, 0, 1, -1):
                    d = (wk.d + turn) % 8
                    rel = (d - wk.d0 + 4) % 8 - 4
                    if abs(rel) > wk.cone:
                        continue
                    dx, dy = DIRS[d]
                    nx, ny = wk.x + dx, wk.y + dy
                    if not free(nx, ny):
                        continue
                    if dx and dy:
                        sq = (min(wk.x, nx), min(wk.y, ny))
                        kind = dx * dy
                        if diag.get(sq, kind) != kind:
                            continue               # would cross another trace
                        diag[sq] = kind
                    occ[nx][ny] = True
                    wk.since = 0 if d != wk.d else wk.since + 1
                    wk.x, wk.y, wk.d = nx, ny, d
                    wk.pts.append((nx, ny))
                    moved = True
                    break
                if moved and len(wk.pts) <= wk.limit:
                    nxt.append(wk)
            active = nxt
            step += 1

    grow(walkers)

    # Loose traces fill the space the chips left over: via to via.
    for _ in range(3):
        extra = []
        for _ in range(140):
            x, y = int(rng.integers(cols)), int(rng.integers(rows))
            if not free(x, y):
                continue
            occ[x][y] = True
            extra.append(Walker(x, y, int(rng.integers(8)), [], int(rng.integers(8, 46)), 2, 0.62))
        grow(extra)
        walkers += extra

    vias = []
    for wk in walkers:
        pts = np.array([mm(p) for p in wk.pts])
        if len(pts) < 2:
            if wk.pad > 0.55:                      # a loose walker that never moved
                vias.append(circle(pts[0][0], pts[0][1], 0.62, 16))
            continue
        # Trim both ends so the line meets its pad and via rings at the edge
        # instead of running through to the centre.
        for end, rad in ((0, wk.pad), (-1, 0.62)):
            a = pts[end]
            b = pts[1] if end == 0 else pts[-2]
            v = b - a
            pts[end] = a + v * (rad / np.hypot(v[0], v[1]))
        traces.append(pts)
        vx, vy = mm(wk.pts[-1])
        vias.append(circle(vx, vy, 0.62, 16))
        if wk.pad > 0.55:
            vx, vy = mm(wk.pts[0])
            vias.append(circle(vx, vy, 0.62, 16))
    return [Layer("teal", traces), Layer("black", chips + vias)]
