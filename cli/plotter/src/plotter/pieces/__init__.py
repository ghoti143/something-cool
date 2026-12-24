"""The drawings. Each module has TITLE, ORIENTATION and
generate(rng, W, H, margin) -> [Layer, ...] in A4 millimetres."""
import importlib

NAMES = ["ridgeline", "flowform", "orbs", "moire", "circuit", "harmonograph"]


def load(name):
    return importlib.import_module(f"{__name__}.{name}")
