"""Receiver: a recording -> the exact bytes, or a clear refusal.

Stages, each answering one question about an unknown recording:
  1. where is it?        matched filter for the opening chirp
  2. what is it?         two training symbols give the channel; the BPSK
                         header gives profile, length and CRC
  3. how fast is the     the closing chirp should be a known distance after
     other clock?        the opening one; the difference is clock drift,
                         which is removed by resampling
  4. what does it say?   per-symbol tracking of timing and gain from pilots,
                         then decisions, then decision-directed refinement
  5. is it right?        de-interleave, Reed-Solomon, CRC-32
"""
import numpy as np

from . import params as P
from .frame import (HeaderError, Layout, checksum, decode_payload, header_bits,
                    parse_header_soft)
from .resample import resample
from .tx import map_bits, place, unmap, unplace


class ReceiveError(Exception):
    """Nothing trustworthy could be recovered. `.stats` holds what was learned."""

    def __init__(self, msg, stats=None):
        super().__init__(msg)
        self.stats = stats or {}


class Result:
    def __init__(self, data, stats):
        self.data = data
        self.stats = stats


# ------------------------------------------------------------------ sync
_BLOCK = 1 << 16
_tmpl_cache = {}


def _template(band, up):
    """The chirp, its energy, and its FFT (conjugated, real and imaginary
    parts separately) ready for block-wise correlation."""
    key = (band.name, up)
    if key not in _tmpl_cache:
        c = P.chirp(band, up)
        _tmpl_cache[key] = (np.conj(np.fft.rfft(c.real, _BLOCK)),
                            np.conj(np.fft.rfft(c.imag, _BLOCK)),
                            float(np.sum(c.real ** 2)))
    return _tmpl_cache[key]


def _correlate(x, band, up=True):
    """|sum x[t+i] conj(chirp[i])| for every t, normalised to 0..1.

    1.0 means "this stretch of the recording is exactly the chirp, scaled";
    the normalisation by local energy makes the score independent of volume.
    Done with FFTs over overlapping 64k blocks: the cost grows linearly with
    the recording and each block fits in the CPU cache.
    """
    n = len(x)
    L = P.CHIRP_LEN
    if n < L:
        return np.zeros(0)
    Tr, Ti, energy = _template(band, up)
    nout = n - L + 1
    step = _BLOCK - L + 1
    mag = np.empty(nout)
    for s in range(0, nout, step):
        X = np.fft.rfft(x[s:s + _BLOCK], _BLOCK)
        m = min(step, nout - s)
        mag[s:s + m] = np.hypot(np.fft.irfft(X * Tr, _BLOCK)[:m], np.fft.irfft(X * Ti, _BLOCK)[:m])
    cs = np.concatenate([[0.0], np.cumsum(x * x)])
    e = cs[L:] - cs[:-L]
    # floor the local energy so digital silence does not divide by ~zero
    e = np.maximum(e, 1e-4 * e.max() + 1e-30)
    return mag / np.sqrt(e * energy)


def _first_path(m, peak):
    """Step back from the strongest arrival to the earliest strong one.

    In a room the loudest copy of the chirp can be a reflection; the direct
    sound comes first.  Timing from the earliest path keeps all the echo on
    the late side, where the cyclic prefix absorbs it.
    """
    lo = max(0, peak - P.CP)
    seg = m[lo:peak + 1]
    above = np.nonzero(seg >= 0.5 * m[peak])[0]
    i = lo + int(above[0])
    while i + 1 < len(m) and m[i + 1] > m[i]:
        i += 1
    return i


def find_preambles(x, band, max_candidates=4):
    """Candidate start positions of the opening chirp, best first: [(pos, score)]."""
    m = _correlate(x, band, True)
    if len(m) == 0:
        return []
    out = []
    work = m.copy()
    for _ in range(max_candidates):
        p = int(np.argmax(work))
        if work[p] < P.SYNC_THRESHOLD:
            break
        out.append((_first_path(m, p), float(m[p])))
        work[max(0, p - P.CHIRP_LEN):p + P.CHIRP_LEN] = 0.0
    return out


