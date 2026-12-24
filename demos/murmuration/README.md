# Murmuration

A flock of starlings at dusk: thousands of birds, each steering only by the few beside it, folding
and pouring across an evening sky. Your pointer is a falcon.

![A flock of starlings twisting into a dark ribbon over a lake at sunset](docs/hero.jpg)

**Run it:** open `index.html`.

| Do this | To |
| --- | --- |
| Move the pointer, or drag a finger | Fly the falcon. Birds flee it, and a pass through the flock splits it |
| Click or tap | Strike: for a moment the birds flee from further away |
| Flock size, or Auto | Choose how many birds, or let it find how many this device can fly at full speed |
| Mood | Calm: slow, loose, rarely disturbed. Startled: fast, jittery, alarms every second or so, a falcon every few seconds |
| Startle, or `S` | Alarm one bird and watch the alarm cross the flock |
| `Space` | Pause |
| `H` / `F` | Hide the interface / full screen |

Left alone, a falcon makes a pass through the flock every so often.

![The falcon has opened a hole in the flock](docs/falcon.jpg)

## How it works

- **Three rules per bird**, Craig Reynolds' boids (1987): keep clear of birds that are too close, match
  the heading of those nearby, and drift towards their middle. Nothing tells the flock what shape to
  make. The shapes are thin sheets, and the dark bands are where a sheet folds over or is seen edge-on.
- **Finding neighbours is the expensive part**, so every step the birds are counting-sorted into a grid
  of cells one neighbour-radius wide, and the bird arrays themselves are put in cell order. A bird's
  neighbours are then in 27 cells, which are 9 contiguous runs of memory. Typed arrays throughout, and
  nothing is allocated per step.
- **Two more savings.** A bird stops looking after 18 neighbours, and each bird rethinks its steering
  every other frame (positions still move every frame). The page reports how many distance tests a
  second that comes to.
- **The flock size adapts.** It grows until the simulation takes more than about a third of a frame, or
  the frame rate drops, and holds just under that.
- **Alarm is a wave.** A bird that is alarmed (by the falcon, or by nothing) flinches: it jinks sideways
  and rolls, and for a moment the watcher sees the whole of its wings instead of their edge. Its
  neighbours follow a moment later, so a dark band crosses the flock much faster than any bird flies.
- **Drawing is one instanced call.** Each bird is twelve vertices: two triangular wings that beat and
  bank, and a body. The sky, sun, cloud, far shore, water and reeds are one shader, painted into a
  texture once and copied each frame.

`npm test` (from the repo root) checks the grid against a brute-force search, each steering rule on its
own, the speed limits, that a flock stays in its roost and in the picture for five minutes, that an alarm
outruns the birds, and how long a step takes for 20,000 birds (about 7 ms on the slow shared machine
this was written on; the test prints yours).

With `prefers-reduced-motion` the flock starts calm, the wings don't flicker and no falcon comes unless
you bring one.

## What is real, and what is not

Real: no leader and no plan, only local rules; flocks that are thin sheets more than balls; waves of
agitation that outrun the birds; falcons hunting them at dusk.

Artistic licence:

- Studies of real flocks (Ballerini and colleagues, 2008) found that a starling tracks its six or
  seven nearest neighbours however far away they are. Here a bird reacts to up to 18 others within
  2 metres, which is cheaper to compute. The cost: where this flock thins out, birds lose sight of
  each other altogether, so stragglers and wisps break away more easily.
- The flock is held in view by a "roost": a gentle pull towards a region of sky sized to fit the
  picture. Slow eddies in that region stir the flock so its shape never settles. Real flocks need neither.
- The alarm wave's speed (45 m/s) is a number chosen to look right, not something that emerges.
- The falcon's zone of fear is stretched along your line of sight, so that the hole it makes can be
  seen from where you stand.
- Birds are drawn nearly twice life size (a starling's wings span roughly 40 cm), and packed closer
  than real ones, so that the flock reads as dark and solid.
- The landscape is a painting, not a place.

## Code

| File | Holds |
| --- | --- |
| `src/flock.js` | The simulation: grid, counting sort, steering, alarm, integration. No DOM |
| `src/scene.js` | The camera, and the size and place of the roost |
| `src/shaders.js` | The painted evening, and the bird shader |
| `src/main.js` | Rendering loop, the falcon, the adaptive flock size, input |

URL options: `n` (fixed number of birds), `mood` (0–1), `seed`, `sky` (cloud pattern), `warm` (simulation
steps before the first frame), `falcon=0` (no automatic passes), `span` (bird size multiplier), `still`
(start paused) and `bare` (no interface).
