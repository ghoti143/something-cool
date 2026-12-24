/* synth.c: the instruments. Each voice renders one note, dry, into a buffer.
 *
 * Three different ways of making a pitched sound are used here, on purpose:
 *
 *   wavetable   Saw and square waves are built once per third-of-an-octave by
 *               summing exactly the harmonics that fit below half the sample
 *               rate (with an inverse FFT). Reading such a table can not
 *               alias, whatever the note. A naive saw would fold dozens of
 *               harmonics back into the audible range on high notes.
 *   physical    The plucked string is a Karplus-Strong loop: a delay line one
 *               period long, fed back through a gentle low-pass. The loop is
 *               tuned to a fraction of a sample with an all-pass filter, or
 *               high notes would be audibly out of tune.
 *   modal       The music box and the bell are sums of decaying sines at the
 *               mode frequencies of the object. A sine below Nyquist can not
 *               alias either.
 *
 * Filter and oscillator state is kept in double so that long decays never
 * reach denormal numbers (which are slow on x86).
 */
#include "score.h"
#include <math.h>
#include <stdlib.h>
#include <string.h>

#define TAU 6.283185307179586476925
#define PI 3.14159265358979323846
#define WT_N 2048
#define WT_BANDS 36

struct Synth {
    double fs;
    int style, nb;
    double pad_detune;              /* cents either side of the pitch */
    float *saw[WT_BANDS], *sqr[WT_BANDS];
};

/* sin() from a table: 4096 points with linear interpolation is accurate to
 * about 3e-7 (-130 dB), far below anything audible, and several times
 * faster than the library call in the inner loops that need a sine per
 * sample. */
#define SIN_N 4096
static float SIN_T[SIN_N + 1];
static int sin_ready;
/* Phases are 32-bit unsigned integers: one full turn is 2^32, so wrapping
 * round is free, and the table index is just the top bits. (Converting a
 * floating-point phase to an index every sample is surprisingly slow.) */
static inline double fsin(uint32_t ph) {
    uint32_t i = ph >> 20;
    return SIN_T[i] + (ph & 0xFFFFF) * (1.0 / 1048576.0) * (SIN_T[i + 1] - SIN_T[i]);
}
/* phase step for a frequency in Hz */
static inline uint32_t ph_inc(double f, double fs) { return (uint32_t)(int64_t)(f / fs * 4294967296.0 + 0.5); }

static double midi_hz(int m) { return 440.0 * pow(2.0, (m - 69) / 12.0); }

/* --------------------------------------------------------- wavetables ---- */

/* Band b serves fundamentals up to 20 * 2^((b+1)/3) Hz and holds every
 * harmonic that stays below Nyquist at that top frequency. */
static double band_top(int b) { return 20.0 * pow(2.0, (b + 1) / 3.0); }

static void build_tables(Synth *S) {
    double *re = malloc(sizeof(double) * WT_N), *im = malloc(sizeof(double) * WT_N);
    S->nb = 0;
    for (int b = 0; b < WT_BANDS; b++) {
        int H = (int)floor(0.5 * S->fs / band_top(b));
        if (H > WT_N / 2 - 1) H = WT_N / 2 - 1;
        if (H < 1) H = 1;
        for (int shape = 0; shape < 2; shape++) {
            memset(re, 0, sizeof(double) * WT_N);
            memset(im, 0, sizeof(double) * WT_N);
            for (int k = 1; k <= H; k++) {
                /* Fourier series: saw = (2/pi) sum sin(kx)/k,
                 *                 square = (4/pi) sum over odd k of sin(kx)/k */
                double a = shape == 0 ? (2.0 / PI) / k : ((k & 1) ? (4.0 / PI) / k : 0.0);
                /* a*sin(2 pi k n/N) has spectrum -i a N/2 at bin k, +i a N/2 at N-k */
                im[k] = -a * 0.5; im[WT_N - k] = a * 0.5;
            }
            fft(re, im, WT_N, 1);
            float *t = malloc(sizeof(float) * (WT_N + 1));
            for (int i = 0; i < WT_N; i++) t[i] = (float)re[i];
            t[WT_N] = t[0];                        /* guard point for interpolation */
            if (shape == 0) S->saw[b] = t; else S->sqr[b] = t;
        }
        S->nb = b + 1;
        if (band_top(b) >= 0.5 * S->fs) break;
    }
    free(re); free(im);
}

