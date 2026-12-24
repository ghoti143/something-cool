"""From raw strokes to a plottable drawing: clip, merge, simplify, order."""
import time
from dataclasses import dataclass, field

import numpy as np

from . import geom, optimize

# Paper sizes in mm, portrait (ISO 216).
PAPER = {"a4": (210.0, 297.0), "a3": (297.0, 420.0)}

# Pen colours as sRGB, used for the SVG stroke and the preview.
PENS = {
    "black": "#1c1b1f",
    "blue": "#1f3f9c",
    "red": "#c8352b",
    "orange": "#e0662a",
    "teal": "#0f7a78",
    "violet": "#5a3a9a",
    "sepia": "#5b3a26",
    "green": "#2c6e3f",
}


@dataclass
class Layer:
    name: str                  # pen name, a key of PENS
    paths: list                # list of (N, 2) arrays, mm
    width: float = 0.35        # nominal pen tip, mm

    @property
    def color(self):
        return PENS[self.name]


@dataclass
class Drawing:
    title: str
    width: float               # page, mm
    height: float
    margin: float
    layers: list
    seed: int = 0
    stats: dict = field(default_factory=dict)

    @property
    def rect(self):
        return (self.margin, self.margin, self.width - self.margin, self.height - self.margin)


@dataclass
class Machine:
    """Speeds used only for the time estimate (constant speed, no
    acceleration model, so real plots of many short strokes take longer)."""
    draw_speed: float = 25.0   # mm/s pen down
    travel_speed: float = 100.0  # mm/s pen up
    lift_time: float = 0.20    # s for one lift plus one lower


def process(drawing, tolerance=0.02, do_optimise=True, min_length=0.1, machine=None):
    """Run the stroke pipeline in place and fill drawing.stats.

    Order matters: clip first (it creates the cut ends), merge next (so RDP
    sees whole strokes and the optimiser sees fewer of them), simplify, drop
    specks too short to be worth a pen drop, then order.
    """
    machine = machine or Machine()
    rect = drawing.rect
    layers = []
    tot = {"points_in": 0, "points": 0, "paths_in": 0, "paths": 0, "pen_down": 0.0,
           "travel_before": 0.0, "travel_greedy": 0.0, "travel_after": 0.0,
           "t_clip": 0.0, "t_merge": 0.0, "t_simplify": 0.0, "t_optimise": 0.0}
    for layer in drawing.layers:
        raw = [np.asarray(p, dtype=float) for p in layer.paths if len(p) >= 2]
        st = {"name": layer.name, "paths_in": len(raw),
              "points_in": int(sum(len(p) for p in raw))}
        t = time.perf_counter()
        paths = geom.clip_paths(raw, rect)
        st["t_clip"] = time.perf_counter() - t
        t = time.perf_counter()
        paths = geom.merge_paths(paths, tol=0.05)
        st["t_merge"] = time.perf_counter() - t
        t = time.perf_counter()
        paths = geom.simplify_paths(paths, tolerance)
        paths = [p for p in paths if geom.path_length(p) >= min_length]
        st["t_simplify"] = time.perf_counter() - t
        t = time.perf_counter()
        if do_optimise:
            paths, info = optimize.optimise(paths)
        else:
            tr = optimize.travel_length(paths)
            info = {"before": tr, "greedy": tr, "after": tr}
        st["t_optimise"] = time.perf_counter() - t
        layer.paths = paths
        st["paths"] = len(paths)
        st["points"] = int(sum(len(p) for p in paths))
        st["pen_down"] = geom.total_length(paths)
        st["travel_before"] = info["before"]
        st["travel_greedy"] = info["greedy"]
        st["travel_after"] = info["after"]
        layers.append(st)
        for k in tot:
            tot[k] += st[k]
    tot["lifts"] = tot["paths"]
    tot["plot_time"] = estimate_time(tot["pen_down"], tot["travel_after"], tot["paths"], machine)
    tot["plot_time_unoptimised"] = estimate_time(tot["pen_down"], tot["travel_before"],
                                                 tot["paths"], machine)
    tot["layers"] = layers
    drawing.stats = tot
    return drawing


def estimate_time(pen_down, travel, lifts, machine):
    return (pen_down / machine.draw_speed + travel / machine.travel_speed
            + lifts * machine.lift_time)


def fmt_time(seconds):
    m, s = divmod(int(round(seconds)), 60)
    h, m = divmod(m, 60)
    return f"{h}h{m:02d}m" if h else f"{m}m{s:02d}s"
