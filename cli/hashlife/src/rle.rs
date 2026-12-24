//! The run-length-encoded pattern format used by nearly all Life software.
//!
//! ```text
//! #C comment lines
//! x = 3, y = 3, rule = B3/S23
//! bob$2bo$3o!
//! ```
//! `b` is a dead cell, `o` a live one, `$` ends a row, `!` ends the pattern,
//! and a number before any of them repeats it.

use crate::hashlife::Rule;

#[derive(Clone, Debug, PartialEq)]
pub struct Pattern {
    /// Live cells; the pattern's top-left corner is (0, 0).
    pub cells: Vec<(i64, i64)>,
    pub rule: Rule,
    pub comments: Vec<String>,
}

impl Pattern {
    pub fn new(cells: Vec<(i64, i64)>) -> Pattern {
        Pattern { cells, rule: Rule::LIFE, comments: Vec::new() }
    }

    /// (width, height) of the bounding box.
    pub fn size(&self) -> (i64, i64) {
        if self.cells.is_empty() {
            return (0, 0);
        }
        let (x0, x1) = (self.cells.iter().map(|c| c.0).min().unwrap(), self.cells.iter().map(|c| c.0).max().unwrap());
        let (y0, y1) = (self.cells.iter().map(|c| c.1).min().unwrap(), self.cells.iter().map(|c| c.1).max().unwrap());
        (x1 - x0 + 1, y1 - y0 + 1)
    }

    /// Move the pattern so its bounding box is centred on the origin.
    pub fn centred(&self) -> Vec<(i64, i64)> {
        if self.cells.is_empty() {
            return Vec::new();
        }
        let x0 = self.cells.iter().map(|c| c.0).min().unwrap();
        let y0 = self.cells.iter().map(|c| c.1).min().unwrap();
        let (w, h) = self.size();
        self.cells.iter().map(|&(x, y)| (x - x0 - w / 2, y - y0 - h / 2)).collect()
    }
}

/// Parse RLE text.  Also accepts headerless RLE.
pub fn parse(text: &str) -> Result<Pattern, String> {
    let mut rule = Rule::LIFE;
    let mut comments = Vec::new();
    let mut cells = Vec::new();
    let (mut x, mut y) = (0i64, 0i64);
    let mut count: i64 = 0;
    let mut have_count = false;
    let mut seen_header = false;
    let mut done = false;
    for (lineno, raw) in text.lines().enumerate() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix('#') {
            // #C and #c are comments; other # lines (#N name, #O author, #P
            // position...) are kept as comments too rather than dropped.
            comments.push(rest.trim_start_matches(|c| c == 'C' || c == 'c').trim().to_string());
            continue;
        }
        if !seen_header && line.starts_with('x') && line.contains('=') {
            seen_header = true;
            for field in line.split(',') {
                if let Some((k, v)) = field.split_once('=') {
                    if k.trim().eq_ignore_ascii_case("rule") {
                        rule = Rule::parse(v.trim())?;
                    }
                }
            }
            continue;
        }
        if done {
            break;
        }
        for ch in line.chars() {
            match ch {
                '0'..='9' => {
                    count = count
                        .checked_mul(10)
                        .and_then(|c| c.checked_add(ch as i64 - '0' as i64))
                        .filter(|c| *c < 1 << 40)
                        .ok_or_else(|| format!("line {}: run count is too large", lineno + 1))?;
                    have_count = true;
                }
                'b' | 'o' | '$' | '.' | 'A'..='Z' => {
                    let n = if have_count { count } else { 1 };
                    match ch {
                        'b' | '.' => x += n,
                        '$' => {
                            y += n;
                            x = 0;
                        }
                        // Multi-state files use A, B, ...; treat any as alive.
                        _ => {
                            if n > 50_000_000 || cells.len() as i64 + n > 50_000_000 {
                                return Err(format!("line {}: pattern has too many live cells", lineno + 1));
                            }
                            for i in 0..n {
                                cells.push((x + i, y));
                            }
                            x += n;
                        }
                    }
                    count = 0;
                    have_count = false;
                }
                '!' => {
                    done = true;
                    break;
                }
                c if c.is_whitespace() => {}
                c => return Err(format!("line {}: unexpected character '{}' in RLE data", lineno + 1, c)),
            }
        }
    }
    if !done {
        return Err("RLE data has no terminating '!'".to_string());
    }
    Ok(Pattern { cells, rule, comments })
}

/// Write a pattern as RLE with lines of at most 70 characters.  The cells are
/// shifted so the bounding box starts at (0, 0).
pub fn write(p: &Pattern) -> String {
    let mut out = String::new();
    for c in &p.comments {
        out.push_str(&format!("#C {}\n", c));
    }
    let (w, h) = p.size();
    out.push_str(&format!("x = {}, y = {}, rule = {}\n", w, h, p.rule.name()));
    let mut cells = p.cells.clone();
    cells.sort_by_key(|&(x, y)| (y, x));
    cells.dedup();
    let x0 = cells.iter().map(|c| c.0).min().unwrap_or(0);
    let y0 = cells.first().map(|c| c.1).unwrap_or(0);

    // Collect (count, tag) runs, then lay them out in lines.
    let mut runs: Vec<(i64, char)> = Vec::new();
    let push = |n: i64, tag: char, runs: &mut Vec<(i64, char)>| {
        if n <= 0 {
            return;
        }
        match runs.last_mut() {
            Some(last) if last.1 == tag => last.0 += n,
            _ => runs.push((n, tag)),
        }
    };
    let (mut cx, mut cy) = (0i64, 0i64);
    for &(x, y) in &cells {
        let (x, y) = (x - x0, y - y0);
        if y != cy {
            push(y - cy, '$', &mut runs);
            cy = y;
            cx = 0;
        }
        push(x - cx, 'b', &mut runs);
        push(1, 'o', &mut runs);
        cx = x + 1;
    }
    let mut line = String::new();
    for (n, tag) in runs {
        let item = if n == 1 { tag.to_string() } else { format!("{}{}", n, tag) };
        if line.len() + item.len() > 69 {
            out.push_str(&line);
            out.push('\n');
            line.clear();
        }
        line.push_str(&item);
    }
    line.push('!');
    out.push_str(&line);
    out.push('\n');
    out
}

/// Parse the older Life 1.05 format (`#P x y` blocks of `.` and `*`).  Only
/// used to import classic patterns that were published in that format.
pub fn parse_life105(text: &str) -> Result<Pattern, String> {
    let mut cells = Vec::new();
    let mut comments = Vec::new();
    let (mut bx, mut by, mut row) = (0i64, 0i64, 0i64);
    for line in text.lines() {
        let line = line.trim_end();
        if let Some(rest) = line.strip_prefix("#D") {
            comments.push(rest.trim().to_string());
        } else if let Some(rest) = line.strip_prefix("#P") {
            let mut it = rest.split_whitespace().map(|v| v.parse::<i64>());
            bx = it.next().unwrap_or(Ok(0)).map_err(|e| e.to_string())?;
            by = it.next().unwrap_or(Ok(0)).map_err(|e| e.to_string())?;
            row = 0;
        } else if line.starts_with('#') {
            continue;
        } else {
            for (i, ch) in line.chars().enumerate() {
                if ch == '*' {
                    cells.push((bx + i as i64, by + row));
                }
            }
            row += 1;
        }
    }
    Ok(Pattern { cells, rule: Rule::LIFE, comments })
}
