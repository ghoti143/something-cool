# Boot sector demos: four 512-byte programs that run on a bare PC.
#   make          assemble everything into build/
#   make test     size/signature checks, then boot each image in QEMU if present
#   make demo     build, print sizes, a hexdump, and how to run them
#   make run-NAME open NAME in a QEMU window (plasma, fire, tunnel, islands)
#   make fps      measure frames per second of each demo under QEMU (~50 s)
#   make clean

DEMOS  := plasma fire tunnel islands
BUILD  := build
NASM   ?= nasm
NASMFLAGS ?=
PYTHON ?= python3
QEMU   ?= $(shell command -v qemu-system-i386 || command -v qemu-system-x86_64)

IMAGES := $(DEMOS:%=$(BUILD)/%.img)
CODES  := $(DEMOS:%=$(BUILD)/%.code)
DUDS   := $(BUILD)/dud-hang.img $(BUILD)/dud-still.img

.PHONY: all build test demo clean images docs fps $(DEMOS:%=run-%)
all: build
build: $(IMAGES) $(CODES)

# The bootable image: code, zero padding, 55 AA. NASM itself fails the build
# if the code is longer than 510 bytes.
$(BUILD)/%.img: src/%.asm
	@mkdir -p $(@D)
	$(NASM) -f bin -Werror $(NASMFLAGS) $< -o $@

# The same program without padding or signature: its length is the code size.
$(BUILD)/%.code: src/%.asm
	@mkdir -p $(@D)
	$(NASM) -f bin -Werror $(NASMFLAGS) -DCODE_ONLY $< -o $@

# Deliberately broken boot sectors, to prove the emulator test can fail.
$(BUILD)/dud-%.img: test/%.asm
	@mkdir -p $(@D)
	$(NASM) -f bin -Werror $(NASMFLAGS) $< -o $@

test: build $(DUDS)
	$(PYTHON) test/test_images.py $(BUILD) $(DEMOS)
	$(PYTHON) test/duds.py $(BUILD)
	$(PYTHON) test/boot_test.py $(IMAGES)

demo: build
	@echo
	@echo "Four programs, each one disk sector (512 bytes) long:"
	@echo
	@$(PYTHON) tools/info.py sizes $(BUILD) $(DEMOS)
	@echo
	@echo "All of islands.img, the fullest one: world generator, 3-D renderer, palette."
	@echo
	@$(PYTHON) tools/info.py hexdump $(BUILD)/islands.img
	@echo
	@echo "Booting each one in a headless emulator and looking at the screen:"
	@$(PYTHON) test/boot_test.py --frames 2 --jobs 4 --save $(BUILD)/shots $(IMAGES)
	@if [ -n "$(QEMU)" ]; then echo "      (frames saved as 320x200 PPM pictures in $(BUILD)/shots/)"; fi
	@echo
	@echo "To watch one, run it in a QEMU window:"
	@for d in $(DEMOS); do echo "    qemu-system-i386 -drive format=raw,if=floppy,file=$(BUILD)/$$d.img"; done
	@echo "  (or: make run-plasma, run-fire, run-tunnel, run-islands)"
	@echo
	@echo "To try real hardware (untested: these were only ever run in QEMU), write"
	@echo "one to a USB stick and boot a PC from it in legacy BIOS/CSM mode:"
	@echo "    lsblk                       # find the stick, e.g. /dev/sdX; check its size"
	@echo "    sudo dd if=$(BUILD)/plasma.img of=/dev/sdX bs=512 count=1 conv=fsync"
	@echo "  WARNING: dd overwrites the first sector of whatever device you name, which"
	@echo "  holds its partition table. Everything on that device becomes unreachable."
	@echo "  Name your system disk by mistake and the computer will not boot again."
	@echo "  /dev/sdX is a placeholder: replace it, and be certain."
	@echo

$(DEMOS:%=run-%): run-%: $(BUILD)/%.img
	@if [ -z "$(QEMU)" ]; then echo "QEMU is not installed (Debian/Ubuntu: sudo apt-get install qemu-system-x86)"; exit 1; fi
	$(QEMU) -drive format=raw,if=floppy,file=$<

fps: build
	@$(PYTHON) tools/fps.py $(BUILD) src $(DEMOS)

# Maintainer targets. `images` refreshes the ready-made copies in docs/images/;
# `docs` re-captures the pictures (needs QEMU, Pillow and a monospace font).
images: build
	@mkdir -p docs/images
	cp $(IMAGES) docs/images/

docs: images
	$(PYTHON) tools/hero.py $(BUILD) docs

clean:
	rm -rf $(BUILD)
