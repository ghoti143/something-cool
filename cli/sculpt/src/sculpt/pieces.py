"""The catalogue: six sculptures, each a function from parameters to a mesh.

Four are implicit solids (a function that is negative inside the material,
sampled on a grid and meshed by marching tetrahedra); two are parametric
sweeps.  All lengths are millimetres and every piece ends up resting on z = 0.

Seeds: seed 0 is the catalogue version (the defaults below).  Any other seed
draws each parameter you did not set from its listed range, and also drives
whatever is random inside the piece (the Voronoi cells of the orb, the profile
of the vase).  The same seed always gives byte-identical output.
"""
from __future__ import annotations

from dataclasses import dataclass
from math import gcd, pi
from typing import Callable

import numpy as np

from .mesh import Mesh
from .mesher import Grid
from .sweep import clearance, lobed_section, min_bend_radius, superellipse_section, sweep

FAR = np.float32(1e3)     # "well outside" for regions we do not bother to evaluate


@dataclass
class Param:
    default: float
    help: str
    lo: float | None = None      # range a non-zero seed draws from
    hi: float | None = None
    integer: bool = False


@dataclass
class Piece:
    name: str
    title: str
    blurb: str
    params: dict
    build: Callable            # (p: dict, rng, res: float) -> Mesh
    res: float | None          # default grid spacing in mm (None for sweeps)
    genus: Callable | None     # (p) -> expected genus, where it is known
    tint: tuple = (0.93, 0.92, 0.90)

    def resolve(self, seed: int = 0, overrides: dict | None = None) -> dict:
        """Fill in parameters: explicit overrides, then seeded draws, then defaults."""
        overrides = dict(overrides or {})
        unknown = set(overrides) - set(self.params)
        if unknown:
            raise ValueError(f"{self.name}: unknown parameter(s) {sorted(unknown)}; "
                             f"available: {', '.join(self.params)}")
        rng = np.random.default_rng([seed, 1])
        out = {}
        for key, spec in self.params.items():
            # Draw for every parameter, used or not, so that overriding one
            # parameter does not reshuffle the others.
            drawn = spec.default
            if spec.lo is not None:
                x = rng.uniform(spec.lo, spec.hi)
                if seed != 0:
                    drawn = x
            if key in overrides:
                drawn = float(overrides[key])
            out[key] = int(round(drawn)) if spec.integer else float(drawn)
        return out

    def make(self, seed: int = 0, overrides: dict | None = None, res: float | None = None):
        """Build the piece.  Returns (mesh, resolved parameters, shells dropped)."""
        p = self.resolve(seed, overrides)
        if res is not None and res <= 0:
            raise ValueError("resolution must be positive")
        rng = np.random.default_rng([seed, 2])
        mesh = self.build(p, rng, float(res or self.res or 1.0))
        mesh, dropped = mesh.keep_largest_component()
        return mesh.on_bed().as_float32(), p, dropped


def _polar(g: Grid):
    rho = np.sqrt(g.x * g.x + g.y * g.y)
    phi = np.arctan2(g.y, g.x)
    return rho, phi


def _catmull(knots: np.ndarray, t: np.ndarray) -> np.ndarray:
    """Smooth curve through evenly spaced knots, t in [0, 1]."""
    k = np.concatenate([[2 * knots[0] - knots[1]], knots, [2 * knots[-1] - knots[-2]]])
    s = np.clip(t, 0, 1) * (len(knots) - 1)
    i = np.minimum(s.astype(int), len(knots) - 2)
    u = s - i
    p0, p1, p2, p3 = k[i], k[i + 1], k[i + 2], k[i + 3]
    return 0.5 * (2 * p1 + (p2 - p0) * u + (2 * p0 - 5 * p1 + 4 * p2 - p3) * u ** 2
                  + (3 * p1 - p0 - 3 * p2 + p3) * u ** 3)


