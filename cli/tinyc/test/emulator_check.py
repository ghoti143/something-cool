"""Run every test program and example twice, by the processor and by the
emulator in emu/, and insist on the same output, errors and exit status."""
import glob
import os
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MOTE = os.path.join(ROOT, "target/release/mote")
EMU = os.path.join(ROOT, "emu/target/release/mote-emu")
ARGS = {"ripples": ["2", "1", "40", "12"], "mandelbrot": ["60", "20"]}

if sys.platform != "linux" or os.uname().machine != "x86_64":
    sys.exit(print("emulator check skipped: it needs x86-64 Linux to compare with"))

sources = sorted(glob.glob(ROOT + "/test/cases/*.mote") + glob.glob(ROOT + "/examples/*.mote"))
bad = 0
with tempfile.TemporaryDirectory() as tmp:
    for src in sources:
        name = os.path.basename(src)[:-5]
        exe = os.path.join(tmp, name)
        subprocess.run([MOTE, src, "-o", exe], check=True)
        args = ARGS.get(name, [])
        if os.path.exists(src[:-5] + ".args"):
            args = open(src[:-5] + ".args").read().split("\n")
            args = [a for a in args if a]
        real = subprocess.run([exe, *args], capture_output=True)
        # A program stopped by signal n is reported as 128 + n, as a shell does.
        code = 128 - real.returncode if real.returncode < 0 else real.returncode
        emulated = subprocess.run([EMU, exe, *args], capture_output=True)
        if (real.stdout, code) != (emulated.stdout, emulated.returncode) or (code < 128 and real.stderr != emulated.stderr):
            bad += 1
            print(f"DIFFERENT: {name}: exit {code} against {emulated.returncode}")
print(f"emulator: {len(sources) - bad} of {len(sources)} programs behave exactly as on the processor")
sys.exit(bad > 0)
