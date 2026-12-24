//! mote-emu PROGRAM [ARGS...]: run an executable written by Mote.
use mote_emu::{End, Machine};
use std::io::{stderr, stdout, BufWriter, Write};

fn main() {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let stats = args.first().map_or(false, |a| a == "--stats");
    if stats {
        args.remove(0);
    }
    if args.is_empty() || args[0] == "-h" || args[0] == "--help" {
        eprintln!("usage: mote-emu [--stats] PROGRAM [ARGS...]\nRuns a static x86-64 Linux executable written by Mote, by emulation.");
        std::process::exit(2);
    }
    let elf = std::fs::read(&args[0]).unwrap_or_else(|e| fail(&format!("cannot read {}: {}", args[0], e)));
    let argv: Vec<Vec<u8>> = args.iter().map(|a| a.clone().into_bytes()).collect();
    let mut m = Machine::new(&elf, &argv).unwrap_or_else(|e| fail(&format!("{}: {}", args[0], e)));
    let t = std::time::Instant::now();
    let end = m.run(&mut BufWriter::with_capacity(1 << 16, stdout().lock()), &mut stderr(), u64::MAX);
    let _ = stdout().flush();
    if stats {
        let s = t.elapsed().as_secs_f64();
        eprintln!("{} instructions in {:.3} s, {:.0} million a second", m.executed, s, m.executed as f64 / s / 1e6);
    }
    std::process::exit(match end {
        End::Exit(c) => c,
        End::Signal(name, why) => {
            eprintln!("killed by {}: {}", name, why);
            if name == "SIGFPE" { 136 } else { 139 }
        }
        End::Unsupported(why) => fail(&why),
        End::Budget => unreachable!("no budget was set"),
    })
}

fn fail(why: &str) -> ! {
    eprintln!("mote-emu: {}", why);
    std::process::exit(125)
}
