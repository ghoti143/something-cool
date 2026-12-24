#!/usr/bin/env python3
"""Small reporting helpers for the boot sector demos (standard library only).

  info.py sizes BUILD_DIR NAME [NAME...]   size table: code bytes and bytes free
  info.py hexdump IMAGE                    the classic offset / hex / text dump
"""
import os
import sys

SECTOR = 512          # bytes the BIOS loads
SIGNATURE = b"\x55\xaa"   # must be the last two of them
CODE_MAX = SECTOR - len(SIGNATURE)


def hexdump(data, width=16):
    """Return the dump as a list of lines: 'offset  hex bytes  |text|'."""
    lines = []
    for off in range(0, len(data), width):
        chunk = data[off:off + width]
        hexes = " ".join(f"{b:02x}" for b in chunk)
        text = "".join(chr(b) if 32 <= b < 127 else "." for b in chunk)
        lines.append(f"{off:04x}  {hexes:<{width * 3 - 1}}  |{text}|")
    return lines


def size_rows(build_dir, names):
    """For each demo: (name, image bytes, code bytes, free bytes).
    NAME.code is the same program assembled without padding or signature,
    so its length is exactly the number of bytes the program uses."""
    rows = []
    for name in names:
        image = os.path.getsize(os.path.join(build_dir, name + ".img"))
        code = os.path.getsize(os.path.join(build_dir, name + ".code"))
        rows.append((name, image, code, CODE_MAX - code))
    return rows


def format_sizes(rows):
    out = [f"{'demo':<10}{'image':>8}{'code':>8}{'free':>8}   of the {CODE_MAX} usable bytes"]
    for name, image, code, free in rows:
        bar = "#" * round(40 * code / CODE_MAX)
        out.append(f"{name:<10}{image:>8}{code:>8}{free:>8}   {bar:<40}|")
    return out


def main(argv):
    if len(argv) >= 3 and argv[0] == "sizes":
        try:
            rows = size_rows(argv[1], argv[2:])
        except OSError as e:
            print(f"error: {e} (run `make` first?)", file=sys.stderr)
            return 2
        print("\n".join(format_sizes(rows)))
        return 0
    if len(argv) == 2 and argv[0] == "hexdump":
        try:
            with open(argv[1], "rb") as f:
                data = f.read()
        except OSError as e:
            print(f"error: {e}", file=sys.stderr)
            return 2
        print("\n".join(hexdump(data)))
        return 0
    print(__doc__.strip(), file=sys.stderr)
    return 0 if argv in (["-h"], ["--help"]) else 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
