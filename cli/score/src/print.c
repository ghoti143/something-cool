/* print.c: the score as text, so the piece can be read without being heard. */
#include "score.h"
#include <stdlib.h>
#include <string.h>

/* Spell the seven notes of the scale the way a musician would: one of each
 * letter, in order, with whatever sharps or flats that needs. (That is why
 * B lydian has an E#, not an F.) Of the two possible names for the tonic we
 * take the one that needs fewer accidentals overall. */
typedef struct { char name[7][4]; int acc[7]; } Spelling;

static void spell(const Score *s, Spelling *out) {
    static const int nat[7] = {0, 2, 4, 5, 7, 9, 11};           /* C D E F G A B */
    int best_cost = 1000;
    for (int letter = 0; letter < 7; letter++) {
        int acc0 = ((s->tonic_pc - nat[letter] + 18) % 12) - 6;  /* accidental on the tonic */
        if (acc0 < -1 || acc0 > 1) continue;
        Spelling sp; int cost = 0;
        for (int d = 0; d < 7; d++) {
            int l = (letter + d) % 7;
            int acc = ((s->tonic_pc + SCALES[s->mode][d] - nat[l] + 18) % 12) - 6;
            sp.acc[d] = acc;
            cost += 2 * acc * acc * (abs(acc) > 1 ? 4 : 1) + (d == 0 && acc != 0);   /* ties go to a natural tonic */
            snprintf(sp.name[d], 4, "%c%s", "CDEFGAB"[l], acc == 0 ? "" : acc == 1 ? "#" : acc == -1 ? "b" : acc == 2 ? "x" : "bb");
        }
        if (cost < best_cost) { best_cost = cost; *out = sp; }
    }
}
static int degree_of(const Score *s, int pc) {
    pc = ((pc - s->tonic_pc) % 12 + 12) % 12;
    for (int d = 0; d < 7; d++) if (SCALES[s->mode][d] == pc) return d;
    return -1;
}
static const char *pc_name(const Score *s, int pc) {
    static const char *const sh[] = {"C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"};
    static Spelling sp; static const Score *cached;
    if (cached != s) { spell(s, &sp); cached = s; }
    int d = degree_of(s, pc);
    return d >= 0 ? sp.name[d] : sh[(pc % 12 + 12) % 12];
}
void score_note_name(const Score *s, int midi, char *buf) {
    /* the octave number belongs to the letter: B#4 is the key just above B4 */
    Spelling sp; spell(s, &sp);
    int d = degree_of(s, midi), acc = d >= 0 ? sp.acc[d] : 0;
    snprintf(buf, 8, "%s%d", pc_name(s, midi), ((midi - acc) / 12 - 1) % 100);
}

static void chord_name(const Score *s, int root, char *name, char *roman) {
    static const char *const up[] = {"I", "II", "III", "IV", "V", "VI", "VII"};
    static const char *const lo[] = {"i", "ii", "iii", "iv", "v", "vi", "vii"};
    const int *sc = SCALES[s->mode];
    int third = (sc[(root + 2) % 7] - sc[root] + 12) % 12, fifth = (sc[(root + 4) % 7] - sc[root] + 12) % 12;
    const char *q = fifth == 6 ? "dim" : third == 3 ? "m" : "";
    snprintf(name, 12, "%s%s", pc_name(s, s->tonic_pc + sc[root]), q);
    snprintf(roman, 8, "%s%s", third == 3 ? lo[root] : up[root], fifth == 6 ? "o" : "");
}

static const char *dur_sym(int d) {
    switch (d) {
    case 1: return "s"; case 2: return "e"; case 3: return "e."; case 4: return "q";
    case 6: return "q."; case 8: return "h"; case 12: return "h."; case 16: return "w";
    }
    return d > 16 ? "w+" : "?";
}
static void mmss(double t, char *buf) { snprintf(buf, 16, "%d:%04.1f", (int)(t / 60), t - 60 * (int)(t / 60)); }

void score_print(const Score *s, FILE *f) {
    char a[16], b[16], nm[12], ro[8];
    mmss(s->end_time, a);
    fprintf(f, "SCORE   seed %llu | %s | %s %s | %d/4 | %.0f bpm | %d bars | %s\n",
            (unsigned long long)s->seed, STYLE_NAMES[s->style], pc_name(s, s->tonic_pc), MODE_NAMES[s->mode],
            s->beats_per_bar, s->bpm, s->nbars, a);
    fprintf(f, "Scale   ");
    for (int i = 0; i < 7; i++) fprintf(f, "%s ", pc_name(s, s->tonic_pc + SCALES[s->mode][i]));
    fprintf(f, "\nForm    ");
    for (int i = 0; i < s->nsec; i++) fprintf(f, "%s(%d) ", s->sec[i].label, s->sec[i].nbars);
    fprintf(f, "\nMotifs  A [%s]   B [%s]   (x note, - held, . rest; one bar of 16ths)\n", s->motif[0], s->motif[1]);
    int cnt[PART_COUNT] = {0};
    for (int i = 0; i < s->nnotes; i++) cnt[s->notes[i].part]++;
    fprintf(f, "Notes   %d:", s->nnotes);
    for (int p = 0; p < PART_COUNT; p++) if (cnt[p]) fprintf(f, " %s %d", PART_NAMES[p], cnt[p]);
    fprintf(f, "\nLengths s 16th, e 8th, q quarter, h half, w whole; a dot adds half. Rests are not shown.\n");

    /* Notes are stored in the order they were written, bar by bar, so one
     * forward pass per part is enough. */
    for (int si = 0; si < s->nsec; si++) {
        const Section *sec = &s->sec[si];
        mmss(sec->t0, a); mmss(sec->t1, b);
        fprintf(f, "\n== %-5s bars %d-%d  %s - %s\n", sec->label, sec->first_bar + 1,
                sec->first_bar + sec->nbars, a, b);
        for (int bar = sec->first_bar; bar < sec->first_bar + sec->nbars; bar++) {
            chord_name(s, s->chord[bar], nm, ro);
            char mel[256] = "", bass[64] = "";
            int lastm = -1, laststep = -1, nb = 0;
            for (int i = 0; i < s->nnotes; i++) {
                const Note *n = &s->notes[i];
                if (n->bar != bar) continue;
                char nn[8];
                score_note_name(s, n->midi, nn);
                if (n->part == PART_MELODY && n->step != laststep && strlen(mel) < 230) {
                    /* skip octave doublings: they start with the note they double */
                    snprintf(mel + strlen(mel), 24, "%s:%s ", nn, dur_sym(n->dsteps));
                    laststep = n->step;
                } else if (n->part == PART_BASS && n->midi != lastm && nb < 5) {
                    snprintf(bass + strlen(bass), 10, "%s ", nn);
                    lastm = n->midi; nb++;
                }
            }
            fprintf(f, " %3d  %-4s %-6s| %-44s| %s\n", bar + 1, ro, nm, mel, bass);
        }
    }
}
