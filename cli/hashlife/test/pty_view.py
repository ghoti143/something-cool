#!/usr/bin/env python3
"""Drive the interactive viewer through a pseudo-terminal and check what it draws.

The Rust tests cannot press keys, so this script does: it starts
`hashlife view` on a pty, sends key presses, parses the frames that come back
(cursor-home + rows of text with colour escapes) and checks the status line and
picture after each action.  With --png DIR it also saves frames as images.

Usage: python3 test/pty_view.py [--png DIR]      (needs only Python 3; --png needs Pillow)
"""
import fcntl, os, pty, re, select, struct, sys, termios, time

BIN = os.path.join(os.path.dirname(__file__), "..", "target", "release", "hashlife")
SGR = re.compile(r"\x1b\[[0-9;?]*[a-zA-Z]")


class Viewer:
    def __init__(self, args, cols=100, rows=30):
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            os.execv(BIN, [BIN] + args)
        self.resize(cols, rows)
        self.buf = b""

    def resize(self, cols, rows):
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        self.cols, self.rows = cols, rows

    def pump(self, seconds):
        end = time.time() + seconds
        while time.time() < end:
            r, _, _ = select.select([self.fd], [], [], 0.02)
            if r:
                try:
                    self.buf += os.read(self.fd, 1 << 16)
                except OSError:
                    break

    def press(self, keys, wait=0.35):
        os.write(self.fd, keys if isinstance(keys, bytes) else keys.encode())
        self.pump(wait)

    def raw_frame(self):
        """The most recent complete frame, escapes included."""
        text = self.buf.decode("utf-8", "replace")
        frames = text.split("\x1b[H")
        # The last piece may be half-written; a complete one ends with the help line.
        for f in reversed(frames):
            if "q quit" in f or f.count("\r\n") >= self.rows - 1:
                return f
        raise AssertionError("no complete frame seen")

    def frame(self):
        lines = [SGR.sub("", l) for l in self.raw_frame().split("\r\n")]
        return lines

    def status(self):
        return self.frame()[-2]

    def picture(self):
        return self.frame()[:-2]


def field(status, name):
    m = re.search(name + r" ([^ ]+)", status)
    assert m, f"no '{name}' in status: {status!r}"
    return m.group(1)


