#!/usr/bin/env python3
"""Optional cross-check of the instruction encoder against GNU objdump.

`mote --dump` says which bytes it believes form which instruction.  This
script asks an independent disassembler to decode the same executable and
checks that every instruction starts at the same address, has the same length
and the same mnemonic.  It is not part of `make test` because it needs
binutils and python3; run it with `make check-objdump`.
"""
import glob
import os
import re
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MOTE = os.path.join(ROOT, "target", "release", "mote")


def normalise(mnemonic):
    return "rep movs" if mnemonic == "rep" else mnemonic


def main():
    sources = sys.argv[1:] or sorted(
        glob.glob(os.path.join(ROOT, "examples", "*.mote"))
        + glob.glob(os.path.join(ROOT, "test", "cases", "*.mote"))
        + glob.glob(os.path.join(ROOT, "bench", "*.mote")))
    total = bad = 0
    seen = set()
    with tempfile.TemporaryDirectory() as tmp:
        exe = os.path.join(tmp, "program")
        for src in sources:
            r = subprocess.run([MOTE, "--dump", src, "-o", exe], capture_output=True, text=True)
            if r.returncode != 0:
                sys.exit(f"{src} does not compile:\n{r.stderr}")
            mine = []                       # (address, length, mnemonic, text)
            for line in r.stdout.splitlines():
                if line.startswith("string data:"):
                    break
                if not line.startswith("  00"):
                    continue
                parts = line.split()
                n = 0
                while re.fullmatch("[0-9a-f]{2}", parts[1 + n]):
                    n += 1
                mine.append((int(parts[0], 16), n, normalise(parts[1 + n]), " ".join(parts[1 + n:])))
            start, stop = mine[0][0], mine[-1][0] + mine[-1][1]
            listing = subprocess.run(
                ["objdump", "-D", "-b", "binary", "-mi386:x86-64", "-M", "intel", "--adjust-vma=0x400000",
                 f"--start-address={start}", f"--stop-address={stop}", exe],
                capture_output=True, text=True, check=True).stdout
            theirs, current = {}, None
            for line in listing.splitlines():
                m = re.match(r"\s*([0-9a-f]+):\t([0-9a-f ]+?)\s*(?:\t(.*))?$", line)
                if not m:
                    continue
                count = len(m.group(2).split())
                if m.group(3) is None:      # second line of a long instruction
                    theirs[current][0] += count
                    continue
                current = int(m.group(1), 16)
                theirs[current] = [count, normalise(m.group(3).split()[0]), m.group(3).strip()]
            for address, length, mnemonic, text in mine:
                total += 1
                seen.add(mnemonic)
                other = theirs.get(address)
                if other is None or other[0] != length or other[1] != mnemonic:
                    bad += 1
                    print(f"MISMATCH {os.path.basename(src)} {address:#x}: mote says `{text}` "
                          f"({length} bytes), objdump says {other}")
    print(f"{len(sources)} programs, {total} instructions, {len(seen)} distinct mnemonics, {bad} mismatches")
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
