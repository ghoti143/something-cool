//! End-to-end tests: compile real programs, run the executables, and compare
//! what they print and how they exit.
//!
//! * `test/cases/NAME.mote` is compiled and run; its stdout must equal
//!   `NAME.out`.  Optional files: `NAME.code` (expected exit status, default
//!   0), `NAME.err` (expected stderr), `NAME.args` (one argument per line).
//! * `test/errors/NAME.mote` must fail to compile with exactly the message
//!   in `NAME.err`.
//! * every program in `examples/` is run against `test/examples/NAME.out`.
//!
//! Run with `MOTE_BLESS=1` to (re)write the expected files from the current
//! behaviour - then read the diff before committing it.

use mote::{compile, render_error, Options};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};

fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

fn bless() -> bool {
    std::env::var_os("MOTE_BLESS").is_some()
}

struct Run {
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    code: i32,
}

/// Write an executable to a unique temporary path, run it, delete it.
fn run_elf(elf: &[u8], args: &[String]) -> Run {
    static N: AtomicUsize = AtomicUsize::new(0);
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"));
    let path = dir.join(format!("mote-test-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
    std::fs::write(&path, elf).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    // Another test thread may fork while our file is still open for writing
    // in its copy of the file table, which makes exec fail with ETXTBSY for
    // a moment; retry briefly.
    let mut tries = 0;
    let out = loop {
        match Command::new(&path).args(args).stdin(Stdio::null()).output() {
            Ok(o) => break o,
            Err(e) if e.raw_os_error() == Some(26) && tries < 200 => {
                tries += 1;
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            Err(e) => panic!("cannot run {}: {}", path.display(), e),
        }
    };
    let _ = std::fs::remove_file(&path);
    use std::os::unix::process::ExitStatusExt;
    let code = out.status.code().unwrap_or_else(|| 1000 + out.status.signal().unwrap_or(0));
    Run { stdout: out.stdout, stderr: out.stderr, code }
}

fn build(src: &str, opts: &Options) -> Vec<u8> {
    match compile(src, opts) {
        Ok(c) => c.elf,
        Err(d) => panic!("compile error:\n{}", render_error(&d, "test", src, false)),
    }
}

fn run_src(src: &str) -> Run {
    run_elf(&build(src, &Options::default()), &[])
}

fn stdout_of(src: &str) -> String {
    let r = run_src(src);
    assert_eq!(r.code, 0, "exit status; stderr: {}", String::from_utf8_lossy(&r.stderr));
    String::from_utf8(r.stdout).unwrap()
}

fn sources(dir: &Path) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().map_or(false, |e| e == "mote"))
        .collect();
    v.sort();
    assert!(!v.is_empty(), "no test programs in {}", dir.display());
    v
}

/// Compare against an expected file (or write it, when blessing).
fn check(path: &Path, actual: &[u8], what: &str, failures: &mut Vec<String>) {
    if bless() {
        std::fs::write(path, actual).unwrap();
        return;
    }
    let expected = std::fs::read(path).unwrap_or_else(|_| panic!("missing {}", path.display()));
    if expected != actual {
        failures.push(format!(
            "{} differs from {}\n--- expected ---\n{}\n--- actual ---\n{}",
            what,
            path.display(),
            String::from_utf8_lossy(&expected),
            String::from_utf8_lossy(actual)
        ));
    }
}

fn read_args(path: &Path) -> Vec<String> {
    std::fs::read_to_string(path).map(|s| s.lines().map(String::from).collect()).unwrap_or_default()
}

#[test]
fn programs_print_what_they_should() {
    let mut failures = Vec::new();
    for path in sources(&root().join("test/cases")) {
        let name = path.file_stem().unwrap().to_string_lossy().to_string();
        let src = std::fs::read_to_string(&path).unwrap();
        let args = read_args(&path.with_extension("args"));
        let code_file = path.with_extension("code");
        let want_code: i32 =
            std::fs::read_to_string(&code_file).map(|s| s.trim().parse().unwrap()).unwrap_or(0);

        let run = run_elf(&build(&src, &Options::default()), &args);
        check(&path.with_extension("out"), &run.stdout, &format!("{}: stdout", name), &mut failures);
        if run.code != want_code {
            failures.push(format!(
                "{}: exit status {} (expected {}); stderr: {}",
                name,
                run.code,
                want_code,
                String::from_utf8_lossy(&run.stderr)
            ));
        }
        let err_file = path.with_extension("err");
        if !run.stderr.is_empty() || err_file.exists() {
            check(&err_file, &run.stderr, &format!("{}: stderr", name), &mut failures);
        }

        // Without runtime checks a correct program must behave identically.
        if want_code != 1 {
            let opts = Options { checks: false, ..Options::default() };
            let fast = run_elf(&build(&src, &opts), &args);
            if fast.stdout != run.stdout || fast.code != run.code {
                failures.push(format!("{}: --unchecked changes the behaviour", name));
            }
        }
    }
    assert!(failures.is_empty(), "\n{}", failures.join("\n\n"));
}

#[test]
fn bad_programs_get_good_error_messages() {
    let mut failures = Vec::new();
    for path in sources(&root().join("test/errors")) {
        let name = path.file_name().unwrap().to_string_lossy().to_string();
        let src = std::fs::read_to_string(&path).unwrap();
        match compile(&src, &Options::default()) {
            Ok(_) => failures.push(format!("{}: compiled, but should have been rejected", name)),
            Err(d) => {
                assert!(!d.in_prelude, "{}: error blamed on the prelude", name);
                let text = render_error(&d, &name, &src, false);
                check(&path.with_extension("err"), text.as_bytes(), &name, &mut failures);
            }
        }
    }
    assert!(failures.is_empty(), "\n{}", failures.join("\n\n"));
}

#[test]
fn examples_run_and_match_their_recorded_output() {
    let mut failures = Vec::new();
    for path in sources(&root().join("examples")) {
        let name = path.file_stem().unwrap().to_string_lossy().to_string();
        let src = std::fs::read_to_string(&path).unwrap();
        // The animation is run for two frames only.
        let args: Vec<String> = match name.as_str() {
            "ripples" => vec!["2".into(), "1".into(), "40".into(), "12".into()],
            "mandelbrot" => vec!["60".into(), "20".into()],
            _ => vec![],
        };
        let run = run_elf(&build(&src, &Options::default()), &args);
        if run.code != 0 {
            failures.push(format!("{}: exit status {}", name, run.code));
        }
        let expected = root().join("test/examples").join(format!("{}.out", name));
        check(&expected, &run.stdout, &format!("example {}", name), &mut failures);
    }
    assert!(failures.is_empty(), "\n{}", failures.join("\n\n"));
}

// ----- properties checked against Rust itself --------------------------------

/// A tiny deterministic generator for the randomised tests.
struct Lcg(u64);
impl Lcg {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        self.0 >> 33
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

/// Build a random integer expression over the variables a..d together with
/// its value, computed here with the same wrap-around rules.
fn random_expr(rng: &mut Lcg, depth: u32, vars: &[i64; 4]) -> (String, i64) {
    if depth == 0 || rng.below(5) == 0 {
        return if rng.below(2) == 0 {
            let i = rng.below(4) as usize;
            (((b'a' + i as u8) as char).to_string(), vars[i])
        } else {
            let v = match rng.below(4) {
                0 => rng.below(10) as i64,
                1 => rng.below(1000) as i64 - 500,
                2 => (rng.next() as i64) << 20,
                _ => (rng.next() as i64).wrapping_mul(rng.next() as i64 | 1),
            };
            // Negative literals are parenthesised so they stay one operand.
            (if v < 0 { format!("({})", v) } else { v.to_string() }, v)
        };
    }
    if rng.below(8) == 0 {
        let (s, v) = random_expr(rng, depth - 1, vars);
        return match rng.below(3) {
            0 => (format!("(-{})", s), v.wrapping_neg()),
            1 => (format!("(~{})", s), !v),
            _ => (format!("(not {})", s), (v == 0) as i64),
        };
    }
    let (ls, lv) = random_expr(rng, depth - 1, vars);
    let (rs, rv) = random_expr(rng, depth - 1, vars);
    let (op, v) = match rng.below(18) {
        0 => ("+", lv.wrapping_add(rv)),
        1 => ("-", lv.wrapping_sub(rv)),
        2 => ("*", lv.wrapping_mul(rv)),
        // Skip the two cases the CPU traps on: zero and MIN / -1.
        3 if rv != 0 && !(lv == i64::MIN && rv == -1) => ("/", lv.wrapping_div(rv)),
        4 if rv != 0 && !(lv == i64::MIN && rv == -1) => ("%", lv.wrapping_rem(rv)),
        5 => ("&", lv & rv),
        6 => ("|", lv | rv),
        7 => ("^", lv ^ rv),
        8 => ("==", (lv == rv) as i64),
        9 => ("!=", (lv != rv) as i64),
        10 => ("<", (lv < rv) as i64),
        11 => ("<=", (lv <= rv) as i64),
        12 => (">", (lv > rv) as i64),
        13 => (">=", (lv >= rv) as i64),
        14 => ("and", (lv != 0 && rv != 0) as i64),
        15 => ("or", (lv != 0 || rv != 0) as i64),
        16 => {
            let n = rng.below(64) as i64;
            return (format!("({} << {})", ls, n), lv.wrapping_shl(n as u32));
        }
        _ => {
            let n = rng.below(64) as i64;
            return (format!("({} >> {})", ls, n), lv.wrapping_shr(n as u32));
        }
    };
    (format!("({} {} {})", ls, op, rs), v)
}

#[test]
fn random_integer_expressions_agree_with_rust() {
    let mut rng = Lcg(0x5EED);
    let vars: [i64; 4] = [7, -3, 1_000_003, i64::MAX - 5];
    let mut src = String::new();
    let mut expected = String::new();
    // Globals and locals take different code paths, so use both.
    src.push_str(&format!("let a = {}\nlet b = {}\n", vars[0], vars[1]));
    src.push_str(&format!("fn f(c, d) {{\n let unused = 0\n"));
    for _ in 0..400 {
        let (text, value) = random_expr(&mut rng, 5, &vars);
        src.push_str(&format!(" println({})\n", text));
        expected.push_str(&format!("{}\n", value));
    }
    src.push_str(&format!("}}\nf({}, {})\n", vars[2], vars[3]));
    let actual = stdout_of(&src);
    for (i, (a, e)) in actual.lines().zip(expected.lines()).enumerate() {
        assert_eq!(a, e, "expression {}: {}", i, src.lines().nth(i + 5).unwrap());
    }
    assert_eq!(actual.lines().count(), 400);
}

#[test]
fn random_conditions_branch_like_rust() {
    // The same expressions, but used as `if` conditions, which are compiled
    // by different code (compare-and-jump instead of materialising 0/1).
    let mut rng = Lcg(0xC0FFEE);
    let vars: [i64; 4] = [0, 1, -1, 42];
    let mut src = format!("let a = {}\nlet b = {}\nfn f(c, d) {{\n", vars[0], vars[1]);
    let mut expected = String::new();
    for _ in 0..400 {
        let (text, value) = random_expr(&mut rng, 4, &vars);
        src.push_str(&format!(" if {} {{ putc('T') }} else {{ putc('F') }}\n", text));
        expected.push(if value != 0 { 'T' } else { 'F' });
    }
    src.push_str(&format!("}}\nf({}, {})\n", vars[2], vars[3]));
    assert_eq!(stdout_of(&src), expected);
}

#[test]
fn float_arithmetic_is_bit_exact() {
    // + - * / and sqrt are single IEEE-754 operations, so the results must
    // match Rust's to the last bit.
    let mut rng = Lcg(42);
    let mut src = String::new();
    let mut expected = String::new();
    for i in 0..200 {
        let x = (rng.next() as f64 - 1e9) / 977.0;
        let y = (rng.next() as f64 + 1.0) / 1.0e5;
        src.push_str(&format!("let x{i} = {x:?}\nlet y{i} = {y:?}\n"));
        src.push_str(&format!(
            "println(float_bits(x{i} + y{i}), \" \", float_bits(x{i} - y{i}), \" \", float_bits(x{i} * y{i}), \" \", float_bits(x{i} / y{i}), \" \", float_bits(sqrt(y{i})), \" \", int(x{i}), \" \", x{i} < y{i})\n"
        ));
        expected.push_str(&format!(
            "{} {} {} {} {} {} {}\n",
            (x + y).to_bits() as i64,
            (x - y).to_bits() as i64,
            (x * y).to_bits() as i64,
            (x / y).to_bits() as i64,
            y.sqrt().to_bits() as i64,
            x as i64,
            (x < y) as i64
        ));
    }
    assert_eq!(stdout_of(&src), expected);
}

#[test]
fn math_library_is_accurate() {
    // sin, cos, ln and exp are written in Mote; compare them with Rust's.
    let mut src = String::from("fn show(x: float) { println(float_bits(x)) }\n");
    let mut inputs = Vec::new();
    let mut rng = Lcg(7);
    for i in 0..300 {
        let x = match i % 3 {
            0 => (rng.next() as f64 / 2147483648.0 - 0.5) * 20.0,
            1 => (rng.next() as f64 / 2147483648.0 - 0.5) * 2000.0,
            _ => (rng.next() as f64 / 2147483648.0) * 3.0 + 1e-3,
        };
        inputs.push(x);
        src.push_str(&format!("show(sin({x:?}))\nshow(cos({x:?}))\nshow(exp({:?}))\nshow(ln({:?}))\n", x / 10.0, x.abs() + 1e-9));
    }
    let out = stdout_of(&src);
    let got: Vec<f64> = out.lines().map(|l| f64::from_bits(l.parse::<i64>().unwrap() as u64)).collect();
    assert_eq!(got.len(), inputs.len() * 4);
    let mut worst: f64 = 0.0;
    for (i, &x) in inputs.iter().enumerate() {
        let want = [x.sin(), x.cos(), (x / 10.0).exp(), (x.abs() + 1e-9).ln()];
        for k in 0..4 {
            let g = got[4 * i + k];
            // Relative error, but absolute near zero (sin/cos/ln cross it).
            let err = (g - want[k]).abs() / want[k].abs().max(1.0);
            worst = worst.max(err);
            assert!(err < 1e-13, "function {} at {}: got {:e}, want {:e}", k, x, g, want[k]);
        }
    }
    println!("worst error {:e}", worst);
    // Special values.
    let out = stdout_of("println(ln(0.0), \" \", ln(-1.0), \" \", exp(1000.0), \" \", exp(-1000.0), \" \", ln(1.0), \" \", exp(0.0), \" \", sin(0.0), \" \", cos(0.0), \" \", pow(2.0, 10.0))\n");
    assert_eq!(out, "-inf nan inf 0.0 0.0 1.0 0.0 1.0 1024.0\n");
}

#[test]
fn random_numbers_follow_xorshift64() {
    let out = stdout_of("seed(5)\nfor i in 0..5 { println(rand()) }\nprintln(frand() < 1.0)\n");
    let mut x: u64 = 6u64.wrapping_mul(0x9E3779B97F4A7C15);
    let mut expected = String::new();
    for _ in 0..5 {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        expected.push_str(&format!("{}\n", x & 0x7FFF_FFFF_FFFF_FFFF));
    }
    expected.push_str("1\n");
    assert_eq!(out, expected);
    // Same seed, same sequence; and unseeded is deterministic too.
    assert_eq!(stdout_of("println(rand(), \" \", rand())"), stdout_of("println(rand(), \" \", rand())"));
}

#[test]
fn output_larger_than_the_buffer_arrives_complete_and_in_order() {
    let out = stdout_of("for i in 0..60000 { println(i) }\n");
    let expected: String = (0..60000).map(|i| format!("{}\n", i)).collect();
    assert!(out == expected, "large output was corrupted");
    // Extremes of integer printing.
    let out = stdout_of("println(-9223372036854775807 - 1, \" \", 9223372036854775807, \" \", 0, \" \", -1)\n");
    assert_eq!(out, "-9223372036854775808 9223372036854775807 0 -1\n");
}

#[test]
fn a_small_heap_runs_out_cleanly() {
    let src = "let n = 0\nwhile 1 {\n let a = array(1000)\n n += 1\n if n % 50 == 0 { println(n) }\n}\n";
    let opts = Options { heap_bytes: 1 << 20, ..Options::default() };
    let r = run_elf(&build(src, &opts), &[]);
    // 1 MiB holds 130 arrays of 1000 cells (8008 bytes each).
    assert_eq!(String::from_utf8_lossy(&r.stdout), "50\n100\n");
    assert_eq!(String::from_utf8_lossy(&r.stderr), "runtime error: out of memory\n");
    assert_eq!(r.code, 1);
}

#[test]
fn garbage_in_error_out() {
    // Damage real programs in random ways; the compiler must answer every
    // one with either an executable or a diagnostic - never a panic.
    let mut rng = Lcg(0xBAD);
    let mut seeds: Vec<String> = Vec::new();
    for dir in ["examples", "test/cases", "test/errors"] {
        for path in sources(&root().join(dir)) {
            seeds.push(std::fs::read_to_string(path).unwrap());
        }
    }
    seeds.push(mote::PRELUDE.to_string());
    let alphabet: &[u8] = b"(){}[]+-*/%<>=!&|^~,.:;\"' \n09azfx_#\\";
    let (mut ok, mut rejected) = (0, 0);
    for round in 0..4000 {
        let mut bytes = seeds[round % seeds.len()].clone().into_bytes();
        for _ in 0..1 + rng.below(4) {
            if bytes.is_empty() {
                break;
            }
            let at = rng.below(bytes.len() as u64) as usize;
            match rng.below(5) {
                0 => bytes[at] = alphabet[rng.below(alphabet.len() as u64) as usize],
                1 => {
                    bytes.remove(at);
                }
                2 => bytes.insert(at, alphabet[rng.below(alphabet.len() as u64) as usize]),
                3 => bytes.truncate(at),
                _ => {
                    // Duplicate a slice somewhere else.
                    let len = (rng.below(40) as usize).min(bytes.len() - at);
                    let piece = bytes[at..at + len].to_vec();
                    let to = rng.below(bytes.len() as u64) as usize;
                    bytes.splice(to..to, piece);
                }
            }
        }
        let Ok(src) = String::from_utf8(bytes) else { continue };
        match compile(&src, &Options { listing: round % 7 == 0, ..Options::default() }) {
            Ok(_) => ok += 1,
            Err(d) => {
                assert!(!d.in_prelude, "prelude blamed for:\n{}", src);
                // Rendering must cope with any span, too.
                let text = render_error(&d, "fuzz", &src, false);
                assert!(text.starts_with("error: "));
                rejected += 1;
            }
        }
    }
    println!("{} still compiled, {} rejected", ok, rejected);
    assert!(rejected > 1000 && ok > 100);
}

// ----- the executables themselves --------------------------------------------

#[test]
fn hello_world_is_tiny() {
    let hello = std::fs::read_to_string(root().join("examples/hello.mote")).unwrap();
    let c = compile(&hello, &Options::default()).unwrap();
    assert!(c.elf.len() < 450, "hello is {} bytes", c.elf.len());
    let raw = std::fs::read_to_string(root().join("examples/hello_syscall.mote")).unwrap();
    let c = compile(&raw, &Options::default()).unwrap();
    assert!(c.elf.len() < 230, "hello_syscall is {} bytes", c.elf.len());
    assert_eq!(c.bss_size, 0, "a program without globals or printing needs no memory segment");
    assert_eq!(c.elf.len(), c.header_size + c.code_size + c.data_size);
}

#[test]
fn unused_library_code_is_left_out() {
    let small = compile("println(1)", &Options::default()).unwrap().elf.len();
    let with_sin = compile("println(sin(1.0))", &Options::default()).unwrap().elf.len();
    assert!(small < 600, "{}", small);
    assert!(with_sin > small + 500, "sin should pull in real code");
    // Checks cost bytes; turning them off must shrink an array-heavy program.
    let src = "let a = array(10)\nfor i in 0..10 { a[i] = a[i] + i / (i + 1) }\n";
    let checked = compile(src, &Options::default()).unwrap().elf.len();
    let unchecked = compile(src, &Options { checks: false, ..Options::default() }).unwrap().elf.len();
    assert!(unchecked < checked);
}

#[test]
fn compiling_is_deterministic() {
    let src = std::fs::read_to_string(root().join("examples/mandelbrot.mote")).unwrap();
    let a = compile(&src, &Options::default()).unwrap().elf;
    let b = compile(&src, &Options::default()).unwrap().elf;
    assert!(a == b);
    // A listing must not change the generated code.
    let c = compile(&src, &Options { listing: true, ..Options::default() }).unwrap();
    assert!(a == c.elf);
}

#[test]
fn the_listing_accounts_for_every_code_byte() {
    for name in ["hello", "fib", "queens", "mandelbrot", "maze"] {
        let src = std::fs::read_to_string(root().join(format!("examples/{}.mote", name))).unwrap();
        let c = compile(&src, &Options { listing: true, ..Options::default() }).unwrap();
        let listing = c.listing.unwrap();
        // Collect the hex bytes of every instruction line, in order...
        let mut bytes = Vec::new();
        for line in listing.lines() {
            let Some(rest) = line.strip_prefix("  00") else { continue };
            if line.contains('|') {
                // string data: "addr  hex...  |ascii|"
                let hex = rest[8..].split('|').next().unwrap();
                bytes.extend(hex.split_whitespace().map(|h| u8::from_str_radix(h, 16).unwrap()));
            } else {
                // Bytes come first; the mnemonic starts at the first word
                // that is not a two-digit hex number.
                for h in rest[8..].split_whitespace() {
                    match u8::from_str_radix(h, 16) {
                        Ok(b) if h.len() == 2 => bytes.push(b),
                        _ => break,
                    }
                }
            }
        }
        // ...and they must be exactly the file after its headers.
        assert!(bytes == c.elf[c.header_size..], "{}: listing bytes differ from the executable", name);
        assert!(listing.contains("_start:"));
    }
    let c = compile("fn fib(n) {\n if n < 2 { return n }\n return fib(n - 1) + fib(n - 2)\n}\nprintln(fib(10))\n", &Options { listing: true, ..Options::default() }).unwrap();
    let l = c.listing.unwrap();
    assert!(l.contains("fn fib(n: int) -> int:"), "{}", l);
    assert_eq!(l.matches(";    2 | if n < 2 { return n }").count(), 1, "{}", l);
    assert!(l.contains("call fib"), "{}", l);
    assert!(l.contains("cmp qword [rbp+16], 2"), "{}", l);
}

#[test]
fn the_command_line_tool_works() {
    let exe = env!("CARGO_BIN_EXE_mote");
    let tmp = PathBuf::from(env!("CARGO_TARGET_TMPDIR"));
    let hello = root().join("examples/hello.mote");

    let out = Command::new(exe).arg("--help").output().unwrap();
    assert!(out.status.success());
    assert!(String::from_utf8_lossy(&out.stdout).contains("USAGE"));

    // --run passes arguments through and returns the program's exit status.
    let prog = tmp.join("cli-args.mote");
    std::fs::write(&prog, "println(arg(1), \"+\", arg(2))\nexit(argc())\n").unwrap();
    let out = Command::new(exe).arg("--run").arg(&prog).args(["--", "left", "right"]).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&out.stdout), "left+right\n");
    assert_eq!(out.status.code(), Some(3));

    // -o writes an executable file.
    let bin = tmp.join("cli-hello");
    let out = Command::new(exe).arg(&hello).arg("-o").arg(&bin).output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let meta = std::fs::metadata(&bin).unwrap();
    assert!(meta.permissions().mode() & 0o111 != 0);
    let mut tries = 0;
    let out = loop {
        match Command::new(&bin).output() {
            Ok(o) => break o,
            Err(e) if e.raw_os_error() == Some(26) && tries < 200 => {
                tries += 1;
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            Err(e) => panic!("{}", e),
        }
    };
    assert_eq!(String::from_utf8_lossy(&out.stdout), "Hello, world!\n");

    // A compile error goes to stderr with file:line:column and exit status 1.
    let bad = tmp.join("cli-bad.mote");
    std::fs::write(&bad, "let x = 1\nprintln(y)\n").unwrap();
    let out = Command::new(exe).arg(&bad).output().unwrap();
    assert_eq!(out.status.code(), Some(1));
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(err.contains("cli-bad.mote:2:9"), "{}", err);
    assert!(err.contains("unknown variable `y`"), "{}", err);

    // Usage errors exit with 2.
    let out = Command::new(exe).arg("--frobnicate").output().unwrap();
    assert_eq!(out.status.code(), Some(2));
    let out = Command::new(exe).arg(tmp.join("does-not-exist.mote")).output().unwrap();
    assert_eq!(out.status.code(), Some(2));

    // --dump prints a listing and --time prints timings.
    let out = Command::new(exe).args(["--dump", "--time"]).arg(&hello).output().unwrap();
    assert!(String::from_utf8_lossy(&out.stdout).contains("call __puts"));
    assert!(String::from_utf8_lossy(&out.stderr).contains("lines/second"));
}
