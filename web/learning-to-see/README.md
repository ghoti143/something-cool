# Learning to see

A small neural network learns to paint a picture while you watch. It starts as an even grey, and
over a few seconds the picture comes into focus beside its target.

![A sunset beside the network's painting of it, the falling loss curve, and what 48 neurons respond to](docs/hero.jpg)

**Run it:** open `index.html`.

| Do this | To |
| --- | --- |
| `1`–`4`, or the buttons | Choose the target: a sunset, a flower, hard-edged tiles, or your own drawing |
| Draw on panel **a** (in Draw) | Make the target yourself. Training starts with your first stroke and follows as you add more |
| `F`, or the switch | Turn Fourier features off and on. Off, the painting stays blurry however long you wait |
| The slider, `[` `]` | Change the learning rate |
| Point at a neuron tile; click or tap to keep it | See where in the picture that one neuron responds, large in panel **b**. `Esc` lets go |
| `Space` / `R` | Pause / start again with fresh random weights |
| `H` | Hide everything but the figure |

![With Fourier features off, the same network can only manage soft shapes](docs/no-features.jpg)

## How it works

- **The network is the picture.** It is a function from a position (x, y) to a colour: three hidden
  layers of 48 units with ReLU, and a sigmoid on the three outputs. About eight thousand weights
  stand in for the 49,152 numbers of a 128 × 128 colour image.
- **Each step** picks 128 random pixels, asks the network for their colours, measures the mean
  squared error against the target, and backpropagates that error to get a gradient for every
  weight. Adam then moves each weight a little. The forward pass, the backward pass and Adam are
  written out by hand in `src/net.js` on `Float32Array`s. There is no library and no GPU.
- **Fourier features.** Fed bare x and y, a ReLU network builds its answer from a few folds of the
  plane (look at the tiles in the second picture) and learns fine detail extremely slowly. So each
  position is first turned into sin and cos of 32 random waves, and the network mixes those
  instead. This is the random Fourier feature mapping of Tancik et al., "Fourier Features Let
  Networks Learn High Frequency Functions in Low Dimensional Domains" (2020). The switch restarts
  training without it; the previous loss curve stays on the chart in grey for comparison.
- **The neuron tiles** are the outputs of the first 16 units of each hidden layer, evaluated on a
  48 × 48 grid of positions and scaled so each unit's strongest response is full ink.
- **Why it is fast.** Every pixel's features are computed once, so a training step is nothing but
  multiply-adds over flat arrays. Training runs in a Web Worker; on a machine with four or more
  cores a second worker does nothing but paint, from the weights the first one posts about sixty
  times a second, so drawing never takes time from learning and the page itself stays at the
  display's frame rate. The painting is refreshed in 64 interleaved passes in ordered-dither
  order, so every frame shows new pixels spread over the whole picture and a slow machine simply
  takes longer to complete a refresh. The workers are built from a Blob holding the modules' own
  source text, which is why this works from `file://`; if workers are refused, the same code runs
  in thin slices on the page.

`npm test` (from the repo root) checks the backpropagation against finite differences for every
weight and bias, Adam against the published update rule worked by hand, that training lowers the
loss and that Fourier features beat raw coordinates on a hard-edged picture, and that the trainer
and painter engines agree when they only exchange messages.

## What is real and what is not

- The training is real and happens on your machine as you watch. Nothing is precomputed, and a
  restart uses different random weights, so no two runs are quite alike.
- The loss shown is a running average of the mini-batch loss, not the error over the whole picture.
  "Quality" is the same number as PSNR in decibels (−10 log₁₀ of the loss); +10 dB is a tenfold smaller error.
- The pictures are drawn by formulas in `src/targets.js`. They are small (128 × 128) because the
  network is small and runs on one CPU core; both panels are shown enlarged and smoothed by the browser.
- The painting is refreshed a few pixels at a time, so while the network is changing quickly its
  pixels are of slightly different ages. That is the fine stipple you see early on.
- "What a neuron responds to" is only its activation at each position. It says where the unit is
  switched on, not what it means, and with Fourier features the early layers mostly look like noise.

## Code

| File | Holds |
| --- | --- |
| `src/net.js` | Fourier features, the network, backpropagation, Adam |
| `src/targets.js` | The three generated pictures |
| `src/trainer.js` | Training steps, interleaved painting, neuron tiles |
| `src/engine.js` | The message protocol and work loop that run inside each worker |
| `src/main.js` | Workers, chart, tiles, drawing, controls |

URL options: `target` (`sunset`, `flower`, `tiles`, `draw` or 0–3), `fourier=0`, `lr`, `seed`,
`steps` (stop after this many; `<html data-settled>` is set once the final painting is shown),
`workers` (2, 1, or 0 for none), `size` (picture side in pixels, 32–256), `hidden`, `freqs`,
`sigma` (spread of the wave frequencies), `batch` and `bare`.
