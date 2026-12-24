# Mote: a tiny compiler that writes Linux executables by itself

Mote is a small programming language and a compiler for it, written in Rust
with no libraries beyond the standard one. The compiler turns a source file
straight into x86-64 machine code and writes a runnable Linux program byte by
byte. It uses no assembler, no linker, no C library and no LLVM. "Hello, world"
comes out as a 413-byte file, and the colour Mandelbrot picture below comes
from a 5,686-byte program that compiled in about a third of a millisecond.

![Left: Mote source code for a Mandelbrot renderer. Right: the colour picture its 5,686-byte executable printed in a terminal. Below: measured size and compile time.](docs/hero.jpg)

**[Try it in your browser](https://ghoti143.github.io/something-cool/cli/tinyc/web/index.html)**, with nothing to install. The page has the compiler as WebAssembly, unchanged. The x86-64 programs it writes are run by the small
emulator in `emu/`, which `make test` compares with the real processor.

Everything in that picture is real: the source is an excerpt of
`examples/mandelbrot.mote`, the image is what the compiled program printed
(rendered from its ANSI colour codes by `docs/ansi2png.py`), the hex bytes are
the start of the executable, and the numbers were measured when the picture
was made (`make hero`).

More output from the examples (two Mandelbrot zooms, a solved maze, one frame
of the animated ripples):

![Four terminal pictures: two Mandelbrot zooms in gold and blue, a maze with its solution path, and a blue-white wave interference pattern.](docs/examples.png)

## Run it

You need **Linux on x86-64**, **Rust** with cargo (tested with 1.97; older
versions were not tried) and **make**. Nothing else. The compiled programs themselves need nothing
at all: they are static executables that talk to the kernel directly.

```sh
make demo        # build the compiler, compile and run the examples (about 2 s after the build)
make test        # unit tests + end-to-end tests (about 1 s after the build)
make bench       # compile a generated 240,003-line program and report the speed
```

Use the compiler directly:

```sh
make build
./target/release/mote examples/hello.mote          # writes ./hello
./hello
./target/release/mote --run examples/maze.mote -- 7 30 12     # compile and run, with arguments
./target/release/mote --dump examples/hello_syscall.mote      # show every byte of machine code
./target/release/mote --time examples/mandelbrot.mote         # show where the time went
```

For the best view of the animated example, run it in a real terminal with
24-bit colour: `./target/release/mote --run examples/ripples.mote`.

### Options

| Option | Meaning |
| --- | --- |
| `-o <path>` | Where to write the executable. Default: the source name without `.mote`, in the current directory. |
| `-r`, `--run` | Compile to a temporary file, run it, delete it. Anything after `--` is passed to the program. |
| `-d`, `--dump` | Print the generated machine code: address, bytes, instruction, grouped under the source line that produced them. Writes no file unless `-o` is given. |
| `-t`, `--time` | Print how long each phase took and the lines-per-second rate. |
| `--unchecked` | Leave out the array-bounds and division-by-zero checks. |
| `--heap-mb N` | Memory available to the program for arrays, in MiB. Default 64, maximum 1024. |
| `-h`, `--help` / `-V`, `--version` | Help and version. |

The compiler exits with status 1 for an error in the program and 2 for a wrong
command line.

### Optional extras

| Command | Needs | What it does |
| --- | --- | --- |
| `make hero` | python3 with Pillow, fontconfig (`fc-match`) | Rebuilds `docs/hero.jpg` and `docs/examples.png` from real program output. |
| `make check-objdump` | python3, binutils (`objdump`) | Checks every instruction the compiler emits against an independent disassembler. |

## The language

```
# Comments start with a hash.
fn gcd(a, b) {                  # parameters are integers unless annotated
    while b != 0 {
        let t = a % b
        a = b
        b = t
    }
    return a
}

fn hypot(x: float, y: float) -> float {
    return sqrt(x * x + y * y)
}

let primes = [2, 3, 5, 7]       # an array of integers
let total = 0
for i in 0..len(primes) {       # 0, 1, 2, 3 (the end is not included)
    total += primes[i]
}
println("sum ", total, ", gcd ", gcd(84, 36), ", hypot ", hypot(3, 4))
```

- **Types**: `int` (64-bit signed), `float` (64-bit), `str` (text literals),
  `[int]` and `[float]` arrays, and `bytes` (an array of bytes). Types are
  checked at compile time; a variable's type comes from its first value. An
  `int` is converted to `float` automatically where a float is expected; the
  other direction needs `int(x)`.
- **Statements**: `let`, assignment and `+= -= *= /= %=`, `if` / `else if` /
  `else`, `while`, `for i in a..b`, `break`, `continue`, `return`. No
  semicolons are needed.
- **Operators**: `+ - * / %`, `& | ^ ~ << >>`, comparisons, and `and`, `or`,
  `not` (which stop early, like `&&` and `||` in C).
- **Program shape**: statements outside functions run first, top to bottom,
  and their `let`s are global variables. If there is a `fn main()`, it is
  called afterwards and its result becomes the exit status.
- **Built in**: `print`, `println` (any number of values), `putc`, `flush`,
  `exit`, `array(n)`, `floats(n)`, `bytes(n)`, `len`, `int`, `float`, `sqrt`,
  `float_bits`, `bits_float`, `argc`, `arg(i)`, `sleep_ms`, `clock_ns`, and
  `syscall(number, ...)` for a raw Linux system call with up to six arguments.
- **Small library written in Mote itself** (`src/prelude.mote`): `abs`, `min`,
  `max`, `parse_int`, `print_pad`, `seed`, `rand`, `frand`, `clock_ms`,
  `fabs`, `fmin`, `fmax`, `floor`, `sin`, `cos`, `ln`, `exp`, `pow`,
  `print_fixed`. Only the functions a program uses end up in its executable.

Errors point at the problem:

```
error: unknown function `sqare`
 --> test/errors/unknown_function.mote:2:9
  |
2 | println(sqare(3))
  |         ^^^^^
  = help: did you mean `square`?
```

Mistakes that can only be seen while the program runs (an index outside an
array, division by zero, running out of memory) stop the program with a
message such as `runtime error: index out of range at line 4` and exit
status 1.

### Examples

| File | What it shows | Executable size |
| --- | --- | --- |
| `examples/hello.mote` | One line | 413 bytes |
| `examples/hello_syscall.mote` | Hello with a raw `write` system call and no runtime | 224 bytes |
| `examples/fizzbuzz.mote` | Loops and conditions | 668 bytes |
| `examples/fib.mote` | Recursion | 699 bytes |
| `examples/primes.mote` | Sieve over two million bytes | 1,244 bytes |
| `examples/queens.mote` | N-queens with bit masks, draws one solution | 1,612 bytes |
| `examples/sort.mote` | Quicksort of 300,000 random numbers | 2,504 bytes |
| `examples/maze.mote` | Carves a random maze and solves it. `maze [seed] [width] [height]` | 4,392 bytes |
| `examples/mandelbrot.mote` | 24-bit colour Mandelbrot. `mandelbrot [columns] [rows] [view 0-3]` | 5,686 bytes |
| `examples/ripples.mote` | Animated wave pattern. `ripples [frames] [seed] [columns] [rows]` | 6,043 bytes |

The examples that use random numbers take a seed and give the same output for
the same seed.

## How it works

The compiler is a straight pipeline. Each stage is one file in `src/`.

```
source text --lexer--> tokens --parser--> syntax tree --codegen--> machine code --elf--> executable file
                                                          |
                                                    x64 encoder
```

### 1. Lexer and parser

The lexer cuts the text into tokens (names, numbers, operators). Tokens are
not stored in a list; the parser asks for the next one when it needs it. The
parser is a hand-written recursive-descent parser: one function per kind of
statement, and "precedence climbing" for expressions so that `1 + 2 * 3`
groups correctly. It builds a syntax tree, and while doing so it folds
constant arithmetic (`60 * 60 * 24` becomes one number) and counts how many
local variables each function needs.

### 2. Code generation

The code generator walks the tree once and emits machine code as it goes.
There is no intermediate representation and no optimiser. The scheme is
deliberately simple:

- **Every expression leaves its result in the `rax` register** (or `xmm0`
  for floats). For `a + b`, the generator computes `a`; if `b` is a plain
  variable or constant it adds it directly, otherwise it pushes `a` on the
  stack, computes `b`, pops `a` back and adds.
- **Local variables live on the stack** at fixed distances below the `rbp`
  register. **Global variables** live at fixed addresses.
- **Function calls** push the arguments on the stack, `call`, and the caller
  removes them afterwards. Results come back in `rax` / `xmm0`.
- **Conditions jump directly.** `if a < b { ... }` becomes a compare and one
  conditional jump over the block, not "compute 0 or 1, then test it".
- **Type checking happens in the same walk**: each expression reports its
  type upward, and a mismatch is an error on the spot.

Here is a complete small function and what `--dump` prints for it:

```
fn area(w, h) {
    let a = w * h
    if a < 0 { return 0 }
    return a + 1
}
```

```
fn area(w: int, h: int) -> int:
  004000c6  55                              push rbp
  004000c7  48 8b ec                        mov rbp, rsp
  004000ca  48 83 ec 08                     sub rsp, 8
  ;    2 | let a = w * h
  004000ce  48 8b 45 18                     mov rax, qword [rbp+24]
  004000d2  48 0f af 45 10                  imul rax, qword [rbp+16]
  004000d7  48 89 45 f8                     mov qword [rbp-8], rax
  ;    3 | if a < 0 { return 0 }
  004000db  48 83 7d f8 00                  cmp qword [rbp-8], 0
  004000e0  7d 04                           jge 0x4000e6
  004000e2  31 c0                           xor eax, eax
  004000e4  c9                              leave
  004000e5  c3                              ret
  ;    4 | return a + 1
  004000e6  48 8b 45 f8                     mov rax, qword [rbp-8]
  004000ea  48 83 c0 01                     add rax, 1
  004000ee  c9                              leave
  004000ef  c3                              ret
```

### 3. The instruction encoder

`src/x64.rs` knows how to turn "add the 64-bit value at `[rbp-8]` to `rax`"
into bytes. An x86-64 instruction is, in order: an optional prefix byte
(`48` above means "64-bit operands"), an opcode (`8b` is "load"), a ModRM
byte that names the register and the kind of memory operand, and then an
optional displacement or constant. One generic routine builds the
prefix/ModRM/displacement part for every instruction, and picks the shortest
form (a 1-byte displacement when the offset fits, for example).

Jumps are the awkward part, because a jump's size depends on how far away its
target is, and the distance depends on the sizes of the jumps in between. The
encoder first writes every jump in its long form (5 or 6 bytes), then
repeatedly shrinks those whose target turns out to be within 127 bytes to the
2-byte form, until nothing changes. Jumps to the very next instruction are
deleted.

### 4. Writing the ELF file

ELF is the executable format Linux uses. A normal executable has many parts
(sections, symbol tables, dynamic linking information). The kernel needs very
few of them. A Mote executable is laid out like this:

```
offset  size  what
0       64    ELF header: magic bytes 7f 'E' 'L' 'F', "64-bit, little-endian, x86-64,
              executable", the address of the first instruction, where the program headers are
64      56    program header 1: "map this whole file at address 0x400000, readable + executable"
120     56    program header 2 (only if needed): "give me N bytes of zeroed, writable memory
              at address 0x10000000" (no bytes in the file)
...     56    last program header: "the stack must not be executable"
then          machine code: the program's own statements, its functions, then the runtime
then          the text of string literals and floating-point constants
```

That is the whole file. There are no section headers, no symbol table, and no
padding. When the program is started, the kernel maps the file into memory,
creates the zeroed region, and jumps to the entry address. The zeroed region
holds the global variables, a 64 KiB output buffer, and the heap that arrays
are carved from. The file does not grow with the heap, because the header just
states a size.

### 5. The runtime

There is no C library, so the few things a program needs are small
hand-written machine-code routines that the compiler appends: buffered output
(`write` system call when the buffer fills and at exit), integer-to-text
conversion, a memory allocator that just moves a pointer forward, and the
error exits. Each routine is only included if the program uses it, which is
why hello world is 413 bytes: 232 bytes of headers, 167 bytes of code and 14
bytes of text. The version that calls `write` directly needs none of the
runtime and no writable memory, and is 224 bytes.

The maths functions (`sin`, `cos`, `ln`, `exp`, `pow`) and the float printer
are written in Mote itself, in `src/prelude.mote`, and compiled along with
the program when used.

## Speed, and why

Measured on the 4-core x86-64 machine this was developed on, while it was
busy with other work (load average between 2 and 6), so treat the numbers as
conservative and noisy:

| Measurement | Result |
| --- | --- |
| Compile `hello.mote` (time inside the compiler) | 20 to 50 microseconds |
| Compile `mandelbrot.mote`, 103 lines plus the maths library | 0.32 to 0.38 ms |
| Compile a generated 240,003-line, 5.3 MB program (`make bench`) | 225 to 300 ms: 0.8 to 1.1 million lines per second, about 174 MB peak memory |
| Run `fib(38)` compiled by Mote | 0.37 s (gcc 13 `-O0`: 0.42 s; gcc `-O2`: 0.07 s) |
| Run the 2,000,000 sieve / sort 300,000 numbers | about 33 ms / 92 ms |

For scale, the same hello world built by gcc 13 on this machine is 14,472
bytes dynamically linked and stripped, or 706,576 bytes statically linked and
stripped.

Why the compiler is fast:

- **One pass, no intermediate forms.** The tree is walked once and bytes come
  out. There is no optimiser, so there is nothing to wait for.
- **No external tools.** No assembler or linker process is started. The
  output is written with a single `write`.
- **Almost no copying.** Names and strings in the tree are slices of the
  source text, and tokens are never stored.
- **Cheap memory.** The compiler runs for milliseconds, so it uses an
  allocator that hands out memory by moving a pointer and never frees. A
  profile (valgrind's callgrind) showed this cut the instruction count for a
  36,000-line program from 193 million to 149 million.
- **The library is parsed only when used.** A program that calls none of the
  library functions does not pay for reading them.

Why the generated code is not fast: see the next section.

## What is real and what is simplified

Real:

- The executables are genuine static ELF64 files produced entirely by this
  code. `readelf` and `file` accept them, and they run on the kernel with no
  loader or library.
- Every byte of machine code is produced by the encoder in `src/x64.rs`.
  `make check-objdump` compares the compiler's own listing with GNU objdump:
  13,004 instructions across 31 programs, 64 distinct mnemonics, no
  mismatches.
- Floating point is real 64-bit SSE2 arithmetic. `sin`, `cos`, `ln`, `exp`
  agree with Rust's standard library to better than 1e-13 relative error on
  the tested ranges.
- All sizes and timings in this file were measured, not estimated.

Simplified:

- **The generated code is naive.** There is no register allocation and no
  optimisation beyond constant folding, short jumps and a few direct
  operand forms. Variables are loaded from and stored to memory every time.
  The result runs at roughly the speed of unoptimised C, several times slower
  than optimised C.
- **x86-64 Linux only.** No other processor or operating system.
- **Memory is never freed.** Arrays come from a fixed-size heap (64 MiB by
  default) that only grows; a program that allocates in an endless loop stops
  with "out of memory".
- **The language is small.** No structs, no string operations beyond
  printing, indexing and `len`, no nested arrays, no closures, no modules
  (one source file per program). Indexing a `str` is not bounds-checked.
- **Integer overflow wraps silently**, and dividing the most negative integer
  by -1 crashes the program with the processor's own fault rather than a
  friendly message.
- **Float printing is basic**: at most seven significant digits or six
  decimals (or use `print_fixed(x, places)`), so a printed float does not
  always read back as the same value. Negative zero prints as `0.0`.
- **`syscall()` does not flush the output buffer first.** If you mix `print`
  with raw `write` calls, call `flush()` in between.
- **No debug information** in the executables, and no symbol names; a
  debugger sees only raw instructions.
- `ripples` hides the cursor while it runs; if you stop it with Ctrl-C the
  cursor stays hidden until you run `tput cnorm` or `reset`.

## Tests

`make test` runs `cargo test --release`: 32 unit tests and 16 end-to-end
tests, in about a second once built.

- **Unit tests** cover the lexer, parser, error rendering, ELF header fields,
  and the encoder (bytes compared with values taken from objdump, plus the
  jump-shrinking logic).
- **End-to-end tests** compile every program in `test/cases/` (20) and
  `examples/` (10), run the executable, and compare its output and exit
  status with the stored expectation. Every program in `test/errors/` (31)
  must be rejected with exactly the stored message.
- Randomly generated integer expressions and conditions are compiled, run,
  and compared with the same arithmetic done in Rust; float operations are
  compared bit for bit.
- A mutation test damages real programs 4,000 times and requires the compiler
  to answer each with an executable or an error message, never a crash.
- Other checks: the listing printed by `--dump` contains exactly the bytes in
  the file, compiling twice gives identical output, unused library code is
  left out, and hello world stays under its size limits.

To regenerate the stored expectations after an intended change:
`MOTE_BLESS=1 cargo test --release`.

## Code map

| File | Lines | What it does |
| --- | --- | --- |
| `src/main.rs` | 257 | Command line, `--run`, `--time`, the bump allocator |
| `src/lib.rs` | 109 | `compile()`: runs the stages and collects timings |
| `src/lexer.rs` | 539 | Text to tokens, escapes in strings |
| `src/parser.rs` | 816 | Tokens to syntax tree, constant folding |
| `src/ast.rs` | 162 | The syntax tree types |
| `src/codegen.rs` | 2,071 | Type checking, code generation, built-ins, the runtime routines |
| `src/x64.rs` | 1,009 | x86-64 instruction encoder, labels, jump shrinking |
| `src/elf.rs` | 150 | Writes the ELF header and program headers |
| `src/listing.rs` | 118 | The `--dump` output |
| `src/error.rs` | 197 | Error messages with line, column and caret; "did you mean" |
| `src/prelude.mote` | 275 | The library written in Mote: maths, random numbers, float printing |
| `test/e2e.rs` | | End-to-end test harness |
| `test/cases/`, `test/errors/`, `test/examples/` | | Test programs and expected results |
| `test/objdump_check.py` | | Optional cross-check against objdump |
| `bench/gen.mote` | | Generates the big program for `make bench` (written in Mote) |
| `docs/ansi2png.py`, `docs/make_hero.py` | | Turn real terminal output into the pictures above |
| `demo.sh` | | What `make demo` runs |