def frame_to_png(raw, path, cell=(8, 16)):
    """Rasterise a captured frame (half blocks, braille, 24-bit colour)."""
    from PIL import Image, ImageDraw, ImageFont
    rows = raw.split("\r\n")
    cols = max(len(SGR.sub("", r)) for r in rows)
    cw, ch = cell
    im = Image.new("RGB", (cols * cw, len(rows) * ch), (6, 9, 20))
    d = ImageDraw.Draw(im)
    try:
        font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf", 13)
    except OSError:
        font = ImageFont.load_default()
    dots = [(0, 0, 0x01), (0, 1, 0x02), (0, 2, 0x04), (1, 0, 0x08), (1, 1, 0x10), (1, 2, 0x20), (0, 3, 0x40), (1, 3, 0x80)]
    for y, row in enumerate(rows):
        fg, bg, inverse, dim = (230, 230, 230), (6, 9, 20), False, False
        x = 0
        pos = 0
        while pos < len(row):
            m = SGR.match(row, pos)
            if m:
                code = m.group(0)
                if code.endswith("m"):
                    p = [int(v) if v else 0 for v in code[2:-1].split(";")]
                    i = 0
                    while i < len(p):
                        if p[i] == 0:
                            fg, bg, inverse, dim = (230, 230, 230), (6, 9, 20), False, False
                        elif p[i] == 7:
                            inverse = True
                        elif p[i] == 2:
                            dim = True
                        elif p[i] in (38, 48) and i + 4 < len(p) and p[i + 1] == 2:
                            if p[i] == 38:
                                fg = tuple(p[i + 2:i + 5])
                            else:
                                bg = tuple(p[i + 2:i + 5])
                            i += 4
                        i += 1
                pos = m.end()
                continue
            c = row[pos]
            pos += 1
            f, b = (bg, fg) if inverse else (fg, bg)
            if dim:
                f = tuple(v // 2 + 20 for v in f)
            x0, y0 = x * cw, y * ch
            d.rectangle([x0, y0, x0 + cw - 1, y0 + ch - 1], fill=b)
            o = ord(c)
            if c == "▀":
                d.rectangle([x0, y0, x0 + cw - 1, y0 + ch // 2 - 1], fill=f)
            elif 0x2800 <= o <= 0x28FF:
                for dx, dy, bit in dots:
                    if (o - 0x2800) & bit:
                        px, py = x0 + dx * cw // 2, y0 + dy * ch // 4
                        d.rectangle([px + 1, py + 1, px + cw // 2 - 1, py + ch // 4 - 1], fill=f)
            elif c != " ":
                d.text((x0, y0), c, fill=f, font=font)
            x += 1
    im.save(path)


def main():
    png_dir = sys.argv[sys.argv.index("--png") + 1] if "--png" in sys.argv else None
    shots = []

    def shot(v, name):
        if png_dir:
            shots.append((name, v.raw_frame()))

    checks = 0

    def ok(cond, what):
        nonlocal checks
        assert cond, what
        checks += 1
        print(f"  ok  {what}")

    v = Viewer(["view", "gun", "--paused"])
    v.pump(1.0)
    s = v.status()
    ok(field(s, "gen") == "0" and field(s, "pop") == "36", "starts paused at generation 0 with 36 cells")
    ok(len(v.frame()) == 30 and all(len(l) == 100 for l in v.picture()), "frame fills the 100x30 terminal exactly")
    ok(any("▀" in l for l in v.picture()), "picture is drawn with half blocks")
    ok("\x1b[?1049h" in v.buf.decode("utf-8", "replace"), "switched to the alternate screen")
    shot(v, "1-start")

    v.press("s")
    ok(field(v.status(), "gen") == "1", "s advances exactly one generation")
    v.press("]]]]]")
    ok(field(v.status(), "step") == "32", "] five times doubles the step to 32")
    v.press("s")
    ok(field(v.status(), "gen") == "33", "single step now jumps 32 generations")
    v.press("[")
    ok(field(v.status(), "step") == "16", "[ halves the step")

    before = v.picture()
    v.press("\x1b[C")
    after_right = v.picture()
    ok(before != after_right, "right arrow pans the picture")
    v.press("h")
    ok(v.picture() == before, "h pans back to where we were")
    v.press("\x1b[A\x1b[B")
    ok(v.picture() == before, "up then down returns to the same view")

    z0 = v.status()
    v.press("-")
    ok("1 px = 2 cells" in v.status() or z0 != v.status(), "- zooms out")
    v.press("----------")
    ok("1 px = 2^" in v.status() or "1 px = 1024" in v.status() or "1 px = 512" in v.status(), "zooming out reaches large scales: " + v.status().strip()[:70])
    v.press("f")
    shot(v, "2-fit")

    v.press("b")
    ok(any(0x2800 < ord(c) <= 0x28FF for l in v.picture() for c in l), "b switches to braille dots")
    shot(v, "3-braille")
    v.press("b")

    v.press("]" * 20 + "a ", wait=1.5)
    s = v.status()
    ok("running" in s and "auto-fit" in s, "space runs, a turns on auto-fit")
    g1 = field(s, "gen")
    v.pump(0.6)
    g2 = field(v.status(), "gen")
    ok(g1 != g2, f"generation keeps advancing while running ({g1} -> {g2})")
    shot(v, "4-running")
    v.press(" ")
    ok("paused" in v.status(), "space pauses again")

    v.resize(120, 40)
    v.pump(1.0)
    v.press("f")
    ok(len(v.frame()) == 40 and all(len(l) == 120 for l in v.picture()), "after a resize the frame fills 120x40")

    v.press("r")
    s = v.status()
    ok(field(s, "gen") == "0" and field(s, "pop") == "36", "r resets to generation 0")

    v.press("q", wait=0.6)
    _, status = os.waitpid(v.pid, 0)
    ok(os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0, "q exits with status 0")
    tail = v.buf.decode("utf-8", "replace")[-200:]
    ok("\x1b[?1049l" in tail and "\x1b[?25h" in tail, "leaves the alternate screen and shows the cursor again")

    # A heavier pattern, to see real step times in the status bar.
    v = Viewer(["view", "breeder", "--step", "8", "--braille"], cols=160, rows=48)
    v.pump(2.0)
    s = v.status()
    ok("running" in s and int(field(s, "gen").replace(",", "")) > 256, "breeder runs at step 256: " + s.strip()[:110])
    shot(v, "5-breeder")
    v.press("\x03", wait=0.6)
    _, status = os.waitpid(v.pid, 0)
    ok(os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0, "Ctrl-C exits cleanly too")

    if png_dir:
        os.makedirs(png_dir, exist_ok=True)
        for name, raw in shots:
            frame_to_png(raw, os.path.join(png_dir, name + ".png"))
        print(f"  wrote {len(shots)} frames to {png_dir}")
    print(f"viewer: {checks} checks passed")


if __name__ == "__main__":
    main()
