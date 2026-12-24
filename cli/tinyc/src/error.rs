//! Diagnostics: one error type for every phase, rendered with the offending
//! source line and a caret underneath.

/// A region of source text.
#[derive(Clone, Copy, PartialEq, Debug, Default)]
pub struct Span {
    /// Byte offset of the first character.
    pub pos: u32,
    /// Length in bytes.
    pub len: u32,
    /// 1-based line number of the first character.
    pub line: u32,
}

impl Span {
    /// The span from the start of `self` to the end of `other`.
    pub fn to(self, other: Span) -> Span {
        let end = (other.pos + other.len).max(self.pos + self.len);
        Span { pos: self.pos, len: end - self.pos, line: self.line }
    }
}

#[derive(Clone, Debug)]
pub struct Diag {
    pub msg: String,
    pub span: Span,
    pub hint: Option<String>,
    /// True when the error is inside the compiler's built-in prelude rather
    /// than the user's file (which would be a bug in the compiler).
    pub in_prelude: bool,
}

impl Diag {
    pub fn new(span: Span, msg: String) -> Diag {
        Diag { msg, span, hint: None, in_prelude: false }
    }

    pub fn hint(mut self, h: &str) -> Diag {
        self.hint = Some(h.to_string());
        self
    }

    /// 1-based column, counted in characters (not bytes).
    pub fn column(&self, src: &str) -> usize {
        let pos = (self.span.pos as usize).min(src.len());
        let line_start = src[..pos].rfind('\n').map_or(0, |i| i + 1);
        src[line_start..pos].chars().count() + 1
    }

    /// Format the error the way it is shown on the terminal:
    ///
    /// ```text
    /// error: unknown variable `totl`
    ///  --> demo.mote:4:11
    ///   |
    /// 4 |     print(totl)
    ///   |           ^^^^
    ///   = help: did you mean `total`?
    /// ```
    pub fn render(&self, file: &str, src: &str, color: bool) -> String {
        let (red, blue, bold, reset) =
            if color { ("\x1b[1;31m", "\x1b[1;34m", "\x1b[1m", "\x1b[0m") } else { ("", "", "", "") };
        let pos = (self.span.pos as usize).min(src.len());
        let line_start = src[..pos].rfind('\n').map_or(0, |i| i + 1);
        let line_end = src[pos..].find('\n').map_or(src.len(), |i| pos + i);
        // Tabs would make the caret drift, so show them as single spaces.
        let text = src[line_start..line_end].replace('\t', " ").replace('\r', "");
        let col = src[line_start..pos].chars().count();
        // Underline the whole span, but never past the end of the line.
        let span_end = (pos + self.span.len as usize).min(line_end).max(pos);
        let width = src[pos..span_end].chars().count().max(1);
        // Very long lines are shown as a window around the problem.
        const WINDOW: usize = 100;
        let chars: Vec<char> = text.chars().collect();
        let (text, col, width) = if chars.len() > WINDOW + 20 {
            let from = col.saturating_sub(WINDOW / 3).min(chars.len());
            let to = (from + WINDOW).min(chars.len());
            let mut t: String = chars[from..to].iter().collect();
            let mut shift = from;
            if from > 0 {
                t.insert_str(0, "...");
                shift -= 3;
            }
            if to < chars.len() {
                t.push_str("...");
            }
            let col = col - shift;
            (t, col, width.min(to.saturating_sub(from + (col + shift - from).min(to - from)).max(1)))
        } else {
            (text, col, width)
        };
        let line_col = src[line_start..pos].chars().count() + 1;
        let num = self.span.line.to_string();
        let pad = " ".repeat(num.len());

        let mut out = String::new();
        out.push_str(&format!("{red}error{reset}{bold}: {}{reset}\n", self.msg));
        out.push_str(&format!("{pad}{blue}-->{reset} {}:{}:{}\n", file, self.span.line, line_col));
        out.push_str(&format!("{pad} {blue}|{reset}\n"));
        out.push_str(&format!("{blue}{num} |{reset} {}\n", text));
        out.push_str(&format!(
            "{pad} {blue}|{reset} {}{red}{}{reset}\n",
            " ".repeat(col),
            "^".repeat(width)
        ));
        if let Some(h) = &self.hint {
            out.push_str(&format!("{pad} {blue}={reset} {bold}help{reset}: {}\n", h));
        }
        out
    }
}

/// Levenshtein distance, for "did you mean" suggestions.
fn edit_distance(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let mut row: Vec<usize> = (0..=b.len()).collect();
    for i in 1..=a.len() {
        let mut prev = row[0];
        row[0] = i;
        for j in 1..=b.len() {
            let cur = row[j];
            row[j] = if a[i - 1] == b[j - 1] { prev } else { 1 + prev.min(row[j]).min(row[j - 1]) };
            prev = cur;
        }
    }
    row[b.len()]
}

/// The candidate closest to `name`, if any is close enough to be a likely typo.
pub fn suggest<'a>(name: &str, candidates: impl Iterator<Item = &'a str>) -> Option<&'a str> {
    let limit = (name.chars().count() / 3).max(1);
    candidates
        .filter(|c| !c.starts_with("__"))
        .map(|c| (edit_distance(name, c), c))
        .filter(|&(d, _)| d <= limit)
        .min_by_key(|&(d, c)| (d, c))
        .map(|(_, c)| c)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caret_sits_under_the_span() {
        let src = "let a = 1\n    print(totl)\n";
        let d = Diag::new(Span { pos: 20, len: 4, line: 2 }, "unknown variable `totl`".into())
            .hint("did you mean `total`?");
        let text = d.render("demo.mote", src, false);
        let expected = "\
error: unknown variable `totl`
 --> demo.mote:2:11
  |
2 |     print(totl)
  |           ^^^^
  = help: did you mean `total`?
";
        assert_eq!(text, expected);
        assert_eq!(d.column(src), 11);
    }

    #[test]
    fn long_lines_are_shown_as_a_window() {
        let src = format!("let a = 1{} $ 2", " + 1".repeat(200));
        let pos = src.find('$').unwrap() as u32;
        let d = Diag::new(Span { pos, len: 1, line: 1 }, "unexpected character `$`".into());
        let text = d.render("x.mote", &src, false);
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines[1], format!(" --> x.mote:1:{}", pos + 1));
        assert!(lines[3].len() < 130, "{}", lines[3]);
        assert!(lines[3].starts_with("1 | ..."));
        // The caret still sits exactly under the `$`.
        let caret = lines[4].find('^').unwrap();
        assert_eq!(&lines[3][caret..caret + 1], "$");
        // A span longer than the window is clipped to it.
        let d = Diag::new(Span { pos: 8, len: 700, line: 1 }, "too long".into());
        let text = d.render("x.mote", &src, false);
        assert!(text.lines().all(|l| l.len() < 130), "{}", text);
    }

    #[test]
    fn columns_count_characters_not_bytes() {
        let src = "print(\"é\") $";
        let pos = src.find('$').unwrap() as u32;
        let d = Diag::new(Span { pos, len: 1, line: 1 }, "x".into());
        assert_eq!(d.column(src), 12);
    }

    #[test]
    fn suggestions() {
        let names = ["total", "count", "println"];
        assert_eq!(suggest("totl", names.iter().copied()), Some("total"));
        assert_eq!(suggest("printn", names.iter().copied()), Some("println"));
        assert_eq!(suggest("zebra", names.iter().copied()), None);
    }
}
