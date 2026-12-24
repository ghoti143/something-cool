/* fx.c: the room and the mastering chain. Reverb, echo, DC blocker, limiter. */
#include "score.h"
#include <math.h>
#include <stdlib.h>
#include <string.h>

#define TAU 6.283185307179586476925

/* -------------------------------------------------------------- reverb --- */

/* A feedback delay network: eight delay lines whose outputs are mixed by an
 * orthogonal matrix and fed back into each other. Because the matrix loses
 * no energy, the decay time is set only by the per-line gains, which are
 * chosen so that every line falls 60 dB in exactly rt60 seconds. A one-pole
 * low-pass in each loop makes the highs die faster, as air and walls do.
 * Before the network, three all-pass filters per channel smear each note
 * into a burst of echoes so the tail starts dense rather than fluttery. */
typedef struct { float *buf; int len, pos; } DL;
struct Reverb {
    DL pre[2], ap[2][3], line[8];
    double g[8], lp[8], damp;
};

static int next_prime(int n) {
    for (;; n++) {
        int ok = n > 1;
        for (int d = 2; d * d <= n; d++) if (n % d == 0) { ok = 0; break; }
        if (ok) return n;
    }
}
static void dl_init(DL *d, int len) { d->len = len < 1 ? 1 : len; d->pos = 0; d->buf = calloc((size_t)d->len, sizeof(float)); }

Reverb *reverb_new(double fs, double rt60, double size, double damp_hz) {
    Reverb *r = calloc(1, sizeof *r);
    /* Prime lengths share no common factor, so the echoes of different lines
     * never pile up on the same sample. */
    static const double ms[8] = {29.7, 34.1, 39.1, 44.5, 50.5, 57.1, 64.3, 71.9};
    static const double apms[2][3] = {{4.77, 3.59, 12.73}, {5.11, 3.37, 11.91}};
    for (int i = 0; i < 8; i++) {
        int len = next_prime((int)(ms[i] * size * fs / 1000.0));
        dl_init(&r->line[i], len);
        r->g[i] = pow(10.0, -3.0 * len / (rt60 * fs));
    }
    for (int c = 0; c < 2; c++) {
        dl_init(&r->pre[c], (int)(0.018 * fs) + c * 37);
        for (int k = 0; k < 3; k++) dl_init(&r->ap[c][k], next_prime((int)(apms[c][k] * fs / 1000.0)));
    }
    /* damp_hz at or above Nyquist switches the damping off */
    r->damp = damp_hz >= 0.5 * fs ? 1.0 : 1 - exp(-TAU * damp_hz / fs);
    return r;
}
void reverb_free(Reverb *r) {
    if (!r) return;
    for (int i = 0; i < 8; i++) free(r->line[i].buf);
    for (int c = 0; c < 2; c++) { free(r->pre[c].buf); for (int k = 0; k < 3; k++) free(r->ap[c][k].buf); }
    free(r);
}

void reverb_process(Reverb *r, const float *inL, const float *inR, float *wetL, float *wetR, int n) {
    for (int i = 0; i < n; i++) {
        double in[2] = {inL[i], inR[i]};
        for (int c = 0; c < 2; c++) {
            DL *p = &r->pre[c];
            double x = p->buf[p->pos];
            p->buf[p->pos] = (float)in[c];
            if (++p->pos == p->len) p->pos = 0;
            for (int k = 0; k < 3; k++) {
                DL *a = &r->ap[c][k];
                double d = a->buf[a->pos], y = d - 0.6 * x;
                a->buf[a->pos] = (float)(x + 0.6 * y);
                if (++a->pos == a->len) a->pos = 0;
                x = y;
            }
            in[c] = x;
        }
        double o[8], sum = 0;
        for (int k = 0; k < 8; k++) {
            DL *l = &r->line[k];
            r->lp[k] += r->damp * (l->buf[l->pos] - r->lp[k]);
            o[k] = r->lp[k] * r->g[k];
            sum += o[k];
        }
        /* Householder reflection I - (2/N) 1 1^T: orthogonal, and every line
         * feeds every other, for the price of one sum. */
        sum *= 0.25;
        for (int k = 0; k < 8; k++) {
            DL *l = &r->line[k];
            l->buf[l->pos] = (float)(in[k & 1] * 0.5 + o[k] - sum);
            if (++l->pos == l->len) l->pos = 0;
        }
        /* Left hears the even lines, right the odd ones: two tails that share
         * a decay but not a single echo, which is what makes it wide. */
        wetL[i] = (float)(0.42 * (o[0] - o[2] + o[4] - o[6]));
        wetR[i] = (float)(0.42 * (o[1] - o[3] + o[5] - o[7]));
    }
}

/* ---------------------------------------------------------------- echo --- */

