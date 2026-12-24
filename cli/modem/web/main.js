/* The acoustic modem in the browser. The Python program does all the signal
 * processing; this page is its loudspeaker, microphone and display. */
(function () {
  'use strict';
  const { $, python, save, quote, params, log } = Shell;
  const out = log($('log'));
  const FILES = ['__init__', 'params', 'gf256', 'crc', 'frame', 'tx', 'rx', 'resample', 'wavio', 'channel', 'cli'];
  const MAX = 20000, MAX_LISTEN = 90;
  let payload = null, sound = null, received = null, source = null, ctx = null, listening = null, busy = true, stale = true;

  const say = (text, bad = false, work = false) => {
    $('status').textContent = text;
    $('status').className = 'status' + (bad ? ' bad' : '') + (work ? ' busy' : '');
  };
  const py = python({ source: '../src/', modules: FILES.map(f => `modem/${f}.py`), main: 'modem.cli' }, t => say(t, false, true));
  const setBusy = on => {
    busy = on;
    for (const id of ['play', 'file-button', 'save', 'mic', 'wav-button', 'room']) $(id).disabled = on;
  };
  const program = async (argv, extra) => {
    $('cmd').textContent = quote(['modem', ...argv]);
    out.line('$ modem ' + quote(argv));
    return py.run({ argv, onOutput: b => out.write(b), ...extra });
  };
  // Run one thing at a time, and always give the buttons back.
  const task = fn => async (...a) => {
    if (busy) return;
    setBusy(true);
    try { await fn(...a); } catch (e) { say(e.message, true); }
    setBusy(false);
    document.documentElement.dataset.done = Number(document.documentElement.dataset.done || 0) + 1;
  };

  // ---- sending ----

  async function encode() {
    if (!stale && sound) return;
    const data = payload ? payload.data : new TextEncoder().encode($('text').value);
    if (!data.length) throw new Error('Type a message first.');
    say('Turning it into sound', false, true);
    const r = await program(['send', 'message', '-p', $('profile').value, '--band', $('band').value, '-o', 'sound.wav'],
      { files: { message: data }, want: ['sound.wav'] });
    if (r.code !== 0) throw new Error('The program could not encode that. Its output is below.');
    sound = r.files['sound.wav'];
    stale = false;
    showSound(readWav(sound), 'The sound to send: time across, pitch up to 24 kHz');
  }
  const context = () => { ctx ||= new AudioContext(); return ctx.resume().then(() => ctx); };

  $('play').onclick = async () => {
    if (source) { source.stop(); return; }
    const c = context();                          // must start inside the click
    await task(encode)();
    if (stale) return;
    const ac = await c, { x, rate } = readWav(sound);
    const buf = ac.createBuffer(1, x.length, rate);
    buf.copyToChannel(x, 0);
    source = ac.createBufferSource();
    source.buffer = buf;
    source.connect(ac.destination);
    source.onended = () => { source = null; $('play').textContent = 'Play the sound'; if (!busy && !listening) say('Sent.'); };
    source.start();
    $('play').textContent = 'Stop';
    say(`Playing ${buf.duration.toFixed(1)} seconds of sound. The other device should be listening.`);
  };
  const changed = () => { stale = true; };
  $('text').oninput = () => { payload = null; changed(); };
  $('profile').onchange = $('band').onchange = changed;
  $('save').onclick = task(async () => { await encode(); save('message.wav', sound, 'audio/wav'); say('Saved.'); });
  $('file-button').onclick = () => $('file').click();
  $('file').onchange = async () => {
    const f = $('file').files[0];
    $('file').value = '';
    if (!f) return;
    if (f.size > MAX) return say(`That file is ${Math.round(f.size / 1000)} KB. Sound is slow: choose one under ${MAX / 1000} KB.`, true);
    payload = { name: f.name, data: new Uint8Array(await f.arrayBuffer()) };
    $('text').value = `[file: ${f.name}, ${f.size} bytes]`;
    changed();
    say(`Ready to send ${f.name}. Type in the message box to go back to text.`);
  };

  // ---- receiving ----

  async function decode(wav, label) {
    showSound(readWav(wav), label);
    say('Listening for a message', false, true);
    $('got').classList.remove('ok');
    $('got-image').hidden = $('got-save').hidden = true;
    $('got-text').textContent = '';
    const r = await program(['receive', 'heard.wav', '-o', 'received'], { files: { 'heard.wav': wav }, want: r_want });
    // Ask the same receiver for its symbols, for the picture.
    const p = await py.run({ code: `
import json as _json
from modem.wavio import read_wav as _read
from modem.rx import demodulate as _dem, ReceiveError as _RE
_x, _fs = _read('heard.wav')
try:
    _s = _dem(_x, _fs, want_points=True).stats
except _RE as _e:
    _s = _e.stats
_p = _s.get('points', [])
_p = _p[::max(1, len(_p) // 6000)]
_json.dumps([[round(float(z.real), 3), round(float(z.imag), 3)] for z in _p])` });
    drawDots(JSON.parse(p.value));
    if (r.code !== 0) {
      $('got-text').textContent = 'Nothing readable. ' + (JSON.parse(p.value).length ? 'The signal was heard, but had too many errors.' : 'No signal was found.');
      return say('Not received. Try less noise, more volume, or the robust speed.', true);
    }
    received = r.files.received;
    show(received);
    say(`Received ${received.length} bytes, and the checksum matches.`);
  }
  const r_want = ['received'];
  function show(data) {
    $('got').classList.add('ok');
    $('got-save').hidden = false;
    const type = data[0] === 0x89 && data[1] === 0x50 ? 'image/png' : data[0] === 0xff && data[1] === 0xd8 ? 'image/jpeg'
      : data[0] === 0x47 && data[1] === 0x49 ? 'image/gif' : '';
    if (type) {
      $('got-image').src = URL.createObjectURL(new Blob([data], { type }));
      $('got-image').hidden = false;
      $('got-text').textContent = '';
      return;
    }
    try { $('got-text').textContent = new TextDecoder('utf-8', { fatal: true }).decode(data); }
    catch { $('got-text').textContent = `A file of ${data.length} bytes.`; }
  }
  $('got-save').onclick = () => received && save('received', received);

  $('room').onclick = task(async () => {
    await encode();
    say('Playing it in a simulated room', false, true);
    const argv = ['channel', 'sound.wav', '-o', 'heard.wav', '--snr', $('snr').value + 'dB', '--drift', '60ppm', '--offset', '0.4s', '--tail', '0.3s',
                  '--seed', String(1 + Math.random() * 9999 | 0)];
    if ($('echo').checked) argv.push('--echo');
    const r = await program(argv, { files: { 'sound.wav': sound }, want: ['heard.wav'] });
    if (r.code !== 0) throw new Error('The simulated room failed. Its output is below.');
    await decode(r.files['heard.wav'], 'What the simulated microphone heard');
  });
  $('wav-button').onclick = () => $('wav').click();
  $('wav').onchange = () => {
    const f = $('wav').files[0];
    $('wav').value = '';
    if (f) task(async () => decode(new Uint8Array(await f.arrayBuffer()), f.name))();
  };

  // The microphone, as raw as the browser will give it: the clean-up meant for
  // speech would tear the signal apart.
  const WORKLET = `registerProcessor('tap', class extends AudioWorkletProcessor {
    process([input]) { if (input[0]) this.port.postMessage(input[0].slice()); return true; } });`;
  async function listen() {
    if (!navigator.mediaDevices) throw new Error('This browser offers no microphone here. It needs an https page.');
    const ac = await context();
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 } });
    } catch (e) {
      throw new Error(e.name === 'NotAllowedError' ? 'The microphone was not allowed.' : 'No microphone could be opened.');
    }
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
    if (!ac.tapped) { await ac.audioWorklet.addModule(url); ac.tapped = true; }
    URL.revokeObjectURL(url);
    const mic = ac.createMediaStreamSource(stream), tap = new AudioWorkletNode(ac, 'tap'), chunks = [];
    let n = 0, peak = 0, shown = 0;
    listening = { stop() {
      if (!listening) return;
      listening = null;
      mic.disconnect(); tap.port.onmessage = null;
      for (const t of stream.getTracks()) t.stop();
      $('mic').textContent = 'Listen with the microphone';
      const x = new Float32Array(n);
      let at = 0;
      for (const c of chunks) { x.set(c, at); at += c.length; }
      if (n < ac.sampleRate / 4) return say('That was too short to hold a message.', true);
      task(() => decode(writeWav(x, ac.sampleRate), 'What the microphone heard'))();
    } };
    tap.port.onmessage = ({ data }) => {
      chunks.push(data);
      n += data.length;
      for (const v of data) peak = Math.max(peak, Math.abs(v));
      if (n - shown > ac.sampleRate / 4) {
        say(`Recording: ${(n / ac.sampleRate).toFixed(0)} s, level ${Math.round(peak * 100)}%${peak > 0.98 ? ', too loud' : ''}. Press Stop once the sound has ended.`);
        shown = n; peak = 0;
      }
      if (n > ac.sampleRate * MAX_LISTEN && listening) listening.stop();
    };
    mic.connect(tap);
    $('mic').textContent = 'Stop and decode';
    say('Recording. Now play the sound on the other device.');
  }
  $('mic').onclick = () => {
    if (listening) return listening.stop();
    if (!busy) listen().catch(e => say(e.message, true));
  };

  // ---- WAV files and pictures ----

  function readWav(b) {
    const v = new DataView(b.buffer, b.byteOffset, b.length);
    let rate = 48000, ch = 1, bits = 16;
    for (let p = 12; p + 8 <= b.length;) {
      const id = String.fromCharCode(...b.subarray(p, p + 4)), n = v.getUint32(p + 4, true);
      if (id === 'fmt ') { ch = v.getUint16(p + 10, true); rate = v.getUint32(p + 12, true); bits = v.getUint16(p + 22, true); }
      if (id === 'data') {
        // Only for the picture, so formats other than 16-bit may stay blank.
        const step = ch * bits / 8, len = Math.floor(Math.min(n, b.length - p - 8) / step), x = new Float32Array(len);
        if (bits === 16) for (let i = 0; i < len; i++) x[i] = v.getInt16(p + 8 + i * step, true) / 32768;
        return { x, rate };
      }
      p += 8 + n + (n & 1);
    }
    return { x: new Float32Array(0), rate };
  }
  function writeWav(x, rate) {
    const b = new Uint8Array(44 + x.length * 2), v = new DataView(b.buffer);
    const text = (p, s) => { for (let i = 0; i < s.length; i++) b[p + i] = s.charCodeAt(i); };
    text(0, 'RIFF'); v.setUint32(4, 36 + x.length * 2, true); text(8, 'WAVEfmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true);
    v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    text(36, 'data'); v.setUint32(40, x.length * 2, true);
    for (let i = 0; i < x.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, x[i])) * 32767, true);
    return b;
  }

  function showSound({ x, rate }, label) {
    $('wave-label').textContent = label;
    const W = 700, H = 256, N = 512, c = $('wave');
    c.width = W; c.height = H;
    const g = c.getContext('2d'), img = g.createImageData(W, H);
    const re = new Float32Array(N), im = new Float32Array(N), db = new Float32Array(W * H);
    let top = -200;
    for (let i = 0; i < W; i++) {
      const at = Math.floor((i + 0.5) / W * x.length) - N / 2;
      for (let k = 0; k < N; k++) { re[k] = (x[at + k] || 0) * (0.5 - 0.5 * Math.cos(2 * Math.PI * k / N)); im[k] = 0; }
      fft(re, im, N);
      for (let y = 0; y < H; y++) {
        const bin = Math.round((H - 1 - y) / H * 24000 / rate * N);
        const v = bin < N / 2 ? 10 * Math.log10(re[bin] ** 2 + im[bin] ** 2 + 1e-9) : -90;
        db[y * W + i] = v;
        if (v > top) top = v;
      }
    }
    for (let i = 0; i < db.length; i++) {
      const t = Math.max(0, 1 + (db[i] - top) / 60);
      img.data[4 * i] = 255 * Math.max(0, t * 2.2 - 1.2); img.data[4 * i + 1] = 235 * t ** 1.4; img.data[4 * i + 2] = 40 + 170 * t; img.data[4 * i + 3] = 255;
    }
    g.putImageData(img, 0, 0);
  }
  function fft(re, im, n) {
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1;
      for (let k = 0; k < half; k++) {
        const c = Math.cos(-2 * Math.PI * k / len), s = Math.sin(-2 * Math.PI * k / len);
        for (let i = k; i < n; i += len) {
          const j = i + half, a = re[j] * c - im[j] * s, b = re[j] * s + im[j] * c;
          re[j] = re[i] - a; im[j] = im[i] - b; re[i] += a; im[i] += b;
        }
      }
    }
  }
  function drawDots(points) {
    const c = $('dots'), g = c.getContext('2d');
    c.width = c.height = 520;
    g.strokeStyle = '#1f3a3b';
    g.lineWidth = 2;
    g.beginPath(); g.moveTo(260, 0); g.lineTo(260, 520); g.moveTo(0, 260); g.lineTo(520, 260); g.stroke();
    g.fillStyle = '#56e0c1';
    g.globalAlpha = Math.max(0.12, Math.min(0.8, 500 / (points.length || 1)));
    for (const [x, y] of points) g.fillRect(260 + x * 150 - 2, 260 - y * 150 - 2, 4, 4);
  }

  const snr = () => {
    const v = +$('snr').value;
    $('snr-label').textContent = v < 0 ? `Noise ${-v} dB louder than the signal` : v ? `Noise ${v} dB below the signal` : 'Noise as loud as the signal';
  };
  $('snr').oninput = snr;
  if (params.get('snr')) $('snr').value = params.get('snr');
  if (params.get('profile')) $('profile').value = params.get('profile');
  snr();
  drawDots([]);
  py.ready.then(() => { setBusy(false); say('Ready.'); $('room').click(); }, e => say('Python could not be started: ' + e.message, true));
})();
