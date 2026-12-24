"""Every number that defines the signal on the wire, in one place.

Design choice: OFDM (many slow carriers in parallel) rather than FSK.
A room is an echo chamber: sound arrives again a few milliseconds later,
which smears fast symbols into each other.  OFDM sidesteps this by sending
long symbols (42.7 ms) on 192 carriers at once and prefixing each with a
copy of its own tail (the cyclic prefix, 10.7 ms).  Any echo shorter than
the prefix just multiplies each carrier by one complex number, which pilots
and training symbols measure and divide out.  FSK would need one tone at a
time, giving a few hundred bit/s in the same band; OFDM gives kilobits.
"""
import numpy as np

FS = 48000            # internal sample rate; other rates are resampled to it
NFFT = 2048           # carrier spacing 48000/2048 = 23.4375 Hz
CP = 512              # cyclic prefix: 10.67 ms of echo absorbed for free
LSYM = NFFT + CP      # 2560 samples = 53.33 ms per OFDM symbol
BACKOFF = 64          # FFT window starts this many samples early (inside the
                      # prefix) so a slightly-late sync or a pre-echo is harmless
CHIRP_LEN = 9600      # 0.2 s sweep; time-bandwidth product ~900 => ~29 dB sync gain
GUARD = 1024          # silence after/before the chirps so their echo tail has
                      # died down before the first training symbol
PILOT_EVERY = 8       # one known pilot per 8 carriers
TRAIN_EVERY = 24      # a full known symbol after every 24 data symbols
N_TRAIN_START = 4     # averaged: the first channel estimate is 6 dB cleaner than one symbol
CARRIER_STEP = 61     # per-symbol rotation of the bit-to-carrier assignment (see tx.place)

MAGIC = 0xA5
VERSION = 1
MAX_PAYLOAD = 16 * 1024 * 1024
HEADER_DATA = 12      # bytes: magic, flags, length(4), crc32(4), crc16(2)
HEADER_CODED = 21     # RS(21,12): corrects 4 wrong bytes out of 21 ...
HEADER_REP = 6        # ... and every header bit is sent 6 times on different
                      # carriers and added up before deciding (+7.8 dB), so the
                      # header survives anything the payload can survive
SYNC_THRESHOLD = 0.06


