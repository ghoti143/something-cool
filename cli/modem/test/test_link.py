"""The whole link: bytes -> sound -> (simulated) air -> bytes.

Every "impaired" test names its channel exactly, so the claims in the README
("works at X dB") are things this file checks on every run.
"""
import os
import subprocess
import sys
import tempfile
import unittest

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..")
sys.path.insert(0, os.path.join(ROOT, "src"))
from modem import ReceiveError, demodulate, modulate, simulate  # noqa: E402
from modem import params as P  # noqa: E402
from modem.channel import fit_to_wav, room_impulse  # noqa: E402
from modem.resample import resample  # noqa: E402
from modem.rx import find_preambles  # noqa: E402
from modem.wavio import read_wav, write_wav  # noqa: E402

RNG = np.random.default_rng(2024)
RANDOM = RNG.integers(0, 256, 700, dtype=np.uint8).tobytes()
PAYLOADS = {
    "empty": b"",
    "one byte": b"\x00",
    "one byte ff": b"\xff",
    "zeros": bytes(300),
    "ones": b"\xff" * 300,
    "all byte values": bytes(range(256)),
    "text": "Grüße, 世界! tabs\tand\nnewlines\r\n".encode(),
    "one block exactly": RANDOM[:191],
    "one block plus one": RANDOM[:192],
    "random": RANDOM,
}


def link(data, profile="normal", band="audible", **channel):
    x, _ = modulate(data, profile, band)
    y, fs = simulate(x, P.FS, **channel)
    return demodulate(y, fs)


class TestCleanRoundTrip(unittest.TestCase):
    def test_every_payload_every_profile(self):
        for prof in P.PROFILES:
            for name, data in PAYLOADS.items():
                if prof == "robust" and len(data) > 300:
                    data = data[:300]
                res = link(data, prof)
                self.assertEqual(res.data, data, f"{prof}/{name}")
                self.assertEqual(res.stats["bytes_fixed"], 0, f"{prof}/{name}")
                self.assertEqual(res.stats["profile"], prof)

    def test_quiet_band(self):
        for prof in P.PROFILES:
            res = link(RANDOM[:200], prof, "quiet")
            self.assertEqual(res.data, RANDOM[:200])
            self.assertEqual(res.stats["band"], "quiet")

    def test_through_16_bit_wav_file(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "t.wav")
            x, _ = modulate(RANDOM, "fast")
            write_wav(path, x, P.FS)
            y, fs = read_wav(path)
            self.assertEqual(fs, P.FS)
            self.assertLess(np.max(np.abs(y - x)), 1.0 / 16000)
            self.assertEqual(demodulate(y, fs).data, RANDOM)

    def test_larger_file(self):
        data = RNG.integers(0, 256, 20000, dtype=np.uint8).tobytes()
        self.assertEqual(link(data, "fast").data, data)


class TestImpairedRoundTrip(unittest.TestCase):
    """Stated operating points. SNR is wideband (0-24 kHz white noise)."""

    def test_white_noise_at_stated_snr(self):
        self.check("robust", snr_db=-4)
        self.check("normal", snr_db=4)
        res = self.check("fast", snr_db=11)
        self.assertGreater(res.stats["bytes_fixed"], 0, "FEC should have had work to do")

    def test_edge_payloads_in_noise(self):
        for name in ("empty", "one byte", "zeros", "all byte values"):
            self.check("normal", PAYLOADS[name], snr_db=4)
            self.check("robust", PAYLOADS[name], snr_db=-4)

    def test_unknown_offset_and_silence(self):
        for off in (0.0, 0.0131, 1.3):
            self.check("normal", offset_s=off, tail_s=0.7, snr_db=10)
        # exact digital silence around the signal (no noise at all)
        self.check("normal", offset_s=2.0, tail_s=2.0)

    def test_amplitude(self):
        for g in (0.01, 0.2, 1.0):
            self.check("fast", gain=g, snr_db=20)
        self.check("normal", fade=0.8, snr_db=15)          # slow 5:1 volume wobble

    def test_resampled_44k1_and_others(self):
        for rate in (44100, 22050, 16000, 96000):
            self.check("normal", out_rate=rate, snr_db=15)
        self.check("fast", out_rate=44100, snr_db=20)

    def test_clock_drift(self):
        for ppm in (-100, 100, 500, -1000):
            res = self.check("normal", drift_ppm=ppm, snr_db=12)
            self.assertAlmostEqual(res.stats["drift_ppm"], ppm, delta=max(15, 0.05 * abs(ppm)))
        self.check("fast", drift_ppm=100, snr_db=20)

    def test_echo(self):
        self.check("normal", echo=True, snr_db=20)               # default room, 10 dB direct/reverb
        self.check("robust", echo=True, drr_db=3, snr_db=10)     # much more reverberant
        self.check("fast", echo=True, drr_db=20, snr_db=25)      # fast needs a nearly dry room

    def test_clipping(self):
        self.check("normal", clip=0.3, snr_db=20)
        self.check("robust", clip=0.05)                           # almost a square wave
        self.check("fast", clip=0.6, snr_db=25)

    def test_everything_at_once(self):
        ch = dict(echo=True, drift_ppm=120, offset_s=1.3, tail_s=0.4, gain=0.35,
                  out_rate=44100, clip=0.5)
        self.check("normal", snr_db=8, **ch)
        self.check("robust", snr_db=0, **ch)

    def test_quiet_band_impaired(self):
        self.check("normal", RANDOM[:200], band="quiet", snr_db=10, out_rate=44100, drift_ppm=50)

    def check(self, prof, data=RANDOM, band="audible", **ch):
        if prof == "robust":
            data = data[:300]
        for seed in (1, 2):
            res = link(data, prof, band, seed=seed, **ch)
            self.assertEqual(res.data, data, f"{prof} {ch} seed={seed}")
        return res


