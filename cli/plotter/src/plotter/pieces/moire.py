"""Moire: two fields of wobbling concentric rings, one per pen, interfering.

Neither field contains the big petal shapes you see: they appear only where
the two sets of rings cross at shallow angles. The rings run off the sheet on
purpose, so every one of them is cut by the margin clipper.
"""
import numpy as np

from ..noise import Noise
from ..pipeline import Layer

TITLE = "Moire"
ORIENTATION = "portrait"


def generate(rng, W, H, margin):
    nz = Noise(rng)
    pens = [("blue", "red"), ("black", "orange"), ("teal", "red"), ("violet", "orange")]
    pa, pb = pens[int(rng.integers(len(pens)))]
    ang = rng.uniform(0, 2 * np.pi)
    sep = rng.uniform(10.0, 20.0)                 # distance between the two centres
    c0 = np.array([W / 2 + rng.uniform(-8, 8), H / 2 + rng.uniform(-14, 14)])
    off = 0.5 * sep * np.array([np.cos(ang), np.sin(ang)])
    rmax = 0.62 * H
    base_pitch = rng.uniform(2.0, 2.35)
    layers = []
    for k, (pen, centre) in enumerate(((pa, c0 - off), (pb, c0 + off))):
        pitch = base_pitch * (1.0 if k == 0 else rng.uniform(0.97, 1.06))           # slightly different per field
        wob = rng.uniform(0.024, 0.042)
        fr = rng.uniform(0.6, 1.0)
        paths = []
        r = pitch * rng.uniform(0.6, 1.4)
        while r < rmax:
            n = int(np.clip(2 * np.pi * r / 0.3, 48, 1800))
            t = np.linspace(0, 2 * np.pi, n + 1)
            # Noise is looked up on a circle (so it closes) and drifts slowly
            # with radius, so neighbouring rings stay nearly parallel and
            # never cross each other.
            w = nz.fbm(np.cos(t) * fr + 31 * k, np.sin(t) * fr + r * 0.012, octaves=3)
            rr = r * (1.0 + wob * w)
            paths.append(np.column_stack([centre[0] + rr * np.cos(t), centre[1] + rr * np.sin(t)]))
            r += pitch
        layers.append(Layer(pen, paths))
    return layers
