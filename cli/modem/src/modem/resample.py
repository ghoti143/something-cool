"""Arbitrary-ratio resampling by windowed-sinc interpolation.

Two jobs need this and neither has a nice rational ratio:
  * a recording made at 44.1 kHz (or 16 kHz, ...) must be brought to the
    modem's 48 kHz grid;
  * clock drift is a ratio like 1.000137, both in the channel simulator
    (to create it) and in the receiver (to undo it once measured).

Every output sample is a weighted sum of the 2*HALF nearest input samples.
The weights come from a table of the Kaiser-windowed sinc at 512 sub-sample
phases, linearly interpolated between neighbouring phases, so numpy does all
the per-sample work with two table lookups and one dot product.
"""
import numpy as np

HALF = 24          # zero crossings each side: ~75 dB stopband, 4.6 kHz transition at 44.1k
PHASES = 512       # table resolution; linear interpolation makes the error negligible
BETA = 8.0


def _table(scale, half):
    """Weights for every (sub-sample phase, tap): shape [PHASES + 1, 2 * half].

    Row p holds the kernel sampled for an output instant that lies p/PHASES
    of the way between two input samples.  `scale` < 1 widens the kernel
    (lower cutoff) for decimation.
    """
    frac = np.arange(PHASES + 1)[:, None] / PHASES
    j = np.arange(-half + 1, half + 1)[None, :]
    t = (frac - j) * scale
    win = np.i0(BETA * np.sqrt(np.clip(1.0 - (t / HALF) ** 2, 0.0, 1.0))) / np.i0(BETA)
    return scale * np.sinc(t) * win


_cache = {}


def resample(x, ratio):
    """Return x resampled so that it has `ratio` times as many samples.

    ratio = fs_out / fs_in.  When shrinking, the kernel is widened so that
    content above the new Nyquist frequency is filtered out, not aliased.
    """
    x = np.asarray(x, dtype=np.float64)
    if ratio <= 0:
        raise ValueError("ratio must be positive")
    if ratio == 1.0 or len(x) == 0:
        return x.copy()
    # Normalised cutoff relative to the input rate. 0.94 leaves room for the
    # transition band when decimating; pure interpolation uses the full band.
    scale = 1.0 if ratio >= 1.0 else ratio * 0.94
    half = int(np.ceil(HALF / scale))       # taps each side, in input samples
    key = (round(scale, 9), half)
    if key not in _cache:
        if len(_cache) > 8:
            _cache.clear()
        _cache[key] = _table(scale, half)
    tab = _cache[key]
    n_out = int(np.floor(len(x) * ratio))
    xp = np.concatenate([np.zeros(half), x, np.zeros(half + 2)])
    out = np.empty(n_out, dtype=np.float64)
    taps = np.arange(2 * half)[None, :]
    # Work in chunks small enough that the [chunk, taps] temporaries stay in
    # the CPU cache; each chunk is two table lookups and one dot product.
    chunk = max(1024, (1 << 17) // (2 * half))
    for s in range(0, n_out, chunk):
        pos = np.arange(s, min(n_out, s + chunk)) / ratio
        i0 = np.floor(pos).astype(np.int64)
        u = (pos - i0) * PHASES
        ui = np.minimum(u.astype(np.int64), PHASES - 1)
        uf = (u - ui)[:, None]
        w = tab[ui] * (1.0 - uf) + tab[ui + 1] * uf
        # xp is offset so that xp[i0 + 1 + k] is input sample i0 - half + 1 + k
        out[s:s + len(pos)] = np.einsum("ij,ij->i", w, xp[i0[:, None] + 1 + taps])
    return out
