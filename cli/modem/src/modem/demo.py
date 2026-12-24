"""`modem demo`: a message and a small image through a hostile simulated room."""
import hashlib
import os
import sys
import time

from . import params as P
from .channel import fit_to_wav, simulate
from .cli import describe, profile_table
from .rx import ReceiveError, demodulate
from .tx import modulate
from .wavio import read_wav, write_wav

MESSAGE = (
    "Hello from the other side of the room.\n"
    "These words were turned into 192 tones between 1.0 and 5.5 kHz, played into\n"
    "a simulated room with echo and hiss, recorded by a sound card whose clock\n"
    "runs 120 ppm fast at a different sample rate, and put back together.\n"
    "If you can read this, every single bit arrived."
)

# One deliberately unpleasant channel, used for both transfers.
CHANNEL = dict(snr_db=8.0, echo=True, rt60=0.3, drr_db=10.0, drift_ppm=120.0,
               offset_s=1.3, tail_s=0.4, gain=0.35, out_rate=44100, seed=7)


def _sha(b):
    return hashlib.sha256(b).hexdigest()


def _transfer(label, data, profile, outdir, stem):
    t0 = time.perf_counter()
    x, info = modulate(data, profile)
    t_tx = time.perf_counter() - t0
    tx_path = os.path.join(outdir, f"{stem}-sent.wav")
    rx_path = os.path.join(outdir, f"{stem}-heard.wav")
    write_wav(tx_path, x, P.FS)
    y, rate = simulate(x, P.FS, **CHANNEL)
    write_wav(rx_path, fit_to_wav(y), rate)
    # Decode from the file on disk: the receiver sees only the 16-bit WAV.
    heard, rate = read_wav(rx_path)
    t0 = time.perf_counter()
    try:
        res = demodulate(heard, rate)
    except ReceiveError as e:
        print(f"\n{label}: RECEIVE FAILED: {e}")
        describe(e.stats, sys.stdout)
        return None
    t_rx = time.perf_counter() - t0
    ok = res.data == data
    s = res.stats
    print(f"\n{label}: {len(data)} bytes, {profile} profile")
    print(f"  sent       {tx_path}  ({info['seconds']:.2f} s of signal, encoded in {t_tx * 1000:.0f} ms)")
    print(f"  heard      {rx_path}  ({len(heard) / rate:.2f} s at {rate} Hz, "
          f"decoded in {t_rx * 1000:.0f} ms = {len(heard) / rate / t_rx:.0f}x real time)")
    describe(s, sys.stdout)
    print(f"  FEC        Reed-Solomon repaired {s['bytes_fixed']} byte errors "
          f"({s['bits_fixed']} bits) across {s['codewords']} blocks; "
          f"limit is {s['fec_limit']} per block, worst block used {s['worst_codeword']}")
    print(f"  throughput {s['net_bps']:.0f} bit/s net ({8 * len(data)} payload bits / "
          f"{s['seconds']:.2f} s on air)")
    print(f"  sha256 in  {_sha(data)}")
    print(f"  sha256 out {_sha(res.data)}  {'MATCH: byte-exact' if ok else 'MISMATCH'}")
    return res.data if ok else None


def run(outdir="build", image=None):
    here = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    image = image or os.path.join(here, "docs", "sample.png")
    os.makedirs(outdir, exist_ok=True)
    try:
        with open(image, "rb") as f:
            img = f.read()
    except OSError as e:
        print(f"modem: cannot read {image}: {e.strerror}", file=sys.stderr)
        return 1
    c = CHANNEL
    print("Modem demo: two files through one simulated acoustic channel")
    print(f"  channel    white noise at {c['snr_db']:g} dB SNR, room echo (RT60 {c['rt60']} s, "
          f"direct/reverb {c['drr_db']:g} dB),")
    print(f"             clock {c['drift_ppm']:+g} ppm, recorded at {c['out_rate']} Hz, "
          f"volume x{c['gain']}, {c['offset_s']} s of noise before the signal")
    print("             (a simulator: this has never been through a real speaker and microphone)")
    t0 = time.perf_counter()
    got = _transfer("Text message", MESSAGE.encode(), "normal", outdir, "message")
    ok = got is not None
    if ok:
        print("  recovered text:")
        for line in got.decode("utf-8").splitlines():
            print(f"    | {line}")
    got2 = _transfer(f"Image {os.path.relpath(image)}", img, "normal", outdir, "image")
    if got2 is not None:
        out_img = os.path.join(outdir, "received" + os.path.splitext(image)[1])
        with open(out_img, "wb") as f:
            f.write(got2)
        print(f"  saved      {out_img}")
    ok = ok and got2 is not None
    print("\nProfiles (audible band):")
    profile_table()
    print(f"\n{'Both transfers byte-exact.' if ok else 'A TRANSFER FAILED.'} "
          f"Total demo time {time.perf_counter() - t0:.1f} s.")
    return 0 if ok else 1
