#!/usr/bin/env python3
"""Build docs/hero.jpg (and docs/examples.png) from real compiler output.

Nothing in the picture is typed in by hand: the source excerpt is read from
examples/mandelbrot.mote, the picture is what the compiled executable prints,
the hex bytes are the start of that executable, and the numbers are measured
while this script runs.

    usage: python3 docs/make_hero.py      (run `make build` first, or use `make hero`)
"""
import os
import re
import subprocess
import sys

from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import ansi2png  # noqa: E402

MOTE = os.path.join(ROOT, "target", "release", "mote")
BUILD = os.path.join(ROOT, "build")

BG = (13, 17, 23)
PANEL = (22, 27, 34)
EDGE = (48, 54, 61)
TEXT = (201, 209, 217)
DIM = (125, 133, 144)
ACCENT = (255, 184, 76)
KEYWORD = (255, 123, 114)
NUMBER = (121, 192, 255)
STRING = (165, 214, 255)
COMMENT = (110, 118, 129)
CALL = (210, 168, 255)

KEYWORDS = {"fn", "let", "if", "else", "while", "for", "in", "return", "break", "continue",
            "and", "or", "not"}


def compile_example(name):
    """Compile an example; returns (path, size in bytes, best compile time in microseconds)."""
    src = os.path.join(ROOT, "examples", name + ".mote")
    out = os.path.join(BUILD, name)
    best = None
    for _ in range(15):
        r = subprocess.run([MOTE, "--time", src, "-o", out], capture_output=True, text=True, check=True)
        m = re.search(r"^  total\s+([\d.]+) (us|ms)", r.stderr, re.M)
        t = float(m.group(1)) * (1000 if m.group(2) == "ms" else 1)
        best = t if best is None else min(best, t)
    return out, os.path.getsize(out), best


def run(path, *args):
    return subprocess.run([path, *map(str, args)], capture_output=True, check=True).stdout.decode("utf-8")


def highlight(line):
    """Split a source line into (text, colour) pieces."""
    pieces = []
    token = re.compile(r"(#.*$)|(\"(?:\\.|[^\"\\])*\")|(\b\d[\d_.]*(?:e-?\d+)?\b)|([A-Za-z_]\w*)|(\s+|.)")
    for m in token.finditer(line):
        comment, string, number, word, other = m.groups()
        if comment:
            pieces.append((comment, COMMENT))
        elif string:
            pieces.append((string, STRING))
        elif number:
            pieces.append((number, NUMBER))
        elif word:
            rest = line[m.end():]
            if word in KEYWORDS:
                pieces.append((word, KEYWORD))
            elif rest.startswith("("):
                pieces.append((word, CALL))
            else:
                pieces.append((word, TEXT))
        else:
            pieces.append((other, TEXT))
    return pieces


def excerpt(path, starts):
    """The functions whose first lines start with the given prefixes, with a
    gap marker between them."""
    lines = open(path, encoding="utf-8").read().split("\n")
    out = []
    for prefix in starts:
        i = next(k for k, l in enumerate(lines) if l.startswith(prefix))
        # Include the comment block directly above the function.
        while i > 0 and lines[i - 1].startswith("#"):
            i -= 1
        j = next(k for k in range(i, len(lines)) if lines[k] == "}")
        if out:
            out.append(None)
        out.extend((k + 1, lines[k]) for k in range(i, j + 1))
    return out


def panel(draw, box, title, font):
    x0, y0, x1, y1 = box
    draw.rounded_rectangle(box, radius=10, fill=PANEL, outline=EDGE)
    draw.line([x0, y0 + 34, x1, y0 + 34], fill=EDGE)
    for k, colour in enumerate([(255, 95, 86), (255, 189, 46), (39, 201, 63)]):
        draw.ellipse([x0 + 14 + 20 * k, y0 + 11, x0 + 26 + 20 * k, y0 + 23], fill=colour)
    draw.text((x0 + 84, y0 + 8), title, font=font, fill=DIM)


