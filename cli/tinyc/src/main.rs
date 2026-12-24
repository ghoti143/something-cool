//! The `mote` command-line tool.

use mote::{compile, render_error, Options};
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicBool, Ordering};
use std::io::{IsTerminal, Write};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
#[cfg(unix)]
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::{exit, Command};
use std::time::Duration;

/// A compiler runs for a moment and exits, so it never needs to give memory
/// back: allocation is "move a pointer forward" and freeing does nothing.
/// That makes building the syntax tree (hundreds of thousands of small
/// nodes) markedly cheaper than with a general-purpose allocator.
struct Bump {
    lock: AtomicBool,
    state: std::cell::UnsafeCell<(usize, usize)>, // (next free address, end of chunk)
}

// Safety: `state` is only touched while `lock` is held.
unsafe impl Sync for Bump {}

const CHUNK: usize = 4 << 20;

impl Bump {
    /// Carve `size` bytes out of the current chunk, fetching a new chunk from
    /// the system when it is full.  Must be called with the lock held.
    unsafe fn carve(&self, size: usize, align: usize) -> *mut u8 {
        let (next, end) = &mut *self.state.get();
        let start = (*next + align - 1) & !(align - 1);
        if *next != 0 && start + size <= *end {
            *next = start + size;
            return start as *mut u8;
        }
        let want = (size + align).max(CHUNK);
        let chunk = System.alloc(Layout::from_size_align_unchecked(want, 16)) as usize;
        if chunk == 0 {
            return std::ptr::null_mut();
        }
        let start = (chunk + align - 1) & !(align - 1);
        *next = start + size;
        *end = chunk + want;
        start as *mut u8
    }

    fn locked<T>(&self, f: impl FnOnce() -> T) -> T {
        while self.lock.swap(true, Ordering::Acquire) {
            std::hint::spin_loop();
        }
        let r = f();
        self.lock.store(false, Ordering::Release);
        r
    }
}

unsafe impl GlobalAlloc for Bump {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        self.locked(|| self.carve(layout.size(), layout.align()))
    }

    unsafe fn dealloc(&self, _ptr: *mut u8, _layout: Layout) {}

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        self.locked(|| {
            let (next, end) = &mut *self.state.get();
            let old_end = ptr as usize + layout.size();
            // The most recent allocation can simply grow in place, which is
            // the common case for a vector being appended to.
            if old_end == *next && ptr as usize + new_size <= *end {
                *next = ptr as usize + new_size;
                return ptr;
            }
            if new_size <= layout.size() {
                return ptr;
            }
            let new = self.carve(new_size, layout.align());
            if !new.is_null() {
                std::ptr::copy_nonoverlapping(ptr, new, layout.size());
            }
            new
        })
    }
}

#[global_allocator]
static ALLOCATOR: Bump = Bump { lock: AtomicBool::new(false), state: std::cell::UnsafeCell::new((0, 0)) };

const HELP: &str = "\
mote - a tiny compiler that writes Linux executables by itself

USAGE:
    mote [options] <file.mote> [-- arguments for --run]

OPTIONS:
    -o <path>        Where to write the executable (default: the source name
                     without its extension, in the current directory)
    -r, --run        Compile to a temporary file, run it, and delete it
    -d, --dump       Print every byte of the generated machine code with its
                     instruction and source line (writes no file unless -o)
    -t, --time       Print how long each phase of the compiler took
        --unchecked  Leave out array bounds and division-by-zero checks
        --heap-mb N  Heap available to the program, in MiB (default 64, max 1024)
    -h, --help       Show this help
    -V, --version    Show the version

The output is a static x86-64 ELF executable for Linux.  It needs no libc and
no dynamic loader: copy it anywhere and run it.
";

fn fail(msg: &str) -> ! {
    eprintln!("mote: {}", msg);
    eprintln!("Try `mote --help`.");
    exit(2)
}

fn fmt_dur(d: Duration) -> String {
    let us = d.as_secs_f64() * 1e6;
    if us < 1000.0 {
        format!("{:.1} us", us)
    } else {
        format!("{:.2} ms", us / 1000.0)
    }
}

