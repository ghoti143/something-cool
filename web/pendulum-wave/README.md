# Pendulum wave

A polyrhythm you can see and hear. A fan of pendulums, each tuned to make exactly one more swing per
cycle than the one above it, drifts out of step into travelling waves and tangles, falls into
groups, and snaps back into a straight line exactly on schedule. Each one rings a note when it
touches the rail, so the pattern is the music.

![Eighteen pendulums a few seconds after unison, curled into a single wave](docs/hero.jpg)

**Run it:** open `index.html`, then press **Turn sound on**.

| Do this | To |
| --- | --- |
| Turn sound on, or `S` | Hear it. Nothing plays until you ask |
| Drag across the pendulums | Wind time back and forth (50 px is one second) |
| Drag the ring, or focus it and use the arrow keys | Move anywhere in the cycle |
| Unison, One wave, Two groups, Three, Four | Jump to just before that moment and watch it arrive |
| `←` `→` | Step to the previous or next of those moments |
| Pause, or `Space` | Stop the clock. Everything on screen is still correct while stopped |
| Pendulums, Cycle, Scale | 4 to 24 pendulums; 20 to 300 seconds between unisons; six tunings |
| `H` / `F` | Hide the panel / full screen |

![Twenty-four pendulums a third of the way through the cycle](docs/thirds.jpg)

## How it works

- **Position is a function of time, not a running total.** Time is kept as `x`, the fraction of a
  cycle. Pendulum `k` makes `n = base + k` whole swings per cycle, so its phase is `frac(n·x)` and
  its angle is `cos(2π·n·x)`. Nothing is stepped frame by frame, so nothing can drift: at `x = 1`
  every phase is exactly zero. Trails, flashes and ripples are computed the same way (from the time
  since the last touch, `frac(n·x)/n`), which is why they are right even when paused or wound backwards.
- **Why groups appear.** At `x = p/q` the phase `frac(n·p/q)` depends only on `n mod q`, so the
  pendulums sort themselves into `q` groups that move as one. At `x = 1/N` the phases step evenly
  by `1/N`: one whole wave along the row.
- **Sound is scheduled, not triggered.** A timer wakes every 25 ms, asks the maths which touches
  (`x = m/n`) fall in the next 0.2 s, and gives each to the Web Audio clock with its exact start
  time. The windows are consecutive and half-open, so no note is missed or doubled, and pendulums
  that touch together get bit-identical times: the unison is one instant, not a smear.
- **The voice is synthesised:** three sine partials per note (the fundamental and two short, slightly
  out-of-tune overtones, as a struck bar has), a generated reverb, and a compressor for the big chords.
- **Why it's fast.** There is almost nothing to do: the paper, grain and engraved scale are drawn
  once to their own canvas, and each frame draws a few hundred strokes on a second one (well under
  a millisecond of script). It renders at the screen's own pixel density, up to 3×, and steps
  that and the trail detail down if the frame rate drops.

`npm test` (from the repo root) checks the realignment, the groups at every `p/q` up to `q = 8`, that
the strike generator returns exactly the analytic touch times however time is chopped into windows,
and the scale and frequency mapping.

## What is real, and what isn't

- Real: the tuning rule and everything that follows from it, which is the whole phenomenon. The
  "as real pendulums" readout is the length a simple pendulum needs for each rate,
  `L = g / (2πf)²`.
- Not real: the pendulums are drawn evenly spaced rather than at those lengths (the short ones would
  crowd together), they swing through a wide arc with perfectly sinusoidal motion (a real pendulum
  is only sinusoidal for small swings), nothing loses energy, and a real pendulum wave has no rail.
- The slowest pendulum is kept at half a swing per second whatever the cycle length, so a longer
  cycle means a slower drift, not a slower beat.
- "Three groups" looks like two lines and "Four groups" like three, because groups a third or a
  quarter of a swing either side of the rail pass through the same place in opposite directions.
  Their trails show which way each is going.
- The page's clock and the sound card's clock are separate clocks. The offset between them is
  re-measured continuously to keep the notes with the picture (how closely depends on the device and has
  only been checked by machine, not by ear); the notes
  themselves are placed sample-accurately relative to each other.

## Code

| File | Holds |
| --- | --- |
| `src/wave.js` | Tuning, phase, strike times, the group moments, scales and pitches. No DOM, tested in node |
| `src/chime.js` | The mallet voice, reverb, and the mapping between the page's clock and the audio clock |
| `src/main.js` | The clock, the look-ahead scheduler, drawing, controls |

URL options: `n` (pendulums, 4–24), `cycle` (seconds), `scale` (`major`, `minor`, `hirajoshi`, `dorian`,
`whole`, `harmonics`), `at` (where in the cycle to start, 0–1), `paused`, `dpr` (fixed pixel ratio,
no adapting) and `bare`.
