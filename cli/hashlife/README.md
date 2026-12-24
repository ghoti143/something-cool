# Hashlife

Conway's Game of Life that skips through time. It implements Gosper's Hashlife algorithm in Rust
with nothing but the standard library, and uses it to jump a glider gun to generation
1,000,000,000,000,000 in about 3 milliseconds, with an exact population count. It comes with a
full-screen terminal explorer that pans and zooms from single cells out to scales where one
character covers more cells than there are atoms in a person.

![Gosper's breeder at generation 8,192, with timings for generation 10^12](docs/hero.jpg)

**[Explore it in your browser](https://ghoti143.github.io/something-cool/cli/hashlife/web/index.html)**, with nothing to install. The page drives this engine compiled to WebAssembly, through a small bridge in `web/bridge/`, with mouse
and touch controls. Generation and population counts are as exact as on the command line.

The picture is real output: the pixels were written by `hashlife render`, and the numbers were read
from `hashlife run` when the image was composed (`docs/make_hero.py` arranges them and adds a glow).

## Run it

You need Rust (`cargo` 1.73 or newer; built here with 1.97) and `make`. Nothing else is downloaded or linked.

```sh
make demo        # build, then a timed showcase (about 2 seconds)
make test        # 25 tests, about 10 seconds after compiling
make view        # the interactive explorer, on the breeder
```

Typical `make demo` output on a shared 4-core machine:

```
Gosper glider gun          gen 10^15       2.86 ms   pop 166,666,666,666,713
64 guns side by side       gen 10^30       9.24 ms   pop 10,666,666,666,666,666,666,666,666,669,632
R-pentomino                gen 1103       11.22 ms   pop 116
R-pentomino, much later    gen 10^33      23.51 ms   pop 116
Rabbits (9 cells)          gen 17331     588.85 ms   pop 1,744
Gosper's breeder           gen 10^12      10.72 ms   pop 1,302,083,334,180,208,337,404
Spacefiller                gen 4*10^9      1.10 ms   pop 4,000,000,034,000,000,200
Random soup 256x256        gen 4096         1.40 s   pop 3,519
```

The binary is `target/release/hashlife`:

```sh
hashlife run gun -g 10^15                    # advance and print statistics
hashlife run my-pattern.rle -g 2^60          # any RLE file
hashlife view breeder                        # explore interactively
hashlife view soup:128x128 --seed 7 --braille
hashlife render breeder -g 8192 -o out.png --zoom 1 --center 3150,-560
hashlife frame acorn -g 5206 --braille       # one terminal frame, no interaction
hashlife rle r-pentomino -g 1103 -o ash.rle  # save any generation as RLE
hashlife check soup:64x64 -g 777             # compare with a naive stepper, cell for cell
hashlife list                                # built-in patterns
```

### The viewer

![The viewer running the breeder in braille mode](docs/viewer.png)

| Key | Action |
| --- | --- |
| arrows or `h` `j` `k` `l` | pan (capitals pan faster) |
| `+` / `-` | zoom in / out, from 8 px per cell to 2^120 cells per pixel |
| `]` / `[` | double / halve the number of generations per step |
| space | pause or resume |
| `s` | single step |
| `f` / `a` | fit the pattern to the screen once / keep fitting |
| `b` | switch between half blocks (two coloured pixels per character) and braille (eight dots) |
| `c` | centre on the origin |
| `r` | reset to the starting pattern |
| `q` or Ctrl-C | quit |

When zoomed out, each pixel stands for a square block of cells and its colour shows how many are
alive, on a log scale: blue for a few cells, through teal and amber to near-white for a full block.

It needs a terminal with 24-bit colour and a font with braille or block characters (nearly all
modern ones). Use `--colour 256` or `--colour none` otherwise.

### Options

| Option | Meaning | Default |
| --- | --- | --- |
| `-g`, `--gens N` | generations to advance; accepts `5206`, `1_000_000`, `10^15`, `2^60`, `3*10^12`, `1e12` | 0 |
| `-o`, `--out FILE` | output for `render` (`.png` or `.ppm`) and `rle` | |
| `--seed N` | seed for `soup:` patterns; the same seed always gives the same soup | 1 |
| `--rule R` | any life-like rule without B0, e.g. `B36/S23` | the pattern's, else `B3/S23` |
| `--mem MB` | node memory at which garbage collection starts (grows if the pattern needs more) | 128 |
| `--width`, `--height` | render size in pixels | 1600 x 900 |
| `--zoom Z` | one pixel = 2^Z cells (negative zooms in), or `fit` | `fit` |
| `--center X,Y` | cell at the centre of the picture | centre of the pattern |
| `--scale N` | render: draw each pixel as an N x N block | 1 |
| `--cols`, `--rows` | size of a `frame` in characters | 100 x 32 |
| `--braille` | view/frame: braille dots instead of half blocks | off |
| `--colour MODE` | view/frame: `true`, `256` or `none` | `true` |
| `--step K` | view: start with jumps of 2^K generations | 0 |
| `--paused` | view: start paused | off |

Patterns are a built-in name, a path to an `.rle` file (Life 1.05 `.lif` also loads),
`soup:WxH[:percent]` or `guns:N`. PPM output converts with `convert out.ppm out.png` (ImageMagick)
if you ever need it; PNG is written directly.

## Built-in patterns

| Name | What it is | Fact the tests check |
| --- | --- | --- |
| `glider`, `lwss` | spaceships | displacement after 4 x 10^12 and 4,000 generations |
| `pentadecathlon` | oscillator | repeats at generations 15 and 30 and at no other up to 30 |
| `gun` | Gosper glider gun | +5 cells every 30 generations; 166,666,666,666,713 cells at 10^15 |
| `r-pentomino` | 5 cells | 116 cells from generation 1103 on |
| `acorn` | 7 cells | 633 cells from generation 5206 on |
| `diehard` | 7 cells | empty at generation 130, not at 129 |
| `rabbits` | 9 cells | 1,744 cells at generation 17331 |
| `infinite-10`, `infinite-5x5`, `infinite-1row` | smallest patterns that grow forever | linear growth; exact populations at 10^9 |
| `breeder` | Gosper's breeder, quadratic growth | exact populations at 10^6 and 10^12; x4 per doubling of time |
| `spacefiller` | fills the plane at the fastest possible speed | its closed-form population, up to t = 2^70 |
| `guns:N` | N guns firing in parallel (generated) | +5N cells every 30 generations |
| `soup:WxH[:pct]` | random soup (generated, seeded) | identical to the naive stepper |

Where the patterns come from: the small ones were typed in from memory and then checked against the
facts above. `breeder` and `spacefiller` are too big for that; their cells were taken from the
pattern collection distributed with Golly (`breeder.lif`, by Bill Gosper, re-encoded as RLE, and
`spacefiller.rle`, by Hartmut Holzwart, with its original credits kept in the file).

## How it works

**A quadtree where every distinct square exists once.** The universe is a square of side 2^n made
of four squares of side 2^(n-1), down to single cells. Before a node is created, a hash table is
searched for one with the same four children, so identical regions share one node. Empty space of
any size is one node per level. A gun's glider stream, which repeats itself exactly along its
whole length, needs a few nodes per level no matter how long it gets. That is why a pattern 2.5 x 10^14
cells across fits in 0.6 MB.

**Each node remembers its own future.** For a node of side 2^n the engine caches the centre
2^(n-1) square as it will look 2^(n-2) generations later. That future depends only on the node's
own cells, because nothing in Life travels faster than one cell per generation, so the cached
answer is right wherever and whenever the same square appears again. To compute it, the node is cut
into nine overlapping half-size squares; each is advanced (a recursive, cached call), the nine
results are regrouped into four squares, and those are advanced again. Two rounds at each level
means each level up doubles the time jump for a constant amount of new work, as long as the pattern
keeps producing squares that have been seen before. Regular patterns do; so the cost of reaching
generation N grows like log N, not N.

**Any number of generations.** A jump of 2^j generations with j smaller than a node's natural
jump uses the same nine squares but skips the second round. An arbitrary N is done as one jump per
set bit of N. Changing the jump size invalidates the caches of nodes above the smaller jump's level
only.

**Garbage collection in the middle of a step.** Chaotic patterns create millions of nodes that are
never needed again. When the limit is reached, a mark-and-sweep keeps what is reachable from the
current universe, the saved starting pattern and an explicit stack of nodes the recursion in
progress still needs. Nodes never move, so the recursion carries on with the same node numbers.

**Big numbers.** Generation counts and populations are exact arbitrary-size integers
(`src/bigint.rs`); populations below 2^126 are summed in `u128` and only larger nodes use the
big type. Cell coordinates are `i128`.

**Drawing.** At zoom 2^z one pixel is exactly one node of level z, so drawing never looks below
that level: a picture of a region 10^30 cells wide costs the same as one of 1,000 cells. PNG files
are written by a small built-in encoder (fixed-Huffman DEFLATE with LZ77 matching). The viewer
switches the terminal to raw mode by running `stty`, draws with ANSI escapes, and reads keys on a
helper thread.

### Why it is fast, and when it is not

All of the speed is the algorithm: it is single-threaded, and the per-node work is simple
(a 24-byte node, an open-addressing hash table, a 4x4 base case). On regular patterns it is
effectively instant at any generation number. On chaos it has little to reuse: a 256x256 random soup
takes about a second to reach generation 4096, and for the first few hundred generations of a soup
a plain bit-parallel stepper would beat it. Golly's Hashlife, with its 8x8 bit-packed leaves, was
2 to 3 times faster than this program on the chaotic cases tried (rabbits and a 256x256 soup).

## What is real and what is simplified

Real:

- The Hashlife algorithm in full: canonical nodes, memoised results, variable step size, mid-step
  garbage collection. Every population printed is exact.
- Results were compared with Golly 3.3's command-line `bgolly`: identical populations for all
  built-in patterns at generations up to 10^33, and identical cells (byte-identical RLE) for a
  200x150 soup at generation 5000, the breeder at 3333 and rabbits at 12345. Golly was used only
  as a reference while developing; it is not needed to build, run or test.
- The tests compare against an independent naive stepper for 84 soup/generation combinations and
  four rules, and check the pattern facts in the table above.
- RLE reading and writing, PNG output, and the terminal viewer (exercised by pressing keys through
  a pseudo-terminal: `make test-view`, needs Python 3).

Simplified or limited:

- The universe is capped at 2^126 cells across and one jump at 2^120 generations, so coordinates
  fit in `i128`. Beyond about 10^36 generations a growing pattern reports an error.
- Only two-state life-like rules without B0. No Generations, Larger-than-Life or non-totalistic
  rules, and RLE files with more than two states are read as alive/dead.
- No macrocell (`.mc`) format, so patterns too large to list cell by cell cannot be saved; `rle`
  refuses above 20 million live cells.
- The viewer redraws the whole screen each frame and checks for a resize by polling `stty size`.
  It needs a Unix-like system (Linux, macOS); it has only been run on Linux.
- Leaves are single cells and the base case is 4x4, which is simple but slower on chaotic
  patterns than a bit-packed design.

## Code

| File | Lines | What is in it |
| --- | --- | --- |
| `src/hashlife.rs` | 748 | the engine: node arena, hash table, results, stepping, GC, population, bounds |
| `src/bigint.rs` | 325 | unsigned big integers: arithmetic, parsing `10^15`-style counts, printing |
| `src/rle.rs` | 211 | RLE reader and writer, Life 1.05 reader |
| `src/patterns.rs` | 118 | built-in patterns, seeded soup and gun-row generators |
| `src/render.rs` | 183 | region to pixels at any power-of-two zoom, the colour scale |
| `src/png.rs` | 180 | PNG and PPM writers, DEFLATE, CRC-32, Adler-32 |
| `src/view.rs` | 489 | terminal frames (half block and braille), raw mode, keys, the viewer loop |
| `src/naive.rs` | 54 | reference stepper used by tests and `check` |
| `src/main.rs` | 474 | command line and the demo |
| `patterns/*.rle` | | the built-in patterns |
| `test/engine.rs` | 249 | engine against the naive stepper and known pattern facts |
| `test/formats.rs` | 311 | big integers, RLE, PNG (with its own inflate), rasters, glyphs |
| `test/pty_view.py` | 232 | optional: drives the viewer through a pseudo-terminal |
| `docs/make_hero.py` | | composes `docs/hero.jpg` from program output (needs Pillow) |
