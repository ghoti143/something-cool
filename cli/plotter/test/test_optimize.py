import unittest
from collections import Counter

import numpy as np

import _path  # noqa: F401
from plotter import optimize


def segments(paths):
    """Multiset of drawn segments, ignoring direction and order."""
    c = Counter()
    for p in paths:
        for a, b in zip(p[:-1].tolist(), p[1:].tolist()):
            a, b = tuple(a), tuple(b)
            c[(a, b) if a <= b else (b, a)] += 1
    return c


def random_paths(rng, n, spread=200.0):
    out = []
    for _ in range(n):
        m = int(rng.integers(2, 6))
        start = rng.uniform(0, spread, 2)
        out.append(start + np.cumsum(rng.normal(0, 4, (m, 2)), axis=0))
    return out


class OptimiseTest(unittest.TestCase):
    def test_never_changes_segments_never_increases_travel(self):
        rng = np.random.default_rng(11)
        for n in (0, 1, 2, 3, 7, 40, 300, 1500):
            paths = random_paths(rng, n)
            out, info = optimize.optimise(paths)
            self.assertEqual(len(out), len(paths))
            self.assertEqual(segments(out), segments(paths))
            before = optimize.travel_length(paths)
            after = optimize.travel_length(out)
            self.assertAlmostEqual(info["before"], before)
            self.assertAlmostEqual(info["after"], after)
            self.assertLessEqual(after, before + 1e-9)
            self.assertLessEqual(info["after"], info["greedy"] + 1e-9)

    def test_already_optimal_input_is_not_made_worse(self):
        # Strokes laid end to end from home: zero travel between them.
        paths = [np.array([[i, 0.0], [i + 1.0, 0.0]]) for i in range(50)]
        out, info = optimize.optimise(paths)
        self.assertEqual(segments(out), segments(paths))
        self.assertLessEqual(info["after"], info["before"] + 1e-12)

    def test_reversal_is_used(self):
        # A zig-zag of horizontal strokes all generated left-to-right: the
        # good plan draws alternate rows backwards (boustrophedon).
        paths = [np.array([[0.0, y], [100.0, y]]) for y in range(0, 50, 2)]
        out, info = optimize.optimise(paths)
        self.assertEqual(segments(out), segments(paths))
        # Naive: every row costs a 100 mm carriage return.
        self.assertGreater(info["before"], 2400)
        # Optimal is 48 mm between rows plus the trip home from (0|100, 48).
        self.assertLess(info["after"], 48 + np.hypot(100, 48) + 1e-6)
        flipped = sum(1 for p in out if p[0][0] > p[-1][0])
        self.assertGreaterEqual(flipped, 12)

    def test_greedy_picks_true_nearest_end(self):
        rng = np.random.default_rng(2)
        for trial in range(5):
            paths = random_paths(rng, 120)
            S = np.array([p[0] for p in paths])
            E = np.array([p[-1] for p in paths])
            order, flip = optimize.greedy_order(S, E)
            self.assertEqual(sorted(order.tolist()), list(range(len(paths))))
            pos = np.zeros(2)
            left = set(range(len(paths)))
            for i, f in zip(order.tolist(), flip.tolist()):
                ends = np.array([[S[j], E[j]] for j in sorted(left)]).reshape(-1, 2)
                best = np.hypot(*(ends - pos).T).min()
                chosen = E[i] if f else S[i]
                self.assertAlmostEqual(np.hypot(*(chosen - pos)), best, places=9)
                pos = S[i] if f else E[i]
                left.remove(i)

    def test_two_opt_only_improves_and_untangles(self):
        rng = np.random.default_rng(8)
        paths = random_paths(rng, 400)
        S = np.array([p[0] for p in paths])
        E = np.array([p[-1] for p in paths])
        order = np.arange(len(paths))
        flip = np.zeros(len(paths), dtype=bool)
        o2, f2 = optimize.two_opt(S, E, order, flip)
        out = optimize.apply_order(paths, o2, f2)
        self.assertEqual(segments(out), segments(paths))
        self.assertLess(optimize.travel_length(out), 0.5 * optimize.travel_length(paths))

    def test_deterministic(self):
        rng = np.random.default_rng(4)
        paths = random_paths(rng, 500)
        a, _ = optimize.optimise(paths)
        b, _ = optimize.optimise(paths)
        for p, q in zip(a, b):
            np.testing.assert_array_equal(p, q)


if __name__ == "__main__":
    unittest.main()
