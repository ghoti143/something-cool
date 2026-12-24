#!/usr/bin/env python3
"""Regenerate the small committed assets: docs/sample.png and docs/example.wav.

sample.png  a tiny original picture for `make demo` to send (needs Pillow).
example.wav a short transmission that has been through the simulated channel,
            so `./modem receive docs/example.wav` works straight after cloning.
"""
import os
import sys

import numpy as np

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(HERE, "src"))
from modem import modulate, simulate  # noqa: E402
from modem.channel import fit_to_wav  # noqa: E402
from modem.wavio import write_wav  # noqa: E402

EXAMPLE_TEXT = (
    "You just decoded sound.\n"
    "\n"
    "This file is about 3 seconds of audio: a rising chirp, a block of 192 tones\n"
    "between 1.0 and 5.5 kHz changing phase 19 times a second, and a falling\n"
    "chirp. It was passed through a simulated room (echo, hiss at 12 dB SNR,\n"
    "a clock 60 ppm fast) and stored at 22.05 kHz. Reed-Solomon coding repaired\n"
    "what the room broke, and a CRC-32 confirmed these are the original bytes.\n"
)


def sample_png(path):
    from PIL import Image
    w = h = 96
    yy, xx = np.mgrid[0:h, 0:w]
    # Concentric ripples from an off-centre source, crossed with a second
    # source: an interference pattern, quantised to a 6-colour palette.
    r1 = np.hypot(xx - 22, yy - 30)
    r2 = np.hypot(xx - 76, yy - 70)
    v = np.sin(r1 * 0.55) + np.sin(r2 * 0.55)
    idx = np.clip(((v + 2) / 4 * 6).astype(int), 0, 5).astype(np.uint8)
    pal = [(10, 12, 40), (40, 30, 110), (120, 40, 140), (215, 70, 110), (250, 150, 70), (255, 235, 170)]
    im = Image.fromarray(idx, "P")
    im.putpalette([c for rgb in pal for c in rgb])
    im.save(path, optimize=True)


def example_wav(path):
    x, _ = modulate(EXAMPLE_TEXT.encode(), "normal")
    y, rate = simulate(x, 48000, snr_db=12, echo=True, drift_ppm=60, offset_s=0.3,
                       out_rate=22050, gain=0.6, seed=3)
    write_wav(path, fit_to_wav(y), rate)


if __name__ == "__main__":
    docs = os.path.join(HERE, "docs")
    sample_png(os.path.join(docs, "sample.png"))
    example_wav(os.path.join(docs, "example.wav"))
    for f in ("sample.png", "example.wav"):
        print(f, os.path.getsize(os.path.join(docs, f)), "bytes")
