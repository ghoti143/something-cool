//! Tokens -> syntax tree, by recursive descent.
//!
//! Statements need no terminator: a statement ends where the next token
//! cannot continue it.  The one rule to remember is that a line starting
//! with `-`, `(` or `[` begins a new statement instead of continuing the
//! previous line (all other binary operators may start a continuation line).

use crate::ast::*;
use crate::error::{Diag, Span};
use crate::lexer::{unescape, Lexer, Tok, Token};

type R<T> = Result<T, Diag>;

/// Deeper nesting than this is refused, so that hostile input cannot
/// overflow the compiler's own stack.
const MAX_DEPTH: u32 = 150;
/// Limit on nested blocks, where each branch of an `else if` chain counts as
/// one level.
const MAX_BLOCKS: u32 = 500;
/// Tallest expression tree accepted (see `Expr::depth`).
const MAX_HEIGHT: u32 = 1000;

pub struct Parser<'a> {
    lexer: Lexer<'a>,
    /// The token being looked at, and the span of the one before it.
    tok: Token<'a>,
    prev: Span,
    /// A lexical error met while reading ahead.  The parser then sees an
    /// end-of-file, and this error is reported in place of whatever the
    /// parser makes of that.
    lex_error: Option<Diag>,
    /// Stack slots needed by the function (or top-level code) being parsed.
    slots: u32,
    /// Block nesting depth; 0 means directly at the top level of a file or
    /// of a function body.
    block_depth: u32,
    in_fn: bool,
    saw_value_return: bool,
    expr_depth: u32,
    globals: u32,
    uses_args: bool,
}

/// Parse a whole source file.  Also returns the number of tokens read.
pub fn parse(src: &str) -> R<(Program<'_>, usize)> {
    let mut lexer = Lexer::new(src);
    let (tok, lex_error) = match lexer.next() {
        Ok(t) => (t, None),
        Err(d) => (Token { tok: Tok::Eof, span: d.span, nl: true }, Some(d)),
    };
    let mut p = Parser {
        lexer,
        tok,
        prev: Span::default(),
        lex_error,
        slots: 0,
        block_depth: 0,
        in_fn: false,
        saw_value_return: false,
        expr_depth: 0,
        globals: 0,
        uses_args: false,
    };
    let result = p.program();
    match p.lex_error.take() {
        Some(d) => Err(d),
        None => result.map(|prog| (prog, p.lexer.count)),
    }
}

fn err<T>(span: Span, msg: impl Into<String>) -> R<T> {
    Err(Diag::new(span, msg.into()))
}

/// Binary operators and their binding strength (higher binds tighter).
fn binop(t: Tok) -> Option<(BinOp, u8)> {
    Some(match t {
        Tok::Or => (BinOp::Or, 1),
        Tok::And => (BinOp::And, 2),
        // 3 is `not`
        Tok::EqEq => (BinOp::Eq, 4),
        Tok::Ne => (BinOp::Ne, 4),
        Tok::Lt => (BinOp::Lt, 4),
        Tok::Le => (BinOp::Le, 4),
        Tok::Gt => (BinOp::Gt, 4),
        Tok::Ge => (BinOp::Ge, 4),
        Tok::Pipe => (BinOp::BitOr, 5),
        Tok::Caret => (BinOp::BitXor, 6),
        Tok::Amp => (BinOp::BitAnd, 7),
        Tok::Shl => (BinOp::Shl, 8),
        Tok::Shr => (BinOp::Shr, 8),
        Tok::Plus => (BinOp::Add, 9),
        Tok::Minus => (BinOp::Sub, 9),
        Tok::Star => (BinOp::Mul, 10),
        Tok::Slash => (BinOp::Div, 10),
        Tok::Percent => (BinOp::Mod, 10),
        _ => return None,
    })
}

