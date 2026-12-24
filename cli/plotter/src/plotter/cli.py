"""Command line: generate pieces, write SVG / G-code / HPGL / previews."""
import argparse
import os
import sys
import time

import numpy as np

from . import export, pieces, pipeline
from .pipeline import Drawing, Machine, fmt_time

SQRT2 = 2 ** 0.5


def build(name, seed=1, paper="a4", margin=12.0, tolerance=0.02, optimise=True, machine=None):
    """Generate one piece and run the stroke pipeline. Returns (Drawing, timings)."""
    mod = pieces.load(name)
    pw, ph = pipeline.PAPER[paper]
    if mod.ORIENTATION == "landscape":
        pw, ph = ph, pw
    # Pieces are composed in A4 millimetres. A3 is exactly A4 scaled by
    # sqrt(2), so a bigger sheet is the same drawing enlarged, with the
    # requested margin kept in real millimetres.
    scale = SQRT2 if paper == "a3" else 1.0
    rng = np.random.default_rng([seed, pieces.NAMES.index(name)])
    t0 = time.perf_counter()
    layers = mod.generate(rng, pw / scale, ph / scale, margin / scale)
    if scale != 1.0:
        for layer in layers:
            layer.paths = [np.asarray(p) * scale for p in layer.paths]
    t_gen = time.perf_counter() - t0
    d = Drawing(mod.TITLE, pw, ph, margin, layers, seed)
    t0 = time.perf_counter()
    pipeline.process(d, tolerance=tolerance, do_optimise=optimise, machine=machine)
    return d, {"generate": t_gen, "process": time.perf_counter() - t0}


def report(d, timings, out=sys.stdout):
    s = d.stats
    w = out.write
    w(f"{d.title}  seed {d.seed}  {d.width:g} x {d.height:g} mm  margin {d.margin:g} mm\n")
    for ls in s["layers"]:
        w(f"  pen {ls['name']:<7} {ls['paths']:>6} strokes  {ls['points']:>7} points"
          f"  (from {ls['paths_in']} strokes / {ls['points_in']} points)\n")
    saved = s["travel_before"] - s["travel_after"]
    pct = 100.0 * saved / s["travel_before"] if s["travel_before"] > 0 else 0.0
    w(f"  pen-down length   {s['pen_down'] / 1000:9.2f} m\n")
    w(f"  pen-up travel     {s['travel_before'] / 1000:9.2f} m as generated\n")
    w(f"                    {s['travel_greedy'] / 1000:9.2f} m after nearest-neighbour\n")
    w(f"                    {s['travel_after'] / 1000:9.2f} m after 2-opt   ({pct:.0f}% less)\n")
    w(f"  pen lifts         {s['lifts']:9d}\n")
    w(f"  est. plot time    {fmt_time(s['plot_time']):>9}   "
      f"(unoptimised {fmt_time(s['plot_time_unoptimised'])})\n")
    w(f"  computed in       {timings['generate']:.2f} s generate, "
      f"{s['t_clip'] + s['t_merge'] + s['t_simplify']:.2f} s clip/merge/simplify, "
      f"{s['t_optimise']:.2f} s optimise\n")


def write_outputs(d, args, svg_path):
    if svg_path:
        with open(svg_path, "w", encoding="utf-8") as fh:
            fh.write(export.to_svg(d))
    if args.gcode:
        with open(args.gcode, "w", encoding="ascii") as fh:
            fh.write(export.to_gcode(d, pen_down=args.pen_down, pen_up=args.pen_up))
    if args.hpgl:
        with open(args.hpgl, "w", encoding="ascii") as fh:
            fh.write(export.to_hpgl(d))
    if args.preview:
        from . import preview
        preview.save_preview(d, args.preview, ppm=args.ppm, seed=d.seed)


def _job(a):
    name, seed, paper, margin, tol, opt, machine = a
    return build(name, seed, paper, margin, tol, opt, machine)


def build_all(args, machine, names=None):
    """All pieces, one process each: the pieces are independent and the
    heavy ones are pure-Python loops, so processes (not threads) scale."""
    names = names or pieces.NAMES
    jobs = [(n, args.seed, args.paper, args.margin, args.tolerance, not args.no_optimise, machine)
            for n in names]
    workers = args.jobs or min(len(jobs), os.cpu_count() or 1)
    if workers <= 1:
        return [_job(j) for j in jobs]
    import multiprocessing as mp
    with mp.get_context("fork" if sys.platform != "win32" else "spawn").Pool(workers) as pool:
        return pool.map(_job, jobs)


HERO_SEEDS = {"ridgeline": 1, "orbs": 2, "flowform": 2}


