#!/usr/bin/env python3
"""Docs tool: draw docs/hero.jpg and docs/styles.jpg from real renders, and
encode the short audio excerpt. Not needed to build, run or test `score`.

Needs python3 with numpy and Pillow, and ffmpeg for the excerpt.
Run from the project folder:  make hero
"""
import os, re, subprocess, sys, wave
import numpy as np
from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = os.path.join(ROOT, "build", "score")
OUT = os.path.join(ROOT, "out")
DOCS = os.path.join(ROOT, "docs")

BG = (11, 12, 18)
INK = (232, 230, 224)
DIM = (140, 142, 156)
FAINT = (58, 60, 74)


def font(size, bold=False):
    for path in (
        "/usr/share/fonts/opentype/inter/Inter-%s.otf" % ("SemiBold" if bold else "Regular"),
        "/usr/share/fonts/truetype/dejavu/DejaVuSans%s.ttf" % ("-Bold" if bold else ""),
    ):
        if os.path.exists(path):
            return ImageFont.truetype(path, size)
    return ImageFont.load_default()


def render(seed, style, duration=None):
    """Run the real program; return (samples[n,2], rate, header line, sections)."""
    os.makedirs(OUT, exist_ok=True)
    wav = os.path.join(OUT, "hero-%s-%s.wav" % (style, seed))
    cmd = [BIN, "--seed", str(seed), "--style", style, "-o", wav, "--print-score"]
    if duration:
        cmd += ["--duration", str(duration)]
    res = subprocess.run(cmd, check=True, capture_output=True, text=True)
    text = res.stdout
    head = text.splitlines()[0]
    secs = []
    for m in re.finditer(r"^== (\S+)\s+bars \d+-\d+\s+(\d+):([\d.]+) - (\d+):([\d.]+)", text, re.M):
        secs.append((m.group(1), int(m.group(2)) * 60 + float(m.group(3)), int(m.group(4)) * 60 + float(m.group(5))))
    with wave.open(wav) as w:
        rate = w.getframerate()
        x = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).reshape(-1, 2) / 32768.0
    return x, rate, head, secs, wav, res.stderr


def colormap():
    """Night sky to candle flame: black, indigo, magenta, orange, cream."""
    stops = [(0.00, (11, 12, 18)), (0.18, (28, 22, 66)), (0.40, (96, 30, 120)), (0.60, (190, 52, 100)),
             (0.78, (244, 124, 58)), (0.92, (252, 204, 120)), (1.00, (255, 248, 226))]
    xs = np.array([s[0] for s in stops])
    lut = np.zeros((256, 3))
    t = np.linspace(0, 1, 256)
    for c in range(3):
        lut[:, c] = np.interp(t, xs, [s[1][c] for s in stops])
    return lut.astype(np.uint8)


