#!/usr/bin/env python3
"""Measure how many frames per second each demo draws under QEMU.

The shipped images cannot tell us: they have no spare output channel. So
this assembles a measuring copy of each source with one extra instruction
at the top of the main loop,

        inc word [cs:0x500]        ; count frames in a free word of memory

boots it headless, and reads that word twice through QEMU's monitor, a few
seconds apart. It does this twice per demo: once as shipped (the loop
sleeps with `hlt` until the next timer tick, which caps the frame rate) and
once with the `hlt` removed, to show how fast the drawing code itself runs.

The numbers describe QEMU's software CPU on this machine, nothing else.

Usage: fps.py BUILD_DIR SRC_DIR NAME [NAME...]
"""
import os
import re
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "test"))
import boot_test  # noqa: E402

COUNTER = 0x500           # first free byte above the BIOS data area
WARMUP, WINDOW = 2.5, 3.0  # seconds before the first reading / between readings


def instrument(source, free_running):
    """Return the source with a frame counter added after the `frame:` line."""
    lines = source.split("\n")
    at = next(i for i, line in enumerate(lines) if line.startswith("frame:"))
    if free_running:
        # The frame-pacing hlt is the first one at or after the label.
        for i in range(at, len(lines)):
            new, n = re.subn(r"\bhlt\b", "nop", lines[i].split(";")[0], count=1)
            if n:
                lines[i] = new
                break
        else:
            raise ValueError("no hlt found in the main loop")
    lines.insert(at + 1, f"        inc word [cs:{COUNTER:#x}]")
    return "\n".join(lines)


def measure(qemu, image):
    with tempfile.TemporaryDirectory(prefix="bs") as tmp:
        sock = os.path.join(tmp, "qmp")
        proc = subprocess.Popen(
            [qemu, "-display", "none", "-accel", "tcg", "-m", "16",
             "-drive", f"format=raw,if=floppy,file={image},readonly=on",
             "-boot", "a", "-net", "none",
             "-qmp", f"unix:{sock},server=on,wait=off"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            qmp = boot_test.QMP(sock)

            def read():
                text = qmp.cmd("human-monitor-command",
                               **{"command-line": f"xp /1hx {COUNTER:#x}"})
                return int(text.split(":")[1], 16), time.time()

            time.sleep(WARMUP)
            a, ta = read()
            time.sleep(WINDOW)
            b, tb = read()
            qmp.cmd("quit")
            return ((b - a) & 0xFFFF) / (tb - ta)   # counter is 16 bits wide
        finally:
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


def main(build, src, names):
    qemu = boot_test.find_qemu()
    if not qemu:
        print("SKIP  QEMU is not installed, nothing to measure.")
        return 0
    print(f"{'demo':<10}{'as shipped':>12}{'without hlt':>14}   frames per second in QEMU (software CPU)")
    for name in names:
        with open(os.path.join(src, name + ".asm"), encoding="utf-8") as f:
            source = f.read()
        rates = []
        for free_running in (False, True):
            tag = "free" if free_running else "paced"
            asm = os.path.join(build, f"fps-{name}-{tag}.asm")
            img = os.path.join(build, f"fps-{name}-{tag}.img")
            with open(asm, "w", encoding="utf-8") as f:
                f.write(instrument(source, free_running))
            subprocess.check_call(["nasm", "-f", "bin", asm, "-o", img])
            rates.append(measure(qemu, img))
        print(f"{name:<10}{rates[0]:>12.1f}{rates[1]:>14.1f}")
    return 0


if __name__ == "__main__":
    if len(sys.argv) < 4:
        print(__doc__.strip(), file=sys.stderr)
        sys.exit(2)
    sys.exit(main(sys.argv[1], sys.argv[2], sys.argv[3:]))
