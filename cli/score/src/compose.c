/* compose.c: the composer. Turns a seed into a Score.
 *
 * Everything melodic is written in "scale degrees" (0 = tonic, 1 = the next
 * note of the scale, 7 = tonic an octave up) and only converted to MIDI
 * numbers at the very end. That is why every pitched note is on the scale by
 * construction, and why a motif can be moved onto a different chord without
 * leaving the key: transposing in degree space is diatonic transposition.
 *
 * The piece is built top down:
 *   1. key, mode, tempo, metre
 *   2. form: Intro, 8-bar sections lettered A/B/C, Outro
 *   3. one chord progression per letter (so every A has the same harmony)
 *   4. one 8-bar theme per letter, made from two one-bar motifs
 *   5. per bar: realise the theme on that bar's chord, vary it if this letter
 *      has been heard before, and write the accompaniment for the style
 *   6. a tempo map (with a ritardando at the end) turns beats into seconds
 */
#include "score.h"
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

const int SCALES[MODE_COUNT][7] = {
    {0, 2, 4, 5, 7, 9, 11},   /* major      */
    {0, 2, 3, 5, 7, 9, 10},   /* dorian     */
    {0, 2, 3, 5, 7, 8, 10},   /* aeolian    */
    {0, 2, 4, 6, 7, 9, 11},   /* lydian     */
    {0, 2, 4, 5, 7, 9, 10},   /* mixolydian */
};
const char *const MODE_NAMES[MODE_COUNT] = {"major", "dorian", "minor", "lydian", "mixolydian"};
const char *const STYLE_NAMES[STYLE_COUNT] = {"ambient", "musicbox", "pulse"};
const char *const PART_NAMES[PART_COUNT] = {"melody", "harmony", "bass", "arp", "drums"};
const char *const INST_NAMES[INST_COUNT] = {"box", "glass", "pluck", "pad", "sub", "bass",
                                            "lead", "epiano", "kick", "snare", "hat"};

static int floordiv(int a, int b) { int q = a / b; if ((a % b) && ((a < 0) != (b < 0))) q--; return q; }
static int mod7(int a) { return a - 7 * floordiv(a, 7); }

int score_deg_to_midi(const Score *s, int d) {
    int o = floordiv(d, 7);
    return s->tonic_midi + 12 * o + SCALES[s->mode][d - 7 * o];
}
int score_in_scale(const Score *s, int midi) {
    int pc = ((midi - s->tonic_pc) % 12 + 12) % 12;
    for (int i = 0; i < 7; i++) if (SCALES[s->mode][i] == pc) return 1;
    return 0;
}
void score_free(Score *s) {
    if (!s) return;
    free(s->chord); free(s->beat_time); free(s->notes); free(s);
}

/* ---------------------------------------------------------------- types -- */

typedef struct { int step, dur, off; } MNote;       /* 16ths within a bar, degree offset */
typedef struct {
    MNote n[16]; int cnt;
    int tone;      /* which chord tone the motif hangs from: 0 root, 1 third, 2 fifth */
    int shift;     /* register shift in degrees */
    int cadence;   /* 0 none, 1 ends on a long chord tone, 2 ends on the chord root */
} BarPat;
typedef struct { BarPat bar[8]; } Theme;
typedef struct { int step, dur, deg; } RN;          /* realised melody note */

typedef struct {
    Score *s;
    Rng r_form, r_harm, r_mel, r_acc, r_hum;
    int spb;                 /* 16th steps per bar */
    int dim;                 /* the degree whose triad is diminished: never used as a chord */
    int dom;                 /* this piece's "tension" chord, the one that wants to go home */
    int prog[3][8];
    Theme theme[3];
    int mel_center;          /* degree around which the melody sits */
    int prev_deg;            /* last melody degree of the previous bar */
    double legato;           /* fraction of its written length a note is held (0 = all) */
    /* per-piece accompaniment choices, drawn once so the piece is consistent */
    int arp_pat, colour, kick_pat, hat_pat, bass_pat, stab_pat;
} C;

/* ----------------------------------------------------------- note output -- */

static void add_note(C *c, int bar, double step, double dsteps, int midi, int inst, int part,
                     double vel, double pan) {
    Score *s = c->s;
    if (s->nnotes == s->cap) {
        s->cap = s->cap ? s->cap * 2 : 1024;
        s->notes = realloc(s->notes, sizeof(Note) * (size_t)s->cap);
    }
    Note *n = &s->notes[s->nnotes++];
    double beat = bar * s->beats_per_bar + step / 4.0;
    /* Swing: delay every second 16th a little. Only the rhythmic style sets it. */
    if (s->swing > 0 && fabs(step - floor(step)) < 1e-9 && ((int)step & 1)) beat += s->swing * 0.25;
    /* Humanise: a few milliseconds and a few percent, so repeated notes are
     * not identical. Drums keep exact time: a wobbly kick just sounds wrong. */
    if (part != PART_DRUMS) {
        if (s->style != STYLE_PULSE) beat += (rng_f(&c->r_hum) - 0.5) * 0.02;
        vel *= 1.0 + (rng_f(&c->r_hum) - 0.5) * 0.14;
    }
    if (beat < 0) beat = 0;
    if (vel > 1) vel = 1;
    if (vel < 0.05) vel = 0.05;
    n->beat = beat; n->len = dsteps / 4.0 * (c->legato > 0 ? c->legato : 1.0);
    n->t = n->dur = 0;
    n->bar = bar; n->step = (int16_t)step; n->dsteps = (int16_t)(dsteps + 0.5);
    n->midi = (int16_t)midi; n->inst = (uint8_t)inst; n->part = (uint8_t)part;
    n->vel = (float)vel; n->pan = (float)pan;
}
static void add_deg(C *c, int bar, double step, double dsteps, int deg, int inst, int part,
                    double vel, double pan) {
    add_note(c, bar, step, dsteps, score_deg_to_midi(c->s, deg), inst, part, vel, pan);
}

