# Lenia

Smooth artificial creatures gliding across a microscope slide. Lenia is Conway's Game of Life with
every hard edge sanded off: continuous states, continuous space, continuous time. Out of one short
rule come things that swim, and soups that never settle.

![A shoal of Orbium gliders on a pale slide](docs/hero.jpg)

**Run it:** open `index.html`.

| Do this | To |
| --- | --- |
| Drag, with the creature brush | Release a trail of creatures that swim the way you dragged. A tap releases one in a random direction |
| Drag, with the matter brush | Smear raw matter on the slide and see what the rule makes of it (usually nothing; sometimes a creature) |
| Drag, with the erase brush | Wipe part of the slide clean |
| `1`–`4`, or the buttons | Choose a culture: Orbium, Ring glider, Tissue, Ferment |
| `B` | Next brush |
| Pace slider, `←` `→` | 4 to 240 generations per second |
| `Space`, then `.` | Pause, then advance one generation at a time |
| `R` | A new slide of the same culture |
| `L` | Switch between brightfield and darkfield lighting |
| `F` / `H` | Full screen / hide the interface |

![The Tissue culture: a restless sheet of cells](docs/tissue.jpg)

## How it works

Every cell holds an amount of matter between 0 and 1. One generation does this to all of them at once:

1. **Look around.** Add up the matter on a ring (or several rings) around the cell, weighted by a smooth
   bump, to get a number `u` between 0 and 1. The rings reach 13 cells out.
2. **Grow or fade.** If `u` is close to the ideal amount `mu`, add matter; otherwise remove it:
   `a ← clamp(a + (2·exp(−(u − mu)² / 2σ²) − 1) / T, 0, 1)`.

That is the whole rule. The world wraps round at its edges, so there are no walls.

- **It runs on the GPU.** The matter is a 32-bit float texture; a fragment shader reads the ring around
  every cell and writes the next generation into a second texture, and the two swap. The texture
  repeats at its edges, which is the torus. Nothing comes back to the CPU except a few hundred block
  sums for the readouts, fetched asynchronously.
- **Why it is fast.** The cost is cells × kernel taps. The kernel is trimmed to the taps that matter
  (376 of the 516 inside the radius for Orbium; the dropped ones carry 0.2% of the weight), and they
  are baked into the shader as constants. A desktop slide is 320 × 180 cells, so a generation is about
  22 million texture reads. If frames run long the page first runs fewer generations per frame, then
  rebuilds the slide with fewer cells.
- **One source for the rule.** `src/lenia.js` builds the tap list and holds the growth formula as text
  that is valid JavaScript and valid GLSL. The shader is generated from those, and a plain JavaScript
  stepper uses the same two things, so the tests exercise the rule the GPU runs.
- **The picture is a fake micrograph.** The grid is enlarged with a cubic B-spline, which also gives
  the slope of the matter. Colour comes from absorption, as with real stains: blue-green dye where there
  is matter, rose where the rule is currently adding matter (the edge a creature keeps rebuilding),
  pale aqua where the ring sum is high (a body's interior), and a fading rose streak where matter has
  recently been (a wake, kept in a third texture). The slope lightens one flank and darkens the other,
  the way differential interference contrast does.

`npm test` (from the repo root) checks the kernel and growth function, that the world really is a
torus, that Orbium keeps its mass and heading for 1,000 generations, that both gliders survive being
turned to any angle and swim the way the brush pointed them, and that every opening slide is alive,
within bounds and still moving after 500 generations.

## What is real, and what is licence

- **Real:** the rule above is Lenia as defined by Bert Wang-Chak Chan (*Lenia: Biology of Artificial
  Life*, 2019), with its exponential kernel bump and Gaussian growth function. Orbium uses the published
  parameters (R = 13, T = 10, μ = 0.15, σ = 0.015) and a cell pattern reproduced from the published one to two
  decimal places. It was not checked digit by digit against the source, so it may differ slightly; the
  tests confirm it glides under those parameters. Here it travels about 0.6 cells per generation.
- **Found for this demo, not catalogued species:** the ring glider (two equal rings, μ = 0.2816,
  σ = 0.0475) and the two soups, Tissue (rings 0.5 and 1) and Ferment (rings 1, 0, 1), came from a random
  search over rules. They may well match species in Chan's catalogue; I have not checked, so they carry
  descriptive names only.
- **A choice worth knowing about:** every creature in an opening shoal faces the same way. Gliders that
  share a heading never meet, so the shoal lasts indefinitely. Released in random directions they
  collide within a few hundred generations, and under these rules a collision usually grows into a
  spreading tangle that fills the slide and then barely moves. Drag a few creatures across the shoal to
  see it. If everything on an untouched slide dies, a new one is prepared.
- **Trimmed kernel:** dropping the faintest taps changes the rule very slightly from the textbook kernel.
  CPU and GPU both use the trimmed one. The GPU adds in 32-bit floats and the reference in 64-bit, so
  after a collision (which is chaotic) the two would diverge in detail, though not in kind.
- **Licence:** the colours, the lighting, the wakes, the specks on the glass, the vignette and the grain
  are decoration. Lenia has no
  stains, no optics and no biology; "creatures", "tissue" and "matter" are metaphors for patterns in an
  array of numbers. The creature count is total matter divided by one creature's matter.

## Code

| File | Holds |
| --- | --- |
| `src/lenia.js` | Kernel, growth rule, CPU reference stepper, measurements, stamping. No DOM |
| `src/species.js` | The four rules, the Orbium and ring glider cells, world sizing, and how each slide is seeded |
| `src/shaders.js` | One generation, the brushes, the block sums, and the micrograph rendering |
| `src/main.js` | WebGL plumbing, pacing, pointer and keyboard input, readouts |

URL options: `scene` (0–3), `seed` (same number, same slide), `cells` (fixed cell budget; turns off the
automatic shrinking), `speed` (generations per second), `warm` (generations to run before the first
frame), `paused`, `dark` and `bare` (no interface).
