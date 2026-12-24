//! The full-screen terminal explorer, and the frame composer it shares with
//! the non-interactive `frame` command.
//!
//! No terminal library is used.  Raw mode is switched on and off by running
//! the system's `stty` (present on every Unix), the screen is drawn with
//! plain ANSI escape sequences, and keys are read byte by byte on a helper
//! thread so the main loop can keep animating while it waits.

use crate::bigint::group_digits;
use crate::hashlife::{NodeId, Universe, MAX_STEP_LOG2};
use crate::render::{colour, raster, View, BACKGROUND};
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

/// How pixels are packed into character cells.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Glyphs {
    /// "▀" with separate foreground and background colours: 1x2 pixels per
    /// character, each with its own colour.  Best for density maps.
    HalfBlock,
    /// Braille dots: 2x4 pixels per character, one colour per character.
    /// Four times the resolution, best when zoomed in.
    Braille,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ColourMode {
    /// 24-bit colour escapes (most modern terminals).
    True,
    /// The 6x6x6 cube of the 256-colour palette.
    Ansi256,
    /// No colour at all.
    Mono,
}

/// Pixel dimensions of the picture area for a terminal of this size (two
/// rows are kept for the status lines).
pub fn picture_size(cols: usize, rows: usize, glyphs: Glyphs) -> (usize, usize) {
    let body = rows.saturating_sub(2);
    match glyphs {
        Glyphs::HalfBlock => (cols, body * 2),
        Glyphs::Braille => (cols * 2, body * 4),
    }
}

fn fg(out: &mut String, c: [u8; 3], mode: ColourMode) {
    match mode {
        ColourMode::True => out.push_str(&format!("\x1b[38;2;{};{};{}m", c[0], c[1], c[2])),
        ColourMode::Ansi256 => out.push_str(&format!("\x1b[38;5;{}m", cube(c))),
        ColourMode::Mono => {}
    }
}

fn bg(out: &mut String, c: [u8; 3], mode: ColourMode) {
    match mode {
        ColourMode::True => out.push_str(&format!("\x1b[48;2;{};{};{}m", c[0], c[1], c[2])),
        ColourMode::Ansi256 => out.push_str(&format!("\x1b[48;5;{}m", cube(c))),
        ColourMode::Mono => {}
    }
}

fn cube(c: [u8; 3]) -> u32 {
    let q = |v: u8| (v as u32 * 5 + 127) / 255;
    16 + 36 * q(c[0]) + 6 * q(c[1]) + q(c[2])
}

/// Draw the picture rows (no status lines) as text.  Rows are separated by
/// `newline`, which is "\r\n" on a raw terminal.
pub fn compose_picture(
    u: &mut Universe,
    view: View,
    cols: usize,
    body_rows: usize,
    glyphs: Glyphs,
    mode: ColourMode,
    newline: &str,
) -> String {
    let (pw, ph) = picture_size(cols, body_rows + 2, glyphs);
    let px = raster(u, view, pw, ph);
    let mut out = String::with_capacity(cols * body_rows * 8);
    for row in 0..body_rows {
        // Colour escapes are only emitted when the colour changes, which
        // keeps a mostly empty frame down to a few kilobytes.
        let mut cur_fg: Option<[u8; 3]> = None;
        let mut cur_bg: Option<[u8; 3]> = None;
        for col in 0..cols {
            match glyphs {
                Glyphs::HalfBlock => {
                    let top = px[row * 2 * pw + col];
                    let bottom = px[(row * 2 + 1) * pw + col];
                    if mode == ColourMode::Mono {
                        out.push(match (top > 0.0, bottom > 0.0) {
                            (true, true) => '█',
                            (true, false) => '▀',
                            (false, true) => '▄',
                            (false, false) => ' ',
                        });
                        continue;
                    }
                    let (ct, cb) = (colour(top), colour(bottom));
                    if cur_bg != Some(cb) {
                        bg(&mut out, cb, mode);
                        cur_bg = Some(cb);
                    }
                    if top <= 0.0 && bottom <= 0.0 {
                        out.push(' ');
                    } else {
                        if cur_fg != Some(ct) {
                            fg(&mut out, ct, mode);
                            cur_fg = Some(ct);
                        }
                        out.push('▀');
                    }
                }
                Glyphs::Braille => {
                    // Dot numbering of the Unicode braille block.
                    const BITS: [[u32; 2]; 4] = [[0x01, 0x08], [0x02, 0x10], [0x04, 0x20], [0x40, 0x80]];
                    let mut bits = 0;
                    let mut best = 0f32;
                    for dy in 0..4 {
                        for dx in 0..2 {
                            let v = px[(row * 4 + dy) * pw + col * 2 + dx];
                            if v > 0.0 {
                                bits |= BITS[dy][dx];
                                best = best.max(v);
                            }
                        }
                    }
                    if cur_bg != Some(BACKGROUND) {
                        bg(&mut out, BACKGROUND, mode);
                        cur_bg = Some(BACKGROUND);
                    }
                    if bits == 0 {
                        out.push(' ');
                    } else {
                        let c = colour(best);
                        if cur_fg != Some(c) {
                            fg(&mut out, c, mode);
                            cur_fg = Some(c);
                        }
                        out.push(char::from_u32(0x2800 + bits).unwrap());
                    }
                }
            }
        }
        if mode != ColourMode::Mono {
            out.push_str("\x1b[0m");
        }
        out.push_str(newline);
    }
    out
}

