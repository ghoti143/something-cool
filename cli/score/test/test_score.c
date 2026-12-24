/* test_score.c: nobody can listen to the output while it is being built, so
 * everything that can be checked by measurement is checked here.
 *
 *   make test        (or: build/test_score build)
 *
 * The first argument is the directory holding the `score` binary, used for
 * the command-line tests.
 */
#include "score.h"
#include <math.h>
#include <stdlib.h>
#include <string.h>

#define TAU 6.283185307179586476925

static int n_pass, n_fail;
#define CHECK(cond, ...) do { if (cond) n_pass++; else { n_fail++; \
        printf("  FAIL %s:%d  ", __FILE__, __LINE__); printf(__VA_ARGS__); printf("\n"); } } while (0)
static void section(const char *name) { printf("%s\n", name); }
static double db(double x) { return 20 * log10(x > 1e-15 ? x : 1e-15); }

/* ---------------------------------------------------------- measuring ---- */

/* Frequency of the lowest strong partial, by phase vocoder: take two FFTs a
 * few samples apart and see how far the phase of the peak bin has turned.
 * That gives the frequency to a small fraction of a bin, and it is not
 * disturbed by the tone getting louder or quieter. */
static double measure_f0(const float *x, int fs, int N, int start, double fmin) {
    const int H = 128;
    double *re = malloc(sizeof(double) * (size_t)N), *im = malloc(sizeof(double) * (size_t)N);
    double *mag = malloc(sizeof(double) * (size_t)N), ph[2][3] = {{0}};
    int k0 = 0;
    for (int pass = 0; pass < 2; pass++) {
        for (int i = 0; i < N; i++) {
            re[i] = x[start + pass * H + i] * (0.5 - 0.5 * cos(TAU * i / N));
            im[i] = 0;
        }
        fft(re, im, N, 0);
        if (pass == 0) {
            double mx = 0;
            int kmin = (int)(fmin * N / fs);
            if (kmin < 2) kmin = 2;
            for (int k = 0; k < N / 2; k++) { mag[k] = hypot(re[k], im[k]); if (k >= kmin && mag[k] > mx) mx = mag[k]; }
            for (int k = kmin; k < N / 2 - 1; k++)
                if (mag[k] >= 0.1 * mx && mag[k] >= mag[k - 1] && mag[k] > mag[k + 1]) { k0 = k; break; }
        }
        ph[pass][0] = atan2(im[k0], re[k0]);
    }
    double d = ph[1][0] - ph[0][0] - TAU * k0 * H / N;
    d -= TAU * floor(d / TAU + 0.5);
    double f = (k0 + d * N / (TAU * H)) * fs / N;
    free(re); free(im); free(mag);
    return f;
}

/* Fraction of a periodic signal's power that is NOT at a harmonic of f, in
 * dB. For a perfectly band-limited oscillator this is the noise floor; for a
 * naive one it is the aliasing. */
static double inharmonic_db(const float *x, int N, int fs, double f) {
    static const double a[4] = {0.35875, 0.48829, 0.14128, 0.01168};      /* Blackman-Harris */
    double *re = malloc(sizeof(double) * (size_t)N), *im = malloc(sizeof(double) * (size_t)N);
    for (int i = 0; i < N; i++) {
        double w = a[0] - a[1] * cos(TAU * i / N) + a[2] * cos(2 * TAU * i / N) - a[3] * cos(3 * TAU * i / N);
        re[i] = x[i] * w; im[i] = 0;
    }
    fft(re, im, N, 0);
    double tot = 0, other = 0;
    for (int k = 8; k < N / 2; k++) {
        double p = re[k] * re[k] + im[k] * im[k];
        double hb = f * N / fs, near = k / hb;
        double dist = fabs(near - floor(near + 0.5)) * hb;                 /* bins to the nearest harmonic */
        tot += p;
        if (dist > 8) other += p;
    }
    free(re); free(im);
    return 10 * log10(other / tot + 1e-30);
}

static double midi_hz(int m) { return 440.0 * pow(2.0, (m - 69) / 12.0); }

/* --------------------------------------------------------------- tests --- */

static void test_fft(void) {
    section("fft");
    enum { N = 1024 };
    double re[N], im[N], e_t = 0, e_f = 0;
    Rng r = rng_make(1, 1);
    for (int i = 0; i < N; i++) { re[i] = rng_f(&r) - 0.5; im[i] = 0; e_t += re[i] * re[i]; }
    double keep = re[37];
    fft(re, im, N, 0);
    for (int i = 0; i < N; i++) e_f += re[i] * re[i] + im[i] * im[i];
    CHECK(fabs(e_f / N - e_t) < 1e-9 * e_t, "Parseval: %g vs %g", e_f / N, e_t);
    fft(re, im, N, 1);
    CHECK(fabs(re[37] / N - keep) < 1e-12, "inverse(forward(x)) != x");
    for (int i = 0; i < N; i++) { re[i] = cos(TAU * 50 * i / N); im[i] = 0; }
    fft(re, im, N, 0);
    CHECK(fabs(re[50] - N / 2.0) < 1e-6 && fabs(re[51]) < 1e-6, "a cosine at bin 50 lands in bin 50");
}

