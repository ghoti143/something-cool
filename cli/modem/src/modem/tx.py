"""Transmitter: bytes -> audio samples."""
import numpy as np

from . import params as P
from .frame import Header, Layout, checksum, encode_payload, header_bits

# Gray-coded amplitude levels for one axis of 16-QAM: neighbouring levels
# differ in one bit, so the commonest mistake (one level off) costs one bit.
_QAM_LEVELS = np.array([-3.0, -1.0, 3.0, 1.0]) / np.sqrt(10.0)   # index = 2*b0 + b1


def map_bits(bits, bpc):
    """Bits -> unit-average-power constellation points, `bpc` bits per carrier."""
    b = np.asarray(bits).reshape(-1, bpc)
    if bpc == 1:
        return (1.0 - 2.0 * b[:, 0]).astype(np.complex128)
    if bpc == 2:
        return ((1.0 - 2.0 * b[:, 0]) + 1j * (1.0 - 2.0 * b[:, 1])) / np.sqrt(2.0)
    if bpc == 4:
        return _QAM_LEVELS[2 * b[:, 0] + b[:, 1]] + 1j * _QAM_LEVELS[2 * b[:, 2] + b[:, 3]]
    raise ValueError("unsupported bits per carrier")


def _axis_bits(v):
    """Hard decision for one 16-QAM axis -> two bit columns."""
    s = v * np.sqrt(10.0)
    # levels: -3 -> 00, -1 -> 01, +1 -> 11, +3 -> 10
    b0 = (s > 0).astype(np.uint8)
    b1 = (np.abs(s) < 2).astype(np.uint8)
    return b0, b1


def unmap(z, bpc):
    """Nearest-point decision. Returns (bits, the decided constellation points)."""
    if bpc == 1:
        bits = (z.real < 0).astype(np.uint8)
    elif bpc == 2:
        bits = np.stack([z.real < 0, z.imag < 0], axis=1).astype(np.uint8).reshape(-1)
    elif bpc == 4:
        r0, r1 = _axis_bits(z.real)
        i0, i1 = _axis_bits(z.imag)
        bits = np.stack([r0, r1, i0, i1], axis=1).reshape(-1)
    else:
        raise ValueError("unsupported bits per carrier")
    return bits, map_bits(bits, bpc)


def ofdm_symbol(band, carriers):
    """One time-domain symbol (with cyclic prefix) from per-carrier values."""
    spec = np.zeros(P.NFFT // 2 + 1, dtype=np.complex128)
    spec[band.bins] = carriers
    body = np.fft.irfft(spec, P.NFFT)
    return np.concatenate([body[-P.CP:], body])


def place(band, n, values, rep=1):
    """Lay one symbol's values onto its data carriers.

    With rep=2 the values fill the lower half of the carriers and are
    repeated on the upper half, so each one travels on two frequencies about
    2.2 kHz apart: an echo rarely cancels both.  Then the whole assignment
    is rotated by a per-symbol amount (see params.carrier_shift).
    """
    return np.roll(np.tile(values, rep) * P.copy_mask(band, rep), P.carrier_shift(band, n))


def unplace(band, n, per_carrier, rep=1):
    """Inverse of place() up to the repetition: carrier order -> value order
    (still `rep` copies end to end, signs restored)."""
    return np.roll(per_carrier, -P.carrier_shift(band, n)) * P.copy_mask(band, rep)


def build_symbols(band, sched, hbits, dbits, bpc, rep):
    """Carrier values for every symbol in the schedule: [n_syms, n_carriers]."""
    train = P.train_seq(band)
    out = np.zeros((len(sched), len(band.bins)), dtype=np.complex128)
    hi = di = 0
    nd = band.n_data
    step = nd * bpc // rep
    for n, kind in enumerate(sched):
        if kind == "T":
            out[n] = train
            continue
        out[n, band.pilot_idx] = P.pilot_seq(band, n)
        if kind == "H":
            out[n, band.data_idx] = place(band, n, map_bits(hbits[hi:hi + nd], 1))
            hi += nd
        else:
            out[n, band.data_idx] = place(band, n, map_bits(dbits[di:di + step], bpc), rep)
            di += step
    return out


def modulate(data, profile="normal", band="audible", lead=0.25, tail=0.25, level=0.8):
    """Turn `data` (bytes) into a float waveform at 48 kHz.

    Returns (samples, info dict).  The same input always gives the same
    samples: nothing here is random.
    """
    prof = P.PROFILES[profile] if isinstance(profile, str) else profile
    bnd = P.BANDS[band] if isinstance(band, str) else band
    data = bytes(data)
    if len(data) > P.MAX_PAYLOAD:
        raise ValueError(f"payload too large ({len(data)} bytes; limit {P.MAX_PAYLOAD})")
    lay = Layout(prof, bnd, len(data))
    hdr = Header(prof, bnd, len(data), checksum(data))
    dbits = encode_payload(data, lay)
    carriers = build_symbols(bnd, lay.sched, header_bits(hdr), dbits, prof.bits, prof.rep)

    body = np.concatenate([ofdm_symbol(bnd, c) for c in carriers])
    rms = np.sqrt(np.mean(body ** 2))
    # OFDM has rare tall peaks (the sum of 192 sinusoids). Clipping them at
    # 3.2 sigma changes ~0.1% of samples but lets the whole signal be played
    # about 3 dB louder for the same peak level, which is worth far more
    # than the faint distortion costs.
    body = np.clip(body, -3.2 * rms, 3.2 * rms)
    body *= level / (3.2 * rms)
    # Constant-envelope chirps can afford to be louder than the data's RMS.
    amp = 0.6 * level
    pre = amp * P.chirp(bnd, True).real
    post = amp * P.chirp(bnd, False).real
    z = np.zeros
    x = np.concatenate([z(int(lead * P.FS)), pre, z(P.GUARD), body, z(P.GUARD), post,
                        z(int(tail * P.FS))])
    info = {
        "profile": prof.name, "band": bnd.name, "bytes": len(data),
        "codewords": lay.ncw, "codeword_len": lay.n, "symbols": lay.n_syms,
        "data_symbols": lay.n_data_syms, "seconds": lay.seconds,
        "net_bps": 8 * len(data) / lay.seconds if len(data) else 0.0,
        "coded_bits": dbits, "layout": lay,
    }
    return x, info


def nominal_bps(profile, band="audible"):
    """Long-file net bit rate: user bits per second of signal, counting the
    cyclic prefix, pilots, periodic training and RS parity as overhead."""
    prof = P.PROFILES[profile] if isinstance(profile, str) else profile
    bnd = P.BANDS[band] if isinstance(band, str) else band
    sym_rate = P.FS / P.LSYM * P.TRAIN_EVERY / (P.TRAIN_EVERY + 1)
    return sym_rate * bnd.n_data * prof.bits / prof.rep * prof.k / 255.0
