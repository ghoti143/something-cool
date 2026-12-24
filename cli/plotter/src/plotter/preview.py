"""Preview rasteriser: what the plot should look like in ink on paper.

No SVG renderer is involved. Strokes are turned into ink directly:

1. every stroke is resampled to points a third of a pixel apart, each
   carrying the length of pen travel it stands for;
2. the points are nudged by a smooth random offset (a pen in a holder
   wobbles) and their ink is modulated along the stroke (flow is uneven,
   and a little extra pools where the pen lands and lifts);
3. the points are splatted into an accumulation buffer with bilinear
   weights and blurred with a Gaussian the width of the nib. That is the
   anti-aliasing: a stroke becomes a smooth ridge of "ink per area";
4. ink per area becomes opacity through 1 - exp(-k * ink), so a single
   stroke is nearly solid in the middle, soft at the edge, and crossings get
   darker without going past full coverage;
5. opacity multiplies the paper by the pen colour, like a transparent dye.

numpy does the work; Pillow is used for file output, resizing, rotation and
the blurred shadows of the flat-lay picture.
"""
import numpy as np
from PIL import Image, ImageDraw, ImageFilter

from .pipeline import PENS

PAPER_RGB = np.array([0.957, 0.940, 0.898])     # slightly warm white


def _rgb(hexcol):
    return np.array([int(hexcol[i:i + 2], 16) / 255.0 for i in (1, 3, 5)])


def _blur(a, sigma):
    """Separable Gaussian by shifted adds (kernel is a handful of taps)."""
    if sigma <= 0.05:
        return a
    r = max(1, int(np.ceil(3 * sigma)))
    k = np.exp(-0.5 * (np.arange(-r, r + 1) / sigma) ** 2)
    k /= k.sum()
    for axis in (0, 1):
        pad = [(0, 0), (0, 0)]
        pad[axis] = (r, r)
        p = np.pad(a, pad, mode="edge")
        out = np.zeros_like(a)
        n = a.shape[axis]
        for i, w in enumerate(k):
            out += w * (p[i:i + n] if axis == 0 else p[:, i:i + n])
        a = out
    return a


def _lowfreq(h, w, cell, rng):
    """Smooth random field in about [-1, 1]: coarse noise, bicubic upsampled."""
    gh, gw = max(2, int(h / cell) + 2), max(2, int(w / cell) + 2)
    g = rng.normal(0, 0.5, (gh, gw)).astype(np.float32)
    im = Image.fromarray(g, mode="F").resize((w, h), Image.BICUBIC)
    return np.asarray(im, dtype=np.float32)


def paper(h, w, rng, ppm):
    """Paper: warm base, soft mottling, fibre grain."""
    tone = 1.0 + 0.012 * _lowfreq(h, w, 18 * ppm, rng) + 0.010 * _lowfreq(h, w, 1.2 * ppm, rng)
    tone += _blur(rng.normal(0, 0.012, (h, w)).astype(np.float32), 0.7)
    img = tone[..., None] * PAPER_RGB[None, None, :]
    return img.astype(np.float32)


def _knot_noise(s, spacing, rng, total):
    """Smooth 1D noise along arc length s: random knots, cosine interpolation."""
    n = int(total / spacing) + 3
    k = rng.normal(0, 1, n)
    u = s / spacing
    i = np.floor(u).astype(np.int64)
    f = u - i
    f = 0.5 - 0.5 * np.cos(np.pi * f)
    return k[i] * (1 - f) + k[i + 1] * f


