"""The rasteriser and the lighting pass."""
import unittest

import numpy as np

import _path  # noqa: F401
from sculpt.mesher import Grid
from sculpt.render import Scene, rasterise, _box_blur


class TestRasteriser(unittest.TestCase):
    def test_coverage_equals_area(self):
        # A triangle covers as many pixel centres as its area, to within its perimeter.
        x = np.array([10.2, 90.7, 30.1], dtype=np.float32)
        y = np.array([12.4, 20.3, 80.9], dtype=np.float32)
        q = np.zeros(3, dtype=np.float32)
        for order in ((0, 1, 2), (0, 2, 1)):
            f = np.array([order])
            _, tri, _, _ = rasterise(x, y, q, f, 100, 100, front_only=False)
            area = 0.5 * abs((x[1] - x[0]) * (y[2] - y[0]) - (y[1] - y[0]) * (x[2] - x[0]))
            self.assertAlmostEqual((tri >= 0).sum(), area, delta=0.03 * area)
        # Winding decides visibility when culling is on.
        seen = [(rasterise(x, y, q, np.array([o]), 100, 100)[1] >= 0).sum() for o in ((0, 1, 2), (0, 2, 1))]
        self.assertEqual(sorted(s > 0 for s in seen), [False, True])

    def test_shared_edge_has_no_gaps_or_double_hits(self):
        # Two triangles forming a square: every pixel centre inside is hit.
        x = np.array([5.3, 60.3, 60.3, 5.3], dtype=np.float32)
        y = np.array([7.6, 7.6, 50.6, 50.6], dtype=np.float32)
        f = np.array([[0, 2, 1], [0, 3, 2]])
        _, tri, _, _ = rasterise(x, y, np.zeros(4, np.float32), f, 80, 80, front_only=False)
        img = tri.reshape(80, 80) >= 0
        self.assertEqual(img.sum(), 55 * 43)
        self.assertTrue(img[8:50, 5:60].all())

    def test_nearest_triangle_wins_and_depth_interpolates(self):
        x = np.array([0, 40, 0, 0, 40, 0], dtype=np.float32)
        y = np.array([0, 0, 40, 0, 0, 40], dtype=np.float32)
        q = np.array([5, 5, 5, 1, 9, 9], dtype=np.float32)       # second one slopes through the first
        f = np.array([[0, 1, 2], [3, 4, 5]])
        for faces in (f, f[::-1]):                                # submission order must not matter
            qb, tri, b1, b2 = rasterise(x, y, q, faces, 40, 40, front_only=False)
            qb, tri = qb.reshape(40, 40), tri.reshape(40, 40)
            near_corner, far_side = (2, 2), (5, 30)
            self.assertEqual(faces[tri[near_corner]].tolist(), [3, 4, 5])
            self.assertEqual(faces[tri[far_side]].tolist(), [0, 1, 2])
            self.assertAlmostEqual(qb[far_side], 5.0, places=5)
            self.assertAlmostEqual(qb[near_corner], 1 + 8 * (2.5 + 2.5) / 40, places=4)

    def test_big_and_offscreen_triangles(self):
        x = np.array([-500, 900, 100, 300, 310, 300], dtype=np.float32)
        y = np.array([-300, -300, 1200, -50, -50, -40], dtype=np.float32)
        f = np.array([[0, 1, 2], [3, 4, 5]])
        _, tri, _, _ = rasterise(x, y, np.zeros(6, np.float32), f, 64, 48, front_only=False)
        self.assertTrue((tri == 0).all())                         # screen-filling one covers all; other is off screen

    def test_box_blur_preserves_mean_of_constant(self):
        img = np.full((20, 30), 0.37, dtype=np.float32)
        np.testing.assert_allclose(_box_blur(img, 3), 0.37, rtol=1e-5)
        spike = np.zeros((21, 21), dtype=np.float32)
        spike[10, 10] = 1
        out = _box_blur(spike, 2)
        self.assertAlmostEqual(out.sum(), 1, places=5)
        self.assertAlmostEqual(out[10, 10], 1 / 25, places=6)


class TestScene(unittest.TestCase):
    def test_sphere_on_table(self):
        g = Grid([-20] * 3, [20] * 3, 1.0)
        ball = g.mesh(np.sqrt(g.x ** 2 + g.y ** 2 + g.z ** 2) - 20).on_bed()
        scene = Scene()
        scene.add(ball)
        eye, target, fov = scene.auto_camera(azimuth=0, elevation=25, aspect=1.5)
        img = scene.render(240, 160, eye, target, fov, ss=2).astype(float).mean(axis=2)
        self.assertEqual(img.shape, (160, 240))
        again = scene.render(240, 160, eye, target, fov, ss=2).astype(float).mean(axis=2)
        np.testing.assert_array_equal(img, again)                 # no hidden randomness
        corner = img[5:20, 5:20].mean()                           # empty backdrop
        # Key light comes from the upper left: that side of the ball is brighter.
        cy, cx = 80, 120
        lit, shade = img[cy - 25:cy - 10, cx - 30:cx - 15].mean(), img[cy + 10:cy + 25, cx + 15:cx + 30].mean()
        self.assertGreater(lit, shade + 15)
        # The table to the lower right of the ball is in its shadow: darker than open backdrop.
        darkest = img[cy:, cx:].min()
        self.assertLess(darkest, corner - 40)
        # Nothing clips to pure black or pure white.
        self.assertGreater(img.min(), 20)
        self.assertLess(img.max(), 254)


if __name__ == "__main__":
    unittest.main()
