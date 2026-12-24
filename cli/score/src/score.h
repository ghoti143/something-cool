/* score.h: shared types for the composer, the synthesiser and the renderer.
 *
 * The pipeline is:  seed -> compose() -> Score (a list of notes) -> render() -> Audio.
 * Nothing below depends on anything but libc and libm.
 */
#ifndef SCORE_H
#define SCORE_H

#include <stdint.h>
#include <stdio.h>

/* ------------------------------------------------------------------ rng -- */

/* splitmix64. Small, fast, and good enough that streams derived from
 * (seed, stream id) are independent for our purposes. Each part of the
 * composer gets its own stream, so changing how the bass is written does not
 * reshuffle the melody of every seed. */
typedef struct { uint64_t s; } Rng;

static inline uint64_t rng_u64(Rng *r) {
    uint64_t z = (r->s += 0x9E3779B97F4A7C15ULL);
    z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ULL;
    z = (z ^ (z >> 27)) * 0x94D049BB133111EBULL;
    return z ^ (z >> 31);
}
static inline Rng rng_make(uint64_t seed, uint64_t stream) {
    Rng r = { seed };
    uint64_t a = rng_u64(&r);
    r.s = a ^ (stream * 0xD6E8FEB86659FD93ULL);
    rng_u64(&r);
    return r;
}
/* uniform in [0,1) */
static inline double rng_f(Rng *r) { return (double)(rng_u64(r) >> 11) * (1.0 / 9007199254740992.0); }
static inline int rng_int(Rng *r, int n) { return (int)(rng_f(r) * n); }
/* index drawn with probability proportional to w[i] */
static inline int rng_pick(Rng *r, const double *w, int n) {
    double tot = 0, x;
    for (int i = 0; i < n; i++) tot += w[i];
    x = rng_f(r) * tot;
    for (int i = 0; i < n; i++) { x -= w[i]; if (x < 0) return i; }
    return n - 1;
}

/* ---------------------------------------------------------------- score -- */

enum { STYLE_AMBIENT, STYLE_MUSICBOX, STYLE_PULSE, STYLE_COUNT };
enum { MODE_MAJOR, MODE_DORIAN, MODE_AEOLIAN, MODE_LYDIAN, MODE_MIXOLYDIAN, MODE_COUNT };

/* Instruments (which voice of the synthesiser plays a note). */
enum {
    INST_BOX,     /* music-box tooth: modal synthesis of a clamped bar      */
    INST_GLASS,   /* soft bell with harmonic partials                       */
    INST_PLUCK,   /* Karplus-Strong plucked string                          */
    INST_PAD,     /* two detuned band-limited saws through a low-pass       */
    INST_SUB,     /* near-sine sub bass                                     */
    INST_BASS,    /* saw + square through an enveloped low-pass             */
    INST_LEAD,    /* square + saw lead with delayed vibrato                 */
    INST_EPIANO,  /* two-operator FM electric piano                         */
    INST_KICK, INST_SNARE, INST_HAT,
    INST_COUNT
};
/* Musical role of a note; used for printing, soloing and the tests. */
enum { PART_MELODY, PART_HARMONY, PART_BASS, PART_ARP, PART_DRUMS, PART_COUNT };

typedef struct {
    double beat, len;   /* position and length in quarter-note beats          */
    double t, dur;      /* the same in seconds, after the tempo map           */
    int32_t bar;        /* bar index, 0-based                                 */
    int16_t step, dsteps; /* un-humanised position/length in 16ths, for print */
    int16_t midi;       /* MIDI note number (drums: 36 kick, 38 snare, 42/46 hat) */
    uint8_t inst, part;
    float vel, pan;     /* 0..1, -1..1                                        */
} Note;

#define MAX_SECTIONS 64
typedef struct {
    char label[8];      /* "Intro", "A", "A'", "B", "Outro" ...               */
    char letter;        /* 'I', 'A', 'B', 'C', 'O'                            */
    int rep;            /* how many times this letter was heard before        */
    int is_last;        /* last body section before the outro                 */
    int first_bar, nbars;
    double t0, t1;      /* seconds                                            */
} Section;

