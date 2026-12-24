# Double slit

A quantum particle, solved live. The page integrates the two-dimensional time-dependent Schrödinger
equation on the GPU and shows the complex wavefunction as it flies at a wall with two slits, diffracts,
and builds an interference pattern on a detector, one detection at a time.

![A wave packet fanning out from two slits into interference fringes, with detections dotted on a plate](docs/hero.jpg)

**Run it:** open `index.html`.

Brightness is the probability density |ψ|², colour is the phase of ψ. The amber strip is a photographic
plate: each dot is one simulated detection. The curve beside it is the total probability that has
crossed the detector at each height.

| Do this | To |
| --- | --- |
| Drag on the field | Draw a wall (or erase one, or aim a launch, depending on the tool) |
| `D` / `E` / `L`, or the tool buttons | Draw wall / Erase / Launch. With Launch, press where the packet should start and drag: direction is the momentum's direction, a longer arrow is a faster packet. A tap launches it to the right |
| `1`–`6`, or the scene buttons | Double slit, single slit, five-slit grating, tunnelling, quantum corral, harmonic well |
| Energy, Slit separation | Change the packet's energy; move the slits apart (double slit and grating) |
| `R` / `Space` / `C` | Launch again / pause / clear the walls and any potential |
| `H` | Hide the interface |

The packet is relaunched whenever it has left the box (or after a while, where nothing can leave).
With "reduce motion" set, the page opens paused part-way through one flight.

## How it works

- **The scheme is Visscher's staggered leapfrog** (P. B. Visscher, *Computers in Physics*, 1991). The
  real part of ψ is stored at times t and the imaginary part half a step later, and each is advanced
  from the other: `R += dt·H·I`, then `I −= dt·H·R`, with `H = −½∇² + V`. It needs no complex
  arithmetic and no linear solves, and it conserves a discrete norm exactly.
- **It runs on the GPU.** ψ lives in a float texture; a sub-step is two shader passes (R, then I)
  plus a one-pixel-wide pass that adds the probability current through the detector column to a
  running total. At 640 × 384 that is about 14 sub-steps a frame; nothing is read back except two
  tiny textures (the block sums of |ψ|² and the detector column), asynchronously.
- **The Laplacian is fourth-order.** With the usual five-point stencil a wave ten cells long travels
  6% too slowly on the grid, and the fringes come out 6% too wide. The nine-point stencil brings the
  error under 0.2%, for four more texture reads.
- **The border absorbs.** A damping layer 32 units deep surrounds the box and is hidden from view, so
  the wave leaves the picture instead of bouncing back. In the tests under 0.2% comes back.
- **The grid adapts.** Simulated time runs at a fixed rate. If frames are slow the grid drops to
  480 × 288; if they are comfortably quick it tries 960 × 576 at the next launch (which costs five
  times as much: more cells, and a time step that shrinks with the cell area).
- **One source for the maths.** The update, the potential, the absorber, the packet and the flux are
  each written once, as text that is both valid JavaScript and valid GLSL. `src/quantum.js` runs it on
  the CPU; the shaders run the same text.

`npm test` (from the repo root) checks the CPU twin of the solver: probability is conserved to
rounding error in free space, a free packet moves at ħk/m (within 0.3%) and spreads at the analytic
rate (within 2%), a coherent state in the harmonic well comes back after one period, transmission
through a barrier falls as the barrier rises and matches the textbook formula for tunnelling, and a
full double-slit run gives fringes within 5% of λL/d. The last one takes about ten seconds.

## What is real, and what is not

**Units.** The solver uses ħ = m = 1 and a box of 640 × 384 length units (576 × 320 visible). The
equation has no scale of its own, so the readouts pick one: the particle is an electron and one unit
is a nanometre. That fixes everything else: an energy of k²/2 becomes 38.1·k² meV, and one unit of
time is 8.64 femtoseconds. A flight across the box takes about 8 picoseconds; you watch it slowed
roughly a trillion times.

**Real:**
- The wave's motion: free flight, spreading, diffraction, reflection, tunnelling and the orbit in the
  well all come out of the equation, not out of drawing code.
- "Probability in the box" is the measured sum of |ψ|². It stays at 100% until the wave reaches the
  absorbing border or you draw a wall over it.
- "Reached the detector" is the time integral of the probability current through the detector line.
- "Fringes: λL/d · measured" compares the textbook small-angle formula (L = 380 nm from the wall to
  the detector) with the spacing of the peaks either side of the centre in the accumulated curve. They
  usually agree within a few percent. They should not agree exactly: the formula assumes a distant
  screen and small angles, and with wide slit separations the screen here is in the near field.
- The harmonic well's packet is a coherent state: it keeps its shape and follows the classical ellipse.

**Not physical, or simplified:**
- It is two-dimensional, and there is one particle with no spin and no interactions.
- Walls are infinitely hard (ψ is pinned to zero inside them). Drawing a wall through the wave deletes
  the probability under it.
- The detector does not collapse anything. The wave passes through the detector line and is absorbed
  behind it; the dots are drawn at random from the current that crossed (the Born rule), a few hundred
  per packet. In a real experiment, such as Tonomura's with single electrons in 1989, each particle
  leaves one dot; here each launch stands for many identical runs.
- The flux can be slightly negative where a wave comes back through the detector; the curve clips it.
- The "quantum corral" is a ring of hard posts with a packet thrown inside, which shows the standing
  ripples but is not a model of electrons on a copper surface.
- The tunnelling barrier is rounded to whole grid cells, so its transmission shifts a little between grid sizes.
- Brightness is not linear: faint parts are lifted (roughly a square root), and the exposure rises as
  the wave thins out. The phase colours also differ in lightness, so the stripes you see are crests of
  phase, not ripples in the probability.
- At the highest energy on the coarsest grid the wavelength is only six cells, and the picture is
  rougher than the numbers above suggest.

## Code

| File | Holds |
| --- | --- |
| `src/quantum.js` | The scheme as shared text, the CPU reference solver, the scenes, fringe measurement, detection sampling, units |
| `src/shaders.js` | Simulation, launch, detector, block sums, and the shader that draws the plate |
| `src/main.js` | Rendering loop, grid adaptation, readouts, input |
| `test/quantum.test.mjs` | The physics checks listed above |

URL options: `scene` (0–5), `k` (wavenumber, 0.35–0.85), `d` (slit separation), `grid` (0–2: fix the
grid at 480 × 288, 640 × 384 or 960 × 576), `pace` (simulated time units per second, default 150),
`warm` (time simulated before the first frame), `stop` (pause when this much time has been simulated),
`paused`, `loop` (keep launching even with reduced motion), `tool` (`draw`, `erase`, `launch`),
`hits` (detections per packet if all of it arrived, default 4000), `seed`, `exposure` and `bare`.