static void test_pitch(void) {
    section("pitch: every instrument plays the frequency it is asked for");
    const int fs = 48000;
    Synth *S = synth_new(fs, STYLE_PULSE);
    synth_set_pad_detune(S, 0);
    int maxn = fs * 8, stereo;
    float *L = malloc(sizeof(float) * (size_t)maxn), *R = malloc(sizeof(float) * (size_t)maxn);
    static const struct { int inst, lo, hi, N; double start, tol; } T[] = {
        /* inst, lowest and highest note, FFT size, where to start measuring (s), allowed error (cents) */
        {INST_BOX, 48, 103, 32768, 0.03, 0.2}, {INST_GLASS, 55, 100, 32768, 0.03, 0.2},
        {INST_PLUCK, 43, 103, 32768, 0.03, 0.2},
        /* These are measured from 0.7 s, once the attack is over. While an
         * envelope or a filter sweep is still moving, the phase of the tone
         * moves with it, and measured from the first instant that reads as
         * a pitch error of one to three cents on the lowest notes. */
        {INST_PAD, 45, 84, 32768, 0.7, 0.2},  {INST_SUB, 28, 60, 32768, 0.7, 0.2},
        {INST_BASS, 28, 60, 32768, 0.7, 0.2}, {INST_EPIANO, 45, 88, 32768, 0.7, 0.2},
        /* the lead has vibrato after 0.25 s, so it is measured before that */
        {INST_LEAD, 55, 100, 8192, 0.03, 0.2},
    };
    for (size_t t = 0; t < sizeof T / sizeof T[0]; t++) {
        double worst = 0; int worst_m = 0, count = 0;
        for (int m = T[t].lo; m <= T[t].hi; m++) {
            memset(L, 0, sizeof(float) * (size_t)maxn);
            int n = synth_voice(S, T[t].inst, m, 0.8, 2.0, (uint32_t)m, L, R, maxn, &stereo);
            int start = (int)(T[t].start * fs);
            CHECK(n >= start + T[t].N + 128, "%s note %d is too short to measure (%d samples)", INST_NAMES[T[t].inst], m, n);
            double f = measure_f0(L, fs, T[t].N, start, 20), cents = 1200 * log2(f / midi_hz(m));
            if (fabs(cents) > fabs(worst)) { worst = cents; worst_m = m; }
            count++;
        }
        printf("  %-7s %3d notes, MIDI %d-%d: worst error %+.3f cents (at note %d)\n", INST_NAMES[T[t].inst],
               count, T[t].lo, T[t].hi, worst, worst_m);
        CHECK(fabs(worst) < T[t].tol, "%s is %.2f cents off at MIDI %d (allowed %.1f)", INST_NAMES[T[t].inst], worst, worst_m, T[t].tol);
    }
    /* With its detune on, the pad is two saws 7 cents either side of the
     * note: whatever the measurement locks on to must lie between them. */
    synth_set_pad_detune(S, 7);
    {
        /* A 5.5 s window resolves the two saws as separate spectral peaks. */
        enum { N = 262144 };
        double *re = malloc(sizeof(double) * N), *im = malloc(sizeof(double) * N);
        memset(L, 0, sizeof(float) * (size_t)maxn);
        synth_voice(S, INST_PAD, 69, 0.8, 6.5, 1, L, R, maxn, &stereo);
        for (int i = 0; i < N; i++) { re[i] = (L[i + 24000] + R[i + 24000]) * (0.5 - 0.5 * cos(TAU * i / N)); im[i] = 0; }
        fft(re, im, N, 0);
        double best[2] = {0, 0}; int at[2] = {0, 0};
        int kc = (int)(440.0 * N / fs);
        for (int k = kc - 40; k <= kc + 40; k++) {
            double p = re[k] * re[k] + im[k] * im[k];
            int side = k > kc;
            if (p > best[side]) { best[side] = p; at[side] = k; }
        }
        double lo = 1200 * log2(at[0] * (double)fs / N / 440.0), hi = 1200 * log2(at[1] * (double)fs / N / 440.0);
        printf("  pad, detune on: the two saws sit at %+.2f and %+.2f cents (designed: -7, +7)\n", lo, hi);
        CHECK(fabs(lo + 7) < 0.8 && fabs(hi - 7) < 0.8, "pad detune is %.2f / %.2f cents", lo, hi);
        free(re); free(im);
    }
    free(L); free(R); synth_free(S);
}

static void test_alias(void) {
    section("aliasing: band-limited oscillators against a naive one");
    enum { N = 65536 };
    static float buf[N];
    for (int fs = 44100; fs <= 48000; fs += 3900) {
        Synth *S = synth_new(fs, STYLE_PULSE);
        double worst = -999, worst_naive = 999;
        for (int shape = 0; shape < 2; shape++) {
            for (int m = 60; m <= 120; m += 3) {
                /* a few cents sharp, so the period is never a whole number of samples */
                double f = midi_hz(m) * 1.0037;
                if (f > 0.45 * fs) break;
                synth_osc_test(S, shape, f, buf, N);
                double d = inharmonic_db(buf, N, fs, f);
                if (d > worst) worst = d;
                if (shape == 0 && m >= 84) {
                    for (int i = 0; i < N; i++) { double p = fmod(i * f / fs, 1.0); buf[i] = (float)(2 * p - 1); }
                    d = inharmonic_db(buf, N, fs, f);
                    if (d < worst_naive) worst_naive = d;
                }
            }
        }
        printf("  %d Hz: wavetable saw/square, C4..C9: worst %.1f dB;  naive saw, C6 up: best %.1f dB\n",
               fs, worst, worst_naive);
        CHECK(worst < -70, "band-limited oscillator has %.1f dB of non-harmonic energy", worst);
        CHECK(worst_naive > -40, "the naive saw should alias audibly (%.1f dB): is the test blind?", worst_naive);
        synth_free(S);
    }
}

