//! Command-line front end: argument parsing and the non-interactive modes.

use hashlife::bigint::{group_digits, BigUint};
use hashlife::hashlife::{Rule, Universe};
use hashlife::render::{render_rgb, View, MAX_ZOOM, MIN_ZOOM};
use hashlife::rle::Pattern;
use hashlife::view::{self, ColourMode, Glyphs};
use hashlife::{naive, patterns, png, rle};
use std::collections::HashMap;
use std::time::Instant;

const USAGE: &str = "\
hashlife - Conway's Game of Life at absurd scale (Gosper's Hashlife algorithm)

USAGE
  hashlife run    <pattern> -g <gens>         advance and print statistics
  hashlife view   <pattern>                   interactive full-screen explorer
  hashlife render <pattern> -g <gens> -o f.png  write a picture (PNG, or PPM by extension)
  hashlife frame  <pattern> -g <gens>         print one terminal frame and exit
  hashlife rle    <pattern> -g <gens>         print the pattern at that generation as RLE
  hashlife check  <pattern> -g <gens>         compare against a naive cell-by-cell stepper
  hashlife list                               list built-in patterns
  hashlife demo                               timed showcase

PATTERN
  a built-in name (see `hashlife list`), a path to an .rle file,
  soup:WxH[:percent]   random soup, e.g. soup:256x256 or soup:512x512:30
  guns:N               N Gosper glider guns firing side by side

