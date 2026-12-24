# Chladni plate

An instrument you can see. Sand on a vibrating plate settles where the plate stays still, so every
note draws its own figure. Press Play for a tune, or drag across the plate to bow it yourself.

![Sand gathered into the figure of one note](docs/hero.jpg)

**Run it:** open `index.html`. Turn on **Sound** to hear the plate.

| Do this | To |
| --- | --- |
| Drag across the plate | Bow it. Position sets the two wave counts, and the figure flows as you move |
| `Space` | Play or pause the tune |
| `←` `→` | Step through the tune's sixteen notes |
| `M` | Sound on or off |
| `S` | Scatter the sand |

## How it works

- **The plate.** A square plate with free edges vibrates in standing waves; mode (n, m) moves as
  `cos(nπx)cos(mπy) − cos(mπx)cos(nπy)`. Where that is zero the plate is still.
- **The sand.** 160,000 grains (70,000 on phones) each hop a random distance in proportion to how hard
  the plate moves beneath them. Nothing pulls them to the lines: they just stop leaving once they arrive.
  Each note strikes the plate, then it rings down and the sand settles.
- **It runs on the CPU, on purpose.** No WebGL: cosine lookup tables make a grain cost four array reads,
  and the picture is written straight into a pixel buffer. Moving all the sand takes about 3 ms.
- **The sound** is synthesised live: a bowed tone with a plate's out-of-tune overtones, in a generated hall.

What isn't physical: a real plate's pitch grows as n² + m², which would span over four octaves, so the
pitch range is squeezed (the order of notes is kept). Real plates also only ring at whole-number modes;
bowing here lets you slide between them.

`npm test` (from the repo root) checks the figure's symmetries, that shaken sand really does gather on
the nodal lines, and that it is fast enough.

## Code

| File | Holds |
| --- | --- |
| `src/plate.js` | The plate's motion and the sand |
| `src/voice.js` | The sound |
| `src/main.js` | Drawing, the tune, input |

URL options: `n`, `m` (start on a mode, paused), `grains`, `seed`, and `settle` (shakes before the first frame).
