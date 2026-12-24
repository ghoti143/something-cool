//! The Hashlife engine behind plain C-style functions, for WebAssembly.
//!
//! The engine, the pattern files, the RLE reader and the density colouring are
//! the very same modules the command-line program uses. All this file adds is
//! a camera and a way to hand strings and pixels to JavaScript.

use hashlife::bigint::group_digits;
use hashlife::hashlife::{Rule, Universe, MAX_STEP_LOG2};
use hashlife::render::{colour, raster, View, MAX_ZOOM, MIN_ZOOM};
use hashlife::{patterns, rle};
use std::cell::RefCell;

struct App {
    u: Universe,
    view: View,
    pixels: Vec<u8>,
    text: String,
}

thread_local! {
    static APP: RefCell<Option<App>> = const { RefCell::new(None) };
    static INPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

fn with<T>(f: impl FnOnce(&mut App) -> T) -> T {
    APP.with(|a| {
        let mut a = a.borrow_mut();
        f(a.get_or_insert_with(|| App {
            u: Universe::new(Rule::LIFE),
            view: View { cx: 0, cy: 0, zoom: 0 },
            pixels: Vec::new(),
            text: String::new(),
        }))
    })
}

/// A buffer of `n` bytes for the page to write a string into.
#[no_mangle]
pub extern "C" fn input(n: usize) -> *mut u8 {
    INPUT.with(|i| {
        let mut i = i.borrow_mut();
        i.clear();
        i.resize(n, 0);
        i.as_mut_ptr()
    })
}

/// Load the pattern named (or written out as RLE) in the input buffer.
/// Returns 1 on success; on failure `text` holds the reason.
#[no_mangle]
pub extern "C" fn load(is_rle: i32, seed: u32) -> i32 {
    let spec = INPUT.with(|i| String::from_utf8_lossy(&i.borrow()).into_owned());
    let pattern = if is_rle != 0 { rle::parse(&spec) } else { patterns::load(&spec, seed as u64) };
    with(|a| match pattern {
        Ok(p) => {
            let mut u = Universe::new(p.rule);
            // A browser tab has less room than a terminal: collect garbage early.
            u.set_gc_limit(6_000_000);
            u.set_cells(&p.centred());
            a.u = u;
            a.text = String::new();
            1
        }
        Err(e) => {
            a.text = e;
            0
        }
    })
}

/// Generations per step, as a power of two.
#[no_mangle]
pub extern "C" fn set_speed(log2: u32) -> i32 {
    with(|a| a.u.set_step_log2(log2.min(MAX_STEP_LOG2)).is_ok() as i32)
}

#[no_mangle]
pub extern "C" fn step() -> i32 {
    with(|a| match a.u.step() {
        Ok(()) => 1,
        Err(e) => {
            a.text = e;
            0
        }
    })
}

#[no_mangle]
pub extern "C" fn fit(w: usize, h: usize) {
    with(|a| {
        let b = a.u.bounds();
        a.view = View::fit(b, w, h, -3);
    })
}

/// Move the picture by a number of pixels.
#[no_mangle]
pub extern "C" fn pan(dx: f64, dy: f64) {
    with(|a| {
        let cells = |d: f64| if a.view.zoom >= 0 { (d as i128) << a.view.zoom } else { (d / (1 << -a.view.zoom) as f64) as i128 };
        let (x, y) = (cells(dx), cells(dy));
        a.view.cx -= x;
        a.view.cy -= y;
    })
}

/// Zoom by `delta` levels, keeping the cell under pixel (x, y), measured from
/// the centre of the picture, where it is.
#[no_mangle]
pub extern "C" fn zoom(delta: i32, x: f64, y: f64) {
    pan(-x, -y);
    with(|a| a.view.zoom = (a.view.zoom + delta).clamp(MIN_ZOOM, MAX_ZOOM));
    pan(x, y);
}

#[no_mangle]
pub extern "C" fn zoom_level() -> i32 {
    with(|a| a.view.zoom)
}

/// Draw `w` x `h` pixels of RGBA and return where they are.
#[no_mangle]
pub extern "C" fn draw(w: usize, h: usize) -> *const u8 {
    with(|a| {
        let values = raster(&mut a.u, a.view, w, h);
        a.pixels.clear();
        a.pixels.extend(values.iter().flat_map(|&v| {
            let c = colour(v);
            [c[0], c[1], c[2], 255]
        }));
        a.pixels.as_ptr()
    })
}

/// Fill `text` with "generation|population|width|height|nodes|megabytes".
#[no_mangle]
pub extern "C" fn stats() {
    with(|a| {
        let size = |v: u128| if v < 10_000_000 { group_digits(&v.to_string()) } else { format!("{:.2e}", v as f64) };
        let (w, h) = a.u.bounds().map_or((0, 0), |b| (b.width(), b.height()));
        a.text = format!(
            "{}|{}|{}|{}|{}|{:.0}",
            group_digits(&a.u.generation().to_string()),
            group_digits(&a.u.population().to_string()),
            size(w),
            size(h),
            group_digits(&a.u.node_count().to_string()),
            a.u.memory_bytes() as f64 / 1e6,
        );
    })
}

#[no_mangle]
pub extern "C" fn text_ptr() -> *const u8 {
    with(|a| a.text.as_ptr())
}

#[no_mangle]
pub extern "C" fn text_len() -> usize {
    with(|a| a.text.len())
}
