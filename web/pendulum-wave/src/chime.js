/*
 * The instrument: a soft mallet voice (think kalimba or marimba) built from sine oscillators,
 * with a generated reverb. No samples. Every note is given an exact start time on the audio
 * clock, so its timing is decided by the sound card, not by when JavaScript happened to run.
 */
(function () {
  'use strict';

  /** A small deterministic random generator, so the reverb sounds the same on every visit. */
  function mulberry(seed) {
    return () => {
      let t = (seed += 0x6d2b79f5);
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /** A room: decaying noise that loses its top end as it fades, different in each ear. */
  function impulse(ctx, seconds) {
    const len = Math.floor(ctx.sampleRate * seconds), buf = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let c = 0; c < 2; c++) {
      const data = buf.getChannelData(c), rnd = mulberry(c ? 77 : 1234);
      let low = 0;
      for (let i = 0; i < len; i++) {
        const t = i / len;
        low += ((rnd() * 2 - 1) - low) * (0.55 - 0.45 * t);      // one-pole low-pass that closes over time
        data[i] = low * Math.exp(-5.5 * t) * Math.min(1, i / 300);
      }
    }
    return buf;
  }

  function create() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    const ctx = new AC({ latencyHint: 'interactive' });

    const master = ctx.createGain();
    master.gain.value = 0;
    const squash = ctx.createDynamicsCompressor();    // the unison chord is many notes at once
    squash.threshold.value = -16; squash.ratio.value = 5; squash.attack.value = 0.004; squash.release.value = 0.2;
    const dry = ctx.createGain(), send = ctx.createGain(), room = ctx.createConvolver();
    room.buffer = impulse(ctx, 2.6);
    send.gain.value = 0.3;
    dry.connect(squash); dry.connect(send); send.connect(room); room.connect(squash);
    squash.connect(master); master.connect(ctx.destination);

    let pending = [];      // notes that have been scheduled; kept so the future ones can be cancelled
    let scheduled = 0;

    // Partials of the voice: [frequency ratio, level, decay relative to the fundamental's].
    // A struck bar or tine has a bright, slightly out-of-tune overtone that dies almost at once.
    const PARTIALS = [[1, 1, 1], [3.98, 0.26, 0.14], [9.3, 0.07, 0.05]];

    /** Play `hz` starting at audio time `when`. pan is -1..1, level 0..1. */
    function play(hz, when, pan, level) {
      const t = Math.max(when, ctx.currentTime);
      const decay = Math.min(0.62, Math.max(0.1, 0.46 * (220 / hz) ** 0.4));   // high notes die sooner
      const loud = level * Math.min(1.25, (330 / hz) ** 0.35);                // and are played softer
      const out = ctx.createStereoPanner ? ctx.createStereoPanner() : ctx.createGain();
      if (out.pan) out.pan.value = pan;
      out.connect(dry);
      const oscs = [];
      for (const [ratio, amount, life] of PARTIALS) {
        if (hz * ratio > 15000) continue;
        const osc = ctx.createOscillator(), env = ctx.createGain();
        osc.frequency.value = hz * ratio;
        env.gain.setValueAtTime(0, t);
        env.gain.linearRampToValueAtTime(loud * amount, t + 0.003);
        env.gain.setTargetAtTime(0, t + 0.003, decay * life);
        osc.connect(env); env.connect(out);
        osc.start(t); osc.stop(t + 0.01 + decay * life * 7);
        oscs.push(osc);
      }
      const note = { t, oscs, out };
      oscs[0].onended = () => { out.disconnect(); pending = pending.filter(n => n !== note); };
      pending.push(note);
      scheduled++;
    }

    /** Cancel notes that have not started yet (after a pause, a jump, or a change of settings). */
    function flush() {
      const now = ctx.currentTime;
      for (const n of pending) {
        if (n.t <= now) continue;
        n.out.disconnect();
        for (const o of n.oscs) { o.onended = null; try { o.stop(); } catch (e) { /* already stopped */ } }
      }
      pending = pending.filter(n => n.t <= now);
    }

    /*
     * Which audio time will be coming out of the speakers at performance.now() time `ms`?
     * The page's clock and the sound card's clock are different clocks, so the offset between
     * them is measured continuously and followed gently (a jump only after a stall). Where the
     * browser reports it, this accounts for output latency, so flashes and notes land together.
     */
    let offset = null;
    function sync() {
      let ctxTime = ctx.currentTime - (ctx.outputLatency || ctx.baseLatency || 0), perf = performance.now();
      const stamp = ctx.getOutputTimestamp ? ctx.getOutputTimestamp() : null;
      if (stamp && stamp.performanceTime > 0 && stamp.contextTime > 0) { ctxTime = stamp.contextTime; perf = stamp.performanceTime; }
      const measured = ctxTime - perf / 1000;
      offset = offset === null || Math.abs(measured - offset) > 0.05 ? measured : offset + (measured - offset) * 0.05;
    }
    const timeAt = ms => ms / 1000 + offset;
    /** How far ahead of now notes must be scheduled to start on time, in seconds. */
    const lag = () => Math.min(0.3, Math.max(0, ctx.currentTime - (performance.now() / 1000 + offset)));

    function setOn(on) {
      const now = ctx.currentTime;
      master.gain.cancelScheduledValues(now);
      master.gain.setTargetAtTime(on ? 0.9 : 0, now, 0.04);
      if (on) { offset = null; return ctx.resume(); }
      flush();
      return Promise.resolve();
    }

    return { ctx, play, flush, sync, timeAt, lag, setOn, get scheduled() { return scheduled; } };
  }

  window.Chime = { create };
})();