static void test_voices(void) {
    section("voices: finite, bounded, end at zero, no DC");
    const int fs = 48000;
    int maxn = fs * 12, stereo;
    float *L = malloc(sizeof(float) * (size_t)maxn), *R = malloc(sizeof(float) * (size_t)maxn);
    for (int style = 0; style < STYLE_COUNT; style++) {
        Synth *S = synth_new(fs, style);
        for (int inst = 0; inst < INST_COUNT; inst++) {
            for (int m = 30; m <= 102; m += 9) {
                int midi = inst == INST_HAT ? (m & 1 ? 46 : 42) : m;
                int n = synth_voice(S, inst, midi, 1.0, 0.7, (uint32_t)(m * 7 + inst), L, R, maxn, &stereo);
                double pk = 0, sum = 0; int bad = 0;
                for (int i = 0; i < n; i++) {
                    if (!isfinite(L[i]) || (stereo && !isfinite(R[i]))) bad = 1;
                    if (fabs(L[i]) > pk) pk = fabs(L[i]);
                    sum += L[i];
                }
                CHECK(!bad, "%s note %d produced NaN/Inf", INST_NAMES[inst], midi);
                CHECK(n > 0 && n <= (int)((0.7 + synth_max_tail()) * fs), "%s note %d length %d", INST_NAMES[inst], midi, n);
                CHECK(pk > 0.01 && pk < 2.0, "%s note %d peak %.3f", INST_NAMES[inst], midi, pk);
                CHECK(L[n - 1] == 0.0f, "%s note %d does not end at zero", INST_NAMES[inst], midi);
                CHECK(fabs(sum / n) < 0.01, "%s note %d has DC %.4f", INST_NAMES[inst], midi, sum / n);
            }
        }
        synth_free(S);
    }
    free(L); free(R);
}

static void test_limiter(void) {
    section("limiter");
    const int fs = 48000, n = fs;
    float *L = malloc(sizeof(float) * (size_t)n), *R = malloc(sizeof(float) * (size_t)n), *q = malloc(sizeof(float) * (size_t)n);
    Rng r = rng_make(3, 3);
    /* quiet music with sudden bursts four times over full scale */
    for (int i = 0; i < n; i++) {
        double burst = (i / 4000) % 3 == 1 ? 4.0 : 0.2;
        L[i] = (float)(burst * sin(TAU * 440 * i / fs));
        R[i] = (float)(burst * (rng_f(&r) * 2 - 1));
        if (i == 30000) L[i] = 9.0f;                  /* and one single-sample spike */
        q[i] = (float)(0.3 * sin(TAU * 220 * i / fs));
    }
    double frac, pk = 0, ceiling = 0.89;
    double red = limiter(L, R, n, fs, ceiling, &frac);
    for (int i = 0; i < n; i++) { if (fabs(L[i]) > pk) pk = fabs(L[i]); if (fabs(R[i]) > pk) pk = fabs(R[i]); }
    CHECK(pk <= ceiling + 1e-6, "peak %.4f over ceiling %.4f", pk, ceiling);
    CHECK(red > 12 && frac > 0.2, "limiter reports %.1f dB on %.0f%% of samples", red, frac * 100);
    /* the gain must move smoothly: no jump bigger than a slow fade between samples */
    double maxstep = 0;
    for (int i = 4001; i < 8000; i++) {
        double g0 = fabs(sin(TAU * 440 * (i - 1) / fs)) > 0.2 ? fabs(L[i - 1]) / (4.0 * fabs(sin(TAU * 440 * (i - 1) / fs))) : -1;
        double g1 = fabs(sin(TAU * 440 * i / fs)) > 0.2 ? fabs(L[i]) / (4.0 * fabs(sin(TAU * 440 * i / fs))) : -1;
        if (g0 > 0 && g1 > 0 && fabs(g1 - g0) > maxstep) maxstep = fabs(g1 - g0);
    }
    CHECK(maxstep < 0.01, "limiter gain jumps by %.4f between samples", maxstep);
    /* a signal under the ceiling must come out untouched */
    float *q2 = malloc(sizeof(float) * (size_t)n);
    memcpy(q2, q, sizeof(float) * (size_t)n);
    red = limiter(q, q2, n, fs, ceiling, &frac);
    int same = 1;
    for (int i = 0; i < n; i++) if (q[i] != (float)(0.3 * sin(TAU * 220 * i / fs))) same = 0;
    CHECK(same && red == 0 && frac == 0, "limiter altered a quiet signal");
    free(L); free(R); free(q); free(q2);
}

