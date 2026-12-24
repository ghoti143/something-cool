# Ink

Coloured ink in a tank of water, worked out live by a fluid solver on the GPU. Let drops fall and
spread into rings, then pull a finger through them, the way paper is marbled.

![Rings of indigo, green and vermilion ink pulled into marbled swirls on pale paper](docs/hero.jpg)

**Run it:** open `index.html`.

| Do this | To |
| --- | --- |
| Tap or click | Let a drop of ink fall. Each press uses the next of the palette's four inks |
| Press and hold | Keep the drop spreading, pushing the other ink aside |
| Drag | Draw a line of ink and drag the water with it. Several fingers work at once |
| Move the mouse without pressing | Stir gently, without adding ink |
| `1`–`5`, `←` `→`, or the buttons | Change palette. Ink already in the tank changes with it |
| `S` | Stir for me: invisible hands drop ink and draw through it. They step back while you work |
| `Space` / `C` | Pause / clear the tank |
| `H` / `F` | Hide the interface / full screen |

![The Endpaper palette: opaque cream, ochre and brick paint on navy](docs/endpaper.jpg)

## How it works

- **The water is a grid of velocities, solved in the "stable fluids" way.** Each frame the flow is
  carried along by itself, the brushes drag it, whirls are given back some of the spin the grid
  blurs away (vorticity confinement), and then 20 Jacobi iterations find the pressure that stops the
  water piling up anywhere. Walls are solid.
- **The ink is four numbers per cell**, one for each ink in the palette, carried along by the flow.
  It moves with MacCormack advection, which corrects much of the blur of the simple method (in the
  test, a small blob keeps 73% of its peak where the simple method keeps 26%) and is why thin filaments stay thin. Colour is only decided when the picture is drawn.
- **A drop is a source.** Where a drop lands, new liquid arrives and everything else must move out
  of the way. That outward flow has an exact formula, so it is added to what carries the ink rather
  than squeezed through the pressure solve.
- **The picture treats ink as a thin layer.** Transparent inks absorb light the way real ones do
  (each removes its share, shares multiply), pigment gathers at the edges of a wash, the paper's
  grain shows through, and the layer's slope gives a slight emboss and shadow.
- **It is fast because the expensive part is small.** The ink grid is fine and the flow grid is a
  quarter of that each way, so the 20 pressure passes touch one sixteenth of the cells. The ink
  grid grows or shrinks until the frame rate holds 60; the readouts show both grids.

`src/fluid.js` has the same formulas in plain JavaScript, and `npm test` (from the repo root)
checks them there: advection leaves a constant field alone and moves a blob the right distance,
MacCormack stays sharper and never overshoots, projection removes divergence and leaves a clean
whirl alone, and a drop's outward flow has exactly the divergence of its source.

## What is real and what is not

- Real: the equations (incompressible flow, advected dye), the Beer-Lambert colour of the
  transparent inks, and the area-preserving way a drop pushes its neighbours out.
- Approximate: 20 Jacobi iterations do not finish the job. On the test grid they remove about
  two thirds of the divergence in one go; the page starts each frame from the last frame's pressure, which helps.
  Vorticity confinement is a correction for the grid, not physics.
- Artistic licence: the water is two-dimensional, as if the ink floated on the surface, and it is
  far calmer than real water. A drop's push is not felt by the flow itself, and passes through the
  walls. While the hands are stirring, old ink slowly fades so the tank never fills up; with them
  off, nothing fades. The paper grain, edge darkening and emboss are a look, not a measurement. In
  Endpaper the paint is opaque and simply averaged where colours meet.
- The palettes are named for what they resemble. Suminagashi is the Japanese art of floating ink
  on water; this is not a simulation of its materials.

## Code

| File | Holds |
| --- | --- |
| `src/fluid.js` | Reference JavaScript for every step of the solver, for the tests |
| `src/inks.js` | Palettes, colour maths, the seeded random number generator |
| `src/hands.js` | The scripted hands and the opening picture |
| `src/shaders.js` | The solver and the picture, in GLSL |
| `src/main.js` | Grids, brushes, adaptive resolution, input, the loop |

URL options: `palette` (0–4), `seed` (the opening picture and the hands' script; the same seed and
window size give the same opening), `warm` (solver steps before the first frame), `cells` (fix the
ink grid at this many thousand cells), `hands=0` (start with the hands off), `curl` (vorticity
confinement strength), `awake` (never hide the interface) and `bare`.