def spectrogram(x, rate, width, height, fmin=40.0, fmax=16000.0, nfft=8192):
    """Log-frequency magnitude spectrogram of the mono sum, in dB, shape (height, width)."""
    mono = x.mean(axis=1)
    n = len(mono)
    win = np.hanning(nfft)
    pad = np.concatenate([np.zeros(nfft // 2), mono, np.zeros(nfft // 2)])
    centres = np.linspace(0, n - 1, width).astype(int)
    freqs = fmin * (fmax / fmin) ** (np.arange(height) / (height - 1))       # one row per pixel, bottom up
    bins = freqs * nfft / rate
    lo = np.floor(bins).astype(int)
    frac = bins - lo
    # Low rows are narrower than an FFT bin and are interpolated; high rows
    # span many bins, so take the strongest bin in the row's span or thin
    # partials would flicker in and out between pixels.
    edges = np.sqrt(np.maximum(bins[:-1] * bins[1:], 1e-9))
    e0 = np.concatenate([[bins[0]], edges]).astype(int)
    e1 = np.maximum(np.concatenate([edges, [bins[-1]]]).astype(int), e0 + 1)
    img = np.zeros((height, width))
    for i, c in enumerate(centres):
        mag = np.abs(np.fft.rfft(pad[c:c + nfft] * win)) / (nfft / 4)
        interp = mag[lo] * (1 - frac) + mag[lo + 1] * frac
        wide = np.maximum.reduceat(mag, e0)
        wide = np.where(e1 - e0 > 1, wide, interp)
        img[:, i] = np.maximum(interp, wide)
    return 20 * np.log10(img + 1e-9), freqs


def draw_panel(im, box, x, rate, secs, lut, preroll=0.25, db_range=(-78, -14), label_sections=True,
               freq_labels=True, wave_h=110):
    """Spectrogram with a waveform strip under it, inside box = (x0, y0, x1, y1)."""
    d = ImageDraw.Draw(im)
    x0, y0, x1, y1 = box
    w, h = x1 - x0, y1 - y0 - wave_h - 10
    S, freqs = spectrogram(x, rate, w, h)
    v = np.clip((S - db_range[0]) / (db_range[1] - db_range[0]), 0, 1) ** 0.9
    rgb = lut[(v[::-1] * 255).astype(np.uint8)]
    im.paste(Image.fromarray(rgb, "RGB"), (x0, y0))
    total = len(x) / rate
    tx = lambda t: x0 + (t + preroll) / total * w
    fy = lambda f: y0 + h - 1 - np.log(f / freqs[0]) / np.log(freqs[-1] / freqs[0]) * (h - 1)
    f_small, f_tiny = font(17), font(15)
    if freq_labels:
        for k, (f, name) in enumerate(((65.41, "C2"), (130.81, "C3"), (261.63, "C4"), (523.25, "C5"),
                                       (1046.5, "C6"), (2093.0, "C7"), (4186.0, "C8"), (8372.0, "C9"))):
            if h < 300 and k % 2:
                continue
            y = fy(f)
            d.line([(x0 - 8, y), (x0 - 2, y)], fill=DIM)
            d.text((x0 - 14, y), name, font=f_tiny, fill=DIM, anchor="rm")
    # section boundaries and names
    if label_sections:
        for i, (name, t0, t1) in enumerate(secs):
            xa, xb = tx(t0), tx(t1)
            if i:
                for yy in range(y0, y0 + h, 6):
                    d.line([(xa, yy), (xa, yy + 1)], fill=(150, 150, 170))
            d.line([(xa + 3, y0 - 10), (xb - 3, y0 - 10)], fill=FAINT, width=2)
            if xb - xa > 34:
                d.text(((xa + xb) / 2, y0 - 16), name, font=f_small, fill=INK, anchor="mb")
    # waveform: per-pixel min/max of each channel, left above the line, right below
    wy0 = y0 + h + 10
    mid = wy0 + wave_h // 2
    n = len(x)
    idx = np.linspace(0, n, w + 1).astype(int)
    peak = max(1e-6, np.abs(x).max())
    for px in range(w):
        seg = x[idx[px]:max(idx[px] + 1, idx[px + 1])]
        up = np.abs(seg[:, 0]).max() / peak * (wave_h / 2 - 2)
        dn = np.abs(seg[:, 1]).max() / peak * (wave_h / 2 - 2)
        rms = np.sqrt((seg ** 2).mean()) / peak * (wave_h / 2 - 2)
        d.line([(x0 + px, mid - up), (x0 + px, mid + dn)], fill=(120, 60, 120))
        d.line([(x0 + px, mid - rms), (x0 + px, mid + rms)], fill=(250, 170, 96))
    # time ticks
    step = 10 if total < 150 else 30
    t = 0
    while t < total - preroll:
        xx = tx(t)
        d.line([(xx, y1 - 0), (xx, y1 + 5)], fill=DIM)
        d.text((xx, y1 + 8), "%d:%02d" % (t // 60, t % 60), font=f_tiny, fill=DIM, anchor="mt")
        t += step
    return h


def hero(seed, style, duration=None):
    x, rate, head, secs, wav, stats = render(seed, style, duration)
    W, H = 1600, 900
    im = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(im)
    lut = colormap()
    d.text((64, 40), "Score", font=font(54, True), fill=INK)
    parts = [p.strip() for p in head.split("|")]
    # parts: "SCORE seed N", style, key, metre, bpm, bars, length
    sub = "seed %s  ·  %s  ·  %s  ·  %s  ·  %s" % (parts[0].split()[-1], parts[1], parts[2], parts[3], parts[4])
    d.text((232, 50), "a piece of music composed and performed by one C program", font=font(22), fill=INK)
    d.text((232, 80), sub, font=font(19), fill=DIM)
    m = re.search(r"([\d.]+)x faster than real time", stats)
    notes = re.search(r"(\d+) notes", stats)
    right = "%s notes  ·  %s  ·  no samples, no libraries" % (notes.group(1), parts[6])
    d.text((W - 64, 50), right, font=font(19), fill=DIM, anchor="ra")
    d.text((W - 64, 80), "spectrogram and waveform of the file it wrote", font=font(19), fill=DIM, anchor="ra")
    draw_panel(im, (112, 168, W - 64, H - 62), x, rate, secs, lut)
    out = os.path.join(DOCS, "hero.jpg")
    im.save(out, quality=90, optimize=True, subsampling=0)
    print("wrote", out, os.path.getsize(out) // 1024, "KB;", "render ratio", m.group(1) if m else "?")
    return wav


def styles(seed):
    W, H = 1600, 900
    im = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(im)
    lut = colormap()
    rows = ("musicbox", "ambient", "pulse")
    top, gap = 26, 18
    rh = (H - top - 30 - gap * 2) // 3
    for i, style in enumerate(rows):
        x, rate, head, secs, wav, stats = render(seed, style, 60)
        y = top + i * (rh + gap)
        parts = [p.strip() for p in head.split("|")]
        draw_panel(im, (112, y + 74, W - 40, y + rh - 22), x, rate, secs, lut, wave_h=40)
        d.text((112, y - 2), style, font=font(24, True), fill=INK)
        d.text((112 + 14 + d.textlength(style, font=font(24, True)), y + 3),
               "%s  ·  %s  ·  %s" % (parts[2], parts[3], parts[4]), font=font(18), fill=DIM)
    out = os.path.join(DOCS, "styles.jpg")
    im.save(out, quality=88, optimize=True)
    print("wrote", out, os.path.getsize(out) // 1024, "KB")


def excerpt(seed, style, duration):
    x, rate, head, secs, wav, stats = render(seed, style, duration)
    out = os.path.join(DOCS, "%s-seed-%s.mp3" % (style, seed))
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", wav, "-codec:a", "libmp3lame", "-b:a", "96k",
                    "-map_metadata", "-1", "-metadata", "title=Score: %s, seed %s" % (style, seed), out], check=True)
    print("wrote", out, os.path.getsize(out) // 1024, "KB,", "%.1f s" % (len(x) / rate))


if __name__ == "__main__":
    what = sys.argv[1] if len(sys.argv) > 1 else "all"
    if what in ("all", "hero"):
        hero(sys.argv[2] if len(sys.argv) > 2 else 7, sys.argv[3] if len(sys.argv) > 3 else "musicbox",
             sys.argv[4] if len(sys.argv) > 4 else 60)
    if what in ("all", "styles"):
        styles(7)
    if what in ("all", "excerpt"):
        excerpt(3, "musicbox", 30)