def ink_coverage(paths, h, w, ppm, width_mm, rng, wobble_mm=0.045, flow=0.22):
    """Opacity map (h, w) in [0, 1) for one pen."""
    acc = np.zeros(h * w, dtype=np.float64)
    if not paths:
        return acc.reshape(h, w)
    A = np.vstack([p[:-1] for p in paths]) * ppm
    B = np.vstack([p[1:] for p in paths]) * ppm
    D = B - A
    L = np.hypot(D[:, 0], D[:, 1])
    step = 0.33
    cnt = np.maximum(1, np.ceil(L / step)).astype(np.int64)
    total = int(cnt.sum())
    seg = np.repeat(np.arange(len(L)), cnt)
    first = np.cumsum(cnt) - cnt
    t = (np.arange(total) - first[seg] + 0.5) / cnt[seg]
    x = A[seg, 0] + D[seg, 0] * t
    y = A[seg, 1] + D[seg, 1] * t
    wgt = (L / cnt)[seg]
    # Arc length in mm from the start of the layer, for noise along strokes.
    s0 = np.cumsum(L) - L
    s = (s0[seg] + L[seg] * t) / ppm
    smax = float(L.sum() / ppm) + 1.0
    if wobble_mm > 0:
        x += wobble_mm * ppm * _knot_noise(s, 1.7, rng, smax)
        y += wobble_mm * ppm * _knot_noise(s, 1.7, rng, smax)
    if flow > 0:
        wgt = wgt * np.clip(1.0 + flow * _knot_noise(s, 5.0, rng, smax)
                            + 0.5 * flow * _knot_noise(s, 0.6, rng, smax), 0.35, 1.8)
    # Ink pools where the pen touches down and where it lifts.
    nseg = np.array([len(p) - 1 for p in paths])
    ends_at = np.cumsum(nseg) - 1
    starts_at = ends_at - nseg + 1
    blob = np.zeros(len(L))
    blob[starts_at] += 1.0
    blob[ends_at] += 0.6
    edge = np.where((t * cnt[seg] < 1.0), blob[seg], 0.0)
    wgt = wgt + edge * 0.9

    x = np.clip(x - 0.5, 0, w - 1.001)
    y = np.clip(y - 0.5, 0, h - 1.001)
    ix = x.astype(np.int64)
    iy = y.astype(np.int64)
    fx = x - ix
    fy = y - iy
    base = iy * w + ix
    for off, ww in ((0, (1 - fx) * (1 - fy)), (1, fx * (1 - fy)),
                    (w, (1 - fx) * fy), (w + 1, fx * fy)):
        acc += np.bincount(base + off, weights=wgt * ww, minlength=h * w)[:h * w]
    acc = acc.reshape(h, w)
    sigma = max(0.42, 0.40 * width_mm * ppm)
    acc = _blur(acc, sigma)
    # Gain chosen so the centre of one clean stroke reaches ~92 % opacity.
    k = 2.5 * sigma * np.sqrt(2 * np.pi)
    return 1.0 - np.exp(-k * acc)


def render(drawing, ppm=6.0, seed=1, pen_scale=1.0):
    """Render a processed Drawing to a float RGB image, `ppm` pixels per mm."""
    rng = np.random.default_rng(seed)
    w = int(round(drawing.width * ppm))
    h = int(round(drawing.height * ppm))
    img = paper(h, w, rng, ppm)
    for layer in drawing.layers:
        cov = ink_coverage(layer.paths, h, w, ppm, layer.width * pen_scale, rng)
        pen = _rgb(layer.color)
        img *= (1.0 - cov[..., None] * (1.0 - pen[None, None, :])).astype(np.float32)
    return np.clip(img, 0, 1)


def to_image(arr):
    return Image.fromarray((np.clip(arr, 0, 1) * 255 + 0.5).astype(np.uint8), "RGB")


def save_preview(drawing, path, ppm=6.0, seed=1):
    to_image(render(drawing, ppm=ppm, seed=seed)).save(path)


# --------------------------------------------------------------------------
# Composites


