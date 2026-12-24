"""Command line: send, receive, channel, info, demo."""
import argparse
import hashlib
import os
import sys
import time

import numpy as np

from . import params as P
from .channel import fit_to_wav, simulate
from .frame import Layout
from .resample import resample
from .rx import ReceiveError, demodulate
from .tx import modulate, nominal_bps
from .wavio import WavError, read_wav, write_wav


def _suffixed(suffix, scale=1.0):
    """argparse type: a number with an optional unit suffix, e.g. '100ppm', '1.3s'."""
    def conv(text):
        t = text.strip().lower()
        if t.endswith(suffix):
            t = t[:-len(suffix)]
        try:
            return float(t) * scale
        except ValueError:
            raise argparse.ArgumentTypeError(f"expected a number (optionally ending in {suffix!r}), got {text!r}")
    return conv


def _die(msg, code=1):
    print(f"modem: {msg}", file=sys.stderr)
    sys.exit(code)


def _fmt_bps(b):
    return f"{b / 1000:.2f} kbit/s" if b >= 1000 else f"{b:.0f} bit/s"


def describe(stats, out=sys.stderr):
    """Human-readable receive report."""
    s = stats
    p = lambda *a: print(*a, file=out)
    if "profile" not in s:
        return
    p(f"  signal     {s['profile']} profile, {s['band']} band, {s['length']} bytes, "
      f"{s['seconds']:.2f} s on air, starts at {s['start_sample'] / P.FS:.3f} s")
    p(f"  sync       chirp match {s['sync_score']:.2f}"
      + (f", clock drift {s['drift_ppm']:+.0f} ppm (corrected)" if abs(s.get('drift_ppm', 0)) > 0.5 else "")
      + ("" if s.get("end_chirp") else ", closing chirp not found"))
    if "snr_est_db" in s:
        p(f"  quality    {s['snr_est_db']:.1f} dB signal-to-noise+distortion inside the band")
    if "raw_ber" in s and s["raw_ber"] == s["raw_ber"]:
        p(f"  errors     {s['bits_fixed']} wrong bits in {s['bytes_fixed']} bytes before correction "
          f"(bit error rate {s['raw_ber']:.2e}); worst block needed "
          f"{s['worst_codeword']} fixes")
    if s.get("codewords_failed"):
        p(f"  FAILED     {s['codewords_failed']} of {s['codewords']} blocks beyond repair")


def cmd_send(a):
    if a.text is not None:
        data = a.text.encode("utf-8")
    elif a.file == "-":
        data = sys.stdin.buffer.read()
    elif a.file:
        try:
            with open(a.file, "rb") as f:
                data = f.read()
        except OSError as e:
            _die(f"cannot read {a.file}: {e.strerror}")
    else:
        _die("nothing to send: give a file, '-' for stdin, or --text \"...\"", 2)
    band = P.BANDS[a.band]
    if a.rate < 2.2 * band.f_hi:
        _die(f"--rate {a.rate} is too low for the {a.band} band "
             f"(needs at least {int(2.2 * band.f_hi)} Hz)", 2)
    t0 = time.perf_counter()
    try:
        x, info = modulate(data, a.profile, a.band, lead=a.lead, tail=a.tail, level=a.level)
    except ValueError as e:
        _die(str(e))
    if a.rate != P.FS:
        x = resample(x, a.rate / P.FS)
    try:
        write_wav(a.output, x, a.rate)
    except OSError as e:
        _die(f"cannot write {a.output}: {e.strerror}")
    dt = time.perf_counter() - t0
    print(f"{a.output}: {len(data)} bytes as {info['seconds']:.2f} s of sound "
          f"({a.profile}, {a.band} band, {band.f_lo:.0f}-{band.f_hi:.0f} Hz, "
          f"{_fmt_bps(info['net_bps'])} net for this file), "
          f"made in {dt * 1000:.0f} ms", file=sys.stderr)


