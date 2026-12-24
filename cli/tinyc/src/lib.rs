//! Mote: a tiny compiler that turns a small language straight into a static
//! x86-64 Linux executable - no assembler, no linker, no libc.
//!
//! The pipeline is four short steps, one module each:
//!
//! ```text
//! source text --lexer--> tokens --parser--> syntax tree --codegen--> machine code --elf--> file
//!                                                          (uses x64, the instruction encoder)
//! ```

pub mod ast;
pub mod codegen;
pub mod elf;
pub mod error;
pub mod lexer;
pub mod listing;
pub mod parser;
pub mod x64;

pub use codegen::Options;
pub use error::Diag;
use std::time::{Duration, Instant};

/// Library functions written in Mote; see the file for what is in it.
pub const PRELUDE: &str = include_str!("prelude.mote");

pub struct Compiled {
    /// The complete executable file.
    pub elf: Vec<u8>,
    pub header_size: usize,
    pub code_size: usize,
    pub data_size: usize,
    /// Zero-filled memory requested at run time (not part of the file).
    pub bss_size: u64,
    /// Annotated machine code, when `Options::listing` was set.
    pub listing: Option<String>,
    pub stats: Stats,
}

#[derive(Default, Clone, Copy)]
pub struct Stats {
    pub lines: u32,
    pub tokens: usize,
    /// Lexing and parsing together: the parser pulls tokens as it goes.
    pub parse: Duration,
    pub codegen: Duration,
    pub elf: Duration,
    /// Lexing and parsing the built-in prelude; zero when the program uses
    /// nothing from it.
    pub prelude: Duration,
}

impl Stats {
    pub fn total(&self) -> Duration {
        self.parse + self.codegen + self.elf + self.prelude
    }
}

/// Compile a program.  On failure the diagnostic refers to `src`, unless
/// `in_prelude` is set (which would be a bug in the compiler itself).
pub fn compile(src: &str, opts: &Options) -> Result<Compiled, Diag> {
    if src.len() > u32::MAX as usize / 2 {
        return Err(Diag::new(error::Span { pos: 0, len: 1, line: 1 }, "source file is too large".into()));
    }
    let mut stats = Stats::default();

    let t = Instant::now();
    let (program, tokens) = parser::parse(src)?;
    stats.parse = t.elapsed();
    stats.tokens = tokens;
    stats.lines = src.lines().count() as u32;

    let t = Instant::now();
    let prelude = codegen::Prelude::new(PRELUDE);
    let gen = codegen::generate(&program, &prelude, *opts)?;
    stats.prelude = prelude.time.get();
    stats.codegen = t.elapsed().saturating_sub(stats.prelude);

    let t = Instant::now();
    let image = &gen.asm.code;
    let entry = gen.asm.offset_of(gen.entry);
    let elf = elf::write(image, entry, codegen::BSS as u64, gen.bss_size);
    stats.elf = t.elapsed();

    let header_size = elf::header_size(gen.bss_size);
    let listing = gen.asm.list.as_ref().map(|l| {
        listing::render(&gen.asm, l, src, header_size, gen.data_start, gen.bss_size, entry)
    });
    Ok(Compiled {
        header_size,
        code_size: gen.data_start as usize,
        data_size: image.len() - gen.data_start as usize,
        bss_size: gen.bss_size,
        elf,
        listing,
        stats,
    })
}

/// Render a diagnostic against the right source text.
pub fn render_error(d: &Diag, file: &str, src: &str, color: bool) -> String {
    if d.in_prelude {
        let mut s = d.render("<prelude>", PRELUDE, color);
        s.push_str("note: this error is inside Mote's own library, which is a compiler bug\n");
        s
    } else {
        d.render(file, src, color)
    }
}
