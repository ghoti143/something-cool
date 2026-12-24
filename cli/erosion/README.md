# Erosion

A world generator that grows mountains, wears them down with simulated rain,
and prints the result as a map. It starts from fractal noise, lets rivers cut
valleys while the crust keeps rising, finds the rivers and lakes, and draws a
shaded-relief map of what is left. Rust, standard library only: the noise,
the erosion, the hydrology, the renderer, the ray marcher and the PNG encoder
(including its DEFLATE compressor) are all in this folder.

![A shaded-relief map of a generated archipelago: green coasts, brown dissected mountains with pale summits, blue rivers running to a sea shaded by depth](docs/hero.jpg)

**[Run it in your browser](https://ghoti143.github.io/something-cool/cli/erosion/web/index.html)**, with nothing to install. The page runs this program compiled to WebAssembly. The code is unchanged, and the PNG it writes is
byte-identical to the one the command line writes. It uses one thread there, so it is slower.

## Run it

Needs a Rust toolchain (`cargo` and `rustc`; built and tested with 1.97). No
crates are downloaded. Nothing else.

```sh
make demo      # builds, then writes three pictures to out/ (about 20 s)
make test      # 15 tests, a few seconds
make build     # just the binary: target/release/erosion
make clean
```

Directly:

```sh
target/release/erosion --seed 42 -o island.png
target/release/erosion --style night --size 3840x2160 -o poster.png
target/release/erosion --view oblique --seed 9 -o relief.png
target/release/erosion --before-after --size 2400x1200 -o compare.png
```

Output is a PNG. The JPEGs in `docs/` were made from PNGs like these with
ImageMagick (`convert -resize`), rendered at twice the size and scaled down.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `-s, --seed N` | 12 | The world. Same seed and size give the same bytes, on any number of threads. |
| `--size WxH` | 2400x1350 | Image size in pixels (320x200 up to 16384x16384). |
| `--detail F` | 1 | Simulation cells per pixel side, 0.25 to 2. Lower is faster and softer. |
| `--erosion F` | 1 | How easily rock erodes. Below 1: taller, rougher mountains. Above 1: lower, more worn. 0 skips erosion. |
| `--iterations N` | 60 | River-carving steps (geological time). |
| `--droplets F` | 0.15 | Raindrops per grid cell for the fine gullies. 0 turns them off. |
| `--sea-level F` | 0 | Raise it (up to about 0.3) to drown the lowlands, lower it for more land. |
| `--style NAME` | atlas | `atlas` (classic hypsometric tints), `night` (dark survey with glowing rivers), `engraving` (one ink on paper). |
| `--view NAME` | map | `map`, or `oblique` for a ray-marched view from the south. |
| `--before-after` | off | Uneroded and eroded terrain side by side. |
| `--no-contours`, `--no-rivers`, `--no-frame` | | Leave out contour lines, rivers, or the margin with title, scale bar and key. |
| `--threads N` | all cores | Worker threads. Does not change the output. |
| `-o, --output PATH` | erosion.png | Where to write the PNG. |
| `-q, --quiet` | | No report. |

| | |
| --- | --- |
| ![Before and after erosion](docs/before-after.jpg) | ![Night style](docs/night.jpg) |
| `--before-after` | `--style night` |
| ![Oblique view](docs/oblique.jpg) | ![Engraving style](docs/engraving.jpg) |
| `--view oblique` | `--style engraving` |

## How it works

1. **Terrain.** Gradient noise (16 unit gradients, quintic fade) summed into
   fBm and a ridged multifractal, looked up through a domain warp. A
   continent mask pushes the map edge under water; a "tectonic" mask lays
   mountain belts along the zero line of a smooth noise field. The same
   functions also give an uplift rate and a rock hardness for every point.
   This is the "before" picture: it has relief but no drainage, and its
   hollows fill with lakes.

2. **Rivers.** The stream power law, `dh/dt = U - K A^m S`: a river cuts
   down faster the more water it carries (drainage area `A`) and the steeper
   it is (`S`), while the crust rises at rate `U`. Each step:
   - *Priority-Flood* from the map edge fills depressions, gives an order in
     which every cell comes after the cell it drains to, and so a receiver
     for every cell;
   - one sweep accumulates drainage area;
   - one sweep from the outlets upstream solves the law implicitly (stable
     for any step size, so 60 steps are enough);
   - one sweep from the sources downstream carries the eroded sediment,
     dropping it where slope and discharge can no longer carry it, and in
     lakes;
   - a diffusion pass models soil creep on land and spreads sediment on lake
     beds; a talus pass slumps anything steeper than a cliff limit.

   Two details matter more than the rest. Flow directions are chosen at
   random among the downhill neighbours, weighted by slope to a power that
   rises from 0.4 to about 4 as the run goes on: early on rivers wander and merge
   into trees instead of running in parallel down every slope, and later
   they lock into the valleys they have cut. And erodibility is divided by
   the rock hardness field, which is what gives slopes their texture.

3. **Raindrops.** A light finishing pass of individual droplets that roll
   downhill with inertia, pick sediment up when fast and drop it when slow.

4. **Hydrology.** The same flood on the finished terrain gives rivers
   (drainage area above a threshold), lakes (filled depressions of some size
   and depth) and the ocean (below sea level and connected to the edge).

5. **Map.** Elevation tints; hillshade from three lights (north-west, west,
   north) with cool shadows and warm highlights; an ambient-occlusion term
   from how far a point lies below the average of its surroundings at two
   scales; rivers drawn as anti-aliased strokes whose width grows with
   drainage area, after relaxing the staircase out of their grid paths;
   lakes; a sea tinted by depth with a pale band at the shore; analytically
   anti-aliased contours and coastline; a 5x7 bitmap alphabet for the title,
   scale bar and elevation key.

6. **Oblique view.** A heightfield ray marcher: rays step in proportion to
   their clearance above the ground, hits are refined by bisection, lit by a
   low sun with soft shadows (a second march toward the sun), draped with
   the map's own colours, and faded into the sky with distance. The sea is a
   plane with Fresnel reflection of the sky and a rippled sun glint. Four
   rays per pixel.

7. **PNG.** Rows are filtered (best of the five PNG filters per row),
   compressed with LZ77 (hash chains, 32 KB window) and dynamic Huffman
   codes, and wrapped in zlib and PNG chunks with their Adler-32 and CRC-32.

## Why it is fast

Measured on a shared 4-core machine, `--size 1920x1080` (1.77 M cells):
about 7 s in total with 4 threads, 11 s with one. Typical stage rates there:
3 to 6 million cell-steps per second for river carving, 0.4 to 0.8 million
droplets per second, 5 million pixels per second for the map.

- **Coarse to fine.** 36 of the 60 river steps run on a grid with a quarter
  of the resolution (1/16 of the cells), 18 at half, and only 6 at full
  size. Between levels only the *change* made by erosion is upsampled and
  added to freshly sampled base terrain.
- **Linear-time steps.** The flood keeps the sea and lakes off its heap (the
  "pit queue" trick), packs height and cell index into one `u64` key, and
  everything after it is a single pass over an array.
- **Implicit solver.** No stability limit, so a step can be a long time.
- **Threads where the work is independent**: terrain sampling, receiver
  selection, diffusion, talus, droplets, every rendering pass, the ray
  marcher, and PNG compression (bands of rows compressed separately and
  concatenated, as `pigz` does).

The flood itself and the three sweeps that follow it are sequential; that is
why four threads give about 1.6x overall rather than 4x.

**Determinism.** All parallel work is cut into chunks whose size depends
only on the data, each chunk is a pure function of its index, and results
are combined in index order. Droplets run in fixed batches against a
snapshot of the terrain and their edits are applied in droplet order. Random
choices are hashes of (seed, cell), not draws from a shared generator.

## What is real and what is simplified

Real:
- The stream power law with an implicit solve, Priority-Flood depression
  filling, D8 flow accumulation, talus slumping, linear diffusion and
  droplet erosion are the standard algorithms, not look-alikes.
- Material is accounted for. Every run prints a ledger; the tests check
  that eroded = deposited + carried off the map or into the sea, and that
  the terrain's total changes by exactly uplift minus that export, to
  within 0.1% of the material moved.
- The PNG files are valid: checked here against Pillow and Python's zlib,
  and about 7% larger than zlib level 9 on the same filtered data.

Simplified:
- Rain is uniform, so "discharge" is just drainage area. No climate, no
  rain shadow, no glaciers, no groundwater.
- Sediment that reaches the sea is removed. Rivers do not build deltas.
- The randomised flow directions are a device for getting branching
  networks on a coarse grid, not physics.
- Uplift continues during erosion, so the "after" terrain is not simply the
  "before" terrain with material removed; summits can end up higher.
- Uplift, hardness and the continent are noise fields, not plate tectonics.
- The result depends on grid size: a larger `--size` re-forms the river
  network rather than sharpening the same one. The coastline stays put.
- The scale bar and the elevation key use a nominal scale (map height
  160 km, model height 1.0 = 3200 m). Vertical relief is exaggerated in the
  shading and in the oblique view.
- Lake shores are tidied with a small majority filter before drawing.
- The Huffman code builder flattens frequencies when a code would exceed
  15 bits instead of using package-merge; valid, very slightly larger.

## Code

| File | What it does |
| --- | --- |
| `src/main.rs` | Command line, stage timings, report. |
| `src/pipeline.rs` | Runs the simulation coarse to fine. |
| `src/noise.rs` | Gradient noise, fBm, ridged multifractal. |
| `src/terrain.rs` | Base terrain, uplift rate and rock hardness. |
| `src/flow.rs` | Priority-Flood, receivers, drainage area. |
| `src/erosion.rs` | Stream power step with sediment, diffusion, talus, droplets, mass ledger. |
| `src/hydro.rs` | Ocean, lakes and rivers of the finished terrain. |
| `src/render.rs` | The map: tints, hillshade, rivers, contours, three styles, sheet layout. |
| `src/oblique.rs` | Heightfield ray marcher. |
| `src/png.rs` | CRC-32, Adler-32, DEFLATE, PNG writer; inflate and PNG reader for the tests. |
| `src/font.rs` | 5x7 bitmap letters. |
| `src/util.rs` | Grid, interpolation, deterministic parallel helpers, RNG. |
| `test/terrain.rs` | Noise, flow routing, depression filling, mass conservation, thread determinism. |
| `test/png.rs` | Checksums, inflate against zlib-made streams, compressor and PNG round trips. |
