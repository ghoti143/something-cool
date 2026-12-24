#!/usr/bin/env python3
"""Checks that need no emulator (standard library only).

  1. Every built image is a valid boot sector: exactly 512 bytes, ends in
     55 AA, and its code fits in the 510 bytes before that.
  2. The ready-made images in docs/images/ are byte-for-byte what the
     sources build today (so nobody boots a stale copy).
  3. The hexdump printed in the README is the real one.
  4. The frame-checking code used by the emulator test (PPM parsing,
     un-doubling QEMU's 640x400 output, blank and motion detection) gives
     the right verdict on hand-made frames, including the failure cases.

Usage: test_images.py BUILD_DIR NAME [NAME...]
"""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(ROOT, "tools"))

import boot_test  # noqa: E402
import info       # noqa: E402

BUILD = None
NAMES = []


def read(path):
    with open(path, "rb") as f:
        return f.read()


class Images(unittest.TestCase):
    def test_each_image_is_a_boot_sector(self):
        for name in NAMES:
            with self.subTest(demo=name):
                img = read(os.path.join(BUILD, name + ".img"))
                code = read(os.path.join(BUILD, name + ".code"))
                self.assertEqual(len(img), 512, "image must be exactly one sector")
                self.assertEqual(img[510:], b"\x55\xaa", "missing boot signature")
                self.assertLessEqual(len(code), 510, "code does not fit")
                self.assertGreater(len(code), 0)
                # The image is the code, zero padding, then the signature.
                self.assertEqual(img[:len(code)], code)
                self.assertEqual(img[len(code):510], bytes(510 - len(code)))

    def test_demos_are_different_programs(self):
        codes = {read(os.path.join(BUILD, n + ".code")) for n in NAMES}
        self.assertEqual(len(codes), len(NAMES))

    def test_committed_images_match_the_sources(self):
        for name in NAMES:
            with self.subTest(demo=name):
                shipped = os.path.join(ROOT, "docs", "images", name + ".img")
                self.assertTrue(os.path.isfile(shipped), f"{shipped} is missing")
                self.assertEqual(read(shipped), read(os.path.join(BUILD, name + ".img")),
                                 "docs/images copy is stale: run `make images`")

    def test_readme_hexdump_is_real(self):
        with open(os.path.join(ROOT, "README.md"), encoding="utf-8") as f:
            readme = f.read()
        dump = "\n".join(info.hexdump(read(os.path.join(BUILD, "islands.img"))))
        self.assertIn(dump, readme, "README hexdump differs from build/islands.img")

    def test_readme_size_table_is_real(self):
        with open(os.path.join(ROOT, "README.md"), encoding="utf-8") as f:
            readme = f.read()
        for name, _, code, free in info.size_rows(BUILD, NAMES):
            with self.subTest(demo=name):
                self.assertRegex(readme, rf"\|\s*`{name}`.*\|\s*{code}\s*\|\s*{free}\s*\|")


class Hexdump(unittest.TestCase):
    def test_format(self):
        lines = info.hexdump(bytes(range(0x30, 0x42)) + b"\x00\xff")
        self.assertEqual(lines[0],
                         "0000  30 31 32 33 34 35 36 37 38 39 3a 3b 3c 3d 3e 3f  |0123456789:;<=>?|")
        self.assertEqual(lines[1], "0010  40 41 00 ff" + " " * 38 + "|@A..|")

    def test_whole_sector_is_32_lines(self):
        self.assertEqual(len(info.hexdump(bytes(512))), 32)


def solid(w, h, colour):
    return (w, h, bytes(colour) * (w * h))


def gradient(w, h, shift=0):
    """A frame with 256 colours: grey level = (x + shift) mod 256."""
    row = b"".join(bytes([(x + shift) & 255] * 3) for x in range(w))
    return (w, h, row * h)


def doubled(frame):
    w, h, rgb = frame
    out = bytearray()
    for y in range(h):
        row = rgb[y * w * 3:(y + 1) * w * 3]
        wide = b"".join(row[x:x + 3] * 2 for x in range(0, len(row), 3))
        out += wide * 2
    return (w * 2, h * 2, bytes(out))


class FrameChecks(unittest.TestCase):
    def test_ppm_round_trip(self):
        frame = gradient(320, 200)
        self.assertEqual(boot_test.parse_ppm(boot_test.format_ppm(frame)), frame)

    def test_ppm_with_comment_and_odd_spacing(self):
        data = b"P6\n# made by hand\n2  1\n255\n" + bytes([1, 2, 3, 4, 5, 6])
        self.assertEqual(boot_test.parse_ppm(data), (2, 1, bytes([1, 2, 3, 4, 5, 6])))

    def test_ppm_rejects_truncated_and_wrong_type(self):
        with self.assertRaises(ValueError):
            boot_test.parse_ppm(b"P6\n2 2\n255\n" + bytes(5))
        with self.assertRaises(ValueError):
            boot_test.parse_ppm(b"P5\n2 2\n255\n" + bytes(4))

    def test_undouble_recovers_320x200(self):
        frame = gradient(320, 200, 7)
        self.assertEqual(boot_test.undouble(doubled(frame)), frame)

    def test_undouble_tolerates_tearing_between_line_copies(self):
        frame = gradient(320, 200, 7)
        w, h, rgb = doubled(frame)
        torn = bytearray(rgb)
        second_copy = 5 * w * 3            # line 5 = second copy of source line 2
        torn[second_copy:second_copy + w * 3] = bytes(w * 3)
        self.assertEqual(boot_test.undouble((w, h, bytes(torn))), frame)

    def test_undouble_leaves_real_640x400_alone(self):
        frame = gradient(640, 400)        # neighbours differ: not a doubling
        self.assertIs(boot_test.undouble(frame), frame)
        text = solid(720, 400, (0, 0, 0))  # BIOS text mode size
        self.assertIs(boot_test.undouble(text), text)

    def test_moving_picture_passes(self):
        frames = [gradient(320, 200, s) for s in (0, 5, 10)]
        problems, changed = boot_test.check(frames)
        self.assertEqual(problems, [])
        self.assertEqual(changed, [64000, 64000])

    def test_text_mode_fails(self):
        problems, _ = boot_test.check([solid(720, 400, (0, 0, 0))] * 2)
        self.assertTrue(any("720x400" in p for p in problems), problems)

    def test_blank_screen_fails(self):
        problems, _ = boot_test.check([solid(320, 200, (0, 0, 0))] * 2)
        self.assertTrue(any("blank" in p for p in problems), problems)

    def test_frozen_picture_fails(self):
        problems, _ = boot_test.check([gradient(320, 200)] * 3)
        self.assertTrue(any("not animating" in p for p in problems), problems)

    def test_single_frame_cannot_pass(self):
        problems, _ = boot_test.check([gradient(320, 200)])
        self.assertTrue(problems)

    def test_pixels_changed_counts_exactly(self):
        a = solid(320, 200, (1, 2, 3))
        rgb = bytearray(a[2])
        rgb[0:3] = b"\x09\x09\x09"
        rgb[-3:] = b"\x09\x09\x09"
        self.assertEqual(boot_test.pixels_changed(a, (320, 200, bytes(rgb))), 2)


if __name__ == "__main__":
    if len(sys.argv) < 3:
        print(__doc__.strip(), file=sys.stderr)
        sys.exit(2)
    BUILD, NAMES = sys.argv[1], sys.argv[2:]
    unittest.main(argv=[sys.argv[0]], verbosity=1)
