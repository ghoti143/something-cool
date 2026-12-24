"""Triangle mesh container plus the checks that decide whether it is printable.

A slicer needs a *closed, oriented 2-manifold*: every edge shared by exactly two
triangles that traverse it in opposite directions, every vertex surrounded by a
single fan of triangles, and normals pointing out of the material.  Everything
here is vectorised numpy; there are no per-triangle Python loops.
"""
from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np


def connected_components(n: int, u: np.ndarray, v: np.ndarray) -> np.ndarray:
    """Label the components of an undirected graph with n nodes and edges u-v.

    Hook-and-compress union-find: each round hooks the larger root of every
    still-split edge onto the smaller one, then fully compresses.  Hooking only
    ever points a root at a smaller index, so no cycles can form.
    """
    parent = np.arange(n, dtype=np.int64)
    u = np.asarray(u, dtype=np.int64)
    v = np.asarray(v, dtype=np.int64)
    while True:
        pu, pv = parent[u], parent[v]
        split = pu != pv
        if not split.any():
            return parent
        # Only edges that are still split matter in later rounds.
        u, v, pu, pv = u[split], v[split], pu[split], pv[split]
        np.minimum.at(parent, np.maximum(pu, pv), np.minimum(pu, pv))
        while True:
            grand = parent[parent]
            if np.array_equal(grand, parent):
                break
            parent = grand


@dataclass
class Report:
    """Result of Mesh.check(); `ok` is the single printable / not printable bit."""
    vertices: int
    triangles: int
    edges: int
    boundary_edges: int        # edges used by one triangle only (holes)
    nonmanifold_edges: int     # edges used by three or more triangles
    misoriented_edges: int     # shared by two triangles that agree on direction
    nonmanifold_vertices: int  # vertices where two separate fans touch
    degenerate_triangles: int
    unused_vertices: int
    components: int
    euler: int
    genus: float               # total genus over all components
    volume: float              # mm^3, signed: positive means normals point out
    area: float                # mm^2
    bbox_min: np.ndarray = field(repr=False, default=None)
    bbox_max: np.ndarray = field(repr=False, default=None)

    @property
    def watertight(self) -> bool:
        return self.boundary_edges == 0 and self.nonmanifold_edges == 0

    @property
    def ok(self) -> bool:
        return (self.watertight and self.misoriented_edges == 0
                and self.nonmanifold_vertices == 0
                and self.degenerate_triangles == 0
                and self.unused_vertices == 0 and self.volume > 0)

    @property
    def size(self) -> np.ndarray:
        return self.bbox_max - self.bbox_min

    def problems(self) -> list[str]:
        out = []
        for name in ("boundary_edges", "nonmanifold_edges", "misoriented_edges",
                     "nonmanifold_vertices", "degenerate_triangles", "unused_vertices"):
            if getattr(self, name):
                out.append(f"{getattr(self, name)} {name.replace('_', ' ')}")
        if self.volume <= 0:
            out.append("signed volume is not positive (normals point inward)")
        return out


