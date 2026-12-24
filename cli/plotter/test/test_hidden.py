import unittest

import numpy as np

import _path  # noqa: F401
from plotter import hidden


class HorizonTest(unittest.TestCase):
    def test_first_profile_is_fully_visible(self):
        xs = np.linspace(0, 10, 101)
        hz = hidden.FloatingHorizon(xs)
        runs = hz.visible(np.sin(xs))
        self.assertEqual(len(runs), 1)
        self.assertEqual(len(runs[0]), 101)

    def test_tent_behind_wall(self):
        # Near: a wall of height 1. Far: a tent 2 - 0.37 |x - 5|. The tent
        # shows only above the wall: |x - 5| < 1 / 0.37, between grid columns.
        xs = np.linspace(0, 10, 101)
        hz = hidden.FloatingHorizon(xs)
        hz.visible(np.ones_like(xs))
        runs = hz.visible(2 - 0.37 * np.abs(xs - 5))
        self.assertEqual(len(runs), 1)
        half = 1 / 0.37
        self.assertAlmostEqual(runs[0][0, 0], 5 - half, places=9)
        self.assertAlmostEqual(runs[0][-1, 0], 5 + half, places=9)
        self.assertAlmostEqual(runs[0][0, 1], 1.0, places=9)     # ends sit on the wall top
        self.assertAlmostEqual(runs[0][-1, 1], 1.0, places=9)
        self.assertAlmostEqual(runs[0][:, 1].max(), 2.0, places=9)

    def test_lower_profile_behind_is_hidden_entirely(self):
        xs = np.linspace(0, 10, 50)
        hz = hidden.FloatingHorizon(xs)
        hz.visible(3 + np.cos(xs))
        self.assertEqual(hz.visible(1.9 * np.ones_like(xs)), [])

    def test_two_peaks_give_two_runs_and_horizon_rises(self):
        xs = np.linspace(0, 12, 241)
        hz = hidden.FloatingHorizon(xs)
        hz.visible(np.zeros_like(xs))
        far = np.maximum(1 - np.abs(xs - 3), 1 - np.abs(xs - 9))   # two tents, base below 0
        runs = hz.visible(far)
        self.assertEqual(len(runs), 2)
        np.testing.assert_allclose([runs[0][0, 0], runs[0][-1, 0]], [2, 4], atol=1e-9)
        np.testing.assert_allclose([runs[1][0, 0], runs[1][-1, 0]], [8, 10], atol=1e-9)
        # A third profile at 0.5 is now hidden under both peaks.
        runs = hz.visible(0.5 * np.ones_like(xs))
        self.assertEqual(len(runs), 3)
        np.testing.assert_allclose(runs[0][-1, 0], 2.5, atol=1e-9)
        np.testing.assert_allclose([runs[1][0, 0], runs[1][-1, 0]], [3.5, 8.5], atol=1e-9)

    def test_masked_columns_still_occlude(self):
        xs = np.linspace(0, 10, 101)
        hz = hidden.FloatingHorizon(xs)
        draw = xs > 5.05
        runs = hz.visible(np.ones_like(xs), draw=draw)
        self.assertEqual(len(runs), 1)
        self.assertGreater(runs[0][0, 0], 5.0)
        self.assertEqual(hz.visible(0.5 * np.ones_like(xs)), [])   # hidden everywhere

    def test_circle_behind_wall(self):
        # A ring of radius 2 centred on the top of a wall of height 1: exactly
        # the upper half shows.
        xs = np.linspace(-5, 5, 2001)
        hz = hidden.FloatingHorizon(xs)
        hz.visible(np.ones_like(xs))
        t = np.linspace(0, 2 * np.pi, 2001)
        ring = np.column_stack([2 * np.cos(t), 1 + 2 * np.sin(t)])
        runs = hz.clip_polyline(ring, step=0.01)
        self.assertEqual(len(runs), 1)
        length = np.hypot(*np.diff(runs[0], axis=0).T).sum()
        self.assertAlmostEqual(length, 2 * np.pi, delta=0.01)
        self.assertGreaterEqual(runs[0][:, 1].min(), 1.0 - 1e-9)


