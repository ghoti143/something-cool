//! Command line front end: parse options, run the pipeline, write a PNG,
//! print what happened and how long each stage took.

use erosion::hydro::{self, Hydro};
use erosion::oblique::{self, ObliqueOpts};
use erosion::pipeline::{self, Config, Timing};
use erosion::png;
use erosion::render::{self, MapOpts, Sheet, Style};
use std::time::Instant;

const HELP: &str = "\
erosion - grow mountains, wear them down with rain, print the map

USAGE:
    erosion [OPTIONS]

OPTIONS:
    -s, --seed N          World seed (default 12). Same seed, same bytes.
        --size WxH        Image size in pixels (default 2400x1350)
        --detail F        Simulation cells per pixel side, 0.25-2 (default 1)
        --erosion F       Erosion strength, 0 = none, 1 = default, up to 4
        --iterations N    River-carving steps (default 60)
        --droplets F      Raindrops per grid cell (default 0.15, 0 = off)
        --sea-level F     Sea level, about -0.2 (more land) to 0.3 (default 0)
        --style NAME      atlas | night | engraving (default atlas)
        --view NAME       map | oblique (default map)
        --before-after    Uneroded and eroded terrain side by side
        --no-contours     Leave out contour lines
        --no-rivers       Leave out rivers
        --no-frame        Map only: no margin, title, scale bar or key
        --threads N       Worker threads (default: all cores)
    -o, --output PATH     Output PNG (default erosion.png)
    -q, --quiet           Print nothing but errors
    -h, --help            Show this help

EXAMPLES:
    erosion --seed 42 -o island.png
    erosion --style night --size 3840x2160 -o poster.png
    erosion --view oblique --seed 11 -o relief.png
    erosion --before-after --size 2400x1200 -o compare.png
";

struct Args {
    seed: u64,
    w: usize,
    h: usize,
    detail: f32,
    strength: f32,
    iterations: usize,
    droplets: f32,
    sea: f32,
    style: Style,
    oblique: bool,
    before_after: bool,
    contours: bool,
    rivers: bool,
    frame: bool,
    threads: usize,
    output: String,
    quiet: bool,
}

fn fail(msg: &str) -> ! {
    eprintln!("erosion: {msg}\nTry 'erosion --help'.");
    std::process::exit(2);
}

fn parse() -> Args {
    let mut a = Args {
        seed: 12,
        w: 2400,
        h: 1350,
        detail: 1.0,
        strength: 1.0,
        iterations: 60,
        droplets: 0.15,
        sea: 0.0,
        style: Style::Atlas,
        oblique: false,
        before_after: false,
        contours: true,
        rivers: true,
        frame: true,
        threads: std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4),
        output: "erosion.png".into(),
        quiet: false,
    };
    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        let mut val = |name: &str| it.next().unwrap_or_else(|| fail(&format!("{name} needs a value")));
        fn num<T: std::str::FromStr>(name: &str, v: &str) -> T {
            v.parse().unwrap_or_else(|_| fail(&format!("{name}: '{v}' is not a valid number")))
        }
        match arg.as_str() {
            "-h" | "--help" => {
                print!("{HELP}");
                std::process::exit(0);
            }
            "-s" | "--seed" => a.seed = num("--seed", &val("--seed")),
            "--size" => {
                let v = val("--size");
                let parts: Vec<&str> = v.split(['x', 'X']).collect();
                if parts.len() != 2 {
                    fail("--size expects WIDTHxHEIGHT, for example 2400x1350");
                }
                a.w = num("--size", parts[0]);
                a.h = num("--size", parts[1]);
            }
            "--detail" => a.detail = num("--detail", &val("--detail")),
            "--erosion" => a.strength = num("--erosion", &val("--erosion")),
            "--iterations" => a.iterations = num("--iterations", &val("--iterations")),
            "--droplets" => a.droplets = num("--droplets", &val("--droplets")),
            "--sea-level" => a.sea = num("--sea-level", &val("--sea-level")),
            "--style" => {
                a.style = match val("--style").as_str() {
                    "atlas" => Style::Atlas,
                    "night" => Style::Night,
                    "engraving" => Style::Engraving,
                    other => fail(&format!("unknown style '{other}' (atlas, night, engraving)")),
                }
            }
            "--view" => {
                a.oblique = match val("--view").as_str() {
                    "map" => false,
                    "oblique" => true,
                    other => fail(&format!("unknown view '{other}' (map, oblique)")),
                }
            }
            "--before-after" => a.before_after = true,
            "--no-contours" => a.contours = false,
            "--no-rivers" => a.rivers = false,
            "--no-frame" => a.frame = false,
            "--threads" => a.threads = num("--threads", &val("--threads")),
            "-o" | "--output" => a.output = val("--output"),
            "-q" | "--quiet" => a.quiet = true,
            other => fail(&format!("unknown option '{other}'")),
        }
    }
    if a.w < 320 || a.h < 200 || a.w > 16384 || a.h > 16384 {
        fail("--size must be between 320x200 and 16384x16384");
    }
    if !(0.25..=2.0).contains(&a.detail) {
        fail("--detail must be between 0.25 and 2");
    }
    if !(0.0..=4.0).contains(&a.strength) {
        fail("--erosion must be between 0 and 4");
    }
    if !(0.0..=4.0).contains(&a.droplets) {
        fail("--droplets must be between 0 and 4");
    }
    if !(-0.4..=0.6).contains(&a.sea) {
        fail("--sea-level must be between -0.4 and 0.6");
    }
    if a.iterations > 2000 {
        fail("--iterations must be at most 2000");
    }
    if a.before_after && a.oblique {
        fail("--before-after works with the map view only");
    }
    a.threads = a.threads.clamp(1, 256);
    a
}

