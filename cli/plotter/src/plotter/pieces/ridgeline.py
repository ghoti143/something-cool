"""Ridgeline: a mountain lake drawn as ridgelines, with a ringed sun behind.

Real perspective, real hidden-line removal: the terrain is a height field
seen by a camera standing above the near shore. Each stroke is the profile of
the ground at one distance; profiles are drawn nearest first and each is cut
where it dips behind the silhouette of everything in front (floating
horizon). The sun's rings are clipped against the same silhouette.
"""
import numpy as np

from ..hidden import FloatingHorizon
from ..noise import Noise, smoothstep
from ..pipeline import Layer

TITLE = "Ridgeline"
ORIENTATION = "landscape"


def generate(rng, W, H, margin):
    nz = Noise(rng)
    ox, oy = rng.uniform(0, 100, 2)
    dx = 0.25                                   # screen column spacing, mm
    xs = np.arange(margin - 1.0, W - margin + 1.0 + dx, dx)
    cx = W / 2
    hy = margin + (H - 2 * margin) * rng.uniform(0.43, 0.50)   # eye level on the page
    # Camera 1 unit above the water, looking level, with the film shifted
    # down so the ground fills the page below eye level. A point (x, y, z),
    # y = distance, lands at (cx + f x / y, hy + f (1 - z) / y).
    f = (H - margin - hy) * 1.03
    valley = rng.uniform(-0.25, 0.25)
    peak = rng.uniform(0.9, 1.2)
    sea = rng.uniform(0.02, 0.10)
    # The sun is placed first because its reflection lights the water.
    sun_x = cx + rng.uniform(-0.20, 0.20) * W
    sun_y = hy - rng.uniform(6, 16)
    sun_r = rng.uniform(31, 39)

    def height(x, y):
        # Low hills near the camera, mountains that grow with distance, and
        # a valley winding towards the horizon so the lake reads as a lake.
        amp = 0.16 + 0.36 * y * smoothstep(1.0, 9.0, y)
        base = nz.fbm(x * 0.17 + ox, y * 0.17 + oy, octaves=5, gain=0.52)
        ridge = 1.0 - np.abs(nz.fbm(x * 0.085 - ox, y * 0.085 + oy, octaves=4))
        centre = valley * y + 1.4 * np.sin(y * 0.33 + ox)
        open_ = smoothstep(0.0, 1.0, np.abs(x - centre) / (0.9 + 0.30 * y))
        z = amp * peak * (base + 0.8 * (ridge - 0.70) + 0.55 * (open_ - 0.5) - sea)
        return np.maximum(z, 0.0)               # the lake surface

    hz = FloatingHorizon(xs)
    land = []
    ground = H - margin + 1.0                   # where flat ground at this distance sits
    while ground - hy > 3.5:
        y = f / (ground - hy)
        x = (xs - cx) * y / f
        yy = np.full_like(x, y)
        z = height(x, yy)
        e = -(hy + f * (1.0 - z) / y)           # elevation on the page (up = bigger)
        # Water is left blank except for glints, densest under the sun, but
        # it still hides whatever is behind it.
        water = z <= 0.0
        path = np.exp(-((xs - sun_x) / (sun_r * 0.55)) ** 2)
        glint = nz.noise(xs * 0.11 + 40, yy * 0 + ground * 1.9) > 0.38 - 0.62 * path
        for run in hz.visible(e, draw=~water | glint):
            land.append(np.column_stack([run[:, 0], -run[:, 1]]))
        # Profiles are spaced by distance on the page, not in the world: a
        # touch wider in the foreground, which keeps ink density even.
        ground -= 0.80 + 0.9 * (ground - hy) / (H - margin - hy)

    # Sun: concentric rings behind the range, hidden by the same horizon.
    sun = []
    t = np.linspace(0, 2 * np.pi, 721)
    r = sun_r
    gap = 1.15
    while r > 1.0:
        ring = np.column_stack([sun_x + r * np.cos(t), -(sun_y + r * np.sin(t))])
        for run in hz.clip_polyline(ring, step=0.15):
            sun.append(np.column_stack([run[:, 0], -run[:, 1]]))
        r -= gap
        gap *= 1.035                            # rings open up towards the centre
    return [Layer("black", land), Layer("orange", sun)]
