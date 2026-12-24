"""Command line front end: `sculpt list | make | all | check | render | hero`."""
from __future__ import annotations

import argparse
import os
import sys
import time
from multiprocessing import Pool

import numpy as np

from .mesh import Mesh, Report
from .pieces import PIECES
from .stl import read_stl, write_stl

# Camera (azimuth, elevation in degrees) that flatters each piece on the sheet.
VIEWS = {"vase": (30, 20), "tower": (28, 13), "orb": (30, 18),
         "shell": (20, 20), "knot": (25, 38), "mobius": (38, 14)}


def describe(rep: Report, expected=None) -> str:
    """One line of measurements, in the units a slicer shows."""
    s = rep.size
    genus = f"genus {rep.genus:g}"
    if expected is not None:
        genus += " (as designed)" if rep.genus == expected else f" (DESIGNED {expected})"
    state = "watertight, manifold, normals out" if rep.ok else "NOT PRINTABLE: " + "; ".join(rep.problems())
    return (f"{rep.triangles:>9,} triangles  {s[0]:6.1f} x {s[1]:5.1f} x {s[2]:5.1f} mm  "
            f"volume {rep.volume / 1000:6.2f} cm3  area {rep.area / 100:6.1f} cm2  {genus}  [{state}]")


def parse_params(items) -> dict:
    out = {}
    for item in items or []:
        if "=" not in item:
            raise ValueError(f"expected name=value, got '{item}'")
        key, value = item.split("=", 1)
        try:
            out[key.strip()] = float(value)
        except ValueError:
            raise ValueError(f"parameter {key}: '{value}' is not a number") from None
    return out


def build_job(job):
    """Worker: build one piece, measure it, optionally save and photograph it.

    Runs in a separate process for `all`, so it returns plain data.
    """
    name, seed, overrides, res, stl_path, tile = job
    piece = PIECES[name]
    t0 = time.perf_counter()
    mesh, params, dropped = piece.make(seed, overrides, res)
    t_mesh = time.perf_counter() - t0
    t0 = time.perf_counter()
    rep = mesh.check()
    t_check = time.perf_counter() - t0
    size = write_stl(stl_path, mesh, f"sculpt {name} seed {seed}") if stl_path else 0
    image = None
    t_render = 0.0
    if tile:
        t0 = time.perf_counter()
        image = render_single(mesh, piece.tint, VIEWS.get(name, (30, 20)), *tile)
        t_render = time.perf_counter() - t0
    return dict(name=name, mesh=mesh, params=params, dropped=dropped, report=rep, bytes=size,
                t_mesh=t_mesh, t_check=t_check, t_render=t_render, image=image)


def render_single(mesh: Mesh, tint, view, width, height, ss=2):
    from .render import Scene
    scene = Scene()
    scene.add(mesh, tint)
    eye, target, fov = scene.auto_camera(view[0], view[1], aspect=width / height)
    return scene.render(width, height, eye, target, fov, ss=ss)


def _font(size, bold=False):
    from PIL import ImageFont
    for path in ("/usr/share/fonts/truetype/dejavu/DejaVuSans%s.ttf" % ("-Bold" if bold else ""),
                 "/System/Library/Fonts/Helvetica.ttc", "C:/Windows/Fonts/arial.ttf"):
        try:
            return ImageFont.truetype(path, size)
        except OSError:
            continue
    return ImageFont.load_default()


