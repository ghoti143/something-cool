//! Source text -> tokens.
//!
//! Tokens borrow from the source (identifiers and string bodies are slices)
//! and are handed to the parser one at a time, so lexing allocates nothing.

use crate::error::{Diag, Span};

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Tok<'a> {
    Int(i64),
    Float(f64),
    /// The raw text between the quotes, escapes still in place (they have
    /// been validated; `unescape` turns them into bytes).
    Str(&'a str),
    Ident(&'a str),
    // keywords
    Fn,
    Let,
    If,
    Else,
    While,
    For,
    In,
    Return,
    Break,
    Continue,
    And,
    Or,
    Not,
    // punctuation
    LParen,
    RParen,
    LBrace,
    RBrace,
    LBracket,
    RBracket,
    Comma,
    Colon,
    Semi,
    Arrow,
    DotDot,
    Plus,
    Minus,
    Star,
    Slash,
    Percent,
    Amp,
    Pipe,
    Caret,
    Tilde,
    Shl,
    Shr,
    EqEq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
    Assign,
    PlusEq,
    MinusEq,
    StarEq,
    SlashEq,
    PercentEq,
    Eof,
}

impl<'a> Tok<'a> {
    /// How the token is named in error messages.
    pub fn describe(&self) -> String {
        match self {
            Tok::Int(_) | Tok::Float(_) => "a number".into(),
            Tok::Str(_) => "a string".into(),
            Tok::Ident(s) => format!("`{}`", s),
            Tok::Eof => "the end of the file".into(),
            t => format!("`{}`", t.text()),
        }
    }

    pub fn is_keyword(&self) -> bool {
        matches!(
            self,
            Tok::Fn | Tok::Let | Tok::If | Tok::Else | Tok::While | Tok::For | Tok::In
                | Tok::Return | Tok::Break | Tok::Continue | Tok::And | Tok::Or | Tok::Not
        )
    }

    fn text(&self) -> &'static str {
        match self {
            Tok::Fn => "fn",
            Tok::Let => "let",
            Tok::If => "if",
            Tok::Else => "else",
            Tok::While => "while",
            Tok::For => "for",
            Tok::In => "in",
            Tok::Return => "return",
            Tok::Break => "break",
            Tok::Continue => "continue",
            Tok::And => "and",
            Tok::Or => "or",
            Tok::Not => "not",
            Tok::LParen => "(",
            Tok::RParen => ")",
            Tok::LBrace => "{",
            Tok::RBrace => "}",
            Tok::LBracket => "[",
            Tok::RBracket => "]",
            Tok::Comma => ",",
            Tok::Colon => ":",
            Tok::Semi => ";",
            Tok::Arrow => "->",
            Tok::DotDot => "..",
            Tok::Plus => "+",
            Tok::Minus => "-",
            Tok::Star => "*",
            Tok::Slash => "/",
            Tok::Percent => "%",
            Tok::Amp => "&",
            Tok::Pipe => "|",
            Tok::Caret => "^",
            Tok::Tilde => "~",
            Tok::Shl => "<<",
            Tok::Shr => ">>",
            Tok::EqEq => "==",
            Tok::Ne => "!=",
            Tok::Lt => "<",
            Tok::Le => "<=",
            Tok::Gt => ">",
            Tok::Ge => ">=",
            Tok::Assign => "=",
            Tok::PlusEq => "+=",
            Tok::MinusEq => "-=",
            Tok::StarEq => "*=",
            Tok::SlashEq => "/=",
            Tok::PercentEq => "%=",
            _ => "?",
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Token<'a> {
    pub tok: Tok<'a>,
    pub span: Span,
    /// True when at least one line break separates this token from the
    /// previous one.  The parser uses it to end statements without `;`.
    pub nl: bool,
}

fn keyword(s: &str) -> Option<Tok<'static>> {
    Some(match s {
        "fn" => Tok::Fn,
        "let" => Tok::Let,
        "if" => Tok::If,
        "else" => Tok::Else,
        "while" => Tok::While,
        "for" => Tok::For,
        "in" => Tok::In,
        "return" => Tok::Return,
        "break" => Tok::Break,
        "continue" => Tok::Continue,
        "and" => Tok::And,
        "or" => Tok::Or,
        "not" => Tok::Not,
        _ => return None,
    })
}

fn is_ident_start(c: u8) -> bool {
    c.is_ascii_alphabetic() || c == b'_'
}

fn is_ident(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'_'
}

/// Decode one escape sequence starting after the backslash.  Returns the
/// byte and how many source bytes were used, or `None` if it is not valid.
fn escape(s: &[u8]) -> Option<(u8, usize)> {
    let hex = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
    Some(match *s.first()? {
        b'n' => (b'\n', 1),
        b't' => (b'\t', 1),
        b'r' => (b'\r', 1),
        b'0' => (0, 1),
        b'e' => (0x1B, 1), // ESC, for ANSI terminal sequences
        b'\\' => (b'\\', 1),
        b'"' => (b'"', 1),
        b'\'' => (b'\'', 1),
        b'x' => (hex(*s.get(1)?)? * 16 + hex(*s.get(2)?)?, 3),
        _ => return None,
    })
}

/// Turn the raw body of a string token into bytes.
pub fn unescape(raw: &str) -> Vec<u8> {
    let b = raw.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\' {
            // The lexer has already checked every escape.
            let (c, n) = escape(&b[i + 1..]).expect("escape validated by the lexer");
            out.push(c);
            i += 1 + n;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    out
}

/// A pull lexer: the parser asks for one token at a time, so no token list
/// is ever stored.
pub struct Lexer<'a> {
    src: &'a str,
    i: usize,
    line: u32,
    /// Span of the last real token, for placing end-of-file errors.
    last: Option<Span>,
    /// Number of tokens produced so far.
    pub count: usize,
}

