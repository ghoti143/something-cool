"""GF(256), Reed-Solomon and CRC: the parts with exact right answers."""
import os
import sys
import unittest
import zlib

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src"))
from modem import gf256 as gf  # noqa: E402
from modem.crc import crc16, crc32  # noqa: E402
from modem.gf256 import RS, DecodeFailure  # noqa: E402


class TestField(unittest.TestCase):
    def test_tables_are_a_bijection(self):
        self.assertEqual(sorted(gf.EXP[:255].tolist()), list(range(1, 256)))
        for a in range(1, 256):
            self.assertEqual(int(gf.EXP[gf.LOG[a]]), a)

    def test_known_products(self):
        # x^7 * x = x^8 = x^4+x^3+x^2+1 under 0x11d
        self.assertEqual(int(gf.mul(0x80, 2)), 0x1D)
        self.assertEqual(int(gf.mul(0, 77)), 0)
        self.assertEqual(int(gf.mul(1, 77)), 77)
        self.assertEqual(gf.power(2, 8), 0x1D)
        self.assertEqual(gf.power(2, 255), 1)

    def test_field_axioms_exhaustively(self):
        a = np.arange(256)[:, None]
        b = np.arange(256)[None, :]
        ab = gf.mul(a, b)
        self.assertTrue((ab == gf.mul(b, a)).all())                 # commutative
        # every non-zero row is a permutation: no zero divisors, unique inverses
        for r in range(1, 256):
            self.assertEqual(len(set(ab[r, 1:].tolist())), 255)
        nz = np.arange(1, 256)
        self.assertTrue((gf.mul(nz, gf.inv(nz)) == 1).all())
        self.assertTrue((gf.div(gf.mul(a[1:], b[:, 1:]), b[:, 1:]) == a[1:]).all())
        rng = np.random.default_rng(1)
        x, y, z = rng.integers(0, 256, (3, 5000))
        self.assertTrue((gf.mul(x, y ^ z) == (gf.mul(x, y) ^ gf.mul(x, z))).all())  # distributive
        self.assertTrue((gf.mul(gf.mul(x, y), z) == gf.mul(x, gf.mul(y, z))).all())  # associative

    def test_division_by_zero(self):
        with self.assertRaises(ZeroDivisionError):
            gf.div(5, 0)


