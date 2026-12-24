#!/usr/bin/env python3
"""Measure the modem against the channel simulator and write docs/results.json.

Every number in the README's tables and every point on the published curves
comes from this script.  Nothing here is fitted or smoothed: each point is
N independent transmissions with different noise/room seeds.

    python3 tools/measure.py            # full run, a few minutes on 2 cores
    python3 tools/measure.py --quick    # 4 trials per point, for a sanity check
"""
import argparse
import json
import os
import sys
import time
from multiprocessing import Pool

import numpy as np

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(HERE, "src"))
from modem import ReceiveError, demodulate, modulate, simulate  # noqa: E402
from modem import params as P  # noqa: E402

SIZES = {"robust": 250, "normal": 600, "fast": 600}
SNR_RANGE = {"robust": range(-12, 3), "normal": range(-4, 11), "fast": range(3, 18)}
_tx_cache = {}


def _tx(profile):
    if profile not in _tx_cache:
        data = np.random.default_rng(99).integers(0, 256, SIZES[profile], dtype=np.uint8).tobytes()
        x, info = modulate(data, profile)
        _tx_cache[profile] = (data, x, info["coded_bits"])
    return _tx_cache[profile]


def trial(job):
    """One transmission. Returns (ok, raw BER or 0.5 if nothing was demodulated)."""
    profile, seed, ch = job
    data, x, coded = _tx(profile)
    y, fs = simulate(x, P.FS, seed=seed, **ch)
    try:
        res = demodulate(y, fs)
        ok, st = res.data == data, res.stats
    except ReceiveError as e:
        ok, st = False, e.stats
    rx = st.get("coded_bits_rx")
    ber = float(np.mean(rx[:len(coded)] != coded)) if rx is not None and len(rx) >= len(coded) else 0.5
    return ok, ber


def sweep(pool, name, values, make_channel, trials):
    out = {}
    for prof in P.PROFILES:
        vals = values[prof] if isinstance(values, dict) else values
        jobs = [(prof, 1000 * i + s, make_channel(v)) for i, v in enumerate(vals) for s in range(trials)]
        res = pool.map(trial, jobs, chunksize=4)
        rows = []
        for i, v in enumerate(vals):
            r = res[i * trials:(i + 1) * trials]
            rows.append({"x": v, "ok": sum(o for o, _ in r), "n": trials,
                         "ber": float(np.mean([b for _, b in r]))})
        out[prof] = rows
        print(f"  {name:<6} {prof:<7} " + " ".join(f"{r['x']:g}:{r['ok']}/{r['n']}" for r in rows),
              flush=True)
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--quick", action="store_true", help="4 trials per point instead of 20/10")
    ap.add_argument("--jobs", type=int, default=2, help="worker processes (default 2)")
    ap.add_argument("-o", "--output", default=os.path.join(HERE, "docs", "results.json"))
    a = ap.parse_args()
    n_snr, n_lim = (4, 4) if a.quick else (20, 10)
    t0 = time.time()
    results = {"payload_bytes": SIZES, "trials_snr": n_snr, "trials_limits": n_lim,
               "note": "simulated channel only; SNR is wideband over 0-24 kHz"}
    with Pool(a.jobs) as pool:
        results["snr"] = sweep(pool, "snr", {k: list(v) for k, v in SNR_RANGE.items()},
                               lambda v: dict(snr_db=v, offset_s=0.2), n_snr)
        results["snr_echo"] = sweep(pool, "snr+e", {k: list(v) for k, v in SNR_RANGE.items()},
                                    lambda v: dict(snr_db=v, echo=True, offset_s=0.2), n_snr)
        results["echo"] = sweep(pool, "drr", [20, 15, 12, 10, 8, 6, 4, 2, 0, -2, -4],
                                lambda v: dict(snr_db=25, echo=True, drr_db=v), n_lim)
        results["rt60"] = sweep(pool, "rt60", [0.15, 0.3, 0.6, 1.0],
                                lambda v: dict(snr_db=25, echo=True, rt60=v), n_lim)
        results["drift"] = sweep(pool, "drift", [-3000, -2000, -1000, -300, -100, 100, 300, 1000, 2000, 3000],
                                 lambda v: dict(snr_db=20, drift_ppm=v), n_lim)
        results["clip"] = sweep(pool, "clip", [0.7, 0.5, 0.3, 0.2, 0.1, 0.05, 0.02],
                                lambda v: dict(snr_db=25, clip=v), n_lim)
        results["rate"] = sweep(pool, "rate", [16000, 22050, 32000, 44100, 96000],
                                lambda v: dict(snr_db=20, out_rate=v), n_lim)
    results["seconds"] = round(time.time() - t0, 1)
    with open(a.output, "w") as f:
        json.dump(results, f, indent=1)
    print(f"wrote {a.output} in {results['seconds']} s")


if __name__ == "__main__":
    main()