def _find_postamble(x, band, expected, slack):
    """Sub-sample position of the closing chirp near `expected`, or None."""
    lo = max(0, int(expected - slack))
    hi = min(len(x), int(expected + slack) + P.CHIRP_LEN)
    if hi - lo < P.CHIRP_LEN + 8:
        return None
    m = _correlate(x[lo:hi], band, False)
    p = int(np.argmax(m))
    if m[p] < P.SYNC_THRESHOLD:
        return None
    p = _first_path(m, p)
    frac = 0.0
    if 0 < p < len(m) - 1:
        a, b, c = m[p - 1], m[p], m[p + 1]
        den = a - 2 * b + c
        if den < 0:
            frac = 0.5 * (a - c) / den
    return lo + p + frac, float(m[p])


# ----------------------------------------------------------------- demod
class Demod:
    """Symbol-by-symbol OFDM demodulator with timing and channel tracking."""

    def __init__(self, x, s0, band):
        self.x = x
        self.s0 = s0                      # sample where symbol 0's prefix starts
        self.band = band
        self.k = band.bins.astype(np.float64)
        self.train = P.train_seq(band)
        self.G = None                     # channel estimate per carrier
        self.nobs = 0                     # symbols folded into G so far
        self.tau = 0.0                    # tracked timing error, samples (late > 0)
        self.rate = 0.0                   # its change per symbol
        self.d = 0                        # whole-sample window shift applied
        self.err_pow = 0.0                # for the SNR estimate
        self.sig_pow = 0.0
        self.points = []                  # equalised data-carrier values, for display
        self.tau_log = []

    def _fft(self, n, undo):
        start = self.s0 + n * P.LSYM + P.CP - P.BACKOFF + self.d
        seg = self.x[max(0, start):max(0, start + P.NFFT)]
        if len(seg) < P.NFFT:
            seg = np.concatenate([seg, np.zeros(P.NFFT - len(seg))])
        Y = np.fft.rfft(seg)[self.band.bins]
        # A window that starts t samples late multiplies carrier k by
        # exp(+2j pi k t / N); a signal that arrives t samples late, by the
        # conjugate.  `undo` removes our own shift and the predicted lateness.
        return Y * np.exp(2j * np.pi * self.k * (undo - self.d) / P.NFFT)

    def _ramp(self, t):
        return np.exp(2j * np.pi * self.k * t / P.NFFT)

    def _fit_delay(self, R, w):
        """Residual delay (samples) from the phase slope of R across carriers."""
        th = np.angle(R)
        kc = self.k - np.sum(w * self.k) / np.sum(w)
        den = np.sum(w * kc * kc)
        if not den > 0:
            return 0.0
        return -(np.sum(w * kc * th) / den) * P.NFFT / (2 * np.pi)

    def _update_G(self, Yg, D, strong=False):
        """Blend a new observation Yg ~ G*D into the channel estimate.

        A plain running mean for the first few symbols (best possible when
        every observation is equally noisy), then exponential forgetting so
        slow changes are followed.
        """
        self.nobs += 1
        a = max(1.0 / self.nobs, 0.25 if strong else 1.0 / 16.0)
        self.G = self.G + a * np.conj(D) * (Yg - self.G * D)

    def _advance(self, delta, trust):
        pred = self.tau + self.rate
        if abs(delta) > 6.0:
            delta = 0.0                   # a wild estimate: coast on the prediction
        self.tau = pred + trust * delta
        self.rate += 0.08 * trust * delta
        self.tau_log.append(self.tau)
        # Slide the FFT window in whole samples to follow the drift; never
        # more than 2 per symbol, so one bad estimate cannot throw it off.
        self.d += int(np.clip(np.round(self.tau) - self.d, -2, 2))

    def start(self, n_train):
        """Initial channel estimate from the opening training symbols.

        The symbols are identical, so the only thing that can differ between
        one and the next is a time slip from clock drift.  Measure that slip
        first (it also seeds the tracking loop), line the symbols up, then
        average them.
        """
        Ys = [self._fft(n, 0.0) for n in range(n_train)]
        if min(float(np.min(np.abs(Y))) for Y in Ys) == 0.0:
            raise HeaderError("no signal where the training symbols should be")
        rate = 0.0
        if n_train > 1:
            R = sum(Ys[i + 1] * np.conj(Ys[i]) for i in range(n_train - 1))
            # coarse: phase step across 16 carriers (unambiguous to +-64 samples)
            step = 16
            rate = -np.angle(np.sum(R[step:] * np.conj(R[:-step]))) * P.NFFT / (2 * np.pi * step)
            # fine: least-squares line through what is left
            R = R * self._ramp(rate)
            rate += self._fit_delay(R * np.conj(np.sum(R)), np.abs(R))
        Y = np.mean([Ys[i] * self._ramp(i * rate) for i in range(n_train)], axis=0)
        self.G = Y * self.train          # train is +-1, so multiply == divide
        self.nobs = n_train
        self.rate = rate
        self.tau = (n_train - 1) * rate
        self.d = int(np.round(self.tau))

    def known(self, n, D, strong=True):
        """Symbol n whose every carrier value D is known (training, or a
        header that has already been decoded): pure measurement, no guessing."""
        pred = self.tau + self.rate
        Y = self._fft(n, pred)
        R = Y * np.conj(self.G * D)
        w = np.abs(self.G) ** 2
        delta = self._fit_delay(R * np.conj(np.sum(R)), w)
        Y = Y * self._ramp(delta)
        c = np.sum(Y * np.conj(self.G * D)) / np.sum(w)
        self._update_G(Y / c, D, strong=strong)
        self._advance(delta, 0.7)

    def training(self, n):
        self.known(n, self.train)

    def _decide(self, n, Z, w, bpc, rep):
        """Hard decisions for symbol n's data carriers.

        Returns (bits, per-bit reliability, decided value on every data
        carrier).  With rep > 1 the copies of each value are added, each
        weighted by its carrier's strength, before deciding.
        """
        b = self.band
        z = unplace(b, n, Z[b.data_idx], rep)
        wv = unplace(b, n, w[b.data_idx])
        if rep > 1:
            zz = z.reshape(rep, -1)
            ww = wv.reshape(rep, -1)
            wv = ww.sum(axis=0)
            z = (zz * ww).sum(axis=0) / np.maximum(wv, 1e-300)
        bits, dec = unmap(z, bpc)
        self.last = (z, wv)
        return bits, bit_reliability(z, wv, bpc), place(b, n, dec, rep)

    def data(self, n, bpc, rep=1, keep_points=False):
        """Demodulate symbol n. Returns (hard bits, per-bit reliability)."""
        b = self.band
        pred = self.tau + self.rate
        Y = self._fft(n, pred)
        G = self.G
        w = np.abs(G) ** 2
        # --- pass 1: pilots only -------------------------------------------
        pil = P.pilot_seq(b, n)
        Pk = Y[b.pilot_idx] * np.conj(G[b.pilot_idx] * pil)
        adj = np.sum(Pk[1:] * np.conj(Pk[:-1]))
        d1 = -np.angle(adj) * P.NFFT / (2 * np.pi * P.PILOT_EVERY)
        if abs(d1) > 6.0:
            d1 = 0.0
        Y = Y * self._ramp(d1)
        c = np.sum(Y[b.pilot_idx] * np.conj(G[b.pilot_idx] * pil)) / np.sum(w[b.pilot_idx])
        if c == 0:
            c = 1.0
        Z = Y / (c * G)
        D = np.empty(len(b.bins), dtype=np.complex128)
        D[b.pilot_idx] = pil
        _, _, D[b.data_idx] = self._decide(n, Z, w, bpc, rep)
        # --- pass 2: every carrier, using the decisions as if known --------
        wd = w * np.abs(D) ** 2
        d2 = self._fit_delay(Z * np.conj(D), wd)
        if abs(d2) > 3.0:
            d2 = 0.0
        Y = Y * self._ramp(d2)
        c2 = np.sum(Y * np.conj(G * D)) / np.sum(wd)
        if c2 != 0:
            c = c2
        Z = Y / (c * G)
        bits, rel, D[b.data_idx] = self._decide(n, Z, w * abs(c) ** 2, bpc, rep)
        # --- bookkeeping -----------------------------------------------------
        err = Z - D
        self.err_pow += float(np.sum(w * np.abs(err) ** 2))
        self.sig_pow += float(np.sum(w * np.abs(D) ** 2))
        if keep_points:
            self.points.append(self.last[0].copy())
        self._update_G(Y / c, D)
        self._advance(d1 + d2, 0.5)
        return bits, rel

    @property
    def snr_db(self):
        """Signal-to-(noise+distortion) inside the band, as the decoder saw it."""
        if self.err_pow <= 0 or self.sig_pow <= 0:
            return float("inf")
        return 10 * np.log10(self.sig_pow / self.err_pow)