OPTIONS
  -g, --gens N       generations: 5206, 1_000_000, 10^15, 2^60, 1e12  (default 0)
  -o, --out FILE     output file for render (.png or .ppm) or rle
      --seed N       seed for soup patterns (default 1)
      --rule R       life-like rule such as B36/S23 (default: the pattern's, else B3/S23)
      --mem MB       start garbage collecting above this much node memory (default 128)
      --width N      render width in pixels (default 1600)
      --height N     render height in pixels (default 900)
      --zoom Z       one pixel = 2^Z cells; negative zooms in; `fit` (default) shows everything
      --center X,Y   cell at the centre of the picture (default: centre of the pattern)
      --scale N      render: draw each pixel as an NxN block (default 1)
      --cols N       frame: width in characters (default 100)
      --rows N       frame: height in characters (default 32)
      --braille      view/frame: braille dots (2x4 per character) instead of half blocks
      --colour MODE  view/frame: true (default), 256 or none
      --step K       view: start with jumps of 2^K generations (default 0)
      --paused       view: start paused
  -h, --help         this text

VIEWER KEYS
  arrows or h j k l  pan (capitals: faster)     + / -   zoom in / out
  ] / [              double / halve the step     space   pause
  s                  single step                 r       reset to generation 0
  f                  fit pattern to screen       a       keep fitting (auto-fit)
  b                  braille / half blocks       q       quit
";

struct Args {
    positional: Vec<String>,
    options: HashMap<String, String>,
}

impl Args {
    fn parse(raw: &[String]) -> Result<Args, String> {
        // name -> does it take a value?
        let known: &[(&str, &str, bool)] = &[
            ("-g", "gens", true),
            ("--gens", "gens", true),
            ("-o", "out", true),
            ("--out", "out", true),
            ("--seed", "seed", true),
            ("--rule", "rule", true),
            ("--mem", "mem", true),
            ("--width", "width", true),
            ("--height", "height", true),
            ("--zoom", "zoom", true),
            ("--center", "center", true),
            ("--centre", "center", true),
            ("--scale", "scale", true),
            ("--cols", "cols", true),
            ("--rows", "rows", true),
            ("--step", "step", true),
            ("--colour", "colour", true),
            ("--color", "colour", true),
            ("--braille", "braille", false),
            ("--paused", "paused", false),
            ("-h", "help", false),
            ("--help", "help", false),
        ];
        let mut args = Args { positional: Vec::new(), options: HashMap::new() };
        let mut i = 0;
        while i < raw.len() {
            let a = &raw[i];
            // "--center -5,3" and "--zoom -2" have values starting with '-'.
            if a.starts_with('-') && a.len() > 1 && !a[1..].starts_with(|c: char| c.is_ascii_digit()) {
                let (flag, inline) = match a.split_once('=') {
                    Some((f, v)) => (f, Some(v.to_string())),
                    None => (a.as_str(), None),
                };
                let (_, key, takes) = known
                    .iter()
                    .find(|k| k.0 == flag)
                    .ok_or_else(|| format!("unknown option '{}' (see hashlife --help)", flag))?;
                let value = if *takes {
                    match inline {
                        Some(v) => v,
                        None => {
                            i += 1;
                            raw.get(i).cloned().ok_or_else(|| format!("option '{}' needs a value", flag))?
                        }
                    }
                } else {
                    "1".to_string()
                };
                args.options.insert(key.to_string(), value);
            } else {
                args.positional.push(a.clone());
            }
            i += 1;
        }
        Ok(args)
    }

    fn get(&self, key: &str) -> Option<&str> {
        self.options.get(key).map(|s| s.as_str())
    }

    fn flag(&self, key: &str) -> bool {
        self.options.contains_key(key)
    }

    fn number<T: std::str::FromStr>(&self, key: &str, default: T) -> Result<T, String> {
        match self.get(key) {
            None => Ok(default),
            Some(v) => v.parse().map_err(|_| format!("bad value '{}' for --{}", v, key)),
        }
    }

    fn gens(&self) -> Result<BigUint, String> {
        match self.get("gens") {
            None => Ok(BigUint::zero()),
            Some(v) => BigUint::parse(v),
        }
    }
}

/// Load the pattern named on the command line into a fresh universe.
fn load(args: &Args) -> Result<(Universe, Pattern, String), String> {
    let spec = args.positional.get(1).ok_or("missing pattern (try `hashlife list`)")?;
    let seed: u64 = args.number("seed", 1)?;
    let pattern = patterns::load(spec, seed)?;
    let rule = match args.get("rule") {
        Some(r) => Rule::parse(r)?,
        None => pattern.rule,
    };
    let mut u = Universe::new(rule);
    let mem_mb: usize = args.number("mem", 128)?;
    // A node costs 24 bytes plus its share of the hash table.
    u.set_gc_limit(mem_mb.saturating_mul(1 << 20) / 32);
    u.set_cells(&pattern.centred());
    Ok((u, pattern, spec.clone()))
}

fn ms(t: Instant) -> String {
    let s = t.elapsed().as_secs_f64();
    if s < 1.0 {
        format!("{:.2} ms", s * 1000.0)
    } else {
        format!("{:.2} s", s)
    }
}

fn signed(v: i128) -> String {
    if v < 0 {
        format!("-{}", group_digits(&v.unsigned_abs().to_string()))
    } else {
        group_digits(&v.to_string())
    }
}

fn print_stats(u: &mut Universe) {
    println!("generation    {}", u.generation().grouped());
    let pop = u.population();
    println!("population    {}", pop.grouped());
    match u.bounds() {
        None => println!("bounding box  (empty)"),
        Some(b) => {
            println!(
                "bounding box  {} x {}",
                group_digits(&b.width().to_string()),
                group_digits(&b.height().to_string())
            );
            println!("              x {} .. {},  y {} .. {}", signed(b.x0), signed(b.x1), signed(b.y0), signed(b.y1));
        }
    }
}

fn cmd_run(args: &Args) -> Result<(), String> {
    let (mut u, pattern, spec) = load(args)?;
    let gens = args.gens()?;
    let (w, h) = pattern.size();
    println!("pattern       {} ({} cells, {} x {}, rule {})", spec, group_digits(&pattern.cells.len().to_string()), w, h, u.rule().name());
    let t = Instant::now();
    u.advance(&gens)?;
    let elapsed = ms(t);
    print_stats(&mut u);
    println!("time          {}", elapsed);
    println!(
        "nodes         {} in use, {} created, universe 2^{} cells wide",
        group_digits(&u.node_count().to_string()),
        group_digits(&u.created.to_string()),
        u.root_level()
    );
    println!("memory        {} ({} garbage collections)", view::memory_label(u.memory_bytes()), u.gc_count);
    Ok(())
}

/// Work out the view for render/frame from --zoom and --center.
fn choose_view(args: &Args, u: &mut Universe, w: usize, h: usize, min_zoom: i32) -> Result<View, String> {
    let mut v = View::fit(u.bounds(), w, h, min_zoom);
    match args.get("zoom") {
        None | Some("fit") => {}
        Some(z) => {
            let z: i32 = z.parse().map_err(|_| format!("bad --zoom '{}': expected an integer or `fit`", z))?;
            if !(MIN_ZOOM..=MAX_ZOOM).contains(&z) {
                return Err(format!("--zoom must be between {} and {}", MIN_ZOOM, MAX_ZOOM));
            }
            v.zoom = z;
        }
    }
    if let Some(c) = args.get("center") {
        let parsed = c.split_once(',').and_then(|(x, y)| Some((x.trim().parse::<i128>().ok()?, y.trim().parse::<i128>().ok()?)));
        let (x, y) = parsed.ok_or_else(|| format!("bad --center '{}': expected X,Y", c))?;
        v.cx = x;
        v.cy = y;
    }
    Ok(v)
}

fn cmd_render(args: &Args) -> Result<(), String> {
    let (mut u, _, spec) = load(args)?;
    let out = args.get("out").ok_or("render needs -o FILE (.png or .ppm)")?.to_string();
    let w: usize = args.number("width", 1600)?;
    let h: usize = args.number("height", 900)?;
    let scale: usize = args.number("scale", 1)?;
    if w == 0 || h == 0 || w > 16384 || h > 16384 || scale == 0 || scale > 64 {
        return Err("width and height must be 1..16384 and scale 1..64".to_string());
    }
    let t = Instant::now();
    u.advance(&args.gens()?)?;
    let advance = ms(t);
    let v = choose_view(args, &mut u, w.div_ceil(scale), h.div_ceil(scale), MIN_ZOOM)?;
    let t = Instant::now();
    let rgb = render_rgb(&mut u, v, w, h, scale);
    let bytes = if out.to_ascii_lowercase().ends_with(".ppm") {
        png::encode_ppm(w as u32, h as u32, &rgb)
    } else {
        png::encode_rgb(w as u32, h as u32, &rgb)
    };
    std::fs::write(&out, &bytes).map_err(|e| format!("cannot write {}: {}", out, e))?;
    let draw = ms(t);
    println!("pattern       {}", spec);
    print_stats(&mut u);
    println!("view          centre ({}, {}), {}", signed(v.cx), signed(v.cy), view::zoom_label(v.zoom));
    println!("time          {} to advance, {} to draw and encode", advance, draw);
    println!("wrote         {} ({} x {}, {} bytes)", out, w, h, group_digits(&bytes.len().to_string()));
    Ok(())
}

fn glyph_options(args: &Args) -> Result<(Glyphs, ColourMode), String> {
    let glyphs = if args.flag("braille") { Glyphs::Braille } else { Glyphs::HalfBlock };
    let colour = match args.get("colour") {
        None | Some("true") | Some("truecolor") | Some("24") => ColourMode::True,
        Some("256") => ColourMode::Ansi256,
        Some("none") | Some("mono") => ColourMode::Mono,
        Some(other) => return Err(format!("bad --colour '{}': expected true, 256 or none", other)),
    };
    Ok((glyphs, colour))
}

fn cmd_frame(args: &Args) -> Result<(), String> {
    let (mut u, _, _) = load(args)?;
    let (glyphs, colour) = glyph_options(args)?;
    let cols: usize = args.number("cols", 100)?;
    let rows: usize = args.number("rows", 32)?;
    if !(10..=1000).contains(&cols) || !(4..=500).contains(&rows) {
        return Err("--cols must be 10..1000 and --rows 4..500".to_string());
    }
    u.advance(&args.gens()?)?;
    let (pw, ph) = view::picture_size(cols, rows, glyphs);
    let v = choose_view(args, &mut u, pw, ph, -3)?;
    print!("{}", view::compose_picture(&mut u, v, cols, rows - 2, glyphs, colour, "\n"));
    println!("{}", view::status_line(&mut u, v, ""));
    Ok(())
}

fn cmd_view(args: &Args) -> Result<(), String> {
    let (mut u, _, spec) = load(args)?;
    let (glyphs, colour) = glyph_options(args)?;
    u.set_step_log2(args.number("step", 0)?)?;
    u.advance(&args.gens()?)?;
    let zoom = match args.get("zoom") {
        None | Some("fit") => None,
        Some(z) => Some(z.parse::<i32>().map_err(|_| format!("bad --zoom '{}'", z))?),
    };
    view::run(&mut u, view::ViewOptions { glyphs, colour, paused: args.flag("paused"), zoom, name: spec })
}

fn cmd_rle(args: &Args) -> Result<(), String> {
    let (mut u, pattern, spec) = load(args)?;
    u.advance(&args.gens()?)?;
    let cells = u.cells(20_000_000)?;
    let mut p = Pattern::new(cells.iter().map(|&(x, y)| (x as i64, y as i64)).collect());
    if let Some(b) = u.bounds() {
        if b.width() > 1 << 40 || b.height() > 1 << 40 {
            return Err("the pattern is too spread out to write as RLE".to_string());
        }
    }
    p.rule = u.rule();
    if u.generation().is_zero() {
        p.comments = pattern.comments.clone();
    } else {
        p.comments.push(format!("{} after {} generations", spec, u.generation()));
    }
    let text = rle::write(&p);
    match args.get("out") {
        Some(path) => std::fs::write(path, text).map_err(|e| format!("cannot write {}: {}", path, e))?,
        None => print!("{}", text),
    }
    Ok(())
}

fn cmd_check(args: &Args) -> Result<(), String> {
    let (mut u, pattern, spec) = load(args)?;
    let gens = args.gens()?;
    let g = gens.to_u128().filter(|g| *g <= 20_000).ok_or("check runs the slow reference too, so --gens must be at most 20000")? as u32;
    let start = pattern.centred();
    let t = Instant::now();
    u.advance(&gens)?;
    let fast = ms(t);
    let got: Vec<(i64, i64)> = u.cells(50_000_000)?.iter().map(|&(x, y)| (x as i64, y as i64)).collect();
    let t = Instant::now();
    let want = naive::run(&start, g, u.rule());
    let slow = ms(t);
    println!("pattern       {}", spec);
    println!("generation    {}", g);
    println!("hashlife      {} cells in {}", got.len(), fast);
    println!("naive         {} cells in {}", want.len(), slow);
    if naive::same(&got, &want) {
        println!("result        identical, cell for cell");
        Ok(())
    } else {
        Err("MISMATCH between hashlife and the naive stepper".to_string())
    }
}

fn cmd_list() {
    println!("Built-in patterns:");
    for b in patterns::BUILTINS {
        let p = rle::parse(b.rle).expect("built-in pattern parses");
        let (w, h) = p.size();
        println!("  {:<15} {:>5} cells {:>9}  {}", b.name, p.cells.len(), format!("{}x{}", w, h), b.blurb);
    }
    println!("Generators:");
    println!("  soup:WxH[:pct]  random soup (use --seed)      e.g. soup:256x256:37");
    println!("  guns:N          N glider guns side by side    e.g. guns:64");
}

/// One timed row of the showcase.
fn demo_row(label: &str, spec: &str, gens: &str, note: &dyn Fn(&mut Universe) -> String) -> Result<(), String> {
    let pattern = patterns::load(spec, 1)?;
    let mut u = Universe::new(pattern.rule);
    u.set_cells(&pattern.centred());
    let g = BigUint::parse(gens)?;
    let t = Instant::now();
    u.advance(&g)?;
    let pop = u.population();
    let time = ms(t);
    println!("  {:<26} gen {:<8} {:>10}   pop {}", label, gens, time, pop.grouped());
    let extra = note(&mut u);
    let b = u.bounds();
    let size = match b {
        Some(b) => format!("{:.3e} x {:.3e} cells", b.width() as f64, b.height() as f64),
        None => "empty".to_string(),
    };
    println!("  {:<26} extent {}, {} nodes, {}", "", size, group_digits(&u.node_count().to_string()), view::memory_label(u.memory_bytes()));
    if !extra.is_empty() {
        println!("  {:<26} {}", "", extra);
    }
    Ok(())
}

fn cmd_demo() -> Result<(), String> {
    let total = Instant::now();
    println!();
    println!("  HASHLIFE - Conway's Game of Life, skipping through time");
    println!("  {}", "=".repeat(74));
    println!("  Every population below is exact. Times are for the jump through time itself.");
    println!();
    demo_row("Gosper glider gun", "gun", "10^15", &|u| {
        // One glider (5 cells) per 30 generations.
        let years = 1e15 * 1e-6 / (365.25 * 86400.0);
        let _ = u;
        format!("(at a microsecond per generation, stepping there would take {:.0} years)", years)
    })?;
    demo_row("64 guns side by side", "guns:64", "10^30", &|_| String::new())?;
    demo_row("R-pentomino", "r-pentomino", "1103", &|_| "5 cells -> stable at generation 1103 with 116 cells".to_string())?;
    demo_row("R-pentomino, much later", "r-pentomino", "10^33", &|_| {
        "same 116 cells: its six gliders are now ~10^32 cells from home".to_string()
    })?;
    demo_row("Rabbits (9 cells)", "rabbits", "17331", &|_| String::new())?;
    demo_row("Gosper's breeder", "breeder", "10^12", &|_| "quadratic growth: puffers laying a trail of glider guns".to_string())?;
    demo_row("Spacefiller", "spacefiller", "4*10^9", &|u| {
        // Closed form from the pattern's own notes: ((t+17)^2 + 511)/4 when 4 | t.
        let t = BigUint::parse("4*10^9").unwrap().add(&BigUint::from_u64(17));
        let want = t.mul(&t).add(&BigUint::from_u64(511)).divrem_small(4).0;
        let ok = u.population() == want;
        format!("closed form ((t+17)^2+511)/4 = {}  {}", want.grouped(), if ok { "[matches exactly]" } else { "[MISMATCH]" })
    })?;
    demo_row("Random soup 256x256", "soup:256x256", "4096", &|_| "chaos has little repetition to exploit: hashlife's worst case".to_string())?;
    println!();

    // A real frame from the viewer's renderer: the head of the breeder.
    let pattern = patterns::load("breeder", 1)?;
    let mut u = Universe::new(pattern.rule);
    u.set_cells(&pattern.centred());
    u.advance(&BigUint::from_u64(8192))?;
    let v = View { cx: 3750, cy: -330, zoom: 3 };
    println!("  The breeder at generation 8,192 as the viewer draws it ({}): puffers moving right,", view::zoom_label(v.zoom));
    println!("  laying a row of glider guns whose gliders fill the wedge above.");
    print!("{}", view::compose_picture(&mut u, v, 100, 26, Glyphs::Braille, ColourMode::True, "\n"));
    println!();
    println!("  Whole showcase: {}", ms(total));
    println!();
    println!("  Explore interactively:   ./target/release/hashlife view breeder");
    println!("  (pan with arrows/hjkl, zoom with +/-, speed up with ], pause with space, q to quit)");
    println!("  Write a picture:         ./target/release/hashlife render breeder -g 2^16 -o breeder.png");
    println!("  Your own pattern:        ./target/release/hashlife run my.rle -g 10^12");
    println!();
    Ok(())
}

fn real_main() -> Result<(), String> {
    let raw: Vec<String> = std::env::args().skip(1).collect();
    let args = Args::parse(&raw)?;
    if args.flag("help") || args.positional.is_empty() {
        print!("{}", USAGE);
        return Ok(());
    }
    match args.positional[0].as_str() {
        "run" => cmd_run(&args),
        "view" => cmd_view(&args),
        "render" => cmd_render(&args),
        "frame" => cmd_frame(&args),
        "rle" => cmd_rle(&args),
        "check" => cmd_check(&args),
        "list" => {
            cmd_list();
            Ok(())
        }
        "demo" => cmd_demo(),
        "help" => {
            print!("{}", USAGE);
            Ok(())
        }
        other => Err(format!("unknown command '{}' (see hashlife --help)", other)),
    }
}

fn main() {
    if let Err(e) = real_main() {
        eprintln!("hashlife: {}", e);
        std::process::exit(1);
    }
}
