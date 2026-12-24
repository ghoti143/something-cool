# Runtime

What lets the programs in [`cli/`](../cli/) run in a web page. The programs are not rewritten for the browser: a page
starts the same program with the same arguments, and shows the files it writes.

| Programs | How they run |
| --- | --- |
| Erosion, Mote (Rust), Score (C) | Compiled to WebAssembly for WASI, the system interface for programs outside a browser. `wasi.js` supplies that interface: arguments, output, a clock and files kept in memory. |
| Hashlife (Rust) | The library compiled to WebAssembly, with a small bridge in `cli/hashlife/web/bridge/`, because the page needs to steer it live. |
| Modem, Plotter, Sculpt (Python) | The `.py` files as they are, in [Pyodide](https://pyodide.org): CPython and numpy compiled to WebAssembly. |
| Programs written by Mote | They are x86-64 Linux executables, so `cli/tinyc/emu/` emulates the processor and the few system calls they use. |
| Boot sectors | [v86](https://github.com/copy/v86) emulates a whole PC, down to the BIOS and the VGA card. |

Everything runs on the visitor's own machine, and nothing is sent anywhere.

## Files

- `wasi.js`: runs a WASI program. Used by the pages and, in Node, by the tests.
- `worker.js`, `python.js`: workers around `wasi.js` and Pyodide, so the page never freezes.
- `shell.js`: what a page calls: `Shell.wasi().run({ wasm, args, files, onOutput })` and `Shell.python(...)`.
- `term.js`: a terminal on a canvas, with 24-bit colour and scrollback.
- `page.css`: layout and controls. Each page sets its own colours.
- `build.sh`: rebuilds every `.wasm` from source (`make wasm`).

## Limits

- One thread. Sharing memory between threads needs server headers that GitHub Pages does not send.
- The first visit to a Python page downloads about 16 MB before compression.

See [`vendor/`](vendor/) for the third-party code and its licences.
