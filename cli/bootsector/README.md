# Boot sector

Four graphics demos that each fit in the 512-byte boot sector of a PC: a liquid plasma, burning
letters, a twisting neon tunnel and a 3-D flight over islands. There is no operating system under
them. The machine's firmware loads those 512 bytes and jumps to them, and that is the whole
program: it sets up the screen, builds its own colours and animates for ever. They are written in
assembly language with a comment on nearly every line, for readers who have never seen any.

![The four demos as captured from the emulator, beside the complete hexdump of one of them](docs/hero.jpg)

**[Boot it in your browser](https://ghoti143.github.io/something-cool/cli/bootsector/web/index.html)**, with nothing to install. The page emulates a PC with [v86](https://github.com/copy/v86), boots these same 512-byte images, and lets you
edit any byte and reboot.

These have been run in the QEMU emulator only. They have not been tried on real hardware.

## Run it

Ready-made images are in `docs/images/`, so the only thing needed to watch one is QEMU
(Debian/Ubuntu: `sudo apt-get install qemu-system-x86`):

```sh
qemu-system-i386 -drive format=raw,if=floppy,file=docs/images/islands.img
```

To build them yourself you need `nasm` and `make`; the tests also need `python3` (standard library
only).

```sh
make              # assemble the four images into build/
make demo         # sizes, a hexdump, a headless boot of each, and how to run them
make test         # check every image; boot each one in QEMU if it is installed
make run-islands  # open one in a QEMU window (also run-plasma, run-fire, run-tunnel)
make fps          # measure frames per second under QEMU (about 50 s)
```

| | |
|---|---|
| `make NASMFLAGS=-DSEED=42 run-islands` | a different archipelago: any 32-bit number (default 7); run `make clean` first if `build/` already holds the default one |
| `make QEMU=/path/to/qemu ...` | use a particular QEMU binary |
| `python3 test/boot_test.py --save DIR --frames N --interval S IMAGE...` | boot images headless and keep N screen dumps, S seconds apart, as 320x200 PPM files |

### On a real PC (untested)

A boot sector is exactly what a PC's BIOS expects to find at the start of a disk, so in principle
you can write one to a USB stick and boot from it. Nobody has tried it with these. It would need a
machine that still offers legacy BIOS boot (often called CSM; UEFI-only machines cannot run them),
a 386 or later with a maths coprocessor, and a BIOS that accepts a stick with no partition table,
which some do not.

```sh
lsblk                                                   # find the stick, check its size
sudo dd if=docs/images/plasma.img of=/dev/sdX bs=512 count=1 conv=fsync
```

**`dd` overwrites the first sector of whatever device you name.** That sector holds the partition
table, so everything on the device becomes unreachable. `/dev/sdX` is a placeholder: if you put
your system disk there by mistake, the computer will not boot again. Use a stick you do not care
about and check the device name twice.

## The four demos

| Demo | What you see | Code bytes | Bytes free |
|---|---|---|---|
| `plasma` | Marbled waves of blue, orange and gold folding through each other | 175 | 335 |
| `fire` | The words "512 BYTES" burning above a bed of flames | 317 | 193 |
| `tunnel` | A flight down a rotating, twisting tube of glowing blue lines | 350 | 160 |
| `islands` | A 3-D flight over sea, beaches, forest and snow-capped peaks | 490 | 20 |

Code bytes are out of the 510 available (512 minus the two-byte signature); the rest is zero
padding. All four use VGA mode 13h: 320x200 pixels, 256 colours.

| | |
|---|---|
| ![plasma](docs/plasma.png) | ![fire](docs/fire.png) |
| ![tunnel](docs/tunnel.png) | ![islands](docs/islands.png) |

### This is all of it

The complete `islands.img`: a random-terrain generator, a lighting pass, a palette, a perspective
renderer and a camera path. Each line is 16 bytes. The picture at the top of this page takes over a
thousand times more disk space than the program that drew its contents.

```
0000  31 c0 8e d0 bc 00 70 fc fb b0 13 cd 10 b0 36 e6  |1.....p.......6.|
0010  43 b8 86 74 e6 40 88 e0 e6 40 68 00 20 0f a9 68  |C..t.@...@h. ..h|
0020  00 10 1f 1e 0f a1 66 bd 07 00 00 00 31 db 8a 47  |......f.....1..G|
0030  ff f6 c3 0f 75 19 8a 87 00 ff f6 c7 0f 75 10 66  |....u........u.f|
0040  69 ed cd 0d 01 00 66 45 66 89 e8 66 c1 e8 10 88  |i.....fEf..f....|
0050  07 43 75 da b9 60 00 0f b6 07 0f b6 57 01 01 d0  |.Cu..`......W...|
0060  8a 97 00 01 01 d0 8a 97 01 01 01 d0 40 40 c1 e8  |............@@..|
0070  02 88 07 43 75 e1 e2 df 0f b6 07 0f b6 8f 01 01  |...Cu...........|
0080  f7 d9 01 c1 c1 e1 02 83 c1 14 3c 88 73 09 89 c1  |..........<.s...|
0090  83 e9 4a d1 f9 b0 4c 2c 0c 24 e0 83 f9 0a 7d 03  |..J...L,.$....}.|
00a0  b9 0a 00 83 f9 1f 7e 03 b9 1f 00 08 c8 65 88 07  |......~......e..|
00b0  43 75 c5 16 1f ba c8 03 31 c0 ee 42 31 c9 88 cb  |Cu......1..B1...|
00c0  c0 eb 05 6b f3 03 81 c6 d2 7d 88 cd 80 e5 1f fe  |...k.....}......|
00d0  c5 bf 03 00 ac f6 e5 c1 e8 05 ee 4f 75 f6 fe c1  |...........Ou...|
00e0  75 dc db e3 f4 68 00 30 07 df 06 6c 04 d8 0e cf  |u....h.0...l....|
00f0  7d d9 fb de 0e d3 7d df 1e 02 7a de 0e d3 7d df  |}.....}...z...}.|
0100  1e 00 7a 31 ff 31 db 88 d8 d0 e8 04 28 b9 40 01  |..z1.1......(.@.|
0110  f3 aa 43 80 fb 30 72 ef c7 06 08 7a 3f 01 8b 0e  |..C..0r....z?...|
0120  08 7a 81 e9 a0 00 a1 00 7a 0f af c1 c1 f8 06 f7  |.z......z.......|
0130  d8 8b 1e 02 7a 01 d8 01 d8 a3 04 7a 6b f0 0c 69  |....z......zk..i|
0140  16 00 7a a0 00 01 d6 0f af cb c1 f9 06 a1 00 7a  |..z............z|
0150  01 c1 01 c1 89 0e 06 7a 6b f9 0c 69 d3 a0 00 29  |.......zk..i...)|
0160  d7 bd c8 00 b9 0c 00 89 fb 89 f0 88 e3 64 0f b6  |.............d..|
0170  07 3c 88 73 02 b0 88 f7 d8 05 2c 01 c1 e0 05 99  |.<.s......,.....|
0180  f7 f1 83 c0 1a 39 e8 73 1b 57 69 f8 40 01 03 3e  |.....9.s.Wi.@..>|
0190  08 7a 65 8a 17 29 c5 26 88 15 81 c7 40 01 4d 75  |.ze..).&....@.Mu|
01a0  f6 89 c5 5f 03 36 04 7a 03 3e 06 7a 41 80 f9 ff  |..._.6.z.>.zA...|
01b0  72 b5 ff 0e 08 7a 0f 89 64 ff 06 1f 68 00 a0 07  |r....z..d...h...|
01c0  31 f6 31 ff b9 80 3e f3 66 a5 16 1f e9 15 ff db  |1.1...>.f.......|
01d0  0f 49 3b 7f 00 1c 2c 3f 0a 1e 3c 3c 36 24 18 32  |.I;...,?..<<6$.2|
01e0  10 0e 26 0e 2c 24 1c 3f 3f 3f 00 00 00 00 00 00  |..&.,$.???......|
01f0  00 00 00 00 00 00 00 00 00 00 00 00 00 00 55 aa  |..............U.|
```

The run of `00` near the end is the 20 unused bytes, and the final `55 aa` is the signature that
tells the BIOS the sector is bootable.

## How it works

**Booting.** A PC's BIOS reads the first 512 bytes of the boot disk to memory address `0x7C00`,
checks that the last two are `55 AA`, and jumps there. The CPU is in 16-bit "real mode", as it was
in 1981. The demos ask the BIOS for one thing, the 320x200 graphics mode (and `fire` asks where its
character set is), then talk to the hardware directly: the screen is 64,000 bytes of memory, the
palette is two I/O ports, and the clock is a timer chip they reprogram to tick 40 or 60 times a
second.

**Plasma.** Each pixel's colour is a sum of sine waves, where every wave's position is pushed
around by the previous one. A 256-entry sine table is computed at start-up with the maths
coprocessor, because code that makes a table is smaller than the table. The palette is three more
sine waves, out of step, so it has no seam.

**Fire.** A heat simulation: each cell becomes the average of the cells below it minus a little
random cooling, so heat drifts up and dies away. Fuel is random heat in two hidden rows under the
screen, and in the shape of the letters, whose dot patterns are read out of the BIOS's own
character set rather than stored.

**Tunnel.** For each pixel, the angle around the tunnel and the depth down it (1 / distance from
the centre) never change, so they are computed once for all 64,000 pixels: a square root, a
division and an arctangent each. A frame is then two table lookups per pixel, plus time, plus a
sine-wave twist, fed into a pattern of glowing grid lines and faded with distance.

**Islands.** A 256x256 height map is filled with random blocks and blurred 96 times into hills. A
second map holds each cell's colour: the family from its height (sea, sand, grass, forest, rock,
snow) and the brightness from its slope. Each frame, a ray is walked across the map for every
screen column, and the column is filled from the bottom up wherever the ground rises above what is
already drawn. This is the "voxel landscape" method of early-1990s flight games.

### Why it is fast

The expensive mathematics happens once. Sines, square roots and arctangents go into tables at
start-up; the per-pixel loops afterwards are integer adds, table lookups and at most one multiply
or divide. Measured with `make fps` under QEMU 8.2.2's software-emulated CPU, on a busy 4-core
machine:

| Demo | As shipped | With the frame limiter removed |
|---|---|
| `plasma` | 39.9 fps | 299.9 fps |
| `fire` | 60.3 fps | 246.6 fps |
| `tunnel` | 40.0 fps | 351.3 fps |
| `islands` | 40.0 fps | 261.3 fps |

As shipped, each demo sleeps until the next timer tick (40 per second; 60 for `fire`), so it runs
at the same speed on any machine and leaves the processor idle the rest of the time. The right-hand
column is one run on one machine and will differ on yours. In the same emulator the picture
appears about half a second after power-on, the BIOS's own start-up included.

One thing learned the hard way: with the stack placed just below the code, `fire` ran at 8 frames
per second. Every subroutine call wrote a return address into the same 4 KB memory page as the
code, and the emulator has to re-check its translated code after each such write. Moving the stack
one page away took it to 60.

## What is real and what is simplified

- Real: the images are genuine boot sectors, booted by QEMU's BIOS exactly as a disk would be, and
  every picture in this README is a screen dump from that emulator. `make test` does the same and
  checks that each demo reaches 320x200 with a non-blank, changing picture. It also boots two
  deliberately broken images to prove the check can fail.
- Not tested: real hardware, other emulators, other BIOSes. A real BIOS may differ from QEMU's in
  ways these 512 bytes do not allow for.
- No vertical-sync wait. `plasma`, `fire` and `tunnel` draw straight to the screen, so a frame can
  be caught half-updated ("tearing"). `islands` draws off-screen and copies the finished frame.
- The landscape is sampled one map cell at a time with no smoothing, so nearby ground is visibly
  blocky. The camera flies a fixed circle at a fixed height above the highest possible peak; there
  is no steering and no collision.
- The fire is the traditional averaging trick, not physics. The plasma and tunnel are textbook
  demo-scene effects with original formulas and palettes.
- The clock: the demos speed up the PC's timer and never restore it, and the BIOS resets its tick
  count after about 1.57 million ticks (roughly 11 hours at 40 Hz), at which point the animation
  jumps once.
- `plasma` uses barely a third of its space. It is here as the gentlest one to read, not as a size
  record.

## Files

| File | What it is |
|---|---|
| `src/plasma.asm` | The plasma. Start here: its header explains boot sectors and how to read assembly |
| `src/fire.asm` | The fire; explains memory segments and reading the BIOS font |
| `src/tunnel.asm` | The tunnel; explains the coprocessor and precomputed geometry |
| `src/islands.asm` | The landscape: world generator and renderer |
| `test/test_images.py` | Checks sizes, signatures, that `docs/images/` and this README's hexdump and size table are current, and unit-tests the frame checks |
| `test/boot_test.py` | Boots images headless in QEMU over its control socket and judges the screen dumps |
| `test/duds.py`, `test/hang.asm`, `test/still.asm` | Two broken boot sectors that the emulator test must reject |
| `tools/info.py` | The size table and hexdump printed by `make demo` |
| `tools/fps.py` | Frame-rate measurement behind `make fps` |
| `tools/hero.py` | Re-captures the pictures in `docs/` from QEMU (maintainers only; needs Pillow) |
| `docs/images/*.img` | The four built images, 512 bytes each |
| `Makefile` | `build`, `test`, `demo`, `run-NAME`, `fps`, `clean` |