static void test_reverb(void) {
    section("reverb: decay time and stability");
    const int fs = 48000;
    static const double want[] = {1.5, 2.2, 5.5};
    for (int t = 0; t < 3; t++) {
        int n = (int)(fs * (want[t] * 1.6 + 1));
        float *in = calloc((size_t)n, sizeof(float)), *l = malloc(sizeof(float) * (size_t)n), *r = malloc(sizeof(float) * (size_t)n);
        in[0] = 1.0f;
        Reverb *rv = reverb_new(fs, want[t], 1.0, fs);         /* damping off: measure the loop gains */
        reverb_process(rv, in, in, l, r, n);
        reverb_free(rv);
        /* Schroeder's method: integrate the energy backwards, read off the slope */
        double *edc = malloc(sizeof(double) * (size_t)n), acc = 0, lr = 0, ll = 0, rr = 0;
        int bad = 0;
        for (int i = n - 1; i >= 0; i--) {
            if (!isfinite(l[i]) || !isfinite(r[i])) bad = 1;
            acc += (double)l[i] * l[i] + (double)r[i] * r[i]; edc[i] = acc;
            lr += (double)l[i] * r[i]; ll += (double)l[i] * l[i]; rr += (double)r[i] * r[i];
        }
        int i5 = 0, i35 = 0;
        for (int i = 0; i < n; i++) {
            double d = 10 * log10(edc[i] / edc[0] + 1e-30);
            if (!i5 && d < -5) i5 = i;
            if (!i35 && d < -35) { i35 = i; break; }
        }
        double rt = 2.0 * (i35 - i5) / fs, corr = lr / sqrt(ll * rr);
        printf("  asked for RT60 %.1f s, measured %.2f s; left/right correlation %.3f\n", want[t], rt, corr);
        CHECK(!bad, "reverb produced NaN");
        CHECK(i35 > 0 && fabs(rt / want[t] - 1) < 0.08, "RT60 %.2f s, wanted %.2f", rt, want[t]);
        CHECK(fabs(corr) < 0.3, "reverb channels are %.2f correlated: not stereo", corr);
        free(in); free(l); free(r); free(edc);
    }
}

/* melody of one section as a list of (step-in-section, midi) */
static int melody_of(const Score *s, const Section *sec, int *out, int max) {
    int n = 0, spb = s->beats_per_bar * 4;
    for (int i = 0; i < s->nnotes && n < max; i++) {
        const Note *nt = &s->notes[i];
        if (nt->part != PART_MELODY || nt->bar < sec->first_bar || nt->bar >= sec->first_bar + sec->nbars) continue;
        out[n++] = ((nt->bar - sec->first_bar) * spb + nt->step) * 256 + nt->midi;
    }
    return n;
}

