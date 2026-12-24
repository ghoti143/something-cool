# Plotter

Generative line art for pen plotters. A pen plotter is a robot arm holding a real pen: it can only
lower the pen, move, and lift it again, so a drawing for it is nothing but strokes. This program
makes six original drawings from a seed, as SVG files in real millimetres on A4 or A3 with one layer
per pen colour, and then does the unglamorous part that decides whether a plot takes twenty minutes
or two hours: clipping to the margins, hidden-line removal, joining and simplifying strokes, and
ordering them so the pen wastes as little time in the air as possible.

![Three plotted sheets lying on a cutting mat](docs/hero.jpg)

**[Watch it draw in your browser](https://ghoti143.github.io/something-cool/cli/plotter/web/index.html)**, with nothing to install. The page runs this Python program under [Pyodide](https://pyodide.org), then draws the strokes in the order the
pen would make them. SVG, G-code and HPGL files can be downloaded there.

The picture above is not a photograph. It is the program's own preview rasteriser (in
`src/plotter/preview.py`) simulating ink on paper from the same strokes that go into the SVG files.
Nothing here has been run on a physical plotter.

Sample output, committed: [ridgeline.svg](docs/ridgeline.svg), [orbs.svg](docs/orbs.svg),
[flowform.svg](docs/flowform.svg), and all six pieces at seed 1 on a
[contact sheet](docs/contact.jpg).

## Run it

Needs Python 3 with `numpy` and `Pillow` (Pillow is only used for preview images). Tested with
Python 3.13, numpy 2.5 and Pillow 13.
Nothing to build.

```
make demo                     # all six pieces to out/*.svg, plus out/contact.png
make test                     # 43 tests
python3 plot.py list          # the pieces
python3 plot.py ridgeline --seed 7
python3 plot.py orbs --seed 2 --paper a3 --preview orbs.png --gcode orbs.gcode --hpgl orbs.hpgl
python3 plot.py all --outdir out --sheet out/contact.png
make hero                     # rebuild docs/hero.jpg
```

Every run prints what the plot will cost:

```
Circuit  seed 1  210 x 297 mm  margin 12 mm
  pen teal       635 strokes     2093 points  (from 635 strokes / 7103 points)
  pen black     1750 strokes    22229 points  (from 1859 strokes / 22338 points)
  pen-down length       22.01 m
  pen-up travel         66.49 m as generated
                         9.96 m after nearest-neighbour
                         8.27 m after 2-opt   (88% less)
  pen lifts              2385
  est. plot time       24m00s   (unoptimised 33m42s)
```

## The pieces

| Name | Sheet | What it is |
| --- | --- | --- |
| `ridgeline` | landscape, 2 pens | A mountain lake as ridgelines in true perspective, with a ringed sun setting behind the range. Hidden lines removed with a floating horizon. |
| `flowform` | portrait, 1 pen | A pile of pebbles with no outlines: tone is only the spacing between streamlines, 0.5 mm in shadow to 4 mm in light. |
| `orbs` | landscape, 2 pens | A ball resting in a torus, with marbles, shaded by hatch lines that double in density as the surface darkens. Occlusion and cast shadows by ray tests. |
| `moire` | portrait, 2 pens | Two fields of slightly wobbling concentric rings. The large petal shapes are interference; neither field contains them. |
| `circuit` | portrait, 2 pens | An invented circuit board: chips placed by recursive subdivision, traces grown on a grid with 45 degree bends that never touch. |
| `harmonograph` | portrait, 2 pens | A rotary harmonograph figure: two counter-rotating damped motions, each pen draws one unbroken stroke many metres long. |

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `PIECE` | | a piece name, `all`, `list`, or `hero` |
| `--seed N` | 1 | random seed; the same seed always writes the same bytes |
| `--paper a4\|a3` | a4 | sheet size; orientation is chosen by the piece |
| `--margin MM` | 12 | border the pen never enters |
| `-o FILE` | `<piece>-<seed>.svg` | SVG to write |
| `--outdir DIR` | out | where `all` writes |
| `--gcode FILE` | | also write G-code (mm, absolute, origin bottom-left) |
| `--pen-down CODE`, `--pen-up CODE` | `M3 S1000`, `M5` | the G-code your machine uses to move the pen |
| `--hpgl FILE` | | also write HPGL (0.025 mm plotter units) |
| `--preview FILE` | | simulated ink-on-paper PNG of this piece |
| `--ppm N` | 6 | preview resolution, pixels per mm |
| `--sheet FILE` | | with `all`: contact sheet of every piece (PNG or JPEG) |
| `--tolerance MM` | 0.02 | simplification tolerance; 0 keeps every vertex |
| `--no-optimise` | | keep strokes in the order they were generated |
| `--draw-speed`, `--travel-speed`, `--lift-time` | 25 mm/s, 100 mm/s, 0.2 s | numbers behind the plot-time estimate |
| `--jobs N` | one per piece | worker processes for `all` |