# --------------------------------------------------------------------------
# 1. Gyroid vase
# --------------------------------------------------------------------------
def build_vase(p, rng, res):
    """A vase whose wall is a slab of gyroid, with a thin solid liner so it holds water.

    The gyroid sin x cos y + sin y cos z + sin z cos x = 0 is a triply periodic
    minimal surface.  Here x runs round the vase (a whole number of cells, so
    there is no seam), y runs up it and z runs through the wall.
    """
    h, wall, cell = p["height"], p["wall"], p["cell"]
    # Radius profile through five knots: foot, belly, shoulder, neck, lip.
    shape = np.array([0.62, 1.0, 0.80, 0.56, 0.74])
    if p["wobble"] > 0:
        shape = shape * (1 + p["wobble"] * rng.uniform(-1, 1, size=5))
    knots = p["radius"] * shape / shape.max()
    rmax = float(_catmull(knots, np.linspace(0, 1, 400)).max())
    g = Grid([-rmax, -rmax, 0], [rmax, rmax, h], res)
    rho, phi = _polar(g)
    z = g.z
    r_out = _catmull(knots, (z / h).ravel()).astype(np.float32).reshape(z.shape)
    r_in = r_out - wall

    n_around = max(3, int(round(2 * pi * float(knots.mean()) / cell)))
    k = np.float32(2 * pi / cell)
    gx = n_around * phi + np.float32(rng.uniform(0, 2 * pi) if p["wobble"] > 0 else 0.0)
    gy = k * z
    gz = k * rho
    gyr = np.sin(gx) * np.cos(gy) + np.sin(gy) * np.cos(gz) + np.sin(gz) * np.cos(gx)
    # |grad| of the gyroid averages about 1.5 k, which turns its value into mm.
    sheet = (np.abs(gyr) / (1.5 * k)) - np.float32(p["sheet"] / 2)

    in_wall = np.maximum(rho - r_out, r_in - rho)            # < 0 between the two skins
    # Blend rather than a hard max: where the sheet meets the outer skin a
    # sharp crease would be sawn into steps by the grid; a 0.7 mm fillet is not.
    fillet = np.float32(0.7)
    mix = np.clip(0.5 + 0.5 * (in_wall - sheet) / fillet, 0, 1)
    body = sheet + (in_wall - sheet) * mix + fillet * mix * (1 - mix)
    liner = np.maximum(rho - (r_in + 0.4), (r_in - p["liner"]) - rho)
    if p["liner"] <= 0:
        liner = FAR
    floor = np.maximum(rho - r_out, z - p["base"])
    rim = np.maximum(np.maximum(rho - r_out, (r_in - max(p["liner"], 0)) - rho), (h - p["rim"]) - z)
    f = np.minimum(np.minimum(body, liner), np.minimum(floor, rim))
    f = np.maximum(f, np.maximum(-z, z - h))                 # flat foot and lip
    return g.mesh(f)


VASE = Piece(
    "vase", "Gyroid vase",
    "Vase with a gyroid lattice wall bonded to a thin watertight liner.",
    {
        "height": Param(120, "height, mm", 95, 135),
        "radius": Param(36, "largest outer radius, mm", 30, 40),
        "wall": Param(7, "depth of the gyroid wall, mm", 6, 8),
        "cell": Param(13, "gyroid cell size, mm", 11, 16),
        "sheet": Param(1.8, "gyroid sheet thickness, mm (approximate)", 1.6, 2.2),
        "liner": Param(1.4, "solid inner liner thickness, mm; 0 for none"),
        "base": Param(3, "solid floor thickness, mm"),
        "rim": Param(2.5, "solid rim height, mm"),
        "wobble": Param(0, "random variation of the profile, 0..0.3", 0.08, 0.2),
    },
    build_vase, res=0.75, genus=None, tint=(0.74, 0.87, 0.82))


# --------------------------------------------------------------------------
# 2. Twisted lattice tower
# --------------------------------------------------------------------------
def tower_genus(p):
    """Open tube (genus 1) with one handle per window: n (2 m + 1) windows."""
    return 1 + p["around"] * (2 * p["rows"] + 1)