static void test_composer(void) {
    section("composer: scale, form, cadence, motifs, variety");
    enum { SEEDS = 40 };
    for (int style = 0; style < STYLE_COUNT; style++) {
        int tonics[12] = {0}, modes[MODE_COUNT] = {0}, off_scale = 0, bad_range = 0, bad_time = 0;
        int end_tonic = 0, end_home = 0, start_home = 0, dim_used = 0, bars_repeat = 0, varied = 0, shared_ok = 0, has_rep = 0;
        int metres[5] = {0};
        uint64_t sig[SEEDS]; double bpms[SEEDS];
        for (int seed = 0; seed < SEEDS; seed++) {
            Score *s = compose((uint64_t)seed * 7919 + 11, style, 0);
            tonics[s->tonic_pc]++; modes[s->mode]++; metres[s->beats_per_bar]++; bpms[seed] = s->bpm;
            const Note *last_mel = NULL;
            for (int i = 0; i < s->nnotes; i++) {
                const Note *n = &s->notes[i];
                if (n->part != PART_DRUMS) {
                    if (!score_in_scale(s, n->midi)) off_scale++;
                    if (n->midi < 24 || n->midi > 108) bad_range++;
                }
                if (!(n->t >= 0) || !(n->dur > 0) || n->t > s->end_time || !(n->vel > 0 && n->vel <= 1) ||
                    n->pan < -1 || n->pan > 1 || n->bar < 0 || n->bar >= s->nbars) bad_time++;
                if (n->part == PART_MELODY && (!last_mel || n->t >= last_mel->t)) last_mel = n;
            }
            if (last_mel && (last_mel->midi - s->tonic_pc) % 12 == 0 && last_mel->bar == s->nbars - 1) end_tonic++;
            if (s->chord[s->nbars - 1] == 0) end_home++;
            /* the diminished triad is the degree whose fifth is a tritone */
            for (int b = 0; b < s->nbars; b++) {
                int d = s->chord[b];
                if ((SCALES[s->mode][(d + 4) % 7] - SCALES[s->mode][d] + 12) % 12 == 6) dim_used++;
            }
            const Section *A0 = NULL, *A1 = NULL;
            for (int i = 0; i < s->nsec; i++) {
                if (s->sec[i].letter == 'A' && s->sec[i].rep == 0) A0 = &s->sec[i];
                if (s->sec[i].letter == 'A' && s->sec[i].rep == 1) A1 = &s->sec[i];
            }
            if (A0 && s->chord[A0->first_bar] == 0) start_home++;
            int m0[256], m1[256], n0 = A0 ? melody_of(s, A0, m0, 256) : 0;
            /* bar 1 and bar 5 of the theme are the same motif on the same chord */
            int spb = s->beats_per_bar * 4, same = 1, c0 = 0, c4 = 0;
            for (int i = 0; i < n0; i++) { if (m0[i] / 256 < spb) c0++; if (m0[i] / 256 >= 4 * spb && m0[i] / 256 < 5 * spb) c4++; }
            if (c0 != c4 || c0 == 0) same = 0;
            for (int i = 0; same && i < c0; i++) {
                int found = 0;
                for (int j = 0; j < n0; j++) if (m0[j] == m0[i] + 4 * spb * 256) found = 1;
                if (!found) same = 0;
            }
            bars_repeat += same;
            uint64_t h = 1469598103934665603ULL;
            for (int i = 0; i < n0; i++) { h ^= (uint64_t)m0[i]; h *= 1099511628211ULL; }
            sig[seed] = h ^ ((uint64_t)s->tonic_pc << 56);
            if (A1) {
                has_rep++;
                int n1 = melody_of(s, A1, m1, 256), shared = 0;
                for (int i = 0; i < n0; i++) for (int j = 0; j < n1; j++) if (m0[i] == m1[j]) { shared++; break; }
                if (shared * 10 >= n0 * 6) shared_ok++;                 /* the tune is recognisable */
                if (n1 != n0 || shared != n0) varied++;                 /* but not a copy */
            }
            /* time runs forward and the music box slows down at the end */
            for (int k = 0; k < s->nbeats; k++) if (!(s->beat_time[k + 1] > s->beat_time[k])) bad_time++;
            if (style == STYLE_MUSICBOX) {
                double first = s->beat_time[1] - s->beat_time[0], lastb = s->beat_time[s->nbeats] - s->beat_time[s->nbeats - 1];
                (void)lastb;
                double slow = s->beat_time[s->nbeats - s->beats_per_bar] - s->beat_time[s->nbeats - s->beats_per_bar - 1];
                CHECK(slow > 1.5 * first, "music box does not slow down at the end (seed %d)", seed);
            }
            CHECK(s->nsec >= 3 && s->sec[0].letter == 'I' && s->sec[s->nsec - 1].letter == 'O', "form lacks intro/outro");
            score_free(s);
        }
        int nt = 0, nm = 0, distinct = 0, nb = 0;
        for (int i = 0; i < 12; i++) nt += tonics[i] > 0;
        for (int i = 0; i < MODE_COUNT; i++) nm += modes[i] > 0;
        for (int i = 0; i < SEEDS; i++) {
            int dup = 0, dupb = 0;
            for (int j = 0; j < i; j++) { if (sig[j] == sig[i]) dup = 1; if (bpms[j] == bpms[i]) dupb = 1; }
            distinct += !dup; nb += !dupb;
        }
        printf("  %-8s %d seeds: %d tonics, %d modes, %d tempi, %d distinct themes; theme varied on return in %d/%d\n",
               STYLE_NAMES[style], SEEDS, nt, nm, nb, distinct, varied, has_rep);
        CHECK(off_scale == 0, "%s: %d notes off the scale", STYLE_NAMES[style], off_scale);
        CHECK(bad_range == 0, "%s: %d notes outside MIDI 24..108", STYLE_NAMES[style], bad_range);
        CHECK(bad_time == 0, "%s: %d notes with bad time/velocity/pan", STYLE_NAMES[style], bad_time);
        CHECK(end_tonic == SEEDS, "%s: melody ends on the tonic in only %d/%d", STYLE_NAMES[style], end_tonic, SEEDS);
        CHECK(end_home == SEEDS && start_home == SEEDS, "%s: does not start and end on the home chord", STYLE_NAMES[style]);
        CHECK(dim_used == 0, "%s: diminished chord used %d times", STYLE_NAMES[style], dim_used);
        CHECK(bars_repeat == SEEDS, "%s: motif returns in bar 5 in only %d/%d", STYLE_NAMES[style], bars_repeat, SEEDS);
        CHECK(has_rep > 0 && shared_ok == has_rep, "%s: A' recognisable in only %d/%d", STYLE_NAMES[style], shared_ok, has_rep);
        CHECK(varied * 10 >= has_rep * 7, "%s: A' is a plain copy too often (%d/%d varied)", STYLE_NAMES[style], varied, has_rep);
        CHECK(nt >= 10 && nm >= 3 && nb >= 12 && distinct == SEEDS, "%s: not enough variety", STYLE_NAMES[style]);
        if (style == STYLE_MUSICBOX) CHECK(metres[3] > 5 && metres[4] > 5, "music box should use both 3/4 and 4/4");
    }
    /* same seed, same score */
    Score *a = compose(12345, STYLE_PULSE, 60), *b = compose(12345, STYLE_PULSE, 60);
    CHECK(a->nnotes == b->nnotes && !memcmp(a->notes, b->notes, sizeof(Note) * (size_t)a->nnotes), "composer is not deterministic");
    score_free(a); score_free(b);
    /* --duration is honoured to within a section or so */
    for (int style = 0; style < STYLE_COUNT; style++) {
        static const double want[] = {40, 120, 300};
        for (int k = 0; k < 3; k++) {
            Score *s = compose(5, style, want[k]);
            CHECK(fabs(s->end_time - want[k]) < 30, "%s: asked for %.0f s, got %.0f s", STYLE_NAMES[style], want[k], s->end_time);
            score_free(s);
        }
    }
}

