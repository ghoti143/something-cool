/* render.c: play a Score. Every note is rendered on its own and added into
 * three stereo buses (dry, reverb send, echo send); then the effects run
 * once over the whole piece, and the result is normalised and limited.
 *
 * Rendering offline, note by note, is what makes this fast: a voice only
 * costs anything while it sounds, there is no per-sample scheduling, and the
 * inner loops are short and branch-free.
 */
#include "score.h"
#include <math.h>
#include <stdlib.h>
#include <string.h>

typedef struct { float level, rev, del; } Mix;

/* How loud each instrument is, and how much of it goes to the room and to
 * the echo. These are the mixing desk settings for each style. */
static const Mix MIX[STYLE_COUNT][INST_COUNT] = {
    /* ambient */
    { [INST_PAD] = {1.00f, 0.55f, 0.00f}, [INST_SUB] = {0.80f, 0.00f, 0.00f},
      [INST_GLASS] = {0.85f, 0.60f, 0.45f}, [INST_PLUCK] = {0.90f, 0.50f, 0.50f} },
    /* music box */
    { [INST_BOX] = {1.00f, 0.30f, 0.06f} },
    /* pulse */
    { [INST_KICK] = {1.00f, 0.00f, 0.00f}, [INST_SNARE] = {0.80f, 0.16f, 0.00f},
      [INST_HAT] = {0.45f, 0.05f, 0.00f}, [INST_BASS] = {0.85f, 0.00f, 0.00f},
      [INST_EPIANO] = {0.80f, 0.25f, 0.12f}, [INST_PLUCK] = {0.70f, 0.25f, 0.50f},
      [INST_LEAD] = {1.10f, 0.30f, 0.35f}, [INST_PAD] = {0.90f, 0.50f, 0.00f} },
};

static double to_db(double x) { return 20 * log10(x > 1e-12 ? x : 1e-12); }

void audio_free(Audio *a) { if (a) { free(a->L); free(a->R); free(a); } }