/* --------------------------------------------------------------- harmony -- */

static int is_chord_tone(int root, int d) { int m = mod7(d - root); return m == 0 || m == 2 || m == 4; }
/* the degree with class cls (mod 7) closest to center */
static int nearest(int cls, int center) { return cls + 7 * floordiv(center - cls + 3, 7); }
/* move d at most one step so that it is a chord tone (a triad never leaves a
 * bigger hole than that) */
static int snap(int root, int d) {
    if (is_chord_tone(root, d)) return d;
    if (is_chord_tone(root, d - 1)) return d - 1;
    return d + 1;
}

/* One step of a root-motion random walk. The weights favour the moves that
 * tonal music favours: up a fourth, up a fifth, down a third, by step. */
static int walk(C *c, int from, int avoid_a, int avoid_b) {
    static const int move[] = {3, 4, 5, 1, 6, 2};
    static const double w[] = {4, 3, 3, 2, 2, 1};
    for (int tries = 0; tries < 64; tries++) {
        int to = mod7(from + move[rng_pick(&c->r_harm, w, 6)]);
        if (to == c->dim || to == avoid_a || to == avoid_b) continue;
        return to;
    }
    return mod7(from + 3) == c->dim ? mod7(from + 4) : mod7(from + 3);
}

static void make_progressions(C *c) {
    int *A = c->prog[0], *B = c->prog[1], *Cc = c->prog[2];
    /* A: a closed period. Bar 4 stops on the tension chord (a question),
     * bar 8 comes home through it (the answer). */
    A[0] = 0;
    A[1] = walk(c, 0, 0, c->dom);
    A[2] = walk(c, A[1], 0, c->dom);
    A[3] = c->dom;
    A[4] = 0; A[5] = A[1];
    A[6] = c->dom; A[7] = 0;
    /* B and C start away from home and end open, on the tension chord, so
     * the return of A feels like an arrival. */
    static const int contrast[] = {3, 5, 1, 2};
    int starts[4], ns = 0;
    for (int i = 0; i < 4; i++) if (contrast[i] != c->dim && contrast[i] != c->dom) starts[ns++] = contrast[i];
    int bi = rng_int(&c->r_harm, ns > 2 ? 2 : ns);
    for (int k = 0; k < 2; k++) {
        int *P = k ? Cc : B;
        P[0] = starts[(bi + k) % ns];
        P[1] = walk(c, P[0], P[0], -1);
        P[2] = walk(c, P[1], P[1], c->dom);
        P[3] = c->dom;
        P[4] = P[0]; P[5] = P[1];
        P[6] = walk(c, P[5], c->dom, 0);
        P[7] = c->dom;
    }
}

/* ---------------------------------------------------------------- melody -- */

/* Rhythm is assembled from small cells, the way a drummer thinks. Lengths
 * are in 16ths; a negative length is a rest. */
typedef struct { int len, n, d[4]; } Cell;
static const Cell CELLS[] = {
    {4, 1, {4}},          /* 0  quarter                 */
    {4, 2, {2, 2}},       /* 1  two eighths             */
    {8, 1, {8}},          /* 2  half                    */
    {8, 2, {6, 2}},       /* 3  dotted quarter + eighth */
    {4, 3, {2, 1, 1}},    /* 4                          */
    {4, 3, {1, 1, 2}},    /* 5                          */
    {4, 2, {3, 1}},       /* 6  dotted eighth + 16th    */
    {4, 1, {-4}},         /* 7  quarter rest            */
    {8, 3, {3, 3, 2}},    /* 8  tresillo                */
    {4, 2, {-2, 2}},      /* 9  off-beat eighth         */
    {16, 1, {16}},        /* 10 whole                   */
    {12, 1, {12}},        /* 11 dotted half             */
    {8, 1, {-8}},         /* 12 half rest               */
};
#define NCELLS ((int)(sizeof CELLS / sizeof CELLS[0]))
static const double CELL_W[STYLE_COUNT][NCELLS] = {
    /* ambient: long notes and a lot of air */
    {0.10, 0.04, 0.30, 0.08, 0, 0, 0, 0.08, 0, 0, 0.08, 0.12, 0.20},
    /* music box: quarters and eighths, the odd dotted figure */
    {0.30, 0.32, 0.10, 0.14, 0.05, 0.03, 0.04, 0.02, 0, 0, 0, 0, 0},
    /* pulse: syncopation */
    {0.12, 0.22, 0.06, 0.12, 0.08, 0.05, 0.06, 0.08, 0.12, 0.09, 0, 0, 0},
};