/// Evaluate an integer operation at compile time, when that is safe.
pub fn fold_int(op: BinOp, a: i64, b: i64) -> Option<i64> {
    Some(match op {
        BinOp::Add => a.wrapping_add(b),
        BinOp::Sub => a.wrapping_sub(b),
        BinOp::Mul => a.wrapping_mul(b),
        // Division by zero is left in the program so it is reported properly.
        BinOp::Div if b != 0 => a.wrapping_div(b),
        BinOp::Mod if b != 0 => a.wrapping_rem(b),
        BinOp::BitAnd => a & b,
        BinOp::BitOr => a | b,
        BinOp::BitXor => a ^ b,
        BinOp::Shl => a.wrapping_shl(b as u32 & 63),
        BinOp::Shr => a.wrapping_shr(b as u32 & 63),
        BinOp::Eq => (a == b) as i64,
        BinOp::Ne => (a != b) as i64,
        BinOp::Lt => (a < b) as i64,
        BinOp::Le => (a <= b) as i64,
        BinOp::Gt => (a > b) as i64,
        BinOp::Ge => (a >= b) as i64,
        _ => return None,
    })
}

fn fold_float(op: BinOp, a: f64, b: f64) -> Option<f64> {
    Some(match op {
        BinOp::Add => a + b,
        BinOp::Sub => a - b,
        BinOp::Mul => a * b,
        BinOp::Div => a / b,
        _ => return None,
    })
}

fn binary<'a>(op: BinOp, l: Expr<'a>, r: Expr<'a>) -> Expr<'a> {
    let span = l.span.to(r.span);
    let folded = match (&l.kind, &r.kind) {
        (ExprKind::Int(a), ExprKind::Int(b)) => fold_int(op, *a, *b).map(ExprKind::Int),
        (ExprKind::Float(a), ExprKind::Float(b)) => fold_float(op, *a, *b).map(ExprKind::Float),
        (ExprKind::Int(a), ExprKind::Float(b)) => fold_float(op, *a as f64, *b).map(ExprKind::Float),
        (ExprKind::Float(a), ExprKind::Int(b)) => fold_float(op, *a, *b as f64).map(ExprKind::Float),
        _ => None,
    };
    match folded {
        Some(kind) => Expr { kind, span, depth: 1 },
        None => {
            let depth = l.depth.max(r.depth) + 1;
            Expr { kind: ExprKind::Binary(op, Box::new(l), Box::new(r)), span, depth }
        }
    }
}

