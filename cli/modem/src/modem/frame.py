"""Bytes <-> coded bits: header, Reed-Solomon blocks, interleaving, scrambling.

Layout of a transmission's data, before modulation:

  header  12 bytes -> RS(42,12) -> scrambled -> always BPSK
          magic | version,profile,band | payload length | payload CRC-32 | CRC-16
  payload split evenly into codewords of <= 255 bytes with the profile's
          parity, interleaved byte-by-byte across codewords, scrambled.

Interleaving matters because errors cluster: carriers sitting in a spectral
null are wrong in every symbol, and a click ruins a whole symbol.  Sending
byte 0 of every codeword, then byte 1 of every codeword, ... spreads any
cluster thinly over all codewords instead of overwhelming one.
"""
import struct

import numpy as np

from . import params as P
from .crc import crc16, crc32
from .gf256 import RS

_rs_cache = {}


def rs(nsym):
    if nsym not in _rs_cache:
        _rs_cache[nsym] = RS(nsym)
    return _rs_cache[nsym]


class HeaderError(Exception):
    pass


class Header:
    def __init__(self, profile, band, length, crc):
        self.profile = profile
        self.band = band
        self.length = length
        self.crc = crc

    def pack(self):
        flags = (P.VERSION << 4) | (self.profile.code << 2) | self.band.code
        body = struct.pack(">BBII", P.MAGIC, flags, self.length, self.crc)
        return body + struct.pack(">H", crc16(body))

    @staticmethod
    def unpack(raw):
        body, c = raw[:10], struct.unpack(">H", raw[10:12])[0]
        if crc16(body) != c:
            raise HeaderError("header checksum mismatch")
        magic, flags, length, crc = struct.unpack(">BBII", body)
        if magic != P.MAGIC or flags >> 4 != P.VERSION:
            raise HeaderError("not a modem frame (bad magic or version)")
        pc, bc = (flags >> 2) & 3, flags & 3
        if pc not in P.PROFILE_BY_CODE or bc not in P.BAND_BY_CODE or length > P.MAX_PAYLOAD:
            raise HeaderError("header fields out of range")
        return Header(P.PROFILE_BY_CODE[pc], P.BAND_BY_CODE[bc], length, crc)


_HBITS = P.HEADER_CODED * 8
_HSHIFT = _HBITS // P.HEADER_REP      # each repeat is rotated a sixth of a turn


def header_bits(hdr):
    """Header -> BPSK bits for the header symbols.

    Each repeat is rotated so that a given bit lands on six well-separated
    carriers: a spectral null cannot swallow all copies of the same bit.
    """
    coded = np.frombuffer(rs(P.HEADER_CODED - P.HEADER_DATA).encode(hdr.pack()), dtype=np.uint8)
    bits = np.unpackbits(coded ^ P.scramble_seq(P.HEADER_CODED))
    reps = np.concatenate([np.roll(bits, r * _HSHIFT) for r in range(P.HEADER_REP)])
    pad = hdr.band.header_syms * hdr.band.n_data - len(reps)
    return np.concatenate([reps, np.zeros(pad, dtype=np.uint8)])


def parse_header_soft(soft):
    """Soft values (positive = bit 0) for all header slots -> (Header, bytes fixed).

    Raises HeaderError.  The repeats are summed before deciding, which is
    worth 7.8 dB over deciding each copy separately.
    """
    from .gf256 import DecodeFailure
    acc = np.zeros(_HBITS)
    for r in range(P.HEADER_REP):
        acc += np.roll(soft[r * _HBITS:(r + 1) * _HBITS], -r * _HSHIFT)
    coded = np.packbits((acc < 0).astype(np.uint8)) ^ P.scramble_seq(P.HEADER_CODED)
    try:
        raw, nerr = rs(P.HEADER_CODED - P.HEADER_DATA).decode(coded.tobytes())
    except DecodeFailure:
        raise HeaderError("header too damaged to repair")
    return Header.unpack(raw), nerr


class Layout:
    """How `length` payload bytes are cut into codewords for a profile."""

    def __init__(self, profile, band, length):
        self.profile = profile
        self.band = band
        self.length = length
        self.ncw = max(1, -(-length // profile.k))
        # Even split: every codeword carries the same number of data bytes, so
        # the last one is not weaker or stronger than the rest.
        self.kk = max(1, -(-length // self.ncw))
        self.n = self.kk + profile.nsym
        self.coded_bytes = self.ncw * self.n
        self.bits_per_sym = band.n_data * profile.bits // profile.rep
        self.n_data_syms = -(-self.coded_bytes * 8 // self.bits_per_sym)
        self.sched = P.schedule(band, self.n_data_syms)
        self.n_syms = len(self.sched)

    @property
    def frame_samples(self):
        """Chirp to chirp, at 48 kHz (no lead-in or tail silence)."""
        return 2 * P.CHIRP_LEN + 2 * P.GUARD + self.n_syms * P.LSYM

    @property
    def seconds(self):
        return self.frame_samples / P.FS


def encode_payload(data, layout):
    """Payload bytes -> scrambled, interleaved coded bits, padded to whole symbols."""
    lay = layout
    buf = np.zeros(lay.ncw * lay.kk, dtype=np.uint8)
    buf[:len(data)] = np.frombuffer(data, dtype=np.uint8)
    cws = rs(lay.profile.nsym).encode(buf.reshape(lay.ncw, lay.kk))
    stream = cws.T.reshape(-1)                      # interleave across codewords
    total = lay.n_data_syms * lay.bits_per_sym
    by = np.zeros(-(-total // 8), dtype=np.uint8)
    by[:len(stream)] = stream
    by ^= P.scramble_seq(len(by))
    return np.unpackbits(by)[:total]


def decode_payload(bits, layout, bit_rel=None):
    """Inverse of encode_payload.

    `bit_rel` is an optional per-bit confidence from the demodulator; a
    byte is only as trustworthy as its shakiest bit.
    Returns (data bytes, nerr per codeword [-1 = unrecoverable], received
    codeword matrix, corrected codeword matrix).  The two matrices let the
    caller count exactly how many bits the channel flipped.
    """
    lay = layout
    nbytes = -(-len(bits) // 8)
    padded = np.zeros(nbytes * 8, dtype=np.uint8)
    padded[:len(bits)] = bits
    by = np.packbits(padded) ^ P.scramble_seq(nbytes)
    rx = by[:lay.coded_bytes].reshape(lay.n, lay.ncw).T.copy()
    rel = None
    if bit_rel is not None:
        r = np.zeros(nbytes * 8)
        r[:len(bit_rel)] = bit_rel
        rel = r.reshape(-1, 8).min(axis=1)[:lay.coded_bytes].reshape(lay.n, lay.ncw).T
    fixed, nerr = rs(lay.profile.nsym).decode(rx, rel)
    data = fixed[:, :lay.kk].reshape(-1)[:lay.length].tobytes()
    return data, nerr, rx, fixed


def checksum(data):
    return crc32(data)
