"""Every catalogue piece, built for real: printable, right topology, right size."""
import os
import subprocess
import sys
import tempfile
import unittest

import numpy as np

import _path  # noqa: F401
from _path import ROOT
from sculpt.pieces import PIECES, orb_genus, orb_seeds, tower_genus
from sculpt.stl import read_stl, write_stl

_cache = {}


def built(name):
    """Catalogue (seed 0) build at full resolution, shared between tests."""
    if name not in _cache:
        mesh, params, dropped = PIECES[name].make(0)
        _cache[name] = (mesh, params, dropped, mesh.check())
    return _cache[name]


class TestCatalogue(unittest.TestCase):
    def assertPrintable(self, rep, expect_genus=None):
        self.assertTrue(rep.ok, rep.problems())
        self.assertEqual(rep.components, 1)
        self.assertEqual(rep.boundary_edges + rep.nonmanifold_edges + rep.misoriented_edges, 0)
        # Closed manifold: three half-edges per triangle, two per edge.
        self.assertEqual(3 * rep.triangles, 2 * rep.edges)
        self.assertEqual(rep.euler, rep.vertices - rep.edges + rep.triangles)
        self.assertEqual(rep.euler % 2, 0)
        self.assertGreater(rep.volume, 0)
        self.assertAlmostEqual(rep.bbox_min[2], 0, places=4)          # sits on the bed
        if expect_genus is not None:
            self.assertEqual(rep.genus, expect_genus)
            self.assertEqual(rep.euler, 2 - 2 * expect_genus)

    def test_vase(self):
        mesh, p, dropped, rep = built("vase")
        self.assertPrintable(rep)
        self.assertGreater(rep.genus, 100)               # a real lattice, not a plain pot
        self.assertAlmostEqual(rep.size[2], p["height"], delta=0.2)
        self.assertAlmostEqual(rep.size[0], 2 * p["radius"], delta=0.3)
        # Far lighter than the solid of revolution it fills (pi r^2 h would be ~490 cm3).
        self.assertLess(rep.volume, 0.3 * np.pi * p["radius"] ** 2 * p["height"])

    def test_vase_holds_water(self):
        # With the liner, a ray up the axis meets material only at the floor;
        # the inside of the liner is a closed cup, so horizontal rays from the
        # axis must hit something at every height above the floor.
        mesh, p, _, _ = built("vase")
        tri = mesh.v[mesh.f]
        mid = tri.mean(axis=1)
        r = np.hypot(mid[:, 0], mid[:, 1])
        inner = r < p["radius"] * 0.9
        for z0 in np.linspace(p["base"] + 2, p["height"] - 2, 25):
            band = np.abs(mid[:, 2] - z0) < 1.0
            ang = np.arctan2(mid[band, 1], mid[band, 0])
            rr = r[band]
            # innermost surface in each of 72 directions is the liner, at one radius
            bins = ((ang + np.pi) / (2 * np.pi) * 72).astype(int) % 72
            innermost = np.full(72, np.inf)
            np.minimum.at(innermost, bins, rr)
            self.assertTrue(np.isfinite(innermost).all(), z0)
            self.assertLess(np.ptp(innermost), 0.8, z0)

    def test_tower_genus_counts_its_windows(self):
        mesh, p, dropped, rep = built("tower")
        self.assertEqual(tower_genus(p), 1 + 8 * 11)
        self.assertPrintable(rep, 89)
        self.assertEqual(dropped, 0)
        self.assertAlmostEqual(rep.size[2], p["height"], delta=0.2)

    def test_orb_genus_counts_its_cells(self):
        mesh, p, dropped, rep = built("orb")
        self.assertPrintable(rep, p["cells"] - 1)
        self.assertEqual(dropped, 0)
        np.testing.assert_allclose(rep.size, 2 * p["radius"] + p["strut"], atol=1.2)

    def test_shell_is_one_open_chamber(self):
        mesh, p, dropped, rep = built("shell")
        self.assertPrintable(rep, 0)                      # a sphere: hollow, with a mouth
        # Hollow: much less material than the convex bulk would have.
        self.assertLess(rep.volume, 0.5 * np.prod(rep.size))

    def test_knot_and_moebius_are_tori(self):
        for name in ("knot", "mobius"):
            mesh, p, dropped, rep = built(name)
            self.assertPrintable(rep, 1)
            self.assertEqual(dropped, 0)

    def test_moebius_volume_is_section_times_length(self):
        from sculpt.sweep import polygon_area, superellipse_section
        mesh, p, _, rep = built("mobius")
        sec = superellipse_section(p["width"] / 2, p["thickness"] / 2, p["squareness"], 48)
        self.assertAlmostEqual(rep.volume / (polygon_area(sec) * 2 * np.pi * p["radius"]), 1, delta=3e-3)

    def test_other_seeds_and_sizes(self):
        # Coarser grids keep this quick; the genus formulas must still hold.
        for name, seed, res in (("tower", 3, 0.7), ("tower", 11, 0.7), ("orb", 2, 0.8),
                                ("orb", 5, 0.8), ("shell", 4, 0.7), ("knot", 9, None), ("mobius", 6, None)):
            piece = PIECES[name]
            mesh, p, dropped = piece.make(seed, res=res)
            rep = mesh.check()
            self.assertPrintable(rep, piece.genus(p))

    def test_explicit_parameters(self):
        mesh, p, _ = PIECES["orb"].make(0, {"cells": 12, "radius": 20, "strut": 4}, res=0.8)
        self.assertEqual(orb_genus(p), 11)
        self.assertPrintable(mesh.check(), 11)
        mesh, p, _ = PIECES["tower"].make(0, {"around": 5, "rows": 3, "height": 80, "twist": -60}, res=0.7)
        self.assertPrintable(mesh.check(), 1 + 5 * 7)
        mesh, p, _ = PIECES["knot"].make(0, {"p": 3, "q": 4, "segments": 600})
        self.assertPrintable(mesh.check(), 1)

    def test_bad_parameters_are_refused(self):
        with self.assertRaises(ValueError):
            PIECES["knot"].make(0, {"p": 2, "q": 4})       # not coprime: two separate rings
        with self.assertRaises(ValueError):
            PIECES["vase"].make(0, {"hieght": 100})
        with self.assertRaises(ValueError):
            PIECES["orb"].make(0, res=-1)

    def test_seeds_are_deterministic_and_distinct(self):
        a, pa, _ = PIECES["orb"].make(7, res=1.0)
        b, pb, _ = PIECES["orb"].make(7, res=1.0)
        c, pc, _ = PIECES["orb"].make(8, res=1.0)
        self.assertEqual(pa, pb)
        self.assertEqual(a.v.tobytes(), b.v.tobytes())
        self.assertEqual(a.f.tobytes(), b.f.tobytes())
        self.assertNotEqual(pa, pc)
        # Overriding one parameter leaves the seeded values of the others alone.
        pd = PIECES["orb"].resolve(7, {"strut": 3.3})
        self.assertEqual({k: v for k, v in pd.items() if k != "strut"},
                         {k: v for k, v in pa.items() if k != "strut"})
        self.assertEqual(PIECES["orb"].resolve(0), {k: (int(s.default) if s.integer else s.default)
                                                    for k, s in PIECES["orb"].params.items()})

    def test_orb_seeds_are_spread_out(self):
        s = orb_seeds(42, 40, np.random.default_rng(1))
        np.testing.assert_allclose(np.linalg.norm(s, axis=1), 1, atol=1e-12)
        d = np.arccos(np.clip(s @ s.T, -1, 1)) + np.eye(42) * 9
        # 42 points on a sphere: an even spread has neighbours ~0.55 rad apart.
        self.assertGreater(d.min(), 0.3)

    def test_stl_round_trip_of_a_lattice(self):
        mesh, p, _, rep = built("orb")
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "orb.stl")
            size = write_stl(path, mesh)
            self.assertEqual(size, 84 + 50 * rep.triangles)
            back = read_stl(path).check()
        self.assertTrue(back.ok, back.problems())
        self.assertEqual((back.vertices, back.edges, back.triangles, back.genus),
                         (rep.vertices, rep.edges, rep.triangles, rep.genus))
        self.assertAlmostEqual(back.volume, rep.volume, places=5)