static void test_render(void) {
    section("render: whole pieces");
    const int fs = 48000;
    for (int style = 0; style < STYLE_COUNT; style++) {
        for (int seed = 1; seed <= 3; seed++) {
            Score *s = compose((uint64_t)seed * 101, style, 45);
            RenderOpts ro = { fs, 0, 0 };
            Audio *a = render(s, &ro);
            int bad = 0;
            double pk = 0, suml = 0, sumr = 0;
            for (int i = 0; i < a->n; i++) {
                if (!isfinite(a->L[i]) || !isfinite(a->R[i])) bad++;
                if (fabs(a->L[i]) > pk) pk = fabs(a->L[i]);
                if (fabs(a->R[i]) > pk) pk = fabs(a->R[i]);
                suml += a->L[i]; sumr += a->R[i];
            }
            /* loudness second by second through the body of the piece */
            /* from 3 s in (the ambient pieces fade in) to the final chord, which is meant to die away */
            int b0 = (int)((a->preroll + 3) * fs);
            int b1 = (int)((a->preroll + s->beat_time[s->nbeats - s->beats_per_bar] + 1.0) * fs);
            double wmin = 1e9, wmax = -1e9, ll = 0, rr = 0, lr = 0;
            for (int w = b0; w + fs <= b1; w += fs) {
                double acc = 0;
                for (int i = w; i < w + fs; i++) {
                    acc += (double)a->L[i] * a->L[i] + (double)a->R[i] * a->R[i];
                    ll += (double)a->L[i] * a->L[i]; rr += (double)a->R[i] * a->R[i]; lr += (double)a->L[i] * a->R[i];
                }
                double d = db(sqrt(acc / (2.0 * fs)));
                if (d < wmin) wmin = d;
                if (d > wmax) wmax = d;
            }
            double head = 0, tail = 0;
            int hn = (int)(0.2 * fs), tn = fs;
            for (int i = 0; i < hn; i++) head += (double)a->L[i] * a->L[i] + (double)a->R[i] * a->R[i];
            for (int i = a->n - tn; i < a->n; i++) tail += (double)a->L[i] * a->L[i] + (double)a->R[i] * a->R[i];
            double corr = lr / sqrt(ll * rr + 1e-30);
            printf("  %-8s seed %3d: peak %6.2f dBFS, RMS %6.1f, per-second RMS %6.1f..%5.1f, DC %+.1e, L/R corr %.2f, limiter %.2f%%\n",
                   STYLE_NAMES[style], seed * 101, db(pk), a->rms_db, wmin, wmax, (suml + sumr) / (2.0 * a->n), corr, a->lim_frac * 100);
            CHECK(bad == 0, "%d NaN/Inf samples", bad);
            CHECK(pk <= pow(10, -1.0 / 20) + 1e-6, "peak %.3f dBFS exceeds the -1 dBFS ceiling", db(pk));
            CHECK(fabs(suml / a->n) < 1e-4 && fabs(sumr / a->n) < 1e-4, "DC offset %g / %g", suml / a->n, sumr / a->n);
            CHECK(a->rms_db > -23 && a->rms_db < -14, "overall loudness %.1f dBFS", a->rms_db);
            CHECK(wmin > -40 && wmax < -8, "per-second loudness runs from %.1f to %.1f dBFS", wmin, wmax);
            CHECK(a->lim_frac < 0.05, "limiter is working on %.1f%% of samples: mix too hot", a->lim_frac * 100);
            CHECK(head == 0, "the first 0.2 s is not silent");
            CHECK(db(sqrt(tail / (2.0 * tn))) < -60, "the last second is at %.1f dBFS, not a faded tail", db(sqrt(tail / (2.0 * tn))));
            CHECK(a->L[a->n - 1] == 0 && a->R[a->n - 1] == 0, "does not end on digital silence");
            CHECK(corr > 0.2 && corr < 0.98, "L/R correlation %.2f: mono or out of phase", corr);
            if (seed == 1) {
                /* determinism, and that the seed matters */
                Audio *b = render(s, &ro);
                CHECK(a->n == b->n && !memcmp(a->L, b->L, sizeof(float) * (size_t)a->n) &&
                      !memcmp(a->R, b->R, sizeof(float) * (size_t)a->n), "rendering the same score twice differs");
                audio_free(b);
                Score *s2 = compose(102, style, 45);
                Audio *c = render(s2, &ro);
                int m = a->n < c->n ? a->n : c->n; double diff = 0;
                for (int i = 0; i < m; i++) diff += fabs(a->L[i] - c->L[i]);
                CHECK(diff / m > 1e-3, "seeds 101 and 102 sound the same");
                audio_free(c); score_free(s2);
            }
            audio_free(a); score_free(s);
        }
    }
    /* other sample rates work and keep the same length in seconds */
    Score *s = compose(9, STYLE_MUSICBOX, 20);
    static const int rates[] = {22050, 44100, 96000};
    for (int k = 0; k < 3; k++) {
        RenderOpts ro = { rates[k], 0, 0 };
        Audio *a = render(s, &ro);
        int bad = 0;
        for (int i = 0; i < a->n; i++) if (!isfinite(a->L[i]) || fabs(a->L[i]) > 0.9) bad++;
        CHECK(bad == 0 && a->rms_db > -23 && a->rms_db < -14, "%d Hz: %d bad samples, RMS %.1f", rates[k], bad, a->rms_db);
        audio_free(a);
    }
    score_free(s);
}

