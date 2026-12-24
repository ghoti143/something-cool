"""Writers: SVG (the main output), G-code and HPGL."""
from xml.sax.saxutils import escape

import numpy as np


def _num(v):
    """0.01 mm is finer than any pen plotter resolves; trim trailing zeros."""
    s = f"{v:.2f}"
    if "." in s:
        s = s.rstrip("0").rstrip(".")
    return "0" if s == "-0" else s


def to_svg(drawing):
    """SVG in real millimetres: one <g> per pen, one <polyline> per stroke.

    Nothing but strokes, no fills, transforms or styles a plotter driver
    could misread. Layers carry Inkscape layer attributes and names starting
    with a number ("1 black"), the convention Inkscape-based plotter tools
    use to plot one pen at a time.
    """
    w, h = drawing.width, drawing.height
    st = drawing.stats
    out = ['<?xml version="1.0" encoding="UTF-8"?>',
           '<svg xmlns="http://www.w3.org/2000/svg" '
           'xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" '
           f'width="{_num(w)}mm" height="{_num(h)}mm" viewBox="0 0 {_num(w)} {_num(h)}">',
           f'<title>{escape(drawing.title)} (seed {drawing.seed})</title>']
    if st:
        out.append('<desc>pen-down %.0f mm, pen-up %.0f mm, %d strokes</desc>'
                   % (st["pen_down"], st["travel_after"], st["paths"]))
    for i, layer in enumerate(drawing.layers, 1):
        out.append(f'<g id="layer{i}" inkscape:groupmode="layer" '
                   f'inkscape:label="{i} {escape(layer.name)}" fill="none" '
                   f'stroke="{layer.color}" stroke-width="{_num(layer.width)}" '
                   'stroke-linecap="round" stroke-linejoin="round">')
        for p in layer.paths:
            pts = " ".join(f"{_num(x)},{_num(y)}" for x, y in p.tolist())
            out.append(f'<polyline points="{pts}"/>')
        out.append('</g>')
    out.append('</svg>')
    return "\n".join(out) + "\n"


def to_gcode(drawing, pen_down="M3 S1000", pen_up="M5", draw_feed=1500, travel_feed=6000,
             dwell=0.15):
    """Generic millimetre G-code (GRBL-flavoured servo/spindle pen by default).

    G-code machines put the origin bottom-left with y up, so y is flipped to
    keep the drawing the right way round. A pen change is a program pause.
    """
    h = drawing.height
    out = [f"; {drawing.title} seed {drawing.seed}",
           f"; page {drawing.width:g} x {h:g} mm, origin bottom-left",
           "G21 ; millimetres", "G90 ; absolute", pen_up]
    for i, layer in enumerate(drawing.layers, 1):
        out.append(f"; pen {i}: {layer.name}, {len(layer.paths)} strokes")
        if i > 1:
            out.append("M0 ; change pen, then resume")
        for p in layer.paths:
            pts = p.tolist()
            out.append(f"G0 X{pts[0][0]:.2f} Y{h - pts[0][1]:.2f} F{travel_feed}")
            out.append(pen_down)
            out.append(f"G4 P{dwell:g}")
            first = True
            for x, y in pts[1:]:
                out.append(f"G1 X{x:.2f} Y{h - y:.2f}" + (f" F{draw_feed}" if first else ""))
                first = False
            out.append(pen_up)
            out.append(f"G4 P{dwell:g}")
    out.append(f"G0 X0 Y{h:.2f} F{travel_feed} ; home (top-left of the sheet)")
    out.append("M2")
    return "\n".join(out) + "\n"


HPGL_UNITS_PER_MM = 40   # one HPGL plotter unit is 0.025 mm


def to_hpgl(drawing):
    """HPGL: IN, then SPn / PU / PD per stroke, in 0.025 mm plotter units."""
    h = drawing.height
    k = HPGL_UNITS_PER_MM
    out = ["IN;"]
    for i, layer in enumerate(drawing.layers, 1):
        out.append(f"SP{i};")
        for p in layer.paths:
            q = np.rint(np.column_stack([p[:, 0] * k, (h - p[:, 1]) * k])).astype(int).tolist()
            out.append(f"PU{q[0][0]},{q[0][1]};")
            out.append("PD" + ",".join(f"{x},{y}" for x, y in q[1:]) + ";")
    out.append("PU0,%d;SP0;" % int(round(h * k)))
    return "\n".join(out) + "\n"
