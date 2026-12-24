# Sculpt: printable mathematical sculptures.  Needs python3 with numpy and Pillow.
PY ?= python3
OUT ?= out

.PHONY: demo test hero sample clean

# Build all six pieces, check them, write STLs and a contact sheet (about 15 s).
demo:
	$(PY) sculpt all -o $(OUT)
	@echo "Look at $(OUT)/sheet.png; the STLs next to it open in any slicer."

test:
	$(PY) -m unittest discover -s test

# Regenerate the committed pictures and the small sample STL.
hero:
	$(PY) sculpt all -o $(OUT) --hero docs/hero.jpg
	$(PY) -c "from PIL import Image; Image.open('$(OUT)/sheet.png').convert('RGB').resize((1440, 894), Image.LANCZOS).save('docs/sheet.jpg', quality=88)"
	$(PY) sculpt make mobius -p segments=200 -o docs/mobius.stl

clean:
	rm -rf $(OUT) src/sculpt/__pycache__ test/__pycache__ *.stl render.png