static int wt_band(const Synth *S, double f) {
    /* 2% of headroom so vibrato and detune never push a harmonic over */
    int b = (int)ceil(3.0 * log2(f * 1.02 / 20.0)) - 1;
    if (b < 0) b = 0;
    if (b >= S->nb) b = S->nb - 1;
    return b;
}
static inline double wt_read(const float *t, uint32_t ph) {
    uint32_t i = ph >> 21;                                   /* WT_N = 2^11 */
    return t[i] + (ph & 0x1FFFFF) * (1.0 / 2097152.0) * (t[i + 1] - t[i]);
}

Synth *synth_new(double fs, int style) {
    Synth *S = calloc(1, sizeof *S);
    S->fs = fs; S->style = style; S->pad_detune = 7.0;
    if (!sin_ready) {
        for (int i = 0; i <= SIN_N; i++) SIN_T[i] = (float)sin(TAU * i / SIN_N);
        sin_ready = 1;
    }
    build_tables(S);
    return S;
}
void synth_free(Synth *S) {
    if (!S) return;
    for (int b = 0; b < WT_BANDS; b++) { free(S->saw[b]); free(S->sqr[b]); }
    free(S);
}
void synth_set_pad_detune(Synth *S, double cents) { S->pad_detune = cents; }

void synth_osc_test(const Synth *S, int shape, double freq, float *out, int n) {
    const float *t = (shape == 0 ? S->saw : S->sqr)[wt_band(S, freq)];
    uint32_t ph = 0, inc = ph_inc(freq, S->fs);
    for (int i = 0; i < n; i++) { out[i] = (float)wt_read(t, ph); ph += inc; }
}

/* ------------------------------------------------------- building blocks -- */

/* State-variable filter in the trapezoidal ("TPT") form: stable at any
 * cutoff and safe to retune while running. */
typedef struct { double a1, a2, a3, k, ic1, ic2, lp, bp, hp; } Svf;
static void svf_set(Svf *f, double fc, double q, double fs) {
    if (fc > 0.45 * fs) fc = 0.45 * fs;
    if (fc < 10) fc = 10;
    double g = tan(PI * fc / fs);
    f->k = 1.0 / q;
    f->a1 = 1.0 / (1.0 + g * (g + f->k));
    f->a2 = g * f->a1; f->a3 = g * f->a2;
}
static inline void svf_tick(Svf *f, double x) {
    double v3 = x - f->ic2;
    double v1 = f->a1 * f->ic1 + f->a2 * v3;
    double v2 = f->ic2 + f->a2 * f->ic1 + f->a3 * v3;
    f->ic1 = 2 * v1 - f->ic1; f->ic2 = 2 * v2 - f->ic2;
    f->lp = v2; f->bp = v1; f->hp = x - f->k * v1 - v2;
}

/* Attack / decay / sustain / release envelope: linear attack (a constant
 * slope has no kink to click), exponential everything else. */
typedef struct { double v, a_inc, d_c, s, r_c; int stage, off_at; } Env;
static void env_init(Env *e, double a, double d, double s, double r, double dur, double fs) {
    e->v = 0; e->stage = 0;
    e->a_inc = 1.0 / (a * fs + 1);
    e->d_c = exp(-1.0 / (d * fs));
    e->s = s;
    e->r_c = exp(-1.0 / (r * fs));
    e->off_at = (int)(dur * fs);
}
static inline double env_tick(Env *e, int i) {
    if (i >= e->off_at) e->stage = 2;
    if (e->stage == 0) { e->v += e->a_inc; if (e->v >= 1) { e->v = 1; e->stage = 1; } }
    else if (e->stage == 1) e->v = e->s + (e->v - e->s) * e->d_c;
    else e->v *= e->r_c;
    return e->v;
}
/* samples until a release with time constant r has fallen 60 dB */
static int env_len(double dur, double r, double fs) { return (int)((dur + r * 6.9) * fs) + 66; }

