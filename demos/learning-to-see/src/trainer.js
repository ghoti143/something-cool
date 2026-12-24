/*
 * The training loop, with no DOM in it: it owns a network, the target picture and the current
 * painting, and is driven by whoever holds it (a Web Worker normally, the page itself as a
 * fallback, node in the tests).
 */
(function (root) {
  'use strict';

  function factory(Net) {
    const TILE = 48;      // neuron pictures are TILE x TILE
    const SHOWN = 16;     // neurons pictured per layer
    const BAYER = 8;      // the painting is refreshed in BAYER x BAYER interleaved passes

    /**
     * Order in which the 64 positions of an 8 x 8 block are refreshed (an ordered-dither matrix):
     * each pass touches pixels spread evenly over the whole picture, so a painting that is only
     * partly refreshed looks finely stippled, not torn into bands.
     */
    function bayerOrder() {
      const order = new Array(BAYER * BAYER);
      for (let y = 0; y < BAYER; y++) {
        for (let x = 0; x < BAYER; x++) {
          let rank = 0;
          for (let bit = 0, q = x ^ y; bit < 3; bit++) rank = rank << 2 | ((y >> bit & 1) << 1) | (q >> bit & 1);
          order[rank] = [x, y];
        }
      }
      return order;
    }

    /**
     * cfg: size (picture is size x size), hidden (units per layer), depth (hidden layers),
     * freqs and sigma (Fourier features, freqs = 0 for none), batch (pixels per step), lr, seed,
     * and optionally paper / ink: the two colours a single neuron's response is drawn between.
     */
    function create(cfg) {
      const size = cfg.size, pixels = size * size, batch = cfg.batch;
      const enc = Net.encoder({ freqs: cfg.freqs, sigma: cfg.sigma, seed: cfg.seed + 101 });
      const sizes = [enc.size];
      for (let i = 0; i < cfg.depth; i++) sizes.push(cfg.hidden);
      sizes.push(3);
      const net = Net.create({ sizes, seed: cfg.seed });
      const rand = Net.rng(cfg.seed + 202), nin = enc.size;

      // Every pixel's input features, worked out once: training then never calls sin or cos.
      const feats = new Float32Array(pixels * nin);
      for (let p = 0; p < pixels; p++) enc.encode((p % size + 0.5) / size, ((p / size | 0) + 0.5) / size, feats, p * nin);
      const tileFeats = new Float32Array(TILE * TILE * nin);
      for (let p = 0; p < TILE * TILE; p++) enc.encode((p % TILE + 0.5) / TILE, ((p / TILE | 0) + 0.5) / TILE, tileFeats, p * nin);

      const passRows = Math.ceil(size / BAYER) * Math.ceil(size / BAYER);
      const ws = Net.workspace(net, Math.max(batch, passRows, TILE * TILE));
      const target = new Float32Array(pixels * 3).fill(0.5), want = new Float32Array(batch * 3);
      const image = new Uint8ClampedArray(pixels * 4).fill(255);
      for (let p = 0; p < pixels * 4; p += 4) image[p] = image[p + 1] = image[p + 2] = 128;   // an untrained network answers mid-grey
      const shown = Math.min(SHOWN, cfg.hidden);
      const tiles = new Uint8ClampedArray(cfg.depth * shown * TILE * TILE);
      const peak = new Float32Array(cfg.depth * cfg.hidden).fill(1);   // each neuron's largest response, for scaling
      const order = bayerOrder(), picked = new Int32Array(passRows);
      const paper = cfg.paper || [255, 255, 255], ink = cfg.ink || [0, 0, 0];

      const t = {
        cfg, net, enc, size, image, tiles, shown, tile: TILE, target,
        step: 0, loss: NaN, lr: cfg.lr, pass: 0, inspect: null,
        weights: net.count, sumSq: 0, seen: 0, imageLoss: NaN,
      };
      let ema = 0, emaWeight = 0;

      /** Replace the target with 8-bit RGBA pixels. The network is left as it is. */
      t.setTarget = function (rgba) {
        for (let p = 0; p < pixels; p++) {
          target[p * 3] = rgba[p * 4] / 255; target[p * 3 + 1] = rgba[p * 4 + 1] / 255; target[p * 3 + 2] = rgba[p * 4 + 2] / 255;
        }
      };

      /** One step of gradient descent on a random handful of pixels. Returns that handful's loss. */
      t.trainStep = function () {
        const X = ws.a[0];
        for (let s = 0; s < batch; s++) {
          const p = rand() * pixels | 0, from = p * nin, to = s * nin;
          for (let i = 0; i < nin; i++) X[to + i] = feats[from + i];
          want[s * 3] = target[p * 3]; want[s * 3 + 1] = target[p * 3 + 1]; want[s * 3 + 2] = target[p * 3 + 2];
        }
        Net.forward(net, ws, batch);
        const loss = Net.backward(net, ws, want, batch);
        Net.adam(net, t.lr);
        t.step++;
        // A running average smooths the jitter of small batches; dividing by emaWeight removes
        // its bias towards zero over the first few steps.
        ema = 0.97 * ema + 0.03 * loss; emaWeight = 0.97 * emaWeight + 0.03;
        t.loss = ema / emaWeight;
        return loss;
      };

      /** Train until `ms` milliseconds have passed or `limit` steps are done. Returns steps taken. */
      t.train = function (ms, limit, now) {
        const until = now() + ms;
        let n = 0;
        do { t.trainStep(); n++; } while (n < limit && now() < until);
        return n;
      };

      /**
       * Refresh one interleaved pass of the painting (1/64 of its pixels) from the network as it
       * is right now. Also keeps score: after 64 passes, imageLoss is the error over the whole picture.
       */
      t.paintPass = function () {
        const [ox, oy] = order[t.pass % order.length], X = ws.a[0];
        let n = 0;
        for (let y = oy; y < size; y += BAYER) {
          for (let x = ox; x < size; x += BAYER) {
            const p = y * size + x, from = p * nin, to = n * nin;
            for (let i = 0; i < nin; i++) X[to + i] = feats[from + i];
            picked[n++] = p;
          }
        }
        const Y = Net.forward(net, ws, n), look = t.inspect;
        for (let s = 0; s < n; s++) {
          const p = picked[s], r = Y[s * 3], g = Y[s * 3 + 1], b = Y[s * 3 + 2];
          const er = r - target[p * 3], eg = g - target[p * 3 + 1], eb = b - target[p * 3 + 2];
          t.sumSq += er * er + eg * eg + eb * eb;
          if (look) {
            // Show one hidden neuron instead of the colour: more ink = a stronger response here.
            const v = Math.min(1, ws.a[look.layer + 1][s * cfg.hidden + look.unit] / peak[look.layer * cfg.hidden + look.unit]);
            for (let k = 0; k < 3; k++) image[p * 4 + k] = paper[k] + (ink[k] - paper[k]) * v;
          } else {
            image[p * 4] = 255 * r; image[p * 4 + 1] = 255 * g; image[p * 4 + 2] = 255 * b;
          }
        }
        t.seen += n;
        if (++t.pass % order.length === 0) { t.imageLoss = t.sumSq / (t.seen * 3); t.sumSq = 0; t.seen = 0; }
      };

      /** All weights and biases as one flat array, and back: how the painter is kept up to date. */
      t.getWeights = function () {
        const flat = new Float32Array(net.count);
        let at = 0;
        for (let l = 0; l < net.layers; l++) { flat.set(net.W[l], at); at += net.W[l].length; flat.set(net.b[l], at); at += net.b[l].length; }
        return flat;
      };
      t.setWeights = function (flat) {
        let at = 0;
        for (let l = 0; l < net.layers; l++) {
          net.W[l].set(flat.subarray(at, at += net.W[l].length));
          net.b[l].set(flat.subarray(at, at += net.b[l].length));
        }
      };

      /** Paint the whole picture at once. */
      t.paintAll = function () { for (let i = 0; i < order.length; i++) t.paintPass(); };

      /**
       * Small pictures of what hidden neurons respond to: for each layer, the first `shown` units'
       * output at every position of a 48 x 48 grid, scaled so each neuron's strongest response is 255.
       */
      t.paintTiles = function () {
        const n = TILE * TILE;
        ws.a[0].set(tileFeats);
        Net.forward(net, ws, n);
        for (let l = 0; l < cfg.depth; l++) {
          const A = ws.a[l + 1], H = cfg.hidden;
          for (let u = 0; u < H; u++) {
            let top = 1e-6;
            for (let s = 0; s < n; s++) if (A[s * H + u] > top) top = A[s * H + u];
            peak[l * H + u] = top;
            if (u >= shown) continue;
            const at = (l * shown + u) * n;
            for (let s = 0; s < n; s++) tiles[at + s] = 255 * A[s * H + u] / top;
          }
        }
      };

      return t;
    }

    return { create, bayerOrder, TILE, SHOWN, BAYER };
  }

  root.Trainer = factory(root.Net);
  root.Trainer.source = 'self.Trainer = (' + factory + ')(self.Net);';
})(typeof globalThis !== 'undefined' ? globalThis : this);