static void gen_motif(C *c, BarPat *bp) {
    Score *s = c->s;
    int min_notes = s->style == STYLE_AMBIENT ? 2 : 3;
    int max_notes = s->style == STYLE_AMBIENT ? 4 : 9;
    for (;;) {
        int pos = 0, cnt = 0;
        while (pos < c->spb) {
            int ci = rng_pick(&c->r_mel, CELL_W[s->style], NCELLS);
            const Cell *cell = &CELLS[ci];
            if (cell->len > c->spb - pos) continue;
            for (int i = 0; i < cell->n; i++) {
                int d = cell->d[i];
                if (d > 0 && cnt < 16) { bp->n[cnt].step = pos; bp->n[cnt].dur = d; cnt++; }
                pos += abs(d);
            }
        }
        /* a motif has to announce itself: enough notes, and it starts early */
        if (cnt < min_notes || cnt > max_notes || bp->n[0].step > 4) continue;
        bp->cnt = cnt;
        break;
    }
    /* Contour: mostly steps, sometimes a third, rarely a leap. Staying close
     * to where it started keeps the motif singable. */
    static const int mv[] = {-1, 1, 0, 2, -2, 4, -3};
    static const double w[] = {0.30, 0.30, 0.08, 0.12, 0.12, 0.04, 0.04};
    int off = 0;
    bp->n[0].off = 0;
    for (int i = 1; i < bp->cnt; i++) {
        int o;
        do o = off + mv[rng_pick(&c->r_mel, w, 7)]; while (o < -4 || o > 5);
        bp->n[i].off = off = o;
    }
    bp->tone = rng_int(&c->r_mel, 3);
    bp->shift = 0;
    bp->cadence = 0;
}

static int motifs_equal(const BarPat *a, const BarPat *b) {
    if (a->cnt != b->cnt) return 0;
    for (int i = 0; i < a->cnt; i++)
        if (a->n[i].step != b->n[i].step || a->n[i].off != b->n[i].off) return 0;
    return 1;
}

/* Eight bars from two motifs:
 *   m1 | m1 varied | m2 | half cadence || m1 | m1 varied | m2 higher | full cadence
 * Hearing m1 four times is what makes it a theme; the cadences are what make
 * the eight bars a sentence. */
static void gen_theme(C *c, Theme *t, int reg_shift, char *motif_txt) {
    Score *s = c->s;
    BarPat m1, m2;
    gen_motif(c, &m1);
    do gen_motif(c, &m2); while (motifs_equal(&m1, &m2));
    int half = s->beats_per_bar == 4 ? 8 : 4;

    t->bar[0] = m1;
    t->bar[1] = m1;                       /* same rhythm, new ending, new chord tone */
    {
        BarPat *b = &t->bar[1];
        static const int alt[] = {-2, -1, 1, 2};
        b->n[b->cnt - 1].off += alt[rng_int(&c->r_mel, 4)];
        b->tone = (m1.tone + 1 + rng_int(&c->r_mel, 2)) % 3;
    }
    t->bar[2] = m2;
    {   /* half cadence: the head of m1, then one long note */
        BarPat *b = &t->bar[3];
        *b = m1; b->cnt = 0;
        int last = 0;
        for (int i = 0; i < m1.cnt && m1.n[i].step < half; i++) {
            b->n[b->cnt] = m1.n[i];
            if (b->n[b->cnt].step + b->n[b->cnt].dur > half) b->n[b->cnt].dur = half - b->n[b->cnt].step;
            last = b->n[b->cnt].off; b->cnt++;
        }
        b->n[b->cnt].step = half; b->n[b->cnt].dur = c->spb - half;
        b->n[b->cnt].off = last + rng_int(&c->r_mel, 3) - 1;
        b->cnt++; b->cadence = 1;
    }
    t->bar[4] = t->bar[0];
    t->bar[5] = t->bar[1];
    t->bar[6] = m2;
    {   /* the high point: m2 again, turned upside down or lifted */
        BarPat *b = &t->bar[6];
        if (rng_f(&c->r_mel) < 0.5) for (int i = 0; i < b->cnt; i++) b->n[i].off = -b->n[i].off;
        b->shift = 2;
    }
    {   /* full cadence: step down onto the chord root and stay there */
        BarPat *b = &t->bar[7];
        memset(b, 0, sizeof *b);
        if (s->style == STYLE_AMBIENT) {
            b->n[0] = (MNote){0, 8, 1}; b->n[1] = (MNote){8, 8, 0}; b->cnt = 2;
        } else {
            b->n[0] = (MNote){0, 4, 2}; b->n[1] = (MNote){4, 4, 1};
            b->n[2] = (MNote){8, c->spb - 8, 0}; b->cnt = 3;
        }
        b->cadence = 2;
    }
    for (int i = 0; i < 8; i++) t->bar[i].shift += reg_shift;

    /* printable rhythm of m1: x = note starts, - = it sounds on, . = silence */
    if (motif_txt) {
        int k = 0;
        for (int st = 0; st < c->spb && k < 60; st++) {
            char ch = '.';
            for (int i = 0; i < m1.cnt; i++) {
                if (m1.n[i].step == st) ch = 'x';
                else if (st > m1.n[i].step && st < m1.n[i].step + m1.n[i].dur) ch = '-';
            }
            motif_txt[k++] = ch;
            if (st % 4 == 3 && st + 1 < c->spb) motif_txt[k++] = ' ';
        }
        motif_txt[k] = 0;
    }
}

/* Put one bar of a theme onto a chord. Notes on strong beats are pulled onto
 * chord tones; everything else is free to be a passing note. */