def build_tower(p, rng, res):
    """A tapering, twisting tube whose wall is a diagrid of round struts.

    Struts follow two families of helices; in unrolled (angle, height)
    coordinates they are the lines a = integer and b = integer below.  A solid
    ring closes each end.  The lattice has exactly around * (2 rows + 1)
    windows, which fixes the genus and lets the test check the topology.
    """
    h, n, m = p["height"], p["around"], p["rows"]
    rad = p["strut"] / 2
    ring_h = p["ring"]
    r0, r1 = p["radius"], p["radius"] * p["taper"]
    lobes, lobe_d = p["lobes"], p["lobe_depth"]
    rmax = max(r0, r1) * (1 + abs(lobe_d)) + rad + 0.5
    g = Grid([-rmax, -rmax, 0], [rmax, rmax, h], res)
    rho, phi = _polar(g)
    z = g.z
    u = z / np.float32(h)
    # Gentle waist: a parabola pulls the middle in a little.
    r_mid = (r0 + (r1 - r0) * u) * (1 - np.float32(p["waist"]) * 4 * u * (1 - u))
    twist = np.float32(np.deg2rad(p["twist"]))
    ang = phi - twist * u                                    # angle in the twisted frame
    r_wall = r_mid * (1 + np.float32(lobe_d) * np.cos(lobes * ang)) if lobe_d else r_mid
    radial = rho - r_wall

    span = h - 2 * ring_h
    s = (z - ring_h) * np.float32(m / span)
    base = ang * np.float32(n / (2 * pi))
    # Distance to the nearest strut centre line, converted to mm with the
    # gradient of a and b on the wall (around: n / 2 pi r; up: rows / span -+ twist).
    g_around = n / (2 * pi) / np.maximum(r_wall, 1e-3)
    tw = n * float(twist) / (2 * pi) / h
    a = base + s
    b = base - s
    da = np.abs(a - np.round(a)) / np.sqrt(g_around ** 2 + (m / span - tw) ** 2)
    db = np.abs(b - np.round(b)) / np.sqrt(g_around ** 2 + (m / span + tw) ** 2)
    strut = np.sqrt(radial * radial + np.minimum(da, db) ** 2) - np.float32(rad)

    ring_t = rad + 0.35                                      # half thickness of the end rings
    z_ring = np.minimum(z, h - z) - ring_h                   # < 0 inside either ring zone
    rings = np.maximum(np.abs(radial) - ring_t, z_ring)
    f = np.minimum(strut, rings)
    f = np.maximum(f, np.maximum(-z, z - h))
    return g.mesh(f)


TOWER = Piece(
    "tower", "Twisted lattice tower",
    "Tapering diagrid tube of round struts that twists as it rises.",
    {
        "height": Param(150, "height, mm", 120, 160),
        "radius": Param(24, "radius at the foot, mm", 20, 27),
        "taper": Param(0.62, "top radius as a fraction of the foot", 0.5, 0.9),
        "waist": Param(0.10, "how much the middle pinches in, 0..0.3", 0.0, 0.2),
        "twist": Param(110, "total twist from foot to top, degrees", -160, 160),
        "around": Param(8, "strut pairs round the circumference", 6, 10, integer=True),
        "rows": Param(5, "diamond rows up the height", 4, 6, integer=True),
        "strut": Param(3.0, "strut diameter, mm", 2.6, 3.4),
        "ring": Param(4, "height of the solid end rings, mm"),
        "lobes": Param(3, "number of lobes of the cross-section", 2, 5, integer=True),
        "lobe_depth": Param(0.10, "depth of the lobes, 0 = round", 0.0, 0.14),
    },
    build_tower, res=0.5, genus=tower_genus, tint=(0.94, 0.93, 0.90))


# --------------------------------------------------------------------------
# 3. Voronoi orb
# --------------------------------------------------------------------------
def orb_genus(p):
    """A hollow ball with W windows is a surface of genus W - 1."""
    return p["cells"] - 1


def orb_seeds(count: int, relax: int, rng) -> np.ndarray:
    """Random points on the unit sphere, pushed apart a little so cells are similar sizes."""
    s = rng.normal(size=(count, 3))
    s /= np.linalg.norm(s, axis=1, keepdims=True)
    for _ in range(relax):
        d = s[:, None, :] - s[None, :, :]
        r2 = (d * d).sum(axis=2) + np.eye(count)
        push = (d / r2[:, :, None] ** 1.5).sum(axis=1)        # inverse-square repulsion
        push -= s * (push * s).sum(axis=1, keepdims=True)     # keep the tangential part
        s += 0.6 / count * push
        s /= np.linalg.norm(s, axis=1, keepdims=True)
    return s


