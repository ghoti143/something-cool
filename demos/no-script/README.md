# Clockwork orrery

A brass and walnut model of the solar system, in 3D, that you can tilt, speed up, pause and light
from the middle. It is made of HTML and CSS only. The page contains no JavaScript, no canvas, no SVG
and no images.

![The orrery in daylight](docs/hero.jpg)

**Run it:** open `index.html`. Turn JavaScript off in your browser first if you want to be sure.

| Do this | To |
| --- | --- |
| View: Angled, Overhead, Eye level | Swing the camera |
| Speed: 1×, 2×, 5× and Pause | Change how fast the clockwork runs, without a jump |
| Light the lamp | Darken the room and light the model from the Sun, which gives every ball a day and a night side |
| Hold turntable | Stop the slow rotation of the whole model |
| Point out | Ring and name one planet or the Moon, and show a line about it |
| Hover over a ball | Show its name |
| `Tab`, arrow keys, `Space` | The controls are real radio buttons and checkboxes, so the keyboard works |

The two dials show the month on Earth and the number of years gone by since the page loaded.

![The same model with the lamp lit](docs/lamp.jpg)

## How it works

- **Controls are form inputs.** Every button is a `<label>` for a radio button or checkbox. The
  stylesheet reads them with `.app:has(#lamp:checked)` and sets a few custom properties (`--tilt`,
  `--lamp`, play states). Everything else follows from those.
- **Orbits are nested rotations.** A planet's wrapper spins around the centre; a child pushes out
  along the arm and spins the opposite way, so the planet keeps facing the same direction. Two more
  wrappers undo the turntable and the camera tilt, so a flat disc always faces you and reads as a ball.
- **Changing speed never changes a duration**, because that would make every planet jump. Each orbit
  is three rotations nested inside each other, at 1, 1 and 3 times the true rate. The speed buttons
  only pause or resume layers: 1× runs the first, 2× the first two, 5× all three. Pause stops them all.
- **The phases are real geometry, with no trigonometry.** The dark part of each ball is two shapes.
  One is a half-plane, rotated by the orbit angle and stretched by 1 / cos(tilt), which puts its edge
  exactly where day meets night on screen. The other is a real disc standing in the plane between
  day and night. The browser splits it where it passes through the ball's own disc, and the half in
  front becomes the curved edge of a crescent or a gibbous moon. `npm test` checks this construction
  against a lit sphere at about 77,000 points over six camera tilts.
- **Saturn's rings** are one tilted disc with a hole, cut the same way by the planet's disc.
- **A gear is one element.** Its outline is a mask made from a circle and a repeating conic gradient
  for the teeth. Tooth counts, positions and starting angles are computed so teeth meet gaps; the
  tests check that too.
- **A cylinder is three flat pieces:** a disc on top, a disc underneath, and an upright rectangle
  through the middle that always faces the camera.
- **Lamp-light is cross-fading.** Dark copies of things fade in with `opacity`. No colour, filter or
  layout property is ever animated, only `transform` and `opacity`, so the browser's compositor can
  run all of it without restyling or repainting.
- **Everything is sized in `em`**, and the stage sets the font size from its own width and height
  with container query units, so the model scales to any screen.

There are about 320 elements in the model and 235 running animations, most of them on empty wrappers.

## What is real and what is not

- Real: the orbital periods of the six planets and the Moon relative to one another, the direction
  of travel, the day and night sides, and the fact that Saturn's rings keep one orientation in space.
- Not real: distances and sizes are squeezed to fit, and orbits are circles in one plane. Jupiter's
  four large moons keep their true ratios to one another (Io, Europa and Ganymede are close to
  1 : 2 : 4) but run several hundred times too slowly against the year; at the true rate Io would be
  a blur. The starting positions are chosen to look good and are not a real date. Surface markings
  are decoration and do not rotate. The rings are not shaded and cast no shadow. The gears turn at
  correct ratios to one another but do not drive the arms.

## Limits

- It needs `:has()`, container query units and CSS masks, so a browser from 2024 or later.
- The phases and Saturn's rings depend on the browser splitting flat layers that pass through each
  other. This was checked in Chromium only. A browser that does not split them would draw wrong
  phases; nothing else would break.
- With reduced motion requested, nothing moves until you tick Play, and view changes cut.

## Code

| File | Holds |
| --- | --- |
| `index.html` | The page: inputs, labels and about 430 elements. Written by `tools/build.mjs` |
| `src/scene.css` | The model: camera, orbits, speed layers, phases, gears, lamp-light |
| `src/page.css` | Layout, the control panel and the two dials |
| `tools/build.mjs` | Tables of periods, sizes and gears, and the generator for `index.html`. Not needed to run the page |
| `test/page.test.mjs` | Reads the shipped files: no script, no handlers, no images, every input labelled, only transform and opacity animated |
| `test/mechanism.test.mjs` | Periods, gear meshing, speed layers and the phase construction |

After changing a table, run `node tools/build.mjs`. A test fails if `index.html` is out of date.

URL options (done with `:target`, so one at a time): `#bare` hides the interface, `#still` freezes
the model at its starting position, `#poster` does both.
