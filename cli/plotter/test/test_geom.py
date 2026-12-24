import unittest

import numpy as np

import _path  # noqa: F401
from plotter import geom


def inside_length_bruteforce(pts, rect, n=20000):
    """Length of a polyline inside rect, by dense sampling (independent of
    the clipper: no intersection maths at all)."""
    xmin, ymin, xmax, ymax = rect
    total = 0.0
    for a, b in zip(pts[:-1], pts[1:]):
        t = (np.arange(n) + 0.5) / n
        p = a + t[:, None] * (b - a)
        ins = (p[:, 0] >= xmin) & (p[:, 0] <= xmax) & (p[:, 1] >= ymin) & (p[:, 1] <= ymax)
        total += ins.mean() * np.hypot(*(b - a))
    return total


class ClipTest(unittest.TestCase):
    R = (10.0, 10.0, 90.0, 60.0)

    def test_fully_inside_is_untouched(self):
        p = np.array([[20.0, 20.0], [50.0, 30.0], [80.0, 55.0]])
        out = geom.clip_polyline(p, self.R)
        self.assertEqual(len(out), 1)
        np.testing.assert_array_equal(out[0], p)

    def test_fully_outside_is_dropped(self):
        self.assertEqual(geom.clip_polyline(np.array([[0.0, 0.0], [5.0, 100.0]]), self.R), [])
        # Both ends outside, on different sides, but missing the corner.
        self.assertEqual(geom.clip_polyline(np.array([[0.0, 15.0], [15.0, 0.0]]), self.R), [])

    def test_known_crossing(self):
        # Horizontal line through the whole rectangle.
        out = geom.clip_polyline(np.array([[0.0, 30.0], [100.0, 30.0]]), self.R)
        self.assertEqual(len(out), 1)
        np.testing.assert_allclose(out[0], [[10.0, 30.0], [90.0, 30.0]])
        # Diagonal leaving through the top-right corner region.
        out = geom.clip_polyline(np.array([[50.0, 30.0], [110.0, 90.0]]), self.R)
        np.testing.assert_allclose(out[0], [[50.0, 30.0], [80.0, 60.0]])

    def test_leave_and_reenter_gives_two_pieces(self):
        p = np.array([[20.0, 20.0], [20.0, 80.0], [40.0, 80.0], [40.0, 20.0]])
        out = geom.clip_polyline(p, self.R)
        self.assertEqual(len(out), 2)
        np.testing.assert_allclose(out[0], [[20.0, 20.0], [20.0, 60.0]])
        np.testing.assert_allclose(out[1], [[40.0, 60.0], [40.0, 20.0]])

    def test_segment_spanning_rect_with_both_ends_outside(self):
        out = geom.clip_polyline(np.array([[0.0, 0.0], [100.0, 100.0]]), self.R)
        np.testing.assert_allclose(out[0], [[10.0, 10.0], [60.0, 60.0]])

    def test_random_polylines_against_sampling(self):
        rng = np.random.default_rng(3)
        xmin, ymin, xmax, ymax = self.R
        for _ in range(60):
            p = rng.uniform(-30, 130, (int(rng.integers(2, 12)), 2))
            out = geom.clip_polyline(p, self.R)
            for q in out:
                # Every output vertex is inside the rectangle, exactly.
                self.assertTrue((q[:, 0] >= xmin).all() and (q[:, 0] <= xmax).all())
                self.assertTrue((q[:, 1] >= ymin).all() and (q[:, 1] <= ymax).all())
                # ... and lies on the original polyline.
                for v in q:
                    d = min(geom.point_segment_distance(v[None, :], a, b)[0]
                            for a, b in zip(p[:-1], p[1:]))
                    self.assertLess(d, 1e-9)
            # Nothing inside was lost and nothing was invented.
            want = inside_length_bruteforce(p, self.R)
            self.assertAlmostEqual(geom.total_length(out), want, delta=0.02)


class RdpTest(unittest.TestCase):
    def test_error_bound_and_endpoints(self):
        rng = np.random.default_rng(5)
        for eps in (0.02, 0.3, 2.0):
            for _ in range(10):
                n = int(rng.integers(3, 800))
                t = np.linspace(0, 20, n)
                p = np.column_stack([t * 9 + rng.normal(0, 0.6, n),
                                     40 * np.sin(t) + rng.normal(0, 0.6, n)])
                q = geom.rdp(p, eps)
                np.testing.assert_array_equal(q[0], p[0])
                np.testing.assert_array_equal(q[-1], p[-1])
                # The output is a subsequence of the input ...
                idx = [int(np.flatnonzero((p == v).all(axis=1))[0]) for v in q]
                self.assertEqual(idx, sorted(idx))
                # ... and every input point is within eps of the simplified line.
                worst = 0.0
                for a, b in zip(idx[:-1], idx[1:]):
                    if b - a > 1:
                        worst = max(worst, geom.point_segment_distance(p[a + 1:b], p[a], p[b]).max())
                self.assertLessEqual(worst, eps + 1e-12)

    def test_collinear_points_collapse(self):
        p = np.column_stack([np.linspace(0, 10, 50), np.linspace(0, 5, 50)])
        self.assertEqual(len(geom.rdp(p, 0.001)), 2)

    def test_corner_survives(self):
        p = np.array([[0.0, 0.0], [5.0, 0.0], [10.0, 0.0], [10.0, 5.0], [10.0, 10.0]])
        np.testing.assert_array_equal(geom.rdp(p, 0.01), [[0, 0], [10, 0], [10, 10]])

    def test_closed_loop(self):
        c = geom.circle(0, 0, 30, 720)
        q = geom.rdp(c, 0.05)
        self.assertLess(len(q), 200)
        # Every kept vertex is still on the circle; chords sag at most eps.
        np.testing.assert_allclose(np.hypot(q[:, 0], q[:, 1]), 30, atol=1e-9)
        mid = 0.5 * (q[:-1] + q[1:])
        self.assertGreater(np.hypot(mid[:, 0], mid[:, 1]).min(), 30 - 0.05 - 1e-9)


class MergeTest(unittest.TestCase):
    def test_chain_in_any_order_and_direction(self):
        a = np.array([[0.0, 0.0], [1.0, 0.0]])
        b = np.array([[2.0, 0.0], [1.0, 0.0]])          # reversed
        c = np.array([[2.0, 0.0], [3.0, 1.0]])
        far = np.array([[10.0, 10.0], [11.0, 10.0]])
        out = geom.merge_paths([c, far, a, b], tol=0.01)
        self.assertEqual(len(out), 2)
        lens = sorted(len(p) for p in out)
        self.assertEqual(lens, [2, 4])
        self.assertAlmostEqual(geom.total_length(out), geom.total_length([a, b, c, far]))

    def test_gap_larger_than_tolerance_is_not_joined(self):
        a = np.array([[0.0, 0.0], [1.0, 0.0]])
        b = np.array([[1.2, 0.0], [2.0, 0.0]])
        self.assertEqual(len(geom.merge_paths([a, b], tol=0.05)), 2)

    def test_clipped_ring_pieces_rejoin(self):
        # A ring cut at its start/end seam by parametrisation: two arcs that
        # meet end to end come back as one stroke.
        c = geom.circle(50, 50, 20, 100)
        out = geom.merge_paths([c[:40], c[39:80], c[79:]], tol=0.01)
        self.assertEqual(len(out), 1)
        self.assertAlmostEqual(geom.path_length(out[0]), geom.path_length(c), places=9)


if __name__ == "__main__":
    unittest.main()