impl<'a> Parser<'a> {
    fn program(&mut self) -> R<Program<'a>> {
        let mut prog = Program::default();
        while self.peek() != Tok::Eof {
            if self.peek() == Tok::Fn {
                let f = self.function()?;
                prog.funcs.push(f);
            } else {
                let s = self.statement()?;
                prog.top.push(s);
            }
        }
        prog.top_slots = self.slots;
        prog.globals = self.globals;
        prog.uses_args = self.uses_args;
        Ok(prog)
    }

    fn peek(&self) -> Tok<'a> {
        self.tok.tok
    }

    fn cur(&self) -> Token<'a> {
        self.tok
    }

    /// Consume the current token and return it.
    fn advance(&mut self) -> Token<'a> {
        let t = self.tok;
        if t.tok != Tok::Eof {
            self.prev = t.span;
            self.tok = match self.lexer.next() {
                Ok(next) => next,
                Err(d) => {
                    // Pretend the file ends here; `parse` reports `d`.
                    let eof = Token { tok: Tok::Eof, span: d.span, nl: true };
                    self.lex_error.get_or_insert(d);
                    eof
                }
            };
        }
        t
    }

    fn eat(&mut self, t: Tok<'a>) -> bool {
        if self.peek() == t {
            self.advance();
            true
        } else {
            false
        }
    }

    fn expect(&mut self, t: Tok<'a>, what: &str) -> R<Token<'a>> {
        if self.peek() == t {
            Ok(self.advance())
        } else {
            let c = self.cur();
            err(c.span, format!("expected {}, found {}", what, c.tok.describe()))
        }
    }

    fn ident(&mut self, what: &str) -> R<(&'a str, Span)> {
        let c = self.cur();
        match c.tok {
            Tok::Ident(s) => {
                self.advance();
                Ok((s, c.span))
            }
            t => {
                let d = Diag::new(c.span, format!("expected {}, found {}", what, t.describe()));
                // A keyword where a name should be deserves a clearer hint.
                Err(if t.is_keyword() {
                    d.hint("this word is reserved by the language; pick another name")
                } else {
                    d
                })
            }
        }
    }

    fn ty(&mut self) -> R<Type> {
        let c = self.cur();
        let bad = || {
            Diag::new(c.span, format!("expected a type, found {}", c.tok.describe()))
                .hint("the types are: int, float, str, bytes, [int], [float]")
        };
        if self.eat(Tok::LBracket) {
            let (name, _) = self.ident("`int` or `float`").map_err(|_| bad())?;
            let t = match name {
                "int" => Type::Ints,
                "float" => Type::Floats,
                _ => return Err(bad()),
            };
            self.expect(Tok::RBracket, "`]`")?;
            return Ok(t);
        }
        let t = match c.tok {
            Tok::Ident("int") => Type::Int,
            Tok::Ident("float") => Type::Float,
            Tok::Ident("str") => Type::Str,
            Tok::Ident("bytes") => Type::Bytes,
            _ => return Err(bad()),
        };
        self.advance();
        Ok(t)
    }

    // ----- declarations -----------------------------------------------------

    fn function(&mut self) -> R<Func<'a>> {
        self.expect(Tok::Fn, "`fn`")?;
        let (name, name_span) = self.ident("a function name")?;
        self.expect(Tok::LParen, "`(` after the function name")?;
        let mut params: Vec<(&'a str, Type, Span)> = Vec::new();
        while self.peek() != Tok::RParen {
            let (pname, pspan) = self.ident("a parameter name")?;
            let ty = if self.eat(Tok::Colon) { self.ty()? } else { Type::Int };
            if params.iter().any(|p| p.0 == pname) {
                return err(pspan, format!("parameter `{}` is declared twice", pname));
            }
            params.push((pname, ty, pspan));
            if !self.eat(Tok::Comma) {
                break;
            }
        }
        self.expect(Tok::RParen, "`,` or `)` in the parameter list")?;
        let declared = if self.eat(Tok::Arrow) { Some(self.ty()?) } else { None };

        // Parse the body with fresh per-function counters.
        let saved = (self.slots, self.block_depth);
        self.slots = 0;
        self.block_depth = 0;
        self.in_fn = true;
        self.saw_value_return = false;
        let (body, end_line) = self.block_inner()?;
        let slots = self.slots;
        self.in_fn = false;
        (self.slots, self.block_depth) = saved;

        // Without an annotation, a function returns an int if it has any
        // `return <value>`, and nothing otherwise.
        let ret = declared.unwrap_or(if self.saw_value_return { Type::Int } else { Type::Void });
        Ok(Func { name, name_span, params, ret, body, slots, end_line })
    }

    /// `{ statements }` - returns the statements and the line of the `}`.
    fn block_inner(&mut self) -> R<(Vec<Stmt<'a>>, u32)> {
        if self.peek() == Tok::Assign {
            let c = self.cur();
            return Err(Diag::new(c.span, "expected `{`, found `=`".into())
                .hint("`=` assigns; to compare two values use `==`"));
        }
        let open = self.expect(Tok::LBrace, "`{`")?;
        let mut body = Vec::new();
        loop {
            if self.peek() == Tok::RBrace {
                let close = self.advance();
                return Ok((body, close.span.line));
            }
            if self.peek() == Tok::Eof {
                return Err(Diag::new(open.span, "this `{` is never closed".into()));
            }
            if self.peek() == Tok::Fn {
                return err(self.cur().span, "functions cannot be defined inside other code")
                    .map_err(|d: Diag| d.hint("move this `fn` to the top level of the file"));
            }
            body.push(self.statement()?);
        }
    }

    fn block(&mut self) -> R<Vec<Stmt<'a>>> {
        self.block_depth += 1;
        if self.block_depth > MAX_BLOCKS {
            return err(self.cur().span, "blocks are nested too deeply");
        }
        let r = self.block_inner();
        self.block_depth -= 1;
        Ok(r?.0)
    }

    // ----- statements -------------------------------------------------------

    fn statement(&mut self) -> R<Stmt<'a>> {
        let first = self.cur();
        let kind = match first.tok {
            Tok::Let => {
                self.advance();
                let (name, _) = self.ident("a variable name after `let`")?;
                let ty = if self.eat(Tok::Colon) { Some(self.ty()?) } else { None };
                if self.peek() != Tok::Assign {
                    let c = self.cur();
                    return Err(Diag::new(c.span, format!("expected `=`, found {}", c.tok.describe()))
                        .hint("every variable needs a starting value: `let x = 0`"));
                }
                self.advance();
                let init = self.expr()?;
                if !self.in_fn && self.block_depth == 0 {
                    self.globals += 1;
                } else {
                    self.slots += 1;
                }
                StmtKind::Let { name, ty, init }
            }
            Tok::If => {
                self.advance();
                self.if_rest()?
            }
            Tok::While => {
                self.advance();
                let cond = self.expr()?;
                let body = self.block()?;
                StmtKind::While { cond, body }
            }
            Tok::For => {
                self.advance();
                let (var, _) = self.ident("a loop variable after `for`")?;
                self.expect(Tok::In, "`in`")?;
                let from = self.expr()?;
                if self.peek() != Tok::DotDot {
                    let c = self.cur();
                    return Err(Diag::new(c.span, format!("expected `..`, found {}", c.tok.describe()))
                        .hint("a for loop counts over a range: `for i in 0..10 { ... }`"));
                }
                self.advance();
                let to = self.expr()?;
                // One slot for the loop variable, one for the end value.
                self.slots += 2;
                let body = self.block()?;
                StmtKind::For { var, from, to, body }
            }
            Tok::Return => {
                self.advance();
                let n = self.cur();
                if n.nl || matches!(n.tok, Tok::RBrace | Tok::Semi | Tok::Eof) {
                    StmtKind::Return(None)
                } else {
                    self.saw_value_return = true;
                    StmtKind::Return(Some(self.expr()?))
                }
            }
            Tok::Break => {
                self.advance();
                StmtKind::Break
            }
            Tok::Continue => {
                self.advance();
                StmtKind::Continue
            }
            Tok::Else => return err(first.span, "`else` without a matching `if`"),
            Tok::RBrace => return err(first.span, "unexpected `}`: there is no open `{` to close"),
            _ => {
                let target = self.expr()?;
                let compound = match self.peek() {
                    Tok::Assign => Some(None),
                    Tok::PlusEq => Some(Some(BinOp::Add)),
                    Tok::MinusEq => Some(Some(BinOp::Sub)),
                    Tok::StarEq => Some(Some(BinOp::Mul)),
                    Tok::SlashEq => Some(Some(BinOp::Div)),
                    Tok::PercentEq => Some(Some(BinOp::Mod)),
                    _ => None,
                };
                match compound {
                    None => StmtKind::Expr(target),
                    Some(op) => {
                        let op_tok = self.advance();
                        if !matches!(target.kind, ExprKind::Var(_) | ExprKind::Index(..)) {
                            return Err(Diag::new(target.span, "cannot assign to this".into())
                                .hint("only variables and array elements can be assigned"));
                        }
                        let value = self.expr()?;
                        let value = match op {
                            None => value,
                            // `a op= b` is sugar for `a = a op b`.
                            Some(op) => {
                                let mut e = binary(op, target.clone(), value);
                                e.span = op_tok.span.to(e.span);
                                self.check_height(&e)?;
                                e
                            }
                        };
                        StmtKind::Assign { target, value }
                    }
                }
            }
        };
        let last = self.prev;
        // A statement must be followed by a line break, `;`, or `}`.
        let n = self.cur();
        if !self.eat(Tok::Semi) && !n.nl && !matches!(n.tok, Tok::RBrace | Tok::Eof) {
            let mut d = Diag::new(n.span, format!("expected the end of the statement, found {}", n.tok.describe()));
            if matches!(n.tok, Tok::Assign) {
                d = d.hint("to compare two values use `==`");
            } else {
                d = d.hint("put each statement on its own line, or separate them with `;`");
            }
            return Err(d);
        }
        Ok(Stmt { kind, span: first.span.to(last) })
    }

    fn if_rest(&mut self) -> R<StmtKind<'a>> {
        let cond = self.expr()?;
        let then = self.block()?;
        let els = if self.eat(Tok::Else) {
            if self.peek() == Tok::If {
                let t = self.advance();
                // An `else if` chain nests without braces; count it as depth.
                self.block_depth += 1;
                if self.block_depth >= MAX_BLOCKS {
                    return Err(Diag::new(t.span, "this `else if` chain is too long".into())
                        .hint("at most 500 branches are allowed in one chain"));
                }
                let kind = self.if_rest()?;
                self.block_depth -= 1;
                vec![Stmt { kind, span: t.span }]
            } else {
                self.block()?
            }
        } else {
            Vec::new()
        };
        Ok(StmtKind::If { cond, then, els })
    }

    // ----- expressions ------------------------------------------------------

    pub fn expr(&mut self) -> R<Expr<'a>> {
        self.binary(1)
    }

    fn binary(&mut self, min_prec: u8) -> R<Expr<'a>> {
        self.expr_depth += 1;
        if self.expr_depth > MAX_DEPTH {
            return err(self.cur().span, "this expression is nested too deeply");
        }
        let mut lhs = self.unary()?;
        loop {
            let t = self.cur();
            let Some((op, prec)) = binop(t.tok) else { break };
            if prec < min_prec {
                break;
            }
            // `-` at the start of a line begins a new statement (see module doc).
            if t.tok == Tok::Minus && t.nl {
                break;
            }
            self.advance();
            let rhs = self.binary(prec + 1)?;
            if op.is_comparison() && binop(self.peek()).map_or(false, |(o, _)| o.is_comparison()) {
                return Err(Diag::new(self.cur().span, "comparisons cannot be chained".into())
                    .hint("write `a < b and b < c` instead of `a < b < c`"));
            }
            lhs = binary(op, lhs, rhs);
            self.check_height(&lhs)?;
        }
        self.expr_depth -= 1;
        Ok(lhs)
    }

    /// A long chain such as `a + b + c + ...` nests one level per operator
    /// without any parentheses, so the tree height needs its own limit.
    fn check_height(&self, e: &Expr<'a>) -> R<()> {
        if e.depth > MAX_HEIGHT {
            return Err(Diag::new(e.span, "this expression is too long".into())
                .hint("split it into several statements"));
        }
        Ok(())
    }

    fn unary(&mut self) -> R<Expr<'a>> {
        let t = self.cur();
        self.expr_depth += 1;
        if self.expr_depth > MAX_DEPTH {
            return err(t.span, "this expression is nested too deeply");
        }
        let e = self.unary_inner(t);
        self.expr_depth -= 1;
        e
    }

    fn unary_inner(&mut self, t: Token<'a>) -> R<Expr<'a>> {
        match t.tok {
            Tok::Minus => {
                self.advance();
                let e = self.unary()?;
                let span = t.span.to(e.span);
                Ok(match e.kind {
                    // Fold so that `-5` is a plain constant.
                    ExprKind::Int(v) => Expr { kind: ExprKind::Int(v.wrapping_neg()), span, depth: 1 },
                    ExprKind::Float(v) => Expr { kind: ExprKind::Float(-v), span, depth: 1 },
                    _ => Expr { depth: e.depth + 1, kind: ExprKind::Unary(UnOp::Neg, Box::new(e)), span },
                })
            }
            Tok::Tilde => {
                self.advance();
                let e = self.unary()?;
                let span = t.span.to(e.span);
                Ok(match e.kind {
                    ExprKind::Int(v) => Expr { kind: ExprKind::Int(!v), span, depth: 1 },
                    _ => Expr { depth: e.depth + 1, kind: ExprKind::Unary(UnOp::BitNot, Box::new(e)), span },
                })
            }
            Tok::Not => {
                self.advance();
                // `not` binds looser than comparisons: `not a == b` is `not (a == b)`.
                let e = self.binary(4)?;
                let span = t.span.to(e.span);
                Ok(Expr { depth: e.depth + 1, kind: ExprKind::Unary(UnOp::Not, Box::new(e)), span })
            }
            _ => self.postfix(),
        }
    }

    fn postfix(&mut self) -> R<Expr<'a>> {
        let mut e = self.primary()?;
        // Indexing; a `[` on a new line starts a new statement instead.
        while self.peek() == Tok::LBracket && !self.cur().nl {
            self.advance();
            let index = self.expr()?;
            let close = self.expect(Tok::RBracket, "`]`")?;
            let span = e.span.to(close.span);
            let depth = e.depth.max(index.depth) + 1;
            e = Expr { kind: ExprKind::Index(Box::new(e), Box::new(index)), span, depth };
            self.check_height(&e)?;
        }
        Ok(e)
    }

    fn args(&mut self, close: Tok<'a>, what: &str) -> R<(Vec<Expr<'a>>, Span)> {
        let mut list = Vec::new();
        while self.peek() != close {
            list.push(self.expr()?);
            if !self.eat(Tok::Comma) {
                break;
            }
        }
        let c = self.expect(close, what)?;
        Ok((list, c.span))
    }

    fn primary(&mut self) -> R<Expr<'a>> {
        let t = self.advance();
        let kind = match t.tok {
            Tok::Int(v) => ExprKind::Int(v),
            Tok::Float(v) => ExprKind::Float(v),
            Tok::Str(raw) => ExprKind::Str(unescape(raw)),
            Tok::Ident(name) => {
                if self.peek() == Tok::LParen && !self.cur().nl {
                    self.advance();
                    if name == "argc" || name == "arg" {
                        self.uses_args = true;
                    }
                    let (args, close) = self.args(Tok::RParen, "`,` or `)` in the argument list")?;
                    let depth = args.iter().map(|a| a.depth).max().unwrap_or(0) + 1;
                    return Ok(Expr { kind: ExprKind::Call(name, args), span: t.span.to(close), depth });
                }
                ExprKind::Var(name)
            }
            Tok::LParen => {
                let e = self.expr()?;
                if self.peek() != Tok::RParen {
                    let c = self.cur();
                    return Err(Diag::new(c.span, format!("expected `)`, found {}", c.tok.describe()))
                        .hint("this closes the `(` opened earlier in the expression"));
                }
                let close = self.advance();
                // Keep the parentheses in the span so carets cover them.
                return Ok(Expr { kind: e.kind, span: t.span.to(close.span), depth: e.depth });
            }
            Tok::LBracket => {
                let (items, close) = self.args(Tok::RBracket, "`,` or `]` in the array")?;
                if items.is_empty() {
                    return Err(Diag::new(t.span.to(close), "an array literal needs at least one element".into())
                        .hint("for an empty or zero-filled array use `array(n)`, `floats(n)` or `bytes(n)`"));
                }
                let depth = items.iter().map(|a| a.depth).max().unwrap_or(0) + 1;
                return Ok(Expr { kind: ExprKind::ArrayLit(items), span: t.span.to(close), depth });
            }
            other => {
                return err(t.span, format!("expected a value, found {}", other.describe()));
            }
        };
        Ok(Expr { kind, span: t.span, depth: 1 })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn prog(src: &str) -> Program<'_> {
        parse(src).unwrap().0
    }

    fn perr(src: &str) -> Diag {
        parse(src).unwrap_err()
    }

    /// Render an expression fully parenthesised, to check precedence.
    fn show(e: &Expr) -> String {
        match &e.kind {
            ExprKind::Int(v) => v.to_string(),
            ExprKind::Float(v) => format!("{:?}", v),
            ExprKind::Str(s) => format!("{:?}", String::from_utf8_lossy(s)),
            ExprKind::Var(n) => n.to_string(),
            ExprKind::Unary(op, a) => {
                let o = match op {
                    UnOp::Neg => "-",
                    UnOp::BitNot => "~",
                    UnOp::Not => "not ",
                };
                format!("({}{})", o, show(a))
            }
            ExprKind::Binary(op, a, b) => format!("({} {} {})", show(a), op.text(), show(b)),
            ExprKind::Call(n, args) => {
                format!("{}({})", n, args.iter().map(show).collect::<Vec<_>>().join(", "))
            }
            ExprKind::Index(a, i) => format!("{}[{}]", show(a), show(i)),
            ExprKind::ArrayLit(items) => {
                format!("[{}]", items.iter().map(show).collect::<Vec<_>>().join(", "))
            }
        }
    }

    fn expr(src: &str) -> String {
        let p = prog(src);
        match &p.top[0].kind {
            StmtKind::Expr(e) => show(e),
            _ => panic!("not an expression statement"),
        }
    }

    #[test]
    fn precedence() {
        assert_eq!(expr("a + b * c"), "(a + (b * c))");
        assert_eq!(expr("a * b + c"), "((a * b) + c)");
        assert_eq!(expr("a - b - c"), "((a - b) - c)");
        assert_eq!(expr("a < b and c or d"), "(((a < b) and c) or d)");
        assert_eq!(expr("a & b == c"), "((a & b) == c)");
        assert_eq!(expr("a | b ^ c & d << e + f"), "(a | (b ^ (c & (d << (e + f)))))");
        assert_eq!(expr("not a == b and c"), "((not (a == b)) and c)");
        assert_eq!(expr("-a * b"), "((-a) * b)");
        assert_eq!(expr("f(x, y + 1)[i]"), "f(x, (y + 1))[i]");
        assert_eq!(expr("(a + b) * c"), "((a + b) * c)");
    }

    #[test]
    fn constants_are_folded() {
        assert_eq!(expr("1 + 2 * 3"), "7");
        assert_eq!(expr("-5"), "-5");
        assert_eq!(expr("1 << 10"), "1024");
        assert_eq!(expr("7 / 2"), "3");
        assert_eq!(expr("-7 % 3"), "-1");
        assert_eq!(expr("1.5 * 2"), "3.0");
        assert_eq!(expr("x + 2 * 3"), "(x + 6)");
        // Division by zero is not folded; the code generator reports it.
        assert_eq!(expr("1 / 0"), "(1 / 0)");
    }

    #[test]
    fn statements_end_at_line_breaks() {
        let p = prog("let a = 1\nlet b = a\n- 2\nprint(a)\n(b)");
        assert_eq!(p.top.len(), 5);
        // ...but other operators continue onto the next line.
        let p = prog("let a = 1\n  + 2\n  * 3");
        assert_eq!(p.top.len(), 1);
        let p = prog("a = 1; b = 2; c = 3");
        assert_eq!(p.top.len(), 3);
    }

    #[test]
    fn functions_and_types() {
        let p = prog("fn f(a, b: float, c: [int]) -> float { return b }\nfn g() { }\nfn h() { return 1 }");
        let f = &p.funcs[0];
        assert_eq!(f.name, "f");
        assert_eq!(f.params.iter().map(|p| p.1).collect::<Vec<_>>(), [Type::Int, Type::Float, Type::Ints]);
        assert_eq!(f.ret, Type::Float);
        assert_eq!(p.funcs[1].ret, Type::Void);
        assert_eq!(p.funcs[2].ret, Type::Int);
    }

    #[test]
    fn slots_and_globals_are_counted() {
        let p = prog("let g = 1\nif g { let t = 2 }\nfn f() { let a = 1\n for i in 0..3 { let b = i } }");
        assert_eq!(p.globals, 1);
        assert_eq!(p.top_slots, 1);
        assert_eq!(p.funcs[0].slots, 4);
    }

    #[test]
    fn compound_assignment_is_sugar() {
        let p = prog("a[i] += 2");
        match &p.top[0].kind {
            StmtKind::Assign { target, value } => {
                assert_eq!(show(target), "a[i]");
                assert_eq!(show(value), "(a[i] + 2)");
            }
            _ => panic!(),
        }
    }

    #[test]
    fn else_if_chains() {
        let p = prog("if a { } else if b { } else { x = 1 }");
        match &p.top[0].kind {
            StmtKind::If { els, .. } => match &els[0].kind {
                StmtKind::If { els, .. } => assert_eq!(els.len(), 1),
                _ => panic!(),
            },
            _ => panic!(),
        }
    }

    #[test]
    fn helpful_errors() {
        assert!(perr("let x").hint.unwrap().contains("starting value"));
        assert!(perr("if a = b { }").msg.contains("expected `{`"));
        assert!(perr("x = 1 y = 2").msg.contains("end of the statement"));
        assert!(perr("a < b < c").msg.contains("chained"));
        assert!(perr("fn f( { }").msg.contains("parameter name"));
        assert!(perr("fn f() {\n let a = 1\n").msg.contains("never closed"));
        assert!(perr("1 = 2").msg.contains("cannot assign"));
        assert!(perr("for i in 5 { }").msg.contains("expected `..`"));
        assert!(perr("let x: number = 1").msg.contains("expected a type"));
        assert!(perr("let a = (1 + 2").msg.contains("expected `)`"));
        let e = perr("let a = 1\nlet b = * 2");
        assert_eq!(e.span.line, 2);
        assert!(e.msg.contains("expected a value"));
    }

    #[test]
    fn lexical_errors_win_over_the_confusion_they_cause() {
        // The bad character makes the parser see an early end of file; the
        // message must be about the character, not about a missing `}`.
        let e = perr("fn f() {\n let a = 1 $ 2\n}\n");
        assert!(e.msg.contains("unexpected character"), "{}", e.msg);
        assert_eq!(e.span.line, 2);
        // But a syntax error that comes first in the file is reported first.
        let e = perr("let = 5\nlet s = \"open\n");
        assert!(e.msg.contains("variable name"), "{}", e.msg);
        assert_eq!(parse("a = 1 b").unwrap_err().span.line, 1);
        assert_eq!(parse("let a = 1\nlet b = 2\n").unwrap().1, 8);
    }

    #[test]
    fn deep_nesting_is_an_error_not_a_crash() {
        let src = format!("x = {}1{}", "(".repeat(5000), ")".repeat(5000));
        assert!(perr(&src).msg.contains("nested too deeply"));
        let src = format!("x = {}y", "-".repeat(100000));
        assert!(perr(&src).msg.contains("nested too deeply"));
        let src = format!("x = y{}", " + y".repeat(100000));
        assert!(perr(&src).msg.contains("too long"));
        let src = format!("x = y{}", "[0]".repeat(100000));
        assert!(perr(&src).msg.contains("too long"));
        let src = format!("if a {{ }}{}", " else if a { }".repeat(100000));
        assert!(perr(&src).msg.contains("too long"));
        let src = "while a { ".repeat(100000);
        assert!(perr(&src).msg.contains("nested too deeply"));
        // Long, but within the limits.
        let src = format!("x = y{}", " + y".repeat(900));
        assert_eq!(prog(&src).top.len(), 1);
    }
}
