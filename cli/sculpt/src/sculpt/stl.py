"""Binary STL reading and writing.

Layout (little endian): 80-byte header, uint32 triangle count, then 50 bytes per
triangle: normal (3 float32), three corners (9 float32), uint16 attribute.  STL
stores loose triangles, so reading welds corners that are bit-identical back
into shared vertices; that is exactly what a slicer does to test for holes.
"""
from __future__ import annotations

import numpy as np

from .mesh import Mesh

_TRI = np.dtype([("n", "<f4", 3), ("v", "<f4", (3, 3)), ("attr", "<u2")])
assert _TRI.itemsize == 50


def write_stl(path: str, mesh: Mesh, name: str = "sculpt") -> int:
    """Write a binary STL; returns the number of bytes written."""
    v32 = mesh.v.astype(np.float32)
    tri = v32[mesh.f]                                   # (m,3,3)
    n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]).astype(np.float64)
    n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-30)
    rec = np.zeros(len(tri), dtype=_TRI)
    rec["n"], rec["v"] = n, tri
    # A header starting with "solid" makes some readers guess ASCII; avoid it.
    header = f"binary STL, units mm, made by {name}".encode("ascii", "replace")[:80].ljust(80, b" ")
    with open(path, "wb") as fh:
        fh.write(header)
        fh.write(np.uint32(len(tri)).tobytes())
        fh.write(rec.tobytes())
    return 84 + 50 * len(tri)


def read_stl(path: str) -> Mesh:
    """Read a binary STL and weld identical corners into an indexed mesh."""
    with open(path, "rb") as fh:
        data = fh.read()
    if len(data) < 84:
        raise ValueError(f"{path}: too short to be a binary STL")
    count = int(np.frombuffer(data, dtype="<u4", count=1, offset=80)[0])
    if len(data) != 84 + 50 * count:
        raise ValueError(f"{path}: header says {count} triangles but the size does not match "
                         "(ASCII STL is not supported)")
    rec = np.frombuffer(data, dtype=_TRI, count=count, offset=84)
    pts = rec["v"].reshape(-1, 3)
    # -0.0 and 0.0 are the same place but different bits; normalise before welding.
    pts = pts + np.float32(0.0)
    uniq, inv = np.unique(pts, axis=0, return_inverse=True)
    return Mesh(uniq, inv.reshape(-1, 3))
