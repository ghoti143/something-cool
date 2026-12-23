# Terminal

Real-time 3D graphics whose only output is text. A ray marcher written in plain JavaScript fills a
grid of coloured characters, and the same file drives a real terminal and a web page.

![A glossy orange and teal gyroid ball over a reflecting floor, drawn in chunky half-block characters](docs/hero.jpg)

**Run it in a terminal** (node 18 or later, nothing to install):

```
node demos/terminal/run.js
```

| Key | Does |
| --- | --- |
| `1`–`4`, `n` | Choose a scene: gyroid, knot, blobs, tunnel |
| `m` | Switch between half blocks and ASCII |
| Arrow keys | Turn the view |
| `Space` | Pause |
| `q`, `Esc` or `Ctrl+C` | Quit. The cursor and your screen come back as they were |

It fills whatever size the terminal is and follows it when you resize. Options: `--scene gyroid|knot|blobs|tunnel`,
`--mode half|ascii`, `--fps N` (default 30), `--cols N --rows N`, `--colors 24|256`, and `--frames N`, which
renders N frames, prints the time per frame and characters per second to stderr, and exits.
Colour needs a terminal with 24-bit colour (most current ones). If `COLORTERM` doesn't announce it,
the 256-colour palette is used instead; `--colors 24` overrides that.

**Run it in the browser:** open `index.html`.

| Do this | To |
| --- | --- |
| Drag | Turn the view (in the tunnel, look around) |
| Scroll | Move closer or further |
| `1`–`4`, `←` `→`, or the buttons | Choose a scene |
| `M`, or the buttons | Half blocks or ASCII |
| `Space` / `H` | Pause / hide the interface |
| Move the pointer over the picture | The status line shows that cell's character and escape code |

![The knot scene drawn with ASCII characters](docs/ascii.jpg)

## How it works

- **Shapes are distance functions.** Each scene is one function that says how far a point is from the
  nearest surface. A ray from the camera steps forward by that distance until it arrives. The same
  function gives the surface normal, soft shadows (how close a ray towards the light came to hitting
  something), ambient occlusion, and the mirror image in the floor.
- **Half blocks double the resolution.** The character `▀` fills the top half of its cell. Give it a
  foreground and a background colour and one character shows two pixels, which also makes the pixels
  square. ASCII mode shows one pixel per character and picks it from ` .:-=+*#%@` by brightness.
- **The terminal gets escape codes.** `ESC[38;2;r;g;bm` sets the foreground, `48` the background. A
  colour is only sent when it differs from the cell before, which removes most of the bytes.
- **The browser gets the same cells.** They are painted into one `ImageData`: a half block is two
  pixels, an ASCII character is a pre-drawn glyph blended between its two colours. No DOM element per
  character.

### Why it's fast

- The inner loops use plain numbers and typed arrays and allocate nothing per pixel.
- Rays that miss the sphere around the object skip marching altogether, and shadow rays only walk the
  part of their path inside it.
- In the browser the frame is shared between worker threads, each taking every n-th row so the hard
  rows are spread evenly. The workers are started from the renderer's own source text, so there is one
  copy of the code and it still works from `file://`.
- The character size adapts: if a frame takes too long the characters grow (fewer of them), and they
  shrink again when there is time to spare. A terminal's grid is fixed by its window, so `run.js`
  simply renders what fits.

### What is exact and what isn't

The sphere, torus and box distances are exact, and `npm test` (from the repo root) checks them at known
points. The scenes bend those rules: the knot twists space and the gyroid is a level set, so their
functions only promise "the surface is at least this far away". A test marches rays through each scene
and fails if a step ever lands inside the object; it caught an early version of the knot doing just that.
The knot is a genuine trefoil (a (2,3) torus knot). Lighting is the usual real-time shortcut set, not
physically based: one light, a made-up sky, and a floor reflection without blur.

In the browser, half-block mode paints two flat rectangles per cell rather than calling the font, which
is what a perfect `▀` glyph would look like; real terminals can show hairline seams between rows.

## Code

| File | Holds |
| --- | --- |
| `src/render.js` | Everything that isn't a screen: distance functions, scenes, the ray marcher, pixels → cells, cells → escape codes |
| `run.js` | Terminal front end: sizing, keys, cursor and screen restore |
| `src/main.js` | Browser front end: worker threads, canvas painting, adaptive character size, input |
| `test/render.test.mjs` | Distance functions, the half-block packer, escape-code output, and `run.js --frames` |

URL options: `scene` (1–4 or a name), `mode=ascii`, `cell` (fixed character width in CSS pixels),
`t` (fixed time, paused), `az`, `el`, `dist`, `threads` (0 renders on the main thread) and `bare`.