def bit_reliability(z, w, bpc):
    """Distance of each hard decision from its nearest decision boundary,
    scaled by how strongly that carrier was received.  One value per bit, in
    the same order as unmap() emits bits."""
    if bpc == 1:
        r = np.abs(z.real)[:, None]
    elif bpc == 2:
        r = np.stack([np.abs(z.real), np.abs(z.imag)], axis=1)
    else:
        s = np.sqrt(10.0)
        re, im = np.abs(z.real) * s, np.abs(z.imag) * s
        r = np.stack([re, np.abs(re - 2), im, np.abs(im - 2)], axis=1)
    return (r * w[:, None]).reshape(-1)


def _demod_header(x, pos, band):
    """Read the header after the chirp at `pos`.

    Returns a demodulator that has *re-learned* the channel using the header
    symbols as extra training: once the header is decoded its exact carrier
    values are known, which more than doubles the data behind the first estimate.
    """
    s0 = pos + P.CHIRP_LEN + P.GUARD
    first = P.N_TRAIN_START
    dm = Demod(x, s0, band)
    dm.start(first)
    soft = []
    for i in range(band.header_syms):
        dm.data(first + i, 1)
        z, w = dm.last
        soft.append(z.real * w)
    hdr, nerr = parse_header_soft(np.concatenate(soft))
    if hdr.band is not band:
        raise HeaderError("header names a different band")
    hb = header_bits(hdr)
    dm = Demod(x, s0, band)
    dm.start(first)
    D = np.empty(len(band.bins), dtype=np.complex128)
    for i in range(band.header_syms):
        D[band.pilot_idx] = P.pilot_seq(band, first + i)
        D[band.data_idx] = place(band, first + i,
                                 map_bits(hb[i * band.n_data:(i + 1) * band.n_data], 1))
        dm.known(first + i, D, strong=False)
    return dm, hdr, nerr


