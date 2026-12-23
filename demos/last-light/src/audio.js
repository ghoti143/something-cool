/* A low generative drone. No samples: oscillators, filtered noise, and a synthetic hall. */
(function (root) {
  'use strict';
  class Drone {
    constructor() { this.on = false; }

    build() {
      const ctx = this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      const rate = ctx.sampleRate;
      const noise = (seconds, channels, shape) => {
        const b = ctx.createBuffer(channels, seconds * rate, rate);
        for (let c = 0; c < channels; c++) {
          const d = b.getChannelData(c);
          for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * shape(i / d.length);
        }
        return b;
      };
      this.master = new GainNode(ctx, { gain: 0 });
      const limiter = new DynamicsCompressorNode(ctx, { threshold: -14, ratio: 8 });
      const hall = new ConvolverNode(ctx, { buffer: noise(6, 2, x => (1 - x) ** 3.5) });
      this.filter = new BiquadFilterNode(ctx, { type: 'lowpass', frequency: 260, Q: 1.5 });
      const dry = new GainNode(ctx, { gain: 0.45 }), wet = new GainNode(ctx, { gain: 0.9 });
      this.filter.connect(dry).connect(limiter);
      this.filter.connect(hall).connect(wet).connect(limiter);
      limiter.connect(this.master).connect(ctx.destination);

      this.voices = [[36.7, 'sawtooth', 0.16], [36.9, 'sawtooth', 0.16], [55.05, 'triangle', 0.2],
        [73.4, 'sine', 0.22], [110.3, 'triangle', 0.07], [164.8, 'sine', 0.045], [220.4, 'sine', 0.03]]
        .map(([f, type, gain], i) => {
          const osc = new OscillatorNode(ctx, { frequency: f, type });
          const amp = new GainNode(ctx, { gain });
          const lfo = new OscillatorNode(ctx, { frequency: 0.031 + 0.017 * i });
          lfo.connect(new GainNode(ctx, { gain: gain * 0.6 })).connect(amp.gain);
          osc.connect(amp).connect(this.filter);
          osc.start(); lfo.start();
          return { osc, f };
        });
      const wind = new AudioBufferSourceNode(ctx, { buffer: noise(4, 1, () => 1), loop: true });
      this.windBand = new BiquadFilterNode(ctx, { type: 'bandpass', frequency: 180, Q: 0.8 });
      this.windGain = new GainNode(ctx, { gain: 0.03 });
      wind.connect(this.windBand).connect(this.windGain).connect(this.filter);
      wind.start();
    }

    toggle() {
      if (!this.ctx) this.build();
      this.on = !this.on;
      this.ctx.resume();
      this.master.gain.setTargetAtTime(this.on ? 0.5 : 0, this.ctx.currentTime, 0.6);
      return this.on;
    }

    /** r: camera radius; fall: 0..1, how far into free fall we are. */
    update(r, fall) {
      if (!this.on) return;
      const t = this.ctx.currentTime, near = 1 / (1 + r * 0.3);
      this.filter.frequency.setTargetAtTime(170 + 1500 * near * near, t, 0.4);
      this.windBand.frequency.setTargetAtTime(140 + 900 * near, t, 0.4);
      this.windGain.gain.setTargetAtTime(0.02 + 0.3 * fall * near, t, 0.4);
      const bend = 1 - 0.3 * fall * near;
      for (const v of this.voices) v.osc.frequency.setTargetAtTime(v.f * bend, t, 0.5);
    }
  }
  root.Drone = Drone;
})(window);