impl<'a> Lexer<'a> {
    pub fn new(src: &'a str) -> Lexer<'a> {
        Lexer { src, i: 0, line: 1, last: None, count: 0 }
    }

    /// The next token; at the end of the input, `Tok::Eof` again and again.
    pub fn next(&mut self) -> Result<Token<'a>, Diag> {
        let src = self.src;
        let b = src.as_bytes();
        let mut i = self.i;
        let mut line = self.line;
        let mut nl = false;
        let err = |pos: usize, len: usize, line: u32, msg: &str| {
            Diag::new(Span { pos: pos as u32, len: len as u32, line }, msg.to_string())
        };

        // Skip blanks and comments.
        while i < b.len() {
            match b[i] {
                b' ' | b'\t' | b'\r' => i += 1,
                b'\n' => {
                    line += 1;
                    nl = true;
                    i += 1;
                }
                b'#' => {
                    while i < b.len() && b[i] != b'\n' {
                        i += 1;
                    }
                }
                _ => break,
            }
        }
        let start = i;
        if i >= b.len() {
            self.i = i;
            self.line = line;
            // Point "unexpected end of file" errors just past the last real
            // token rather than at an empty line after it.
            let span = match self.last {
                Some(t) => Span { pos: t.pos + t.len, len: 1, line: t.line },
                None => Span { pos: i as u32, len: 1, line },
            };
            return Ok(Token { tok: Tok::Eof, span, nl: true });
        }
        let c = b[i];
        let tok = if is_ident_start(c) {
            while i < b.len() && is_ident(b[i]) {
                i += 1;
            }
            let s = &src[start..i];
            keyword(s).unwrap_or(Tok::Ident(s))
        } else if c.is_ascii_digit() {
            if c == b'0' && i + 1 < b.len() && (b[i + 1] | 0x20) == b'x' {
                i += 2;
                let digits = i;
                while i < b.len() && (b[i].is_ascii_hexdigit() || b[i] == b'_') {
                    i += 1;
                }
                let text: String = src[digits..i].chars().filter(|&c| c != '_').collect();
                match u64::from_str_radix(&text, 16) {
                    Ok(v) => Tok::Int(v as i64),
                    Err(_) => {
                        return Err(err(start, i - start, line, "invalid hexadecimal number")
                            .hint("a hex number is `0x` followed by 1 to 16 hex digits"))
                    }
                }
            } else {
                let mut float = false;
                while i < b.len() && (b[i].is_ascii_digit() || b[i] == b'_') {
                    i += 1;
                }
                // A dot only belongs to the number when a digit follows, so
                // that `0..10` lexes as `0`, `..`, `10`.
                if i + 1 < b.len() && b[i] == b'.' && b[i + 1].is_ascii_digit() {
                    float = true;
                    i += 1;
                    while i < b.len() && (b[i].is_ascii_digit() || b[i] == b'_') {
                        i += 1;
                    }
                }
                if i < b.len() && (b[i] | 0x20) == b'e' {
                    let mut k = i + 1;
                    if k < b.len() && (b[k] == b'+' || b[k] == b'-') {
                        k += 1;
                    }
                    if k < b.len() && b[k].is_ascii_digit() {
                        float = true;
                        while k < b.len() && b[k].is_ascii_digit() {
                            k += 1;
                        }
                        i = k;
                    }
                }
                if i < b.len() && is_ident_start(b[i]) {
                    return Err(err(start, i + 1 - start, line, "a name cannot start with a digit"));
                }
                let text = &src[start..i];
                if float {
                    let clean: String = text.chars().filter(|&c| c != '_').collect();
                    Tok::Float(clean.parse::<f64>().map_err(|_| {
                        err(start, i - start, line, "invalid number")
                    })?)
                } else {
                    // Parsed by hand: this is the hot path for big programs.
                    let mut v: i64 = 0;
                    let mut ok = true;
                    for &d in text.as_bytes() {
                        if d == b'_' {
                            continue;
                        }
                        match v.checked_mul(10).and_then(|v| v.checked_add((d - b'0') as i64)) {
                            Some(n) => v = n,
                            None => ok = false,
                        }
                    }
                    if !ok {
                        return Err(err(start, i - start, line, "integer is too large")
                            .hint("integers are 64-bit: the largest is 9223372036854775807"));
                    }
                    Tok::Int(v)
                }
            }
        } else if c == b'"' {
            i += 1;
            loop {
                if i >= b.len() || b[i] == b'\n' {
                    return Err(err(start, 1, line, "this string is never closed")
                        .hint("strings end with `\"` on the same line; use `\\n` for a line break"));
                }
                if b[i] == b'"' {
                    break;
                }
                if b[i] == b'\\' {
                    match escape(&b[i + 1..]) {
                        Some((_, n)) => i += 1 + n,
                        None => {
                            return Err(err(i, 2, line, "unknown escape sequence").hint(
                                "known escapes: \\n \\t \\r \\0 \\e (ESC) \\\\ \\\" \\' \\xNN",
                            ))
                        }
                    }
                } else {
                    i += 1;
                }
            }
            i += 1;
            Tok::Str(&src[start + 1..i - 1])
        } else if c == b'\'' {
            // A character literal is just a small integer.
            i += 1;
            let v = if i < b.len() && b[i] == b'\\' {
                match escape(&b[i + 1..]) {
                    Some((v, n)) => {
                        i += 1 + n;
                        v
                    }
                    None => return Err(err(i, 2, line, "unknown escape sequence")),
                }
            } else if i < b.len() && b[i] != b'\n' && b[i] != b'\'' {
                i += 1;
                b[i - 1]
            } else {
                return Err(err(start, 1, line, "empty character literal"));
            };
            if i >= b.len() || b[i] != b'\'' {
                return Err(err(start, i - start, line, "a character literal holds exactly one byte")
                    .hint("write 'a' for a byte, \"abc\" for a string"));
            }
            i += 1;
            Tok::Int(v as i64)
        } else {
            let next = if i + 1 < b.len() { b[i + 1] } else { 0 };
            let (tok, n) = match (c, next) {
                (b'-', b'>') => (Tok::Arrow, 2),
                (b'.', b'.') => (Tok::DotDot, 2),
                (b'<', b'<') => (Tok::Shl, 2),
                (b'>', b'>') => (Tok::Shr, 2),
                (b'=', b'=') => (Tok::EqEq, 2),
                (b'!', b'=') => (Tok::Ne, 2),
                (b'<', b'=') => (Tok::Le, 2),
                (b'>', b'=') => (Tok::Ge, 2),
                (b'+', b'=') => (Tok::PlusEq, 2),
                (b'-', b'=') => (Tok::MinusEq, 2),
                (b'*', b'=') => (Tok::StarEq, 2),
                (b'/', b'=') => (Tok::SlashEq, 2),
                (b'%', b'=') => (Tok::PercentEq, 2),
                (b'(', _) => (Tok::LParen, 1),
                (b')', _) => (Tok::RParen, 1),
                (b'{', _) => (Tok::LBrace, 1),
                (b'}', _) => (Tok::RBrace, 1),
                (b'[', _) => (Tok::LBracket, 1),
                (b']', _) => (Tok::RBracket, 1),
                (b',', _) => (Tok::Comma, 1),
                (b':', _) => (Tok::Colon, 1),
                (b';', _) => (Tok::Semi, 1),
                (b'+', _) => (Tok::Plus, 1),
                (b'-', _) => (Tok::Minus, 1),
                (b'*', _) => (Tok::Star, 1),
                (b'/', _) => (Tok::Slash, 1),
                (b'%', _) => (Tok::Percent, 1),
                (b'&', _) => (Tok::Amp, 1),
                (b'|', _) => (Tok::Pipe, 1),
                (b'^', _) => (Tok::Caret, 1),
                (b'~', _) => (Tok::Tilde, 1),
                (b'<', _) => (Tok::Lt, 1),
                (b'>', _) => (Tok::Gt, 1),
                (b'=', _) => (Tok::Assign, 1),
                _ => {
                    // Report a whole UTF-8 character, not half of one.
                    let ch = src[start..].chars().next().unwrap();
                    let mut d = err(
                        start,
                        ch.len_utf8(),
                        line,
                        &format!("unexpected character `{}`", ch),
                    );
                    if c == b'!' {
                        d = d.hint("use `not` for logical negation, `!=` for not-equal");
                    } else if c == b'/' {
                        d = d.hint("comments start with `#`");
                    }
                    return Err(d);
                }
            };
            i += n;
            tok
        };
        let span = Span { pos: start as u32, len: (i - start) as u32, line };
        self.i = i;
        self.line = line;
        self.last = Some(span);
        self.count += 1;
        Ok(Token { tok, span, nl })
    }
}

