# Plotter: generative line art for pen plotters. Needs python3 with numpy and Pillow.
PY ?= python3
export PYTHONDONTWRITEBYTECODE = 1

.PHONY: demo test hero showcase clean

# All six pieces as SVG, plus a contact sheet rendered by the preview rasteriser.
demo:
	$(PY) plot.py all --outdir out --sheet out/contact.png

test:
	$(PY) -m unittest discover -s test -v

# Regenerate the committed pictures and sample plots in docs/.
hero:
	$(PY) plot.py hero -o docs/hero.jpg

showcase: hero
	$(PY) plot.py all --outdir out --sheet docs/contact.jpg
	$(PY) plot.py ridgeline --seed 1 -o docs/ridgeline.svg
	$(PY) plot.py orbs --seed 2 -o docs/orbs.svg
	$(PY) plot.py flowform --seed 2 -o docs/flowform.svg

clean:
	rm -rf out
	find . -name __pycache__ -type d -prune -exec rm -rf {} +