def contact_sheet(drawings, path, cell=(560, 420), cols=3):
    """All pieces on one dark board, each sheet scaled to fit its cell."""
    rows = (len(drawings) + cols - 1) // cols
    cw, ch = cell
    pad = 26
    board = Image.new("RGB", (cols * cw + pad, rows * ch + pad), (38, 40, 44))
    draw = ImageDraw.Draw(board)
    for i, d in enumerate(drawings):
        bw, bh = cw - pad, ch - pad - 22
        ppm = min(bw / d.width, bh / d.height)
        # Render at 2x and downsample: thin pens stay crisp but not jagged.
        im = to_image(render(d, ppm=ppm * 2, seed=i + 1, pen_scale=1.25))
        im = im.resize((int(d.width * ppm), int(d.height * ppm)), Image.LANCZOS)
        x = pad + (i % cols) * cw + (bw - im.width) // 2
        y = pad + (i // cols) * ch + (bh - im.height) // 2
        board.paste((18, 19, 22), (x + 4, y + 5, x + im.width + 4, y + im.height + 5))
        board.paste(im, (x, y))
        label = f"{d.title}  seed {d.seed}"
        draw.text((x + 1, pad + (i // cols) * ch + bh + 5), label,
                  fill=(200, 198, 190))
    if str(path).lower().endswith((".jpg", ".jpeg")):
        board.save(path, quality=88)
    else:
        board.save(path)


def _desk(w, h, rng):
    """Dark cutting-mat surface with a faint grid, lit from the upper left."""
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    base = np.array([0.105, 0.150, 0.150], dtype=np.float32)
    light = 1.25 - 0.55 * np.hypot((xx - 0.25 * w) / w, (yy - 0.1 * h) / h)
    img = base[None, None, :] * light[..., None]
    img *= (1.0 + 0.05 * _lowfreq(h, w, 300, rng) + 0.03 * _lowfreq(h, w, 6, rng))[..., None]
    grid = np.zeros((h, w), dtype=np.float32)
    pitch = w / 26.0                   # grid squares
    for k in range(int(w / pitch) + 2):
        x = int(k * pitch + 0.31 * pitch)
        if x < w:
            grid[:, x:x + 2] = 0.55 if k % 5 else 1.0
    for k in range(int(h / pitch) + 2):
        y = int(k * pitch + 0.62 * pitch)
        if y < h:
            grid[y:y + 2, :] = np.maximum(grid[y:y + 2, :], 0.55 if k % 5 else 1.0)
    img += 0.055 * grid[..., None] * np.array([0.8, 1.0, 0.9], dtype=np.float32)
    return img


def flat_lay(sheets, path, size=(1600, 900), seed=7):
    """Photo-like picture of plotted sheets lying on a desk.

    sheets: list of (Drawing, centre_x, centre_y, height_fraction, degrees),
    positions as fractions of the picture. Built at 2x and reduced.
    """
    rng = np.random.default_rng(seed)
    W, H = size[0] * 2, size[1] * 2
    canvas = to_image(_desk(W, H, rng)).convert("RGB")
    for n, (d, cx, cy, hf, deg) in enumerate(sheets):
        ph = hf * H
        ppm = ph / d.height
        arr = render(d, ppm=ppm, seed=seed + n, pen_scale=1.15)
        hh, ww = arr.shape[:2]
        # A sheet is never perfectly flat: a faint lighting gradient across it.
        yy, xx = np.mgrid[0:hh, 0:ww].astype(np.float32)
        arr = arr * (1.045 - 0.05 * (0.6 * xx / ww + 0.4 * yy / hh))[..., None]
        sheet = to_image(arr).convert("RGBA")
        rot = sheet.rotate(deg, resample=Image.BICUBIC, expand=True)
        alpha = rot.split()[3]
        px = int(cx * W - rot.width / 2)
        py = int(cy * H - rot.height / 2)
        # Two shadows: a tight dark contact line and a wide soft one.
        for blur, dx, dy, strength in ((5, 3, 4, 0.55), (34, 16, 26, 0.50)):
            pad = blur * 3
            sh = Image.new("L", (rot.width + 2 * pad, rot.height + 2 * pad), 0)
            sh.paste(alpha, (pad, pad))
            sh = sh.filter(ImageFilter.GaussianBlur(blur)).point(lambda v: int(v * strength))
            canvas.paste((0, 0, 0), (px - pad + dx, py - pad + dy), sh)
        canvas.paste(rot, (px, py), alpha)
    out = np.asarray(canvas.resize(size, Image.LANCZOS), dtype=np.float32) / 255.0
    # Lens: vignette and a little sensor grain.
    h, w = out.shape[:2]
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    r2 = ((xx - w / 2) / (w / 2)) ** 2 + ((yy - h / 2) / (h / 2)) ** 2
    out *= (1.0 - 0.16 * r2)[..., None]
    out += rng.normal(0, 0.008, out.shape).astype(np.float32)
    to_image(out).save(path, quality=90)