Audio *render(const Score *s, const RenderOpts *o) {
    int fs = o->rate;
    static const double RT60[STYLE_COUNT] = {5.5, 2.2, 1.5};
    static const double SIZE[STYLE_COUNT] = {1.45, 1.0, 0.85};
    static const double DAMP[STYLE_COUNT] = {4200, 6500, 6000};
    /* echo time in beats: dotted quarter, quarter, dotted eighth */
    static const double ECHO_BEATS[STYLE_COUNT] = {1.5, 1.0, 0.75};
    static const double ECHO_FB[STYLE_COUNT] = {0.50, 0.25, 0.42};
    /* target loudness of the body of the piece, dB relative to full scale */
    static const double TARGET_RMS[STYLE_COUNT] = {-19, -20.5, -17};
    const double preroll = 0.25, ceiling = pow(10.0, -1.0 / 20.0);

    Audio *a = calloc(1, sizeof *a);
    a->rate = fs; a->preroll = preroll;
    double last = s->end_time;
    for (int i = 0; i < s->nnotes; i++) {
        double e = s->notes[i].t + s->notes[i].dur;
        if (e > last) last = e;
    }
    /* room for the last note to ring and the reverb to die away */
    double total = preroll + last + RT60[s->style] * 1.1 + 2.5;
    int n = (int)(total * fs);
    a->n = n;
    size_t bytes = sizeof(float) * (size_t)n;
    float *dry[2], *rev[2], *del[2], *wet[2];
    for (int c = 0; c < 2; c++) {
        dry[c] = calloc(1, bytes); rev[c] = calloc(1, bytes); del[c] = calloc(1, bytes); wet[c] = malloc(bytes);
    }

    /* --- voices ---
     * Adding every note into three stereo buses would touch six streams of
     * memory per note. Instead the notes are rendered one instrument at a
     * time into a single scratch bus, and that bus is folded into dry,
     * reverb send and echo send in one pass. Same sum, a third of the work. */
    Synth *S = synth_new(fs, s->style);
    int maxn = 0;
    for (int i = 0; i < s->nnotes; i++) {
        int m = (int)((s->notes[i].dur + synth_max_tail()) * fs) + 16;
        if (m > maxn) maxn = m;
    }
    float *vl = malloc(sizeof(float) * (size_t)(maxn + 1)), *vr = malloc(sizeof(float) * (size_t)(maxn + 1));
    float *bus[2] = {wet[0], wet[1]};
    for (int inst = 0; inst < INST_COUNT; inst++) {
        const Mix *mx = &MIX[s->style][inst];
        if (mx->level <= 0) continue;
        int direct = (mx->rev <= 0 && mx->del <= 0), used = 0, lo = n, hi = 0;
        float *t0 = direct ? dry[0] : bus[0], *t1 = direct ? dry[1] : bus[1];
        for (int i = 0; i < s->nnotes; i++) {
            const Note *nt = &s->notes[i];
            if (nt->inst != inst) continue;
            if (o->part_mask && !(o->part_mask & (1u << nt->part))) continue;
            int start = (int)((preroll + nt->t) * fs + 0.5);
            if (start >= n) continue;
            if (!used && !direct) { memset(bus[0], 0, bytes); memset(bus[1], 0, bytes); }
            used = 1;
            int room = n - start, stereo = 0;
            int len = synth_voice(S, nt->inst, nt->midi, nt->vel, nt->dur, (uint32_t)i + 1u, vl, vr,
                                  room < maxn ? room : maxn, &stereo);
            /* equal-power pan: a centred note is 3 dB down in each speaker,
             * so loudness does not depend on position */
            double th = (nt->pan + 1) * 0.7853981633974483;
            float gl = (float)(cos(th) * 1.41421356 * mx->level), gr = (float)(sin(th) * 1.41421356 * mx->level);
            const float *srcR = stereo ? vr : vl;
            float *d0 = t0 + start, *d1 = t1 + start;
            for (int k = 0; k < len; k++) { d0[k] += vl[k] * gl; d1[k] += srcR[k] * gr; }
            if (start < lo) lo = start;
            if (start + len > hi) hi = start + len;
            a->voices++;
        }
        if (used && !direct) {
            float rs = mx->rev, ds = mx->del;
            for (int c = 0; c < 2; c++) {
                const float *b = bus[c];
                float *d = dry[c], *r = rev[c], *e = del[c];
                for (int i = lo; i < hi; i++) { d[i] += b[i]; r[i] += b[i] * rs; }
                if (ds > 0) for (int i = lo; i < hi; i++) e[i] += b[i] * ds;
            }
        }
    }
    free(vl); free(vr);
    synth_free(S);

    /* --- echo: its repeats go to the dry mix and, a little, into the room --- */
    pingpong_process(fs, ECHO_BEATS[s->style] * 60.0 / s->bpm, ECHO_FB[s->style], del[0], del[1], wet[0], wet[1], n);
    for (int c = 0; c < 2; c++)
        for (int i = 0; i < n; i++) { dry[c][i] += wet[c][i]; rev[c][i] += 0.3f * wet[c][i]; }

    /* --- reverb --- */
    Reverb *rv = reverb_new(fs, RT60[s->style], SIZE[s->style], DAMP[s->style]);
    reverb_process(rv, rev[0], rev[1], wet[0], wet[1], n);
    reverb_free(rv);
    for (int c = 0; c < 2; c++) for (int i = 0; i < n; i++) dry[c][i] += wet[c][i];
    for (int c = 0; c < 2; c++) { free(rev[c]); free(del[c]); free(wet[c]); }

    /* --- master --- */
    a->L = dry[0]; a->R = dry[1];
    dc_block(a->L, n, fs); dc_block(a->R, n, fs);

    int b0 = (int)(preroll * fs), b1 = (int)((preroll + s->end_time) * fs);
    if (b1 > n) b1 = n;
    double acc = 0;
    for (int i = b0; i < b1; i++) acc += (double)a->L[i] * a->L[i] + (double)a->R[i] * a->R[i];
    double rms = sqrt(acc / (2.0 * (b1 - b0) + 1e-9));
    a->raw_rms_db = to_db(rms);
    if (!o->raw) {
        /* The piece is known in full before a sample is written, so loudness
         * can simply be set, not chased: one gain for the whole piece, then
         * the limiter catches whatever peaks still stick out. */
        double gain = rms > 1e-9 ? pow(10.0, TARGET_RMS[s->style] / 20.0) / rms : 1.0;
        a->gain_db = to_db(gain);
        for (int i = 0; i < n; i++) { a->L[i] *= (float)gain; a->R[i] *= (float)gain; }
        a->lim_max_db = limiter(a->L, a->R, n, fs, ceiling, &a->lim_frac);
    }
    /* the last 0.4 s fades to true silence, in case the tail has not quite got there */
    int fn = (int)(0.3 * fs), z = (int)(0.1 * fs);
    for (int i = 0; i < fn + z && i < n; i++) {
        float g = i < z ? 0.0f : (float)(0.5 - 0.5 * cos(3.14159265358979 * (i - z) / fn));
        a->L[n - 1 - i] *= g; a->R[n - 1 - i] *= g;
    }

    /* --- measurements for the report --- */
    double pk = 0, sum = 0; acc = 0;
    for (int i = 0; i < n; i++) {
        double l = a->L[i], r = a->R[i];
        if (fabs(l) > pk) pk = fabs(l);
        if (fabs(r) > pk) pk = fabs(r);
        sum += l + r;
        if (i >= b0 && i < b1) acc += l * l + r * r;
    }
    a->peak_db = to_db(pk);
    a->rms_db = to_db(sqrt(acc / (2.0 * (b1 - b0) + 1e-9)));
    a->dc = sum / (2.0 * n);
    return a;
}
