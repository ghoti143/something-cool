#!/usr/bin/env python3
"""Boot 512-byte images in QEMU with no display and look at what they draw.

Standard library only. QEMU is driven over QMP (its JSON control socket):
the machine is started headless and asked for a `screendump` (a PPM file of
the emulated VGA screen) every half second until the demo's picture is up,
then a few more times a second apart. For each image we check that

  * the screen really is in the 320x200 graphics mode the demo asked for,
  * the picture is not blank (at least 16 distinct colours on screen),
  * the picture changes between dumps (the demo is animating, not hung).

Usage:
  boot_test.py IMAGE [IMAGE...]          run the checks, exit 1 on any failure
  boot_test.py --save DIR IMAGE ...      also keep the frames as 320x200 PPMs

If QEMU is not installed the script says so and exits 0 (the size and
signature checks, which need no emulator, live in test_images.py).
"""
import argparse
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor

QEMU_NAMES = ("qemu-system-i386", "qemu-system-x86_64")
MIN_COLOURS = 16          # fewer distinct colours than this counts as blank
MIN_CHANGED = 640         # pixels (1% of the screen) that must differ per frame


def find_qemu():
    for name in QEMU_NAMES:
        path = shutil.which(name)
        if path:
            return path
    return None


class QMP:
    """Just enough of the QEMU Machine Protocol: send a command, get the reply."""

    def __init__(self, path, timeout=20.0):
        deadline = time.time() + timeout
        while True:
            self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                self.sock.connect(path)
                break
            except OSError:
                self.sock.close()
                if time.time() > deadline:
                    raise
                time.sleep(0.05)
        self.sock.settimeout(timeout)
        self.buf = b""
        self._read()                      # greeting banner
        self.cmd("qmp_capabilities")      # leave negotiation mode

    def _read(self):
        while b"\n" not in self.buf:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise RuntimeError("QEMU closed the control socket")
            self.buf += chunk
        line, self.buf = self.buf.split(b"\n", 1)
        return json.loads(line)

    def cmd(self, name, **args):
        msg = {"execute": name}
        if args:
            msg["arguments"] = args
        self.sock.sendall(json.dumps(msg).encode() + b"\n")
        while True:
            reply = self._read()
            if "event" in reply:          # asynchronous notices: not our answer
                continue
            if "error" in reply:
                raise RuntimeError(f"QMP {name}: {reply['error']}")
            return reply.get("return")


# ---- pictures ------------------------------------------------------------------
# A frame is a tuple (width, height, rgb) with rgb = width*height*3 bytes.

def parse_ppm(data):
    """Parse a binary PPM (P6, 8 bits per channel)."""
    fields, pos = [], 0
    while len(fields) < 4:                # magic, width, height, maxval
        while data[pos:pos + 1].isspace():
            pos += 1
        if data[pos:pos + 1] == b"#":     # comment line
            pos = data.index(b"\n", pos) + 1
            continue
        end = pos
        while end < len(data) and not data[end:end + 1].isspace():
            end += 1
        if end == pos:
            raise ValueError("PPM header is cut short")
        fields.append(data[pos:end])
        pos = end
    if fields[0] != b"P6" or fields[3] != b"255":
        raise ValueError("not an 8-bit binary PPM")
    w, h = int(fields[1]), int(fields[2])
    rgb = data[pos + 1:pos + 1 + w * h * 3]   # one whitespace byte, then pixels
    if len(rgb) != w * h * 3:
        raise ValueError("PPM pixel data is cut short")
    return w, h, rgb


def format_ppm(frame):
    w, h, rgb = frame
    return b"P6\n%d %d\n255\n" % (w, h) + rgb


def undouble(frame):
    """QEMU shows mode 13h the way a VGA monitor does: 640x400, every pixel
    drawn twice across and every line drawn twice down. If the frame is such
    a doubling, return the underlying 320x200 picture; otherwise return the
    frame unchanged.

    Only the sideways doubling is required to be exact. The two copies of a
    line are drawn one after the other while the demo keeps running, so a
    demo that is mid-way through repainting may legitimately differ between
    them ("tearing"); we keep the first copy of each line."""
    w, h, rgb = frame
    if (w, h) != (640, 400):
        return frame
    out = bytearray()
    stride = w * 3
    for y in range(0, h, 2):
        row = rgb[y * stride:(y + 1) * stride]
        px = [row[x:x + 3] for x in range(0, stride, 3)]
        if px[0::2] != px[1::2]:
            return frame                  # columns differ: a real 640x400 picture
        out += b"".join(px[0::2])
    return w // 2, h // 2, bytes(out)


def count_colours(frame):
    rgb = frame[2]
    return len({rgb[p:p + 3] for p in range(0, len(rgb), 3)})


def pixels_changed(a, b):
    if a[:2] != b[:2]:
        return a[0] * a[1]
    ra, rb = a[2], b[2]
    return sum(1 for p in range(0, len(ra), 3) if ra[p:p + 3] != rb[p:p + 3])


def looks_alive(frame):
    """True once the demo's own picture is on screen."""
    return frame[:2] == (320, 200) and count_colours(frame) >= MIN_COLOURS


