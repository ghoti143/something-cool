# Something cool

**Live: https://ghoti143.github.io/something-cool/**

A monorepo of things built to show off. Some run in the browser, some never touch one.

- **[`web/`](web/)**: real-time graphics in the browser. Plain JavaScript, no libraries, no build step.
- **[`cli/`](cli/)**: everything else, run from a command line. Each project picks its own language.

## In the browser

| | |
| --- | --- |
| [![Last light](web/last-light/docs/hero.jpg)](web/last-light/) | **[Last light](web/last-light/)**: A black hole you can orbit and fall into, computed from general relativity. |
| [![Strange attractors](web/attractors/docs/hero.jpg)](web/attractors/) | **[Strange attractors](web/attractors/)**: Seven chaotic systems drawn by millions of particles, morphing one into the next. |
| [![Chladni plate](web/chladni/docs/hero.jpg)](web/chladni/) | **[Chladni plate](web/chladni/)**: An instrument you can see: sand on a vibrating plate draws the figure of every note. |
| [![Between windows](web/between-windows/docs/hero.jpg)](web/between-windows/) | **[Between windows](web/between-windows/)**: One particle scene shared by every window you open. Drag them apart and it stretches between them. |
| [![Terminal](web/terminal/docs/hero.jpg)](web/terminal/) | **[Terminal](web/terminal/)**: 3D graphics made of nothing but text: a ray marcher that runs in a real terminal and in the browser. |
| [![Pendulum wave](web/pendulum-wave/docs/hero.jpg)](web/pendulum-wave/) | **[Pendulum wave](web/pendulum-wave/)**: A polyrhythm you can see and hear: pendulums drift from unison into waves and snap back on schedule. |
| [![Learning to see](web/learning-to-see/docs/hero.jpg)](web/learning-to-see/) | **[Learning to see](web/learning-to-see/)**: Watch a small neural network learn to paint a picture from scratch, with hand-written backpropagation. |
| [![Clockwork orrery](web/no-script/docs/hero.jpg)](web/no-script/) | **[Clockwork orrery](web/no-script/)**: A brass and walnut orrery in 3D, with orbiting planets and meshing gears, in HTML and CSS only. No JavaScript at all. |
| [![Ink](web/ink/docs/hero.jpg)](web/ink/) | **[Ink](web/ink/)**: Coloured ink in water, solved live on the GPU. Tap for drops, drag to pull them into marbled swirls. |
| [![Murmuration](web/murmuration/docs/hero.jpg)](web/murmuration/) | **[Murmuration](web/murmuration/)**: Thousands of simulated starlings fold and pour across a dusk sky. Your pointer is the falcon that splits them. |
| [![Light study](web/light-study/docs/hero.jpg)](web/light-study/) | **[Light study](web/light-study/)**: A path tracer in a shader: a still life of glass, brass and mirror that starts as grain and clears to a photograph. |
| [![Double slit](web/double-slit/docs/hero.jpg)](web/double-slit/) | **[Double slit](web/double-slit/)**: A quantum sandbox: a wave packet diffracts through slits you can redraw and builds an interference pattern. |
| [![Lenia](web/lenia/docs/hero.jpg)](web/lenia/) | **[Lenia](web/lenia/)**: Smooth artificial creatures gliding across a microscope slide, grown from one arithmetic rule. Paint more in. |

## On the command line

| | |
| --- | --- |
| [![Hashlife](cli/hashlife/docs/hero.jpg)](cli/hashlife/) | **[Hashlife](cli/hashlife/)**: Conway's Game of Life that skips through time: a glider gun at generation 10^15 in milliseconds, exact. |
| [![Plotter](cli/plotter/docs/hero.jpg)](cli/plotter/) | **[Plotter](cli/plotter/)**: Generative line art for pen plotters: six seeded drawings as pure pen strokes, optimised for pen travel. |
| [![Boot sector](cli/bootsector/docs/hero.jpg)](cli/bootsector/) | **[Boot sector](cli/bootsector/)**: Four graphics demos that each fit in a PC's 512-byte boot sector and run with no operating system. |
| [![Score](cli/score/docs/hero.jpg)](cli/score/) | **[Score](cli/score/)**: A C program that composes a piece of music from a seed and performs it on instruments it synthesises. |
| [![Modem](cli/modem/docs/hero.jpg)](cli/modem/) | **[Modem](cli/modem/)**: Send any file as sound: tones, a sync chirp and error-correcting codes bring back the exact bytes. |
| [![Mote](cli/tinyc/docs/hero.jpg)](cli/tinyc/) | **[Mote](cli/tinyc/)**: A Rust compiler that turns a small language straight into tiny Linux programs. Hello world is 413 bytes. |
| [![Erosion](cli/erosion/docs/hero.jpg)](cli/erosion/) | **[Erosion](cli/erosion/)**: Grows a mountain island, carves it with simulated rivers and rain, and prints a shaded-relief map. |
| [![Sculpt](cli/sculpt/docs/hero.jpg)](cli/sculpt/) | **[Sculpt](cli/sculpt/)**: Mathematical sculptures written as 3D-printable STL files, with watertight checks and its own studio renderer. |
<!-- cli-table -->

## Run

**Web.** Open `index.html` for the gallery, or any `web/<name>/index.html` directly. `npm start` serves
the same thing over HTTP if you prefer a URL.

**Command line.** Each project in `cli/` has a `Makefile`: `make -C cli/<name> demo` builds it and shows
what it does. Its README lists what it needs installed.

**Tests.** `make test` runs everything. `make test-web` (the same as `npm test`; Node 20+, nothing to
install) and `make test-cli` run one side, and `make -C cli/<name> test` runs one project.

## Layout

```
index.html            the gallery, served by GitHub Pages
Makefile              test, test-web, test-cli
web/
  <name>/
    index.html        the demo: opens on its own, loads only its own files
    src/              its code
    test/*.test.mjs   its tests, picked up by `npm test`
    docs/hero.jpg     16:9 screenshot, used by the gallery and READMEs
    README.md         what it is, how it works, controls
cli/
  <name>/
    Makefile          targets: demo, test, clean (and build, if it compiles)
    src/, test/       its code and tests, in whatever language it uses
    docs/hero.jpg     16:9 picture of what it makes, used by the gallery and READMEs
    README.md         what it is, what it needs installed, how to run it
```

Projects share nothing with each other, so any one folder can be copied out, hosted or deleted on its own.

## Adding a project

1. Create `web/<name>/` or `cli/<name>/` with the files above.
2. Add a card for it to `index.html` and a row to the matching table in this file.

`make test-cli` finds every `cli/*/Makefile` by itself, and `npm test` finds every `web/*/test/*.test.mjs`.