static int realise(C *c, const BarPat *bp, int root, int prev, RN *out) {
    Score *s = c->s;
    int center = c->mel_center + bp->shift;
    /* Lean halfway toward where the last bar ended, so the line does not
     * jump an octave at a bar line for no reason. Phrase openings (prev < 0)
     * ignore this, which keeps every statement of the motif identical. */
    if (prev > -100) center += (prev - center) / 2;
    int anchor = bp->cadence == 2 ? nearest(mod7(root), center)
                                  : nearest(mod7(root + 2 * bp->tone), center);
    int lo = 1000, hi = -1000;
    for (int i = 0; i < bp->cnt; i++) {
        int d = anchor + bp->n[i].off;
        int strong = bp->n[i].step == 0 || (s->beats_per_bar == 4 && bp->n[i].step == 8) ||
                     (bp->cadence == 1 && i == bp->cnt - 1);
        if (strong && bp->cadence != 2) d = snap(root, d);
        out[i].step = bp->n[i].step; out[i].dur = bp->n[i].dur; out[i].deg = d;
        if (d < lo) lo = d;
        if (d > hi) hi = d;
    }
    /* keep the line inside the instrument's comfortable range */
    int sh = 0;
    if (hi > c->mel_center + 9) sh = -7; else if (lo < c->mel_center - 6) sh = 7;
    for (int i = 0; i < bp->cnt; i++) out[i].deg += sh;
    return bp->cnt;
}

/* When a section comes back, decorate it rather than repeat it: long notes
 * are split, with the second half walking toward the next note (a passing
 * note) or jumping to another chord tone. */
static int vary(C *c, RN *rn, int n, int root, int rep, int is_cadence_bar, Rng *r) {
    (void)c;
    if (rep <= 0) return n;
    double p = rep == 1 ? 0.35 : 0.55;
    RN out[32]; int m = 0;
    for (int i = 0; i < n; i++) {
        int last = (i == n - 1);
        out[m++] = rn[i];
        if ((rn[i].dur == 4 || rn[i].dur == 8 || rn[i].dur == 16) && !(is_cadence_bar && last) && rng_f(r) < p && m < 30) {
            int h = rn[i].dur / 2, d = rn[i].deg, nd;
            if (!last && abs(rn[i + 1].deg - d) >= 2) nd = d + (rn[i + 1].deg > d ? 1 : -1);
            else nd = snap(root, d + (rng_f(r) < 0.5 ? 2 : -2));
            out[m - 1].dur = h;
            out[m++] = (RN){rn[i].step + h, h, nd};
        }
    }
    memcpy(rn, out, sizeof(RN) * (size_t)m);
    return m;
}

static double clampd(double x, double a, double b) { return x < a ? a : x > b ? b : x; }

/* Realise, vary and write the melody for one bar. Returns the last degree. */
static void emit_melody(C *c, const Section *sec, int b, int bar, const BarPat *bp, int inst,
                        double gain) {
    Score *s = c->s;
    int root = s->chord[bar];
    RN rn[32];
    memset(rn, 0, sizeof rn);
    if (b % 4 == 0) c->prev_deg = -1000;
    int n = realise(c, bp, root, c->prev_deg, rn);
    c->prev_deg = rn[n - 1].deg;
    Rng vr = rng_make(s->seed, 1000 + (uint64_t)sec->letter * 64 + (uint64_t)sec->rep * 8 + (uint64_t)b);
    n = vary(c, rn, n, root, sec->letter == 'O' ? 0 : sec->rep, bp->cadence != 0, &vr);
    for (int i = 0; i < n; i++) {
        int midi = score_deg_to_midi(s, rn[i].deg);
        /* phrase shape: lean on the downbeat, swell toward bar 7 */
        double vel = 0.70 + (rn[i].step == 0 ? 0.10 : 0) + (b == 6 ? 0.08 : 0) + 0.02 * b;
        double len = rn[i].dur, pan = 0.1;
        if (inst == INST_BOX) pan = clampd((midi - 76) / 30.0, -0.6, 0.6);
        if (inst == INST_GLASS) pan = (i & 1) ? 0.3 : -0.3;
        c->legato = inst == INST_LEAD ? 0.92 : 0;      /* the lead breathes between notes */
        add_note(c, bar, rn[i].step, len, midi, inst, PART_MELODY, vel * gain, pan);
        /* last time round, the music box doubles its downbeats an octave up */
        if (inst == INST_BOX && sec->is_last && sec->rep > 0 && rn[i].step == 0 && midi + 12 <= 103)
            add_note(c, bar, rn[i].step, len, midi + 12, inst, PART_MELODY, vel * gain * 0.45,
                     clampd((midi - 64) / 30.0, -0.6, 0.6));
        c->legato = 0;
    }
}

/* ---------------------------------------------------------- music box ---- */