def cmd_receive(a):
    try:
        x, fs = read_wav(a.input)
    except (OSError, WavError) as e:
        _die(f"cannot read {a.input}: {e}")
    t0 = time.perf_counter()
    try:
        res = demodulate(x, fs)
    except ReceiveError as e:
        print(f"modem: receive failed: {e}", file=sys.stderr)
        describe(e.stats)
        sys.exit(1)
    dt = time.perf_counter() - t0
    if a.output in (None, "-"):
        sys.stdout.buffer.write(res.data)
        sys.stdout.buffer.flush()
    else:
        try:
            with open(a.output, "wb") as f:
                f.write(res.data)
        except OSError as e:
            _die(f"cannot write {a.output}: {e.strerror}")
    if not a.quiet:
        dur = len(x) / fs
        print(f"recovered {len(res.data)} bytes, CRC-32 OK, sha256 "
              f"{hashlib.sha256(res.data).hexdigest()[:16]}...  "
              f"({dur:.1f} s of audio decoded in {dt:.2f} s, {dur / max(dt, 1e-9):.0f}x real time)",
              file=sys.stderr)
        describe(res.stats)


def cmd_channel(a):
    try:
        x, fs = read_wav(a.input)
    except (OSError, WavError) as e:
        _die(f"cannot read {a.input}: {e}")
    if a.clip is not None and not 0 < a.clip <= 1:
        _die("--clip must be between 0 and 1 (fraction of the peak)", 2)
    y, rate = simulate(x, fs, snr_db=a.snr, echo=a.echo, rt60=a.rt60, drr_db=a.drr,
                       drift_ppm=a.drift, offset_s=a.offset, tail_s=a.tail, gain=a.gain,
                       clip=a.clip, out_rate=a.rate, fade=a.fade, seed=a.seed)
    try:
        write_wav(a.output, fit_to_wav(y), rate)
    except OSError as e:
        _die(f"cannot write {a.output}: {e.strerror}")
    parts = []
    if a.offset:
        parts.append(f"{a.offset:g} s lead-in")
    if a.echo:
        parts.append(f"room echo (RT60 {a.rt60:g} s, direct/reverb {a.drr:g} dB)")
    if a.drift:
        parts.append(f"{a.drift:+g} ppm clock drift")
    if a.rate and a.rate != fs:
        parts.append(f"{fs} -> {a.rate} Hz")
    if a.snr is not None:
        parts.append(f"white noise at {a.snr:g} dB SNR")
    if a.fade:
        parts.append(f"fading depth {a.fade:g}")
    if a.clip is not None:
        parts.append(f"clipped at {a.clip:g} of peak")
    if a.gain != 1:
        parts.append(f"gain x{a.gain:g}")
    print(f"{a.output}: {len(y) / rate:.2f} s; " + (", ".join(parts) or "unchanged"), file=sys.stderr)


def profile_table(out=sys.stdout):
    print("  profile  modulation  error correction   long-file rate   10 kB takes   measured limit (white noise)",
          file=out)
    need = {"robust": "SNR >= -5 dB", "normal": "SNR >= 2 dB", "fast": "SNR >= 9 dB"}
    for name, pr in P.PROFILES.items():
        lay = Layout(pr, P.BANDS["audible"], 10000)
        print(f"  {name:<8} {pr.modulation:<11} RS(255,{pr.k}) t={pr.nsym // 2:<3}    "
              f"{_fmt_bps(nominal_bps(pr)):>12}     {lay.seconds:6.1f} s      {need[name]}", file=out)


def cmd_info(a):
    print(f"Modem {P.VERSION}.0: OFDM, {P.NFFT}-point FFT at {P.FS} Hz "
          f"({P.FS / P.NFFT:.2f} Hz carrier spacing), "
          f"{P.LSYM / P.FS * 1000:.1f} ms symbols incl. {P.CP / P.FS * 1000:.1f} ms cyclic prefix")
    for b in P.BANDS.values():
        print(f"  band {b.name:<8} {b.f_lo:7.0f} - {b.f_hi:5.0f} Hz, {len(b.bins)} carriers "
              f"({b.n_data} data + {len(b.pilot_idx)} pilots)")
    print()
    profile_table()
    print("\n  Rates are user bytes delivered per second of signal, after all overhead.")
    print("  The quiet band has half the carriers, so half these rates.")
    print("  SNR is wideband: signal power over white-noise power across 0-24 kHz.")
    print("  All figures come from the built-in channel simulator, not from real air.")


def cmd_demo(a):
    from .demo import run
    sys.exit(run(a.dir, a.image))


