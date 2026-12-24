"""Parametric sweeps: push a closed cross-section around a closed curve.

The result is a quad grid wrapped in both directions (a torus), split into
triangles, so it is watertight by construction.  Two details make it right:

* The frame that carries the cross-section is *parallel transported* (no
  Frenet frame, which spins wildly where curvature vanishes).  After one lap
  such a frame comes back rotated by some angle (its holonomy); that angle is
  measured and unwound evenly so the ends meet.
* Extra twist is allowed in steps of 1/sym of a turn, where sym is the
  rotational symmetry of the cross-section.  The last ring then lands on the
  first ring with its vertices shifted round by a few places; the seam is
  stitched with that shift.  One half turn of a 2-fold section is a Moebius band.
"""
from __future__ import annotations

import numpy as np

from .mesh import Mesh


def lobed_section(radius: float, lobes: int, depth: float, points: int) -> np.ndarray:
    """Circle with `lobes` soft bumps: r = radius * (1 + depth * cos(lobes * a))."""
    a = np.arange(points) * (2 * np.pi / points)
    r = radius * (1 + depth * np.cos(lobes * a))
    return np.stack([r * np.cos(a), r * np.sin(a)], axis=1)


def superellipse_section(a: float, b: float, power: float, points: int) -> np.ndarray:
    """|x/a|^p + |y/b|^p = 1: p = 2 is an ellipse, larger p a rounded rectangle."""
    t = np.arange(points) * (2 * np.pi / points)
    c, s = np.cos(t), np.sin(t)
    # cos(pi/2) is 6e-17, not 0, and a small power would blow that up to a
    # visible 1e-4; snap such values so the outline is exactly symmetric.
    c[np.abs(c) < 1e-12] = 0.0
    s[np.abs(s) < 1e-12] = 0.0
    e = 2.0 / power
    return np.stack([a * np.sign(c) * np.abs(c) ** e, b * np.sign(s) * np.abs(s) ** e], axis=1)


def polygon_area(p: np.ndarray) -> float:
    x, y = p[:, 0], p[:, 1]
    return float(0.5 * np.sum(x * np.roll(y, -1) - y * np.roll(x, -1)))


def transport_frames(curve: np.ndarray, start_normal=None):
    """Tangents T, and normals U carried round the closed polyline without twisting.

    Returns T, U (both (n,3)) and the holonomy angle: how far U has turned about
    T[0] when it arrives back at the start.
    """
    n = len(curve)
    t = np.roll(curve, -1, axis=0) - np.roll(curve, 1, axis=0)
    t /= np.linalg.norm(t, axis=1, keepdims=True)
    if start_normal is None:
        start_normal = np.eye(3)[np.argmin(np.abs(t[0]))]
    u0 = np.asarray(start_normal, dtype=np.float64)
    u0 = u0 - t[0] * np.dot(u0, t[0])
    if np.linalg.norm(u0) < 1e-9:
        raise ValueError("start_normal must not be zero or parallel to the curve")
    u0 /= np.linalg.norm(u0)
    u = np.empty_like(curve)
    u[0] = u0
    # Sequential by nature (each frame depends on the last) but only n steps.
    for i in range(1, n + 1):
        ti = t[i % n]
        w = u[i - 1] - ti * np.dot(u[i - 1], ti)
        w /= np.linalg.norm(w)
        if i < n:
            u[i] = w
    v0 = np.cross(t[0], u0)
    holonomy = float(np.arctan2(np.dot(w, v0), np.dot(w, u0)))
    return t, u, holonomy