def main():
    os.makedirs(BUILD, exist_ok=True)
    regular = ansi2png.find_font()
    bold = ansi2png.find_font(bold=True)
    f_code = ImageFont.truetype(regular, 13)
    f_small = ImageFont.truetype(regular, 14)
    f_title = ImageFont.truetype(regular, 15)
    f_big = ImageFont.truetype(bold, 40)
    f_label = ImageFont.truetype(regular, 16)
    f_head = ImageFont.truetype(bold, 26)

    exe, size, micros = compile_example("mandelbrot")
    hello_exe, hello_size, hello_micros = compile_example("hello")
    source_path = os.path.join(ROOT, "examples", "mandelbrot.mote")
    source_lines = len(open(source_path, encoding="utf-8").read().splitlines())

    W, H = 1600, 900
    img = Image.new("RGB", (W, H), BG)
    draw = ImageDraw.Draw(img)

    # ----- right: what the executable prints ---------------------------------
    # A small font: each character cell is 5 x 10 pixels, so each half-block
    # "pixel" is 5 x 5.
    cell = (5, 10)
    cols, rows = 186, 66
    shot = ansi2png.render(run(exe, cols, rows), cell, PANEL, regular)
    right = (W - 40 - shot.width - 24, 96, W - 40, 96 + 34 + shot.height + 24)
    panel(draw, right, f"$ mote mandelbrot.mote && ./mandelbrot {cols} {rows}", f_title)
    img.paste(shot, (right[0] + 12, right[1] + 34 + 12))

    # ----- left: the source that was compiled --------------------------------
    left = (40, 96, right[0] - 24, right[3])
    panel(draw, left, f"examples/mandelbrot.mote  ({source_lines} lines, excerpt)", f_title)
    y = left[1] + 46
    line_h = 17
    char_w = f_code.getlength("M")
    max_chars = int((left[2] - left[0] - 62) / char_w)
    for item in excerpt(source_path, ["fn sample", "fn main"]):
        if y + line_h > left[3] - 8:
            break
        if item is None:
            draw.text((left[0] + 50, y), "⋮", font=f_code, fill=DIM)
            y += line_h
            continue
        number, text = item
        draw.text((left[0] + 12, y), f"{number:>3}", font=f_code, fill=COMMENT)
        x = left[0] + 50
        used = 0
        for piece, colour in highlight(text):
            piece = piece[:max(0, max_chars - used)]
            if not piece:
                break
            f = ansi2png.font_for(piece[0], 13, regular, f_code) if not piece.isascii() else f_code
            draw.text((x, y), piece, font=f, fill=colour)
            x += char_w * len(piece)
            used += len(piece)
        y += line_h

    # ----- top: title ---------------------------------------------------------
    draw.text((40, 28), "Mote", font=f_big, fill=ACCENT)
    draw.text((160, 42), "a tiny compiler that writes Linux executables by itself",
              font=f_head, fill=TEXT)

    # ----- bottom: measured facts and the first bytes of the file -------------
    y0 = right[3] + 22
    facts = [
        (f"{size:,} bytes", "the whole executable"),
        (f"{micros / 1000:.2f} ms", "to compile it"),
        (f"{hello_size} bytes", "hello world"),
        ("0", "assemblers, linkers, libcs"),
    ]
    x = 40
    for value, label in facts:
        draw.text((x, y0), value, font=f_head, fill=ACCENT)
        draw.text((x, y0 + 34), label, font=f_label, fill=DIM)
        x += max(draw.textlength(value, font=f_head), draw.textlength(label, font=f_label)) + 44

    data = open(exe, "rb").read()
    for row in range(3):
        chunk = data[row * 24:(row + 1) * 24]
        text = " ".join(f"{b:02x}" for b in chunk)
        draw.text((x + 10, y0 + 2 + row * 19), text, font=f_small, fill=COMMENT if row else DIM)

    img.save(os.path.join(HERE, "hero.jpg"), quality=90, optimize=True)
    print(f"docs/hero.jpg: mandelbrot is {size} bytes, compiled in {micros:.0f} us; hello is {hello_size} bytes")

    # ----- a second picture: other examples -----------------------------------
    tiles = []
    for name, args, cell in [("mandelbrot", (140, 44, 1), (4, 8)), ("mandelbrot", (140, 44, 2), (4, 8)),
                             ("maze", (7, 17, 10), (8, 16)), ("ripples", (120, 3, 140, 44), (4, 8))]:
        path, _, _ = compile_example(name)
        text = run(path, *args)
        if name == "maze":
            text = "\n".join(text.split("\n")[:-2]) + "\n"      # drop the caption line
        tiles.append(ansi2png.render(text, cell, BG, regular))
    tw, th = 560, 352
    sheet = Image.new("RGB", (2 * tw + 36, 2 * th + 36), BG)
    for k, tile in enumerate(tiles):
        tile = tile.crop((0, 0, min(tile.width, tw), min(tile.height, th)))
        sheet.paste(tile, (12 + (k % 2) * (tw + 12), 12 + (k // 2) * (th + 12)))
    sheet.save(os.path.join(HERE, "examples.png"), optimize=True)
    print("docs/examples.png: mandelbrot views 1 and 2, maze, ripples")


if __name__ == "__main__":
    main()
