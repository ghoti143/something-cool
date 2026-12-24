/* Score in the browser: score.wasm composes and renders the piece to a WAV
 * file; this page plays it and draws its spectrogram. */
(function () {
  'use strict';
  const { $, wasi, save, quote, params, log } = Shell;
  const jobs = wasi(), out = log($('log'));
  const canvas = $('spectrum'), g = canvas.getContext('2d');
  const audio = new Audio();
  let wav = null, picture = null, busy = false;

  const say = (text, bad = false, work = false) => {
    $('status').textContent = text;
    $('status').className = 'status' + (bad ? ' bad' : '') + (work ? ' busy' : '');
  };
  const mmss = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

  async function compose() {
    if (busy) return;
    busy = true;
    audio.pause();
    $('go').disabled = $('again').disabled = $('play').disabled = $('save').disabled = $('seek').disabled = true;
    const args = ['score', '--seed', $('seed').value || '1', '--style', $('style').value,
                  '--duration', $('duration').value, '--print-score', '-o', 'piece.wav'];
    $('cmd').textContent = quote(args);
    out.clear();
    say('Composing and rendering', false, true);
    try {
      const r = await jobs.run({ wasm: 'score.wasm', args, onOutput: b => out.write(b) });
      if (r.code !== 0) throw new Error('the program stopped with status ' + r.code);
      wav = r.files['piece.wav'];
      $('log').scrollTop = 0;
      if (audio.src) URL.revokeObjectURL(audio.src);
      audio.src = URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }));
      const seconds = (wav.length - 44) / 4 / 48000;
      picture = spectrogram(wav, seconds);
      say(`${mmss(seconds)} of music in ${(r.ms / 1000).toFixed(1)} s. Press play.`);
      $('play').disabled = $('save').disabled = $('seek').disabled = false;
      draw();
    } catch (e) {
      say('Something went wrong: ' + e.message, true);
    }
    busy = false;
    $('go').disabled = $('again').disabled = false;
    document.documentElement.dataset.done = Number(document.documentElement.dataset.done || 0) + 1;
  }

  // ---- the picture: pitch on a musical (logarithmic) scale against time ----

  const N = 4096, LOW = 55, OCTAVES = 7;
  const window_ = Float32Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));
  function fft(re, im) {
    for (let i = 1, j = 0; i < N; i++) {
      let bit = N >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
    }
    for (let len = 2; len <= N; len <<= 1) {
      const a = -2 * Math.PI / len, half = len >> 1;
      for (let k = 0; k < half; k++) {
        const c = Math.cos(a * k), s = Math.sin(a * k);
        for (let i = k; i < N; i += len) {
          const j = i + half, xr = re[j] * c - im[j] * s, xi = re[j] * s + im[j] * c;
          re[j] = re[i] - xr; im[j] = im[i] - xi; re[i] += xr; im[i] += xi;
        }
      }
    }
  }
  const STOPS = [[10, 8, 16], [52, 18, 82], [140, 36, 104], [226, 84, 70], [255, 172, 84], [255, 246, 214]];
  function heat(t) {
    t = Math.max(0, Math.min(0.9999, t)) * (STOPS.length - 1);
    const a = STOPS[t | 0], b = STOPS[(t | 0) + 1], f = t % 1;
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
  }
  function spectrogram(bytes, seconds) {
    const pcm = new Int16Array(bytes.buffer.slice(bytes.byteOffset + 44, bytes.byteOffset + bytes.length - bytes.length % 4));
    const frames = pcm.length / 2, W = 900, H = 300;
    const img = new ImageData(W, H), re = new Float32Array(N), im = new Float32Array(N), power = new Float32Array(N / 2);
    for (let x = 0; x < W; x++) {
      const mid = Math.floor((x + 0.5) / W * frames) - N / 2;
      for (let i = 0; i < N; i++) {
        const k = mid + i;
        re[i] = k >= 0 && k < frames ? (pcm[2 * k] + pcm[2 * k + 1]) / 65536 * window_[i] : 0;
        im[i] = 0;
      }
      fft(re, im);
      for (let i = 0; i < N / 2; i++) power[i] = re[i] * re[i] + im[i] * im[i];
      for (let y = 0; y < H; y++) {
        const f = LOW * 2 ** ((H - 1 - y) / H * OCTAVES), at = f * N / 48000, i = at | 0;
        const p = power[i] + (power[i + 1] - power[i]) * (at - i);
        // Higher notes carry less power; tilt them up so the tune shows.
        const db = 10 * Math.log10(p + 1e-9) + (at / N) * 60;
        const c = heat((db + 22) / 62), o = (y * W + x) * 4;
        img.data[o] = c[0]; img.data[o + 1] = c[1]; img.data[o + 2] = c[2]; img.data[o + 3] = 255;
      }
    }
    const off = document.createElement('canvas');
    off.width = W; off.height = H;
    off.getContext('2d').putImageData(img, 0, 0);
    return Object.assign(off, { seconds });
  }

  function draw() {
    const dpr = Math.min(devicePixelRatio || 1, 2), w = canvas.clientWidth, h = canvas.clientHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = '#0a0810';
    g.fillRect(0, 0, w, h);
    if (!picture) return;
    g.drawImage(picture, 0, 0, w, h);
    g.font = "12px 'Space Grotesk', sans-serif";
    g.textBaseline = 'bottom';
    for (let o = 1; o < OCTAVES; o++) {      // A2, A3, ... where LOW is A1
      const y = h - o * h / OCTAVES;
      g.fillStyle = '#ffffff1c'; g.fillRect(0, y, w, 1);
      g.fillStyle = '#ffffffa0'; g.fillText('A' + (o + 1), 6, y - 2);
    }
    const t = audio.currentTime / picture.seconds, x = t * w;
    g.fillStyle = '#0a081066'; g.fillRect(x, 0, w - x, audio.paused && !audio.currentTime ? 0 : h);
    g.fillStyle = '#fff'; g.fillRect(x - 1, 0, 2, h);
    $('seek').value = t;
    $('clock').textContent = `${mmss(audio.currentTime)} / ${mmss(picture.seconds)}`;
  }
  (function tick() { if (!audio.paused) draw(); requestAnimationFrame(tick); })();

  const seek = f => { if (picture) { audio.currentTime = Math.max(0, Math.min(1, f)) * picture.seconds; draw(); } };
  $('form').onsubmit = e => { e.preventDefault(); compose(); };
  $('again').onclick = () => {
    $('seed').value = Math.floor(Math.random() * 1e6);
    $('style').selectedIndex = Math.floor(Math.random() * 3);
    compose();
  };
  $('play').onclick = () => { if (audio.paused) audio.play().catch(e => say('Could not play: ' + e.message, true)); else audio.pause(); };
  audio.onplay = () => { $('play').textContent = 'Pause'; say('Playing.'); };
  audio.onpause = () => { $('play').textContent = 'Play'; draw(); };
  audio.onseeked = draw;
  $('seek').oninput = () => seek(+$('seek').value);
  canvas.onclick = e => seek(e.offsetX / canvas.clientWidth);
  $('save').onclick = () => wav && save(`score-${$('seed').value}.wav`, wav, 'audio/wav');
  new ResizeObserver(draw).observe(canvas);

  if (params.get('seed')) $('seed').value = params.get('seed');
  if (params.get('style')) $('style').value = params.get('style');
  if (params.get('duration')) $('duration').value = params.get('duration');
  compose();
})();
