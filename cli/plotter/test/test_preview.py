import unittest

import numpy as np

import _path  # noqa: F401
from plotter import preview
from plotter.pipeline import Drawing, Layer


class RasteriserTest(unittest.TestCase):
    def cov(self, paths, ppm=8.0, width=0.4, **kw):
        rng = np.random.default_rng(0)
        kw.setdefault("wobble_mm", 0.0)
        kw.setdefault("flow", 0.0)
        return preview.ink_coverage(paths, 80, 160, ppm, width, rng, **kw)

    def test_line_is_inked_where_it_is_and_nowhere_else(self):
        c = self.cov([np.array([[3.0, 5.0], [17.0, 5.0]])])
        self.assertTrue((c >= 0).all() and (c < 1).all())
        row = c[:, 80]                       # a cut across the stroke at x = 10 mm
        self.assertGreater(row[40], 0.85)    # y = 5 mm is pixel row 40: nearly solid
        self.assertLess(row[30], 1e-4)       # 1.25 mm away: clean paper
        self.assertLess(row[50], 1e-4)
        self.assertLess(c[40, 5], 1e-3)      # before the stroke starts (x < 1 mm)
        # Stroke width at half coverage is close to the nib width.
        w_px = (row > 0.5 * row.max()).sum()
        self.assertTrue(0.3 * 8 <= w_px <= 0.75 * 8, w_px)

    def test_edges_are_anti_aliased(self):
        # A slanted line must produce many intermediate values, not a
        # staircase of on/off pixels.
        c = self.cov([np.array([[2.0, 2.0], [18.0, 8.0]])])
        partial = ((c > 0.1) & (c < 0.8)).sum()
        solid = (c >= 0.8).sum()
        self.assertGreater(partial, 0.5 * solid)
        # Sub-pixel move changes the image smoothly rather than not at all.
        c2 = self.cov([np.array([[2.0, 2.04], [18.0, 8.04]])])
        diff = np.abs(c2 - c).max()
        self.assertTrue(0.0 < diff < 0.5, diff)

    def test_ink_is_proportional_to_length_not_vertex_count(self):
        a = self.cov([np.array([[3.0, 5.0], [17.0, 5.0]])])
        many = np.column_stack([np.linspace(3, 17, 500), np.full(500, 5.0)])
        b = self.cov([many])
        # Pooling at stroke ends differs slightly; the body must match.
        np.testing.assert_allclose(a[:, 40:120], b[:, 40:120], atol=0.02)

    def test_crossings_are_darker_but_saturate(self):
        one = self.cov([np.array([[3.0, 5.0], [17.0, 5.0]])])
        two = self.cov([np.array([[3.0, 5.0], [17.0, 5.0]]), np.array([[10.0, 1.0], [10.0, 9.0]])])
        self.assertGreater(two[40, 80], one[40, 80])
        self.assertLess(two[40, 80], 1.0)

    def test_render_is_paper_coloured_and_deterministic(self):
        d = Drawing("t", 40.0, 30.0, 5.0, [Layer("blue", [np.array([[8.0, 15.0], [32.0, 15.0]])])])
        a = preview.render(d, ppm=6, seed=3)
        b = preview.render(d, ppm=6, seed=3)
        np.testing.assert_array_equal(a, b)
        self.assertEqual(a.shape, (180, 240, 3))
        corner = a[:20, :20].reshape(-1, 3).mean(axis=0)
        np.testing.assert_allclose(corner, preview.PAPER_RGB, atol=0.03)
        self.assertGreater(corner[0], corner[2])          # warm: more red than blue
        ink = a[90, 120]
        self.assertLess(ink[0], 0.35)                      # blue pen: red channel absorbed
        self.assertGreater(ink[2], ink[0] + 0.2)


if __name__ == "__main__":
    unittest.main()