typedef struct {
    uint64_t seed;
    int style, mode;
    int tonic_pc;       /* 0 = C ... 11 = B                                   */
    int tonic_midi;     /* MIDI number of scale degree 0                      */
    double bpm, swing;
    int beats_per_bar;
    int nbars, nbeats;
    int *chord;         /* per bar: root as a scale degree 0..6               */
    double *beat_time;  /* nbeats+1 entries: seconds at each beat boundary    */
    Section sec[MAX_SECTIONS];
    int nsec;
    Note *notes;
    int nnotes, cap;
    double end_time;    /* seconds: end of the last bar (before any tail)     */
    char motif[2][64];  /* printable rhythm of the A and B motifs             */
} Score;

extern const int SCALES[MODE_COUNT][7];
extern const char *const MODE_NAMES[MODE_COUNT];
extern const char *const STYLE_NAMES[STYLE_COUNT];
extern const char *const PART_NAMES[PART_COUNT];
extern const char *const INST_NAMES[INST_COUNT];

/* target_seconds <= 0 picks the style's default length. */
Score *compose(uint64_t seed, int style, double target_seconds);
void score_free(Score *s);
/* scale degree (0 = tonic, 7 = tonic an octave up, negatives allowed) -> MIDI */
int score_deg_to_midi(const Score *s, int deg);
/* 1 if the MIDI note's pitch class belongs to the score's scale */
int score_in_scale(const Score *s, int midi);
void score_print(const Score *s, FILE *f);
/* "F#5" etc, spelled with flats in flat keys. buf must hold 8 chars. */
void score_note_name(const Score *s, int midi, char *buf);

/* ---------------------------------------------------------------- synth -- */

typedef struct Synth Synth;
Synth *synth_new(double sample_rate, int style);
void synth_free(Synth *);
/* Tests set this to 0 to measure the pad's centre pitch; default 7 cents. */
void synth_set_pad_detune(Synth *, double cents);

/* Render one dry note. Writes at most maxn samples into L (and R when the
 * voice is stereo, signalled through *stereo). Returns the number of samples
 * written; the voice always ends at exactly zero. */
int synth_voice(const Synth *, int inst, int midi, double vel, double dur_sec,
                uint32_t note_seed, float *L, float *R, int maxn, int *stereo);
/* Longest any voice can ring after its nominal duration, in seconds. */
double synth_max_tail(void);
/* One period-accurate sample of the band-limited oscillators, for the alias
 * test: fills out[n] with a saw (shape 0) or square (shape 1) at freq. */
void synth_osc_test(const Synth *, int shape, double freq, float *out, int n);

/* ------------------------------------------------------------------- fx -- */

typedef struct Reverb Reverb;
Reverb *reverb_new(double fs, double rt60, double size, double damp_hz);
void reverb_free(Reverb *);
/* in-place safe when in == out is NOT required; wet is written, not added */
void reverb_process(Reverb *, const float *inL, const float *inR, float *wetL, float *wetR, int n);

void pingpong_process(double fs, double delay_sec, double feedback,
                      const float *inL, const float *inR, float *outL, float *outR, int n);
void dc_block(float *x, int n, double fs);
/* Look-ahead limiter: after this |L|,|R| <= ceiling for every sample, by
 * construction. Returns the largest gain reduction in dB (>= 0) and writes
 * the fraction of samples that were turned down to *frac. */
double limiter(float *L, float *R, int n, double fs, double ceiling, double *frac);

/* --------------------------------------------------------------- render -- */

typedef struct {
    int rate;            /* samples per second                                */
    unsigned part_mask;  /* bit per PART_*; 0 means everything                */
    int raw;             /* skip normalisation and limiter (analysis only)    */
} RenderOpts;

typedef struct {
    float *L, *R;
    int n, rate;
    double preroll;      /* seconds of silence before beat 0                  */
    double raw_rms_db;   /* body RMS before normalisation                     */
    double gain_db;      /* normalisation gain applied                        */
    double rms_db, peak_db, dc;
    double lim_max_db, lim_frac;
    long voices;
} Audio;

Audio *render(const Score *s, const RenderOpts *o);
void audio_free(Audio *a);

/* ------------------------------------------------------------------ wav -- */

/* bits = 16 (TPDF-dithered PCM) or 32 (IEEE float). Returns 0 on success. */
int wav_write(const char *path, const float *L, const float *R, int n, int rate, int bits);

/* ------------------------------------------------------------------ fft -- */

/* In-place complex FFT, n a power of two. inverse != 0 gives the unscaled
 * inverse (divide by n yourself). */
void fft(double *re, double *im, int n, int inverse);

#endif
