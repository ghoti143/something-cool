/*
 * A small multi-layer perceptron, its backpropagation and an Adam optimiser, written out by hand
 * on flat typed arrays. Nothing here touches the DOM: the same code runs in the page, in a Web
 * Worker and in node (tests).
 *
 * The module body lives in a named `factory` so that its own source text can be handed to a
 * Worker built from a Blob URL (see main.js). That keeps the page working from file://, where a
 * worker cannot load a script by path.
 */
(function (root) {
  'use strict';

  function factory() {
    /** Small seeded generator (mulberry32), so that every run and every test is repeatable. */
    function rng(seed) {
      let a = seed >>> 0;
      return function () {
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }

    /** A standard normal sample from two uniform ones (Box-Muller). */
    function gauss(rand) {
      return Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
    }

    /**
     * How a pixel position is presented to the network.
     *
     * With `freqs` = 0 the input is just (x, y), recentred to -1..1. Otherwise it is a set of
     * random Fourier features: sin and cos of 2 pi (bx x + by y) for `freqs` random directions b,
     * drawn from a Gaussian of standard deviation `sigma` (in cycles across the picture). Larger
     * sigma offers the network finer stripes to build with.
     */
    function encoder(opts) {
      const freqs = opts.freqs | 0, sigma = opts.sigma || 0, rand = rng(opts.seed || 1);
      const B = new Float64Array(freqs * 2);
      for (let i = 0; i < B.length; i++) B[i] = gauss(rand) * sigma;
      const size = freqs ? freqs * 2 : 2;
      function encode(x, y, out, at) {
        if (!freqs) { out[at] = 2 * x - 1; out[at + 1] = 2 * y - 1; return; }
        for (let k = 0; k < freqs; k++) {
          const phase = 2 * Math.PI * (B[2 * k] * x + B[2 * k + 1] * y);
          out[at + 2 * k] = Math.sin(phase);
          out[at + 2 * k + 1] = Math.cos(phase);
        }
      }
      return { freqs, sigma, size, B, encode };
    }

    /**
     * A network with layer widths `sizes`, e.g. [64, 48, 48, 48, 3]. Hidden layers use ReLU, the
     * output uses a sigmoid so colours land in 0..1. Weights are stored row-major: W[l][o * nin + i]
     * connects input i to output o of layer l. `Type` is Float32Array in the page; the gradient
     * test uses Float64Array so that finite differences are not drowned by rounding.
     */
    function create(opts) {
      const sizes = opts.sizes, Type = opts.Type || Float32Array, rand = rng(opts.seed || 1);
      const net = { sizes, Type, layers: sizes.length - 1, W: [], b: [], gW: [], gb: [], mW: [], vW: [], mb: [], vb: [], t: 0, count: 0 };
      for (let l = 0; l < net.layers; l++) {
        const nin = sizes[l], nout = sizes[l + 1], W = new Type(nin * nout);
        // He initialisation keeps the signal's size steady through ReLU layers. The last layer
        // starts ten times smaller, so the first painting is an even grey, not random blotches.
        const span = Math.sqrt(6 / nin) * (l === net.layers - 1 ? 0.1 : 1);
        for (let i = 0; i < W.length; i++) W[i] = (2 * rand() - 1) * span;
        net.W.push(W); net.b.push(new Type(nout));
        net.gW.push(new Type(W.length)); net.gb.push(new Type(nout));
        net.mW.push(new Type(W.length)); net.vW.push(new Type(W.length));
        net.mb.push(new Type(nout)); net.vb.push(new Type(nout));
        net.count += W.length + nout;
      }
      return net;
    }

    /** Scratch space for up to `rows` samples at once: activations `a` and error signals `d` per layer. */
    function workspace(net, rows) {
      const a = [], d = [];
      for (let l = 0; l <= net.layers; l++) {
        a.push(new net.Type(rows * net.sizes[l]));
        d.push(new net.Type(rows * net.sizes[l]));
      }
      return { rows, a, d };
    }

    /**
     * Run `n` samples forward. The inputs must already be in ws.a[0] (n rows of sizes[0] numbers).
     * Returns ws.a[layers]: n rows of colours. Every layer's activations stay in ws.a for the
     * backward pass, and for looking at what individual neurons do.
     */
    function forward(net, ws, n) {
      const L = net.layers;
      for (let l = 0; l < L; l++) {
        const nin = net.sizes[l], nout = net.sizes[l + 1], W = net.W[l], b = net.b[l];
        const A = ws.a[l], Z = ws.a[l + 1], last = l === L - 1;
        for (let s = 0; s < n; s++) {
          const ar = s * nin, zr = s * nout;
          for (let o = 0; o < nout; o++) {
            let sum = b[o], w = o * nin, i = 0;
            // Four at a time: the same sums, with less loop overhead.
            for (; i + 3 < nin; i += 4, w += 4) {
              sum += W[w] * A[ar + i] + W[w + 1] * A[ar + i + 1] + W[w + 2] * A[ar + i + 2] + W[w + 3] * A[ar + i + 3];
            }
            for (; i < nin; i++, w++) sum += W[w] * A[ar + i];
            Z[zr + o] = last ? 1 / (1 + Math.exp(-sum)) : (sum > 0 ? sum : 0);
          }
        }
      }
      return ws.a[L];
    }

    /**
     * Backpropagation. After forward(), compare the n outputs with `target` (n rows of 3) and fill
     * net.gW / net.gb with the gradient of the loss, where
     *
     *     loss = mean over samples and channels of (output - target)^2.
     *
     * Returns that loss. Each layer does three things with the error signal d = dLoss/d(pre-activation):
     * add d to the bias gradient, add d x input to the weight gradient, and pass W^T d back to the
     * layer below, where the ReLU lets it through only for the units that were switched on.
     */
    function backward(net, ws, target, n) {
      const L = net.layers, nout = net.sizes[L], Y = ws.a[L], D = ws.d[L], scale = 2 / (n * nout);
      let loss = 0;
      for (let i = 0, m = n * nout; i < m; i++) {
        const y = Y[i], e = y - target[i];
        loss += e * e;
        D[i] = scale * e * y * (1 - y);              // through the squared error, then the sigmoid
      }
      for (let l = L - 1; l >= 0; l--) {
        const nin = net.sizes[l], no = net.sizes[l + 1], W = net.W[l], gW = net.gW[l], gb = net.gb[l];
        const A = ws.a[l], Dz = ws.d[l + 1], Da = ws.d[l], down = l > 0;
        gW.fill(0); gb.fill(0);
        if (down) Da.fill(0, 0, n * nin);
        for (let s = 0; s < n; s++) {
          const ar = s * nin, zr = s * no;
          for (let o = 0; o < no; o++) {
            const g = Dz[zr + o];
            if (g === 0) continue;                   // a switched-off ReLU: nothing to learn here
            gb[o] += g;
            const w = o * nin;
            if (down) {
              for (let i = 0; i < nin; i++) { gW[w + i] += g * A[ar + i]; Da[ar + i] += g * W[w + i]; }
            } else {
              for (let i = 0; i < nin; i++) gW[w + i] += g * A[ar + i];
            }
          }
        }
        if (down) for (let i = 0, m = n * nin; i < m; i++) if (!(A[i] > 0)) Da[i] = 0;
      }
      return loss / (n * nout);
    }

    /**
     * One Adam update of the array `p` given its gradient `g`, running averages `m` (of g) and
     * `v` (of g^2), and the step number t >= 1 (Kingma & Ba 2015, algorithm 1):
     *
     *     m = b1 m + (1 - b1) g          v = b2 v + (1 - b2) g^2
     *     p = p - lr * (m / (1 - b1^t)) / (sqrt(v / (1 - b2^t)) + eps)
     */
    function adamArray(p, g, m, v, t, lr, b1, b2, eps) {
      const c1 = 1 / (1 - Math.pow(b1, t)), c2 = 1 / (1 - Math.pow(b2, t));
      for (let i = 0; i < p.length; i++) {
        const gi = g[i];
        const mi = m[i] = b1 * m[i] + (1 - b1) * gi;
        const vi = v[i] = b2 * v[i] + (1 - b2) * gi * gi;
        p[i] -= lr * (mi * c1) / (Math.sqrt(vi * c2) + eps);
      }
    }

    /** Apply the gradients currently in net.gW / net.gb to every weight and bias. */
    function adam(net, lr, b1, b2, eps) {
      b1 = b1 === undefined ? 0.9 : b1; b2 = b2 === undefined ? 0.999 : b2; eps = eps === undefined ? 1e-8 : eps;
      const t = ++net.t;
      for (let l = 0; l < net.layers; l++) {
        adamArray(net.W[l], net.gW[l], net.mW[l], net.vW[l], t, lr, b1, b2, eps);
        adamArray(net.b[l], net.gb[l], net.mb[l], net.vb[l], t, lr, b1, b2, eps);
      }
    }

    /** Peak signal-to-noise ratio in decibels for colours in 0..1: every 10 dB is a tenfold smaller error. */
    function psnr(mse) { return -10 * Math.log10(mse); }

    return { rng, gauss, encoder, create, workspace, forward, backward, adamArray, adam, psnr };
  }

  root.Net = factory();
  root.Net.source = 'self.Net = (' + factory + ')();';
})(typeof globalThis !== 'undefined' ? globalThis : this);
