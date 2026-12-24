# Something cool

**Live: https://ghoti143.github.io/something-cool/**

Real-time graphics demos that run in the browser. Plain JavaScript: no libraries, no build step.

| | |
| --- | --- |
| [![Last light](demos/last-light/docs/hero.jpg)](demos/last-light/) | **[Last light](demos/last-light/)**: A black hole you can orbit and fall into, computed from general relativity. |
| [![Strange attractors](demos/attractors/docs/hero.jpg)](demos/attractors/) | **[Strange attractors](demos/attractors/)**: Seven chaotic systems drawn by millions of particles, morphing one into the next. |
| [![Chladni plate](demos/chladni/docs/hero.jpg)](demos/chladni/) | **[Chladni plate](demos/chladni/)**: An instrument you can see: sand on a vibrating plate draws the figure of every note. |
| [![Between windows](demos/between-windows/docs/hero.jpg)](demos/between-windows/) | **[Between windows](demos/between-windows/)**: One particle scene shared by every window you open. Drag them apart and it stretches between them. |
| [![Terminal](demos/terminal/docs/hero.jpg)](demos/terminal/) | **[Terminal](demos/terminal/)**: 3D graphics made of nothing but text: a ray marcher that runs in a real terminal and in the browser. |
| [![Pendulum wave](demos/pendulum-wave/docs/hero.jpg)](demos/pendulum-wave/) | **[Pendulum wave](demos/pendulum-wave/)**: A polyrhythm you can see and hear: pendulums drift from unison into waves and snap back on schedule. |
| [![Learning to see](demos/learning-to-see/docs/hero.jpg)](demos/learning-to-see/) | **[Learning to see](demos/learning-to-see/)**: Watch a small neural network learn to paint a picture from scratch, with hand-written backpropagation. |
| [![Clockwork orrery](demos/no-script/docs/hero.jpg)](demos/no-script/) | **[Clockwork orrery](demos/no-script/)**: A brass and walnut orrery in 3D, with orbiting planets and meshing gears, in HTML and CSS only. No JavaScript at all. |
| [![Ink](demos/ink/docs/hero.jpg)](demos/ink/) | **[Ink](demos/ink/)**: Coloured ink in water, solved live on the GPU. Tap for drops, drag to pull them into marbled swirls. |
| [![Murmuration](demos/murmuration/docs/hero.jpg)](demos/murmuration/) | **[Murmuration](demos/murmuration/)**: Thousands of simulated starlings fold and pour across a dusk sky. Your pointer is the falcon that splits them. |
| [![Light study](demos/light-study/docs/hero.jpg)](demos/light-study/) | **[Light study](demos/light-study/)**: A path tracer in a shader: a still life of glass, brass and mirror that starts as grain and clears to a photograph. |
| [![Double slit](demos/double-slit/docs/hero.jpg)](demos/double-slit/) | **[Double slit](demos/double-slit/)**: A quantum sandbox: a wave packet diffracts through slits you can redraw and builds an interference pattern. |
| [![Lenia](demos/lenia/docs/hero.jpg)](demos/lenia/) | **[Lenia](demos/lenia/)**: Smooth artificial creatures gliding across a microscope slide, grown from one arithmetic rule. Paint more in. |

## Run

Open `index.html` for the gallery, or any `demos/<name>/index.html` directly. `npm start` serves the
same thing over HTTP if you prefer a URL. `npm test` runs every demo's tests (Node 20+, nothing to install).

## Layout

```
index.html            the gallery
demos/
  <name>/
    index.html        the demo: opens on its own, loads only its own files
    src/              its code
    test/*.test.mjs   its tests, picked up by `npm test`
    docs/hero.jpg     16:9 screenshot, used by the gallery and READMEs
    README.md         what it is, how it works, controls
```

Demos share nothing with each other, so any one folder can be copied out, hosted or deleted on its own.

## Adding a demo

1. Create `demos/<name>/` with the files above.
2. Add a card for it to `index.html` and a row to the table in this file.