class SphereTraceTest(unittest.TestCase):
    def setUp(self):
        self.c = np.zeros(3)
        self.sdf = lambda p: hidden.sd_sphere(p, self.c, 1.0)
        self.eye = np.array([0.0, 0.0, 1.0])       # viewer far along +z

    def test_ray_hits_and_misses(self):
        o = np.array([[0.0, 0.0, -5.0], [0.0, 0.999, -5.0], [0.0, 1.001, -5.0], [0.0, 0.0, 2.0]])
        got = hidden.blocked(self.sdf, o, self.eye)
        self.assertEqual(got.tolist(), [True, True, False, False])

    def test_line_behind_sphere_hidden_over_exact_chord(self):
        # Lines y = y0 at z = -3, seen from +z: hidden where x^2 + y0^2 < 1.
        y0s = np.array([0.0, 0.3, 0.6, 0.9, 1.2])

        def line(y0, t):
            return np.column_stack([t, y0, np.full_like(t, -3.0)])

        def pred(y0, t):
            return ~hidden.blocked(self.sdf, line(y0, t), self.eye)

        runs = hidden.visible_runs(line, y0s, -3.0, 3.0, 61, pred)
        for y0, rr in zip(y0s, runs):
            if y0 >= 1:
                self.assertEqual(len(rr), 1)        # passes clear of the sphere
                self.assertAlmostEqual(rr[0][0], -3.0)
                self.assertAlmostEqual(rr[0][-1], 3.0)
                continue
            half = np.sqrt(1 - y0 * y0)
            self.assertEqual(len(rr), 2)
            # Sample spacing is 0.1; bisection must do far better than that.
            self.assertAlmostEqual(rr[0][-1], -half, delta=2e-3)
            self.assertAlmostEqual(rr[1][0], half, delta=2e-3)

    def test_torus_hole_lets_a_line_through(self):
        c = np.zeros(3)
        sdf = lambda p: hidden.sd_torus_z(p, c, 1.0, 0.25)   # noqa: E731
        # Looking down the axis: a line through the middle is hidden exactly
        # where 0.75 < |x| < 1.25.

        def line(_, t):
            return np.column_stack([t, np.zeros_like(t), np.full_like(t, -2.0)])

        def pred(p, t):
            return ~hidden.blocked(sdf, line(p, t), np.array([0.0, 0.0, 1.0]))

        rr = hidden.visible_runs(line, np.zeros(1), -2.0, 2.0, 81, pred)[0]
        self.assertEqual(len(rr), 3)
        np.testing.assert_allclose([rr[0][-1], rr[1][0], rr[1][-1], rr[2][0]],
                                   [-1.25, -0.75, 0.75, 1.25], atol=2e-3)

    def test_cast_shadow_of_a_ball_on_the_floor(self):
        # Unit ball at height 2, light at 45 degrees along +x: the shadow on
        # z = 0 is an ellipse centred at x = -2, half-width sqrt(2) along x
        # and 1 along y.
        c = np.array([0.0, 0.0, 2.0])
        sdf = lambda p: hidden.sd_sphere(p, c, 1.0)          # noqa: E731
        light = np.array([1.0, 0.0, 1.0]) / np.sqrt(2)

        def floor(y0, t):
            return np.column_stack([t, y0, np.zeros_like(t)])

        def pred(y0, t):
            return hidden.blocked(sdf, floor(y0, t), light)

        y0s = np.array([0.0, 0.5, 0.95, 1.05])
        runs = hidden.visible_runs(floor, y0s, -6.0, 3.0, 91, pred)
        for y0, rr in zip(y0s, runs):
            if y0 > 1:
                self.assertEqual(rr, [])
                continue
            half = np.sqrt(2) * np.sqrt(1 - y0 * y0)
            self.assertEqual(len(rr), 1)
            self.assertAlmostEqual(rr[0][0], -2 - half, delta=3e-3)
            self.assertAlmostEqual(rr[0][-1], -2 + half, delta=3e-3)


if __name__ == "__main__":
    unittest.main()
