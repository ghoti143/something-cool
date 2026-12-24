# Mote - a tiny compiler that writes Linux executables by itself.
#
#   make build   compile the compiler (needs cargo; no crates are downloaded)
#   make demo    compile and run the example programs, show sizes and timings
#   make test    unit tests + end-to-end tests (cargo test)
#   make emu     build the x86-64 emulator that the browser version uses
#   make bench   compile a generated 240,000-line program and report the speed
#   make hero    regenerate docs/hero.jpg (needs python3 with Pillow)
#   make check-objdump   compare the encoder with GNU objdump (needs binutils, python3)
#   make clean   remove build output

MOTE := target/release/mote
SOURCES := Cargo.toml $(wildcard src/*.rs) src/prelude.mote

.PHONY: build demo test bench hero check-objdump emu clean

build: $(MOTE)

$(MOTE): $(SOURCES)
	cargo build --release --quiet

demo: build
	@./demo.sh

test: emu
	cargo test --release --quiet
	python3 test/emulator_check.py

emu:
	cargo build --release --quiet --manifest-path emu/Cargo.toml

bench: build
	@mkdir -p build
	@$(MOTE) bench/gen.mote -o build/gen
	@./build/gen 20000 > build/big.mote
	@echo "compiling build/big.mote ($$(wc -l < build/big.mote) lines, $$(wc -c < build/big.mote) bytes), best of 5:"
	@for i in 1 2 3 4 5; do $(MOTE) --time build/big.mote -o build/big 2>&1 | grep '^  total'; done | sort -n -k2 | head -1
	@echo "the result is a $$(wc -c < build/big)-byte executable; running it:"
	@./build/big

hero: build
	python3 docs/make_hero.py

check-objdump: build
	python3 test/objdump_check.py

clean:
	cargo clean --quiet
	cargo clean --quiet --manifest-path emu/Cargo.toml
	rm -rf build
