# Sculpt

A command-line generator of 3D-printable mathematical sculptures. It writes real
binary STL files (a gyroid-walled vase, a twisting lattice tower, a Voronoi orb, a
seashell, a torus knot and a Moebius band), proves each one is a closed,
consistently oriented surface that a slicer will accept, and photographs them
with its own software renderer. No 3D library: Python and
numpy, with Pillow only to save the pictures.

![Six white and pastel sculptures on a seamless studio backdrop](docs/hero.jpg)

**[Shape one in your browser](https://ghoti143.github.io/something-cool/cli/sculpt/web/index.html)**, with nothing to install. The page runs this Python program under [Pyodide](https://pyodide.org), with a slider for each parameter, and shows
the STL file it writes. The software renderer is not used there; the picture is drawn with WebGL.

Every pixel above was drawn by `src/sculpt/render.py`; every shape is one of the
STL files `make demo` writes.

## Run it

Needs `python3` (3.10 or newer) with `numpy` and `Pillow`, and `make`.

```
make demo        # build all six, check them, write out/*.stl and out/sheet.png
make test        # 50 tests, about 20 s
make hero        # regenerate docs/hero.jpg, docs/sheet.jpg and docs/mobius.stl
make clean
```

`make demo` took 9 to 11 s here (4 cores, shared with other jobs) and prints, per
piece, the measurements a slicer would show:

```
Twisted lattice tower
    849,256 triangles    51.5 x  53.2 x 149.9 mm  volume  19.67 cm3  area  242.8 cm2  genus 89 (as designed)  [watertight, manifold, normals out]
  mesh 0.75 s, checks 0.92 s, render 3.51 s, STL 42.5 MB
```

and leaves this contact sheet in `out/sheet.png`:

![Contact sheet of the six pieces with their measurements](docs/sheet.jpg)

Directly:

```
./sculpt list                                   # pieces, parameters, seed ranges
./sculpt make orb -o orb.stl                    # catalogue version
./sculpt make orb -s 7 -p cells=24 --png orb.png
./sculpt make knot -p p=3 -p q=4
./sculpt make vase --res 0.6                    # finer grid: slower, bigger file
./sculpt check some_file.stl                    # exit 1 if it is not printable
./sculpt render some_file.stl -o picture.png
./sculpt all -o out -s 3 --hero group.jpg
```

`docs/mobius.stl` (19,200 triangles, 1 MB) is committed so there is something to
open in a slicer without running anything.

## Options

| Command | Option | Meaning |
| --- | --- | --- |
| `make PIECE` | `-o FILE` | STL to write (default `PIECE.stl`) |
| | `-s, --seed N` | `0` (default) is the catalogue version. Any other seed draws each parameter you did not set from the range shown by `sculpt list`, and drives the random parts (Voronoi cells, vase profile). Same seed, same bytes. |
| | `-p NAME=VALUE` | set a parameter; repeatable |
| | `--res MM` | sampling grid spacing for the four implicit pieces |
| | `--png FILE` | also render a 1200x900 picture |
| `all` | `-o DIR`, `-s N` | output directory, seed for all six |
| | `-j N` | worker processes (default: up to 4) |
| | `--scale X` | multiply every grid spacing (2 = quick draft) |
| | `--no-sheet`, `--hero FILE` | skip the contact sheet; render the group shot |
| `check FILE...` | | report triangles, size, volume, area, genus and any defects for any binary STL |
| `render FILE` | `-o`, `--azimuth`, `--elevation`, `--width`, `--height` | photograph any binary STL |

The pieces and their main parameters (`sculpt list` shows all of them):

| Piece | What it is | Main parameters |
| --- | --- | --- |
| `vase` | gyroid lattice wall on a thin solid liner, solid floor and rim | `height`, `radius`, `cell`, `sheet`, `liner`, `wobble` |
| `tower` | tapering, twisting tube of round struts in a diamond grid | `height`, `twist`, `around`, `rows`, `strut`, `lobes` |
| `orb` | hollow sphere reduced to struts along Voronoi cell edges | `radius`, `cells`, `strut`, `relax` |
| `shell` | hollow snail shell from a logarithmic spiral, ribbed | `turns`, `expansion`, `overlap`, `drop`, `ribs`, `cords` |
| `knot` | (p, q) torus knot as a twisting lobed tube | `p`, `q`, `fatness`, `lobes`, `twists` |
| `mobius` | thick band with half twists, standing as a ring | `radius`, `width`, `half_twists`, `squareness` |

## How it works

**Implicit solids.** Vase, tower, orb and shell are each a function that is
negative inside the material, sampled on a regular grid (2 to 5 million samples
at the default spacing of 0.5 to 0.75 mm). Unions and intersections are `min`
and `max`. For example the orb is `hypot(|p| - R, R (a2 - a1) / 2) < strut
radius`, where `a1`, `a2` are the angles to the nearest and second nearest seed
point: that is a round bar along every Voronoi boundary on the sphere.

**Marching tetrahedra.** The grid is meshed by splitting every cube into six
tetrahedra along its main diagonal and cutting each one where the function
changes sign. Tetrahedra are used instead of the better known marching cubes
because a tetrahedron has no ambiguous cases, so the result is a closed
manifold by construction rather than by a carefully patched lookup table. Each
new vertex is named after the grid edge it sits on, so neighbouring cells share
vertices without any after-the-fact welding.

**Sweeps.** Knot and Moebius band push a cross-section along a closed curve.
The frame carrying it is parallel transported (no Frenet frame, which spins at
inflections); the angle by which that frame fails to close after one lap is
measured and unwound. Extra twist comes in steps of the section's rotational
symmetry, and the last ring is stitched to the first with the matching vertex
shift, which is how a half twist of a 2-fold section becomes a Moebius band. The
knot's tube radius is derived from the measured distance between strands and
the tightest bend, so it cannot fuse with itself.

**Checks.** `mesh.py` sorts all half-edges and requires every edge to be used
by exactly two triangles walking it in opposite directions; walks the fan of
triangles round every vertex to rule out pinch points; rejects zero-area
triangles; and requires positive signed volume (normals out). It reports
Euler characteristic V - E + F and genus. Where the genus is known in advance
the tests compare: the tower is a tube with `around x (2 rows + 1)` windows, so
genus 1 + 88 = 89; the orb is a hollow ball with one window per cell, so genus
`cells - 1` = 41; the shell is a sphere; knot and band are tori. Checks run on
coordinates rounded to float32, which is what the file holds, and the tests
read the STL back and check it again.

**Renderer.** A small deferred renderer: perspective projection, a z-buffer
rasteriser that keeps triangle id and barycentrics per pixel, a shadow map from
the key light sampled with a rotated disc of taps for soft edges, screen-space
ambient occlusion at two radii (this is what darkens crevices and gives the
contact shadow on the table), wrapped diffuse light for a matte porcelain look,
a soft-knee tone curve, 2x2 supersampling. The table only catches shadow and
takes the backdrop's colour, so there is no horizon.

### Why it is fast

Everything is whole-array numpy; there is no Python loop over triangles, voxels
or pixels.

- The mesher only visits cubes the surface passes through (found with eight
  boolean views of the sign grid), then emits each of the 6 x 14 tetrahedron
  cases with one gather. The tower's 849,256 triangles take under a second.
- The orb evaluates its Voronoi field only in the thin layer round the sphere
  that can contain material. The shell needs one candidate per whorl instead of
  a search along the spiral, because a point can only be near the tube at its
  own azimuth.
- The rasteriser buckets triangles by the size of their screen bounding box
  (1, 2, 4, 8 ... pixels) and tests each bucket against its pixel block in one
  broadcast, resolving depth with a sort. The group shot is 3.4 million
  triangles at 3200x1800 before downsampling and takes about 13 s.
- Vertex fans are counted by pointer doubling on a permutation of half-edges,
  not by a per-vertex walk.
- `all` builds the six pieces in separate processes.

Measured in one `make demo` run here (mesh / checks / 640x520 render, seconds):
vase 2.6 / 1.8 / 3.7, tower 0.8 / 0.9 / 3.5, orb 0.7 / 0.4 / 3.0, shell 3.2 /
0.4 / 3.2, knot 0.07 / 0.06 / 2.7, band 0.03 / 0.03 / 2.0; 9.2 s wall time.

## What is real and what is simplified

Real:

- The STL files are valid binary STL in millimetres. Besides this project's own
  checker, all six catalogue files were loaded once into the independent
  `trimesh` library (not a dependency), which agreed: watertight, consistent
  winding, same Euler characteristic, volume and area.
- The topology claims above are tested, for the catalogue pieces and for other
  seeds and parameters.
- Volumes are checked against closed forms where they exist (sphere, ellipsoid,
  torus, Pappus's theorem for the swept band).

Simplified, or not done:

- **Nothing here has been printed.** "Printable" means geometrically valid.
  Overhangs, supports, minimum feature size and trapped resin are not analysed.
  The orb, knot, shell and band would need supports; the default strut and wall
  sizes (1.4 to 3.4 mm) were chosen by judgement, not by test prints.
- Marching tetrahedra cannot reproduce sharp creases. Flat cuts meeting curved
  walls (vase rim, shell lip, tower rings) show a fine sawtooth at the grid
  scale. There is no mesh simplification, so files are large: 3.5 to 68 MB
  each, 170 MB for the set.
- Scraps thinner than the grid can come out as loose crumbs or sealed bubbles.
  They are removed and counted in the output (31 on the default vase, none on
  the other catalogue pieces).
- The vase's genus is reported, not predicted, and it is not converged: 497,
  507 and 520 at 0.75, 0.6 and 0.45 mm spacing, because where the gyroid sheet
  grazes the liner there are features at the grid scale. Its volume is stable
  to 0.4 % over the same range. Below about 1 mm spacing the sheet is
  under-resolved (`--scale 2` drafts of the vase are rough).
- The gyroid "sheet thickness" is approximate: the gyroid function is not a
  true distance, and the cells stretch where the vase is wide.
- The shell is a circle swept in planes through the axis, not perpendicular to
  its path, with a solid rod down the axis and walls of 12 % of the tube radius
  or more. It is shell-like, not a model of any species. It is delivered lying
  in a pose found by letting it settle under gravity numerically.
- Self-intersection is not tested in general. Implicit pieces cannot
  self-intersect; the knot is guarded by its strand-distance and bend-radius
  limits; the band relies on its width being less than the ring radius.
- The renderer is not physically based: one shadowed key light plus fill, rim
  and ambient terms, screen-space occlusion, no reflections or real subsurface
  scattering. Tints are per piece, not per material.

## Code

| File | What it does |
| --- | --- |
| `sculpt` | launcher script (`./sculpt ...`) |
| `src/sculpt/mesher.py` | marching tetrahedra on a padded grid, case table built at import |
| `src/sculpt/sweep.py` | parallel-transport sweep, cross-sections, strand clearance, bend radius |
| `src/sculpt/pieces.py` | the six pieces, their parameters, seed handling, expected genus |
| `src/sculpt/mesh.py` | mesh container, manifold and orientation checks, volume, area, genus, settle |
| `src/sculpt/stl.py` | binary STL writer and reader |
| `src/sculpt/render.py` | rasteriser, shadow map, ambient occlusion, lighting |
| `src/sculpt/cli.py` | command line, contact sheet, group shot |
| `test/test_mesh.py` | the checker passes sound meshes and catches each kind of defect |
| `test/test_mesher.py` | sphere, torus, ellipsoid, exact-zero samples, random-noise fields |
| `test/test_stl_sweep.py` | STL layout and round trip, Pappus, seam stitching, holonomy, clearance |
| `test/test_pieces.py` | every piece at full resolution, other seeds, determinism, the CLI |
| `test/test_render.py` | coverage, shared edges, depth order, a lit sphere with its shadow |
