# Light study

A still life rendered by following light. A path tracer in a WebGL 2 fragment shader: the picture
starts as grain and clears to a photograph as more rays arrive.

![A glass ball, a brushed brass ball, a mirror ball and matte solids on a paper sweep](docs/hero.jpg)

**Run it:** open `index.html`.

| Do this | To |
| --- | --- |
| Drag, or the arrow keys | Move the camera around the arrangement |
| Scroll, pinch, or `+` `-` | Move closer or further away |
| Click or tap anything | Focus the lens on it |
| The aperture slider, or `[` `]` | Open the lens (f/1.4, very shallow focus) or close it (f/16, everything sharp) |
| `1`–`4`, or the buttons | Change the lighting and materials: Daylight, Golden hour, Noir, Sorbet |
| `Space` | Turntable: the camera swings slowly from side to side |
| `R` | Put the camera and lens back where the preset had them |
| `F` / `H` | Full screen / hide the interface |

![The same objects on a black glossy floor, under a softbox and a blue rim light](docs/noir.jpg)

## How it works

- **Every pixel is an average of random light paths.** A ray leaves the camera, and each time it
  meets a surface it is reflected, refracted or scattered at random according to what that surface
  does to light. Nothing is faked on top: the soft shadows, the colour that bleeds from one object
  onto the paper next to it, the bright patch a glass ball focuses onto the floor, and the blur away
  from the plane of focus all come out of the same loop.
- **The picture accumulates.** Each frame adds a few samples per pixel to a running total in a float
  texture, and the screen shows total ÷ count. Noise falls as 1/√samples, so the first second does
  most of the work. Touch the camera and the total is thrown away.
- **Good samples matter more than many.** Matte surfaces aim one ray straight at a light (next-event
  estimation) and send the next bounce in a cosine-weighted direction. Rough metal picks its
  microfacets from the ones the viewer can see (Heitz's visible-normal sampling of GGX, with separate
  roughness along and across the grain for the brushed ball). Where in the pixel and where on the
  lens follow a low-discrepancy sequence (Roberts' R4) rather than chance; everything else uses a
  PCG hash.
- **It holds the frame rate by trading quality.** The page measures what a million samples cost on
  your GPU (with the GPU's timer where the browser has one, otherwise from late frames) and spends a
  fixed part of each frame. While the camera moves it renders a small image with short paths and
  stretches it; when you let go it switches to full size and takes as many samples per frame as fit.
- **Why it's fast:** all of the tracing is one fragment shader over one triangle. The scene is seven
  solids and a backdrop, each intersected with a closed-form formula, so there are no data structures
  to walk. The CPU only sets uniforms.

## What is real, and what is licence

Real: Snell's law and total internal reflection, Fresnel reflection rising towards glancing angles,
Beer–Lambert absorption in the tinted glass, a thin lens with a true aperture (the f-numbers are
those of a 52 mm lens on a 36 × 24 mm sensor, taking the glass ball to be 20 cm across), and energy
conservation: no surface returns more light than it receives.

Licence, or simply left out:

- Fresnel uses Schlick's approximation. For glass it is within 0.045 of the exact value at every
  angle the tests try; they check.
- Colour is three numbers, not a spectrum, so glass does not split light into colours.
- Light reaching a matte surface by way of glass or a mirror is capped per sample (12 units; the
  lights emit 8.5–26). This makes caustics clear up much sooner and leaves them slightly dimmer
  than they should be. `?clamp=1000` turns it off.
- Glazed surfaces are a simple two-layer model: a share of the light reflects off a clear coat, the
  rest meets the colour underneath. Light is not followed between the layers.
- The softboxes are brightest in the middle (an invented falloff), shine from one face, and cannot
  be seen from behind. The "sky" is a soft gradient that stands in for the rest of the studio.
- The backdrop is a paper sweep (floor, quarter-cylinder, wall). In Noir a glossy sheet covers the
  floor only.
- Paths stop after 9 bounces, 5 while the camera is moving.
- The film curve (Stephen Hill's fit of ACES), the darkened corners and a little dither are applied
  to the finished average, as a camera and a print would.

## Checking it

`node --test demos/light-study/test/*.test.mjs` runs 16 tests of the maths in `src/optics.js`:
intersections, Snell and Fresnel, the sampling distributions, the camera and lens, and the scene's
layout. The shader has its own copy of those routines in GLSL, which node cannot run. To compare the
two, open the page with `?debug=depth`: it then renders the distance to the first surface, and
`lightStudy.probe(x, y)` returns what the GPU found at a pixel, to set against `Optics.intersect`.

## Code

| File | Holds |
| --- | --- |
| `src/optics.js` | Intersections, reflection and refraction, sampling, camera and lens, in plain JavaScript |
| `src/scene.js` | The seven objects and the four presets |
| `src/shaders.js` | The path tracer, the film curve, and the ray counter |
| `src/main.js` | Accumulation, pacing, camera, input |

URL options: `preset` (0–3), `az`, `el` (degrees), `dist`, `fstop` (1.4 to 16), `focus` (object 0–6),
`samples` (stop after this many per pixel), `scale` (fixed image size, 0.05–1), `spp` (fixed samples
per frame), `bounces`, `exposure`, `clamp`, `turn` (start the turntable), `debug=depth` and `bare`.