fn main() {
    let mut args = std::env::args().skip(1);
    let mut input: Option<String> = None;
    let mut output: Option<String> = None;
    let (mut run, mut dump, mut time) = (false, false, false);
    let mut opts = Options::default();
    let mut rest: Vec<String> = Vec::new();

    while let Some(a) = args.next() {
        match a.as_str() {
            "-h" | "--help" => {
                print!("{}", HELP);
                return;
            }
            "-V" | "--version" => {
                println!("mote {}", env!("CARGO_PKG_VERSION"));
                return;
            }
            "-o" => output = Some(args.next().unwrap_or_else(|| fail("-o needs a path"))),
            "-r" | "--run" => run = true,
            "-d" | "--dump" => dump = true,
            "-t" | "--time" => time = true,
            "--unchecked" => opts.checks = false,
            "--heap-mb" => {
                let v = args.next().unwrap_or_else(|| fail("--heap-mb needs a number"));
                match v.parse::<u64>() {
                    Ok(n) if (1..=1024).contains(&n) => opts.heap_bytes = n << 20,
                    _ => fail("--heap-mb must be a whole number from 1 to 1024"),
                }
            }
            "--" => {
                rest.extend(args.by_ref());
            }
            s if s.starts_with('-') && s.len() > 1 => fail(&format!("unknown option `{}`", s)),
            _ => {
                if input.is_some() {
                    fail("only one source file can be compiled at a time");
                }
                input = Some(a);
            }
        }
    }
    let Some(input) = input else {
        eprint!("{}", HELP);
        exit(2);
    };
    if !rest.is_empty() && !run {
        fail("arguments after `--` are only used with --run");
    }

    let src = match std::fs::read(&input) {
        Ok(bytes) => match String::from_utf8(bytes) {
            Ok(s) => s,
            Err(_) => fail(&format!("{} is not valid UTF-8 text", input)),
        },
        Err(e) => fail(&format!("cannot read {}: {}", input, e)),
    };

    opts.listing = dump;
    let compiled = match compile(&src, &opts) {
        Ok(c) => c,
        Err(d) => {
            eprint!("{}", render_error(&d, &input, &src, std::io::stderr().is_terminal()));
            exit(1);
        }
    };

    if let Some(listing) = &compiled.listing {
        // Ignore a closed pipe (`mote --dump x | head`).
        let _ = std::io::stdout().write_all(listing.as_bytes());
    }

    if time {
        let s = &compiled.stats;
        let total = s.total();
        let own = s.parse + s.codegen + s.elf;
        eprintln!("  lex+parse {:>10}   {} tokens", fmt_dur(s.parse), s.tokens);
        eprintln!("  codegen   {:>10}   {} bytes of machine code", fmt_dur(s.codegen), compiled.code_size);
        if s.prelude > Duration::ZERO {
            eprintln!("  prelude   {:>10}   (lex + parse of the built-in library, because it is used)", fmt_dur(s.prelude));
        }
        eprintln!("  write elf {:>10}   {} bytes total", fmt_dur(s.elf), compiled.elf.len());
        eprintln!(
            "  total     {:>10}   {} lines, {:.1} million lines/second",
            fmt_dur(total),
            s.lines,
            s.lines as f64 / own.as_secs_f64().max(1e-9) / 1e6
        );
    }

    let out_path: Option<PathBuf> = if run {
        let name = format!("mote-run-{}", std::process::id());
        Some(std::env::temp_dir().join(name))
    } else if let Some(o) = output {
        Some(PathBuf::from(o))
    } else if dump {
        None
    } else {
        let stem = Path::new(&input).file_stem().unwrap_or_default();
        let p = PathBuf::from(stem);
        if p.as_os_str().is_empty() || p == Path::new(&input) {
            fail("cannot work out an output name; use -o <path>");
        }
        Some(p)
    };

    let Some(out_path) = out_path else { return };
    let write = || -> std::io::Result<()> {
        std::fs::write(&out_path, &compiled.elf)?;
        // Built for WebAssembly there is no "executable" bit to set.
        #[cfg(unix)]
        std::fs::set_permissions(&out_path, std::fs::Permissions::from_mode(0o755))?;
        Ok(())
    };
    if let Err(e) = write() {
        fail(&format!("cannot write {}: {}", out_path.display(), e));
    }

    if run {
        let status = Command::new(&out_path).args(&rest).status();
        let _ = std::fs::remove_file(&out_path);
        match status {
            Ok(s) => {
                #[cfg(unix)]
                if let Some(sig) = s.signal() {
                    eprintln!("mote: the program was killed by signal {}", sig);
                    exit(128 + sig);
                }
                exit(s.code().unwrap_or(1))
            }
            Err(e) => fail(&format!("cannot run {}: {}", out_path.display(), e)),
        }
    }
}
