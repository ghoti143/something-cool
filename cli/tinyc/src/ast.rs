//! The syntax tree.  Names are slices of the source text.

use crate::error::Span;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Type {
    Int,
    Float,
    /// Pointer to NUL-terminated bytes.
    Str,
    /// `[int]`: pointer to 64-bit cells; the length is stored just before them.
    Ints,
    /// `[float]`
    Floats,
    /// `bytes`: pointer to bytes; the length is stored just before them.
    Bytes,
    /// "No value": the result of a function that returns nothing.
    Void,
}

impl Type {
    pub fn name(self) -> &'static str {
        match self {
            Type::Int => "int",
            Type::Float => "float",
            Type::Str => "str",
            Type::Ints => "[int]",
            Type::Floats => "[float]",
            Type::Bytes => "bytes",
            Type::Void => "nothing",
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum BinOp {
    Add,
    Sub,
    Mul,
    Div,
    Mod,
    BitAnd,
    BitOr,
    BitXor,
    Shl,
    Shr,
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
    And,
    Or,
}

impl BinOp {
    pub fn text(self) -> &'static str {
        match self {
            BinOp::Add => "+",
            BinOp::Sub => "-",
            BinOp::Mul => "*",
            BinOp::Div => "/",
            BinOp::Mod => "%",
            BinOp::BitAnd => "&",
            BinOp::BitOr => "|",
            BinOp::BitXor => "^",
            BinOp::Shl => "<<",
            BinOp::Shr => ">>",
            BinOp::Eq => "==",
            BinOp::Ne => "!=",
            BinOp::Lt => "<",
            BinOp::Le => "<=",
            BinOp::Gt => ">",
            BinOp::Ge => ">=",
            BinOp::And => "and",
            BinOp::Or => "or",
        }
    }

    pub fn is_comparison(self) -> bool {
        matches!(self, BinOp::Eq | BinOp::Ne | BinOp::Lt | BinOp::Le | BinOp::Gt | BinOp::Ge)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum UnOp {
    Neg,
    BitNot,
    Not,
}

#[derive(Clone, PartialEq, Debug)]
pub struct Expr<'a> {
    pub kind: ExprKind<'a>,
    pub span: Span,
    /// Height of this expression tree (a leaf is 1).  The parser refuses
    /// trees that are too tall, because later passes walk them recursively.
    pub depth: u32,
}

#[derive(Clone, PartialEq, Debug)]
pub enum ExprKind<'a> {
    Int(i64),
    Float(f64),
    Str(Vec<u8>),
    Var(&'a str),
    Unary(UnOp, Box<Expr<'a>>),
    Binary(BinOp, Box<Expr<'a>>, Box<Expr<'a>>),
    Call(&'a str, Vec<Expr<'a>>),
    Index(Box<Expr<'a>>, Box<Expr<'a>>),
    ArrayLit(Vec<Expr<'a>>),
}

#[derive(Clone, PartialEq, Debug)]
pub struct Stmt<'a> {
    pub kind: StmtKind<'a>,
    pub span: Span,
}

#[derive(Clone, PartialEq, Debug)]
pub enum StmtKind<'a> {
    Let { name: &'a str, ty: Option<Type>, init: Expr<'a> },
    /// `target` is a `Var` or an `Index`.
    Assign { target: Expr<'a>, value: Expr<'a> },
    If { cond: Expr<'a>, then: Vec<Stmt<'a>>, els: Vec<Stmt<'a>> },
    While { cond: Expr<'a>, body: Vec<Stmt<'a>> },
    /// `for var in from..to { body }`, `to` exclusive.
    For { var: &'a str, from: Expr<'a>, to: Expr<'a>, body: Vec<Stmt<'a>> },
    Return(Option<Expr<'a>>),
    Break,
    Continue,
    Expr(Expr<'a>),
}

#[derive(Clone, PartialEq, Debug)]
pub struct Func<'a> {
    pub name: &'a str,
    pub name_span: Span,
    pub params: Vec<(&'a str, Type, Span)>,
    pub ret: Type,
    pub body: Vec<Stmt<'a>>,
    /// Upper bound on the number of 8-byte stack slots the body needs, counted
    /// by the parser so the prologue can reserve the exact frame up front.
    pub slots: u32,
    /// Line of the closing brace.
    pub end_line: u32,
}

#[derive(Clone, PartialEq, Debug, Default)]
pub struct Program<'a> {
    pub funcs: Vec<Func<'a>>,
    /// Statements outside any function, in order: the program's entry code.
    pub top: Vec<Stmt<'a>>,
    /// Stack slots needed by the top-level code (for `let`s nested in blocks).
    pub top_slots: u32,
    /// Number of top-level `let`s, which become globals.
    pub globals: u32,
    /// True if the program calls `argc()` or `arg(i)`, so the entry code must
    /// remember where the kernel put the arguments.
    pub uses_args: bool,
}