def build_orb(p, rng, res):
    """A spherical shell reduced to the edges of a Voronoi diagram on the sphere.

    For a direction d, let a1 <= a2 be the angles to its nearest and second
    nearest seed.  (a2 - a1) / 2 is the angular distance to the boundary
    between their cells, so a round strut along every boundary is
    hypot(|p| - R, R (a2 - a1) / 2) < strut radius.
    """
    R, rad, count = p["radius"], p["strut"] / 2, p["cells"]
    seeds = orb_seeds(count, p["relax"], rng).astype(np.float32)
    g = Grid([-R - rad] * 3, [R + rad] * 3, res)
    x = np.broadcast_to(g.x, g.shape)
    y = np.broadcast_to(g.y, g.shape)
    z = np.broadcast_to(g.z, g.shape)
    r = np.sqrt(x * x + y * y + z * z)
    radial = r - np.float32(R)
    f = np.full(g.shape, FAR, dtype=np.float32)
    # Only a thin layer round the sphere can contain material; skip the rest.
    near = np.flatnonzero(np.abs(radial).ravel() < rad + 2 * res)
    d = np.stack([x.ravel()[near], y.ravel()[near], z.ravel()[near]], axis=1) / r.ravel()[near, None]
    out = np.empty(len(near), dtype=np.float32)
    for lo in range(0, len(near), 200_000):
        dots = d[lo:lo + 200_000] @ seeds.T
        top = np.partition(dots, count - 2, axis=1)[:, -2:]   # two largest = two nearest
        ang = np.arccos(np.clip(top, -1, 1))
        out[lo:lo + 200_000] = (ang[:, 0] - ang[:, 1]) * (R / 2)
    f.ravel()[near] = np.sqrt(radial.ravel()[near] ** 2 + out ** 2) - np.float32(rad)
    return g.mesh(f)


ORB = Piece(
    "orb", "Voronoi orb",
    "Hollow sphere reduced to a web of round struts along Voronoi cell edges.",
    {
        "radius": Param(40, "sphere radius to strut centres, mm", 32, 44),
        "cells": Param(42, "number of Voronoi cells (windows)", 26, 60, integer=True),
        "strut": Param(3.4, "strut diameter, mm", 3.0, 3.8),
        "relax": Param(40, "repulsion steps evening out the cells; 0 = raw random",
                       20, 80, integer=True),
    },
    build_orb, res=0.55, genus=orb_genus, tint=(0.93, 0.80, 0.72))