class Mesh:
    """Indexed triangle mesh. v: (n,3) float, f: (m,3) int, counter-clockwise from outside."""

    def __init__(self, v, f):
        self.v = np.ascontiguousarray(v, dtype=np.float64)
        self.f = np.ascontiguousarray(f, dtype=np.int64)

    # ---- measurements -------------------------------------------------
    def corners(self):
        return self.v[self.f[:, 0]], self.v[self.f[:, 1]], self.v[self.f[:, 2]]

    def face_cross(self) -> np.ndarray:
        """Un-normalised face normals; length is twice the triangle area."""
        a, b, c = self.corners()
        return np.cross(b - a, c - a)

    def area(self) -> float:
        return float(np.linalg.norm(self.face_cross(), axis=1).sum() / 2)

    def volume(self) -> float:
        """Signed volume by the divergence theorem (sum of origin tetrahedra).

        Computed about the centroid so that large offsets do not cost precision.
        """
        o = self.v.mean(axis=0)
        a, b, c = self.corners()
        return float(np.einsum("ij,ij->i", a - o, np.cross(b - o, c - o)).sum() / 6)

    def vertex_normals(self) -> np.ndarray:
        """Area-weighted average of the surrounding face normals (for shading)."""
        fc = self.face_cross()
        n = np.zeros_like(self.v)
        for k in range(3):
            for ax in range(3):
                n[:, ax] += np.bincount(self.f[:, k], weights=fc[:, ax], minlength=len(self.v))
        n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-30)
        return n

    # ---- topology -----------------------------------------------------
    def component_labels(self) -> np.ndarray:
        """Per-vertex label; vertices joined by an edge share a label."""
        f = self.f
        return connected_components(len(self.v), np.concatenate([f[:, 0], f[:, 1]]),
                                    np.concatenate([f[:, 1], f[:, 2]]))

    def check(self) -> Report:
        v, f = self.v, self.f
        nv, nf = len(v), len(f)
        # Directed half-edges a->b, one per triangle side, packed into one int.
        a = f.ravel()
        b = f[:, [1, 2, 0]].ravel()
        lo, hi = np.minimum(a, b), np.maximum(a, b)
        und = lo * nv + hi
        forward = a < b
        order = np.argsort(und, kind="stable")
        und_s, fwd_s = und[order], forward[order]
        starts = np.flatnonzero(np.r_[True, und_s[1:] != und_s[:-1]])
        counts = np.diff(np.r_[starts, len(und_s)])
        n_fwd = np.add.reduceat(fwd_s.astype(np.int64), starts)
        boundary = int((counts == 1).sum())
        nonmanifold = int((counts > 2).sum())
        # A properly oriented interior edge is walked once each way.
        misoriented = int(((counts == 2) & (n_fwd != 1)).sum())
        n_edges = len(starts)

        # Vertex manifoldness.  Half-edge h leaves corner h of its triangle, so
        # "step to the previous half-edge, then cross to its twin" walks from one
        # corner to the next round the same vertex.  That is a permutation of
        # the corners whose cycles are the fans of triangles round each vertex.
        # A sound vertex has one fan; a pinch (two cones touching) has two.
        # Cycles are counted by pointer doubling: after k rounds each corner
        # knows the smallest index within 2^k steps.
        nonmanifold_vertices = 0
        if boundary == 0 and nonmanifold == 0:
            pair = order.reshape(-1, 2)
            twin = np.empty(3 * nf, dtype=np.int64)
            twin[pair[:, 0]], twin[pair[:, 1]] = pair[:, 1], pair[:, 0]
            h = np.arange(3 * nf)
            step = twin[h - h % 3 + (h + 2) % 3]
            label = h.copy()
            longest = int(np.bincount(a, minlength=nv).max())
            reach = 1
            while reach < longest:
                label = np.minimum(label, label[step])
                step = step[step]
                reach *= 2
            fans = int((label == h).sum())
            nonmanifold_vertices = fans - int(np.bincount(a, minlength=nv).astype(bool).sum())

        fc = np.linalg.norm(self.face_cross(), axis=1)
        degenerate = int((fc <= 1e-12).sum()) + int(
            ((f[:, 0] == f[:, 1]) | (f[:, 1] == f[:, 2]) | (f[:, 0] == f[:, 2])).sum())
        used = np.zeros(nv, dtype=bool)
        used[a] = True
        labels = self.component_labels()
        comps = len(np.unique(labels[used]))
        euler = int(used.sum()) - n_edges + nf
        return Report(
            vertices=nv, triangles=nf, edges=n_edges, boundary_edges=boundary,
            nonmanifold_edges=nonmanifold, misoriented_edges=misoriented,
            nonmanifold_vertices=int(nonmanifold_vertices),
            degenerate_triangles=degenerate, unused_vertices=int((~used).sum()),
            components=comps, euler=euler, genus=(2 * comps - euler) / 2,
            volume=self.volume(), area=float(fc.sum() / 2),
            bbox_min=v.min(axis=0), bbox_max=v.max(axis=0))

    # ---- editing ------------------------------------------------------
    def keep_largest_component(self) -> tuple["Mesh", int]:
        """Drop every shell except the one with most triangles.

        Thin features that fall below the sampling grid can show up as loose
        crumbs or sealed bubbles; a printer wants one body.  Returns the cleaned
        mesh and how many shells were thrown away, so callers can report it.
        """
        labels = self.component_labels()[self.f[:, 0]]
        uniq, counts = np.unique(labels, return_counts=True)
        if len(uniq) == 1:
            return self, 0
        keep = labels == uniq[np.argmax(counts)]
        f = self.f[keep]
        used = np.unique(f)
        remap = np.full(len(self.v), -1, dtype=np.int64)
        remap[used] = np.arange(len(used))
        return Mesh(self.v[used], remap[f]), len(uniq) - 1

    def centroid(self) -> np.ndarray:
        """Centre of mass of the enclosed solid (uniform density)."""
        o = self.v.mean(axis=0)
        a, b, c = (x - o for x in self.corners())
        vol6 = np.einsum("ij,ij->i", a, np.cross(b, c))
        return o + ((a + b + c) / 4 * vol6[:, None]).sum(axis=0) / vol6.sum()

    def settled(self) -> "Mesh":
        """Turn the solid into a pose it would rest in if put down on a table.

        The height of the centre of mass above the lowest point is the
        potential energy; this walks downhill in it by tipping the body about
        its contact point, halving the step whenever a tip would raise it.
        Deterministic, and it ends in a stable pose (a local minimum), which is
        also a sensible way up for printing.
        """
        centre = self.centroid()
        # Only vertices that stick out furthest in some direction can ever touch
        # the table; a few hundred fixed directions pick those out.
        dirs = np.random.default_rng(0).normal(size=(500, 3))
        support = np.unique(np.concatenate(
            [np.argmax(dirs[i:i + 50] @ self.v.T, axis=1) for i in range(0, len(dirs), 50)]))
        v = self.v[support] - centre
        total = np.eye(3)
        height = -v[:, 2].min()
        step = np.deg2rad(8.0)
        while step > 1e-4:
            contact = v[np.argmin(v[:, 2])]
            off = -contact[:2]
            d = np.linalg.norm(off)
            if d < 1e-6:
                break
            ax = np.array([-off[1], off[0], 0.0]) / d
            best = None
            for sign in (1, -1):
                c, s = np.cos(sign * step), np.sin(sign * step)
                kx = np.array([[0, -ax[2], ax[1]], [ax[2], 0, -ax[0]], [-ax[1], ax[0], 0]])
                rot = np.eye(3) + s * kx + (1 - c) * (kx @ kx)       # Rodrigues
                w = v @ rot.T
                hw = -w[:, 2].min()
                if hw < height - 1e-9 and (best is None or hw < best[0]):
                    best = (hw, w, rot)
            if best is None:
                step /= 2
            else:
                height, v = best[0], best[1]
                total = best[2] @ total
        return Mesh((self.v - centre) @ total.T, self.f)

    def translated(self, d) -> "Mesh":
        return Mesh(self.v + np.asarray(d, dtype=np.float64), self.f)

    def on_bed(self) -> "Mesh":
        """Centre in x,y and rest on z = 0, like a part on a print bed."""
        lo, hi = self.v.min(axis=0), self.v.max(axis=0)
        return self.translated([-(lo[0] + hi[0]) / 2, -(lo[1] + hi[1]) / 2, -lo[2]])

    def as_float32(self) -> "Mesh":
        """Round coordinates to what an STL file can hold, so checks match the file."""
        return Mesh(self.v.astype(np.float32).astype(np.float64), self.f)