class TestReedSolomon(unittest.TestCase):
    def test_published_vector(self):
        # The QR-code "hello world" 1-M block: 16 data bytes, 10 parity bytes
        # (same field polynomial and generator roots as used here).
        msg = bytes([0x40, 0xD2, 0x75, 0x47, 0x76, 0x17, 0x32, 0x06, 0x27, 0x26, 0x96,
                     0xC6, 0xC6, 0x96, 0x70, 0xEC])
        parity = bytes([0xBC, 0x2A, 0x90, 0x13, 0x6B, 0xAF, 0xEF, 0xFD, 0x4B, 0xE0])
        self.assertEqual(RS(10).encode(msg), msg + parity)

    def test_codewords_have_zero_syndromes(self):
        rng = np.random.default_rng(2)
        for nsym in (2, 9, 32, 64, 128):
            rs = RS(nsym)
            cw = rs.encode(rng.integers(0, 256, (7, 255 - nsym), dtype=np.uint8))
            self.assertFalse(rs.syndromes(cw).any())

    def _corrupt(self, rng, cw, count):
        bad = cw.copy()
        for row in bad:
            pos = rng.choice(len(row), count, replace=False)
            row[pos] ^= rng.integers(1, 256, count, dtype=np.uint8)
        return bad

    def test_corrects_up_to_design_limit(self):
        rng = np.random.default_rng(3)
        for nsym in (16, 32, 64, 128):
            rs = RS(nsym)
            cw = rs.encode(rng.integers(0, 256, (6, 255 - nsym), dtype=np.uint8))
            for count in (1, nsym // 4, nsym // 2):
                fixed, nerr = rs.decode(self._corrupt(rng, cw, count))
                self.assertTrue((fixed == cw).all(), f"nsym={nsym} errors={count}")
                self.assertTrue((nerr == count).all())

    def test_reports_failure_beyond_limit(self):
        rng = np.random.default_rng(4)
        for nsym in (16, 32, 64, 128):
            rs = RS(nsym)
            cw = rs.encode(rng.integers(0, 256, (6, 255 - nsym), dtype=np.uint8))
            for count in (nsym // 2 + 1, nsym // 2 + 5, nsym):
                bad = self._corrupt(rng, cw, count)
                out, nerr = rs.decode(bad)
                self.assertTrue((nerr == -1).all(), f"nsym={nsym} errors={count}: {nerr}")
                self.assertTrue((out == bad).all(), "a failed block must be returned untouched")
        with self.assertRaises(DecodeFailure):
            one = bytearray(RS(16).encode(bytes(range(100))))
            for i in range(9):
                one[i * 7] ^= 0x55
            RS(16).decode(bytes(one))

    def test_clean_and_parity_only_errors(self):
        rs = RS(32)
        msg = bytes(range(200))
        cw = bytearray(rs.encode(msg))
        self.assertEqual(rs.decode(bytes(cw)), (msg, 0))
        for i in range(16):
            cw[-1 - i] ^= 0xFF          # errors confined to the parity bytes
        self.assertEqual(rs.decode(bytes(cw)), (msg, 16))

    def test_shortened_codes(self):
        rng = np.random.default_rng(5)
        rs = RS(64)
        for k in (1, 2, 17, 100):
            cw = rs.encode(rng.integers(0, 256, (4, k), dtype=np.uint8))
            self.assertEqual(cw.shape[1], k + 64)
            fixed, nerr = rs.decode(self._corrupt(rng, cw, 32))
            self.assertTrue((fixed == cw).all())
            _, nerr = rs.decode(self._corrupt(rng, cw, 34))
            self.assertTrue((nerr == -1).all())

    def test_erasures_double_the_reach(self):
        """Known-bad positions cost one parity byte each instead of two."""
        rng = np.random.default_rng(6)
        rs = RS(32)
        cw = rs.encode(rng.integers(0, 256, (1, 223), dtype=np.uint8))[0]
        for n_era, n_err in ((32, 0), (16, 8), (10, 11), (0, 16)):
            pos = rng.choice(255, n_era + n_err, replace=False)
            bad = cw.astype(np.int64)
            bad[pos] ^= rng.integers(1, 256, len(pos))
            trial = bad.copy()
            touched = rs._correct_one(trial, rs.syndromes(bad[None, :])[0], pos[:n_era])
            self.assertTrue((trial == cw).all(), f"{n_era} erasures + {n_err} errors")
            self.assertEqual(set(touched), set(pos.tolist()))
        # one error too many for the remaining parity
        pos = rng.choice(255, 16 + 9, replace=False)
        bad = cw.astype(np.int64)
        bad[pos] ^= rng.integers(1, 256, len(pos))
        with self.assertRaises(DecodeFailure):
            t = bad.copy()
            rs._correct_one(t, rs.syndromes(bad[None, :])[0], pos[:16])
            if rs.syndromes(t[None, :]).any() or not (t == cw).all():
                raise DecodeFailure("wrong")

    def test_reliability_rescues_a_block(self):
        """40 errors beat RS(255,191) (limit 32)... unless the decoder is told where to doubt."""
        rng = np.random.default_rng(7)
        rs = RS(64)
        cw = rs.encode(rng.integers(0, 256, (1, 191), dtype=np.uint8))
        pos = rng.choice(255, 40, replace=False)
        bad = cw.copy()
        bad[0, pos] ^= rng.integers(1, 256, 40, dtype=np.uint8)
        _, nerr = rs.decode(bad)
        self.assertEqual(nerr[0], -1)
        rel = np.ones((1, 255))
        rel[0, pos[:30]] = 0.1           # 30 of the 40 bad bytes are flagged as shaky
        fixed, nerr = rs.decode(bad, rel)
        self.assertTrue((fixed == cw).all())
        self.assertEqual(nerr[0], 40)


class TestCRC(unittest.TestCase):
    def test_crc32_known_vectors(self):
        self.assertEqual(crc32(b"123456789"), 0xCBF43926)      # the standard check value
        self.assertEqual(crc32(b""), 0)
        self.assertEqual(crc32(b"a"), 0xE8B7BE43)
        self.assertEqual(crc32(b"The quick brown fox jumps over the lazy dog"), 0x414FA339)

    def test_crc32_matches_zlib(self):
        rng = np.random.default_rng(8)
        for n in (1, 2, 255, 256, 4097):
            b = rng.integers(0, 256, n, dtype=np.uint8).tobytes()
            self.assertEqual(crc32(b), zlib.crc32(b))
        self.assertEqual(crc32(b"world", crc32(b"hello ")), zlib.crc32(b"hello world"))

    def test_crc16_known_vector(self):
        self.assertEqual(crc16(b"123456789"), 0x29B1)           # CRC-16/CCITT-FALSE check value
        self.assertEqual(crc16(b""), 0xFFFF)

    def test_single_bit_flip_changes_crc(self):
        b = bytearray(b"modem" * 40)
        ref = crc32(bytes(b))
        for i in (0, 77, 199):
            b[i] ^= 1
            self.assertNotEqual(crc32(bytes(b)), ref)
            b[i] ^= 1


if __name__ == "__main__":
    unittest.main()