/* The melody the composer wrote should be what comes out of the speakers:
 * render the melody alone, dry of other parts, and check that the strongest
 * pitch at the start of each long-enough note is the note in the score. */
static void test_melody_audible(void) {
    section("score vs sound: the melody notes are in the audio");
    const int fs = 48000, N = 4096;
    int hit = 0, tried = 0;
    for (int style = 0; style < STYLE_COUNT; style++) {
        Score *s = compose(77, style, 40);
        RenderOpts ro = { fs, 1u << PART_MELODY, 1 };
        Audio *a = render(s, &ro);
        float *mono = malloc(sizeof(float) * (size_t)a->n);
        for (int i = 0; i < a->n; i++) mono[i] = 0.5f * (a->L[i] + a->R[i]);
        double *re = malloc(sizeof(double) * N), *im = malloc(sizeof(double) * N);
        for (int i = 0; i < s->nnotes; i++) {
            const Note *n = &s->notes[i];
            if (n->part != PART_MELODY || n->dur < 0.2) continue;
            int start = (int)((a->preroll + n->t + 0.02) * fs);
            if (start + N >= a->n) continue;
            for (int k = 0; k < N; k++) { re[k] = mono[start + k] * (0.5 - 0.5 * cos(TAU * k / N)); im[k] = 0; }
            fft(re, im, N, 0);
            /* compare the energy at this note's fundamental with every other semitone */
            double best = -1; int best_m = 0;
            for (int m = 48; m <= 108; m++) {
                int kb = (int)(midi_hz(m) * N / fs + 0.5);
                double p = 0;
                for (int k = kb - 1; k <= kb + 1; k++) p += re[k] * re[k] + im[k] * im[k];
                if (p > best) { best = p; best_m = m; }
            }
            tried++;
            if (best_m == n->midi) hit++;
        }
        free(re); free(im); free(mono);
        audio_free(a); score_free(s);
    }
    printf("  %d of %d melody notes are the strongest pitch at their own onset\n", hit, tried);
    /* echoes and held notes legitimately win now and then; most must match */
    CHECK(tried > 60 && hit * 100 >= tried * 85, "only %d of %d melody notes found in the audio", hit, tried);
}

/* The same for the harmony: render the bass alone and check that, bar by
 * bar, the strongest low pitch class is the root of the chord in the score. */
static void test_bass_follows_chords(void) {
    section("score vs sound: the bass plays the chord roots");
    const int fs = 48000, N = 32768;
    int hit = 0, tried = 0;
    double *re = malloc(sizeof(double) * N), *im = malloc(sizeof(double) * N);
    for (int style = 0; style < STYLE_COUNT; style++) {
        Score *s = compose(31, style, 60);
        RenderOpts ro = { fs, 1u << PART_BASS, 1 };
        Audio *a = render(s, &ro);
        for (int bar = 0; bar < s->nbars; bar++) {
            int start = (int)((a->preroll + s->beat_time[bar * s->beats_per_bar] + 0.05) * fs);
            if (start + N >= a->n) continue;
            for (int k = 0; k < N; k++) {
                re[k] = (a->L[start + k] + a->R[start + k]) * (0.5 - 0.5 * cos(TAU * k / N)); im[k] = 0;
            }
            fft(re, im, N, 0);
            double pc[12] = {0};
            for (int m = 28; m <= 72; m++) {
                int kb = (int)(midi_hz(m) * N / fs + 0.5);
                pc[m % 12] += re[kb] * re[kb] + im[kb] * im[kb];
            }
            int best = 0;
            for (int i = 1; i < 12; i++) if (pc[i] > pc[best]) best = i;
            int want = (s->tonic_pc + SCALES[s->mode][s->chord[bar]]) % 12;
            tried++;
            if (best == want) hit++;
        }
        audio_free(a); score_free(s);
    }
    free(re); free(im);
    printf("  in %d of %d bars the strongest bass pitch class is the chord root\n", hit, tried);
    CHECK(tried > 60 && hit * 100 >= tried * 90, "bass matches the chord in only %d of %d bars", hit, tried);
}

static unsigned rd16(const unsigned char *p) { return p[0] | (p[1] << 8); }
static unsigned long rd32(const unsigned char *p) { return rd16(p) | ((unsigned long)rd16(p + 2) << 16); }

