#!/usr/bin/env python3
"""Prove the emulator test can fail.

A test that only ever says "ok" proves nothing, so this boots two boot
sectors that are deliberately broken and insists that boot_test's checks
reject both:

  hang.asm    valid signature, but never leaves text mode
  still.asm   switches to 320x200 and draws 256 colours, then stops moving

Usage: duds.py BUILD_DIR       (expects BUILD_DIR/dud-hang.img, dud-still.img)
Skips, like boot_test.py, when QEMU is not installed.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import boot_test  # noqa: E402

EXPECT = {
    "dud-hang": "not 320x200",
    "dud-still": "not animating",
}


def main(build):
    qemu = boot_test.find_qemu()
    if not qemu:
        print("SKIP  broken-image test: QEMU is not installed.")
        return 0
    failed = False
    for name, wanted in EXPECT.items():
        image = os.path.join(build, name + ".img")
        # The hanging image never shows a picture, so give up on it quickly.
        frames, up = boot_test.capture(qemu, image, frames=2, interval=0.7, timeout=3.0)
        problems, _ = boot_test.check(frames)
        if any(wanted in p for p in problems):
            print(f"ok    {name:<9} correctly rejected: {problems[0]}")
        else:
            failed = True
            print(f"FAIL  {name}: expected a problem containing {wanted!r}, got {problems}")
    return 1 if failed else 0


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print(__doc__.strip(), file=sys.stderr)
        sys.exit(2)
    sys.exit(main(sys.argv[1]))
