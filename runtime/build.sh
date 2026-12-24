#!/bin/sh
# Rebuild every .wasm file the browser versions load, from the same sources as
# the command-line programs. The results are committed, so this is only needed
# after changing one of those programs. Run it with `make wasm`.
#
# Needs: cargo with the wasm32-wasip1 and wasm32-unknown-unknown targets
# (`rustup target add ...`), and clang with wasi-libc and compiler-rt for wasm
# (Ubuntu: wasi-libc libclang-rt-18-dev-wasm32 lld).
set -eu
cd "$(dirname "$0")/.."
# Vector instructions are safe to assume: every current browser has them.
export RUSTFLAGS="-C target-feature=+simd128 -C strip=symbols --remap-path-prefix=$PWD=. --remap-path-prefix=$HOME=~"

rust() { # project directory, target, built name, destination
  echo "$1"
  (cd "$1" && cargo build --release --quiet --target "$2")
  cp "$1/target/$2/release/$3.wasm" "$4"
}
rust cli/erosion            wasm32-wasip1          erosion         cli/erosion/web/erosion.wasm
rust cli/tinyc              wasm32-wasip1          mote            cli/tinyc/web/mote.wasm
rust cli/tinyc/emu          wasm32-wasip1          mote-emu        cli/tinyc/web/mote-emu.wasm
rust cli/hashlife/web/bridge wasm32-unknown-unknown hashlife_bridge cli/hashlife/web/hashlife.wasm

echo cli/score
clang --target=wasm32-wasi -std=c11 -O3 -msimd128 -Wl,--strip-all \
  -o cli/score/web/score.wasm cli/score/src/*.c -lm
ls -l cli/*/web/*.wasm