/* Every voice ends with a short fade so its last sample is exactly zero. */
static void fade_out(float *x, int n, int m) {
    if (m > n) m = n;
    for (int i = 0; i < m; i++) x[n - 1 - i] *= (float)i / (float)m;
}

static inline uint32_t xs32(uint32_t *s) { uint32_t x = *s; x ^= x << 13; x ^= x >> 17; x ^= x << 5; return *s = x; }
static inline double noise(uint32_t *s) { return (double)(int32_t)xs32(s) * (1.0 / 2147483648.0); }

/* ------------------------------------------------------- modal voices ---- */

typedef struct { double ratio, amp, decay; } Partial;

/* A music-box tooth is a steel bar clamped at one end. Its overtones are not
 * harmonics: Euler-Bernoulli beam theory puts them at 6.267 and 17.55 times
 * the fundamental. They die quickly, which is the "tink" at the start of
 * each note. The quiet octave partial is not physics; it stands in for the
 * wooden box the comb is screwed to. */
static const Partial BOX_P[] = {{1, 1.0, 1.0}, {2, 0.10, 0.5}, {6.267, 0.22, 0.20}, {17.55, 0.07, 0.07}};
static const Partial GLASS_P[] = {{1, 1.0, 1.0}, {2, 0.35, 0.7}, {3, 0.12, 0.4}, {5.4, 0.05, 0.15}};

static int voice_modal(const Synth *S, const Partial *P, int np, double f, double vel, double t60,
                       double attack, float *L, int maxn) {
    int n = (int)(t60 * 1.05 * S->fs);
    if (n > maxn) n = maxn;
    memset(L, 0, sizeof(float) * (size_t)n);
    for (int p = 0; p < np; p++) {
        double fp = f * P[p].ratio;
        if (fp > 0.45 * S->fs) continue;
        /* One complex multiply per sample both turns the phasor and shrinks
         * it, so there is no sin() call and no envelope in the loop. */
        double r = pow(10.0, -3.0 / (t60 * P[p].decay * S->fs));
        double wr = r * cos(TAU * fp / S->fs), wi = r * sin(TAU * fp / S->fs);
        double a = P[p].amp * (p == 0 ? 1.0 : 0.35 + 0.65 * vel * vel);    /* harder hits are brighter */
        /* a partial that dies quickly is only computed while it can be heard */
        int np_ = (int)(t60 * P[p].decay * 1.05 * S->fs);
        if (np_ > n) np_ = n;
        /* z[i+1] = z[i] * w is a chain: each sample waits for the one before.
         * Running four phasors one sample apart, each stepped by w^4, gives
         * the same samples from four independent chains the CPU can overlap. */
        double zr[4], zi[4], w4r = wr, w4i = wi;
        zr[0] = a; zi[0] = 0;
        for (int k = 1; k < 4; k++) { zr[k] = zr[k - 1] * wr - zi[k - 1] * wi; zi[k] = zr[k - 1] * wi + zi[k - 1] * wr; }
        for (int k = 0; k < 2; k++) { double t = w4r * w4r - w4i * w4i; w4i = 2 * w4r * w4i; w4r = t; }
        int i = 0;
        for (; i + 4 <= np_; i += 4) {
            for (int k = 0; k < 4; k++) {
                L[i + k] += (float)zi[k];
                double t = zr[k] * w4r - zi[k] * w4i;
                zi[k] = zr[k] * w4i + zi[k] * w4r; zr[k] = t;
            }
        }
        for (int k = 0; i < np_; i++, k++) L[i] += (float)zi[k];
    }
    int an = (int)(attack * S->fs);
    for (int i = 0; i < an && i < n; i++) L[i] *= (float)(0.5 - 0.5 * cos(PI * i / an));
    for (int i = 0; i < n; i++) L[i] *= (float)(vel * 0.5);
    fade_out(L, n, (int)(0.02 * S->fs));
    return n;
}

/* ---------------------------------------------------- Karplus-Strong ----- */

