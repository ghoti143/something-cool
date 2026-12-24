"""Implicit-surface mesher: marching tetrahedra on a regular grid.

Why tetrahedra rather than classic marching cubes: a cube has ambiguous sign
patterns that need care to avoid holes, whereas a linear function on a
tetrahedron has a planar level set, so the cases are trivial and the result is
*provably* a closed manifold as long as no sample is exactly zero.  Each cube is
split into six tetrahedra along its main diagonal (the Kuhn split), which lines
up across neighbouring cubes without any parity tricks.

Speed comes from only ever touching cubes the surface passes through (found
with eight boolean views of the sign grid) and from emitting each of the
6 x 14 cases as one numpy gather.  Vertices are welded by construction: a cut
point is named by the grid edge it lies on, so neighbours agree on its index.
"""
from __future__ import annotations

import itertools

import numpy as np

from .mesh import Mesh

# Cube corner c has offset (c>>2 & 1, c>>1 & 1, c & 1).
_CORNER = np.array([[(c >> 2) & 1, (c >> 1) & 1, c & 1] for c in range(8)])


def _kuhn_tets():
    """Six tetrahedra, each a monotone path 000 -> 111 taking the axes in some order."""
    tets = []
    for perm in itertools.permutations(range(3)):
        c, path = [0, 0, 0], [0]
        for ax in perm:
            c[ax] = 1
            path.append(c[0] * 4 + c[1] * 2 + c[2])
        tets.append(path)
    return tets


def _build_table():
    """For each tetrahedron and inside/outside pattern, the triangles to emit.

    A triangle corner is a cube edge (pair of cube corners).  Winding is decided
    once, here, using edge midpoints: the cut polygon must face from the inside
    corners toward the outside ones.  Sliding a cut point along its edge can
    never flip the triangle, so the table is right for every field value.
    """
    table = []
    for tet in _kuhn_tets():
        p = _CORNER[tet].astype(float)
        cases = {}
        for mask in range(1, 15):
            ins = [i for i in range(4) if mask >> i & 1]
            outs = [i for i in range(4) if not mask >> i & 1]
            if len(ins) == 1:
                tris = [[(ins[0], o) for o in outs]]
            elif len(ins) == 3:
                tris = [[(i, outs[0]) for i in ins]]
            else:
                (a, b), (c, d) = ins, outs
                quad = [(a, c), (a, d), (b, d), (b, c)]
                tris = [[quad[0], quad[1], quad[2]], [quad[0], quad[2], quad[3]]]
            outward = p[outs].mean(axis=0) - p[ins].mean(axis=0)
            fixed = []
            for tri in tris:
                m = [(p[u] + p[w]) / 2 for u, w in tri]
                if np.dot(np.cross(m[1] - m[0], m[2] - m[0]), outward) < 0:
                    tri = [tri[0], tri[2], tri[1]]
                fixed.append([(min(tet[u], tet[w]), max(tet[u], tet[w])) for u, w in tri])
            cases[mask] = fixed
        table.append((tet, cases))
    return table


_TABLE = _build_table()


def marching_tetrahedra(field: np.ndarray, origin, spacing: float, clamp: float = 0.08) -> Mesh:
    """Extract the surface field == 0; field < 0 is material.

    `clamp` keeps every cut point at least that fraction of a cell away from
    the grid nodes.  It moves the surface by a hair but rules out zero-area
    triangles and vertices that collapse together once rounded to float32.
    """
    f = np.array(field, dtype=np.float32, copy=True)
    if f.ndim != 3 or min(f.shape) < 2:
        raise ValueError("field must be a 3-D grid")
    f[f == 0] = np.float32(1e-20)     # an exact zero would make a degenerate case
    inside = f < 0
    edge_hit = (inside[0].any() or inside[-1].any() or inside[:, 0].any()
                or inside[:, -1].any() or inside[:, :, 0].any() or inside[:, :, -1].any())
    if edge_hit:
        raise ValueError("the solid touches the edge of the sampling grid; add padding")
    nx, ny, nz = f.shape
    off = (_CORNER[:, 0] * ny + _CORNER[:, 1]) * nz + _CORNER[:, 2]

    # Cubes whose eight corners are not all on the same side.
    cnt = np.zeros((nx - 1, ny - 1, nz - 1), dtype=np.uint8)
    for di, dj, dk in _CORNER:
        cnt += inside[di:nx - 1 + di, dj:ny - 1 + dj, dk:nz - 1 + dk]
    ci, cj, ck = np.nonzero((cnt > 0) & (cnt < 8))
    if len(ci) == 0:
        raise ValueError("the field has no surface inside the grid")
    base = (ci.astype(np.int64) * ny + cj) * nz + ck
    ins = inside.ravel()[base[:, None] + off[None, :]]          # (cubes, 8)

    keys = []
    for tet, cases in _TABLE:
        mask = (ins[:, tet[0]].astype(np.uint8) | (ins[:, tet[1]] << 1)
                | (ins[:, tet[2]] << 2) | (ins[:, tet[3]] << 3))
        for m, tris in cases.items():
            sel = np.flatnonzero(mask == m)
            if len(sel) == 0:
                continue
            b = base[sel]
            for tri in tris:
                # Edge name: lower grid node * 8 + direction code (1..7).
                keys.append(np.stack([(b + off[lo]) * 8 + (hi - lo) for lo, hi in tri], axis=1))
    keys = np.concatenate(keys)
    uniq, inv = np.unique(keys.ravel(), return_inverse=True)
    faces = inv.reshape(-1, 3)

    lo = uniq >> 3
    d = uniq & 7
    flat = f.ravel()
    f0 = flat[lo].astype(np.float64)
    f1 = flat[lo + off[d]].astype(np.float64)
    t = np.clip(f0 / (f0 - f1), clamp, 1 - clamp)
    ijk = np.stack(np.unravel_index(lo, f.shape), axis=1).astype(np.float64)
    pos = (ijk + t[:, None] * _CORNER[d]) * spacing + np.asarray(origin, dtype=np.float64)
    return Mesh(pos, faces)


class Grid:
    """A padded sampling box; x, y, z broadcast against each other to a 3-D grid."""

    def __init__(self, lo, hi, spacing: float, pad: int = 3):
        lo = np.asarray(lo, dtype=np.float64) - pad * spacing
        hi = np.asarray(hi, dtype=np.float64) + pad * spacing
        self.spacing = float(spacing)
        self.shape = tuple(int(np.ceil((hi[k] - lo[k]) / spacing)) + 1 for k in range(3))
        self.origin = lo
        ax = [(lo[k] + spacing * np.arange(self.shape[k])).astype(np.float32) for k in range(3)]
        self.x = ax[0][:, None, None]
        self.y = ax[1][None, :, None]
        self.z = ax[2][None, None, :]

    @property
    def cells(self) -> int:
        return int(np.prod(self.shape))

    def mesh(self, field: np.ndarray) -> Mesh:
        return marching_tetrahedra(np.broadcast_to(field, self.shape), self.origin, self.spacing)