class TestSync(unittest.TestCase):
    def test_start_found_within_tolerance(self):
        x, _ = modulate(RANDOM, "normal", lead=0.0)
        for off_samples in (0, 1, 4799, 62399):
            y = np.concatenate([np.zeros(off_samples), x])
            for snr, tol in ((None, 1), (10, 2), (0, 4), (-6, 8)):
                z, _ = simulate(y, P.FS, snr_db=snr, seed=off_samples + 1)
                pos, score = find_preambles(z, P.BANDS["audible"])[0]
                self.assertLessEqual(abs(pos - off_samples), tol, f"offset={off_samples} snr={snr}")

    def test_reported_start_matches(self):
        res = link(RANDOM, "normal", offset_s=1.3, snr_db=10)
        self.assertLessEqual(abs(res.stats["start_sample"] - (1.3 + 0.25) * P.FS), 2)

    def test_earliest_path_wins_in_echo(self):
        """Sync must lock to the direct sound, never to a later reflection
        by more than the FFT window's safety margin."""
        x, _ = modulate(RANDOM, "normal", lead=0.5)
        for seed in range(1, 6):
            y, _ = simulate(x, P.FS, echo=True, drr_db=3, snr_db=15, seed=seed)
            pos, _ = find_preambles(y, P.BANDS["audible"])[0]
            self.assertLessEqual(abs(pos - 24000), P.BACKOFF // 2, f"seed={seed}")

    def test_noise_only_is_rejected(self):
        noise = np.random.default_rng(5).standard_normal(3 * P.FS) * 0.2
        with self.assertRaises(ReceiveError):
            demodulate(noise, P.FS)
        with self.assertRaises(ReceiveError):
            demodulate(np.zeros(P.FS), P.FS)
        with self.assertRaises(ReceiveError):
            demodulate(np.zeros(0), P.FS)


class TestHonestFailure(unittest.TestCase):
    def test_truncated_recording_fails_cleanly(self):
        x, _ = modulate(RANDOM, "normal")
        with self.assertRaises(ReceiveError) as cm:
            demodulate(x[:len(x) // 2], P.FS)
        self.assertEqual(cm.exception.stats.get("profile"), "normal")

    def test_far_too_noisy_never_returns_wrong_bytes(self):
        for prof, snr in (("fast", 2), ("normal", -6), ("robust", -14)):
            for seed in (1, 2, 3):
                try:
                    res = link(RANDOM[:300], prof, snr_db=snr, seed=seed)
                    self.assertEqual(res.data, RANDOM[:300])   # allowed only if right
                except ReceiveError:
                    pass

    def test_burst_is_spread_by_interleaving(self):
        """Wipe out two whole OFDM symbols mid-frame; RS + interleaving must absorb it."""
        data = RNG.integers(0, 256, 3000, dtype=np.uint8).tobytes()
        x, info = modulate(data, "normal", lead=0.0)
        start = P.CHIRP_LEN + P.GUARD + 30 * P.LSYM
        x = x.copy()
        x[start:start + 2 * P.LSYM] = 0.0
        res = demodulate(x, P.FS)
        self.assertEqual(res.data, data)
        self.assertGreater(res.stats["bytes_fixed"], 20)
        self.assertLess(res.stats["worst_codeword"], 32)


class TestDeterminism(unittest.TestCase):
    def test_same_input_same_samples(self):
        a, _ = modulate(RANDOM, "normal")
        b, _ = modulate(RANDOM, "normal")
        self.assertTrue(np.array_equal(a, b))
        ch = dict(snr_db=5, echo=True, drift_ppm=77, out_rate=44100)
        y1, _ = simulate(a, P.FS, seed=9, **ch)
        y2, _ = simulate(a, P.FS, seed=9, **ch)
        y3, _ = simulate(a, P.FS, seed=10, **ch)
        self.assertTrue(np.array_equal(y1, y2))
        self.assertFalse(np.array_equal(y1, y3))
        s1 = demodulate(y1, 44100).stats
        s2 = demodulate(y2, 44100).stats
        self.assertEqual(s1["bits_fixed"], s2["bits_fixed"])
        self.assertEqual(s1["snr_est_db"], s2["snr_est_db"])

    def test_signal_stays_in_its_band(self):
        """At least 99% of the transmitted energy lies between 0.9 and 5.6 kHz."""
        x, _ = modulate(RANDOM, "normal", lead=0, tail=0)
        spec = np.abs(np.fft.rfft(x)) ** 2
        f = np.fft.rfftfreq(len(x), 1 / P.FS)
        inband = spec[(f > 900) & (f < 5600)].sum() / spec.sum()
        self.assertGreater(inband, 0.99)
        self.assertLessEqual(np.max(np.abs(x)), 0.8 + 1e-9)


class TestParts(unittest.TestCase):
    def test_resampler_is_transparent(self):
        t = np.arange(P.FS) / P.FS
        x = 0.5 * np.sin(2 * np.pi * 3000 * t) + 0.3 * np.sin(2 * np.pi * 440 * t)
        y = resample(resample(x, 44100 / 48000), 48000 / 44100)
        n = min(len(x), len(y))
        err = (x[:n] - y[:n])[2000:-2000]
        self.assertLess(10 * np.log10(np.mean(err ** 2) / np.mean(x ** 2)), -60)
        self.assertEqual(len(resample(x, 0.5)), len(x) // 2)

    def test_resampler_removes_what_would_alias(self):
        t = np.arange(P.FS) / P.FS
        x = np.sin(2 * np.pi * 15000 * t)            # above the 8 kHz Nyquist of 16 kHz
        y = resample(x, 16000 / 48000)
        self.assertLess(np.sqrt(np.mean(y[500:-500] ** 2)), 1e-3)

    def test_room_impulse_has_requested_ratio(self):
        for drr in (0.0, 10.0):
            h = room_impulse(P.FS, 0.3, drr, seed=3)
            self.assertAlmostEqual(10 * np.log10(h[0] ** 2 / np.sum(h[1:] ** 2)), drr, places=6)

    def test_simulated_snr_is_what_was_asked(self):
        x, _ = modulate(RANDOM, "normal", lead=0, tail=0)
        y, _ = simulate(x, P.FS, snr_db=6, seed=4)
        got = 10 * np.log10(np.mean(x ** 2) / np.mean((y - x) ** 2))
        self.assertAlmostEqual(got, 6.0, delta=0.1)

    def test_wav_formats(self):
        import struct
        with tempfile.TemporaryDirectory() as d:
            x = np.sin(np.arange(4800) * 0.2) * 0.5
            # 32-bit float stereo, written by hand
            path = os.path.join(d, "f.wav")
            body = np.repeat(x.astype("<f4")[:, None], 2, axis=1).tobytes()
            with open(path, "wb") as f:
                f.write(b"RIFF" + struct.pack("<I", 36 + len(body)) + b"WAVE" + b"fmt "
                        + struct.pack("<IHHIIHH", 16, 3, 2, 44100, 44100 * 8, 8, 32)
                        + b"data" + struct.pack("<I", len(body)) + body)
            y, fs = read_wav(path)
            self.assertEqual(fs, 44100)
            self.assertLess(np.max(np.abs(y - x)), 1e-6)


class TestCLI(unittest.TestCase):
    def run_cli(self, *args, **kw):
        return subprocess.run([sys.executable, os.path.join(ROOT, "modem"), *args],
                              capture_output=True, **kw)

    def test_send_channel_receive(self):
        with tempfile.TemporaryDirectory() as d:
            src, wav, air, out = (os.path.join(d, n) for n in ("in.bin", "a.wav", "b.wav", "out.bin"))
            with open(src, "wb") as f:
                f.write(RANDOM)
            self.assertEqual(self.run_cli("send", src, "-o", wav, "-p", "normal").returncode, 0)
            r = self.run_cli("channel", wav, "-o", air, "--snr", "10", "--echo", "--drift", "100ppm",
                             "--offset", "1.3s", "--rate", "44100")
            self.assertEqual(r.returncode, 0, r.stderr)
            r = self.run_cli("receive", air, "-o", out)
            self.assertEqual(r.returncode, 0, r.stderr)
            with open(out, "rb") as f:
                self.assertEqual(f.read(), RANDOM)
            self.assertIn(b"CRC-32 OK", r.stderr)
            # garbage in -> non-zero exit and nothing on stdout
            r = self.run_cli("channel", wav, "-o", air, "--snr", "-30")
            r = self.run_cli("receive", air)
            self.assertNotEqual(r.returncode, 0)
            self.assertEqual(r.stdout, b"")

    def test_committed_example_decodes(self):
        r = self.run_cli("receive", os.path.join(ROOT, "docs", "example.wav"))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(r.stdout.startswith(b"You just decoded sound."))

    def test_help_and_errors(self):
        self.assertEqual(self.run_cli("--help").returncode, 0)
        self.assertEqual(self.run_cli("info").returncode, 0)
        r = self.run_cli("receive", "/nonexistent.wav")
        self.assertEqual(r.returncode, 1)
        self.assertIn(b"cannot read", r.stderr)
        r = self.run_cli("send", "--text", "hi", "-o", "/tmp/x.wav", "--band", "quiet", "--rate", "16000")
        self.assertEqual(r.returncode, 2)


if __name__ == "__main__":
    unittest.main()