/// "2^k" for small k written out in full: 1, 2, 4, ... 1024, then 2^11.
fn pow2_label(k: u32) -> String {
    if k <= 10 {
        format!("{}", 1u32 << k)
    } else {
        format!("2^{}", k)
    }
}

pub fn zoom_label(zoom: i32) -> String {
    if zoom >= 0 {
        format!("1 px = {} cells", pow2_label(zoom as u32))
    } else {
        format!("1 cell = {} px", 1 << -zoom)
    }
}

pub fn memory_label(bytes: usize) -> String {
    if bytes >= 1 << 30 {
        format!("{:.2} GB", bytes as f64 / (1u64 << 30) as f64)
    } else {
        format!("{:.1} MB", bytes as f64 / (1 << 20) as f64)
    }
}

/// One status line describing the universe.
pub fn status_line(u: &mut Universe, view: View, extra: &str) -> String {
    let pop = u.population();
    format!(
        " gen {}  pop {}  step {}  {}  nodes {}  {}{}",
        u.generation().approx(),
        pop.approx(),
        pow2_label(u.step_log2()),
        zoom_label(view.zoom),
        group_digits(&u.node_count().to_string()),
        memory_label(u.memory_bytes()),
        extra
    )
}

/// Cut or pad a line to exactly `cols` characters.
fn fit_width(s: &str, cols: usize) -> String {
    let mut out: String = s.chars().take(cols).collect();
    let n = out.chars().count();
    out.extend(std::iter::repeat(' ').take(cols - n));
    out
}

// ---------------------------------------------------------------- terminal

/// Puts the terminal in raw mode on creation and restores it when dropped,
/// including when the program panics.
struct RawTerminal {
    saved: String,
}