/* Ping-pong delay: the first repeat comes back on the left, the next on the
 * right, and so on, each a little darker and thinner than the last. */
void pingpong_process(double fs, double delay_sec, double feedback,
                      const float *inL, const float *inR, float *outL, float *outR, int n) {
    int len = (int)(delay_sec * fs + 0.5);
    if (len < 1) len = 1;
    float *a = calloc((size_t)len, sizeof(float)), *b = calloc((size_t)len, sizeof(float));
    double lpa = 0, lpb = 0, hpa = 0, hpb = 0;
    double cl = 1 - exp(-TAU * 3800 / fs), ch = 1 - exp(-TAU * 180 / fs);
    int pos = 0;
    for (int i = 0; i < n; i++) {
        double xa = a[pos], xb = b[pos];
        lpa += cl * (xa - lpa); hpa += ch * (lpa - hpa);
        lpb += cl * (xb - lpb); hpb += ch * (lpb - hpb);
        a[pos] = (float)(0.5 * (inL[i] + inR[i]) + feedback * (lpb - hpb));
        b[pos] = (float)(feedback * (lpa - hpa));
        if (++pos == len) pos = 0;
        outL[i] = (float)xa; outR[i] = (float)xb;
    }
    free(a); free(b);
}

/* ------------------------------------------------------------- master ---- */

/* First-order high-pass at 20 Hz. Nothing musical lives there, and an offset
 * would eat headroom. */
void dc_block(float *x, int n, double fs) {
    double R = 1 - TAU * 20.0 / fs, x1 = 0, y = 0;
    for (int i = 0; i < n; i++) { double v = x[i]; y = v - x1 + R * y; x1 = v; x[i] = (float)y; }
}

/* Look-ahead limiter.
 *
 *   need[n]  = the gain that would bring sample n just under the ceiling
 *   m[n]     = min of need over the next W samples (5 ms)
 *   g[n]     = m[n], but allowed to rise only slowly (the release)
 *   gain[n]  = average of g over the last W samples
 *
 * Every g that enters the average for sample n is a minimum over a window
 * that contains n, so gain[n] <= need[n]: the output can not exceed the
 * ceiling. And because the gain is an average it moves smoothly: it starts
 * turning down 5 ms before a peak arrives instead of chopping its top off. */
double limiter(float *L, float *R, int n, double fs, double ceiling, double *frac) {
    int W = (int)(0.005 * fs);
    if (W < 1) W = 1;
    float *need = malloc(sizeof(float) * (size_t)n), *m = malloc(sizeof(float) * (size_t)n);
    int *dq = malloc(sizeof(int) * (size_t)n);
    for (int i = 0; i < n; i++) {
        double p = fabs(L[i]) > fabs(R[i]) ? fabs(L[i]) : fabs(R[i]);
        need[i] = (float)(p > ceiling ? ceiling / p : 1.0);
    }
    /* sliding minimum over [i, i+W] with a monotonic queue, walking backwards */
    int head = 0, tail = 0;
    for (int i = n - 1; i >= 0; i--) {
        while (tail > head && need[dq[tail - 1]] >= need[i]) tail--;
        dq[tail++] = i;
        while (dq[head] > i + W) head++;
        m[i] = need[dq[head]];
    }
    double rel = 1 - exp(-1.0 / (0.08 * fs)), g = 1, acc, worst = 1;
    long reduced = 0;
    for (int i = 0; i < n; i++) {
        g += rel * (1 - g);
        if (g > m[i]) g = m[i];
        need[i] = (float)g;                       /* reuse the buffer for g */
    }
    acc = W;                                      /* as if W samples of unity gain came before */
    for (int i = 0; i < n; i++) {
        acc += need[i] - (i >= W ? need[i - W] : 1.0f);
        double gain = acc / W;
        if (gain > 1) gain = 1;
        /* The running sum can drift by a rounding error; this line makes the
         * guarantee hold exactly anyway. It changes nothing audible. */
        double pk = fabs(L[i]) > fabs(R[i]) ? fabs(L[i]) : fabs(R[i]);
        if (pk * gain > ceiling) gain = ceiling / pk;
        if (gain < 0.9999) reduced++;
        if (gain < worst) worst = gain;
        L[i] = (float)(L[i] * gain); R[i] = (float)(R[i] * gain);
        /* float rounding of the product itself */
        if (L[i] > ceiling) L[i] = (float)ceiling; else if (L[i] < -ceiling) L[i] = (float)-ceiling;
        if (R[i] > ceiling) R[i] = (float)ceiling; else if (R[i] < -ceiling) R[i] = (float)-ceiling;
    }
    free(need); free(m); free(dq);
    if (frac) *frac = n ? (double)reduced / n : 0;
    return worst < 1 ? -20 * log10(worst) : 0.0;
}
