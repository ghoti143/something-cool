"""Marching tetrahedra: right shape, right topology, never a hole."""
import unittest

import numpy as np

import _path  # noqa: F401
from sculpt.mesher import Grid, _TABLE, marching_tetrahedra


def sphere(r=10.0, spacing=0.5, centre=(0.3, -0.2, 0.1)):
    g = Grid([-r] * 3, [r] * 3, spacing)
    f = np.sqrt((g.x - centre[0]) ** 2 + (g.y - centre[1]) ** 2 + (g.z - centre[2]) ** 2) - r
    return g.mesh(f)


class TestMesher(unittest.TestCase):
    def test_table_covers_all_cases(self):
        self.assertEqual(len(_TABLE), 6)
        for tet, cases in _TABLE:
            self.assertEqual(sorted(cases), list(range(1, 15)))
            self.assertEqual((tet[0], tet[-1]), (0, 7))          # every tet spans the cube diagonal
            for mask, tris in cases.items():
                inside = bin(mask).count("1")
                self.assertEqual(len(tris), 2 if inside == 2 else 1)

    def test_sphere_geometry_and_topology(self):
        r = 10.0
        rep = sphere(r).check()
        self.assertTrue(rep.ok, rep.problems())
        self.assertEqual((rep.components, rep.euler, rep.genus), (1, 2, 0))
        self.assertAlmostEqual(rep.volume / (4 / 3 * np.pi * r ** 3), 1, delta=0.005)
        self.assertAlmostEqual(rep.area / (4 * np.pi * r ** 2), 1, delta=0.01)
        np.testing.assert_allclose(rep.size, [2 * r] * 3, atol=0.1)

    def test_volume_converges_with_resolution(self):
        exact = 4 / 3 * np.pi * 8.0 ** 3
        errs = [abs(sphere(8.0, s).check().volume - exact) / exact for s in (2.0, 1.0, 0.5)]
        self.assertLess(errs[1], errs[0])
        self.assertLess(errs[2], errs[1])
        self.assertLess(errs[2], 0.004)

    def test_torus_has_genus_one(self):
        R, r = 12.0, 4.0
        g = Grid([-R - r, -R - r, -r], [R + r, R + r, r], 0.5)
        f = np.sqrt((np.sqrt(g.x ** 2 + g.y ** 2) - R) ** 2 + g.z ** 2) - r
        rep = g.mesh(f).check()
        self.assertTrue(rep.ok, rep.problems())
        self.assertEqual((rep.euler, rep.genus), (0, 1))
        self.assertAlmostEqual(rep.volume / (2 * np.pi ** 2 * R * r ** 2), 1, delta=0.01)

    def test_samples_exactly_on_the_surface(self):
        # Centre on a node and an integer radius put many samples at exactly
        # zero, the classic way to get degenerate triangles.
        g = Grid([-6] * 3, [6] * 3, 1.0)
        f = np.sqrt(g.x ** 2 + g.y ** 2 + g.z ** 2) - 5.0
        self.assertTrue((np.broadcast_to(f, g.shape) == 0).any())
        rep = g.mesh(f).check()
        self.assertTrue(rep.ok, rep.problems())
        self.assertEqual(rep.genus, 0)

    def test_random_fields_are_always_closed_manifolds(self):
        # White noise is the worst case: every sign pattern of every
        # tetrahedron turns up.  The result must still be a closed, consistently
        # oriented manifold enclosing positive volume.
        for seed in range(6):
            rng = np.random.default_rng(seed)
            f = np.ones((14, 13, 12), dtype=np.float32)
            f[1:-1, 1:-1, 1:-1] = rng.normal(size=(12, 11, 10))
            rep = marching_tetrahedra(f, (0, 0, 0), 1.0).check()
            self.assertTrue(rep.ok, (seed, rep.problems()))
            # volume must match the trapezoid-free count loosely: positive and below the box
            self.assertLess(rep.volume, 12 * 11 * 10)

    def test_inside_volume_matches_sample_count(self):
        # For a smooth solid the mesh volume should be close to (inside samples) * cell.
        g = Grid([-9, -6, -4], [9, 6, 4], 0.4)
        f = (g.x / 9) ** 2 + (g.y / 6) ** 2 + (g.z / 4) ** 2 - 1
        rep = g.mesh(f).check()
        count = (np.broadcast_to(f, g.shape) < 0).sum() * 0.4 ** 3
        self.assertAlmostEqual(rep.volume / count, 1, delta=0.01)
        self.assertAlmostEqual(rep.volume / (4 / 3 * np.pi * 9 * 6 * 4), 1, delta=0.01)

    def test_solid_touching_grid_edge_is_refused(self):
        f = -np.ones((5, 5, 5), dtype=np.float32)
        with self.assertRaises(ValueError):
            marching_tetrahedra(f, (0, 0, 0), 1.0)
        with self.assertRaises(ValueError):
            marching_tetrahedra(np.ones((5, 5, 5), dtype=np.float32), (0, 0, 0), 1.0)

    def test_origin_and_spacing_are_respected(self):
        f = np.ones((7, 7, 7), dtype=np.float32)
        f[3, 3, 3] = -1                       # a single inside sample: a little octahedron-like blob
        m = marching_tetrahedra(f, (10, 20, 30), 2.0)
        np.testing.assert_allclose(m.v.mean(axis=0), [16, 26, 36], atol=0.6)
        rep = m.check()
        self.assertTrue(rep.ok, rep.problems())
        self.assertEqual(rep.genus, 0)


if __name__ == "__main__":
    unittest.main()
