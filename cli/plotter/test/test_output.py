import re
import unittest
import xml.etree.ElementTree as ET

import numpy as np

import _path  # noqa: F401
from plotter import export, geom, pieces, pipeline
from plotter.cli import build, main

SVG = "{http://www.w3.org/2000/svg}"
_cache = {}
_second = {}


def _build_job(key):
    return key, build(*key)[0]


def setUpModule():
    """Build every piece for seed 1, then again in fresh worker processes:
    the second run is what the determinism test compares against, so it also
    covers "same result in another process"."""
    import multiprocessing as mp
    import os
    again = [(n, 1, "a4", 12.0) for n in pieces.NAMES]
    keys = again + [(n, 3, "a4", 12.0) for n in ("ridgeline", "harmonograph", "circuit")]
    with mp.get_context("fork").Pool(min(4, os.cpu_count() or 1)) as pool:
        _cache.update(pool.map(_build_job, keys, chunksize=1))
    with mp.get_context("fork").Pool(min(4, os.cpu_count() or 1)) as pool:
        _second.update(pool.map(_build_job, again, chunksize=1))


def built(name, seed=1, paper="a4", margin=12.0):
    key = (name, seed, paper, margin)
    if key not in _cache:
        _cache[key] = build(name, seed, paper, margin)[0]
    return _cache[key]


def svg_strokes(text):
    """Parse an SVG with a real XML parser; return (root, {layer: [points]})."""
    root = ET.fromstring(text)
    layers = {}
    for g in root.findall(SVG + "g"):
        strokes = []
        for pl in g.findall(SVG + "polyline"):
            pts = np.array([[float(v) for v in pair.split(",")]
                            for pair in pl.get("points").split()])
            strokes.append(pts)
        layers[g.get("id")] = strokes
    return root, layers


class SvgTest(unittest.TestCase):
    def test_every_piece_is_well_formed_and_inside_the_margins(self):
        for name in pieces.NAMES:
            with self.subTest(piece=name):
                d = built(name)
                root, layers = svg_strokes(export.to_svg(d))
                self.assertEqual(root.tag, SVG + "svg")
                self.assertEqual(root.get("width"), f"{d.width:g}mm")
                self.assertEqual(root.get("height"), f"{d.height:g}mm")
                self.assertEqual(root.get("viewBox"), f"0 0 {d.width:g} {d.height:g}")
                # Strokes only: nothing but title, desc, layers of polylines.
                for el in root.iter():
                    self.assertIn(el.tag, {SVG + t for t in ("svg", "title", "desc", "g", "polyline")})
                self.assertEqual(len(layers), len(d.layers))
                x0, y0, x1, y1 = d.rect
                n = 0
                for layer, strokes in zip(d.layers, layers.values()):
                    self.assertEqual(len(strokes), len(layer.paths))
                    for s in strokes:
                        self.assertGreaterEqual(len(s), 2)
                        self.assertTrue(np.isfinite(s).all())
                        self.assertGreaterEqual(s[:, 0].min(), x0 - 1e-9)
                        self.assertLessEqual(s[:, 0].max(), x1 + 1e-9)
                        self.assertGreaterEqual(s[:, 1].min(), y0 - 1e-9)
                        self.assertLessEqual(s[:, 1].max(), y1 + 1e-9)
                        n += 1
                self.assertGreater(n, 0)

    def test_paper_sizes_and_orientation(self):
        d = built("ridgeline")
        self.assertEqual((d.width, d.height), (297.0, 210.0))
        d = built("moire")
        self.assertEqual((d.width, d.height), (210.0, 297.0))
        d3 = built("moire", paper="a3", margin=20.0)
        self.assertEqual((d3.width, d3.height), (297.0, 420.0))
        x0, y0, x1, y1 = d3.rect
        self.assertEqual((x0, y0, x1, y1), (20.0, 20.0, 277.0, 400.0))
        allp = np.vstack([p for layer in d3.layers for p in layer.paths])
        self.assertGreaterEqual(allp[:, 0].min(), 20.0)
        self.assertLessEqual(allp[:, 0].max(), 277.0)
        self.assertGreaterEqual(allp[:, 1].min(), 20.0)
        self.assertLessEqual(allp[:, 1].max(), 400.0)
        # The moire runs off the sheet, so the clipper must have cut at the margin.
        self.assertAlmostEqual(allp[:, 0].min(), 20.0, places=9)
        self.assertAlmostEqual(allp[:, 0].max(), 277.0, places=9)

    def test_same_seed_same_bytes_other_seed_differs(self):
        for name in pieces.NAMES:
            with self.subTest(piece=name):
                a = export.to_svg(built(name, 1))
                b = export.to_svg(_second[(name, 1, "a4", 12.0)])
                self.assertEqual(a, b)
        for name in ("ridgeline", "harmonograph", "circuit"):
            self.assertNotEqual(export.to_svg(built(name, 1)), export.to_svg(built(name, 3)))

    def test_stats_are_consistent(self):
        for name in pieces.NAMES:
            with self.subTest(piece=name):
                d = built(name)
                s = d.stats
                paths = [p for layer in d.layers for p in layer.paths]
                self.assertEqual(s["lifts"], len(paths))
                self.assertAlmostEqual(s["pen_down"], geom.total_length(paths), places=6)
                self.assertLessEqual(s["travel_after"], s["travel_greedy"] + 1e-6)
                self.assertLessEqual(s["travel_after"], s["travel_before"] + 1e-6)
                m = pipeline.Machine()
                want = (s["pen_down"] / m.draw_speed + s["travel_after"] / m.travel_speed
                        + s["lifts"] * m.lift_time)
                self.assertAlmostEqual(s["plot_time"], want, places=6)

    def test_optimiser_keeps_the_drawing(self):
        # Same piece with and without optimisation: same ink, same strokes.
        a = build("circuit", 2, optimise=False)[0]
        b = build("circuit", 2, optimise=True)[0]
        self.assertAlmostEqual(a.stats["pen_down"], b.stats["pen_down"], places=6)
        self.assertEqual(a.stats["paths"], b.stats["paths"])
        self.assertLess(b.stats["travel_after"], 0.5 * a.stats["travel_after"])

        def key(d):
            out = []
            for layer in d.layers:
                for p in layer.paths:
                    q = np.round(p, 6)
                    fwd, rev = q.tolist(), q[::-1].tolist()
                    out.append(tuple(map(tuple, min(fwd, rev))))
            return sorted(out)
        self.assertEqual(key(a), key(b))


