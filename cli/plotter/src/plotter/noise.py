"""Seeded 2D gradient noise (Perlin-style), vectorised with numpy.

Own implementation so a seed gives the same drawing everywhere; the lattice
gradients and the permutation table both come from the caller's generator.
"""
import numpy as np


class Noise:
    def __init__(self, rng):
        perm = rng.permutation(256)
        self.perm = np.concatenate([perm, perm])
        ang = rng.uniform(0.0, 2 * np.pi, 256)
        self.gx = np.cos(ang)
        self.gy = np.sin(ang)

    def _grad(self, ix, iy, dx, dy):
        h = self.perm[self.perm[ix & 255] + (iy & 255)]
        return self.gx[h] * dx + self.gy[h] * dy

    def noise(self, x, y):
        """Smooth noise, roughly in [-1, 1]."""
        x = np.asarray(x, dtype=float)
        y = np.asarray(y, dtype=float)
        xi = np.floor(x).astype(np.int64)
        yi = np.floor(y).astype(np.int64)
        xf = x - xi
        yf = y - yi
        # Quintic fade: zero first and second derivative at lattice points.
        u = xf * xf * xf * (xf * (xf * 6 - 15) + 10)
        v = yf * yf * yf * (yf * (yf * 6 - 15) + 10)
        n00 = self._grad(xi, yi, xf, yf)
        n10 = self._grad(xi + 1, yi, xf - 1, yf)
        n01 = self._grad(xi, yi + 1, xf, yf - 1)
        n11 = self._grad(xi + 1, yi + 1, xf - 1, yf - 1)
        a = n00 + u * (n10 - n00)
        b = n01 + u * (n11 - n01)
        return (a + v * (b - a)) * 1.4142

    def fbm(self, x, y, octaves=4, lacunarity=2.0, gain=0.5):
        """Fractal sum of octaves, normalised back to roughly [-1, 1]."""
        x = np.asarray(x, dtype=float)
        y = np.asarray(y, dtype=float)
        total = np.zeros(np.broadcast(x, y).shape)
        amp, freq, norm = 1.0, 1.0, 0.0
        for o in range(octaves):
            # Offset each octave so lattice zeros do not line up.
            total += amp * self.noise(x * freq + 17.3 * o, y * freq - 9.1 * o)
            norm += amp
            amp *= gain
            freq *= lacunarity
        return total / norm


def smoothstep(a, b, x):
    t = np.clip((np.asarray(x, dtype=float) - a) / (b - a), 0.0, 1.0)
    return t * t * (3 - 2 * t)
