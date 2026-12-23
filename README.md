# Last light

A black hole you can orbit and fall into, computed live in the browser from Einstein's equations.
No libraries, no build step, no image files used by the app.

![A black hole with its accretion disk bent into a halo by gravity](docs/hero.jpg)

**Run it:** open `index.html`. That's all. (`npm start` serves it locally if you prefer a URL.)

| Do this | To |
| --- | --- |
| Drag, or arrow keys | Orbit. While falling, look around |
| Scroll, pinch, `+` / `-` | Move closer or further |
| `Space` | Fall in, or climb back out |
| `B` | Turn Doppler beaming off and on |
| `M` | Ambient drone |
| `F` / `H` | Full screen / hide the interface |

Leave it alone and it flies itself.

![Just as you cross the event horizon](docs/horizon.jpg)

## Why it's fast

The usual way to draw a black hole is to march every pixel's ray through curved space in hundreds of
small steps. This doesn't march any.

A ray around a non-rotating black hole stays in a plane, and within that plane its whole path depends on
one number: the angle between where you look and straight up. So all the light that can reach the camera
fits in a small 2D table. The CPU solves 576 light paths with a Runge-Kutta integrator, in a few
milliseconds and only when the distance changes. Each pixel then looks its answer up in a few texture reads.

- **Resolution adapts to the GPU.** Fast machines supersample up to 2x; slow ones render smaller.
- **Photon rings are exact.** The inner rings are thinner than a pixel, so the table also stores where each
  one starts and ends, and the shader computes true pixel coverage.
- **Stars stay points.** Each is found through the lens and drawn as a round dot, brightened by the lens's
  real magnification.

## What's real

- Light bending, the shadow's size, and the multiple images of the disk (Schwarzschild metric)
- Doppler shift, beaming and gravitational redshift of the gas, on circular orbits, coloured by Planck's law
- The view during the fall, including inside the horizon, for an observer in free fall
- The readouts, for a hole with the mass of Sagittarius A* (4.3 million suns)

What isn't: the hole doesn't spin, the gas texture and galaxy are procedural art, the disk is infinitely
thin and far cooler than a real one, exposure adapts as you approach, and the fall plays on a slowed,
logarithmic clock because the real ending is too quick to see.

`npm test` checks the physics against textbook formulas, conservation laws and an independent integration.

## Code

| File | Holds |
| --- | --- |
| `src/physics.js` | Light paths and the lookup table |
| `src/shaders.js` | Every GPU pass |
| `src/main.js` | Rendering, camera, input |
| `src/audio.js` | The drone |

URL options: `r`, `az`, `el`, `roll` (camera), `t` (disk time), `scale` (fixed resolution), `exposure`,
`bare` (no interface), and `still` (one frozen frame, for screenshots). Example: `index.html?still&bare&r=9&el=20&scale=2`.
