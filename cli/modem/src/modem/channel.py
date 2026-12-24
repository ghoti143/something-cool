"""Channel simulator: what a speaker, a room, a microphone and a second
sound card do to a signal, in software.

There is no loudspeaker or microphone on the machine this was built on, so
this module is the only "air" the modem has ever been through.  Each effect
is an honest, simple model of one real impairment; it is not a model of any
particular room or device.

Order of effects (the order they happen physically):
  silence before/after -> room echo -> clock drift -> sample-rate change
  -> additive white noise -> slow fading -> gain -> clipping
"""
import numpy as np

from .resample import resample


def room_impulse(fs, rt60=0.3, drr_db=10.0, seed=1):
    """A synthetic room: direct sound, six early reflections, a diffuse tail.

    rt60   seconds for the reverberation to decay by 60 dB
    drr_db direct-to-reverberant energy ratio; smaller = more echoey
           (about 10 dB is a laptop at arm's length in a furnished room,
           0 dB is across a bare room)
    """
    rng = np.random.default_rng(seed)
    n = int(fs * min(rt60 * 1.2, 2.0)) + 1
    h = np.zeros(n)
    t = np.arange(n) / fs
    # diffuse tail: noise with an exponential envelope, starting after 12 ms
    env = 10.0 ** (-3.0 * t / rt60)
    tail = rng.standard_normal(n) * env
    tail[t < 0.012] = 0.0
    # early reflections: discrete, sparse, getting weaker
    early = np.zeros(n)
    delays = np.sort(rng.uniform(0.0015, 0.020, 6))
    for i, dly in enumerate(delays):
        early[min(n - 1, int(dly * fs))] += rng.choice([-1.0, 1.0]) * 0.8 ** i
    # split the reverberant energy evenly between the two parts
    early *= np.sqrt(0.5 / np.sum(early ** 2))
    tail *= np.sqrt(0.5 / np.sum(tail ** 2))
    h = early + tail
    h[0] = 0.0
    h *= 10.0 ** (-drr_db / 20.0) / np.sqrt(np.sum(h ** 2))
    h[0] = 1.0
    return h


def _fftconvolve(x, h):
    n = len(x) + len(h) - 1
    size = 1 << int(np.ceil(np.log2(n)))
    return np.fft.irfft(np.fft.rfft(x, size) * np.fft.rfft(h, size), size)[:n]


def active_power(x):
    """Mean power over the part of x that is not digital silence."""
    nz = np.nonzero(np.abs(x) > 1e-4 * (np.max(np.abs(x)) + 1e-30))[0]
    if len(nz) == 0:
        return 0.0
    return float(np.mean(x[nz[0]:nz[-1] + 1] ** 2))


def simulate(x, fs, *, snr_db=None, echo=False, rt60=0.3, drr_db=10.0, drift_ppm=0.0,
             offset_s=0.0, tail_s=0.0, gain=1.0, clip=None, out_rate=None, fade=0.0,
             seed=1):
    """Pass samples `x` (rate `fs`) through the simulated channel.

    snr_db     wideband SNR: signal power (over the non-silent part) divided
               by white-noise power over the whole 0..fs/2 band of the output
    echo       convolve with room_impulse(rt60, drr_db)
    drift_ppm  the "recorder's" clock runs this many parts per million fast
    offset_s   seconds of (noisy) silence added before; tail_s after
    gain       constant volume factor
    fade       0..1 depth of a slow 0.7 Hz volume wobble
    clip       hard-limit at this fraction of the signal's peak (0.5 = cut
               everything above half the peak)
    out_rate   sample rate of the result (e.g. 44100)
    Returns (y, rate).  The result is deterministic for a given seed.
    """
    rng = np.random.default_rng(seed)
    y = np.asarray(x, dtype=np.float64)
    rate = fs
    if offset_s or tail_s:
        y = np.concatenate([np.zeros(int(offset_s * rate)), y, np.zeros(int(tail_s * rate))])
    if echo:
        y = _fftconvolve(y, room_impulse(rate, rt60, drr_db, seed))
    if drift_ppm:
        y = resample(y, 1.0 + drift_ppm * 1e-6)
    if out_rate and out_rate != rate:
        y = resample(y, out_rate / rate)
        rate = out_rate
    peak = float(np.max(np.abs(y))) if len(y) else 0.0
    if snr_db is not None:
        p = active_power(y)
        y = y + rng.standard_normal(len(y)) * np.sqrt(p / 10.0 ** (snr_db / 10.0))
    if fade:
        t = np.arange(len(y)) / rate
        y = y * (1.0 - fade * (0.5 + 0.5 * np.sin(2 * np.pi * 0.7 * t + 1.0)))
    if clip is not None:
        y = np.clip(y, -clip * peak, clip * peak)
    y = y * gain
    return y, rate


def fit_to_wav(y):
    """Scale down, if needed, so nothing saturates by accident when written
    as 16-bit PCM (deliberate clipping is done by simulate(clip=...))."""
    peak = float(np.max(np.abs(y))) if len(y) else 0.0
    return y * (0.98 / peak) if peak > 0.98 else y