class TestCommandLine(unittest.TestCase):
    def run_cli(self, *args):
        return subprocess.run([sys.executable, os.path.join(ROOT, "sculpt"), *args],
                              capture_output=True, text=True)

    def test_make_check_and_errors(self):
        with tempfile.TemporaryDirectory() as d:
            a, b = os.path.join(d, "a.stl"), os.path.join(d, "b.stl")
            r = self.run_cli("make", "mobius", "-o", a, "-p", "segments=200")
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertIn("watertight", r.stdout)
            self.assertEqual(os.path.getsize(a), 84 + 50 * 200 * 48 * 2)
            self.run_cli("make", "mobius", "-o", b, "-p", "segments=200")
            with open(a, "rb") as fa, open(b, "rb") as fb:
                self.assertEqual(fa.read(), fb.read())                 # byte-identical reruns
            self.assertEqual(self.run_cli("check", a).returncode, 0)
            # Chop one triangle off the end and fix the count: now it has a hole.
            with open(a, "rb") as fh:
                raw = bytearray(fh.read())
            n = int.from_bytes(raw[80:84], "little") - 1
            raw[80:84] = n.to_bytes(4, "little")
            with open(b, "wb") as fh:
                fh.write(raw[:84 + 50 * n])
            r = self.run_cli("check", b)
            self.assertEqual(r.returncode, 1)
            self.assertIn("NOT PRINTABLE", r.stdout)
        self.assertEqual(self.run_cli("make", "teapot").returncode, 2)
        self.assertEqual(self.run_cli("make", "knot", "-p", "q=4").returncode, 2)
        self.assertEqual(self.run_cli("make", "knot", "-p", "nonsense").returncode, 2)
        self.assertEqual(self.run_cli("check", "/nonexistent.stl").returncode, 2)
        r = self.run_cli("list")
        self.assertEqual(r.returncode, 0)
        for name in PIECES:
            self.assertIn(name, r.stdout)
        self.assertEqual(self.run_cli("--help").returncode, 0)


if __name__ == "__main__":
    unittest.main()