static int voice_pluck(const Synth *S, double f, double vel, double dur, uint32_t seed, float *L, int maxn) {
    double fs = S->fs, P = fs / f;
    /* The loop is: delay line (N samples) -> 3-tap low-pass (exactly 1 sample
     * of delay at every frequency, because it is symmetric) -> all-pass (d
     * samples). N + 1 + d must equal the period P, with d kept in [0.2, 1.2)
     * where the all-pass behaves. */
    int N = (int)floor(P - 1.2);
    if (N < 2) N = 2;
    double d = P - 1 - N;
    double w = TAU * f / fs;
    /* All-pass coefficient giving a phase delay of exactly d at the note's
     * own frequency (Jaffe & Smith 1983), not just at DC. */
    double Cap = sin((1 - d) * w / 2) / sin((1 + d) * w / 2);

    double bright = S->style == STYLE_PULSE ? 0.10 : 0.16;      /* low-pass weight: [b, 1-2b, b] */
    double t60 = 3.2 * pow(220.0 / f, 0.45);
    if (t60 > 6) t60 = 6;
    if (t60 < 0.6) t60 = 0.6;
    /* Loop gain per period that makes the fundamental fall 60 dB in t60
     * seconds, after allowing for what the low-pass already takes away. */
    double firg = 1 - 2 * bright * (1 - cos(w));
    double rho = pow(10.0, -3.0 / (f * t60)) / firg;
    if (rho > 0.99995) rho = 0.99995;
    double rho_off = pow(10.0, -3.0 / (f * 0.22)) / firg;      /* damped by a finger at note-off */
    if (rho_off > rho) rho_off = rho;

    int off = (int)(dur * fs);
    int n = off + (int)(0.33 * fs);
    int nmax = (int)(t60 * 1.1 * fs);
    if (n > nmax) n = nmax;
    if (n > maxn) n = maxn;

    /* Excitation. A string pulled aside at one point and let go starts as a
     * triangle; that shape goes round the loop and gives a strong fundamental.
     * On top of it, a burst of low-passed noise (the scrape of the nail;
     * softer plucks are duller), combed as if plucked a fifth of the way along. */
    double *dl = malloc(sizeof(double) * (size_t)N), *tmp = malloc(sizeof(double) * (size_t)N);
    uint32_t rs = seed * 2654435761u + 12345u; if (!rs) rs = 1;
    double lp = 0, a = 0.25 + 0.6 * vel, mean = 0, peak = 0;
    for (int i = 0; i < N; i++) { lp += a * (noise(&rs) - lp); tmp[i] = lp; }
    int pick = (int)(N * 0.19) + 1;
    for (int i = 0; i < N; i++) {
        double tri = i < pick ? (double)i / pick : (double)(N - i) / (N - pick);
        dl[i] = tri + (0.25 + 0.5 * vel) * (tmp[i] - tmp[(i + N - pick) % N]);
        mean += dl[i];
    }
    mean /= N;                                   /* a DC offset would circulate for ever */
    for (int i = 0; i < N; i++) { dl[i] -= mean; if (fabs(dl[i]) > peak) peak = fabs(dl[i]); }
    for (int i = 0; i < N; i++) dl[i] *= vel * 0.9 / (peak + 1e-12);

    double x1 = 0, x2 = 0, ap_x = 0, ap_y = 0;
    int pos = 0;
    for (int i = 0; i < n; i++) {
        double x = dl[pos];
        double y = bright * x + (1 - 2 * bright) * x1 + bright * x2;
        x2 = x1; x1 = x;
        double o = Cap * y + ap_x - Cap * ap_y;
        ap_x = y; ap_y = o;
        dl[pos] = (i >= off ? rho_off : rho) * o;
        if (++pos == N) pos = 0;
        L[i] = (float)x;
    }
    free(dl); free(tmp);
    fade_out(L, n, (int)(0.01 * fs));
    return n;
}

/* ---------------------------------------------------- wavetable voices --- */

