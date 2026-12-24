/* main.c: the command line. */
#include "score.h"
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

static void usage(FILE *f) {
    fputs(
"score: compose a piece of music from a seed and write it as a WAV file\n"
"\n"
"usage: score [options]\n"
"\n"
"  -s, --seed N|TEXT      what to compose; a number or any text      [1]\n"
"  -S, --style NAME       ambient | musicbox | pulse                 [musicbox]\n"
"  -d, --duration SEC     rough length; sections are whole           [style default]\n"
"  -o, --out FILE         output WAV                                 [score.wav]\n"
"  -r, --rate HZ          sample rate, 8000..192000                  [48000]\n"
"      --float            32-bit float samples instead of 16-bit\n"
"  -p, --print-score      print the score as text\n"
"  -n, --no-audio         compose only (use with --print-score)\n"
"      --solo PART        render only melody | harmony | bass | arp | drums\n"
"      --mute PART        render everything but PART (repeatable)\n"
"  -q, --quiet            no summary\n"
"  -h, --help             this text\n"
"\n"
"The same seed, style, duration and rate always give the same file.\n", f);
}

static double now(void) {
    struct timespec ts;
    timespec_get(&ts, TIME_UTC);
    return (double)ts.tv_sec + ts.tv_nsec * 1e-9;
}

/* A seed made only of digits is that number; anything else is hashed
 * (FNV-1a), so `--seed "for Ada"` works. */
static uint64_t parse_seed(const char *t) {
    char *end;
    unsigned long long v = strtoull(t, &end, 10);
    if (*t && !*end && t[0] != '-') return v;
    uint64_t h = 1469598103934665603ULL;
    for (; *t; t++) { h ^= (unsigned char)*t; h *= 1099511628211ULL; }
    return h;
}
static int find(const char *v, const char *const *names, int n) {
    for (int i = 0; i < n; i++) if (!strcmp(v, names[i])) return i;
    return -1;
}
static void die(const char *msg, const char *arg) {
    fprintf(stderr, "score: %s%s%s\nTry `score --help`.\n", msg, arg ? ": " : "", arg ? arg : "");
    exit(2);
}

int main(int argc, char **argv) {
    uint64_t seed = 1;
    int style = STYLE_MUSICBOX, rate = 48000, bits = 16, print = 0, audio = 1, quiet = 0;
    unsigned solo = 0, mute = 0;
    double duration = 0;
    const char *out = "score.wav";

    for (int i = 1; i < argc; i++) {
        const char *a = argv[i];
#define IS(s, l) (!strcmp(a, s) || !strcmp(a, l))
#define VAL() (i + 1 < argc ? argv[++i] : (die("missing value for", a), ""))
        if (IS("-h", "--help")) { usage(stdout); return 0; }
        else if (IS("-s", "--seed")) seed = parse_seed(VAL());
        else if (IS("-S", "--style")) {
            const char *v = VAL();
            if ((style = find(v, STYLE_NAMES, STYLE_COUNT)) < 0) die("unknown style (ambient, musicbox, pulse)", v);
        } else if (IS("-d", "--duration")) {
            const char *v = VAL();
            duration = atof(v);
            if (!(duration >= 5 && duration <= 600)) die("duration must be 5..600 seconds", v);
        } else if (IS("-o", "--out")) out = VAL();
        else if (IS("-r", "--rate")) {
            const char *v = VAL();
            rate = atoi(v);
            if (rate < 8000 || rate > 192000) die("rate must be 8000..192000", v);
        } else if (!strcmp(a, "--float")) bits = 32;
        else if (IS("-p", "--print-score")) print = 1;
        else if (IS("-n", "--no-audio")) audio = 0;
        else if (!strcmp(a, "--solo") || !strcmp(a, "--mute")) {
            int is_solo = a[2] == 's';
            const char *v = VAL();
            int p = find(v, PART_NAMES, PART_COUNT);
            if (p < 0) die("unknown part (melody, harmony, bass, arp, drums)", v);
            if (is_solo) solo |= 1u << p; else mute |= 1u << p;
        } else if (IS("-q", "--quiet")) quiet = 1;
        else die("unknown option", a);
    }

    double t0 = now();
    Score *s = compose(seed, style, duration);
    double t1 = now();
    if (print) score_print(s, stdout);
    if (!audio) { score_free(s); return 0; }

    RenderOpts ro = { rate, 0, 0 };
    if (solo) ro.part_mask = solo;
    if (mute) ro.part_mask = (ro.part_mask ? ro.part_mask : (1u << PART_COUNT) - 1) & ~mute;
    if ((solo || mute) && !ro.part_mask) die("--solo/--mute leave nothing to play", NULL);
    Audio *au = render(s, &ro);
    double t2 = now();
    if (wav_write(out, au->L, au->R, au->n, au->rate, bits) != 0) {
        fprintf(stderr, "score: cannot write %s\n", out);
        audio_free(au); score_free(s);
        return 1;
    }
    double t3 = now();

    if (!quiet) {
        char key[8]; score_note_name(s, s->tonic_midi, key);
        key[strcspn(key, "0123456789-")] = 0;      /* drop the octave */
        double secs = (double)au->n / au->rate, work = (t1 - t0) + (t2 - t1);
        FILE *f = print ? stderr : stdout;      /* keep stdout clean for the score */
        fprintf(f, "%s  seed %llu  %s  %s %s, %d/4 at %.0f bpm, form ", out, (unsigned long long)seed,
                STYLE_NAMES[style], key, MODE_NAMES[s->mode], s->beats_per_bar, s->bpm);
        for (int i = 0; i < s->nsec; i++) fprintf(f, "%s%s", i ? " " : "", s->sec[i].label);
        fprintf(f, "\n  %d notes, %ld voices, %d:%04.1f of audio (%d Hz, %s)\n", s->nnotes, au->voices,
                (int)(secs / 60), secs - 60 * (int)(secs / 60), au->rate, bits == 16 ? "16-bit" : "float");
        fprintf(f, "  composed in %.2f ms, rendered in %.0f ms, written in %.0f ms: %.0fx faster than real time\n",
                (t1 - t0) * 1e3, (t2 - t1) * 1e3, (t3 - t2) * 1e3, secs / (work + (t3 - t2)));
        fprintf(f, "  peak %.2f dBFS, loudness %.1f dBFS RMS (mix gain %+.1f dB), limiter touched %.2f%% of samples (max %.1f dB)\n",
                au->peak_db, au->rms_db, au->gain_db, au->lim_frac * 100, au->lim_max_db + 0.0);
    }
    audio_free(au);
    score_free(s);
    return 0;
}
