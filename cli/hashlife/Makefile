# Hashlife: Conway's Game of Life at absurd scale.  Needs only cargo (Rust).
BIN := target/release/hashlife

.PHONY: build demo test test-view clean view

build: $(BIN)

$(BIN): Cargo.toml $(wildcard src/*.rs) $(wildcard patterns/*.rle)
	cargo build --release --quiet

# Timed, non-interactive showcase (a few seconds).
demo: build
	@$(BIN) demo

# Engine vs naive stepper, known pattern facts, formats (about 10 s).
test:
	cargo test --quiet

# Optional: press keys in the viewer through a pseudo-terminal (needs python3).
test-view: build
	python3 test/pty_view.py

# Interactive explorer (needs a real terminal).
view: build
	$(BIN) view breeder

clean:
	cargo clean
	rm -rf out