class CircuitTest(unittest.TestCase):
    def test_traces_never_touch_or_cross(self):
        for seed in (1, 3):
            d = built("circuit", seed)
            traces = d.layers[0].paths
            a = np.vstack([p[:-1] for p in traces])
            b = np.vstack([p[1:] for p in traces])
            owner = np.concatenate([np.full(len(p) - 1, i) for i, p in enumerate(traces)])

            def side(p, q, r):          # which side of p->q each r lies on
                return ((q[:, None, 0] - p[:, None, 0]) * (r[None, :, 1] - p[:, None, 1])
                        - (q[:, None, 1] - p[:, None, 1]) * (r[None, :, 0] - p[:, None, 0]))
            d1, d2 = side(a, b, a), side(a, b, b)
            d3, d4 = side(a, b, a).T, side(a, b, b).T
            eps = 1e-9
            # Proper crossings between segments of different traces.
            cross = (d1 * d2 < -eps) & (d3 * d4 < -eps)
            other = owner[:, None] != owner[None, :]
            self.assertEqual(int((cross & other).sum()), 0)
            # No two different traces come closer than well under one grid pitch.
            mid = 0.5 * (a + b)
            dist = np.hypot(mid[:, None, 0] - mid[None, :, 0], mid[:, None, 1] - mid[None, :, 1])
            dist[~other] = np.inf
            self.assertGreater(dist.min(), 0.6)


class MachineFormatsTest(unittest.TestCase):
    def test_gcode_round_trip(self):
        d = built("orbs")
        text = export.to_gcode(d)
        self.assertTrue(text.isascii())
        strokes, cur, down, pos = [], None, False, None
        for line in text.splitlines():
            line = line.split(";")[0].strip()
            if not line:
                continue
            if line == "M3 S1000":
                down, cur = True, [pos]
            elif line == "M5":
                if down:
                    strokes.append(np.array(cur))
                down = False
            m = re.match(r"G([01]) X(-?[\d.]+) Y(-?[\d.]+)", line)
            if m:
                pos = (float(m.group(2)), float(m.group(3)))
                self.assertEqual(m.group(1) == "1", down)   # G1 only with the pen down
                self.assertTrue(0 <= pos[0] <= d.width and 0 <= pos[1] <= d.height)
                if down:
                    cur.append(pos)
        paths = [p for layer in d.layers for p in layer.paths]
        self.assertEqual(len(strokes), len(paths))
        for s, p in zip(strokes, paths):
            want = np.column_stack([p[:, 0], d.height - p[:, 1]])   # y flipped
            np.testing.assert_allclose(s, want, atol=0.0051)
        self.assertEqual(text.count("M0 "), len(d.layers) - 1)      # one pause per pen change

    def test_hpgl_round_trip(self):
        d = built("ridgeline")
        text = export.to_hpgl(d)
        cmds = [c for c in text.replace("\n", "").split(";") if c]
        self.assertEqual(cmds[0], "IN")
        strokes, pos = [], None
        for c in cmds:
            op, arg = c[:2], c[2:]
            self.assertIn(op, ("IN", "SP", "PU", "PD"))
            if op == "PU" and arg:
                pos = tuple(int(v) for v in arg.split(","))
            elif op == "PD":
                v = [int(x) for x in arg.split(",")]
                strokes.append(np.array([pos] + list(zip(v[0::2], v[1::2])), dtype=float) / 40.0)
        paths = [p for layer in d.layers for p in layer.paths]
        self.assertEqual(len(strokes), len(paths))
        for s, p in zip(strokes, paths):
            want = np.column_stack([p[:, 0], d.height - p[:, 1]])
            np.testing.assert_allclose(s, want, atol=0.0126)        # half a plotter unit
        self.assertEqual([c for c in cmds if c.startswith("SP")], ["SP1", "SP2", "SP0"])


class CliTest(unittest.TestCase):
    def test_bad_arguments_exit_with_usage_error(self):
        import contextlib
        import io
        for argv in (["nosuchpiece"], ["moire", "--margin", "200"], ["moire", "--paper", "a9"],
                     ["moire", "--tolerance", "-1"]):
            with self.subTest(argv=argv), contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit) as cm:
                    main(argv)
                self.assertEqual(cm.exception.code, 2)


if __name__ == "__main__":
    unittest.main()
