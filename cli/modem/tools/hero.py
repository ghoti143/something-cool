#!/usr/bin/env python3
"""Render docs/hero.jpg and docs/curves.png from real signals and real measurements.

Nothing in the pictures is drawn by hand: the spectrogram is the STFT of an
actual transmission after the channel simulator, the constellations are the
equalised carrier values the receiver decided on, and the curves are read
from docs/results.json (written by tools/measure.py).

Needs Pillow (the modem itself does not).
"""
import json
import os
import sys

import numpy as np
from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(HERE, "src"))
from modem import demodulate, modulate, nominal_bps, simulate  # noqa: E402
from modem import params as P  # noqa: E402

S = 2                                   # supersampling factor
W, H = 1600, 900
BG = (9, 11, 24)
PANEL = (14, 17, 36)
GRID = (38, 44, 78)
INK = (232, 234, 246)
DIM = (136, 144, 180)
COL = {"robust": (64, 214, 190), "normal": (255, 184, 77), "fast": (255, 84, 140)}
FONT_DIR = "/usr/share/fonts/truetype/dejavu/"


def font(size, bold=False, mono=False):
    name = "DejaVuSansMono" if mono else "DejaVuSans"
    try:
        return ImageFont.truetype(FONT_DIR + name + ("-Bold" if bold else "") + ".ttf", size * S)
    except OSError:
        return ImageFont.load_default(size * S)


# Deep navy -> indigo -> magenta -> amber -> cream.
_STOPS = [(0.00, (9, 11, 24)), (0.22, (30, 24, 92)), (0.45, (122, 30, 140)),
          (0.66, (232, 70, 110)), (0.84, (255, 170, 70)), (1.00, (255, 246, 205))]


def colormap(v):
    v = np.clip(v, 0, 1)
    xs = [s[0] for s in _STOPS]
    out = np.empty(v.shape + (3,), dtype=np.float64)
    for c in range(3):
        out[..., c] = np.interp(v, xs, [s[1][c] for s in _STOPS])
    return out.astype(np.uint8)


