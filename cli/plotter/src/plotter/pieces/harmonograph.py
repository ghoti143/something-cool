"""Harmonograph: one decaying pendulum figure, changing pen partway in.

A harmonograph is a drawing machine: pendulums move the pen (and the table)
at nearly, but not quite, simple frequency ratios while friction slowly
shrinks the swing. This is the rotary kind: two circular motions turning in
opposite directions at a ratio a:b give a rosette with a+b lobes, a small
detuning makes it precess instead of retracing itself, and exponential
damping winds it inwards. Each pen draws one unbroken stroke.
"""
import numpy as np

from ..pipeline import Layer

TITLE = "Harmonograph"
ORIENTATION = "portrait"

RATIOS = [(2, 3), (3, 4), (1, 3), (3, 5), (2, 5), (1, 2), (1, 4), (4, 5)]


def curve(a, b, detune, k, phase, damping, t):
    """Pen position as a complex number at times t."""
    return np.exp(-damping * t) * (np.exp(1j * a * t)
                                   + k * np.exp(-1j * (b * (1 + detune) * t + phase)))


def generate(rng, W, H, margin):
    a, b = RATIOS[int(rng.integers(len(RATIOS)))]
    detune = rng.uniform(0.0025, 0.007) * rng.choice([-1, 1])
    k = rng.uniform(0.55, 1.0)                  # weight of the counter-rotation
    phase = rng.uniform(0, 2 * np.pi)
    turns = rng.uniform(55, 80)                 # revolutions of the slower pendulum
    T = 2 * np.pi * turns / min(a, b)
    damping = -np.log(rng.uniform(0.26, 0.40)) / T   # swing left at the end
    pens = [("blue", "red"), ("violet", "orange"), ("black", "red"), ("teal", "violet"),
            ("sepia", "teal")]
    pa, pb = pens[int(rng.integers(len(pens)))]
    t = np.arange(0.0, T, 0.0025 / max(a, b) * 3)
    z = curve(a, b, detune, k, phase, damping, t)
    z *= np.exp(1j * rng.uniform(0, 2 * np.pi))
    half = W / 2 - margin - 1
    s = half / np.abs(z).max()
    pts = np.column_stack([W / 2 + s * z.real, H / 2 + s * z.imag])
    # The second pen takes over where the first stops, mid-swing.
    cut = int(len(t) * rng.uniform(0.42, 0.55))
    return [Layer(pa, [pts[:cut + 1]]), Layer(pb, [pts[cut:]])]