## How it works

**The stroke pipeline** (`pipeline.py`) runs on every pen layer, in this order:

1. *Clip* each polyline to the margin rectangle with Liang-Barsky, vectorised over all segments. A
   stroke that leaves and comes back becomes several strokes.
2. *Merge* strokes whose ends coincide (within 0.05 mm) into one, using a hash grid of end points.
   Clipping and hidden-line removal cut curves up; this puts whole rings back together.
3. *Simplify* with Ramer-Douglas-Peucker. Every dropped vertex is guaranteed to lie within the
   tolerance of the segment that replaced it. At the default 0.02 mm this removes between half and
   nine tenths of the vertices, depending on the piece.
4. *Order* the strokes. First greedy nearest neighbour: from where the pen is, go to the closest
   unused stroke end, drawing the stroke backwards if its tail is closer. Then 2-opt: reverse a run
   of consecutive strokes (their order and their direction) whenever that shortens the two jumps at
   the ends of the run. The input order is always kept as a fallback, so the result is never worse.

**Hidden lines, terrain** (`hidden.py`, `FloatingHorizon`). The camera looks level with the film
shifted down, so depth depends only on distance and each ground profile is a function of screen x.
Profiles are drawn nearest first. The silhouette of everything drawn so far is stored as one height
per 0.25 mm column, and a new profile is visible only where it is above it. Where the two cross
between columns the crossing is interpolated, so stroke ends are exact for the piecewise-linear
profiles rather than snapped to the grid. The sun's rings are clipped against the same silhouette,
and the lake hides what is behind it even where it is left blank.

**Hidden lines, solids** (`hidden.py`, `blocked` and `visible_runs`). The scene is a signed distance
function (torus and spheres). A point on a surface curve is drawn if the surface faces the viewer
and a ray from the point towards the viewer escapes without hitting anything (sphere tracing). The
same ray test aimed at the light answers "is this point in a cast shadow". Each curve is sampled,
and every change between visible and hidden is then located by 12 rounds of bisection, so a stroke
ends where the occluder's edge really is, not at the nearest sample.

**Tone from line spacing** (`pieces/flowform.py`). Streamlines of a direction field are placed with
the evenly-spaced-streamline method of Jobard and Lefer, with the separation distance made a
function of tone. New lines are seeded one separation to the side of existing ones; a line stops
when it would come closer than half the local separation to any other line, or when it reaches the
edge of the pebble it is on (found by bisection). Proximity queries use 1 mm buckets.

**The preview** (`preview.py`). Strokes are resampled to points a third of a pixel apart, nudged by
a smooth random wobble, weighted by an uneven ink flow with a little pooling at pen-down and pen-up,
splatted bilinearly into an accumulation buffer and blurred with a Gaussian the width of the nib.
Ink per area becomes opacity through `1 - exp(-k * ink)` and multiplies warm, slightly mottled
paper by the pen colour. The flat-lay picture rotates the sheets and adds two blurred shadows each.

## Why it is fast

Measured here on a shared 4-core machine: `make demo` takes about 4 s when the machine is quiet
(2.7 s to generate, process and optimise all six pieces, the rest for the contact sheet) and up to
13 s when the other cores are busy. Running the pieces one after another (`--jobs 1`), the slowest
is `flowform` at about 3 s; `ridgeline` takes 0.5 s.