/// Nominal real-world scale, only so the scale bar and key can say
/// something: the map is 160 km tall and height 1.0 is 3200 m.
const KM: f32 = 160.0;
const METRES: f32 = 3200.0;

fn main() {
    let a = parse();
    let t_all = Instant::now();
    let panels = if a.before_after { 2 } else { 1 };
    let lay = render::layout(a.w, a.h, panels, a.frame && !a.oblique);
    // The simulated world has the aspect of the panel it will fill.
    let (pw, ph) = if a.oblique { ((a.h as f32 * 1.6) as usize, a.h) } else { (lay.pw, lay.ph) };
    let gw = ((pw as f32 * a.detail).round() as usize).max(64);
    let gh = ((ph as f32 * a.detail).round() as usize).max(64);
    let cfg = Config {
        seed: a.seed,
        gw,
        gh,
        strength: a.strength,
        iterations: if a.strength == 0.0 { 0 } else { a.iterations },
        droplets: if a.strength == 0.0 { 0.0 } else { a.droplets },
        sea: a.sea,
        threads: a.threads,
    };
    if !a.quiet {
        println!(
            "erosion  seed {}  grid {}x{} ({:.2} M cells)  {} threads",
            a.seed,
            gw,
            gh,
            (gw * gh) as f64 / 1e6,
            a.threads
        );
    }
    let world = pipeline::build(&cfg);
    let mut timings = world.timings;
    let mass = world.mass;

    let mut stage = |name: &str, t: Instant, note: String| {
        timings.push(Timing { stage: name.into(), secs: t.elapsed().as_secs_f64(), note });
    };

    let t = Instant::now();
    let hy: Hydro = hydro::analyze(world.eroded, a.sea, Some(a.seed as u32 ^ 0xA5A5), a.threads);
    let hy_before = if a.before_after { Some(hydro::analyze(world.base, a.sea, Some(a.seed as u32 ^ 0xA5A5), a.threads)) } else { None };
    stage(
        "hydrology",
        t,
        format!(
            "{:.0}% land, {} lakes, summit {:.0} m",
            100.0 * hy.land_cells as f64 / (gw * gh) as f64,
            hy.lake_count,
            (hy.hmax - a.sea) * METRES
        ),
    );

    let t = Instant::now();
    let rgb: Vec<u8> = if a.oblique {
        let tex = render::render_map(
            &hy,
            &MapOpts { w: gw, h: gh, style: a.style, contours: false, rivers: a.rivers, relief: 0.35, threads: a.threads },
        );
        oblique::render_oblique(&hy, &tex, &ObliqueOpts { w: a.w, h: a.h, style: a.style, aa: 2, threads: a.threads })
    } else {
        let mo = |_: &Hydro| MapOpts {
            w: lay.pw,
            h: lay.ph,
            style: a.style,
            contours: a.contours,
            rivers: a.rivers,
            relief: 1.0,
            threads: a.threads,
        };
        let after = render::render_map(&hy, &mo(&hy));
        let title = "EROSION";
        let subtitle = format!(
            "SEED {}   {} * {} CELLS   {} RIVER STEPS   {} RAINDROPS",
            a.seed,
            gw,
            gh,
            cfg.iterations,
            (cfg.droplets * (gw * gh) as f32) as usize
        );
        let sheet = Sheet {
            w: a.w,
            h: a.h,
            style: a.style,
            frame: a.frame,
            title,
            subtitle: &subtitle,
            top_m: ((hy.hmax - a.sea) * METRES / 10.0).round() as u32 * 10,
            km: KM,
        };
        if let Some(hb) = &hy_before {
            let before = render::render_map(hb, &mo(hb));
            render::compose(&sheet, &[(&before, "BEFORE: FRACTAL NOISE"), (&after, "AFTER: ERODED BY RAIN")])
        } else {
            render::compose(&sheet, &[(&after, "")])
        }
    };
    stage("render", t, format!("{:.1} M pixels/s", (a.w * a.h) as f64 / t.elapsed().as_secs_f64() / 1e6));

    let t = Instant::now();
    let file = png::encode_rgb(a.w, a.h, &rgb, a.threads);
    if let Err(e) = std::fs::write(&a.output, &file) {
        eprintln!("erosion: cannot write '{}': {e}", a.output);
        std::process::exit(1);
    }
    stage(
        "png",
        t,
        format!(
            "{:.1} MB, {:.0}% of raw",
            file.len() as f64 / 1e6,
            100.0 * file.len() as f64 / rgb.len() as f64
        ),
    );

    if !a.quiet {
        println!("\n  stage                  time   detail");
        for t in &timings {
            println!("  {:<18} {:>7.2} s   {}", t.stage, t.secs, t.note);
        }
        println!("  {:<18} {:>7.2} s", "total", t_all.elapsed().as_secs_f64());
        let moved = mass.eroded.max(1e-12);
        println!(
            "\n  sediment ledger: eroded {:.0}, deposited {:.0}, left the map {:.0} (cell-heights); imbalance {:.4}%",
            mass.eroded,
            mass.deposited,
            mass.exported,
            100.0 * (mass.eroded - mass.deposited - mass.exported).abs() / moved
        );
        println!("  wrote {} ({}x{})", a.output, a.w, a.h);
    }
}