def check(frames):
    """Judge a list of frames. Returns (problems, changed_pixel_counts)."""
    problems = []
    if not frames:
        return ["no frames captured"], []
    for i, frame in enumerate(frames):
        w, h, _ = frame
        if (w, h) != (320, 200):
            problems.append(f"frame {i}: screen is {w}x{h}, not 320x200 "
                            "(the image never switched to mode 13h)")
            return problems, []
        n = count_colours(frame)
        if n < MIN_COLOURS:
            problems.append(f"frame {i}: only {n} distinct colours (blank screen?)")
    changed = [pixels_changed(a, b) for a, b in zip(frames, frames[1:])]
    for i, n in enumerate(changed):
        if n < MIN_CHANGED:
            problems.append(f"frames {i} and {i + 1}: only {n} pixels differ "
                            "(not animating?)")
    if len(frames) < 2:
        problems.append("need at least two frames to see animation")
    return problems, changed


# ---- driving QEMU --------------------------------------------------------------

def capture(qemu, image, frames=3, interval=1.0, timeout=25.0):
    """Boot `image`; wait until its picture is up; return `frames` screen dumps
    taken `interval` seconds apart, plus the seconds it took to come up.
    If the picture never comes up, returns the last two dumps seen so the
    caller can say what was on screen instead."""
    with tempfile.TemporaryDirectory(prefix="bs") as tmp:
        sock = os.path.join(tmp, "qmp")       # unix socket paths must be short
        dump = os.path.join(tmp, "dump.ppm")
        proc = subprocess.Popen(
            [qemu,
             "-display", "none",              # no window: we only want pixels
             "-accel", "tcg",                 # software CPU: works anywhere
             "-m", "16",
             "-drive", f"format=raw,if=floppy,file={image},readonly=on",
             "-boot", "a",
             "-net", "none",
             "-qmp", f"unix:{sock},server=on,wait=off"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            qmp = QMP(sock)

            def shot():
                qmp.cmd("screendump", filename=dump)
                with open(dump, "rb") as f:
                    return undouble(parse_ppm(f.read()))

            start = time.time()
            seen = []
            while True:
                time.sleep(0.5)
                seen = (seen + [shot()])[-2:]
                if looks_alive(seen[-1]):
                    break
                if time.time() - start > timeout:
                    return seen, None         # never came up
            up = time.time() - start
            time.sleep(0.5)                   # let start-up transients settle
            out = [shot()]
            for _ in range(frames - 1):
                time.sleep(interval)
                out.append(shot())
            qmp.cmd("quit")
            return out, up
        finally:
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()                   # only ever the process we started
                proc.wait()


def run_one(qemu, image, args):
    frames, up = capture(qemu, image, args.frames, args.interval, args.timeout)
    problems, changed = check(frames)
    if up is None:
        problems.insert(0, f"no picture after {args.timeout:.0f} s")
    return image, frames, up, problems, changed


def main(argv=None):
    ap = argparse.ArgumentParser(
        description="Boot 512-byte images headless in QEMU and check that each "
                    "one draws a changing 320x200 picture.")
    ap.add_argument("images", nargs="+", help="boot sector image files")
    ap.add_argument("--frames", type=int, default=3,
                    help="screen dumps to take per image (default %(default)s)")
    ap.add_argument("--interval", type=float, default=1.0,
                    help="seconds between dumps (default %(default)s)")
    ap.add_argument("--timeout", type=float, default=25.0,
                    help="seconds to wait for a picture (default %(default)s)")
    ap.add_argument("--jobs", type=int, default=2,
                    help="emulators to run at once (default %(default)s)")
    ap.add_argument("--save", metavar="DIR",
                    help="write the frames to DIR as NAME-0.ppm, NAME-1.ppm, ...")
    args = ap.parse_args(argv)
    if args.frames < 2:
        ap.error("--frames must be at least 2 (one frame cannot show motion)")

    for image in args.images:
        if not os.path.isfile(image):
            print(f"error: {image}: no such file (run `make` first?)", file=sys.stderr)
            return 2

    qemu = find_qemu()
    if not qemu:
        print("SKIP  emulator test: neither qemu-system-i386 nor qemu-system-x86_64")
        print("      is installed, so nothing was booted. Install QEMU (Debian or")
        print("      Ubuntu: sudo apt-get install qemu-system-x86) and run again.")
        return 0

    if args.save:
        os.makedirs(args.save, exist_ok=True)
    failed = False
    with ThreadPoolExecutor(max_workers=max(1, args.jobs)) as pool:
        results = list(pool.map(lambda im: run_one(qemu, im, args), args.images))
    for image, frames, up, problems, changed in results:
        name = os.path.splitext(os.path.basename(image))[0]
        if args.save:
            for i, frame in enumerate(frames):
                with open(os.path.join(args.save, f"{name}-{i}.ppm"), "wb") as f:
                    f.write(format_ppm(frame))
        if problems:
            failed = True
            print(f"FAIL  {image}")
            for p in problems:
                print(f"      {p}")
        else:
            moved = ", ".join(f"{100 * c / 64000:.0f}%" for c in changed)
            print(f"ok    {name:<8} picture up {up:.1f} s after power-on, 320x200, "
                  f"{count_colours(frames[-1])} colours, changed between frames: {moved}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
