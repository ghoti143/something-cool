"""The checker itself: it must pass sound meshes and catch each kind of defect."""
import unittest

import numpy as np

import _path  # noqa: F401
from sculpt.mesh import Mesh, connected_components

TET_V = np.array([[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]], dtype=float)
TET_F = np.array([[0, 2, 1], [0, 1, 3], [1, 2, 3], [0, 3, 2]])     # outward winding


def cube(lo=(0, 0, 0), size=(1, 2, 3)):
    lo, size = np.array(lo, float), np.array(size, float)
    v = np.array([[x, y, z] for x in (0, 1) for y in (0, 1) for z in (0, 1)], float) * size + lo
    quads = [(0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)]
    f = [t for a, b, c, d in quads for t in ((a, b, c), (a, c, d))]
    return Mesh(v, np.array(f))


class TestChecker(unittest.TestCase):
    def test_tetrahedron_is_sound(self):
        r = Mesh(TET_V, TET_F).check()
        self.assertTrue(r.ok, r.problems())
        self.assertEqual((r.vertices, r.edges, r.triangles), (4, 6, 4))
        self.assertEqual(r.euler, 2)
        self.assertEqual(r.genus, 0)
        self.assertAlmostEqual(r.volume, 1 / 6)

    def test_cube_measurements_are_exact(self):
        r = cube((5, -1, 2)).check()
        self.assertTrue(r.ok, r.problems())
        self.assertAlmostEqual(r.volume, 6.0)
        self.assertAlmostEqual(r.area, 2 * (2 + 3 + 6))
        np.testing.assert_allclose(r.size, [1, 2, 3])
        np.testing.assert_allclose(cube((5, -1, 2)).centroid(), [5.5, 0, 3.5])

    def test_hole_is_reported(self):
        r = Mesh(TET_V, TET_F[:3]).check()
        self.assertFalse(r.ok)
        self.assertEqual(r.boundary_edges, 3)
        self.assertFalse(r.watertight)

    def test_flipped_triangle_is_reported(self):
        f = TET_F.copy()
        f[1] = f[1][::-1]
        r = Mesh(TET_V, f).check()
        self.assertTrue(r.watertight)            # closed, but ...
        self.assertEqual(r.misoriented_edges, 3)  # ... three edges walked the same way twice
        self.assertFalse(r.ok)

    def test_inside_out_is_reported(self):
        r = Mesh(TET_V, TET_F[:, ::-1]).check()
        self.assertEqual(r.misoriented_edges, 0)
        self.assertLess(r.volume, 0)
        self.assertFalse(r.ok)

    def test_edge_with_three_triangles_is_reported(self):
        v = np.vstack([TET_V, [[1, 1, 1]]])
        f = np.vstack([TET_F, [[1, 2, 4]]])        # a fin glued onto edge 1-2
        r = Mesh(v, f).check()
        self.assertGreaterEqual(r.nonmanifold_edges, 1)
        self.assertFalse(r.ok)

    def test_pinched_vertex_is_reported(self):
        # Two tetrahedra that share exactly one vertex: every edge is fine,
        # but the shared vertex has two separate fans of triangles.
        v2 = -TET_V[1:]
        v = np.vstack([TET_V, v2])
        remap = np.array([0, 4, 5, 6])
        f2 = remap[TET_F][:, ::-1]                 # mirrored through the origin, so re-flip
        m = Mesh(v, np.vstack([TET_F, f2]))
        r = m.check()
        self.assertEqual((r.boundary_edges, r.nonmanifold_edges, r.misoriented_edges), (0, 0, 0))
        self.assertEqual(r.nonmanifold_vertices, 1)
        self.assertFalse(r.ok)

    def test_degenerate_and_unused(self):
        v = np.vstack([TET_V, [[9, 9, 9]]])
        r = Mesh(v, TET_F).check()
        self.assertEqual(r.unused_vertices, 1)
        self.assertFalse(r.ok)
        flat = TET_V.copy()
        flat[3] = [0.5, 0.5, 0]                   # squash the tetrahedron flat
        self.assertGreater(Mesh(flat, TET_F).check().degenerate_triangles + int(Mesh(flat, TET_F).volume() <= 0), 0)

    def test_two_shells_counted_and_largest_kept(self):
        a, b = cube(), Mesh(TET_V + 10, TET_F)
        both = Mesh(np.vstack([a.v, b.v]), np.vstack([a.f, b.f + len(a.v)]))
        r = both.check()
        self.assertEqual(r.components, 2)
        self.assertEqual(r.euler, 4)
        kept, dropped = both.keep_largest_component()
        self.assertEqual(dropped, 1)
        self.assertEqual(len(kept.f), 12)
        self.assertTrue(kept.check().ok)

    def test_connected_components_matches_flood_fill(self):
        rng = np.random.default_rng(5)
        n = 400
        u, v = rng.integers(0, n, 300), rng.integers(0, n, 300)
        lab = connected_components(n, u, v)
        adj = [[] for _ in range(n)]
        for a, b in zip(u, v):
            adj[a].append(b)
            adj[b].append(a)
        ref = [-1] * n
        for s in range(n):
            if ref[s] < 0:
                stack = [s]
                ref[s] = s
                while stack:
                    x = stack.pop()
                    for y in adj[x]:
                        if ref[y] < 0:
                            ref[y] = s
                            stack.append(y)
        np.testing.assert_array_equal(lab, ref)

    def test_settled_rests_on_a_face(self):
        # A long box balanced on its end tips over onto a long side... only if
        # nudged; here we tilt it first so there is a downhill direction.
        box = cube((0, 0, 0), (1, 1, 6))
        a = np.deg2rad(20)
        rot = np.array([[1, 0, 0], [0, np.cos(a), -np.sin(a)], [0, np.sin(a), np.cos(a)]])
        down = Mesh(box.v @ rot.T, box.f).settled().on_bed()
        self.assertAlmostEqual(down.v[:, 2].max(), 1.0, places=2)   # lying flat: 1 high
        self.assertAlmostEqual(down.check().volume, 6.0, places=6)


if __name__ == "__main__":
    unittest.main()