# --------------------------------------------------------------------------
# 4. Seashell
# --------------------------------------------------------------------------
def build_shell(p, rng, res):
    """A hollow snail shell: a circle that grows by a fixed ratio per turn.

    Self-similar growth means the tube centre, its radius and its drop below
    the apex all scale by e^(b theta).  A point at azimuth phi can only be near
    the tube at theta = phi + 2 pi k, one candidate per whorl, so the field is
    the minimum over a handful of whorls instead of a search along the spiral.
    At the apex theta is clamped, which rounds the tip off as a small sphere.
    """
    turns, W = p["turns"], p["expansion"]
    b = np.log(W) / (2 * pi)
    th1 = 2 * pi * turns
    T = p["drop"]
    # Tube radius is derived, not chosen.  Whorls one turn apart sit L (W - 1)
    # apart (L = hypot(D, T), at the inner one's scale) and their radii sum to
    # Rm (W + 1); asking each whorl to bite into the next by the fraction
    # `overlap`, with the centre offset D a fixed fraction of the radius, gives
    # the radius below.  Whorls that merely touched, across a seam or across the
    # axis, would weld and unweld along the contact and riddle it with pinholes.
    c = (W - 1) / ((W + 1) * (1 - p["overlap"]))
    if c * p["offset"] >= 0.95:
        raise ValueError("shell: expansion/overlap/offset leave no room for the whorls; reduce one")
    Rm = c * T / np.sqrt(1 - (c * p["offset"]) ** 2)
    D = p["offset"] * Rm
    # Cavity radius = cav * tube radius - wall_c.  With cav <= 1 - overlap the
    # cavities of successive whorls can at most touch, and wall_c then leaves
    # 2 wall_c of material between them at every scale; it is also kept clear
    # of the axis (0.9 D / Rm), where opposite whorls would break into each other.
    wall_c = 1.0
    cav = min(1 - p["wall"], 1 - p["overlap"], 0.9 * D / Rm)
    # Start the cavity where its radius reaches 1.4 mm; nearer the apex is solid.
    th0 = max(0.0, th1 + np.log((1.4 + wall_c) / (cav * Rm)) / b)
    ribs, rib_d = p["ribs"], p["rib_depth"]
    cords, cord_d = p["cords"], p["cord_depth"]
    grow = np.exp(b * pi / 2)                                # the tube is modelled a quarter turn past the lip
    ext = (D + Rm * (1 + rib_d + cord_d)) * grow
    g = Grid([-ext, -ext, -(T + Rm * (1 + rib_d + cord_d)) * grow],
             [ext, ext, Rm * W ** -turns + 1], res)
    rho, phi = _polar(g)
    phi = np.where(phi < 0, phi + np.float32(2 * pi), phi)
    outer = np.full(g.shape, FAR, dtype=np.float32)
    inner = np.full(g.shape, FAR, dtype=np.float32)
    f32 = np.float32

    def tube(t, gx, gy):
        """Scale and distance to the tube centre at spiral angle t."""
        sc = np.exp(f32(b) * (t - f32(th1)))
        dz = g.z + f32(T) * sc
        dist = np.sqrt((gx - f32(D) * sc * np.cos(t)) ** 2 + (gy - f32(D) * sc * np.sin(t)) ** 2 + dz * dz)
        return sc, dz, dist

    # The arc of each whorl's circle that is actually exposed, as angles psi in
    # the meridian plane (0 = straight out from the axis).  With radii 1 and W
    # and centres d apart, the next whorl hides everything within `beta` of
    # the direction to it and the previous one hides `alpha` on the other side.
    d = (1 + W) * (1 - p["overlap"])
    beta = np.arccos(np.clip((d * d + 1 - W * W) / (2 * d), -1, 1))
    alpha = np.arccos(np.clip((d * d + W * W - 1) / (2 * d * W), -1, 1))
    psi_next = np.arctan2(-T, D)
    arc_lo, arc_hi = psi_next + beta, psi_next + pi - alpha
    arc_mid, arc_half = (arc_lo + arc_hi) / 2, (arc_hi - arc_lo) / 2

    # Each meridian plane is visited from both sides of the axis: `side` 1 looks
    # at the half turn opposite the point, where the radial coordinate is -rho.
    # That matters wherever the tube is fat enough to reach across the axis.
    # The far side can only matter within reach of the axis, so it is evaluated
    # on a small block of the grid round the axis instead of all of it.
    reach = (Rm * (1 + rib_d + cord_d) - D) * grow + 2 * res
    xs, ys = g.x.ravel(), g.y.ravel()
    near = (slice(int(np.searchsorted(xs, -reach)), int(np.searchsorted(xs, reach)) + 1),
            slice(int(np.searchsorted(ys, -reach)), int(np.searchsorted(ys, reach)) + 1))
    everywhere = (slice(None), slice(None))
    for k, side in [(k, s) for k in range(-1, int(np.ceil(turns)) + 1) for s in (0, 1)]:
        if side and reach <= 0:
            continue
        sl = near if side else everywhere
        gx, gy, rho_s = g.x[sl[0]], g.y[:, sl[1]], rho[sl]
        th = phi[sl] + f32(2 * pi * k + pi * side)
        rs = -rho_s if side else rho_s
        # The shell ends at a flat lip: the half-plane through the axis at angle
        # th1.  Near it the tube carries on growing but is cut by that plane
        # (rho sin(th - th1) is the distance past it), which gives a clean rim
        # instead of a rounded-off end.  The cavity is cut 3 mm further on, so
        # it breaks through the lip and leaves the mouth open.
        # More than a quarter turn past the lip, the nearest point of that
        # half-plane is the axis itself, so the distance is simply rho.
        delta = np.clip(th - f32(th1), f32(-pi / 2), f32(pi / 2))
        cut = np.where(th > f32(th1 - pi / 2), rho_s * np.sin(delta), -FAR)
        cut_in = cut - 3 * np.cos(delta)
        t = np.clip(th, 0, f32(th1 + pi / 2))             # below 0: a sphere caps the apex
        sc, dz, dist = tube(t, gx, gy)
        # Decoration on the outside only: ribs across the whorl, cords along it.
        psi = np.arctan2(dz, rs - f32(D) * sc)
        # Both fade out before the seams: a groove between two cords that ran
        # under the edge of the next whorl would be a spiral tunnel, chopped
        # into dozens of pinholes by the ribs.
        x = np.abs(np.remainder(psi - f32(arc_mid) + f32(pi), f32(2 * pi)) - f32(pi)) / f32(arc_half)
        w = np.clip((0.85 - x) / 0.4, 0, 1)
        w = w * w * (3 - 2 * w)
        deco = w * (f32(rib_d) * (0.5 + 0.5 * np.cos(f32(ribs) * (t - f32(th1)))) ** 2
                    + f32(cord_d) * np.cos(f32(cords) * (psi - f32(arc_mid))))
        np.minimum(outer[sl], np.maximum(dist - f32(Rm) * sc * (1 + deco), cut), out=outer[sl])
        # Smooth cavity, starting at th0.
        if float(t.min()) < th0:
            sc, dz, dist = tube(np.maximum(t, f32(th0)), gx, gy)
        np.minimum(inner[sl], np.maximum(dist - (f32(Rm * cav) * sc - f32(wall_c)), cut_in), out=inner[sl])
    # Solid core (columella): a slim cone down the axis that the cavity is not
    # allowed to eat (it only exists inside the shell, so it never shows outside).  Close to the axis the whorl surfaces spiral almost
    # edge-on, so a wall that is 1 mm thick measured in the meridian plane can be
    # paper thin in space; without the core the cavity pinholes through there.
    # Near the apex the cone is thinner than the grid, so it is backed by a rod.
    core = np.minimum((rho + f32(0.35 * D / T) * g.z) * f32(T / np.hypot(0.35 * D, T)), rho - f32(1.8))
    return g.mesh(np.maximum(outer, np.minimum(-inner, core))).settled()