static void acc_musicbox(C *c, const Section *sec, int b, int bar, int final_bar) {
    (void)b;
    Score *s = c->s;
    int r = s->chord[bar], bass = r - 7, three = s->beats_per_bar == 3;
#define BOXN(step, dur, deg, vel) do { int m_ = score_deg_to_midi(s, (deg)); \
        add_note(c, bar, (step), (dur), m_, INST_BOX, (deg) == bass ? PART_BASS : PART_HARMONY, \
                 (vel), clampd((m_ - 76) / 30.0, -0.6, 0.6)); } while (0)
    if (final_bar) {
        /* the last chord is rolled from the bottom, as a hand would */
        static const int roll[] = {0, 4, 7, 9, 11};
        for (int i = 0; i < 5; i++) BOXN(i * 0.55, c->spb, bass + roll[i], 0.55 + 0.06 * i);
        return;
    }
    int mode = 1;                                  /* simple */
    if (sec->letter == 'I') mode = 2;
    else if (sec->letter == 'O') mode = 1;
    else if (sec->letter != 'A') mode = 3;
    else if (sec->rep > 0) mode = 2;
    double g = sec->letter == 'I' ? 0.75 : 1.0;
    if (mode == 1) {
        BOXN(0, 8, bass, 0.62 * g);
        if (three) {
            for (int k = 1; k < 3; k++) { BOXN(k * 4, 4, bass + 7, 0.38 * g); BOXN(k * 4, 4, bass + 9, 0.36 * g); }
        } else {
            BOXN(4, 4, bass + 7, 0.38 * g); BOXN(4, 4, bass + 9, 0.36 * g);
            BOXN(8, 4, bass + 4, 0.46 * g);
            BOXN(12, 4, bass + 7, 0.38 * g); BOXN(12, 4, bass + 9, 0.36 * g);
        }
    } else if (mode == 2) {
        /* running eighths: a broken chord that keeps the box turning */
        static const int P4[3][8] = {{0, 4, 7, 9, 11, 9, 7, 4}, {0, 7, 4, 9, 7, 11, 9, 4}, {0, 4, 7, 4, 9, 4, 7, 4}};
        static const int P3[3][6] = {{0, 4, 7, 9, 7, 4}, {0, 7, 9, 11, 9, 7}, {0, 4, 9, 7, 4, 9}};
        int n = three ? 6 : 8;
        for (int i = 0; i < n; i++) {
            int o = three ? P3[c->arp_pat][i] : P4[c->arp_pat][i];
            BOXN(i * 2, 2, bass + o, (i == 0 ? 0.60 : (i % 2 ? 0.34 : 0.42)) * g);
        }
    } else {
        /* contrast section: the left hand thins out and answers off the beat */
        static const int up[] = {7, 9, 11, 9};
        BOXN(0, c->spb / 2, bass, 0.58);
        for (int i = 0; i < s->beats_per_bar; i++) BOXN(i * 4 + 2, 2, bass + up[i], 0.36);
    }
#undef BOXN
}

/* ------------------------------------------------------------- ambient --- */

/* A close-position voicing around `center`: every chord tone goes to the
 * octave nearest the centre, so common tones between chords do not move.
 * That is all voice leading needs to be at this scale. */
static int voicing(C *c, int root, int center, int *deg) {
    int n = 0;
    deg[n++] = nearest(mod7(root), center);
    deg[n++] = nearest(mod7(root + 2), center);
    deg[n++] = nearest(mod7(root + 4), center);
    if (c->colour == 1) deg[n++] = nearest(mod7(root + 6), center);        /* seventh */
    if (c->colour == 2) deg[n++] = nearest(mod7(root + 1), center + 4);    /* ninth, on top */
    return n;
}

/* how many bars the chord at `bar` is held, within the section */
static int chord_run(const Score *s, const Section *sec, int bar) {
    int end = sec->first_bar + sec->nbars, n = 1;
    while (bar + n < end && s->chord[bar + n] == s->chord[bar]) n++;
    return n;
}

static void emit_pad(C *c, const Section *sec, int bar, double vel, int extra_steps) {
    Score *s = c->s;
    int r = s->chord[bar];
    if (bar > sec->first_bar && s->chord[bar - 1] == r) return;      /* tied over */
    int run = chord_run(s, sec, bar), deg[5];
    int n = voicing(c, r, 2, deg);
    for (int i = 0; i < n; i++)
        add_deg(c, bar, 0, run * c->spb + extra_steps, deg[i], INST_PAD, PART_HARMONY, vel, 0);
}

static void acc_ambient(C *c, const Section *sec, int b, int bar, int final_bar) {
    Score *s = c->s;
    int r = s->chord[bar];
    double lvl = 0.7;
    if (sec->letter == 'I') lvl = 0.45 + 0.08 * b;       /* the piece fades in */
    if (sec->letter == 'O') lvl = 0.62 - 0.06 * b;
    emit_pad(c, sec, bar, lvl, final_bar ? c->spb : 0);
    if (!(bar > sec->first_bar && s->chord[bar - 1] == r)) {
        int run = chord_run(s, sec, bar);
        add_deg(c, bar, 0, run * c->spb + (final_bar ? c->spb : 0), r - 14, INST_SUB, PART_BASS, lvl * 0.9, 0);
    }
    /* a harp-like figure drifts in once the theme has been heard */
    int harp = (sec->letter == 'A' && sec->rep > 0) || sec->letter == 'B' || sec->letter == 'C';
    if (harp && !final_bar) {
        int deg[5], n = voicing(c, r, 5, deg), prev = -99;
        for (int i = 0; i < 8; i++) {
            if (rng_f(&c->r_acc) < 0.38) continue;
            int d = deg[rng_int(&c->r_acc, n)] + (rng_f(&c->r_acc) < 0.35 ? 7 : 0);
            if (d == prev) continue;
            prev = d;
            add_deg(c, bar, i * 2, 8, d, INST_PLUCK, PART_ARP, 0.32 + 0.2 * rng_f(&c->r_acc),
                    rng_f(&c->r_acc) * 1.2 - 0.6);
        }
    }
}