def demodulate(x, fs=P.FS, want_points=False):
    """Recover the payload from samples `x` at rate `fs`.

    Returns a Result with .data (bytes) and .stats, or raises ReceiveError.
    """
    x = np.asarray(x, dtype=np.float64)
    stats = {"input_rate": fs, "resampled": fs != P.FS}
    if len(x) == 0:
        raise ReceiveError("the recording is empty", stats)
    if fs != P.FS:
        x = resample(x, P.FS / fs)
    x = x - np.mean(x)
    if not np.any(x):
        raise ReceiveError("the recording is silent", stats)

    # 1+2. find a chirp whose header decodes, trying both bands
    cands = []
    for band in P.BANDS.values():
        if band.f_hi > 0.47 * fs:
            continue                      # that band cannot exist at this sample rate
        cands += [(score, pos, band) for pos, score in find_preambles(x, band)]
    cands.sort(key=lambda c: -c[0])
    if not cands:
        raise ReceiveError("no modem signal found (no sync chirp in the recording)", stats)
    stats["sync_score"] = cands[0][0]
    last = "header not decodable"
    for score, pos, band in cands[:6]:
        try:
            dm, hdr, hdr_err = _demod_header(x, pos, band)
        except HeaderError as e:
            last = str(e)
            continue
        return _finish(x, pos, band, dm, hdr, hdr_err, score, stats, want_points)
    raise ReceiveError(f"no decodable signal: {len(cands[:6])} possible sync chirp(s), none "
                       f"followed by a readable header ({last})", stats)