def spectrogram(x, fs, width, height, f_max, win=1536, nfft=8192):
    hop = max(1, (len(x) - win) // width)
    idx = np.arange(width) * hop
    w = np.hanning(win)
    frames = np.stack([x[i:i + win] * w for i in idx])
    spec = np.abs(np.fft.rfft(frames, nfft, axis=1)) ** 2
    nb = int(f_max / fs * nfft)
    db = 10 * np.log10(spec[:, :nb] + 1e-12).T[::-1]          # [freq (top = high), time]
    top = np.percentile(db, 99.7)
    v = (db - (top - 58)) / 58
    img = Image.fromarray(colormap(np.clip(v, 0, 1) ** 1.15), "RGB")
    return img.resize((width, height), Image.LANCZOS), hop


def panel(d, box, title=None, sub=None):
    x0, y0, x1, y1 = [v * S for v in box]
    d.rounded_rectangle((x0, y0, x1, y1), radius=10 * S, fill=PANEL, outline=GRID, width=S)
    if title:
        d.text((x0 + 16 * S, y0 + 11 * S), title, font=font(15, True), fill=INK)
        if sub:
            tw = d.textlength(title, font=font(15, True))
            d.text((x0 + 16 * S + tw + 12 * S, y0 + 14 * S), sub, font=font(12), fill=DIM)


def draw_constellation(img, box, pts, color, lim, bounds):
    x0, y0, x1, y1 = [v * S for v in box]
    w, h = x1 - x0, y1 - y0
    d = ImageDraw.Draw(img)
    for b in bounds:                                           # decision boundaries
        for horiz in (False, True):
            t = (b + lim) / (2 * lim)
            if horiz:
                d.line((x0, y0 + t * h, x1, y0 + t * h), fill=GRID, width=S)
            else:
                d.line((x0 + t * w, y0, x0 + t * w, y1), fill=GRID, width=S)
    # density image: accumulate points, blur a little, tint
    acc = np.zeros((h, w))
    px = ((pts.real + lim) / (2 * lim) * w).astype(int)
    py = ((lim - pts.imag) / (2 * lim) * h).astype(int)
    ok = (px >= 2) & (px < w - 2) & (py >= 2) & (py < h - 2)
    for dx in range(-2, 3):
        for dy in range(-2, 3):
            wgt = np.exp(-(dx * dx + dy * dy) / 2.5)
            np.add.at(acc, (py[ok] + dy, px[ok] + dx), wgt)
    a = np.clip(acc / np.percentile(acc[acc > 0], 97), 0, 1) ** 0.6
    base = np.asarray(img.crop((x0, y0, x1, y1))).astype(np.float64)
    tint = np.array(color, dtype=np.float64)
    hot = np.array((255, 250, 225), dtype=np.float64)
    glow = tint[None, None, :] * (1 - a[..., None] ** 3) + hot[None, None, :] * a[..., None] ** 3
    out = base * (1 - a[..., None]) + glow * a[..., None]
    img.paste(Image.fromarray(out.astype(np.uint8), "RGB"), (x0, y0))


def draw_curves(img, box, results, key="snr", title=True, small=False):
    """BER-before-FEC curves with a frame-success strip per profile underneath."""
    d = ImageDraw.Draw(img)
    x0, y0, x1, y1 = box
    strip_h = 13 if not small else 12
    ax0, ay0 = x0 + 58, y0 + 14
    ax1, ay1 = x1 - 16, y1 - 34 - 3 * (strip_h + 3) - 6
    smin, smax = -12.5, 17.5
    lmin, lmax = -5.0, -0.2                                   # log10 BER range

    def X(s):
        return (ax0 + (s - smin) / (smax - smin) * (ax1 - ax0)) * S

    def Y(l):
        return (ay1 - (np.clip(l, lmin, lmax) - lmin) / (lmax - lmin) * (ay1 - ay0)) * S

    f = font(11)
    for e in range(-5, 0):
        d.line((ax0 * S, Y(e), ax1 * S, Y(e)), fill=GRID, width=S)
        d.text((ax0 * S - 8 * S, Y(e)), f"1e{e}", font=f, fill=DIM, anchor="rm")
    for s in range(-10, 16, 5):
        d.line((X(s), ay0 * S, X(s), ay1 * S), fill=GRID, width=S)
    for prof, rows in results[key].items():
        c = COL[prof]
        # Points with zero observed errors cannot be placed on a log axis;
        # the curve simply ends at the last point where errors were seen.
        seen = [r for r in rows if r["ber"] > 0]
        pts = [(X(r["x"]), Y(np.log10(r["ber"]))) for r in seen]
        if len(pts) > 1:
            d.line(pts, fill=c, width=3 * S, joint="curve")
        for px, py in pts:
            rad = 3.4 * S
            d.ellipse((px - rad, py - rad, px + rad, py + rad), fill=c)
    # frame success strips
    sy = ay1 + 8
    for i, (prof, rows) in enumerate(results[key].items()):
        c = np.array(COL[prof], dtype=np.float64)
        yy = sy + i * (strip_h + 3)
        d.text((ax0 * S - 8 * S, (yy + strip_h / 2) * S), prof, font=f, fill=COL[prof], anchor="rm")
        for r in rows:
            frac = r["ok"] / r["n"]
            col = tuple((np.array(PANEL) * (1 - frac) + c * frac).astype(int))
            cx = X(r["x"])
            hw = (X(1) - X(0)) / 2 - S
            d.rectangle((cx - hw, yy * S, cx + hw, (yy + strip_h) * S), fill=col,
                        outline=tuple((c * 0.45).astype(int)), width=1)
    ty = sy + 3 * (strip_h + 3) + 3
    for s in range(-10, 16, 5):
        d.text((X(s), ty * S), f"{s:+d}" if s else "0", font=f, fill=DIM, anchor="mt")
    d.text((ax0 * S - 8 * S, ty * S), "SNR dB", font=f, fill=DIM, anchor="rt")
    fc = font(10 if small else 11)
    d.text(((ax1 - 6) * S, (ay0 + 4) * S), "curves: bit error rate before error correction",
           font=fc, fill=DIM, anchor="rt")
    d.text(((ax1 - 6) * S, (ay0 + 19) * S), "bars: share of frames recovered byte-exact",
           font=fc, fill=DIM, anchor="rt")


def threshold(rows):
    """Lowest SNR from which every tested point is 100% frame success."""
    good = None
    for r in sorted(rows, key=lambda r: -r["x"]):
        if r["ok"] == r["n"]:
            good = r["x"]
        else:
            break
    return good


def main():
    with open(os.path.join(HERE, "docs", "results.json")) as f:
        results = json.load(f)

    # ---- real signals ----------------------------------------------------
    rng = np.random.default_rng(11)
    payload = rng.integers(0, 256, 760, dtype=np.uint8).tobytes()
    x, info = modulate(payload, "normal", lead=0.12, tail=0.12)
    y, fs = simulate(x, P.FS, snr_db=14, echo=True, drift_ppm=80, seed=5)
    res = demodulate(y, fs, want_points=True)
    assert res.data == payload
    big = rng.integers(0, 256, 4000, dtype=np.uint8).tobytes()
    xf, _ = modulate(big, "fast")
    yf, _ = simulate(xf, P.FS, snr_db=13, seed=5)
    resf = demodulate(yf, fs, want_points=True)
    assert resf.data == big
    xr, _ = modulate(payload[:120], "robust")
    yr, _ = simulate(xr, P.FS, snr_db=-3, seed=5)
    resr = demodulate(yr, fs, want_points=True)
    assert resr.data == payload[:120]

    img = Image.new("RGB", (W * S, H * S), BG)
    d = ImageDraw.Draw(img)

    # ---- title -----------------------------------------------------------
    d.text((40 * S, 26 * S), "MODEM", font=font(44, True), fill=INK)
    tw = d.textlength("MODEM", font=font(44, True))
    d.text((40 * S + tw + 20 * S, 36 * S), "any file, as sound, and back again byte for byte",
           font=font(21), fill=DIM)
    d.text((40 * S + tw + 20 * S, 64 * S),
           "OFDM · 192 carriers · Reed-Solomon over GF(256) · chirp sync · Python + numpy",
           font=font(13, mono=True), fill=(96, 104, 150))

    # ---- spectrogram -----------------------------------------------------
    sx0, sy0, sx1, sy1 = 40, 108, 1040, 560
    panel(d, (sx0, sy0, sx1, sy1))
    pad_l, pad_t, pad_b = 54, 40, 30
    gw, gh = sx1 - sx0 - pad_l - 14, sy1 - sy0 - pad_t - pad_b
    f_max = 7000
    spec, hop = spectrogram(y, fs, gw * S, gh * S, f_max)
    gx, gy = sx0 + pad_l, sy0 + pad_t
    img.paste(spec, (gx * S, gy * S))
    d.rectangle((gx * S, gy * S, (gx + gw) * S, (gy + gh) * S), outline=GRID, width=S)
    d.text(((sx0 + 16) * S, (sy0 + 11) * S), "What it sounds like", font=font(15, True), fill=INK)
    d.text(((sx0 + 28) * S + d.textlength("What it sounds like", font=font(15, True)), (sy0 + 14) * S),
           f"spectrogram of {len(payload)} bytes after a simulated room: echo, 14 dB SNR, clock +80 ppm",
           font=font(12), fill=DIM)
    fa = font(11)
    for khz in range(1, 7):
        yy = (gy + gh * (1 - khz * 1000 / f_max)) * S
        d.line(((gx - 5) * S, yy, gx * S, yy), fill=DIM, width=S)
        d.text(((gx - 9) * S, yy), f"{khz} kHz", font=fa, fill=DIM, anchor="rm")
    dur = len(y) / fs
    t = 0.0
    while t < dur:
        xx = (gx + gw * t / dur) * S
        d.line((xx, (gy + gh) * S, xx, (gy + gh + 5) * S), fill=DIM, width=S)
        d.text((xx, (gy + gh + 8) * S), f"{t:.1f} s", font=fa, fill=DIM, anchor="mt")
        t += 0.5
    # annotations from the real frame layout
    lay = info["layout"]
    t0 = res.stats["start_sample"] / fs

    def tx(sec):
        return (gx + gw * sec / dur) * S

    def label(a, b, text, row=0):
        ya = (gy + 12 + 17 * row) * S
        d.line((tx(a), ya, tx(b), ya), fill=INK, width=S)
        for e in (a, b):
            d.line((tx(e), ya - 4 * S, tx(e), ya + 4 * S), fill=INK, width=S)
        d.text(((tx(a) + tx(b)) / 2, ya + 5 * S), text, font=font(11, True), fill=INK, anchor="mt",
               stroke_width=3 * S, stroke_fill=(9, 11, 24))

    c_len = P.CHIRP_LEN / fs
    s_start = t0 + c_len + P.GUARD / fs
    n_pre = P.N_TRAIN_START + P.BANDS["audible"].header_syms
    sym = P.LSYM / fs
    label(t0, t0 + c_len, "sync chirp")
    label(s_start, s_start + n_pre * sym, "training + header")
    label(s_start + n_pre * sym, s_start + lay.n_syms * sym,
          f"payload: {lay.n_data_syms} symbols × 168 QPSK carriers, pilots every 8th")
    e0 = s_start + lay.n_syms * sym + P.GUARD / fs
    label(e0, e0 + c_len, "end chirp")

    # ---- constellations --------------------------------------------------
    cx0, cy0, cx1, cy1 = 1060, 108, 1560, 560
    panel(d, (cx0, cy0, cx1, cy1), "What the receiver sees", "equalised carriers")
    cs = 226
    specs = [
        ("normal", res, 1.75, [0.0], (cx0 + 16, cy0 + 44)),
        ("fast", resf, 1.6, [-2 / np.sqrt(10), 0.0, 2 / np.sqrt(10)], (cx0 + 16 + cs + 16, cy0 + 44)),
    ]
    for prof, r, lim, bounds, (px, py) in specs:
        box = (px, py, px + cs, py + cs)
        d.rectangle([v * S for v in box], fill=BG, outline=GRID, width=S)
        draw_constellation(img, box, r.stats["points"], COL[prof], lim, bounds)
        d = ImageDraw.Draw(img)
        d.rectangle([v * S for v in box], outline=GRID, width=S)
    ty = cy0 + 44 + cs + 10
    lines = [
        ("normal", res, "QPSK, echo + 14 dB SNR"),
        ("fast", resf, "16-QAM, 13 dB SNR"),
        ("robust", resr, "BPSK ×2, −3 dB SNR (not shown)"),
    ]
    for i, (prof, r, what) in enumerate(lines):
        yy = (ty + i * 56) * S
        st = r.stats
        d.rectangle(((cx0 + 16) * S, yy + 3 * S, (cx0 + 22) * S, yy + 45 * S), fill=COL[prof])
        d.text(((cx0 + 32) * S, yy), f"{prof}", font=font(14, True), fill=COL[prof])
        d.text(((cx0 + 100) * S, yy + 2 * S), what, font=font(12), fill=INK)
        d.text(((cx0 + 32) * S, yy + 20 * S),
               f"{st['bits_fixed']} bit errors in {st['bytes_fixed']} bytes → all repaired, CRC-32 OK",
               font=font(12), fill=DIM)
        d.text(((cx0 + 32) * S, yy + 36 * S),
               f"worst block {st['worst_codeword']} of {st['fec_limit']} correctable · "
               f"in-band SNR {st['snr_est_db']:.1f} dB",
               font=font(11, mono=True), fill=(96, 104, 150))

    # ---- curves ----------------------------------------------------------
    bx0, by0, bx1, by1 = 40, 580, 1040, 868
    panel(d, (bx0, by0, bx1, by1), "Where it breaks",
          f"white noise, {results['trials_snr']} transmissions per point, simulated channel")
    draw_curves(img, (bx0 + 6, by0 + 30, bx1 - 4, by1 - 4), results)
    d = ImageDraw.Draw(img)

    # ---- numbers ---------------------------------------------------------
    nx0, ny0, nx1, ny1 = 1060, 580, 1560, 868
    panel(d, (nx0, ny0, nx1, ny1), "Three speeds", "net bit rate after all overhead")
    for i, prof in enumerate(("robust", "normal", "fast")):
        pr = P.PROFILES[prof]
        yy = (ny0 + 50 + i * 68) * S
        bps = nominal_bps(prof)
        txt = f"{bps / 1000:.2f}" if bps >= 1000 else f"{bps:.0f}"
        unit = "kbit/s" if bps >= 1000 else "bit/s"
        d.text(((nx0 + 150) * S, yy + 40 * S), txt, font=font(36, True), fill=COL[prof], anchor="rs")
        d.text(((nx0 + 158) * S, yy + 40 * S), unit, font=font(13), fill=DIM, anchor="ls")
        d.text(((nx0 + 232) * S, yy + 6 * S), f"{prof}", font=font(15, True), fill=INK)
        d.text(((nx0 + 232) * S, yy + 26 * S), f"{pr.modulation} · RS(255,{pr.k})", font=font(12), fill=DIM)
        th = threshold(results["snr"][prof])
        d.text(((nx0 + 232) * S, yy + 43 * S), f"100% of frames from {th:+d} dB SNR",
               font=font(12), fill=DIM)
    d.text(((nx0 + 16) * S, (ny1 - 26) * S),
           "Verified against a channel simulator only, never through real air.",
           font=font(12), fill=(170, 150, 110))

    out = img.resize((W, H), Image.LANCZOS)
    out.save(os.path.join(HERE, "docs", "hero.jpg"), quality=92, subsampling=0)
    print("docs/hero.jpg", os.path.getsize(os.path.join(HERE, "docs", "hero.jpg")), "bytes")

    # ---- second figure: noise-only vs with-echo curves -------------------
    cw, ch = 1200, 420
    img2 = Image.new("RGB", (cw * S, ch * S), BG)
    d2 = ImageDraw.Draw(img2)
    for j, (key, ttl) in enumerate((("snr", "white noise only"),
                                    ("snr_echo", "white noise + room echo (RT60 0.3 s, direct/reverb 10 dB)"))):
        box = (10 + j * 595, 10, 595 + j * 595, ch - 10)
        panel(d2, box, ttl)
        draw_curves(img2, (box[0] + 6, box[1] + 30, box[2] - 4, box[3] - 4), results, key, small=True)
        d2 = ImageDraw.Draw(img2)
    img2.resize((cw, ch), Image.LANCZOS).save(os.path.join(HERE, "docs", "curves.png"), optimize=True)
    print("docs/curves.png", os.path.getsize(os.path.join(HERE, "docs", "curves.png")), "bytes")


if __name__ == "__main__":
    main()