static int voice_pad(const Synth *S, double f, double vel, double dur, uint32_t seed,
                     float *L, float *R, int maxn) {
    double fs = S->fs;
    double atk = S->style == STYLE_AMBIENT ? 1.1 : 0.25, rel = S->style == STYLE_AMBIENT ? 0.4 : 0.25;
    Env e; env_init(&e, atk, 1.0, 0.85, rel, dur, fs);
    int n = env_len(dur, rel, fs);
    if (n > maxn) n = maxn;
    /* Two saws a few cents either side of the note. The slow beating between
     * them is the whole character of a pad. One leans left, one right. */
    double det = pow(2.0, S->pad_detune / 1200.0);
    uint32_t inc[2] = {ph_inc(f * det, fs), ph_inc(f / det, fs)};
    const float *t[2] = {S->saw[wt_band(S, f * det)], S->saw[wt_band(S, f / det)]};
    uint32_t rs = seed * 2246822519u + 7u; if (!rs) rs = 1;
    uint32_t ph[2] = {xs32(&rs), xs32(&rs)};          /* random start phases: no two notes beat alike */
    Svf fa, fb; memset(&fa, 0, sizeof fa); memset(&fb, 0, sizeof fb);
    double fc0 = 500 + 1900 * vel, lfo = 0.5 + 0.5 * noise(&rs);
    double gv = vel * 0.30;
    for (int i0 = 0; i0 < n; i0 += 128) {
        /* the filter opens with the envelope and drifts a little, so a held
         * chord is not static; retuned every 128 samples, which is plenty
         * for something that moves over seconds */
        double fc = fc0 * (0.55 + 0.45 * e.v) * (1 + 0.12 * sin(TAU * (lfo + 0.11 * i0 / fs)));
        svf_set(&fa, fc, 0.7, fs); svf_set(&fb, fc * 1.03, 0.7, fs);
        int i1 = i0 + 128 < n ? i0 + 128 : n;
        for (int i = i0; i < i1; i++) {
            double g = env_tick(&e, i) * gv;
            svf_tick(&fa, wt_read(t[0], ph[0]));
            svf_tick(&fb, wt_read(t[1], ph[1]));
            ph[0] += inc[0]; ph[1] += inc[1];
            L[i] = (float)(g * (0.8 * fa.lp + 0.2 * fb.lp));
            R[i] = (float)(g * (0.2 * fa.lp + 0.8 * fb.lp));
        }
    }
    fade_out(L, n, 64); fade_out(R, n, 64);
    return n;
}

static int voice_sub(const Synth *S, double f, double vel, double dur, float *L, int maxn) {
    double fs = S->fs, rel = 0.2;
    Env e; env_init(&e, 0.25, 1.0, 0.9, rel, dur, fs);
    int n = env_len(dur, rel, fs);
    if (n > maxn) n = maxn;
    uint32_t ph = 0, inc = ph_inc(f, fs);
    for (int i = 0; i < n; i++) {
        /* a little 2nd and 3rd harmonic so the note is audible on small speakers */
        double x = fsin(ph) + 0.18 * fsin(2 * ph) + 0.06 * fsin(3 * ph);
        L[i] = (float)(env_tick(&e, i) * vel * 0.42 * x);
        ph += inc;
    }
    fade_out(L, n, 64);
    return n;
}

static int voice_bass(const Synth *S, double f, double vel, double dur, float *L, int maxn) {
    double fs = S->fs, rel = 0.035;
    Env e; env_init(&e, 0.003, 0.18, 0.7, rel, dur, fs);
    int n = env_len(dur, rel, fs);
    if (n > maxn) n = maxn;
    const float *ts = S->saw[wt_band(S, f)], *tq = S->sqr[wt_band(S, f)];
    uint32_t ph = 0, inc = ph_inc(f, fs);
    Svf flt; memset(&flt, 0, sizeof flt);
    double sweep = 9 * vel, sweep_c = exp(-16.0 / (0.10 * fs));
    for (int i = 0; i < n; i++) {
        /* the cutoff snaps shut after each attack: the "pluck" of a synth bass */
        if ((i & 15) == 0) { svf_set(&flt, f * (2.5 + sweep), 1.3, fs); sweep *= sweep_c; }
        svf_tick(&flt, 0.7 * wt_read(ts, ph) + 0.4 * wt_read(tq, ph));
        L[i] = (float)(env_tick(&e, i) * vel * 0.45 * flt.lp);
        ph += inc;
    }
    fade_out(L, n, 32);
    return n;
}

