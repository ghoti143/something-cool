# Modem: send any file as sound. Pure Python 3 + numpy; nothing to compile.
PY ?= python3

.PHONY: demo test info measure hero assets clean

# Send a text message and a small image through a noisy, echoey simulated
# room and show that both come back byte-exact (about 3 seconds).
demo:
	@$(PY) modem demo --dir build

# Unit and end-to-end tests (about 30 seconds). Exit status is non-zero on failure.
test:
	$(PY) -m unittest discover -s test

info:
	@$(PY) modem info

# Re-measure the published curves and limits (several minutes on 2 cores).
measure:
	$(PY) tools/measure.py

# Re-render docs/hero.jpg and docs/curves.png from docs/results.json (needs Pillow).
hero:
	$(PY) tools/hero.py

# Re-create docs/sample.png and docs/example.wav (needs Pillow).
assets:
	$(PY) tools/make_assets.py

clean:
	rm -rf build
	find . -name __pycache__ -type d -prune -exec rm -rf {} +