def main(argv=None):
    ap = argparse.ArgumentParser(
        prog="plot.py",
        description="Generative line art for pen plotters. Writes SVG made only of pen "
                    "strokes in real millimetres, one layer per pen, optimised for pen travel.",
        epilog="pieces: " + ", ".join(pieces.NAMES) + ".  Examples:  plot.py ridgeline --seed 7"
               "   |   plot.py all --outdir out --sheet out/contact.png")
    ap.add_argument("piece", choices=pieces.NAMES + ["all", "list", "hero"],
                    metavar="PIECE", help="a piece name, 'all', 'list' or 'hero'")
    ap.add_argument("--seed", type=int, default=1, metavar="N", help="random seed (default 1); same seed, same file")
    ap.add_argument("--paper", choices=sorted(pipeline.PAPER), default="a4", help="sheet size (default a4)")
    ap.add_argument("--margin", type=float, default=12.0, metavar="MM", help="unplotted border in mm (default 12)")
    ap.add_argument("-o", "--out", metavar="FILE", help="SVG file to write (default <piece>-<seed>.svg)")
    ap.add_argument("--outdir", default="out", metavar="DIR", help="directory for 'all' (default out)")
    ap.add_argument("--gcode", metavar="FILE", help="also write G-code (mm, origin bottom-left)")
    ap.add_argument("--hpgl", metavar="FILE", help="also write HPGL (0.025 mm units)")
    ap.add_argument("--preview", metavar="FILE", help="also write a simulated ink-on-paper PNG")
    ap.add_argument("--ppm", type=float, default=6.0, metavar="N", help="preview pixels per mm (default 6)")
    ap.add_argument("--sheet", metavar="FILE", help="with 'all': PNG contact sheet of every piece")
    ap.add_argument("--tolerance", type=float, default=0.02, metavar="MM",
                    help="path simplification tolerance in mm (default 0.02; 0 disables)")
    ap.add_argument("--no-optimise", action="store_true", help="keep strokes in generated order")
    ap.add_argument("--draw-speed", type=float, default=25.0, metavar="MM/S",
                    help="pen-down speed for the time estimate (default 25)")
    ap.add_argument("--travel-speed", type=float, default=100.0, metavar="MM/S",
                    help="pen-up speed for the time estimate (default 100)")
    ap.add_argument("--lift-time", type=float, default=0.2, metavar="S",
                    help="seconds per pen lift plus lower (default 0.2)")
    ap.add_argument("--pen-down", default="M3 S1000", metavar="CODE",
                    help="G-code that lowers the pen (default 'M3 S1000')")
    ap.add_argument("--pen-up", default="M5", metavar="CODE", help="G-code that raises the pen (default M5)")
    ap.add_argument("--jobs", type=int, default=0, metavar="N", help="worker processes for 'all' (default: one per piece, up to the core count)")
    args = ap.parse_args(argv)

    if args.margin < 0 or args.margin * 2 >= min(pipeline.PAPER[args.paper]):
        ap.error("--margin must be at least 0 and leave some paper to draw on")
    if args.tolerance < 0:
        ap.error("--tolerance cannot be negative")
    if min(args.draw_speed, args.travel_speed) <= 0 or args.lift_time < 0:
        ap.error("speeds must be positive")
    if args.ppm <= 0 or args.ppm > 40:
        ap.error("--ppm must be between 0 and 40")
    machine = Machine(args.draw_speed, args.travel_speed, args.lift_time)

    if args.piece == "list":
        for n in pieces.NAMES:
            mod = pieces.load(n)
            print(f"{n:<13} {mod.ORIENTATION:<10} {mod.__doc__.strip().splitlines()[0]}")
        return 0

    t_start = time.perf_counter()
    if args.piece == "hero":
        from . import preview
        out = args.out or "hero.jpg"
        ds = {}
        for n, s in HERO_SEEDS.items():
            ds[n], _ = build(n, s, "a4", 12.0, 0.02, True, machine)
        # (drawing, centre x, centre y, sheet height, rotation): fractions of the frame.
        preview.flat_lay([(ds["ridgeline"], 0.28, 0.345, 0.64, 3.0),
                          (ds["flowform"], 0.82, 0.50, 1.00, -6.0),
                          (ds["orbs"], 0.475, 0.755, 0.50, -4.0)], out)
        print(f"wrote {out} in {time.perf_counter() - t_start:.1f} s")
        return 0

    if args.piece == "all":
        os.makedirs(args.outdir, exist_ok=True)
        results = build_all(args, machine)
        tot_down = tot_before = tot_after = 0.0
        for name, (d, tm) in zip(pieces.NAMES, results):
            path = os.path.join(args.outdir, f"{name}.svg")
            with open(path, "w", encoding="utf-8") as fh:
                fh.write(export.to_svg(d))
            report(d, tm)
            print(f"  wrote {path}  ({os.path.getsize(path) / 1024:.0f} KB)\n")
            tot_down += d.stats["pen_down"]
            tot_before += d.stats["travel_before"]
            tot_after += d.stats["travel_after"]
        t_gen = time.perf_counter() - t_start
        if args.sheet:
            from . import preview
            preview.contact_sheet([d for d, _ in results], args.sheet)
            print(f"wrote {args.sheet}")
        print(f"{len(results)} pieces: {tot_down / 1000:.1f} m of ink, pen-up travel "
              f"{tot_before / 1000:.1f} m -> {tot_after / 1000:.1f} m. "
              f"Generated and optimised in {t_gen:.1f} s wall, "
              f"{time.perf_counter() - t_start:.1f} s with the contact sheet.")
        return 0

    d, tm = build(args.piece, args.seed, args.paper, args.margin, args.tolerance,
                  not args.no_optimise, machine)
    svg = args.out or f"{args.piece}-{args.seed}.svg"
    t0 = time.perf_counter()
    try:
        write_outputs(d, args, svg)
    except OSError as e:
        print(f"plot.py: cannot write output: {e}", file=sys.stderr)
        return 1
    report(d, tm)
    extra = [p for p in (args.gcode, args.hpgl, args.preview) if p]
    print(f"  wrote {svg} ({os.path.getsize(svg) / 1024:.0f} KB)"
          + ("".join(f", {p}" for p in extra))
          + f" in {time.perf_counter() - t0:.2f} s")
    return 0