static int voice_lead(const Synth *S, double f, double vel, double dur, float *L, int maxn) {
    double fs = S->fs, rel = 0.10;
    Env e; env_init(&e, 0.008, 0.25, 0.75, rel, dur, fs);
    int n = env_len(dur, rel, fs);
    if (n > maxn) n = maxn;
    int b = wt_band(S, f);
    const float *ts = S->saw[b], *tq = S->sqr[b];
    uint32_t ph = 0, inc = ph_inc(f, fs), vph = 0, vinc = ph_inc(5.5, fs) * 16;
    Svf flt; memset(&flt, 0, sizeof flt);
    svf_set(&flt, f * 3 + 900 + 1800 * vel, 0.9, fs);
    for (int i = 0; i < n; i++) {
        /* Vibrato arrives late, as a singer's does: nothing for the first
         * quarter second, then it fades in. +-8 cents at 5.5 Hz. */
        if ((i & 15) == 0) {
            double tsec = i / fs, depth = tsec < 0.25 ? 0 : (tsec < 0.55 ? (tsec - 0.25) / 0.3 : 1);
            inc = ph_inc(f * (1 + depth * 0.0046 * fsin(vph)), fs);
            vph += vinc;
        }
        svf_tick(&flt, 0.6 * wt_read(tq, ph) + 0.4 * wt_read(ts, ph));
        L[i] = (float)(env_tick(&e, i) * vel * 0.30 * flt.lp);
        ph += inc;
    }
    fade_out(L, n, 32);
    return n;
}

/* ------------------------------------------------------------- FM -------- */

static int voice_epiano(const Synth *S, double f, double vel, double dur, float *L, int maxn) {
    double fs = S->fs, rel = 0.09;
    int off = (int)(dur * fs);
    int n = env_len(dur, rel, fs);
    if (n > maxn) n = maxn;
    /* Two operators at the same frequency. The modulation index starts high
     * and decays, so the note begins bright and settles to nearly a sine,
     * like a struck tine. Phase modulation does not move the pitch. */
    uint32_t ph = 0, inc = ph_inc(f, fs);
    double amp = 0, rc = exp(-1.0 / (rel * fs));
    double idx_c = exp(-1.0 / (0.22 * fs)), idx = 2.2 * vel, amp_c = exp(-1.0 / (1.4 * fs)), body = 1;
    for (int i = 0; i < n; i++) {
        if (i < off) { amp += (1 - amp) * 0.02; body *= amp_c; } else amp *= rc;
        /* (0.25 + idx) radians of modulation, converted to 32-bit phase units */
        double x = fsin(ph + (uint32_t)(int32_t)((0.25 + idx) * (4294967296.0 / TAU) * fsin(ph)));
        idx *= idx_c;
        L[i] = (float)(amp * body * vel * 0.32 * x);
        ph += inc;
    }
    fade_out(L, n, 32);
    return n;
}

/* ------------------------------------------------------------ drums ------ */

static int voice_kick(const Synth *S, double vel, uint32_t seed, float *L, int maxn) {
    double fs = S->fs;
    int n = (int)(0.42 * fs);
    if (n > maxn) n = maxn;
    uint32_t rs = seed * 747796405u + 3u; if (!rs) rs = 1;
    uint32_t ph = 0;
    double sw = 115, sw_c = exp(-1.0 / (0.028 * fs)), am = 1, am_c = exp(-1.0 / (0.13 * fs));
    for (int i = 0; i < n; i++) {
        double t = i / fs;
        /* a sine that falls from ~160 Hz to 48 Hz in a few hundredths of a second */
        double x = fsin(ph) * am;
        if (t < 0.004) x += 0.25 * noise(&rs) * (1 - t / 0.004);       /* beater click */
        L[i] = (float)(vel * 0.85 * x);
        ph += ph_inc(48 + sw, fs);
        sw *= sw_c; am *= am_c;
    }
    fade_out(L, n, (int)(0.02 * fs));
    return n;
}

