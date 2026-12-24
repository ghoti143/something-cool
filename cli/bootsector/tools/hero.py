#!/usr/bin/env python3
"""Re-create the pictures in docs/ from real emulator output.

Boots each image headless in QEMU (through test/boot_test.py), takes screen
dumps, and writes:

  docs/NAME.png    one frame per demo, enlarged 2x with nearest-neighbour
                   sampling so every emulated pixel stays a crisp square
  docs/hero.jpg    1600x900: the four frames plus the hexdump of islands.img

Nothing here is drawn by hand: the frames are the emulator's framebuffer and
the hexdump is read from the image file. Needs QEMU and Pillow; this is a
maintainer tool, not needed to build, test or run the demos.

Usage: hero.py BUILD_DIR DOCS_DIR
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "test"))
sys.path.insert(0, HERE)

import boot_test  # noqa: E402
import info       # noqa: E402

try:
    from PIL import Image, ImageDraw, ImageFont
except ImportError:
    sys.exit("hero.py needs Pillow (pip install pillow)")

# demo -> (caption, which of the captured frames to show).
# Frames are taken 1.5 s apart starting about 1 s after the picture comes up.
DEMOS = [
    ("plasma", "PLASMA", 1),
    ("fire", "FIRE", 3),
    ("tunnel", "TUNNEL", 2),
    ("islands", "ISLANDS", 5),
]
FRAMES, INTERVAL = 6, 1.5
FONTS = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
    "/usr/share/fonts/dejavu/DejaVuSansMono.ttf",
    "/usr/share/fonts/TTF/DejaVuSansMono.ttf",
    "/System/Library/Fonts/Menlo.ttc",
]

BG = (10, 11, 16)
INK = (214, 219, 230)
DIM = (92, 99, 118)
ACCENT = (255, 176, 64)


def font(size):
    for path in FONTS:
        if os.path.isfile(path):
            return ImageFont.truetype(path, size)
    sys.exit("hero.py: no monospace TrueType font found (looked for DejaVu Sans Mono)")


def to_image(frame):
    w, h, rgb = frame
    return Image.frombytes("RGB", (w, h), rgb)


def main(build, docs):
    qemu = boot_test.find_qemu()
    if not qemu:
        sys.exit("hero.py needs QEMU to capture real frames")
    os.makedirs(docs, exist_ok=True)

    shots = {}
    for name, _, pick in DEMOS:
        image = os.path.join(build, name + ".img")
        frames, up = boot_test.capture(qemu, image, FRAMES, INTERVAL)
        problems, _ = boot_test.check(frames)
        if up is None or problems:
            sys.exit(f"hero.py: {name} did not run properly: {problems}")
        for i, frame in enumerate(frames):          # keep all, for choosing
            to_image(frame).save(os.path.join(build, f"cand-{name}-{i}.png"))
        shots[name] = to_image(frames[pick])
        big = shots[name].resize((640, 400), Image.NEAREST)
        big.save(os.path.join(docs, name + ".png"), optimize=True)
        print(f"{name}: picture up after {up:.1f} s, wrote {docs}/{name}.png")

    # ---- hero: 2x2 frames at exactly 2x on the left, hexdump on the right ----
    W, H = 1600, 900
    hero = Image.new("RGB", (W, H), BG)
    draw = ImageDraw.Draw(hero)
    title, small, label, mono = font(30), font(15), font(17), font(13)

    left, top, gap = 20, 66, 8
    draw.text((left, 16), "BOOT SECTOR", font=title, fill=INK)
    draw.text((left + 236, 28),
              "four programs, 512 bytes each, no operating system: frames captured from QEMU",
              font=small, fill=DIM)
    for i, (name, caption, _) in enumerate(DEMOS):
        x = left + (i % 2) * (640 + gap)
        y = top + (i // 2) * (400 + gap)
        hero.paste(shots[name].resize((640, 400), Image.NEAREST), (x, y))
        code = os.path.getsize(os.path.join(build, name + ".code"))
        text = f" {caption}  {code} bytes "
        tw = draw.textlength(text, font=label)
        draw.rectangle([x, y + 400 - 26, x + tw + 4, y + 400], fill=BG)
        draw.text((x + 2, y + 400 - 23), text, font=label, fill=ACCENT)

    # Hexdump of the fullest image, 8 bytes per line so it fits the column.
    with open(os.path.join(build, "islands.img"), "rb") as f:
        data = f.read()
    code_len = os.path.getsize(os.path.join(build, "islands.code"))
    hx = left + 2 * 640 + gap + 22
    draw.text((hx, 22), "islands.img, every byte", font=small, fill=INK)
    draw.text((hx, 42), "of it:", font=small, fill=INK)
    line_h = (H - top - 14) / 64
    adv = draw.textlength("0", font=mono)
    for row in range(64):
        y = top + row * line_h
        draw.text((hx, y), f"{row * 8:03x}", font=mono, fill=DIM)
        for col in range(8):
            off = row * 8 + col
            if off >= 510:
                colour = ACCENT                  # the 55 AA signature
            elif off >= code_len:
                colour = DIM                     # zero padding
            else:
                colour = INK
            draw.text((hx + (4 + col * 3) * adv, y), f"{data[off]:02x}", font=mono, fill=colour)

    hero.save(os.path.join(docs, "hero.jpg"), quality=92, subsampling=0)
    print(f"wrote {docs}/hero.jpg")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        print(__doc__.strip(), file=sys.stderr)
        sys.exit(2)
    main(sys.argv[1], sys.argv[2])