/// Lex a whole source text at once (the parser does not use this; it pulls
/// tokens one by one).
pub fn lex(src: &str) -> Result<Vec<Token<'_>>, Diag> {
    let mut lexer = Lexer::new(src);
    let mut out = Vec::new();
    loop {
        let t = lexer.next()?;
        out.push(t);
        if t.tok == Tok::Eof {
            return Ok(out);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn toks(src: &str) -> Vec<Tok<'_>> {
        lex(src).unwrap().into_iter().map(|t| t.tok).collect()
    }

    #[test]
    fn numbers() {
        assert_eq!(toks("42 0x2A 1_000"), [Tok::Int(42), Tok::Int(42), Tok::Int(1000), Tok::Eof]);
        assert_eq!(toks("1.5 2e3 1.25e-2"), [Tok::Float(1.5), Tok::Float(2000.0), Tok::Float(0.0125), Tok::Eof]);
        assert_eq!(toks("0xFFFFFFFFFFFFFFFF"), [Tok::Int(-1), Tok::Eof]);
    }

    #[test]
    fn a_range_is_not_a_float() {
        assert_eq!(toks("0..10"), [Tok::Int(0), Tok::DotDot, Tok::Int(10), Tok::Eof]);
    }

    #[test]
    fn characters_and_escapes() {
        assert_eq!(toks("'a' '\\n' '\\x41' '\\e'"), [Tok::Int(97), Tok::Int(10), Tok::Int(65), Tok::Int(27), Tok::Eof]);
        assert_eq!(unescape("a\\tb\\x21\\e[0m\\\\"), b"a\tb!\x1b[0m\\");
    }

    #[test]
    fn keywords_names_and_operators() {
        assert_eq!(
            toks("fn f(x) -> int { x <= 1 and not y }"),
            [
                Tok::Fn, Tok::Ident("f"), Tok::LParen, Tok::Ident("x"), Tok::RParen, Tok::Arrow,
                Tok::Ident("int"), Tok::LBrace, Tok::Ident("x"), Tok::Le, Tok::Int(1), Tok::And,
                Tok::Not, Tok::Ident("y"), Tok::RBrace, Tok::Eof
            ]
        );
        assert_eq!(toks("a<<=b"), [Tok::Ident("a"), Tok::Shl, Tok::Assign, Tok::Ident("b"), Tok::Eof]);
    }

    #[test]
    fn comments_and_line_tracking() {
        let t = lex("a # comment\n  b").unwrap();
        assert_eq!(t[0].span.line, 1);
        assert!(!t[0].nl);
        assert_eq!(t[1].span.line, 2);
        assert!(t[1].nl);
        assert_eq!(t[1].span.pos, 14);
    }

    #[test]
    fn errors_point_at_the_problem() {
        let e = lex("let s = \"abc").unwrap_err();
        assert_eq!((e.span.line, e.span.pos), (1, 8));
        let e = lex("x = 1\ny = 99999999999999999999").unwrap_err();
        assert_eq!(e.span.line, 2);
        assert!(e.msg.contains("too large"));
        let e = lex("a ! b").unwrap_err();
        assert!(e.msg.contains('!'));
        let e = lex("\"\\q\"").unwrap_err();
        assert!(e.msg.contains("escape"));
    }
}