/* --------------------------------------------------------------- pulse --- */

static const char *const KICKS[3] = {"x...x...x...x...", "x...x..x..x.x...", "x..x..x.x...x..."};
static const char *const BASSES[4] = {"x.x.x.x.x.x.x.x.", "x..x..x.x..x..x.", "x.xx.x.xx.x.x.xx", "x..x.x..x..x.xx."};
static const char *const STABS[3] = {"x..x..x...x.....", "..x...x...x...x.", "x.....x..x..x..."};

static void drums(C *c, int bar, int kick, int snare, int hats, int fill, double g) {
    for (int st = 0; st < 16; st++) {
        if (kick && KICKS[c->kick_pat][st] == 'x') add_note(c, bar, st, 2, 36, INST_KICK, PART_DRUMS, 0.95 * g, 0);
        if (snare && (st == 4 || st == 12) && !(fill && st == 12))
            add_note(c, bar, st, 2, 38, INST_SNARE, PART_DRUMS, 0.85 * g, 0.05);
        if (hats) {
            int on = c->hat_pat == 0 ? (st % 2 == 0) : 1;
            if (on) {
                /* off-beat accents and an open hat on the "and" give the groove its lift */
                int open = (c->hat_pat != 2 && st % 4 == 2 && (st == 6 || st == 14));
                double v = st % 4 == 2 ? 0.75 : st % 4 == 0 ? 0.5 : 0.3;
                add_note(c, bar, st, 1, open ? 46 : 42, INST_HAT, PART_DRUMS, v * g * (hats == 2 ? 0.6 : 1), 0.35);
            }
        }
    }
    if (fill) /* a snare roll that gets louder into the next section */
        for (int st = 12; st < 16; st++)
            add_note(c, bar, st, 1, 38, INST_SNARE, PART_DRUMS, (0.45 + 0.13 * (st - 12)) * g, 0.05);
}

static void acc_pulse(C *c, const Section *sec, int b, int bar, int final_bar) {
    Score *s = c->s;
    int r = s->chord[bar], deg[5];
    int last_bar = (b == sec->nbars - 1);
    if (final_bar) {
        /* one last hit on the home chord, left to ring */
        int n = voicing(c, r, 1, deg);
        add_note(c, bar, 0, 4, 36, INST_KICK, PART_DRUMS, 1.0, 0);
        add_deg(c, bar, 0, 12, r - 14, INST_BASS, PART_BASS, 0.85, 0);
        for (int i = 0; i < n; i++) {
            add_deg(c, bar, 0, 14, deg[i], INST_EPIANO, PART_HARMONY, 0.7, -0.2);
            add_deg(c, bar, 0, 16, deg[i], INST_PAD, PART_HARMONY, 0.55, 0);
        }
        return;
    }
    int body = sec->letter != 'I' && sec->letter != 'O';
    int breakdown = (sec->letter == 'B' || sec->letter == 'C') && b < 4;
    int kick = 1, snare = 1, hats = 1, stabs = body, arp = 0, pad = 0;
    if (sec->letter == 'I') { kick = b >= 2; snare = 0; }
    if (sec->letter == 'A') arp = sec->rep > 0;
    if (sec->letter == 'B' || sec->letter == 'C') { arp = 1; pad = 1; stabs = !breakdown; }
    if (breakdown) { kick = snare = 0; hats = 2; }
    if (sec->letter == 'O') { arp = 1; stabs = b < 2; snare = b < 2; }
    drums(c, bar, kick, snare, hats, last_bar && sec->letter != 'O', 1.0);

    /* bass: a fixed rhythm for the whole piece, root with octave pops */
    if (breakdown) {
        add_deg(c, bar, 0, 14, r - 14, INST_BASS, PART_BASS, 0.6, 0);
    } else {
        const char *m = BASSES[c->bass_pat];
        for (int st = 0; st < 16; st++) {
            if (m[st] != 'x') continue;
            int len = 1; while (st + len < 16 && m[st + len] != 'x' && len < 2) len++;
            int d = r - 14;
            if (st % 8 == 6 || (st == 14 && rng_f(&c->r_acc) < 0.5)) d += 7;       /* octave pop */
            else if (st == 12 && rng_f(&c->r_acc) < 0.3) d += 4;                    /* fifth */
            add_deg(c, bar, st, len * 0.9 + 0.01, d, INST_BASS, PART_BASS, st % 4 == 0 ? 0.85 : 0.68, 0);
        }
    }
    if (stabs) {
        int n = voicing(c, r, 1, deg);
        const char *m = STABS[c->stab_pat];
        for (int st = 0; st < 16; st++)
            if (m[st] == 'x')
                for (int i = 0; i < n; i++)
                    add_deg(c, bar, st, 2.5, deg[i], INST_EPIANO, PART_HARMONY, st == 0 ? 0.7 : 0.55, -0.35);
    }
    if (pad) emit_pad(c, sec, bar, 0.6, 0);
    if (arp) {
        /* sixteenths cycling through the chord over two octaves */
        static const int P[3][8] = {{0, 2, 4, 7, 9, 7, 4, 2}, {0, 4, 7, 2, 9, 4, 7, 11}, {7, 4, 2, 0, 9, 7, 4, 2}};
        int base = nearest(mod7(r), 5);
        for (int st = 0; st < 16; st++)
            add_deg(c, bar, st, 1.6, base + P[c->arp_pat][st % 8], INST_PLUCK, PART_ARP,
                    st % 4 == 0 ? 0.6 : (st % 2 ? 0.34 : 0.45), (st % 2) ? 0.5 : -0.5);
    }
}