SHELL = Piece(
    "shell", "Seashell",
    "Hollow snail shell grown from a logarithmic spiral, with ribs and cords.",
    {
        "turns": Param(4.5, "number of whorls", 3.5, 5.5),
        "expansion": Param(2.0, "size ratio between successive whorls", 1.7, 2.3),
        "overlap": Param(0.15, "how far each whorl bites into the next, 0.12..0.3", 0.15, 0.25),
        "offset": Param(0.78, "distance of the tube centre from the axis, as a fraction of tube radius", 0.66, 0.84),
        "drop": Param(52, "depth of the last whorl's centre below the apex, mm", 40, 60),
        "wall": Param(0.12, "least wall thickness as a fraction of tube radius"),
        "ribs": Param(11, "ribs per turn", 7, 16, integer=True),
        "rib_depth": Param(0.09, "rib height as a fraction of tube radius", 0.04, 0.12),
        "cords": Param(9, "spiral cords round the tube", 6, 14, integer=True),
        "cord_depth": Param(0.025, "cord height as a fraction of tube radius", 0.0, 0.04),
    },
    build_shell, res=0.55, genus=lambda p: 0, tint=(0.96, 0.91, 0.84))


# --------------------------------------------------------------------------
# 5. Torus knot
# --------------------------------------------------------------------------
def knot_curve(p_wind: int, q_wind: int, R: float, r: float, n: int) -> np.ndarray:
    """(p, q) torus knot: p times round the axis while q times round the tube."""
    t = np.arange(n) * (2 * pi / n)
    w = R + r * np.cos(q_wind * t)
    return np.stack([w * np.cos(p_wind * t), w * np.sin(p_wind * t), r * np.sin(q_wind * t)], axis=1)


def knot_tube_radius(p) -> float:
    """Tube radius: a fraction of the fattest that keeps the strands apart.

    Two limits: half the distance between strands (less the gap), and the
    tightest bend of the curve, inside which a fatter tube would fold over.
    """
    curve = knot_curve(p["p"], p["q"], p["major"], p["minor"], 1200)
    limit = min((clearance(curve) - p["gap"]) / 2, 0.9 * min_bend_radius(curve))
    return p["fatness"] * limit / (1 + abs(p["lobe_depth"]))


