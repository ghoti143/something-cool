/*
 * What runs inside each Web Worker (or, as a fallback, on the page): a Trainer plus the message
 * handling around it. An engine is given one or both of two roles:
 *
 *   train  takes gradient steps, and reports the loss and the current weights
 *   paint  turns weights into the picture and the neuron tiles
 *
 * On a machine with cores to spare the page starts one engine of each kind, so that painting
 * never steals time from learning. Messages in: start, target, set, weights. Out: stats, weights, frame.
 */
(function (root) {
  'use strict';

  function factory(Trainer) {
    /** `post(message, transferables)` delivers to the page; `now()` is a millisecond clock. */
    function create(post, now) {
      let t = null, run = -1, roles = {}, paused = false, stopAt = Infinity;
      let owed = 0;                 // painting passes still needed to show the latest weights everywhere
      let whole = false;            // the next painting must be complete, not a partial refresh
      let tilesAt = 0, said = true; // when tiles were last drawn; whether the page has the latest numbers
      let points = [], nextPoint = 1, rate = 0, rateStep = 0, rateAt = 0;

      function handle(m) {
        if (m.type === 'start') {
          t = Trainer.create(m.cfg); t.setTarget(m.target);
          run = m.run; roles = m.roles; paused = !!m.paused; stopAt = m.stopAt || Infinity;
          owed = Trainer.BAYER * Trainer.BAYER; tilesAt = 0; said = false;
          points = []; nextPoint = 1; rate = 0; rateStep = 0; rateAt = now();
          if (roles.paint) t.paintTiles();
          return;
        }
        if (!t || m.run !== run) return;                       // left over from an earlier run
        if (m.type === 'target') t.setTarget(m.target);
        else if (m.type === 'weights') { t.setWeights(m.data); t.step = m.step; }
        else if (m.type === 'set') {
          if ('lr' in m) t.lr = m.lr;
          if ('paused' in m) { paused = m.paused; rateStep = t.step; rateAt = now(); }
          if ('stopAt' in m) stopAt = m.stopAt || Infinity;
          if ('inspect' in m) { t.inspect = m.inspect; t.paintTiles(); whole = true; }
        }
        owed = Trainer.BAYER * Trainer.BAYER; said = false;
      }

      /** Do a slice of work. Returns false when there was nothing to do, so the caller can rest. */
      function tick(trainMs, paintMs) {
        if (!t) return false;
        let worked = false;
        const learning = roles.train && !paused && t.step < stopAt;

        if (learning) {
          const before = t.step;
          // Step by step, so that the loss curve gets its points at the right steps.
          const until = now() + trainMs;
          do {
            t.trainStep();
            if (t.step >= nextPoint) { points.push(t.step, t.loss); nextPoint = Math.ceil(t.step * 1.015) + 1; }
          } while (t.step < stopAt && now() < until);
          if (t.step > before) { owed = Trainer.BAYER * Trainer.BAYER; said = false; }
          const at = now();
          if (at - rateAt > 500) { rate = (t.step - rateStep) / (at - rateAt) * 1000; rateStep = t.step; rateAt = at; }
          worked = true;
        }

        if (roles.train && !said) {
          const running = !paused && t.step < stopAt;
          post({ type: 'stats', run, step: t.step, loss: t.loss, rate: running ? rate : 0, points, running });
          points = [];
          if (!roles.paint) { const data = t.getWeights(); post({ type: 'weights', run, step: t.step, data }, [data.buffer]); }
          if (!roles.paint || !owed) said = true;
        }

        if (roles.paint && owed > 0) {
          const until = now() + paintMs;
          // Switching between the painting and a single neuron is done in one go: a mixture of the
          // two, half refreshed, would only confuse.
          do { t.paintPass(); owed--; } while (owed > 0 && (whole || now() < until));
          whole = false;
          let tiles = null;
          const at = now();
          if (at - tilesAt > 250 || owed === 0) { t.paintTiles(); tiles = t.tiles.slice(); tilesAt = at; }
          const image = t.image.slice();
          post({ type: 'frame', run, step: t.step, image, tiles, imageLoss: t.imageLoss, settled: owed === 0 },
            tiles ? [image.buffer, tiles.buffer] : [image.buffer]);
          if (!owed) said = true;
          worked = true;
        }
        return worked;
      }

      return { handle, tick };
    }

    /** The whole life of a worker: handle messages, and work in slices for as long as there is work. */
    function serve(scope) {
      const engine = create((m, transfer) => scope.postMessage(m, transfer || []), () => performance.now());
      // A message channel wakes us again without the 4 ms pause that repeated timers are given.
      const channel = new MessageChannel();
      let resting = 0;
      function loop() {
        resting = 0;
        if (engine.tick(16, 14)) channel.port2.postMessage(0);
        else resting = setTimeout(loop, 60);
      }
      channel.port1.onmessage = loop;
      scope.onmessage = e => {
        engine.handle(e.data);
        if (resting) { clearTimeout(resting); loop(); }
      };
      scope.postMessage({ type: 'ready' });
      loop();
    }

    return { create, serve };
  }

  root.Engine = factory(root.Trainer);
  root.Engine.source = 'self.Engine = (' + factory + ')(self.Trainer);';
})(typeof globalThis !== 'undefined' ? globalThis : this);