def _finish(x, pos, band, dm, hdr, hdr_err, score, stats, want_points, redo=True):
    lay = Layout(hdr.profile, band, hdr.length)
    stats.setdefault("start_sample", pos)   # position in the 48 kHz recording
    stats.update(profile=hdr.profile.name, band=band.name, length=hdr.length,
                 sync_score=score, header_fixed=hdr_err,
                 symbols=lay.n_syms, seconds=lay.seconds, codewords=lay.ncw)
    s0 = pos + P.CHIRP_LEN + P.GUARD

    # 3. clock drift from the distance between the two chirps
    nominal = P.CHIRP_LEN + 2 * P.GUARD + lay.n_syms * P.LSYM
    found = _find_postamble(x, band, pos + nominal, slack=64 + 0.004 * nominal)
    stats.setdefault("drift_ppm", 0.0)
    stats["end_chirp"] = found is not None
    if found is not None and redo:
        off = found[0] - (pos + nominal)
        if abs(off) > 3.0:
            # The two clocks disagree: the chirps are `off` samples further
            # apart than they were sent.  A stretched chirp also correlates
            # slightly early or late (a sweep cannot tell a pitch change from
            # a time shift), in opposite directions for the up and the down
            # sweep; `skew` is that known bias, removed here.
            skew = (band.f_lo + band.f_hi) * P.CHIRP_LEN / (band.f_hi - band.f_lo)
            eps = off / (nominal - skew)
            ratio = 1.0 / (1.0 + eps)
            stats["drift_ppm"] = eps * 1e6
            lo = max(0, pos - P.FS // 10)
            hi = min(len(x), int(pos + (nominal + off)) + P.CHIRP_LEN + P.FS // 10)
            x2 = resample(x[lo:hi], ratio)
            for p2, sc2 in find_preambles(x2, band, 2):
                try:
                    dm2, hdr2, he2 = _demod_header(x2, p2, band)
                except HeaderError:
                    continue
                return _finish(x2, p2, band, dm2, hdr2, he2, sc2, stats, want_points, redo=False)
            # fall through and try without the correction

    # 4. demodulate every symbol
    if s0 + lay.n_syms * P.LSYM > len(x) + P.LSYM:
        stats["truncated"] = True
    chunks, rels = [], []
    bpc = hdr.profile.bits
    for n in range(P.N_TRAIN_START + band.header_syms, lay.n_syms):
        if lay.sched[n] == "T":
            dm.training(n)
        else:
            b, r = dm.data(n, bpc, hdr.profile.rep, want_points)
            chunks.append(b)
            rels.append(r)
    bits = np.concatenate(chunks) if chunks else np.zeros(0, dtype=np.uint8)
    rel = np.concatenate(rels) if rels else np.zeros(0)
    stats["snr_est_db"] = dm.snr_db
    stats["residual_drift_ppm"] = dm.rate / P.LSYM * 1e6
    stats["timing_end"] = dm.tau

    # 5. error correction and the final verdict
    data, nerr, rx_cw, fixed_cw = decode_payload(bits, lay, rel)
    bad = int(np.sum(nerr < 0))
    good = nerr >= 0
    stats["codewords_failed"] = bad
    stats["bytes_fixed"] = int(np.sum(nerr[good]))
    stats["worst_codeword"] = int(nerr[good].max()) if good.any() else -1
    stats["fec_limit"] = hdr.profile.nsym // 2
    if good.any():
        flipped = np.unpackbits(rx_cw[good] ^ fixed_cw[good]).sum()
        stats["bits_fixed"] = int(flipped)
        stats["bytes_fixed"] = int(np.count_nonzero(rx_cw[good] != fixed_cw[good]))
        stats["raw_ber"] = float(flipped) / (8 * rx_cw[good].size)
    else:
        stats["bits_fixed"] = 0
        stats["raw_ber"] = float("nan")
    stats["coded_bits_rx"] = bits
    if want_points:
        stats["points"] = np.concatenate(dm.points) if dm.points else np.zeros(0, complex)
    if bad:
        raise ReceiveError(
            f"signal found ({hdr.profile.name}, {hdr.length} bytes) but {bad} of {lay.ncw} "
            "Reed-Solomon blocks had more errors than can be corrected"
            + (" (the recording ends before the signal does)" if stats.get("truncated") else ""),
            stats)
    if checksum(data) != hdr.crc:
        raise ReceiveError("decoded data fails its CRC-32 check; refusing to return it", stats)
    stats["net_bps"] = 8 * hdr.length / lay.seconds
    return Result(data, stats)
