# Score

Give it a seed and it writes a piece of music: it picks a key and a tempo, composes a tune with
chords, a bass line and an ending, then plays it on instruments it synthesises itself and saves a
stereo WAV file. There are no recorded sounds and no libraries: about 2,000 lines of C that turn a
number into a few minutes of audio, in a second or two.

![Spectrogram and waveform of a music-box piece written by the program](docs/hero.jpg)

**[Listen in your browser](https://ghoti143.github.io/something-cool/cli/score/web/index.html)**, with nothing to install. The page runs this program compiled to WebAssembly, unchanged, and plays the WAV file it writes.

The picture is the actual output for `--seed 7 --style musicbox --duration 60`: pitch runs up the
page, time runs across. Each streak is one note of the music box, the faint specks high above are
the overtones of its steel teeth, and you can see the tune of section A come back in A2 and A3, and
the piece slow down into its last rolled chord.

**Listen:** [docs/musicbox-seed-3.mp3](docs/musicbox-seed-3.mp3) is a complete 42-second piece,
exactly as the program wrote it (`--seed 3 --style musicbox --duration 30`), only converted from
WAV to MP3 with ffmpeg so that it is small enough to keep here.

A plain warning: this was built and checked entirely by measurement, by tests that analyse the
audio. Nobody had listened to it when this was written. The tests can show that the notes are in
tune and in key, that nothing clips, and that the form is what the score says. They cannot show
that you will like the tunes.

## Run it

You need a C compiler and `make`. Nothing else.

```sh
make demo          # build, print a score, write three pieces into out/
make test          # about 25 seconds
build/score --seed "your name" --style pulse -o mine.wav
build/score --seed 3 --print-score --no-audio
```

Play the WAV files with any audio player.

| Option | Meaning | Default |
| --- | --- | --- |
| `-s`, `--seed N\|TEXT` | What to compose. A number, or any text (it is hashed). | `1` |
| `-S`, `--style NAME` | `musicbox`, `ambient` or `pulse` (see below). | `musicbox` |
| `-d`, `--duration SEC` | Rough length, 5 to 600 s. Sections are never cut, so it lands within a section or so. | 95 to 150 s by style |
| `-o`, `--out FILE` | Output WAV file. | `score.wav` |
| `-r`, `--rate HZ` | Sample rate, 8000 to 192000. | `48000` |
| `--float` | 32-bit float samples instead of 16-bit. | off |
| `-p`, `--print-score` | Print the score as text. | off |
| `-n`, `--no-audio` | Compose only; use with `--print-score`. | off |
| `--solo PART`, `--mute PART` | Hear one part, or leave one out: `melody`, `harmony`, `bass`, `arp`, `drums`. | all |
| `-q`, `--quiet` | No summary. | off |

The same seed, style, duration and rate always give the same file, byte for byte.

### The three styles

![The same seed in the three styles](docs/styles.jpg)

- **musicbox**: one instrument, a music box, playing tune and accompaniment, in 3/4 or 4/4. It
  slows down at the end like a spring running out.
- **ambient**: slow chords on a soft pad, a sub bass, a sparse bell melody with long echoes, and a
  harp-like figure that drifts in later.
- **pulse**: drums, a synth bass, electric-piano chords, a plucked arpeggio and a lead. It has a
  breakdown in the middle sections and ends on one last hit.

### The score

`--print-score` shows what was composed, so the piece can be read as well as heard:

```
SCORE   seed 3 | musicbox | Bb minor | 3/4 | 121 bpm | 24 bars | 0:36.8
Scale   Bb C Db Eb F Gb Ab
Form    Intro(4) A(8) A2(8) Outro(4)
Motifs  A [x-x- x-x- x-x-]   B [x--- x--- --x-]   (x note, - held, . rest; one bar of 16ths)

== A     bars 5-12  0:06.0 - 0:17.9
   5  i    Bbm   | F5:e Db5:e F5:e C5:e Eb5:e F5:e             | Bb2
   6  VI   Gb    | Gb5:e Eb5:e Gb5:e Db5:e F5:e F5:e           | Gb3
   7  iv   Ebm   | Eb5:q F5:e Ab5:e Gb5:q                      | Eb3
   8  v    Fm    | C5:e Ab4:e Ab4:h                            | F3
   9  i    Bbm   | F5:e Db5:e F5:e C5:e Eb5:e F5:e             | Bb2
  10  VI   Gb    | Gb5:e Eb5:e Gb5:e Db5:e F5:e F5:e           | Gb3
  11  v    Fm    | F5:q Gb5:e Bb5:e Ab5:q                      | F3
  12  i    Bbm   | Db5:q C5:q Bb4:q                            | Bb2
```

Each line is a bar: its chord, the melody (note, then length), and the bass.

## How it works

### The composer

Everything is written in scale degrees (the 1st, 2nd, 3rd note of the key) and only turned into
actual pitches at the end. That is why no note can be out of key, and why a tune can be moved onto
a different chord without going wrong.

1. **Key, mode, tempo, metre** come from the seed. Modes are major, minor, dorian, lydian and
   mixolydian, chosen from a list that suits the style.
2. **Form.** An intro, a row of 8-bar sections lettered A, B, C (ABA, AABA, longer rondos), and an
   outro. The last section before the outro is always A.
3. **Chords.** One progression per letter, so every A has the same harmony. Roots move by a
   weighted random walk that prefers the usual moves (up a fourth, up a fifth, down a third, by
   step). A sections stop on a tension chord in bar 4 and come home in bar 8. B and C start away
   from home and end on the tension chord, so that A's return is an arrival. The mode's one
   diminished chord is never used.
4. **Theme.** Two one-bar motifs are invented from rhythm cells and a small-step contour. Eight
   bars are built from them: motif, motif with a new ending, second motif, a half close; then the
   first two again, the second motif higher or upside down, and a full close stepping down to the
   chord's root. On each bar the motif is hung from a chord tone and its strong beats are pulled
   onto chord tones; the rest are free to be passing notes.
5. **Variation.** When a section comes back, some long notes are split into passing notes or chord
   skips, and the accompaniment changes (the music box goes from an oom-pah to running eighths; the
   pulse style adds its arpeggio).
6. **Ending.** The outro recalls the first two bars of the theme, walks down to the note above the
   tonic, and ends on the tonic over the home chord. A tempo map slows the last bars (a lot for the
   music box, slightly for ambient, not at all for pulse).

### The synthesiser

Three different ways of making a pitched sound are used:

- **Wavetable oscillators that cannot alias.** A naive sawtooth at a high note folds dozens of
  harmonics back down as out-of-tune whistles. Here saw and square waves are built once, a table
  per third of an octave, containing exactly the harmonics that fit below half the sample rate
  (assembled as a spectrum and turned into a wave with an inverse FFT). Pad, bass and lead read
  from these.
- **A plucked string by physical modelling** (Karplus-Strong): a delay line one period long, fed
  back through a gentle low-pass, started with the triangle shape of a pulled string plus a little
  noise. A delay line can only be a whole number of samples long, which would put high notes out of
  tune, so an all-pass filter adds the missing fraction of a sample, with its coefficient solved at
  the note's own frequency.
- **Modal synthesis** for the music box and the bell: a sum of decaying sine waves at the
  frequencies an object rings at. A music-box tooth is a steel bar clamped at one end, and beam
  theory puts its overtones at 6.27 and 17.55 times the fundamental, not at whole multiples. Those
  overtones die away fast; they are the "tink" at the start of each note.

There is also a two-operator FM electric piano, and a kick, snare and hi-hat made from a swept
sine and filtered noise. Envelopes are attack/decay/sustain/release; filters are state-variable
filters in the trapezoidal form, which stay stable while the cutoff moves.

### The room and the master

- **Reverb**: a feedback delay network. Eight delay lines of prime lengths feed back into each
  other through an energy-preserving (Householder) matrix. The gain in each line is set so that
  everything falls 60 dB in the chosen time; a low-pass in each loop makes the highs die sooner.
  Three all-pass filters per channel smear each note first so the tail starts dense. Left and
  right listen to different lines, which is what makes it wide.
- **Echo**: a ping-pong delay timed to the tempo; each repeat is a little darker.
- **Loudness**: the whole piece is rendered before anything is written, so its loudness is simply
  measured and set with one gain.
- **Limiter**: looks 5 ms ahead, finds the gain that would keep each sample under -1 dBFS, takes
  the minimum over the window and averages it. The average can be shown never to exceed what any
  sample needs, so the output cannot clip, and because the gain is an average it bends rather than
  chops. In music-box and ambient pieces it normally does nothing; in the pulse style it trims the
  loudest drum hits, by about 1 dB at most on under 2% of samples in the seeds tried.
- **Output**: a 20 Hz high-pass removes any DC offset, and 16-bit files get triangular dither.

### Why it is fast

Typical figures on a busy shared 4-core 2.1 GHz Xeon: a 1:40 piece renders in 1.2 to 2 s, between
50 and 80 times faster than real time. The program prints the ratio for every render. It runs on a
single thread.

- Notes are rendered one at a time, offline. A voice costs nothing when it is not sounding, and
  there is no per-sample scheduling.
- The inner loops avoid `sin()`: decaying sines are a complex number multiplied by a constant each
  sample (four of them interleaved, so the CPU can overlap them), and oscillator phases are 32-bit
  integers, so reading a table needs no float-to-integer conversion and wrapping round is free.
- Each instrument is mixed into one scratch bus, which is then folded into the dry mix and the
  reverb and echo sends in a single pass, instead of every note touching six streams of memory.
- Filters and feedback loops keep their state in double precision, so long decays never fall into
  denormal numbers, which are very slow on x86.

## What the tests check

`make test` runs 2,203 checks. The ones that stand in for listening:

| Check | Result |
| --- | --- |
| Pitch of every instrument, every semitone of its range (359 notes), measured by FFT phase | worst error 0.054 cents; limit 0.2 |
| Aliasing: energy not at a harmonic, saw and square, C4 to C9 | -79 dB or better (a naive saw: -15 dB) |
| Reverb decay time against the time asked for (1.5, 2.2, 5.5 s) | within 1% |
| Every pitched note of 120 pieces is in the scale it claims | 0 off the scale |
| Melody ends on the tonic, pieces start and end on the home chord | 120 of 120 |
| The motif returns in bar 5; a repeated section is recognisable but not a copy | all; varied in 106 of 120 |
| Rendered melody: the score's note is the strongest pitch at its own onset | 132 of 133 notes |
| Rendered bass: its strongest pitch class is the chord's root | 72 of 72 bars |
| No NaN, peak at or under -1 dBFS, no 16-bit sample on the rails | 9 pieces and the CLI output |
| DC offset | under 1e-6 of full scale |
| Loudness second by second through the body of each piece | between -28 and -14 dBFS |
| Start and end | 0.2 s of exact silence first; ends on exact zero |
| Same seed twice gives identical samples and identical files; different seeds differ | yes |
| WAV header, chunk sizes and frame counts, 16-bit and float | parsed and checked |

The pitch test measures the pad, bass, sub and electric piano from 0.7 s into the note. While an
envelope or filter sweep is still moving, the phase of the tone moves with it, and measured from
the first instant that reads as an error of one to three cents on the lowest notes.

## What is real and what is simplified

Real: the band-limited oscillators, the tuned Karplus-Strong string, the cantilever overtone
ratios, the feedback-delay-network reverb, the look-ahead limiter, the dither, the WAV writer, and
the measurements above.

Simplified or left out:

- **The music is rule-based and small.** One chord per bar, triads (plus one optional colour note
  in two styles), strictly inside one seven-note scale, no key changes, no borrowed chords, and
  minor keys use the natural minor, so there is no raised leading note. The form is always intro,
  8-bar sections, outro. It will not surprise a musician.
- **The music box is not a full model of one.** The overtone ratios are those of an ideal clamped
  bar; the decay times are estimates, not measurements of a real instrument, and the quiet octave partial is added for
  warmth and is not physics. There is no model of the box's resonance or the mechanism's noise.
- **The plucked string** has a fixed loop filter. There is no string stiffness and no body.
- **The FM piano** is the simplest possible: two operators at the same frequency. Its sidebands
  are not band-limited; at the notes it plays they are far below Nyquist, but that is not tested.
- **The drums** are textbook recipes (swept sine, filtered noise), not models of drums.
- **The limiter** limits sample values. A converter can overshoot between samples; the -1 dBFS
  ceiling is the allowance for that, and true peak is not measured.
- **Mix levels** were set by measuring each part alone, not by ear.
- **The MP3** in `docs/` was encoded by ffmpeg, which can change peaks slightly. The WAV is what
  the tests check.

## Files

| File | What it does |
| --- | --- |
| `src/score.h` | Shared types: notes, sections, the score, the public functions. The random number generator. |
| `src/compose.c` | The composer: key, form, chords, themes, variation, the three accompaniments, the tempo map. |
| `src/synth.c` | The instruments: wavetables, Karplus-Strong, modal voices, FM, drums, envelopes, filters. |
| `src/fx.c` | Reverb, ping-pong echo, DC blocker, look-ahead limiter. |
| `src/render.c` | Plays a score: mixes voices, runs the effects, sets loudness, measures the result. |
| `src/wav.c` | Writes 16-bit (dithered) and float WAV files byte by byte. |
| `src/fft.c` | A small radix-2 FFT, used to build the wavetables and by the tests. |
| `src/print.c` | The score as text, with proper note spelling for the key. |
| `src/main.c` | The command line. |
| `test/test_score.c` | The tests, in C: FFT-based pitch, aliasing and reverb measurements, composer rules, whole-piece and file checks. |
| `tools/hero.py` | Docs only: draws `docs/hero.jpg` and `docs/styles.jpg` from real renders and encodes the MP3. Needs Python with numpy and Pillow, and ffmpeg (`make hero`). |