/* ------------------------------------------------------------- compose --- */

/* The order of the 8-bar sections. Short pieces use the classic shapes
 * (ABA, AABA); long ones keep cycling a rondo, always coming home to A. */
static char form_letter(int n, int i) {
    static const char *const shapes[] = {"", "A", "AA", "ABA", "AABA", "AABCA", "AABACA", "AABABCA", "AABACABA"};
    if (n <= 8) return shapes[n][i];
    if (i == n - 1) return 'A';
    if (i == n - 2) return "BC"[(n / 2) & 1];
    return "AABACABA"[i % 8];
}

Score *compose(uint64_t seed, int style, double target_seconds) {
    Score *s = calloc(1, sizeof *s);
    C ctx, *c = &ctx;
    memset(c, 0, sizeof *c);
    c->s = s;
    c->r_form = rng_make(seed, 1); c->r_harm = rng_make(seed, 2); c->r_mel = rng_make(seed, 3);
    c->r_acc = rng_make(seed, 4);  c->r_hum = rng_make(seed, 5);
    s->seed = seed; s->style = style;

    /* 1. key, mode, tempo, metre */
    static const int modes[STYLE_COUNT][4] = {
        {MODE_LYDIAN, MODE_DORIAN, MODE_MAJOR, MODE_AEOLIAN},
        {MODE_MAJOR, MODE_MAJOR, MODE_LYDIAN, MODE_AEOLIAN},
        {MODE_DORIAN, MODE_AEOLIAN, MODE_MIXOLYDIAN, MODE_AEOLIAN},
    };
    s->tonic_pc = rng_int(&c->r_form, 12);
    s->mode = modes[style][rng_int(&c->r_form, 4)];
    s->tonic_midi = 60 + s->tonic_pc - (s->tonic_pc > 6 ? 12 : 0);       /* G3 .. F#4 */
    s->beats_per_bar = 4;
    if (style == STYLE_AMBIENT) {
        s->bpm = 56 + rng_int(&c->r_form, 17);
        c->mel_center = 8;
    } else if (style == STYLE_MUSICBOX) {
        s->tonic_midi = 60 + s->tonic_pc - (s->tonic_pc >= 10 ? 12 : 0);  /* a music box lives high: Bb3..A4 */
        if (rng_f(&c->r_form) < 0.5) { s->beats_per_bar = 3; s->bpm = 104 + rng_int(&c->r_form, 33); }
        else s->bpm = 84 + rng_int(&c->r_form, 31);
        c->mel_center = 8;
    } else {
        s->bpm = 100 + rng_int(&c->r_form, 27);
        static const double sw[] = {0, 0, 0.10, 0.16};
        s->swing = sw[rng_int(&c->r_form, 4)];
        c->mel_center = 9;
    }
    c->spb = s->beats_per_bar * 4;
    c->arp_pat = rng_int(&c->r_acc, 3);
    c->colour = style == STYLE_MUSICBOX ? 0 : rng_int(&c->r_acc, 3);
    c->kick_pat = rng_int(&c->r_acc, 3); c->hat_pat = rng_int(&c->r_acc, 3);
    c->bass_pat = rng_int(&c->r_acc, 4); c->stab_pat = rng_int(&c->r_acc, 3);

    /* The one diminished triad of the mode is the only chord we never use. */
    for (int d = 0; d < 7; d++) {
        int fifth = (SCALES[s->mode][(d + 4) % 7] - SCALES[s->mode][d] + 12) % 12;
        if (fifth == 6) c->dim = d;
    }
    /* The tension chord: V in major, but modes have their own. Dorian's
     * signature is the major IV, mixolydian and minor lean on bVII. */
    {
        static const int doms[MODE_COUNT][2] = {{4, 4}, {3, 6}, {6, 4}, {4, 1}, {6, 4}};
        c->dom = doms[s->mode][rng_int(&c->r_harm, 2)];
    }

    /* 2. form */
    double bar_sec = s->beats_per_bar * 60.0 / s->bpm;
    static const double def_len[STYLE_COUNT] = {150, 95, 110};
    if (target_seconds <= 0) target_seconds = def_len[style];
    int nbody = (int)floor((target_seconds / bar_sec - 8) / 8 + 0.5);
    if (nbody < 1) nbody = 1;
    if (nbody > MAX_SECTIONS - 2) nbody = MAX_SECTIONS - 2;
    int bar = 0, seen[128] = {0};
    for (int i = -1; i <= nbody; i++) {
        Section *sec = &s->sec[s->nsec++];
        sec->letter = i < 0 ? 'I' : i == nbody ? 'O' : form_letter(nbody, i);
        sec->rep = seen[(int)sec->letter]++;
        sec->is_last = (i == nbody - 1);
        sec->nbars = (i < 0 || i == nbody) ? 4 : 8;
        sec->first_bar = bar; bar += sec->nbars;
        if (i < 0) strcpy(sec->label, "Intro");
        else if (i == nbody) strcpy(sec->label, "Outro");
        else if (sec->rep == 0) { sec->label[0] = sec->letter; sec->label[1] = 0; }
        else snprintf(sec->label, sizeof sec->label, "%c%d", sec->letter, (sec->rep + 1) % 100);   /* A2 = second time */
    }
    s->nbars = bar;
    s->nbeats = s->nbars * s->beats_per_bar;

    /* 3. harmony */
    make_progressions(c);
    s->chord = calloc((size_t)s->nbars, sizeof(int));
    for (int i = 0; i < s->nsec; i++) {
        const Section *sec = &s->sec[i];
        for (int b = 0; b < sec->nbars; b++) {
            int ch;
            if (sec->letter == 'I') ch = c->prog[0][b];                   /* the A harmony, without its tune */
            else if (sec->letter == 'O') { const int o[4] = {c->prog[0][0], c->prog[0][1], c->dom, 0}; ch = o[b]; }
            else ch = c->prog[sec->letter - 'A'][b];
            s->chord[sec->first_bar + b] = ch;
        }
    }

    /* 4. themes. B and C sit a little higher than A. */
    gen_theme(c, &c->theme[0], 0, s->motif[0]);
    gen_theme(c, &c->theme[1], 2, s->motif[1]);
    gen_theme(c, &c->theme[2], 3, NULL);

    /* 5. notes */
    static const int mel_inst[STYLE_COUNT] = {INST_GLASS, INST_BOX, INST_LEAD};
    for (int i = 0; i < s->nsec; i++) {
        const Section *sec = &s->sec[i];
        for (int b = 0; b < sec->nbars; b++) {
            int bn = sec->first_bar + b;
            int final_bar = (bn == s->nbars - 1);
            if (style == STYLE_MUSICBOX) acc_musicbox(c, sec, b, bn, final_bar);
            else if (style == STYLE_AMBIENT) acc_ambient(c, sec, b, bn, final_bar);
            else acc_pulse(c, sec, b, bn, final_bar);

            if (sec->letter == 'I') continue;
            if (sec->letter == 'O') {
                /* The outro remembers the opening of the theme, then closes. */
                if (b < 2 && style != STYLE_PULSE) emit_melody(c, sec, b, bn, &c->theme[0].bar[b], mel_inst[style], 0.85);
                else if (b == 2 && style != STYLE_PULSE) {
                    /* two slow notes that walk down to the note above the
                     * tonic, so the last note of all arrives by step */
                    int T = nearest(0, c->mel_center), first = c->spb == 12 ? 8 : 8;
                    add_deg(c, bn, 0, first, snap(s->chord[bn], T + 2), mel_inst[style], PART_MELODY, 0.7, -0.1);
                    add_deg(c, bn, first, c->spb - first, T + 1, mel_inst[style], PART_MELODY, 0.65, 0.1);
                } else if (b == 3) {
                    /* the last note of the piece is the tonic */
                    int d = nearest(0, c->mel_center);
                    add_deg(c, bn, style == STYLE_MUSICBOX ? 2.75 : 0, c->spb, d, mel_inst[style], PART_MELODY,
                            0.8, style == STYLE_MUSICBOX ? 0.2 : 0);
                }
                continue;
            }
            emit_melody(c, sec, b, bn, &c->theme[sec->letter - 'A'].bar[b], mel_inst[style], 1.0);
        }
    }

    /* 6. tempo map. The music box winds down like a spring running out; the
     * ambient piece only eases; the rhythmic one stops on the grid. */
    s->beat_time = calloc((size_t)s->nbeats + 1, sizeof(double));
    {
        double rmax = style == STYLE_MUSICBOX ? 1.9 : style == STYLE_AMBIENT ? 1.2 : 1.0;
        int rit_beats = (style == STYLE_MUSICBOX ? 2 : 1) * s->beats_per_bar;
        int start = s->nbeats - s->beats_per_bar - rit_beats;
        double t = 0;
        for (int k = 0; k < s->nbeats; k++) {
            /* the final bar is back in tempo: it is one chord, left to ring */
            double x = k >= s->nbeats - s->beats_per_bar ? 0 : clampd((k - start + 1) / (double)rit_beats, 0, 1);
            s->beat_time[k] = t;
            t += 60.0 / s->bpm * (1 + (rmax - 1) * x * x);
        }
        s->beat_time[s->nbeats] = t;
        s->end_time = t;
    }
    for (int i = 0; i < s->nnotes; i++) {
        Note *n = &s->notes[i];
        double b0 = n->beat, b1 = n->beat + n->len;
        double tt[2];
        for (int k = 0; k < 2; k++) {
            double bb = k ? b1 : b0;
            if (bb >= s->nbeats) {
                double last = s->beat_time[s->nbeats] - s->beat_time[s->nbeats - 1];
                tt[k] = s->beat_time[s->nbeats] + (bb - s->nbeats) * last;
            } else {
                int ib = (int)bb;
                tt[k] = s->beat_time[ib] + (bb - ib) * (s->beat_time[ib + 1] - s->beat_time[ib]);
            }
        }
        n->t = tt[0]; n->dur = tt[1] - tt[0];
    }
    for (int i = 0; i < s->nsec; i++) {
        Section *sec = &s->sec[i];
        sec->t0 = s->beat_time[sec->first_bar * s->beats_per_bar];
        sec->t1 = s->beat_time[(sec->first_bar + sec->nbars) * s->beats_per_bar];
    }
    return s;
}
