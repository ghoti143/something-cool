# Strange attractors

Seven chaotic systems, each drawn by up to four million particles that follow three short equations.
Pick one, or let the tour melt each into the next.

![The Halvorsen attractor](docs/hero.jpg)

**Run it:** open `index.html`.

| Do this | To |
| --- | --- |
| Drag | Spin it. It keeps turning with a little momentum |
| Scroll or pinch | Zoom |
| `1`–`7`, `←` `→`, or the buttons | Choose a system |
| `Space` | Tour: move to the next system every 14 seconds |
| `F` / `H` | Full screen / hide the interface |

![The Thomas attractor](docs/thomas.jpg)

## How it works

- **The simulation runs on the GPU.** Particle positions live in a float texture. Each frame a shader
  advances every particle one Runge-Kutta step; nothing is read back to the CPU.
- **Each particle is drawn as a short streak** along its velocity, added together in HDR, so density
  becomes brightness and the busiest regions burn through to white. Colour follows speed.
- **One source for the maths.** Each equation is written once, as text that is both valid JavaScript
  and valid GLSL. The CPU runs it for tests and to find where each attractor sits; the GPU runs the same text.
- **Morphing is a blend of the two vector fields.** All systems are rescaled to the same size and pace,
  so particles simply flow from one shape into the other.
- **The particle count adapts.** It grows until the frame rate would drop and holds just under that.
  New particles are cloned from live ones, and chaos separates the twins almost at once.

`npm test` (from the repo root) checks that every system stays bounded and is actually chaotic. That
second check is why Halvorsen uses `a = 1.4`: with the often-quoted `1.89`, the orbit settles into a loop.

## Code

| File | Holds |
| --- | --- |
| `src/systems.js` | The seven systems, a CPU integrator, and the analysis that normalises them |
| `src/shaders.js` | Simulation, streak drawing, bloom and tone mapping |
| `src/main.js` | Rendering loop, camera, input |

URL options: `sys` (0–6), `n` (fixed particle count), `side` (state texture size; particles max out at side²),
`az`, `el`, `zoom`, `pace`, `exposure`, `warm` (simulation steps before the first frame) and `bare`.
