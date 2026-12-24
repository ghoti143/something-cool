# Erosion: needs only a Rust toolchain (cargo + rustc). No crates.
BIN := target/release/erosion
SRC := $(wildcard src/*.rs) Cargo.toml

.PHONY: build demo test clean

build: $(BIN)

$(BIN): $(SRC)
	cargo build --release --quiet

# Three pictures in well under half a minute: the atlas map, the same idea
# at night seen from the air, and a before/after sheet.
demo: build
	@mkdir -p out
	./$(BIN) --seed 12 --size 1920x1080 -o out/map.png
	@echo
	./$(BIN) --seed 9 --style night --view oblique --size 1280x720 -o out/oblique-night.png
	@echo
	./$(BIN) --seed 12 --before-after --size 1600x800 -o out/before-after.png
	@echo
	@echo "Look at: out/map.png  out/oblique-night.png  out/before-after.png"

test:
	cargo test --quiet

clean:
	cargo clean --quiet
	rm -rf out
