# Modem

Send any file as sound. `modem send` turns bytes into a WAV you could play through a speaker;
`modem receive` turns a recording of it back into exactly the same bytes, or refuses. In between
is a real data link: a chirp to find the signal, 192 tones carrying the data in parallel (OFDM),
Reed–Solomon error correction written from scratch, and a CRC-32 that has the last word.

![Spectrogram of a transmission, received constellations, and bit-error curves](docs/hero.jpg)

**[Try it in your browser](https://ghoti143.github.io/something-cool/cli/modem/web/index.html)**, with nothing to install. The page runs this Python program under [Pyodide](https://pyodide.org) and connects it to your speaker and
microphone, so two devices with the page open can exchange a message by sound.

> **Verified against a simulator only.** The machine this was built on has no speaker or
> microphone. Every result below comes from the built-in channel simulator (`modem channel`),
> which models noise, echo, clock drift, resampling, gain changes and clipping. It has **never
> been played through real air.** Real speakers, microphones and rooms do things the simulator
> does not (see [What is real and what is simplified](#what-is-real-and-what-is-simplified)).

## Run it

Needs Python 3 and numpy (built and tested with Python 3.13 and numpy 2.5; older versions are
untested). Nothing else, nothing to build.

```sh
make demo        # text + a small image through a noisy, echoey simulated room (~2 s)
make test        # 47 tests (~15-30 s)

./modem receive docs/example.wav        # decode the committed sample recording

./modem send photo.jpg -o out.wav                     # bytes -> sound
./modem channel out.wav -o heard.wav --snr 10 --echo --drift 100ppm --offset 1.3s --rate 44100
./modem receive heard.wav -o copy.jpg                 # sound -> bytes, exit 0 only if CRC-32 passes
./modem info                                          # profiles, bands, bit rates
```

`make demo` prints, for each of the two transfers, the recovered text, SHA-256 of input and
output, the net throughput, and how many byte errors Reed–Solomon repaired:

```
Image docs/sample.png: 1871 bytes, normal profile
  heard      build/image-heard.wav  (6.84 s at 44100 Hz, decoded in 312 ms = 22x real time)
  sync       chirp match 0.91, clock drift +122 ppm (corrected)
  quality    11.2 dB signal-to-noise+distortion inside the band
  FEC        Reed-Solomon repaired 55 byte errors (55 bits) across 10 blocks; limit is 32 per block, worst block used 9
  throughput 3495 bit/s net (14968 payload bits / 4.28 s on air)
  sha256 out eef81d84d68f8111...  MATCH: byte-exact
```

`make measure` (about 3–7 minutes) re-measures everything in the tables below into
`docs/results.json`; `make hero` redraws the pictures from it (that step alone needs Pillow).

## Speed profiles

| profile | modulation | error correction | net bit rate (long file) | 1 kB takes | 10 kB takes |
|---|---|---|---|---|---|
| `robust` | BPSK, every bit on two carriers 2.2 kHz apart | RS(255,127), fixes 64 bad bytes per block | **753 bit/s** | 11.7 s | 107.5 s |
| `normal` (default) | QPSK | RS(255,191), fixes 32 | **4.53 kbit/s** | 2.8 s | 18.7 s |
| `fast` | 16-QAM | RS(255,223), fixes 16 | **10.58 kbit/s** | 1.7 s | 8.5 s |

Net bit rate means file bytes delivered per second of signal, after the cyclic prefix, pilots,
training symbols and parity are paid for. Every transmission also carries about 1 s of fixed
overhead (two chirps, four training symbols, a six-symbol header), so short messages are slower:
100 bytes take 1.2 s on `normal`, which is 673 bit/s. The `quiet` band (17.2–19.4 kHz) has half
the carriers and half these rates.

## Options

`modem send [FILE | -] -o OUT.wav`

| option | default | meaning |
|---|---|---|
| `-p, --profile` | `normal` | `robust`, `normal` or `fast` |
| `--band` | `audible` | `audible` = 1.0–5.5 kHz; `quiet` = 17.2–19.4 kHz, half speed |
| `--text "..."` | | send this text instead of a file |
| `--rate` | 48000 | WAV sample rate (≥ 12066 for audible, ≥ 42746 for quiet) |
| `--lead`, `--tail` | 0.25 s | silence before and after |
| `--level` | 0.8 | peak amplitude |

`modem receive IN.wav [-o FILE]` detects profile, band and sample rate by itself. Without `-o`
the bytes go to stdout; the report goes to stderr (`-q` silences it). Exit status 1 means nothing
was written.

`modem channel IN.wav -o OUT.wav`

| option | meaning |
|---|---|
| `--snr 10` | add white noise at this SNR in dB (wideband, see below) |
| `--echo`, `--rt60 0.3`, `--drr 10` | synthetic room: decay time in seconds, direct-to-reverberant ratio in dB |
| `--drift 100ppm` | the recorder's clock runs this much fast (negative = slow) |
| `--offset 1.3s`, `--tail 0.5s` | silence (it gets noise too) before and after |
| `--rate 44100` | record at a different sample rate |
| `--gain 0.3`, `--fade 0.7` | constant volume change; depth of a slow 0.7 Hz volume wobble |
| `--clip 0.3` | hard-clip everything above 30% of the peak |
| `--seed 1` | noise and room are deterministic for a given seed |

## Measured limits

All of this is `tools/measure.py` against the simulator: 20 transmissions per point for the
curves, 10 per cell for the tables, each with a different noise and room seed. Payloads are 250
random bytes (`robust`) or 600 (`normal`, `fast`). A cell counts as a success only if the
returned bytes equal the sent bytes.

**SNR here is wideband:** signal power divided by white-noise power over the whole 0–24 kHz of a
48 kHz recording. The signal only occupies 4.5 kHz of that, so the SNR *inside* the band is about
7 dB higher than the figure quoted.

![BER and frame success versus SNR, with and without echo](docs/curves.png)

The curves are the bit error rate before error correction (for `robust`, after its two copies are
combined); a frame whose header could not be read at all counts as BER 0.5, which is why the left
end of each curve is ragged. Curves stop where no bit errors were seen in 20 frames. The bars are
the share of frames recovered byte-exact.

| | lowest SNR with 20/20 frames, noise only | same, with the default room echo |
|---|---|---|
| `robust` | **−5 dB** (17/20 at −6, 9/20 at −7, 0 at −8) | −4 dB |
| `normal` | **+2 dB** (19/20 at +1, 2/20 at 0) | +5 dB (19/20 at +4) |
| `fast` | **+9 dB** (14/20 at +8, 0 at +7) | never: 0/20 at every SNR up to +17 |

Echo, at 25 dB SNR. Direct-to-reverberant ratio: lower means more of the sound arrives as echo.

| direct/reverb, dB | 20 | 15 | 12 | 10 | 8 | 6 | 4 | 2 | 0 | −2 | −4 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| robust | 10/10 | 10/10 | 10/10 | 10/10 | 10/10 | 10/10 | 10/10 | 10/10 | 10/10 | 9/10 | 6/10 |
| normal | 10/10 | 10/10 | 10/10 | 10/10 | 10/10 | 10/10 | 0/10 | 0/10 | 0/10 | 0/10 | 0/10 |
| fast | 10/10 | 10/10 | 10/10 | 0/10 | 0/10 | 0/10 | 0/10 | 0/10 | 0/10 | 0/10 | 0/10 |

Decay time made no difference between 0.15 s and 1.0 s at a ratio of 10 dB (`robust` and `normal`
10/10 everywhere, `fast` 0/10 everywhere).

Clock drift, at 20 dB SNR: all three profiles 10/10 from −2000 to +2000 ppm, 0/10 at ±3000 ppm.
I did not chase down why it stops there.

Clipping, at 25 dB SNR, as a fraction of the signal's peak:

| clip level | 0.7 | 0.5 | 0.3 | 0.2 | 0.1 | 0.05 | 0.02 |
|---|---|---|---|---|---|---|---|
| robust | 10/10 | 10/10 | 10/10 | 10/10 | 10/10 | 10/10 | 10/10 |
| normal | 10/10 | 10/10 | 10/10 | 10/10 | 10/10 | 10/10 | 3/10 |
| fast | 10/10 | 10/10 | 0/10 | 0/10 | 0/10 | 0/10 | 0/10 |

Recording sample rate, at 20 dB SNR: 16, 22.05, 32, 44.1 and 96 kHz all 10/10 for every profile.

**Plainly:** `fast` is for a cable or a very dry, quiet path. It does not survive the simulator's
default "mild" room at any noise level, and it does not survive clipping below half the peak.
`normal` is the one that copes with everything at once in `make demo`. `robust` keeps working
when the noise is louder than the signal and when the echo carries as much energy as the direct
sound, at one sixth of the speed.

## How it works

**The signal.** A rising chirp (0.2 s, 1.0→5.5 kHz), four training symbols, a header, the data,
and a falling chirp. Each data symbol is 53.3 ms: a 2048-point inverse FFT at 48 kHz (42.7 ms, so
carriers sit 23.44 Hz apart) preceded by a copy of its last 10.7 ms, the *cyclic prefix*. Of the
192 carriers, every eighth is a pilot with a known value; the other 168 carry data.

**Why OFDM and not FSK.** A room is an echo chamber. Send fast symbols and each one is smeared
into the next. OFDM sends slow symbols on many carriers at once; any echo shorter than the cyclic
prefix only multiplies each carrier by one complex number, which the receiver measures and
divides out. One tone at a time (FSK) in this band would manage a few hundred bit/s.

**Finding it.** The receiver correlates the recording against the chirp and normalises by local
energy, so the score (0 to 1) does not depend on volume. It then steps back from the strongest
arrival to the earliest strong one, because in a room the loudest copy may be a reflection.

**Reading the header.** The four training symbols give a first estimate of the channel on every
carrier. The 12-byte header (profile, band, length, CRC-32 of the payload, CRC-16 of itself) is
RS(21,12)-coded and each bit is sent six times on carriers spread across the band; the copies are
added before deciding. Once decoded, the header symbols are known exactly, so they are replayed
as six more training symbols.

**Clock drift.** Two sound cards never agree on what a second is. The falling chirp at the end
should arrive a known number of samples after the rising one; the difference is the drift. A
stretched chirp also correlates slightly early or late (a sweep cannot tell a pitch change from a
time shift), in opposite directions for the two chirps, and that known bias is subtracted. The
recording is then resampled to cancel the drift and decoding starts again. In my runs the
estimate was within 1 ppm on transmissions of tens of seconds and within about 10 ppm on ones
of a second or two; tracking absorbs the rest.

**Tracking.** Whatever drift is left shows up as a phase slope across the carriers that grows
from symbol to symbol. For each symbol the pilots give a first estimate of the slope and of the
overall gain and phase; the symbol is equalised and decided; then the decisions on all 192
carriers are used as if they were pilots to refine both. The channel estimate is nudged toward
each new observation, and the FFT window slides in whole samples to follow the drift. A fully
known training symbol recurs every 24 data symbols.

**Error correction.** Reed–Solomon over GF(256) with field polynomial 0x11D, written here:
systematic encoding, syndromes, Berlekamp–Massey, Chien search, Forney's formula, plus erasure
decoding. If a block fails plain decoding, the bytes whose decisions were closest to a decision
boundary (or sat on weak carriers) are declared erasures and it is tried again; the gain is small (in
A/B runs right at the edge it rescued some frames, e.g. `robust` at −7 dB: 5 of 8 instead of 1 of
8), well under 1 dB. The encoder reproduces the published QR-code test vector.

**Interleaving, twice.** Bytes are sent column-wise across codewords, so a click that destroys
one symbol costs each codeword a few bytes instead of costing one codeword everything. And each
symbol rotates the bit-to-carrier assignment by 61 places, because otherwise a given codeword
would keep landing on the same few carriers, and a spectral null there would sink it. I found
that the hard way: before the rotation, frames failed at a 1.7% bit error rate that the code
should have shrugged off.

**Scrambling.** Everything is XORed with a fixed pseudo-random sequence. A file of zeros would
otherwise put the same phase on every carrier and produce one enormous spike.

**Refusing.** A block Reed–Solomon cannot fix is reported, not guessed at. Bytes are returned
only if the CRC-32 of the whole payload matches the header.

### Why it is fast

Encoding runs at roughly 300–500× real time and decoding at about 66× for a 48 kHz recording (a
39 s `fast` transmission of 50 kB: 0.11 s to encode, 0.59 s to decode on this machine). A
44.1 kHz recording with 150 ppm drift needs two resampling passes and decodes at about 20× real
time. It is all numpy: Reed–Solomon encodes every codeword in parallel (the Python loop runs over
the 255 byte positions, not over the data) and computes all syndromes in one table lookup;
Berlekamp–Massey runs only for blocks that actually have errors. Chirp search is FFT correlation
in overlapping 64k blocks, linear in the recording length. The resampler does two table lookups
and one dot product per chunk rather than looping over filter taps. The remaining Python loop is
one iteration per OFDM symbol, 19 per second of audio.

## What is real and what is simplified

Real, and tested:

- GF(256) arithmetic (field axioms checked exhaustively), Reed–Solomon with errors and erasures
  (corrects up to the design limit, reports failure beyond it, shortened codes), CRC-32 and
  CRC-16 against published check values and zlib.
- OFDM modulation and demodulation, chirp sync, pilot and decision-directed tracking, drift
  estimation and correction, arbitrary-ratio windowed-sinc resampling (−99 dB round-trip error
  on a test tone).
- Byte-exact round trips of empty, 1-byte, all-zero, all-0xFF, all-256-values and random
  payloads on every profile, clean and through each impairment at stated levels.

Simplified, missing, or unknown:

- **No real acoustics.** The simulated speaker and microphone are perfectly flat from 0 to
  24 kHz. Real ones are not, especially small ones, and especially near 18 kHz, so the `quiet`
  band is the least trustworthy claim here.
- The room is direct sound + six random early reflections + exponentially decaying noise. It is
  not a model of any real room, and it does not change during a transmission: nothing moves.
- Noise is white and Gaussian. Real rooms have speech, music, hum and keyboard clicks.
- The only nonlinearity is hard clipping. Real small speakers distort in other ways.
- No automatic gain control, noise suppression, echo cancellation or lossy codec in the path.
  Laptop and phone voice pipelines apply all of these and may well wreck an OFDM signal; a WAV
  from a plain recorder is what the receiver expects.
- Decisions are hard (plus the erasure retry). A soft-decision code such as LDPC would work a
  few dB lower.
- One transmission per recording. The whole WAV is read into memory; there is no live audio
  input or output.
- If the first seconds of a recording are missing, the chirp is gone and nothing is decoded.

## Files

| file | what it is |
|---|---|
| `modem` | launcher script |
| `src/modem/params.py` | every number that defines the signal: bands, profiles, chirp, pilot and scrambler sequences |
| `src/modem/gf256.py` | GF(256) tables and the Reed–Solomon codec (encode, Berlekamp–Massey, Chien, Forney, erasures) |
| `src/modem/crc.py` | CRC-32 and CRC-16 |
| `src/modem/frame.py` | header, block layout, interleaving, scrambling |
| `src/modem/tx.py` | constellation mapping, OFDM symbols, the transmitter |
| `src/modem/rx.py` | chirp search, demodulator with tracking, drift correction, the receiver |
| `src/modem/channel.py` | the channel simulator and synthetic room |
| `src/modem/resample.py` | arbitrary-ratio windowed-sinc resampler |
| `src/modem/wavio.py` | WAV reader (PCM 8/16/24/32, float, stereo) and 16-bit writer |
| `src/modem/cli.py`, `demo.py` | command line and `make demo` |
| `test/test_codes.py` | field, Reed–Solomon and CRC tests |
| `test/test_link.py` | round trips, impairments, sync accuracy, determinism, failure behaviour, CLI |
| `tools/measure.py` | produces `docs/results.json` (the curves and tables above) |
| `tools/hero.py` | renders `docs/hero.jpg` and `docs/curves.png` from real signals and `results.json` |
| `tools/make_assets.py` | regenerates `docs/sample.png` and `docs/example.wav` |
| `docs/example.wav` | 2.9 s, 22.05 kHz: a short text through the simulator (echo, 12 dB SNR, +60 ppm) |
