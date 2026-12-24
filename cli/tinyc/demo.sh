#!/bin/sh
# Compile every example, show how small and how quickly, then run a few.
set -e
cd "$(dirname "$0")"
MOTE=target/release/mote
mkdir -p build

bold() { printf '\n\033[1m%s\033[0m\n' "$1"; }

bold "1. Compiling the examples (source -> static ELF executable, no assembler or linker)"
printf '   %-16s %6s %10s %14s\n' program lines "ELF bytes" "compile time"
for src in examples/*.mote; do
    name=$(basename "$src" .mote)
    # --time prints a "total <n> <unit>" line on stderr; take the best of 5 runs.
    best=$(for i in 1 2 3 4 5; do "$MOTE" --time "$src" -o "build/$name" 2>&1 | awk '/^  total/ {u=$3; v=$2; if (u=="ms") v*=1000; print v}'; done | sort -n | head -1)
    printf '   %-16s %6d %10d %11.0f us\n' "$name" "$(wc -l < "$src")" "$(wc -c < "build/$name")" "$best"
done

bold "2. hello: the whole program is one line"
grep -v '^#' examples/hello.mote
./build/hello

bold "3. hello_syscall: all $(wc -c < build/hello_syscall) bytes, explained (mote --dump)"
"$MOTE" --dump examples/hello_syscall.mote

bold "4. fib: recursion (7 million calls)"
./build/fib

bold "5. primes: a sieve over two million bytes"
./build/primes

bold "6. queens: backtracking with bit masks"
./build/queens

bold "7. sort: quicksort on 300,000 numbers"
./build/sort

bold "8. maze: carved by depth-first search, solved by breadth-first search (seed 7)"
./build/maze 7 38 9

bold "9. mandelbrot: 64-bit floats, 4 samples per pixel, 24-bit colour"
./build/mandelbrot 78 20
echo
./build/mandelbrot 78 20 1

if [ -t 1 ]; then
    bold "10. ripples: three seconds of animation"
    sleep 1
    ./build/ripples 90 1 78 22
else
    bold "10. ripples: an animation (one frame shown, because this is not a terminal)"
    ./build/ripples 1 1 78 20 | sed 's/\x1b\[2J//; s/\x1b\[H//; s/\x1b\[?25[lh]//g'
fi

bold "11. An error message"
printf 'let total = 10\nfor i in 0..5 {\n    totl += i\n}\n' > build/typo.mote
"$MOTE" build/typo.mote -o build/typo || true

bold "12. Compiler speed on a big generated program"
"$MOTE" bench/gen.mote -o build/gen
./build/gen 5000 > build/big.mote
for i in 1 2 3 4 5; do "$MOTE" --time build/big.mote -o build/big 2>&1 | grep '^  total'; done | sort -n -k2 | head -1
printf '   (%s lines -> %s bytes of executable; it runs: ' "$(wc -l < build/big.mote)" "$(wc -c < build/big)"
./build/big | tr -d '\n'
echo ")"
