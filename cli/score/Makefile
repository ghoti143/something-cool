# Score: compose and perform a piece of music from a seed. C11, libc + libm.
CC      ?= cc
CFLAGS  ?= -O2
CFLAGS  += -std=c11 -Wall -Wextra -Wno-unused-parameter
LDLIBS  := -lm
B       := build
SRC     := src/compose.c src/synth.c src/fx.c src/render.c src/wav.c src/fft.c src/print.c
OBJ     := $(SRC:src/%.c=$(B)/%.o)

.PHONY: build demo test clean hero
build: $(B)/score

$(B)/%.o: src/%.c src/score.h
	@mkdir -p $(B)
	$(CC) $(CFLAGS) -c $< -o $@

$(B)/score: $(OBJ) $(B)/main.o
	$(CC) $(CFLAGS) $^ -o $@ $(LDLIBS)

$(B)/test_score: test/test_score.c $(OBJ) src/score.h
	$(CC) $(CFLAGS) -Isrc test/test_score.c $(OBJ) -o $@ $(LDLIBS)

test: $(B)/score $(B)/test_score
	$(B)/test_score $(B)

# Three pieces, one per style, and the score of the first.
demo: $(B)/score
	@mkdir -p out
	@$(B)/score --seed 7 --style musicbox --print-score --no-audio | head -34
	@echo "  ..."
	@echo
	@$(B)/score --seed 7 --style musicbox -o out/musicbox-7.wav
	@$(B)/score --seed 11 --style ambient  -o out/ambient-11.wav
	@$(B)/score --seed 2 --style pulse    -o out/pulse-2.wav
	@echo
	@echo "Play out/*.wav with any audio player. Try: $(B)/score --seed \"your name\" --style pulse"

# Rebuild the README pictures and the audio excerpt (needs python3 + numpy + Pillow, ffmpeg).
hero: $(B)/score
	python3 tools/hero.py

clean:
	rm -rf $(B) out