static int voice_snare(const Synth *S, double vel, uint32_t seed, float *L, int maxn) {
    double fs = S->fs;
    int n = (int)(0.26 * fs);
    if (n > maxn) n = maxn;
    uint32_t rs = seed * 2891336453u + 5u; if (!rs) rs = 1;
    Svf f; memset(&f, 0, sizeof f); svf_set(&f, 2200, 0.8, fs);
    Svf h; memset(&h, 0, sizeof h); svf_set(&h, 400, 0.7, fs);
    uint32_t p1 = 0, p2 = 0, i1 = ph_inc(186, fs), i2 = ph_inc(332, fs);
    double an = 1, an_c = exp(-1.0 / (0.055 * fs)), at = 1, at_c = exp(-1.0 / (0.035 * fs));
    for (int i = 0; i < n; i++) {
        svf_tick(&h, noise(&rs));
        svf_tick(&f, h.hp);
        /* the wires: band-passed noise; the drum head: two short tones */
        double x = 0.9 * (f.bp + 0.4 * h.hp) * an + (0.5 * fsin(p1) + 0.3 * fsin(p2)) * at;
        an *= an_c; at *= at_c;
        p1 += i1; p2 += i2;
        L[i] = (float)(vel * 0.5 * x);
    }
    fade_out(L, n, (int)(0.01 * fs));
    return n;
}

static int voice_hat(const Synth *S, double vel, int open, uint32_t seed, float *L, int maxn) {
    double fs = S->fs, tau = open ? 0.09 : 0.018;
    int n = (int)((open ? 0.45 : 0.10) * fs);
    if (n > maxn) n = maxn;
    uint32_t rs = seed * 3266489917u + 9u; if (!rs) rs = 1;
    Svf h; memset(&h, 0, sizeof h); svf_set(&h, 7500 < 0.4 * fs ? 7500 : 0.4 * fs, 1.2, fs);
    double am = 1, am_c = exp(-1.0 / (tau * fs));
    for (int i = 0; i < n; i++) {
        svf_tick(&h, noise(&rs));
        L[i] = (float)(vel * 0.4 * h.hp * am);
        am *= am_c;
    }
    fade_out(L, n, (int)(0.005 * fs));
    return n;
}

/* ----------------------------------------------------------- dispatch ---- */

double synth_max_tail(void) { return 7.0; }

int synth_voice(const Synth *S, int inst, int midi, double vel, double dur, uint32_t seed,
                float *L, float *R, int maxn, int *stereo) {
    double f = midi_hz(midi), t60;
    *stereo = 0;
    switch (inst) {
    case INST_BOX:
        /* higher teeth are shorter and stiffer and ring for less time */
        t60 = 3.2 * pow(880.0 / f, 0.5);
        if (t60 > 5) t60 = 5;
        if (t60 < 0.7) t60 = 0.7;
        return voice_modal(S, BOX_P, 4, f, vel, t60, 0.001, L, maxn);
    case INST_GLASS:
        t60 = 5.0 * pow(440.0 / f, 0.4);
        if (t60 > 6) t60 = 6;
        if (t60 < 1.5) t60 = 1.5;
        return voice_modal(S, GLASS_P, 4, f, vel, t60, 0.012, L, maxn);
    case INST_PLUCK:  return voice_pluck(S, f, vel, dur, seed, L, maxn);
    case INST_PAD:    *stereo = 1; return voice_pad(S, f, vel, dur, seed, L, R, maxn);
    case INST_SUB:    return voice_sub(S, f, vel, dur, L, maxn);
    case INST_BASS:   return voice_bass(S, f, vel, dur, L, maxn);
    case INST_LEAD:   return voice_lead(S, f, vel, dur, L, maxn);
    case INST_EPIANO: return voice_epiano(S, f, vel, dur, L, maxn);
    case INST_KICK:   return voice_kick(S, vel, seed, L, maxn);
    case INST_SNARE:  return voice_snare(S, vel, seed, L, maxn);
    case INST_HAT:    return voice_hat(S, vel, midi == 46, seed, L, maxn);
    }
    return 0;
}
