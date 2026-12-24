#!/usr/bin/env python3
"""Compose docs/hero.jpg from real program output.

Everything in the picture comes from the hashlife binary: the pixels are PNGs
written by `hashlife render`, and every number in the caption is parsed from
`hashlife run` at the moment this script runs.  The script only arranges
them, enlarges the inset, and adds a soft glow so single-pixel cells survive
JPEG compression.

Usage: python3 docs/make_hero.py        (needs Pillow; run `make build` first)
"""
import os, re, subprocess, tempfile
from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
BIN = os.path.join(HERE, "..", "target", "release", "hashlife")
W, H = 1600, 900
GEN = "8192"


def run(*args):
    return subprocess.run([BIN, *args], check=True, capture_output=True, text=True).stdout


def stat(text, key):
    return re.search(r"^" + key + r"\s+(.*)$", text, re.M).group(1).strip()


def render(tmp, name, *args):
    path = os.path.join(tmp, name)
    run("render", "breeder", "-g", GEN, "-o", path, *args)
    return Image.open(path).convert("RGB")


BG = (6, 9, 20)  # the renderer's background colour


def glow(im, radius, strength):
    """Add a blurred copy of the lit pixels (background removed) on top."""
    lit = ImageChops.subtract(im, Image.new("RGB", im.size, BG))
    blur = lit.filter(ImageFilter.GaussianBlur(radius)).point(lambda v: min(255, int(v * strength)))
    return ImageChops.add(im, blur)


def font(size, bold=False):
    name = "DejaVuSansMono-Bold.ttf" if bold else "DejaVuSansMono.ttf"
    return ImageFont.truetype("/usr/share/fonts/truetype/dejavu/" + name, size)


def main():
    with tempfile.TemporaryDirectory() as tmp:
        # Main picture: the trail of glider guns and the gliders they fire, 2 cells per pixel.
        main_im = render(tmp, "main.png", "--zoom", "1", "--center", "3150,-560", "--width", str(W), "--height", str(H))
        # Inset: the puffer fleet at the head, one cell per pixel, enlarged 2x.
        inset = render(tmp, "inset.png", "--zoom", "0", "--center", "4380,0", "--width", "264", "--height", "124")
    now = run("run", "breeder", "-g", GEN)
    far = run("run", "breeder", "-g", "10^12")
    gun = run("run", "gun", "-g", "10^15")

    im = glow(main_im, 1.6, 1.5)
    im = glow(im, 8, 0.9)
    d = ImageDraw.Draw(im)

    inset = inset.resize((inset.width * 2, inset.height * 2), Image.NEAREST)
    inset = glow(inset, 1.5, 0.6)
    ix, iy = W - inset.width - 60, 352
    im.paste(inset, (ix, iy))
    d.rectangle([ix - 1, iy - 1, ix + inset.width, iy + inset.height], outline=(70, 96, 150))
    d.text((ix, iy + inset.height + 8), "the puffer fleet at the head, 1 cell = 2 px", font=font(15), fill=(130, 150, 190))
    # Pointer from the inset to where the fleet is in the main picture.
    d.line([(ix + inset.width - 90, iy + inset.height + 32), (1420, 672)], fill=(70, 96, 150), width=1)

    x, y = 728, 40
    d.text((x, y), "HASHLIFE", font=font(54, True), fill=(255, 244, 228))
    d.text((x + 2, y + 68), "Conway's Game of Life, skipping through time", font=font(22), fill=(252, 200, 76))
    lines = [
        ("shown", f"Gosper's breeder at generation {stat(now, 'generation')}"),
        ("", f"{stat(now, 'population')} live cells, 2 cells per pixel"),
        ("then", f"generation 10^12 in {stat(far, 'time')}"),
        ("", f"population {stat(far, 'population')}"),
        ("also", f"glider gun at generation 10^15 in {stat(gun, 'time')}"),
        ("", f"population {stat(gun, 'population')}"),
    ]
    y += 118
    for key, text in lines:
        if key:
            y += 8
            d.text((x + 2, y), key, font=font(17, True), fill=(44, 176, 244))
        d.text((x + 80, y), text, font=font(17), fill=(214, 222, 240))
        y += 25
    im.save(os.path.join(HERE, "hero.jpg"), quality=86)
    print("wrote docs/hero.jpg")
    for label, text in (("breeder now", now), ("breeder 10^12", far), ("gun 10^15", gun)):
        print(f"-- {label}\n{text}", end="")


if __name__ == "__main__":
    main()