def contact_sheet(results, path, tile=(640, 520)):
    """Paste the per-piece renders into a 3 x 2 sheet with measured captions."""
    from PIL import Image, ImageDraw
    cols, cap = 3, 76
    rows = -(-len(results) // cols)
    sheet = Image.new("RGB", (cols * tile[0], rows * (tile[1] + cap)), (247, 245, 242))
    draw = ImageDraw.Draw(sheet)
    for i, r in enumerate(results):
        x, y = (i % cols) * tile[0], (i // cols) * (tile[1] + cap)
        sheet.paste(Image.fromarray(r["image"]), (x, y))
        rep, piece = r["report"], PIECES[r["name"]]
        s = rep.size
        draw.text((x + 24, y + tile[1] + 10), piece.title, fill=(40, 38, 36), font=_font(22, True))
        draw.text((x + 24, y + tile[1] + 42),
                  f"{rep.triangles:,} triangles   {s[0]:.0f} x {s[1]:.0f} x {s[2]:.0f} mm   "
                  f"{rep.volume / 1000:.1f} cm3   genus {rep.genus:g}",
                  fill=(110, 105, 100), font=_font(15))
    sheet.save(path, quality=92)
    return sheet.size


def hero_image(meshes: dict, width=1600, height=900, ss=2):
    """All six on one table, arranged like a group product shot."""
    from .render import Scene
    scene = Scene()
    layout = {   # position on the table (mm) and turn about the vertical (degrees)
        "tower": ((-140, 78), 20), "vase": ((-42, 52), 0), "orb": ((62, 58), 25),
        "mobius": ((172, 56), -62), "knot": ((-98, -92), 15), "shell": ((66, -88), 200),
    }
    for name, (at, turn) in layout.items():
        if name in meshes:
            scene.add(meshes[name], PIECES[name].tint, at=at, turn=turn)
    lo, hi = scene.bounds()
    target = np.array([(lo[0] + hi[0]) / 2, 0.0, 66.0])
    eye = target + 880 * np.array([0.10, -0.95, 0.30])
    return scene.render(width, height, eye, target, fov=19.0, ss=ss)


def run_jobs(jobs, workers):
    if workers <= 1 or len(jobs) <= 1:
        return [build_job(j) for j in jobs]
    with Pool(min(workers, len(jobs))) as pool:
        return pool.map(build_job, jobs, chunksize=1)


def print_result(r):
    piece = PIECES[r["name"]]
    expected = piece.genus(r["params"]) if piece.genus else None
    print(f"{piece.title}")
    print(f"  {describe(r['report'], expected)}")
    extra = f"  mesh {r['t_mesh']:.2f} s, checks {r['t_check']:.2f} s"
    if r["t_render"]:
        extra += f", render {r['t_render']:.2f} s"
    if r["bytes"]:
        extra += f", STL {r['bytes'] / 1e6:.1f} MB"
    if r["dropped"]:
        extra += f"; removed {r['dropped']} loose crumb(s) smaller than the grid"
    print(extra)


def cmd_list(args):
    for piece in PIECES.values():
        print(f"{piece.name:7s} {piece.title} - {piece.blurb}")
        for key, spec in piece.params.items():
            rng = f"  [seed range {spec.lo:g}..{spec.hi:g}]" if spec.lo is not None else ""
            print(f"    {key:12s} {spec.default:<7g} {spec.help}{rng}")
        if piece.res:
            print(f"    {'--res':12s} {piece.res:<7g} sampling grid, mm (smaller = finer, slower, bigger file)")
        print()
    return 0


def cmd_make(args):
    if args.piece not in PIECES:
        raise ValueError(f"unknown piece '{args.piece}'; choose from: {', '.join(PIECES)}")
    out = args.output or f"{args.piece}.stl"
    r = build_job((args.piece, args.seed, parse_params(args.param), args.res, out, None))
    print_result(r)
    print(f"  wrote {out}")
    if args.png:
        from PIL import Image
        t0 = time.perf_counter()
        img = render_single(r["mesh"], PIECES[args.piece].tint, VIEWS.get(args.piece, (30, 20)), 1200, 900)
        Image.fromarray(img).save(args.png)
        print(f"  wrote {args.png} ({time.perf_counter() - t0:.2f} s render)")
    return 0 if r["report"].ok else 1


def cmd_all(args):
    os.makedirs(args.out, exist_ok=True)
    t0 = time.perf_counter()
    tile = (640, 520) if not args.no_sheet else None
    jobs = [(name, args.seed, {}, None if args.scale == 1 or not PIECES[name].res
             else PIECES[name].res * args.scale,
             os.path.join(args.out, f"{name}.stl"), tile) for name in PIECES]
    results = run_jobs(jobs, args.jobs)
    for r in results:
        print_result(r)
    total_tris = sum(r["report"].triangles for r in results)
    cpu = sum(r["t_mesh"] + r["t_check"] + r["t_render"] for r in results)
    print(f"\n{len(results)} pieces, {total_tris:,} triangles, "
          f"{sum(r['bytes'] for r in results) / 1e6:.0f} MB of STL in {args.out}/")
    if tile:
        path = os.path.join(args.out, "sheet.png")
        size = contact_sheet(results, path, tile)
        print(f"contact sheet {size[0]}x{size[1]}: {path}")
    if args.hero:
        from PIL import Image
        th = time.perf_counter()
        img = hero_image({r["name"]: r["mesh"] for r in results})
        Image.fromarray(img).save(args.hero, quality=93)
        print(f"group shot: {args.hero} ({time.perf_counter() - th:.1f} s)")
    wall = time.perf_counter() - t0
    print(f"wall time {wall:.1f} s on {min(args.jobs, len(jobs))} processes ({cpu:.1f} s of work)")
    return 0 if all(r["report"].ok for r in results) else 1


def cmd_check(args):
    status = 0
    for path in args.files:
        t0 = time.perf_counter()
        rep = read_stl(path).check()
        print(f"{path}\n  {describe(rep)}\n  {rep.components} shell(s), "
              f"Euler characteristic {rep.euler}, checked in {time.perf_counter() - t0:.2f} s")
        status |= 0 if rep.ok else 1
    return status


def cmd_render(args):
    from PIL import Image
    mesh = read_stl(args.file).on_bed()
    t0 = time.perf_counter()
    img = render_single(mesh, (0.93, 0.92, 0.90), (args.azimuth, args.elevation), args.width, args.height)
    Image.fromarray(img).save(args.output)
    print(f"wrote {args.output} ({len(mesh.f):,} triangles, {time.perf_counter() - t0:.2f} s)")
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(
        prog="sculpt", description="Generate 3D-printable mathematical sculptures as binary STL, "
        "verify that they are watertight, and photograph them with a built-in renderer.")
    sub = ap.add_subparsers(dest="cmd", metavar="command")
    sub.add_parser("list", help="show the pieces and their parameters").set_defaults(fn=cmd_list)

    mk = sub.add_parser("make", help="build one piece and write an STL")
    mk.add_argument("piece", help="one of: " + ", ".join(PIECES))
    mk.add_argument("-o", "--output", help="STL path (default PIECE.stl)")
    mk.add_argument("-s", "--seed", type=int, default=0,
                    help="0 = catalogue version (default); other seeds vary the design")
    mk.add_argument("-p", "--param", action="append", metavar="NAME=VALUE",
                    help="set a parameter (repeatable); see `sculpt list`")
    mk.add_argument("--res", type=float, help="grid spacing in mm for the implicit pieces")
    mk.add_argument("--png", help="also render a picture to this file")
    mk.set_defaults(fn=cmd_make)

    al = sub.add_parser("all", help="build all six, write STLs and a contact sheet")
    al.add_argument("-o", "--out", default="out", help="output directory (default out)")
    al.add_argument("-s", "--seed", type=int, default=0)
    al.add_argument("-j", "--jobs", type=int, default=min(4, os.cpu_count() or 1),
                    help="worker processes (default: up to 4)")
    al.add_argument("--scale", type=float, default=1.0,
                    help="multiply every grid spacing (2 = quick draft, 0.7 = fine)")
    al.add_argument("--no-sheet", action="store_true", help="skip the contact sheet")
    al.add_argument("--hero", metavar="FILE", help="also render the six together to FILE")
    al.set_defaults(fn=cmd_all)

    ck = sub.add_parser("check", help="test any binary STL for printability")
    ck.add_argument("files", nargs="+")
    ck.set_defaults(fn=cmd_check)

    rd = sub.add_parser("render", help="photograph any binary STL")
    rd.add_argument("file")
    rd.add_argument("-o", "--output", default="render.png")
    rd.add_argument("--azimuth", type=float, default=30)
    rd.add_argument("--elevation", type=float, default=20)
    rd.add_argument("--width", type=int, default=1200)
    rd.add_argument("--height", type=int, default=900)
    rd.set_defaults(fn=cmd_render)

    args = ap.parse_args(argv)
    if not args.cmd:
        ap.print_help()
        return 2
    try:
        return args.fn(args)
    except (ValueError, OSError) as err:
        print(f"sculpt: {err}", file=sys.stderr)
        return 2
