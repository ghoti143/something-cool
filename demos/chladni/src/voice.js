/* The plate's voice: a bowed, slightly metallic tone in a synthetic hall. No samples. */
(function (root) {
  'use strict';
  class Voice {
    constructor() { this.on = false; }

    build() {
      const ctx = this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      const hallBuffer = ctx.createBuffer(2, 3.5 * ctx.sampleRate, ctx.sampleRate);
      for (let c = 0; c < 2; c++) {
        const d = hallBuffer.getChannelData(c);
        for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / d.length) ** 3;
      }
      this.master = new GainNode(ctx, { gain: 0 });
      this.level = new GainNode(ctx, { gain: 0 });
      const tone = new BiquadFilterNode(ctx, { type: 'lowpass', frequency: 2600, Q: 0.5 });
      const hall = new ConvolverNode(ctx, { buffer: hallBuffer });
      const wet = new GainNode(ctx, { gain: 0.5 });
      this.level.connect(tone).connect(this.master);
      tone.connect(hall).connect(wet).connect(this.master);
      this.master.connect(new DynamicsCompressorNode(ctx, { threshold: -12, ratio: 6 })).connect(ctx.destination);
      // A fundamental, an octave below it, and two of a plate's out-of-tune overtones.
      this.partials = [[1, 'sine', 0.5], [0.5, 'triangle', 0.22], [2.76, 'sine', 0.1], [5.4, 'sine', 0.035]].map(([ratio, type, gain]) => {
        const osc = new OscillatorNode(ctx, { type, frequency: 110 * ratio });
        osc.connect(new GainNode(ctx, { gain })).connect(this.level);
        osc.start();
        return { osc, ratio };
      });
    }

    toggle() {
      if (!this.ctx) this.build();
      this.on = !this.on;
      this.ctx.resume();
      this.master.gain.setTargetAtTime(this.on ? 0.6 : 0, this.ctx.currentTime, 0.1);
      return this.on;
    }

    /** Sound `hz`. strike: a fresh note with an attack. hold: keep it sounding (the bow is on the plate). */
    play(hz, { strike = false, hold = false } = {}) {
      if (!this.on) return;
      const t = this.ctx.currentTime;
      for (const p of this.partials) p.osc.frequency.setTargetAtTime(hz * p.ratio, t, strike ? 0.012 : 0.05);
      const g = this.level.gain;
      if (strike) {
        g.cancelScheduledValues(t);
        g.setTargetAtTime(0.9, t, 0.015);
        g.setTargetAtTime(hold ? 0.5 : 0.0, t + 0.12, hold ? 0.3 : 1.1);
      } else {
        g.setTargetAtTime(hold ? 0.5 : 0, t, hold ? 0.08 : 0.9);
      }
    }
  }
  root.Voice = Voice;
})(window);
