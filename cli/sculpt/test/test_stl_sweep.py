"""STL files round-trip, and sweeps close up with the right size."""
import os
import struct
import tempfile
import unittest

import numpy as np

import _path  # noqa: F401
from sculpt.mesh import Mesh
from sculpt.stl import read_stl, write_stl
from sculpt.sweep import (clearance, lobed_section, min_bend_radius, polygon_area,
                          superellipse_section, sweep, transport_frames)
from sculpt.pieces import PIECES, knot_curve, knot_tube_radius


def circle(R, n):
    t = np.arange(n) * 2 * np.pi / n
    return np.stack([R * np.cos(t), R * np.sin(t), np.zeros(n)], axis=1)


class TestSTL(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.dir.name, "t.stl")

    def tearDown(self):
        self.dir.cleanup()

    def test_layout_and_round_trip(self):
        mesh = sweep(circle(20, 90), lobed_section(5, 1, 0.0, 24)).on_bed().as_float32()
        size = write_stl(self.path, mesh)
        self.assertEqual(size, 84 + 50 * len(mesh.f))
        self.assertEqual(os.path.getsize(self.path), size)
        with open(self.path, "rb") as fh:
            raw = fh.read()
        self.assertFalse(raw[:80].lstrip().lower().startswith(b"solid"))
        self.assertEqual(struct.unpack_from("<I", raw, 80)[0], len(mesh.f))
        # First record by hand: unit normal that agrees with the winding.
        rec = struct.unpack_from("<12fH", raw, 84)
        n, a, b, c = (np.array(rec[i:i + 3]) for i in (0, 3, 6, 9))
        self.assertAlmostEqual(np.linalg.norm(n), 1, places=5)
        self.assertGreater(np.dot(n, np.cross(b - a, c - a)), 0)

        back = read_stl(self.path)
        r0, r1 = mesh.check(), back.check()
        self.assertTrue(r1.ok, r1.problems())
        self.assertEqual((r1.vertices, r1.triangles, r1.edges), (r0.vertices, r0.triangles, r0.edges))
        self.assertEqual(r1.genus, 1)
        self.assertAlmostEqual(r1.volume, r0.volume, places=6)
        self.assertAlmostEqual(r1.area, r0.area, places=6)

    def test_bad_files_are_rejected(self):
        with open(self.path, "wb") as fh:
            fh.write(b"x" * 80 + struct.pack("<I", 3) + b"\0" * 100)
        with self.assertRaises(ValueError):
            read_stl(self.path)
        with open(self.path, "wb") as fh:
            fh.write(b"short")
        with self.assertRaises(ValueError):
            read_stl(self.path)

    def test_stl_with_a_missing_triangle_fails_the_check(self):
        mesh = sweep(circle(20, 40), lobed_section(5, 1, 0.0, 12))
        write_stl(self.path, Mesh(mesh.v, mesh.f[:-1]))
        r = read_stl(self.path).check()
        self.assertFalse(r.ok)
        self.assertEqual(r.boundary_edges, 3)


class TestSweep(unittest.TestCase):
    def test_torus_matches_pappus(self):
        R, r = 30.0, 6.0
        rep = sweep(circle(R, 720), lobed_section(r, 1, 0.0, 180)).check()
        self.assertTrue(rep.ok, rep.problems())
        self.assertEqual((rep.euler, rep.genus), (0, 1))
        self.assertAlmostEqual(rep.volume / (2 * np.pi ** 2 * R * r * r), 1, delta=1e-3)
        self.assertAlmostEqual(rep.area / (4 * np.pi ** 2 * R * r), 1, delta=1e-3)

    def test_reversed_curve_still_points_outward(self):
        rep = sweep(circle(30, 200)[::-1].copy(), lobed_section(6, 1, 0.0, 40)).check()
        self.assertTrue(rep.ok, rep.problems())

    def test_moebius_band_closes_without_a_seam(self):
        R = 40.0
        sec = superellipse_section(12, 3, 4, 48)
        for half_twists in (1, 3, -1, 2):
            m = sweep(circle(R, 360), sec, sym=2, twists=half_twists)
            rep = m.check()
            self.assertTrue(rep.ok, (half_twists, rep.problems()))
            self.assertEqual(rep.genus, 1)
            # Pappus: the section's centroid rides on the circle, so volume is
            # section area x path length whatever the twist.
            # (Flat triangles across a twisting strip cut the corner slightly;
            # the shortfall shrinks as the step count grows.)
            self.assertAlmostEqual(rep.volume / (polygon_area(sec) * 2 * np.pi * R), 1, delta=4e-3)
            # The triangles that stitch the last ring to the first are no
            # longer than the rest; a wrong seam shift would stretch them
            # right across the band.
            e = np.linalg.norm(m.v[m.f] - m.v[m.f[:, [1, 2, 0]]], axis=2).max(axis=1)
            n, k = 360, len(sec)
            seam = np.zeros(len(m.f), dtype=bool)
            seam[(n - 1) * k:n * k] = True
            seam[n * k + (n - 1) * k:] = True
            self.assertLess(e[seam].max(), 1.05 * e[~seam].max())

    def test_twist_must_match_the_section_symmetry(self):
        lop = lobed_section(5, 1, 0.3, 48)     # one lobe: no 2-fold symmetry
        with self.assertRaises(ValueError):
            sweep(circle(40, 100), lop, sym=2, twists=1)
        with self.assertRaises(ValueError):
            sweep(circle(40, 100), lop, start_normal=[0, 0, 0])

    def test_frame_holonomy_is_unwound_on_a_space_curve(self):
        curve = knot_curve(2, 3, 30, 13, 900)
        t, u, hol = transport_frames(curve)
        np.testing.assert_allclose(np.einsum("ij,ij->i", t, u), 0, atol=1e-12)
        self.assertGreater(abs(hol), 0.05)     # a trefoil's frame really does not close by itself
        m = sweep(curve, lobed_section(4, 3, 0.2, 48), sym=3, twists=2)
        rep = m.check()
        self.assertTrue(rep.ok, rep.problems())
        self.assertEqual(rep.genus, 1)
        e = np.linalg.norm(m.v[m.f] - m.v[m.f[:, [1, 2, 0]]], axis=2).max(axis=1)
        seam = np.zeros(len(m.f), dtype=bool)
        seam[899 * 48:900 * 48] = True
        seam[900 * 48 + 899 * 48:] = True
        self.assertLess(e[seam].max(), 1.05 * e[~seam].max())

    def test_clearance_and_bend_radius(self):
        self.assertEqual(clearance(circle(10, 2000)), np.inf)   # a ring never approaches itself
        self.assertAlmostEqual(min_bend_radius(circle(10, 2000)), 10, places=3)
        # Twice round the axis, once round a tube of radius 5: the two strands
        # stay on opposite sides of the tube, 10 apart.
        self.assertAlmostEqual(clearance(knot_curve(2, 1, 30, 5, 2000)), 10, delta=0.3)

    def test_knot_tube_always_fits(self):
        for seed in range(6):
            p = PIECES["knot"].resolve(seed)
            curve = knot_curve(p["p"], p["q"], p["major"], p["minor"], 1200)
            reach = knot_tube_radius(p) * (1 + p["lobe_depth"])      # furthest the tube sticks out
            self.assertLessEqual(2 * reach + p["gap"], clearance(curve) + 1e-9, seed)
            self.assertLess(reach, min_bend_radius(curve), seed)


if __name__ == "__main__":
    unittest.main()