- The six pieces are independent, so `all` runs one process per piece.
- Geometry is numpy arrays end to end. Clipping, RDP distance tests, the floating horizon, the
  ray tests and the rasteriser all work on whole arrays; the ray tracer drops finished rays from
  its working set each step.
- Nearest-neighbour search uses a uniform grid with about two stroke ends per cell, so ordering
  2400 strokes means looking at a few cells per step rather than 4800 ends.
- A 2-opt move changes only two jumps, so the gain of every possible move for one jump is a single
  vectorised expression. The work is capped by a fixed number of evaluations rather than a clock,
  which keeps the output identical from run to run.
- The streamline tracer is a scalar Python loop by nature. It reads its fields through
  `memoryview`s (plain floats, no numpy scalar overhead) and its spatial buckets are a flat list.

## What is real and what is simplified

Real:

- The SVG contains only `<polyline>` strokes in millimetres, inside the margins; the tests parse
  every piece with an XML parser and check each coordinate.
- Clipping, RDP, the optimiser's invariants (same set of drawn segments, never more travel) and
  both hidden-line methods are tested against cases with known answers.
- Same seed, same file, byte for byte, including across processes.
- The perspective in `ridgeline`, the lighting and shadows in `orbs`, and the harmonograph equations
  are computed, not faked.

Simplified, or not verified:

- **No physical plotter was used.** The G-code and HPGL writers are tested by parsing their output
  back into strokes, not on a machine. G-code dialects differ; set `--pen-down` and `--pen-up` for
  yours. Layer names start with a number ("1 black"), which is the convention I understand
  Inkscape-based plotter tools use to pick a layer; check it against your tool.
- The plot-time estimate assumes constant speeds and a fixed time per lift. Real machines
  accelerate, so drawings made of thousands of short strokes (`circuit`) will take longer than
  stated.
- The optimiser is a heuristic. On the large layers 2-opt stops at its evaluation budget, not at a
  local optimum, and nothing here is claimed to be the shortest tour. Each pen is ordered on its own.
- `orbs` hides lines by ray tests with a small surface offset (about 0.1 mm on paper), not by
  solving silhouettes analytically. The camera is orthographic.
- `ridgeline` is exact for the sampled profiles, which are piecewise linear on a 0.25 mm grid.
- A3 output is the A4 composition scaled by the square root of 2, not a recomposed drawing with
  more detail; the margin stays in real millimetres.
- Pen wobble, ink flow and paper grain exist only in the preview. The SVG is clean geometry.
- `circuit` is decoration. It is not a netlist and would not do anything as a board.
- The pebbles in `flowform` are a 2D field with painted-on shading and offset shadows, not a 3D
  scene.

## Code

| File | What it does |
| --- | --- |
| `plot.py` | entry point |
| `src/plotter/cli.py` | arguments, the report, running pieces in parallel |
| `src/plotter/pipeline.py` | paper sizes, pens, `Drawing`, the clip/merge/simplify/order pipeline, statistics |
| `src/plotter/geom.py` | Liang-Barsky clipping, Ramer-Douglas-Peucker, end-point merging |
| `src/plotter/optimize.py` | nearest-neighbour ordering on a grid, 2-opt with reversal |
| `src/plotter/hidden.py` | floating horizon; signed distance functions, sphere tracing, bisection of visibility changes |
| `src/plotter/noise.py` | seeded gradient noise |
| `src/plotter/export.py` | SVG, G-code and HPGL writers |
| `src/plotter/preview.py` | ink-on-paper rasteriser, contact sheet, flat-lay picture |
| `src/plotter/pieces/*.py` | the six drawings |
| `test/test_geom.py` | clipping against dense sampling, RDP error bound, merging |
| `test/test_optimize.py` | segment set unchanged, travel never longer, greedy picks the true nearest end |
| `test/test_hidden.py` | horizon and ray-test cases with exact answers |
| `test/test_output.py` | SVG well-formed and inside the margins, determinism, G-code and HPGL round trips |
| `test/test_preview.py` | the rasteriser: stroke width, anti-aliasing, ink proportional to length |
