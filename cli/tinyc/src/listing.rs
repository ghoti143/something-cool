//! The `--dump` listing: every byte of the executable, with the instruction
//! it encodes and the source line it was generated for.

use crate::elf::{BASE, EHDR_SIZE, PHDR_SIZE};
use crate::x64::{Asm, Listing, Mark};
use crate::PRELUDE;
use std::fmt::Write;

pub fn render(
    asm: &Asm,
    list: &Listing,
    src: &str,
    header_size: usize,
    data_start: u32,
    bss_size: u64,
    entry: u32,
) -> String {
    let code = &asm.code;
    let base = BASE + header_size as u64;
    let user_lines: Vec<&str> = src.lines().collect();
    let prelude_lines: Vec<&str> = PRELUDE.lines().collect();
    let mut out = String::new();

    let total = header_size + code.len();
    let _ = writeln!(
        out,
        "; {} bytes = {} headers + {} code + {} data",
        total,
        header_size,
        data_start,
        code.len() - data_start as usize
    );
    let _ = writeln!(out, "; entry point 0x{:x}", base + entry as u64);
    let _ = writeln!(out);
    let _ = writeln!(out, "{:08x}  ELF header ({} bytes)", BASE, EHDR_SIZE);
    let mut at = BASE + EHDR_SIZE as u64;
    let _ = writeln!(out, "{:08x}  program header: LOAD r-x, the whole file at 0x{:x} ({} bytes)", at, BASE, PHDR_SIZE);
    at += PHDR_SIZE as u64;
    if bss_size > 0 {
        let _ = writeln!(
            out,
            "{:08x}  program header: LOAD rw-, {} bytes of zeroed memory at 0x{:x} ({} bytes)",
            at,
            bss_size,
            crate::codegen::BSS,
            PHDR_SIZE
        );
        at += PHDR_SIZE as u64;
    }
    let _ = writeln!(out, "{:08x}  program header: GNU_STACK rw-, stack is not executable ({} bytes)", at, PHDR_SIZE);

    // Instructions and marks are both sorted by offset; merge them.
    let mut m = 0;
    let mut last_line = (0u32, false);
    for (i, (off, text, label)) in list.ins.iter().enumerate() {
        while m < list.marks.len() && list.marks[m].0 <= *off {
            match &list.marks[m].1 {
                Mark::Name(name) => {
                    let _ = writeln!(out, "\n{}:", name);
                    last_line = (0, false);
                }
                Mark::Line(line, prelude) => {
                    // The same line is often marked twice in a row (an `if`
                    // and the statement inside it); show it once.
                    if last_line != (*line, *prelude) {
                        let lines = if *prelude { &prelude_lines } else { &user_lines };
                        let text = lines.get(*line as usize - 1).map_or("", |s| s.trim());
                        let tag = if *prelude { " (prelude)" } else { "" };
                        let _ = writeln!(out, "  ; {:>4} | {}{}", line, text, tag);
                    }
                    last_line = (*line, *prelude);
                }
            }
            m += 1;
        }
        let end = match list.ins.get(i + 1) {
            Some(next) => next.0.min(data_start),
            None => data_start,
        } as usize;
        // Instructions are followed by trap stubs etc., never by a gap, but
        // clamp anyway so a bookkeeping slip cannot panic the dump.
        let end = end.max(*off as usize).min(code.len());
        if end == *off as usize {
            continue; // a jump that relaxation removed entirely
        }
        let bytes: Vec<String> = code[*off as usize..end].iter().map(|b| format!("{:02x}", b)).collect();
        let text = match label {
            Some(l) => {
                let target = match list.names.get(l) {
                    Some(n) => n.clone(),
                    None => format!("0x{:x}", base + asm.offset_of(*l) as u64),
                };
                text.replace('@', &target)
            }
            None => text.clone(),
        };
        let _ = writeln!(out, "  {:08x}  {:<30}  {}", base + *off as u64, bytes.join(" "), text);
    }

    if (data_start as usize) < code.len() {
        let _ = writeln!(out, "\nstring data:");
        for (n, chunk) in code[data_start as usize..].chunks(16).enumerate() {
            let hex: Vec<String> = chunk.iter().map(|b| format!("{:02x}", b)).collect();
            let ascii: String = chunk
                .iter()
                .map(|&b| if (0x20..0x7F).contains(&b) { b as char } else { '.' })
                .collect();
            let _ = writeln!(
                out,
                "  {:08x}  {:<47}  |{}|",
                base + data_start as u64 + 16 * n as u64,
                hex.join(" "),
                ascii
            );
        }
    }
    out
}