class Band:
    """A contiguous block of carriers."""

    def __init__(self, name, code, lo_bin, n_carriers):
        self.name = name
        self.code = code
        self.bins = np.arange(lo_bin, lo_bin + n_carriers)
        idx = np.arange(n_carriers)
        self.pilot_idx = idx[idx % PILOT_EVERY == PILOT_EVERY // 2]
        self.data_idx = idx[idx % PILOT_EVERY != PILOT_EVERY // 2]
        self.n_data = len(self.data_idx)
        self.f_lo = lo_bin * FS / NFFT
        self.f_hi = (lo_bin + n_carriers - 1) * FS / NFFT
        # header is always BPSK, so it needs this many symbols
        self.header_syms = -(-HEADER_CODED * 8 * HEADER_REP // self.n_data)


BANDS = {
    # 1.0 - 5.5 kHz: where small speakers are loud and microphones are flat.
    "audible": Band("audible", 0, 43, 192),
    # 17.2 - 19.4 kHz: inaudible to most adults; many laptop speakers still
    # reach it but weakly. Half the carriers, so half the speed.
    "quiet": Band("quiet", 1, 734, 96),
}
BAND_BY_CODE = {b.code: b for b in BANDS.values()}


class Profile:
    def __init__(self, name, code, bits, rep, nsym, blurb):
        self.name = name
        self.code = code
        self.bits = bits          # bits per carrier: 1 BPSK, 2 QPSK, 4 16-QAM
        self.rep = rep            # each value is sent on `rep` carriers half a band apart
        self.nsym = nsym          # Reed-Solomon parity bytes per 255-byte codeword
        self.k = 255 - nsym
        self.blurb = blurb

    @property
    def modulation(self):
        return {1: "BPSK", 2: "QPSK", 4: "16-QAM"}[self.bits] + (" x2" if self.rep > 1 else "")


PROFILES = {
    "robust": Profile("robust", 0, 1, 2, 128,
                      "BPSK sent twice 2.2 kHz apart, RS(255,127): fixes 64 bad bytes in 255"),
    "normal": Profile("normal", 1, 2, 1, 64, "QPSK, RS(255,191): fixes 32 bad bytes in 255"),
    "fast": Profile("fast", 2, 4, 1, 32, "16-QAM, RS(255,223): fixes 16 bad bytes in 255"),
}
PROFILE_BY_CODE = {p.code: p for p in PROFILES.values()}


def xorshift_bytes(seed, n):
    """Deterministic pseudo-random bytes (xorshift32), independent of numpy's RNG.

    Used for scrambling and for pilot/training patterns: both ends must
    generate the identical sequence forever, so it is spelled out here.
    """
    out = bytearray()
    s = seed & 0xFFFFFFFF or 1
    while len(out) < n:
        s ^= (s << 13) & 0xFFFFFFFF
        s ^= s >> 17
        s ^= (s << 5) & 0xFFFFFFFF
        out += s.to_bytes(4, "little")
    return bytes(out[:n])


_scr = b""


def scramble_seq(n):
    """Whitening sequence. Without it, a file of zeros would put the same phase
    on every carrier and the symbol would be one enormous spike."""
    global _scr
    if len(_scr) < n:
        _scr = xorshift_bytes(0x1D872B41, max(n, 4096, 2 * len(_scr)))
    return np.frombuffer(_scr[:n], dtype=np.uint8)


def _signs(seed, n):
    bits = np.unpackbits(np.frombuffer(xorshift_bytes(seed, (n + 7) // 8), dtype=np.uint8))[:n]
    return 1.0 - 2.0 * bits


_PILOT_ROWS = 64


def train_seq(band):
    """Known +-1 on every carrier of a training symbol."""
    return _signs(0x7A11 + band.code, len(band.bins))


def pilot_seq(band, sym_index):
    """Known +-1 on the pilots of symbol `sym_index`. It changes from symbol
    to symbol so the pilots do not form steady audible whistles."""
    key = "_pilots"
    if not hasattr(band, key):
        n = len(band.pilot_idx)
        setattr(band, key, _signs(0xB10C + band.code, _PILOT_ROWS * n).reshape(_PILOT_ROWS, n))
    return getattr(band, key)[sym_index % _PILOT_ROWS]


def copy_mask(band, rep):
    """Sign pattern applied to the repeated copies of a diversity profile.

    Identical copies half a band apart would make the waveform periodic and
    very spiky; flipping pseudo-random signs on the second copy keeps it
    noise-like.  (+-1, so applying it twice undoes it.)
    """
    key = "_mask%d" % rep
    if not hasattr(band, key):
        m = _signs(0xD1F5 + band.code, band.n_data)
        m[:band.n_data // rep] = 1.0
        setattr(band, key, m if rep > 1 else np.ones(band.n_data))
    return getattr(band, key)


def carrier_shift(band, sym_index):
    """How far symbol `sym_index` rotates its values around the data carriers.

    Without this, byte i of a codeword would land on the same few carriers in
    every symbol; if those sat in a spectral null, that one codeword would
    take all the damage.  Rotating by a step coprime to the carrier count
    walks every codeword across the whole band.
    """
    return (sym_index * CARRIER_STEP) % band.n_data


def schedule(band, n_data):
    """Order of symbols in a frame: 'T' training, 'H' header, 'D' data."""
    s = ["T"] * N_TRAIN_START + ["H"] * band.header_syms
    for i in range(n_data):
        if i and i % TRAIN_EVERY == 0:
            s.append("T")
        s.append("D")
    return s


def chirp(band, up=True):
    """Complex linear sweep across the band, with soft edges.

    The real part is transmitted; the receiver correlates against the complex
    form so that the result's magnitude does not depend on the channel's phase.
    """
    t = np.arange(CHIRP_LEN) / FS
    T = CHIRP_LEN / FS
    f0, f1 = (band.f_lo, band.f_hi) if up else (band.f_hi, band.f_lo)
    ph = 2 * np.pi * (f0 * t + (f1 - f0) * t * t / (2 * T))
    edge = CHIRP_LEN // 20
    w = np.ones(CHIRP_LEN)
    ramp = 0.5 - 0.5 * np.cos(np.pi * np.arange(edge) / edge)
    w[:edge] = ramp
    w[-edge:] = ramp[::-1]
    return w * np.exp(1j * ph)