fn stty(args: &[&str]) -> Result<String, String> {
    let out = Command::new("stty")
        .args(args)
        .stdin(Stdio::inherit())
        .stderr(Stdio::null())
        .output()
        .map_err(|e| format!("could not run stty: {}", e))?;
    if !out.status.success() {
        return Err("standard input is not a terminal".to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

impl RawTerminal {
    fn enter() -> Result<RawTerminal, String> {
        let saved = stty(&["-g"]).map_err(|e| {
            format!("{} (the viewer needs an interactive terminal; try `hashlife frame` for a one-off picture)", e)
        })?;
        // No line buffering, no echo, and deliver Ctrl-C as a byte so we can
        // leave the screen tidy ourselves.  Output post-processing is off
        // because every line break we send is already "\r\n".
        stty(&["-icanon", "-echo", "-isig", "-ixon", "-opost", "min", "1", "time", "0"])?;
        // Alternate screen, hidden cursor, no line wrap.
        print!("\x1b[?1049h\x1b[?25l\x1b[?7l");
        let _ = std::io::stdout().flush();
        Ok(RawTerminal { saved })
    }

    fn size() -> (usize, usize) {
        let parsed = stty(&["size"]).ok().and_then(|s| {
            let mut it = s.split_whitespace().map(|v| v.parse::<usize>().ok());
            Some((it.next()??, it.next()??))
        });
        match parsed {
            Some((rows, cols)) if rows >= 4 && cols >= 10 => (cols, rows),
            _ => (80, 24),
        }
    }
}

impl Drop for RawTerminal {
    fn drop(&mut self) {
        print!("\x1b[0m\x1b[?7h\x1b[?25h\x1b[?1049l");
        let _ = std::io::stdout().flush();
        let _ = stty(&[&self.saved]);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Key {
    Left,
    Right,
    Up,
    Down,
    Char(u8),
    Quit,
}

/// Translate raw bytes into keys.  Arrow keys arrive as ESC [ A..D (or
/// ESC O A..D).  An escape sequence can be split across two reads, so an
/// unfinished one is left in `pending` for the next call.
fn decode_keys(pending: &mut Vec<u8>, out: &mut Vec<Key>) {
    let bytes = std::mem::take(pending);
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == 0x1b {
            if i + 1 >= bytes.len() || ((bytes[i + 1] == b'[' || bytes[i + 1] == b'O') && i + 2 >= bytes.len()) {
                pending.extend_from_slice(&bytes[i..]);
                return;
            }
            if bytes[i + 1] == b'[' || bytes[i + 1] == b'O' {
                match bytes[i + 2] {
                    b'A' => out.push(Key::Up),
                    b'B' => out.push(Key::Down),
                    b'C' => out.push(Key::Right),
                    b'D' => out.push(Key::Left),
                    _ => {}
                }
                i += 3;
                continue;
            }
            // ESC followed by something else: ignore the ESC.
        } else if b == 3 || b == 4 || b == b'q' || b == b'Q' {
            out.push(Key::Quit);
        } else {
            out.push(Key::Char(b));
        }
        i += 1;
    }
}

pub struct ViewOptions {
    pub glyphs: Glyphs,
    pub colour: ColourMode,
    pub paused: bool,
    pub zoom: Option<i32>,
    /// Title shown in the status bar.
    pub name: String,
}

const HELP: &str = " arrows/hjkl pan  +/- zoom  ]/[ step x2,/2  space pause  s step  f fit  a auto-fit  b braille  r reset  q quit";

/// Run the interactive explorer until the user quits.
pub fn run(u: &mut Universe, opts: ViewOptions) -> Result<(), String> {
    let start: NodeId = u.root();
    let start_generation = u.generation().clone();
    u.save(start);
    let mut glyphs = opts.glyphs;
    let mut paused = opts.paused;
    let mut auto_fit = false;
    let mut message = String::new();

    let term = RawTerminal::enter()?;
    let (mut cols, mut rows) = RawTerminal::size();
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut stdin = std::io::stdin().lock();
        let mut buf = [0u8; 64];
        loop {
            match stdin.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if tx.send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
            }
        }
    });

    // The braille grid is finer, so allow one more level of zooming in there.
    let min_zoom = -3;
    let fit = |u: &mut Universe, cols: usize, rows: usize, glyphs: Glyphs| -> View {
        let (pw, ph) = picture_size(cols, rows, glyphs);
        let b = u.bounds();
        View::fit(b, pw, ph, min_zoom)
    };
    let mut view = fit(u, cols, rows, glyphs);
    if let Some(z) = opts.zoom {
        view.zoom = z.clamp(min_zoom, 120);
    }

    let frame_time = Duration::from_millis(33);
    let mut last_size_check = Instant::now();
    let mut step_ms = 0f64;
    let mut dirty = true;
    let mut keys = Vec::new();
    let mut pending: Vec<u8> = Vec::new();
    let mut stdout = std::io::stdout();
    'main: loop {
        let frame_start = Instant::now();
        let mut single = false;
        for key in keys.drain(..) {
            dirty = true;
            let (pw, ph) = picture_size(cols, rows, glyphs);
            // Pan by an eighth of the picture (capital letters: half).
            let unit = |pixels: usize, big: bool| -> i128 {
                let p = (pixels / if big { 2 } else { 8 }).max(1) as i128;
                if view.zoom >= 0 { p << view.zoom } else { (p >> -view.zoom).max(1) }
            };
            let limit = 1i128 << 124;
            match key {
                Key::Quit => break 'main,
                Key::Left | Key::Char(b'h') => view.cx = (view.cx - unit(pw, false)).max(-limit),
                Key::Right | Key::Char(b'l') => view.cx = (view.cx + unit(pw, false)).min(limit),
                Key::Up | Key::Char(b'k') => view.cy = (view.cy - unit(ph, false)).max(-limit),
                Key::Down | Key::Char(b'j') => view.cy = (view.cy + unit(ph, false)).min(limit),
                Key::Char(b'H') => view.cx = (view.cx - unit(pw, true)).max(-limit),
                Key::Char(b'L') => view.cx = (view.cx + unit(pw, true)).min(limit),
                Key::Char(b'K') => view.cy = (view.cy - unit(ph, true)).max(-limit),
                Key::Char(b'J') => view.cy = (view.cy + unit(ph, true)).min(limit),
                Key::Char(b'+') | Key::Char(b'=') | Key::Char(b'i') => {
                    view.zoom = (view.zoom - 1).max(min_zoom);
                    auto_fit = false;
                }
                Key::Char(b'-') | Key::Char(b'_') | Key::Char(b'o') => {
                    view.zoom = (view.zoom + 1).min(120);
                    auto_fit = false;
                }
                Key::Char(b']') | Key::Char(b'.') | Key::Char(b'>') => {
                    if u.step_log2() < MAX_STEP_LOG2 {
                        let _ = u.set_step_log2(u.step_log2() + 1);
                    }
                }
                Key::Char(b'[') | Key::Char(b',') | Key::Char(b'<') => {
                    if u.step_log2() > 0 {
                        let _ = u.set_step_log2(u.step_log2() - 1);
                    }
                }
                Key::Char(b' ') | Key::Char(b'p') => {
                    paused = !paused;
                    message.clear();
                }
                Key::Char(b's') | Key::Char(b'\r') | Key::Char(b'\n') => {
                    single = true;
                    paused = true;
                }
                Key::Char(b'f') => view = fit(u, cols, rows, glyphs),
                Key::Char(b'a') => auto_fit = !auto_fit,
                Key::Char(b'c') => {
                    view.cx = 0;
                    view.cy = 0;
                }
                Key::Char(b'b') => {
                    glyphs = if glyphs == Glyphs::Braille { Glyphs::HalfBlock } else { Glyphs::Braille };
                    // Keep the same area on screen: braille has twice the
                    // pixels per character, so shift zoom by one level.
                    view.zoom = if glyphs == Glyphs::Braille { view.zoom - 1 } else { view.zoom + 1 }.clamp(min_zoom, 120);
                }
                Key::Char(b'r') => {
                    u.restore(start, start_generation.clone());
                    view = fit(u, cols, rows, glyphs);
                    message.clear();
                }
                Key::Char(b'g') => u.gc(),
                _ => dirty = false,
            }
        }

        if !paused || single {
            let t = Instant::now();
            match u.step() {
                Ok(()) => step_ms = t.elapsed().as_secs_f64() * 1000.0,
                Err(e) => {
                    paused = true;
                    message = format!("  [{}]", e);
                }
            }
            dirty = true;
        }

        if last_size_check.elapsed() > Duration::from_millis(400) {
            last_size_check = Instant::now();
            let size = RawTerminal::size();
            if size != (cols, rows) {
                (cols, rows) = size;
                print!("\x1b[2J");
                dirty = true;
            }
        }

        if dirty {
            if auto_fit {
                view = fit(u, cols, rows, glyphs);
            }
            let body = rows.saturating_sub(2);
            let mut frame = String::from("\x1b[H");
            frame.push_str(&compose_picture(u, view, cols, body, glyphs, opts.colour, "\r\n"));
            // State comes first so it survives truncation on narrow screens.
            let state = format!("{}{}", if paused { "paused" } else { "running" }, if auto_fit { " auto-fit" } else { "" });
            let extra = format!("  {:.1} ms/step{}", step_ms, message);
            let status = format!(" {} [{}]{}", opts.name, state, status_line(u, view, &extra));
            frame.push_str("\x1b[0;7m");
            frame.push_str(&fit_width(&status, cols));
            frame.push_str("\x1b[0m\r\n\x1b[2m");
            frame.push_str(&fit_width(HELP, cols));
            frame.push_str("\x1b[0m");
            let _ = stdout.write_all(frame.as_bytes());
            let _ = stdout.flush();
            dirty = false;
        }

        // Sleep out the rest of the frame, waking early for a key press.
        let wait = if paused { Duration::from_millis(200) } else { frame_time.saturating_sub(frame_start.elapsed()) };
        match rx.recv_timeout(wait) {
            Ok(bytes) => pending.extend_from_slice(&bytes),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
        while let Ok(bytes) = rx.try_recv() {
            pending.extend_from_slice(&bytes);
        }
        decode_keys(&mut pending, &mut keys);
    }
    drop(term);
    Ok(())
}
