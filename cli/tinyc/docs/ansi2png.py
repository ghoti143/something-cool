#!/usr/bin/env python3
"""Render ANSI-coloured terminal output to a PNG.

A documentation tool only: the compiler does not need it.  It understands the
SGR colour sequences the example programs print (24-bit, 256-colour and the
16 basic colours) and the cursor-home / clear-screen sequences of the
animated example, and draws text with a monospace font found on the machine.
Block characters are drawn as exact rectangles, the way a good terminal does,
so pictures made of half blocks have no seams.

    usage: ansi2png.py [--cell WxH] [--bg RRGGBB] output.png < terminal-output
"""
import re
import subprocess
import sys

from PIL import Image, ImageDraw, ImageFont

BASIC = [(0, 0, 0), (205, 49, 49), (13, 188, 121), (229, 229, 16), (36, 114, 200),
         (188, 63, 188), (17, 168, 205), (229, 229, 229)]
BRIGHT = [(102, 102, 102), (241, 76, 76), (35, 209, 139), (245, 245, 67), (59, 142, 234),
          (214, 112, 214), (41, 184, 219), (255, 255, 255)]
DEFAULT_FG = (212, 212, 212)


def find_font(bold=False):
    """Ask fontconfig for a monospace font; prefer JetBrains Mono, then DejaVu."""
    style = "Bold" if bold else "Regular"
    for family in ("JetBrains Mono", "DejaVu Sans Mono", "Liberation Mono", "monospace"):
        try:
            out = subprocess.run(["fc-match", "-f", "%{file}", f"{family}:style={style}"],
                                 capture_output=True, text=True, check=True).stdout.strip()
        except (OSError, subprocess.CalledProcessError):
            continue
        if out and (family == "monospace" or family.split()[0].lower() in out.lower()):
            return out
    raise SystemExit("no monospace font found (is fontconfig installed?)")


_fallback = {}


def font_for(char, size, main_file, main_font):
    """The main font, or for a character it lacks, one fontconfig says has it."""
    if ord(char) < 0x250 or 0x2500 <= ord(char) < 0x25A0:
        return main_font
    if char not in _fallback:
        try:
            f = subprocess.run(["fc-match", "-f", "%{file}", f"JetBrains Mono:charset={ord(char):x}"],
                               capture_output=True, text=True, check=True).stdout.strip()
            _fallback[char] = main_font if f == main_file else ImageFont.truetype(f, size)
        except (OSError, subprocess.CalledProcessError):
            _fallback[char] = main_font
    return _fallback[char]


def xterm256(n):
    if n < 8:
        return BASIC[n]
    if n < 16:
        return BRIGHT[n - 8]
    if n < 232:
        n -= 16
        levels = [0, 95, 135, 175, 215, 255]
        return (levels[n // 36], levels[n // 6 % 6], levels[n % 6])
    v = 8 + 10 * (n - 232)
    return (v, v, v)


def parse(text):
    """Return a grid: list of rows, each a list of (char, fg, bg) cells."""
    rows = [[]]
    r = c = 0
    fg, bg = DEFAULT_FG, None

    def put(ch):
        nonlocal c
        while len(rows) <= r:
            rows.append([])
        row = rows[r]
        while len(row) <= c:
            row.append((" ", DEFAULT_FG, None))
        row[c] = (ch, fg, bg)
        c += 1

    i = 0
    for m in re.finditer(r"\x1b\[([0-9;?]*)([A-Za-z])|\n|\r", text):
        for ch in text[i:m.start()]:
            put(ch)
        i = m.end()
        if m.group(0) == "\n":
            r += 1
            c = 0
            continue
        if m.group(0) == "\r":
            c = 0
            continue
        args, cmd = m.group(1), m.group(2)
        if cmd == "H":                      # cursor home: start overwriting
            r = c = 0
        elif cmd == "J":                    # clear screen
            rows = [[]]
        elif cmd == "m":
            p = [int(x) if x else 0 for x in args.split(";")] if args else [0]
            k = 0
            while k < len(p):
                v = p[k]
                if v == 0:
                    fg, bg = DEFAULT_FG, None
                elif 30 <= v <= 37:
                    fg = BASIC[v - 30]
                elif 90 <= v <= 97:
                    fg = BRIGHT[v - 90]
                elif 40 <= v <= 47:
                    bg = BASIC[v - 40]
                elif 100 <= v <= 107:
                    bg = BRIGHT[v - 100]
                elif v == 39:
                    fg = DEFAULT_FG
                elif v == 49:
                    bg = None
                elif v in (38, 48) and k + 1 < len(p):
                    if p[k + 1] == 2 and k + 4 < len(p):
                        col = tuple(p[k + 2:k + 5])
                        k += 4
                    elif p[k + 1] == 5 and k + 2 < len(p):
                        col = xterm256(p[k + 2])
                        k += 2
                    else:
                        break
                    if v == 38:
                        fg = col
                    else:
                        bg = col
                k += 1
    for ch in text[i:]:
        put(ch)
    while rows and not rows[-1]:
        rows.pop()
    return rows


def render(text, cell=(10, 20), background=(13, 17, 23), font_file=None):
    """Draw ANSI text; returns a PIL image exactly cols*cell_w by rows*cell_h."""
    grid = parse(text)
    cw, ch = cell
    cols = max((len(row) for row in grid), default=1)
    img = Image.new("RGB", (max(cols, 1) * cw, max(len(grid), 1) * ch), background)
    draw = ImageDraw.Draw(img)
    font_file = font_file or find_font()
    font = ImageFont.truetype(font_file, int(ch * 0.78))
    base = (ch - int(ch * 0.78) * 1.2) / 2
    for y, row in enumerate(grid):
        for x, (char, fg, bg) in enumerate(row):
            x0, y0 = x * cw, y * ch
            if bg is not None:
                draw.rectangle([x0, y0, x0 + cw - 1, y0 + ch - 1], fill=bg)
            if char == " ":
                continue
            if char == "\u2580":            # upper half block
                draw.rectangle([x0, y0, x0 + cw - 1, y0 + ch // 2 - 1], fill=fg)
            elif char == "\u2584":          # lower half block
                draw.rectangle([x0, y0 + ch // 2, x0 + cw - 1, y0 + ch - 1], fill=fg)
            elif char == "\u2588":          # full block
                draw.rectangle([x0, y0, x0 + cw - 1, y0 + ch - 1], fill=fg)
            else:
                f = font_for(char, int(ch * 0.78), font_file, font)
                draw.text((x0, y0 + base), char, font=f, fill=fg)
    return img


def main():
    args = sys.argv[1:]
    cell, bg = (10, 20), (13, 17, 23)
    while args and args[0].startswith("--"):
        if args[0] == "--cell" and len(args) > 1:
            w, h = args[1].lower().split("x")
            cell = (int(w), int(h))
        elif args[0] == "--bg" and len(args) > 1:
            bg = tuple(int(args[1][k:k + 2], 16) for k in (0, 2, 4))
        else:
            raise SystemExit(__doc__)
        args = args[2:]
    if len(args) != 1:
        raise SystemExit(__doc__)
    text = sys.stdin.buffer.read().decode("utf-8", "replace")
    render(text, cell, bg).save(args[0])


if __name__ == "__main__":
    main()