def sweep(curve: np.ndarray, section: np.ndarray, sym: int = 1, twists: int = 0,
          start_normal=None) -> Mesh:
    """Sweep `section` (m,2) round the closed polyline `curve` (n,3).

    `twists` counts extra turns in units of 1/sym of a full turn.
    """
    n, m = len(curve), len(section)
    if twists % sym and m % sym:
        raise ValueError("section point count must be a multiple of its symmetry")
    t, u, hol = transport_frames(curve, start_normal)
    v = np.cross(t, u)
    total = -hol + 2 * np.pi * twists / sym          # rotation reached after one lap
    ang = total * np.arange(n + 1) / n
    ca, sa = np.cos(ang), np.sin(ang)

    uu = ca[:n, None] * u + sa[:n, None] * v
    vv = -sa[:n, None] * u + ca[:n, None] * v
    pts = (curve[:, None, :] + section[None, :, :1] * uu[:, None, :]
           + section[None, :, 1:] * vv[:, None, :])                     # (n,m,3)

    # Where would ring n fall?  Find which rotation of ring 0 it coincides with,
    # rather than trusting a sign convention.
    # The transported frame arrives turned by `hol`; adding ang[n] leaves just
    # the requested twist, measured in the starting frame.
    net = hol + ang[n]
    last = (curve[0] + section[:, :1] * (np.cos(net) * u[0] + np.sin(net) * v[0])
            + section[:, 1:] * (-np.sin(net) * u[0] + np.cos(net) * v[0]))
    err = [np.abs(last - np.roll(pts[0], -s, axis=0)).max() for s in range(m)]
    shift = int(np.argmin(err))
    scale = np.abs(section).max()
    if err[shift] > 1e-6 * scale:
        raise ValueError("cross-section does not close up after one lap "
                         f"(mismatch {err[shift]:.3g}); check sym/twists")

    i = np.arange(n)[:, None]
    j = np.arange(m)[None, :]
    j1 = (j + 1) % m
    a = i * m + j
    b = i * m + j1
    # Ring after the last one is ring 0 with its vertices shifted round.
    wrap = (i == n - 1)
    c = np.where(wrap, (j1 + shift) % m, (i + 1) * m + j1)
    d = np.where(wrap, (j + shift) % m, (i + 1) * m + j)
    a, b = np.broadcast_to(a, c.shape), np.broadcast_to(b, c.shape)
    faces = np.concatenate([np.stack([a, b, c], axis=-1).reshape(-1, 3),
                            np.stack([a, c, d], axis=-1).reshape(-1, 3)])
    mesh = Mesh(pts.reshape(-1, 3), faces)
    if mesh.volume() < 0:                              # depends on curve direction
        mesh = Mesh(mesh.v, mesh.f[:, ::-1])
    return mesh


def clearance(curve: np.ndarray) -> float:
    """Smallest distance between two parts of a closed curve that are not neighbours.

    A pair counts when the way round the curve is more than twice the straight
    distance.  That excludes points that are close simply because they are
    adjacent (even right round a semicircle the ratio is only pi/2), so a
    plain circle has infinite clearance.
    """
    n = len(curve)
    seg = np.linalg.norm(np.roll(curve, -1, axis=0) - curve, axis=1)
    s = np.concatenate([[0], np.cumsum(seg)])
    length, s = s[-1], s[:n]
    best = np.inf
    for lo in range(0, n, 256):                        # chunked to bound memory
        p = curve[lo:lo + 256]
        dist = np.linalg.norm(p[:, None, :] - curve[None, :, :], axis=2)
        arc = np.abs(s[lo:lo + 256, None] - s[None, :])
        arc = np.minimum(arc, length - arc)
        ok = arc > 2 * dist
        if ok.any():
            best = min(best, float(dist[ok].min()))
    return best


def min_bend_radius(curve: np.ndarray) -> float:
    """Tightest radius of curvature of a closed polyline (circle through 3 neighbours).

    A tube fatter than this folds through itself on the inside of the bend.
    """
    a, b, c = np.roll(curve, 1, axis=0), curve, np.roll(curve, -1, axis=0)
    ab, bc, ca = (np.linalg.norm(x, axis=1) for x in (b - a, c - b, a - c))
    area2 = np.linalg.norm(np.cross(b - a, c - a), axis=1)        # twice the triangle area
    with np.errstate(divide="ignore"):
        return float(np.min(ab * bc * ca / (2 * area2)))