static void test_cli(const char *bindir) {
    section("command line and WAV file");
    char cmd[1024], path[512], path2[512];
    snprintf(path, sizeof path, "%s/test-a.wav", bindir);
    snprintf(path2, sizeof path2, "%s/test-b.wav", bindir);
    snprintf(cmd, sizeof cmd, "%s/score --help > %s/test-help.txt", bindir, bindir);
    CHECK(system(cmd) == 0, "--help should exit 0");
    snprintf(cmd, sizeof cmd, "%s/score --nonsense 2> %s/test-err.txt", bindir, bindir);
    CHECK(system(cmd) != 0, "an unknown option should fail");
    snprintf(cmd, sizeof cmd, "%s/score --style polka 2> %s/test-err.txt", bindir, bindir);
    CHECK(system(cmd) != 0, "an unknown style should fail");
    snprintf(cmd, sizeof cmd, "%s/score -s 3 -S pulse -n -p > %s/test-score.txt", bindir, bindir);
    CHECK(system(cmd) == 0, "--print-score --no-audio should work");
    {
        char f[512]; snprintf(f, sizeof f, "%s/test-score.txt", bindir);
        FILE *fp = fopen(f, "rb");
        char buf[4096] = {0};
        size_t got = fp ? fread(buf, 1, sizeof buf - 1, fp) : 0;
        if (fp) fclose(fp);
        CHECK(got > 500 && strstr(buf, "SCORE") && strstr(buf, "== A") && strstr(buf, "Form"), "printed score looks wrong");
    }
    for (int pass = 0; pass < 2; pass++) {
        snprintf(cmd, sizeof cmd, "%s/score -q -s 42 -S musicbox -d 12 -r 44100 %s -o %s", bindir, pass ? "--float" : "", path);
        CHECK(system(cmd) == 0, "render failed");
        FILE *f = fopen(path, "rb");
        CHECK(f != NULL, "no output file");
        if (!f) return;
        fseek(f, 0, SEEK_END); long size = ftell(f); fseek(f, 0, SEEK_SET);
        unsigned char *d = malloc((size_t)size);
        CHECK(fread(d, 1, (size_t)size, f) == (size_t)size, "short read");
        fclose(f);
        int bytes = pass ? 4 : 2;
        CHECK(!memcmp(d, "RIFF", 4) && !memcmp(d + 8, "WAVE", 4), "not a RIFF/WAVE file");
        CHECK(rd32(d + 4) == (unsigned long)size - 8, "RIFF size %lu, file is %ld", rd32(d + 4), size);
        /* walk the chunks the way a player would */
        long pos = 12, data_pos = 0; unsigned long data_len = 0, fact = 0; int fmt_ok = 0;
        while (pos + 8 <= size) {
            unsigned long len = rd32(d + pos + 4);
            if (!memcmp(d + pos, "fmt ", 4)) {
                fmt_ok = rd16(d + pos + 8) == (pass ? 3u : 1u) && rd16(d + pos + 10) == 2 && rd32(d + pos + 12) == 44100 &&
                         rd32(d + pos + 16) == 44100ul * 2 * (unsigned)bytes && rd16(d + pos + 20) == 2u * (unsigned)bytes &&
                         rd16(d + pos + 22) == 8u * (unsigned)bytes;
            } else if (!memcmp(d + pos, "fact", 4)) fact = rd32(d + pos + 8);
            else if (!memcmp(d + pos, "data", 4)) { data_pos = pos + 8; data_len = len; }
            pos += 8 + (long)len + (long)(len & 1);
        }
        CHECK(fmt_ok, "fmt chunk fields are wrong (%s)", pass ? "float" : "pcm16");
        CHECK(data_pos > 0 && data_pos + (long)data_len == size && data_len % (2 * (unsigned)bytes) == 0,
              "data chunk does not fill the file exactly");
        CHECK(pos == size, "chunks do not add up to the file size");
        if (pass) CHECK(fact == data_len / 8, "fact chunk says %lu frames, data holds %lu", fact, data_len / 8);
        if (!pass) {
            /* no sample may sit on the rails, and the file must be reproducible */
            long clipped = 0, frames = (long)data_len / 4, nonzero_head = 0;
            for (long i = 0; i < frames * 2; i++) {
                int v = (int)(short)rd16(d + data_pos + 2 * i);
                if (v >= 32767 || v <= -32768) clipped++;
                if (i < 2 * 4410 && abs(v) > 1) nonzero_head++;
            }
            CHECK(clipped == 0, "%ld clipped samples in the 16-bit file", clipped);
            CHECK(nonzero_head == 0, "start of file is not silent (beyond dither)");
            CHECK(frames > 44100 * 10 && frames < 44100 * 60, "unexpected length: %ld frames", frames);
            snprintf(cmd, sizeof cmd, "%s/score -q -s 42 -S musicbox -d 12 -r 44100 -o %s", bindir, path2);
            CHECK(system(cmd) == 0, "second render failed");
            FILE *g = fopen(path2, "rb");
            unsigned char *e = malloc((size_t)size);
            size_t got = g ? fread(e, 1, (size_t)size, g) : 0;
            int extra = g ? fgetc(g) : 0;
            if (g) fclose(g);
            CHECK(got == (size_t)size && extra == EOF && !memcmp(d, e, (size_t)size), "same seed gave a different file");
            free(e);
        }
        free(d);
    }
    /* text seeds are accepted and differ from each other */
    snprintf(cmd, sizeof cmd, "%s/score -s \"for Ada\" -n -p > %s/test-s1.txt && %s/score -s \"for Alan\" -n -p > %s/test-s2.txt "
             "&& ! cmp -s %s/test-s1.txt %s/test-s2.txt", bindir, bindir, bindir, bindir, bindir, bindir);
    CHECK(system(cmd) == 0, "text seeds should work and differ");
}

int main(int argc, char **argv) {
    const char *bindir = argc > 1 ? argv[1] : "build";
    test_fft();
    test_pitch();
    test_alias();
    test_voices();
    test_limiter();
    test_reverb();
    test_composer();
    test_render();
    test_melody_audible();
    test_bass_follows_chords();
    test_cli(bindir);
    printf("\n%d checks passed, %d failed\n", n_pass, n_fail);
    return n_fail ? 1 : 0;
}