def build_knot(p, rng, res):
    """A torus knot swept with a softly three-lobed section that twists as it goes.

    The tube radius is not a free choice: it is derived from the measured
    distance between strands so the knot can never fuse with itself.
    """
    if gcd(p["p"], p["q"]) != 1:
        raise ValueError(f"knot: p and q must be coprime (got {p['p']}, {p['q']}); "
                         "otherwise the curve is several separate rings")
    radius = knot_tube_radius(p)
    if radius <= 0.4:
        raise ValueError("knot: strands are too close for any tube; reduce gap or p, q")
    n = int(np.clip(p["segments"], 60, 4000))
    curve = knot_curve(p["p"], p["q"], p["major"], p["minor"], n)
    section = lobed_section(radius, p["lobes"], p["lobe_depth"], 24 * p["lobes"])
    return sweep(curve, section, sym=p["lobes"], twists=p["twists"])


KNOT = Piece(
    "knot", "Torus knot",
    "Trefoil (or any p,q torus knot) as a fat twisting tube; strands never touch.",
    {
        "p": Param(2, "times round the axis", integer=True),
        "q": Param(3, "times round the tube (coprime with p)", integer=True),
        "major": Param(30, "torus major radius, mm", 26, 34),
        "minor": Param(13, "torus minor radius, mm", 11, 15),
        "gap": Param(1.6, "least clear space left between strands, mm"),
        "fatness": Param(0.8, "tube radius as a fraction of the fattest that fits", 0.6, 1.0),
        "lobes": Param(3, "lobes of the tube cross-section", 2, 4, integer=True),
        "lobe_depth": Param(0.2, "depth of the lobes, 0 = round tube", 0.1, 0.25),
        "twists": Param(4, "twist along the tube, in 1/lobes of a turn", -9, 9, integer=True),
        "segments": Param(900, "steps along the curve", integer=True),
    },
    build_knot, res=None, genus=lambda p: 1, tint=(0.74, 0.80, 0.90))


# --------------------------------------------------------------------------
# 6. Moebius band
# --------------------------------------------------------------------------
def build_mobius(p, rng, res):
    """A thick band with an odd number of half twists, standing on its flat side.

    The cross-section is a rounded rectangle (superellipse).  It has 2-fold
    symmetry, so each half twist brings it back onto itself and the band closes;
    the solid's surface is a single torus even though the band is one-sided.
    """
    n = int(np.clip(p["segments"], 60, 4000))
    t = np.arange(n) * (2 * pi / n)
    R = p["radius"]
    # A slightly egg-shaped ring in the x-z plane, starting at the bottom.
    rr = R * (1 + p["egg"] * np.cos(t))
    curve = np.stack([rr * np.sin(t), np.zeros(n), -rr * np.cos(t)], axis=1)
    section = superellipse_section(p["width"] / 2, p["thickness"] / 2, p["squareness"], 48)
    # Wide axis starts along y, so the band lies flat where it meets the table.
    return sweep(curve, section, sym=2, twists=p["half_twists"], start_normal=[0, 1, 0])


MOBIUS = Piece(
    "mobius", "Moebius band",
    "Thick one-sided band with half twists, standing upright as a ring.",
    {
        "radius": Param(42, "ring radius, mm", 34, 46),
        "width": Param(26, "band width, mm", 20, 30),
        "thickness": Param(5, "band thickness, mm", 4, 7),
        "half_twists": Param(3, "number of half twists (odd = one-sided)", -5, 5, integer=True),
        "squareness": Param(5, "2 = elliptical section, larger = squarer", 3, 8),
        "egg": Param(0.0, "how egg-shaped the ring is, 0 = circle", 0.0, 0.12),
        "segments": Param(720, "steps along the band", integer=True),
    },
    build_mobius, res=None, genus=lambda p: 1, tint=(0.95, 0.92, 0.83))


PIECES = {p.name: p for p in (VASE, TOWER, ORB, SHELL, KNOT, MOBIUS)}