def build_parser():
    ap = argparse.ArgumentParser(
        prog="modem",
        description="Send any file as sound: bytes -> WAV -> the exact bytes back.",
        epilog="Example:  modem send notes.txt -o out.wav && modem receive out.wav -o copy.txt")
    sub = ap.add_subparsers(dest="cmd", metavar="command")

    s = sub.add_parser("send", help="turn a file into a WAV",
                       description="Encode a file (or --text) as an audio signal.")
    s.add_argument("file", nargs="?", help="file to send, or - for stdin")
    s.add_argument("-o", "--output", required=True, help="WAV file to write")
    s.add_argument("-p", "--profile", choices=list(P.PROFILES), default="normal",
                   help="speed/robustness trade-off (default: normal)")
    s.add_argument("--band", choices=list(P.BANDS), default="audible",
                   help="audible = 1-5.5 kHz; quiet = 17.2-19.4 kHz, half speed (default: audible)")
    s.add_argument("--text", help="send this text instead of a file")
    s.add_argument("--rate", type=int, default=P.FS, help="WAV sample rate (default: 48000)")
    s.add_argument("--lead", type=_suffixed("s"), default=0.25, help="silence before, seconds (default 0.25)")
    s.add_argument("--tail", type=_suffixed("s"), default=0.25, help="silence after, seconds (default 0.25)")
    s.add_argument("--level", type=float, default=0.8, help="peak level 0..1 (default 0.8)")
    s.set_defaults(fn=cmd_send)

    r = sub.add_parser("receive", help="turn a recording back into the file",
                       description="Decode a WAV recording. Any sample rate, mono or stereo. "
                                   "Profile and band are detected automatically. "
                                   "Exit status is 0 only if the bytes passed their CRC-32.")
    r.add_argument("input", help="WAV file to decode")
    r.add_argument("-o", "--output", help="where to write the bytes (default: stdout)")
    r.add_argument("-q", "--quiet", action="store_true", help="no report on stderr")
    r.set_defaults(fn=cmd_receive)

    c = sub.add_parser("channel", help="simulate a speaker, a room and a microphone",
                       description="Degrade a WAV the way playing it through air would. "
                                   "With no options the output equals the input.")
    c.add_argument("input", help="WAV file in")
    c.add_argument("-o", "--output", required=True, help="WAV file out")
    c.add_argument("--snr", type=_suffixed("db"), help="add white noise at this wideband SNR in dB")
    c.add_argument("--echo", action="store_true", help="add synthetic room reverberation")
    c.add_argument("--rt60", type=_suffixed("s"), default=0.3, help="reverb decay time, s (default 0.3)")
    c.add_argument("--drr", type=_suffixed("db"), default=10.0,
                   help="direct-to-reverberant ratio, dB; lower = more echo (default 10)")
    c.add_argument("--drift", type=_suffixed("ppm"), default=0.0,
                   help="clock drift in parts per million, e.g. 100ppm")
    c.add_argument("--offset", type=_suffixed("s"), default=0.0, help="silence to add before, e.g. 1.3s")
    c.add_argument("--tail", type=_suffixed("s"), default=0.0, help="silence to add after")
    c.add_argument("--gain", type=float, default=1.0, help="volume factor (default 1)")
    c.add_argument("--fade", type=float, default=0.0, help="depth 0..1 of a slow volume wobble")
    c.add_argument("--clip", type=float, help="hard-clip at this fraction of the peak, e.g. 0.3")
    c.add_argument("--rate", type=int, help="output sample rate, e.g. 44100")
    c.add_argument("--seed", type=int, default=1, help="random seed for noise and room (default 1)")
    c.set_defaults(fn=cmd_channel)

    i = sub.add_parser("info", help="profiles, bands and bit rates")
    i.set_defaults(fn=cmd_info)

    d = sub.add_parser("demo", help="send text and an image through a noisy, echoey channel")
    d.add_argument("--dir", default="build", help="where to put the WAV files (default: build)")
    d.add_argument("--image", default=None, help="image file to send (default: docs/sample.png)")
    d.set_defaults(fn=cmd_demo)
    return ap


def main(argv=None):
    ap = build_parser()
    a = ap.parse_args(argv)
    if not getattr(a, "fn", None):
        ap.print_help()
        return 2
    try:
        a.fn(a)
    except BrokenPipeError:
        os._exit(0)
    except KeyboardInterrupt:
        return 130
    return 0
