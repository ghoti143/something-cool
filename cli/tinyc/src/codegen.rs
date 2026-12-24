//! Syntax tree -> machine code.
//!
//! The generator walks the tree once and emits code as it goes; there is no
//! intermediate representation and no register allocator.  The conventions
//! are deliberately few:
//!
//! * an expression leaves its value in `rax` (ints, pointers) or `xmm0`
//!   (floats); `rcx`, `rdx` and `xmm1` are scratch;
//! * every variable lives in memory: locals in the stack frame at
//!   `[rbp - 8n]`, globals at a fixed absolute address;
//! * when the right-hand side of an operator is a constant or a plain
//!   variable it is used directly as an instruction operand, otherwise the
//!   left value is pushed while the right one is computed;
//! * arguments are pushed left to right, the caller removes them, the result
//!   comes back in `rax` / `xmm0`.  (This is the compiler's own convention,
//!   not the C one: nothing here ever calls C.)
//!
//! Type checking happens in the same pass: `expr` returns the type of what it
//! just generated code for.

use crate::ast::*;
use crate::error::{suggest, Diag, Span};
use crate::x64::*;
use std::cell::{Cell, OnceCell};
use std::time::{Duration, Instant};
use std::hash::{BuildHasherDefault, Hasher};

/// A fast, simple string hash (FNV-1a).  The standard library's default
/// hasher is built to resist malicious keys, which costs far more time than
/// a compiler looking up short names needs to spend.
#[derive(Default)]
pub struct Fnv(u64);

impl Hasher for Fnv {
    fn write(&mut self, bytes: &[u8]) {
        let mut h = if self.0 == 0 { 0xCBF2_9CE4_8422_2325 } else { self.0 };
        for &b in bytes {
            h = (h ^ b as u64).wrapping_mul(0x0000_0100_0000_01B3);
        }
        self.0 = h;
    }
    fn finish(&self) -> u64 {
        self.0
    }
}

type HashMap<K, V> = std::collections::HashMap<K, V, BuildHasherDefault<Fnv>>;

type R<T> = Result<T, Diag>;

/// Where zero-initialised memory (globals, output buffer, heap) is mapped.
/// A fixed address means globals can be addressed without any relocation.
pub const BSS: u32 = 0x1000_0000;
const OUT_LEN: u32 = BSS; // bytes waiting in the output buffer
const HEAP_PTR: u32 = BSS + 8; // bytes of heap handed out so far
const SAVED_RSP: u32 = BSS + 16; // stack pointer at entry: argc/argv live there
const GLOBALS: u32 = BSS + 24;
/// Size of the output buffer.  It lives in zero-fill memory, so it costs
/// nothing in the file.
pub const OUT_CAP: u32 = 1 << 16;

pub const BUILTINS: &[&str] = &[
    "print", "println", "putc", "flush", "exit", "syscall", "array", "floats", "bytes", "len",
    "int", "float", "sqrt", "float_bits", "bits_float", "argc", "arg", "sleep_ms", "clock_ns",
];

#[derive(Clone, Copy)]
pub struct Options {
    /// Emit bounds and division-by-zero checks.
    pub checks: bool,
    /// Record a listing for `--dump`.
    pub listing: bool,
    pub heap_bytes: u64,
}

impl Default for Options {
    fn default() -> Options {
        Options { checks: true, listing: false, heap_bytes: 64 << 20 }
    }
}

/// Number of globals the prelude declares.  Fixed here so that memory can be
/// laid out before the prelude has been parsed (checked when it is).
const PRELUDE_GLOBALS: u32 = 1;

/// The prelude is only lexed and parsed if the program turns out to need
/// something from it; "hello world" never pays for the maths library.
pub struct Prelude {
    source: &'static str,
    program: OnceCell<Result<Program<'static>, Diag>>,
    pub time: Cell<Duration>,
}

impl Prelude {
    pub fn new(source: &'static str) -> Prelude {
        Prelude { source, program: OnceCell::new(), time: Cell::new(Duration::ZERO) }
    }

    fn get(&self) -> Result<&Program<'static>, Diag> {
        self.program
            .get_or_init(|| {
                let t = Instant::now();
                let r = crate::parser::parse(self.source).map(|(program, _)| program);
                self.time.set(t.elapsed());
                r.map_err(|mut d| {
                    d.in_prelude = true;
                    d
                })
            })
            .as_ref()
            .map_err(|d| d.clone())
    }
}

pub struct Generated {
    pub asm: Asm,
    pub entry: Label,
    /// Offset in the code buffer where string data starts.
    pub data_start: u32,
    /// Bytes of zero-fill memory the program needs (0 = none).
    pub bss_size: u64,
}

#[derive(Clone, Copy)]
struct Var {
    ty: Type,
    rm: Rm,
}

/// Hand-written runtime routines; each is emitted only if something uses it.
#[derive(Clone, Copy, PartialEq)]
enum Rt {
    Puts,
    Flush,
    FlushFd,
    WriteAll,
    PrintInt,
    PrintStr,
    Strlen,
    Putc,
    Alloc,
    Exit,
    Die,
    TrapIndex,
    TrapDiv,
    Trap,
}
const RT_COUNT: usize = 14;
const RT_NAMES: [&str; RT_COUNT] = [
    "__puts", "__flush", "__flush_fd", "__write_all", "__print_int", "__print_str", "__strlen",
    "__putc", "__alloc", "__exit", "__die", "__trap_index", "__trap_div", "__trap",
];

struct FuncInfo<'a> {
    decl: &'a Func<'a>,
    label: Label,
    queued: bool,
}

/// An operand simple enough to be used without computing it into a register.
#[derive(Clone, Copy)]
enum Simple {
    Imm(i64),
    FLit(f64),
    Mem(Rm, Type),
}

/// Right-hand side of an integer operation whose left side is in `rax`.
#[derive(Clone, Copy)]
enum IntRhs {
    Imm(i32),
    Rm(Rm),
}

/// Both operands of a binary operator, ready to be combined.
enum Ready {
    /// Left in `rax`.
    Int(IntRhs),
    /// Left in `xmm0`, right in `xmm1` (`Rm::Reg(1)`) or in memory.
    Float(Rm),
}

/// How the outcome of a comparison is held in the CPU flags.
enum Flags {
    /// True when this condition code holds.
    Cc(u8),
    /// Float equality: true when ZF=1 and PF=0 (PF=1 means NaN).
    FloatEq,
    FloatNe,
}

fn fits32(v: i64) -> bool {
    v >= i32::MIN as i64 && v <= i32::MAX as i64
}

fn is_num(t: Type) -> bool {
    t == Type::Int || t == Type::Float
}

struct Gen<'a> {
    asm: Asm,
    opts: Options,
    user_funcs: HashMap<&'a str, FuncInfo<'a>>,
    prelude_funcs: HashMap<&'a str, FuncInfo<'a>>,
    /// Prelude functions waiting to be compiled (only the ones actually used).
    queue: Vec<&'a str>,
    globals: HashMap<&'a str, Var>,
    /// The prelude's own globals, visible only to prelude code.
    prelude_globals: HashMap<&'a str, Var>,
    next_global: u32,
    /// Local variables in scope, innermost last.
    scopes: Vec<(&'a str, Var)>,
    /// Index into `scopes` where the current block starts.
    block_start: usize,
    next_slot: i32,
    max_slots: i32,
    /// (break target, continue target) of the enclosing loops.
    loops: Vec<(Label, Label)>,
    /// Return type of the function being compiled; `None` at top level.
    cur_fn: Option<&'a Func<'a>>,
    has_frame: bool,
    block_depth: u32,
    in_prelude: bool,
    /// String literals: bytes -> (label, needs a terminating NUL).
    strings: HashMap<Vec<u8>, (Label, bool)>,
    string_order: Vec<Vec<u8>>,
    rt: [Option<Label>; RT_COUNT],
    /// Pending out-of-line error stubs of the current function.
    traps: Vec<(Rt, u32, Label)>,
    out_buf: u32,
    heap_base: u32,
    uses_saved_rsp: bool,
    /// Set when prelude code touches one of the prelude's own globals.
    prelude_global_used: Cell<bool>,
    prelude: &'a Prelude,
    prelude_loaded: bool,
    user_globals: u32,
}

pub fn generate<'a>(
    user: &'a Program<'a>,
    prelude: &'a Prelude,
    opts: Options,
) -> R<Generated> {
    let n_globals = user.globals + PRELUDE_GLOBALS;
    let out_buf = GLOBALS + 8 * n_globals;
    let heap_base = (out_buf + OUT_CAP + 15) & !15;
    let mut g = Gen {
        asm: Asm::new(opts.listing),
        opts,
        user_funcs: HashMap::with_capacity_and_hasher(user.funcs.len(), Default::default()),
        prelude_funcs: HashMap::default(),
        queue: Vec::new(),
        globals: HashMap::default(),
        prelude_globals: HashMap::default(),
        next_global: 0,
        scopes: Vec::new(),
        block_start: 0,
        next_slot: 0,
        max_slots: 0,
        loops: Vec::new(),
        cur_fn: None,
        has_frame: false,
        block_depth: 0,
        in_prelude: false,
        strings: HashMap::default(),
        string_order: Vec::new(),
        rt: [None; RT_COUNT],
        traps: Vec::new(),
        out_buf,
        heap_base,
        uses_saved_rsp: user.uses_args,
        prelude_global_used: Cell::new(false),
        prelude,
        prelude_loaded: false,
        user_globals: user.globals,
    };

    // Register every function first so calls can refer forward.
    for f in &user.funcs {
        if BUILTINS.contains(&f.name) {
            return Err(Diag::new(f.name_span, format!("`{}` is a built-in function and cannot be redefined", f.name)));
        }
        if f.name.starts_with("__") {
            return Err(Diag::new(f.name_span, "names starting with `__` are reserved for the compiler".into()));
        }
        let label = g.asm.label();
        g.asm.name(label, f.name);
        if g.user_funcs.insert(f.name, FuncInfo { decl: f, label, queued: true }).is_some() {
            return Err(Diag::new(f.name_span, format!("function `{}` is defined twice", f.name)));
        }
    }
    // The program starts with the top-level statements.  Compiling them
    // first also means the types of all globals are known before any
    // function body is looked at.
    let entry = g.asm.label();
    g.asm.name(entry, "_start");
    g.asm.bind(entry);
    g.asm.mark(Mark::Name("_start".into()));
    if g.uses_saved_rsp {
        g.asm.mov_rm_r(Rm::Abs(SAVED_RSP), RSP);
    }
    g.max_slots = user.top_slots as i32;
    g.has_frame = user.top_slots > 0;
    if g.has_frame {
        g.asm.mov_r_rm(RBP, Rm::Reg(RSP));
        g.asm.alu_i(Alu::Sub, Rm::Reg(RSP), 8 * user.top_slots as i32);
    }
    for s in &user.top {
        g.stmt(s)?;
    }
    // Then `main`, if there is one; its result is the exit status.
    match g.user_funcs.get("main") {
        Some(m) => {
            let (decl, label) = (m.decl, m.label);
            if !decl.params.is_empty() {
                return Err(Diag::new(decl.name_span, "`main` takes no parameters".into())
                    .hint("use argc() and arg(i) to read command-line arguments"));
            }
            g.asm.mark(Mark::Name("call main, then exit with its result".into()));
            g.asm.call(label);
            match decl.ret {
                Type::Int => g.asm.mov_r_rm(RDI, Rm::Reg(RAX)),
                Type::Void => g.asm.mov_ri(RDI, 0),
                t => {
                    return Err(Diag::new(decl.name_span, format!("`main` must return an int or nothing, not {}", t.name())))
                }
            }
        }
        None => {
            g.asm.mark(Mark::Name("exit(0)".into()));
            g.asm.mov_ri(RDI, 0);
        }
    }
    let exit = g.rt(Rt::Exit);
    g.asm.jmp(exit);
    g.flush_traps();

    for f in &user.funcs {
        let label = g.user_funcs[f.name].label;
        g.function(f, label)?;
    }
    // Prelude functions are compiled on demand; compiling one can queue more.
    g.in_prelude = true;
    while let Some(name) = g.queue.pop() {
        let info = &g.prelude_funcs[name];
        let (decl, label) = (info.decl, info.label);
        g.function(decl, label)?;
    }
    g.in_prelude = false;

    g.runtime();

    // String literals go right after the code, in the same read-only segment.
    let data_start_before = g.asm.pos();
    if !g.string_order.is_empty() {
        g.asm.mark(Mark::Name("string data".into()));
    }
    for s in std::mem::take(&mut g.string_order) {
        let (label, nul) = g.strings[&s];
        g.asm.bind(label);
        g.asm.data(&s);
        if nul {
            g.asm.data(&[0]);
        }
    }
    g.asm.finish();
    // Relaxation moved things, so ask where the first string ended up.
    let first = g.strings.values().map(|&(l, _)| g.asm.offset_of(l)).min();
    let data_start = first.unwrap_or(g.asm.pos());
    let _ = data_start_before;

    // How much zero-fill memory is needed?  Only map what is used.
    let uses_heap = g.rt[Rt::Alloc as usize].is_some();
    let uses_out = g.rt[Rt::WriteAll as usize].is_some();
    let bss_size = if uses_heap {
        (g.heap_base - BSS) as u64 + opts.heap_bytes
    } else if uses_out {
        (g.out_buf + OUT_CAP - BSS) as u64
    } else if g.next_global > 0 || g.uses_saved_rsp || g.prelude_global_used.get() {
        (GLOBALS + 8 * n_globals - BSS) as u64
    } else {
        0
    };
    Ok(Generated { asm: g.asm, entry, data_start, bss_size })
}

impl<'a> Gen<'a> {
    // ----- small helpers ----------------------------------------------------

    fn err<T>(&self, span: Span, msg: impl Into<String>) -> R<T> {
        Err(self.diag(span, msg))
    }

    fn diag(&self, span: Span, msg: impl Into<String>) -> Diag {
        let mut d = Diag::new(span, msg.into());
        d.in_prelude = self.in_prelude;
        d
    }

    /// Parse the prelude (once) and make its functions and globals known.
    fn load_prelude(&mut self) -> R<()> {
        if self.prelude_loaded {
            return Ok(());
        }
        self.prelude_loaded = true;
        let prelude: &'a Program<'a> = self.prelude.get()?;
        for f in &prelude.funcs {
            let label = self.asm.label();
            self.asm.name(label, f.name);
            self.prelude_funcs.insert(f.name, FuncInfo { decl: f, label, queued: false });
        }
        // Prelude globals are plain zero-initialised cells, placed after the
        // user's globals.
        assert_eq!(prelude.globals, PRELUDE_GLOBALS, "internal error: PRELUDE_GLOBALS is out of date");
        let mut index = self.user_globals;
        for s in &prelude.top {
            if let StmtKind::Let { name, init, .. } = &s.kind {
                let ty = if matches!(init.kind, ExprKind::Float(_)) { Type::Float } else { Type::Int };
                self.prelude_globals.insert(name, Var { ty, rm: Rm::Abs(GLOBALS + 8 * index) });
                index += 1;
            }
        }
        Ok(())
    }

    fn new_global(&mut self) -> Rm {
        let rm = Rm::Abs(GLOBALS + 8 * self.next_global);
        self.next_global += 1;
        rm
    }

    fn rt(&mut self, r: Rt) -> Label {
        if let Some(l) = self.rt[r as usize] {
            return l;
        }
        let l = self.asm.label();
        self.asm.name(l, RT_NAMES[r as usize]);
        self.rt[r as usize] = Some(l);
        l
    }

    fn call_rt(&mut self, r: Rt) {
        let l = self.rt(r);
        self.asm.call(l);
    }

    /// Label of a string literal in the data area (deduplicated).
    fn string(&mut self, bytes: &[u8], nul: bool) -> Label {
        if let Some(e) = self.strings.get_mut(bytes) {
            e.1 |= nul;
            return e.0;
        }
        let l = self.asm.label();
        self.strings.insert(bytes.to_vec(), (l, nul));
        self.string_order.push(bytes.to_vec());
        l
    }

    fn lookup(&self, name: &str) -> Option<Var> {
        for (n, v) in self.scopes.iter().rev() {
            if *n == name {
                return Some(*v);
            }
        }
        if self.in_prelude {
            let v = self.prelude_globals.get(name).copied();
            if v.is_some() {
                self.prelude_global_used.set(true);
            }
            return v;
        }
        self.globals.get(name).copied()
    }

    fn unknown_var(&self, name: &str, span: Span) -> Diag {
        let d = self.diag(span, format!("unknown variable `{}`", name));
        let names = self.scopes.iter().map(|s| s.0).chain(self.globals.keys().copied());
        if let Some(s) = suggest(name, names) {
            d.hint(&format!("did you mean `{}`?", s))
        } else if self.find_func(name).is_some() || BUILTINS.contains(&name) {
            d.hint(&format!("`{}` is a function; call it with `{}(...)`", name, name))
        } else {
            d.hint(&format!("declare it first: `let {} = ...`", name))
        }
    }

    fn find_func(&self, name: &str) -> Option<(&'a Func<'a>, Label, bool)> {
        // Inside the prelude, names always mean the prelude's own functions,
        // so a user redefining `floor` cannot break `sin`.
        if !self.in_prelude {
            if let Some(f) = self.user_funcs.get(name) {
                return Some((f.decl, f.label, false));
            }
        }
        self.prelude_funcs.get(name).map(|f| (f.decl, f.label, true))
    }

    /// Find a function and make sure it will be compiled.
    fn use_func(&mut self, name: &'a str) -> R<Option<(&'a Func<'a>, Label)>> {
        if !self.user_funcs.contains_key(name) {
            self.load_prelude()?;
        }
        let Some((decl, label, prelude)) = self.find_func(name) else {
            return Ok(None);
        };
        if prelude {
            let info = self.prelude_funcs.get_mut(name).unwrap();
            if !info.queued {
                info.queued = true;
                self.queue.push(decl.name);
            }
        }
        Ok(Some((decl, label)))
    }

    fn simple(&self, e: &Expr<'a>) -> Option<Simple> {
        match &e.kind {
            ExprKind::Int(v) => Some(Simple::Imm(*v)),
            ExprKind::Float(v) => Some(Simple::FLit(*v)),
            ExprKind::Var(n) => match self.lookup(n) {
                Some(v) if is_num(v.ty) => Some(Simple::Mem(v.rm, v.ty)),
                _ => None,
            },
            _ => None,
        }
    }

    /// Load a float constant.  Clobbers `rax` (unless the value is +0.0).
    fn fconst(&mut self, xmm: u8, v: f64) {
        if v.to_bits() == 0 {
            self.asm.xorpd(xmm, xmm);
        } else {
            self.asm.mov_ri(RAX, v.to_bits() as i64);
            self.asm.movq_x_r(xmm, RAX);
        }
    }

    /// An out-of-line stub that reports a runtime error at `line`.
    fn trap(&mut self, kind: Rt, line: u32) -> Label {
        if let Some(t) = self.traps.iter().find(|t| t.0 == kind && t.1 == line) {
            return t.2;
        }
        let l = self.asm.label();
        self.traps.push((kind, line, l));
        l
    }

    fn flush_traps(&mut self) {
        for (kind, line, label) in std::mem::take(&mut self.traps) {
            self.asm.bind(label);
            self.asm.mov_ri(RDI, line as i64);
            let target = self.rt(kind);
            self.asm.jmp(target);
        }
    }

    fn mark_line(&mut self, span: Span) {
        if self.opts.listing {
            self.asm.mark(Mark::Line(span.line, self.in_prelude));
        }
    }

    // ----- functions --------------------------------------------------------

    fn function(&mut self, f: &'a Func<'a>, label: Label) -> R<()> {
        self.asm.bind(label);
        if self.opts.listing {
            let params: Vec<String> =
                f.params.iter().map(|p| format!("{}: {}", p.0, p.1.name())).collect();
            let ret = if f.ret == Type::Void { String::new() } else { format!(" -> {}", f.ret.name()) };
            self.asm.mark(Mark::Name(format!("fn {}({}){}", f.name, params.join(", "), ret)));
        }
        self.cur_fn = Some(f);
        self.scopes.clear();
        self.block_start = 0;
        self.next_slot = 0;
        self.max_slots = f.slots as i32;
        self.block_depth = 0;
        // A function with neither parameters nor locals needs no frame at all.
        self.has_frame = !f.params.is_empty() || f.slots > 0;
        if self.has_frame {
            self.asm.push(RBP);
            self.asm.mov_r_rm(RBP, Rm::Reg(RSP));
            if f.slots > 0 {
                self.asm.alu_i(Alu::Sub, Rm::Reg(RSP), 8 * f.slots as i32);
            }
        }
        // Arguments were pushed left to right, so the last one is nearest:
        // [rbp] = saved rbp, [rbp+8] = return address, [rbp+16] = last argument.
        let n = f.params.len() as i32;
        for (i, (name, ty, span)) in f.params.iter().enumerate() {
            if name.starts_with("__") && !self.in_prelude {
                return self.err(*span, "names starting with `__` are reserved for the compiler");
            }
            let rm = Rm::Base(RBP, 16 + 8 * (n - 1 - i as i32));
            self.scopes.push((name, Var { ty: *ty, rm }));
        }
        self.block_start = self.scopes.len();
        for s in &f.body {
            self.stmt(s)?;
        }
        if !matches!(f.body.last().map(|s| &s.kind), Some(StmtKind::Return(_))) {
            // Falling off the end returns zero.
            match f.ret {
                Type::Void => {}
                Type::Float => self.asm.xorpd(0, 0),
                _ => self.asm.mov_ri(RAX, 0),
            }
            self.epilogue();
        }
        self.flush_traps();
        self.cur_fn = None;
        self.scopes.clear();
        Ok(())
    }

    fn epilogue(&mut self) {
        if self.has_frame {
            self.asm.raw(&[0xC9], "leave");
        }
        self.asm.raw(&[0xC3], "ret");
    }

    // ----- statements -------------------------------------------------------

    fn block(&mut self, body: &'a [Stmt<'a>]) -> R<()> {
        let saved = (self.scopes.len(), self.block_start);
        self.block_start = self.scopes.len();
        self.block_depth += 1;
        for s in body {
            self.stmt(s)?;
        }
        self.block_depth -= 1;
        self.scopes.truncate(saved.0);
        self.block_start = saved.1;
        Ok(())
    }

    fn new_slot(&mut self) -> Rm {
        self.next_slot += 1;
        assert!(self.next_slot <= self.max_slots, "internal error: parser undercounted stack slots");
        Rm::Base(RBP, -8 * self.next_slot)
    }

    fn declare(&mut self, name: &'a str, ty: Type, span: Span) -> R<Var> {
        if name.starts_with("__") && !self.in_prelude {
            return self.err(span, "names starting with `__` are reserved for the compiler");
        }
        let global = self.cur_fn.is_none() && self.block_depth == 0;
        if global && !self.in_prelude {
            if self.globals.contains_key(name) {
                return self.err(span, format!("global `{}` is already defined", name));
            }
            let var = Var { ty, rm: self.new_global() };
            self.globals.insert(name, var);
            Ok(var)
        } else {
            if self.scopes[self.block_start..].iter().any(|s| s.0 == name) {
                return Err(self
                    .diag(span, format!("`{}` is already defined in this block", name))
                    .hint(&format!("to change its value, drop the `let`: `{} = ...`", name)));
            }
            let var = Var { ty, rm: self.new_slot() };
            self.scopes.push((name, var));
            Ok(var)
        }
    }

    fn store(&mut self, v: Var) {
        if v.ty == Type::Float {
            self.asm.movsd_rm_x(v.rm, 0);
        } else {
            self.asm.mov_rm_r(v.rm, RAX);
        }
    }

    fn ends_with_jump(body: &[Stmt]) -> bool {
        matches!(
            body.last().map(|s| &s.kind),
            Some(StmtKind::Return(_) | StmtKind::Break | StmtKind::Continue)
        )
    }

    fn stmt(&mut self, s: &'a Stmt<'a>) -> R<()> {
        self.mark_line(s.span);
        match &s.kind {
            StmtKind::Let { name, ty, init } => {
                // `let x = 5` can store the constant straight into memory.
                if let (ExprKind::Int(v), None | Some(Type::Int)) = (&init.kind, ty) {
                    if fits32(*v) {
                        let var = self.declare(name, Type::Int, s.span)?;
                        self.asm.mov_rm_i(var.rm, *v as i32);
                        return Ok(());
                    }
                }
                let t = match ty {
                    Some(want) => self.expr_as(init, *want)?,
                    None => self.expr(init)?,
                };
                if t == Type::Void {
                    return self.err(init.span, "this call returns nothing, so there is no value to store");
                }
                let var = self.declare(name, t, s.span)?;
                self.store(var);
            }
            StmtKind::Assign { target, value } => match &target.kind {
                ExprKind::Var(name) => {
                    let Some(var) = self.lookup(name) else {
                        return Err(self.unknown_var(name, target.span));
                    };
                    self.assign_var(var, name, value)?;
                }
                ExprKind::Index(base, index) => self.assign_index(base, index, value)?,
                _ => unreachable!("the parser only accepts variables and elements"),
            },
            StmtKind::If { cond, then, els } => {
                let else_l = self.asm.label();
                self.cond(cond, else_l, false)?;
                self.block(then)?;
                if els.is_empty() {
                    self.asm.bind(else_l);
                } else {
                    let end = self.asm.label();
                    if !Self::ends_with_jump(then) {
                        self.asm.jmp(end);
                    }
                    self.asm.bind(else_l);
                    self.block(els)?;
                    self.asm.bind(end);
                }
            }
            StmtKind::While { cond, body } => {
                // The test sits at the bottom so each iteration takes one jump:
                //       jmp test
                // top:  body
                // test: if cond goto top
                let (top, test, end) = (self.asm.label(), self.asm.label(), self.asm.label());
                self.asm.jmp(test);
                self.asm.bind(top);
                self.loops.push((end, test));
                self.block(body)?;
                self.loops.pop();
                self.asm.bind(test);
                self.mark_line(s.span);
                self.cond(cond, top, true)?;
                self.asm.bind(end);
            }
            StmtKind::For { var, from, to, body } => {
                let saved = (self.scopes.len(), self.block_start);
                self.expr_as(from, Type::Int)?;
                // The end value is computed once, before the loop.
                let limit = match to.kind {
                    ExprKind::Int(v) if fits32(v) => {
                        self.next_slot += 1; // keep slot numbering in step with the parser
                        IntRhs::Imm(v as i32)
                    }
                    _ => {
                        self.asm.push(RAX);
                        self.expr_as(to, Type::Int)?;
                        let slot = self.new_slot();
                        self.asm.mov_rm_r(slot, RAX);
                        self.asm.pop(RAX);
                        IntRhs::Rm(slot)
                    }
                };
                self.block_start = self.scopes.len();
                let slot = self.new_slot();
                if var.starts_with("__") && !self.in_prelude {
                    return self.err(s.span, "names starting with `__` are reserved for the compiler");
                }
                self.scopes.push((var, Var { ty: Type::Int, rm: slot }));
                self.asm.mov_rm_r(slot, RAX);
                let (top, next, test, end) =
                    (self.asm.label(), self.asm.label(), self.asm.label(), self.asm.label());
                self.asm.jmp(test);
                self.asm.bind(top);
                self.loops.push((end, next));
                self.block(body)?;
                self.loops.pop();
                self.asm.bind(next);
                self.mark_line(s.span);
                self.asm.inc(slot);
                self.asm.bind(test);
                self.asm.mov_r_rm(RAX, slot);
                match limit {
                    IntRhs::Imm(v) => self.asm.alu_i(Alu::Cmp, Rm::Reg(RAX), v),
                    IntRhs::Rm(m) => self.asm.alu(Alu::Cmp, RAX, m),
                }
                self.asm.jcc(CC_L, top);
                self.asm.bind(end);
                self.scopes.truncate(saved.0);
                self.block_start = saved.1;
            }
            StmtKind::Return(value) => {
                let Some(f) = self.cur_fn else {
                    return Err(self
                        .diag(s.span, "`return` outside of a function")
                        .hint("to stop the program here, call `exit(0)`"));
                };
                match value {
                    Some(e) => {
                        if f.ret == Type::Void {
                            return self.err(e.span, format!("`{}` returns nothing, but a value is returned here", f.name));
                        }
                        self.expr_as(e, f.ret)?;
                    }
                    None => {
                        if f.ret != Type::Void {
                            return self.err(
                                s.span,
                                format!("`{}` returns {}, so `return` needs a value", f.name, f.ret.name()),
                            );
                        }
                    }
                }
                self.epilogue();
            }
            StmtKind::Break | StmtKind::Continue => {
                let Some(&(brk, cont)) = self.loops.last() else {
                    let word = if s.kind == StmtKind::Break { "break" } else { "continue" };
                    return self.err(s.span, format!("`{}` outside of a loop", word));
                };
                self.asm.jmp(if s.kind == StmtKind::Break { brk } else { cont });
            }
            StmtKind::Expr(e) => {
                self.expr(e)?;
            }
        }
        Ok(())
    }

    fn assign_var(&mut self, var: Var, name: &str, value: &'a Expr<'a>) -> R<()> {
        if var.ty == Type::Int {
            match &value.kind {
                // x = constant
                ExprKind::Int(v) if fits32(*v) => {
                    self.asm.mov_rm_i(var.rm, *v as i32);
                    return Ok(());
                }
                // x = x + constant  /  x = x - constant: update in place
                ExprKind::Binary(op @ (BinOp::Add | BinOp::Sub), l, r) => {
                    if let (ExprKind::Var(n), ExprKind::Int(c)) = (&l.kind, &r.kind) {
                        if *n == name && fits32(*c) {
                            match (*op, *c) {
                                (BinOp::Add, 1) => self.asm.inc(var.rm),
                                (BinOp::Sub, 1) => self.asm.dec(var.rm),
                                (BinOp::Add, c) => self.asm.alu_i(Alu::Add, var.rm, c as i32),
                                (_, c) => self.asm.alu_i(Alu::Sub, var.rm, c as i32),
                            }
                            return Ok(());
                        }
                    }
                }
                _ => {}
            }
        }
        self.expr_as(value, var.ty)?;
        self.store(var);
        Ok(())
    }

    /// Bounds check: `index` (a register) against the length stored just
    /// before the elements that `base` points to.
    fn check_index(&mut self, index: u8, base: u8, line: u32) {
        if self.opts.checks {
            self.asm.alu(Alu::Cmp, index, Rm::Base(base, -8));
            // Unsigned compare, so a negative index fails too.
            let t = self.trap(Rt::TrapIndex, line);
            self.asm.jcc(CC_AE, t);
        }
    }

    /// If `e` is a plain variable holding something indexable, return it.
    fn indexable_var(&self, e: &Expr<'a>) -> Option<Var> {
        match &e.kind {
            ExprKind::Var(n) => self.lookup(n).filter(|v| !is_num(v.ty)),
            _ => None,
        }
    }

    fn not_indexable<T>(&self, base: &Expr<'a>, t: Type) -> R<T> {
        Err(self
            .diag(base.span, format!("cannot index {}", describe(t)))
            .hint("only arrays, byte buffers and strings have elements"))
    }

    fn assign_index(&mut self, base: &'a Expr<'a>, index: &'a Expr<'a>, value: &'a Expr<'a>) -> R<()> {
        // Afterwards: rcx = base pointer, rdx = index, value in rax / xmm0.
        let tb;
        if let Some(var) = self.indexable_var(base) {
            tb = var.ty;
            let want = self.elem_type(base, tb, true)?;
            match self.simple(index) {
                Some(Simple::Imm(v)) if fits32(v) => {
                    self.expr_as(value, want)?;
                    self.asm.mov_ri(RDX, v);
                }
                Some(Simple::Mem(m @ Rm::Base(..), Type::Int)) => {
                    self.expr_as(value, want)?;
                    self.asm.mov_r_rm(RDX, m);
                }
                _ => {
                    self.expr_as(index, Type::Int)?;
                    self.asm.push(RAX);
                    self.expr_as(value, want)?;
                    self.asm.pop(RDX);
                }
            }
            self.asm.mov_r_rm(RCX, var.rm);
        } else {
            tb = self.expr(base)?;
            let want = self.elem_type(base, tb, true)?;
            self.asm.push(RAX);
            self.expr_as(index, Type::Int)?;
            self.asm.push(RAX);
            self.expr_as(value, want)?;
            self.asm.pop(RDX);
            self.asm.pop(RCX);
        }
        self.check_index(RDX, RCX, index.span.line);
        match tb {
            Type::Ints => self.asm.mov_rm_r(Rm::Idx(RCX, RDX, 3, 0), RAX),
            Type::Floats => self.asm.movsd_rm_x(Rm::Idx(RCX, RDX, 3, 0), 0),
            _ => self.asm.mov_m8_r(Rm::Idx(RCX, RDX, 0, 0), RAX),
        }
        Ok(())
    }

    /// Element type of an indexable type, or an error.
    fn elem_type(&self, base: &Expr<'a>, t: Type, writing: bool) -> R<Type> {
        match t {
            Type::Ints | Type::Bytes => Ok(Type::Int),
            Type::Floats => Ok(Type::Float),
            Type::Str if !writing => Ok(Type::Int),
            Type::Str => Err(self
                .diag(base.span, "strings are read-only")
                .hint("copy the bytes into a `bytes(n)` buffer to change them")),
            _ => self.not_indexable(base, t),
        }
    }

    // ----- conditions -------------------------------------------------------

    /// Generate code that jumps to `target` when `e` is true (`jump_if`) or
    /// false (`!jump_if`), and falls through otherwise.  Comparisons turn
    /// directly into a compare-and-branch; `and`/`or` short-circuit.
    fn cond(&mut self, e: &'a Expr<'a>, target: Label, jump_if: bool) -> R<()> {
        match &e.kind {
            ExprKind::Binary(op, l, r) if op.is_comparison() => {
                let flags = self.compare(*op, l, r)?;
                match (flags, jump_if) {
                    (Flags::Cc(cc), true) => self.asm.jcc(cc, target),
                    (Flags::Cc(cc), false) => self.asm.jcc(cc ^ 1, target),
                    (Flags::FloatEq, false) | (Flags::FloatNe, true) => {
                        self.asm.jcc(CC_P, target);
                        self.asm.jcc(CC_NE, target);
                    }
                    (Flags::FloatEq, true) | (Flags::FloatNe, false) => {
                        let skip = self.asm.label();
                        self.asm.jcc(CC_P, skip);
                        self.asm.jcc(CC_E, target);
                        self.asm.bind(skip);
                    }
                }
            }
            ExprKind::Binary(BinOp::And, a, b) => {
                if jump_if {
                    let skip = self.asm.label();
                    self.cond(a, skip, false)?;
                    self.cond(b, target, true)?;
                    self.asm.bind(skip);
                } else {
                    self.cond(a, target, false)?;
                    self.cond(b, target, false)?;
                }
            }
            ExprKind::Binary(BinOp::Or, a, b) => {
                if jump_if {
                    self.cond(a, target, true)?;
                    self.cond(b, target, true)?;
                } else {
                    let skip = self.asm.label();
                    self.cond(a, skip, true)?;
                    self.cond(b, target, false)?;
                    self.asm.bind(skip);
                }
            }
            ExprKind::Unary(UnOp::Not, a) => self.cond(a, target, !jump_if)?,
            ExprKind::Int(v) => {
                if (*v != 0) == jump_if {
                    self.asm.jmp(target);
                }
            }
            _ => {
                let t = self.expr(e)?;
                if t != Type::Int {
                    return Err(self
                        .diag(e.span, format!("a condition must be an int (0 is false), but this is {}", describe(t)))
                        .hint("compare it with something, for example `x != 0.0`"));
                }
                self.asm.test_rr(RAX, RAX);
                self.asm.jcc(if jump_if { CC_NE } else { CC_E }, target);
            }
        }
        Ok(())
    }

    /// `and`, `or`, `not` used as a value: 1 or 0 in `rax`.
    fn bool_value(&mut self, e: &'a Expr<'a>) -> R<Type> {
        let (no, end) = (self.asm.label(), self.asm.label());
        self.cond(e, no, false)?;
        self.asm.mov_ri(RAX, 1);
        self.asm.jmp(end);
        self.asm.bind(no);
        self.asm.mov_ri(RAX, 0);
        self.asm.bind(end);
        Ok(Type::Int)
    }

    fn compare(&mut self, op: BinOp, l: &'a Expr<'a>, r: &'a Expr<'a>) -> R<Flags> {
        // `variable <op> constant` needs no register at all.
        let (ready, swapped) = match (self.simple(l), self.simple(r)) {
            (Some(Simple::Mem(m, Type::Int)), Some(Simple::Imm(v))) if fits32(v) => {
                self.asm.alu_i(Alu::Cmp, m, v as i32);
                return Ok(Flags::Cc(match op {
                    BinOp::Eq => CC_E,
                    BinOp::Ne => CC_NE,
                    BinOp::Lt => CC_L,
                    BinOp::Le => CC_LE,
                    BinOp::Gt => CC_G,
                    _ => CC_GE,
                }));
            }
            _ => self.operands(op, l, r, true)?,
        };
        Ok(match ready {
            Ready::Int(rhs) => {
                match rhs {
                    IntRhs::Imm(v) => self.asm.alu_i(Alu::Cmp, Rm::Reg(RAX), v),
                    IntRhs::Rm(m) => self.asm.alu(Alu::Cmp, RAX, m),
                }
                let cc = match op {
                    BinOp::Eq => CC_E,
                    BinOp::Ne => CC_NE,
                    BinOp::Lt => CC_L,
                    BinOp::Le => CC_LE,
                    BinOp::Gt => CC_G,
                    _ => CC_GE,
                };
                // If the operands were evaluated the other way round, mirror
                // the ordering (equality is symmetric).
                Flags::Cc(match (swapped, cc) {
                    (true, CC_L) => CC_G,
                    (true, CC_LE) => CC_GE,
                    (true, CC_G) => CC_L,
                    (true, CC_GE) => CC_LE,
                    (_, cc) => cc,
                })
            }
            Ready::Float(rm) => match op {
                // After `ucomisd a, b`: "above" means a > b, and every
                // "above" test is false when either side is NaN.  So `<` is
                // done as `b > a` to get NaN right for free.
                BinOp::Gt | BinOp::Ge => {
                    self.asm.ucomisd(0, rm);
                    Flags::Cc(if op == BinOp::Gt { CC_A } else { CC_AE })
                }
                BinOp::Lt | BinOp::Le => {
                    if rm != Rm::Reg(1) {
                        self.asm.movsd_x_rm(1, rm);
                    }
                    self.asm.ucomisd(1, Rm::Reg(0));
                    Flags::Cc(if op == BinOp::Lt { CC_A } else { CC_AE })
                }
                BinOp::Eq => {
                    self.asm.ucomisd(0, rm);
                    Flags::FloatEq
                }
                _ => {
                    self.asm.ucomisd(0, rm);
                    Flags::FloatNe
                }
            },
        })
    }

    // ----- binary operators -------------------------------------------------

    fn need_num(&self, op: BinOp, e: &Expr<'a>, t: Type) -> R<()> {
        if is_num(t) {
            return Ok(());
        }
        let d = self.diag(e.span, format!("`{}` needs numbers, but this is {}", op.text(), describe(t)));
        Err(match (t, op) {
            (Type::Str, BinOp::Add) => d.hint("strings cannot be joined; print the pieces one after another: `print(a, b)`"),
            (Type::Str, BinOp::Eq | BinOp::Ne) => d.hint("compare strings byte by byte, e.g. `s[0] == 'a'`"),
            (Type::Void, _) => d.hint("this function does not return a value"),
            _ => d,
        })
    }

    /// Evaluate both operands of `op` and leave them ready to combine.
    ///
    /// Returns `swapped = true` if (only when `allow_swap`) the *right*
    /// operand ended up in `rax` and the left one is the `IntRhs`.
    fn operands(&mut self, op: BinOp, l: &'a Expr<'a>, r: &'a Expr<'a>, allow_swap: bool) -> R<(Ready, bool)> {
        // Case 1: the right side is a constant or variable - no temporaries.
        if let Some(rs) = self.simple(r) {
            let tl = self.expr(l)?;
            self.need_num(op, l, tl)?;
            return Ok((self.with_simple_rhs(tl, rs), false));
        }
        // Case 2: the left side is a constant or a local.  Evaluating the
        // right side first is safe because it cannot change either (only a
        // global could be modified by a call inside `r`).
        let ls = self.simple(l).filter(|s| !matches!(s, Simple::Mem(Rm::Abs(_), _)));
        if let Some(ls) = ls {
            let tr = self.expr(r)?;
            self.need_num(op, r, tr)?;
            let int_lhs = match ls {
                Simple::Imm(v) if fits32(v) => Some(IntRhs::Imm(v as i32)),
                Simple::Mem(m, Type::Int) => Some(IntRhs::Rm(m)),
                _ => None,
            };
            if tr == Type::Int {
                if let (Some(lhs), true) = (int_lhs, allow_swap) {
                    return Ok((Ready::Int(lhs), true));
                }
                if !matches!(ls, Simple::FLit(_) | Simple::Mem(_, Type::Float)) {
                    self.asm.mov_r_rm(RCX, Rm::Reg(RAX));
                    match ls {
                        Simple::Imm(v) => self.asm.mov_ri(RAX, v),
                        Simple::Mem(m, _) => self.asm.mov_r_rm(RAX, m),
                        Simple::FLit(_) => unreachable!(),
                    }
                    return Ok((Ready::Int(IntRhs::Rm(Rm::Reg(RCX))), false));
                }
            }
            // A float is involved: right side to xmm1, left side to xmm0.
            if tr == Type::Int {
                self.asm.cvtsi2sd(1, Rm::Reg(RAX));
            } else {
                self.asm.movsd_x_rm(1, Rm::Reg(0));
            }
            match ls {
                Simple::Imm(v) => self.fconst(0, v as f64),
                Simple::FLit(v) => self.fconst(0, v),
                Simple::Mem(m, Type::Int) => self.asm.cvtsi2sd(0, m),
                Simple::Mem(m, _) => self.asm.movsd_x_rm(0, m),
            }
            return Ok((Ready::Float(Rm::Reg(1)), false));
        }
        // Case 3: both sides are real computations; park the left value on
        // the stack while the right one is worked out.
        let tl = self.expr(l)?;
        self.need_num(op, l, tl)?;
        if tl == Type::Float {
            self.asm.movq_r_x(RAX, 0);
        }
        self.asm.push(RAX);
        let tr = self.expr(r)?;
        self.need_num(op, r, tr)?;
        Ok((
            match (tl, tr) {
                (Type::Int, Type::Int) => {
                    self.asm.mov_r_rm(RCX, Rm::Reg(RAX));
                    self.asm.pop(RAX);
                    Ready::Int(IntRhs::Rm(Rm::Reg(RCX)))
                }
                (Type::Float, Type::Float) => {
                    self.asm.movsd_x_rm(1, Rm::Reg(0));
                    self.asm.pop(RAX);
                    self.asm.movq_x_r(0, RAX);
                    Ready::Float(Rm::Reg(1))
                }
                (Type::Int, _) => {
                    self.asm.movsd_x_rm(1, Rm::Reg(0));
                    self.asm.pop(RAX);
                    self.asm.cvtsi2sd(0, Rm::Reg(RAX));
                    Ready::Float(Rm::Reg(1))
                }
                _ => {
                    self.asm.cvtsi2sd(1, Rm::Reg(RAX));
                    self.asm.pop(RAX);
                    self.asm.movq_x_r(0, RAX);
                    Ready::Float(Rm::Reg(1))
                }
            },
            false,
        ))
    }

    /// The left value (type `tl`) is in rax/xmm0; describe how to reach the
    /// simple right operand, converting int to float where the two differ.
    fn with_simple_rhs(&mut self, tl: Type, rs: Simple) -> Ready {
        match (tl, rs) {
            (Type::Int, Simple::Imm(v)) => {
                if fits32(v) {
                    Ready::Int(IntRhs::Imm(v as i32))
                } else {
                    self.asm.mov_ri(RCX, v);
                    Ready::Int(IntRhs::Rm(Rm::Reg(RCX)))
                }
            }
            (Type::Int, Simple::Mem(m, Type::Int)) => Ready::Int(IntRhs::Rm(m)),
            (Type::Int, Simple::Mem(m, _)) => {
                self.asm.cvtsi2sd(0, Rm::Reg(RAX));
                Ready::Float(m)
            }
            (Type::Int, Simple::FLit(v)) => {
                self.asm.cvtsi2sd(0, Rm::Reg(RAX));
                self.fconst(1, v);
                Ready::Float(Rm::Reg(1))
            }
            (_, Simple::Imm(v)) => {
                self.fconst(1, v as f64);
                Ready::Float(Rm::Reg(1))
            }
            (_, Simple::FLit(v)) => {
                self.fconst(1, v);
                Ready::Float(Rm::Reg(1))
            }
            (_, Simple::Mem(m, Type::Int)) => {
                self.asm.cvtsi2sd(1, m);
                Ready::Float(Rm::Reg(1))
            }
            (_, Simple::Mem(m, _)) => Ready::Float(m),
        }
    }

    fn binary(&mut self, e: &'a Expr<'a>, op: BinOp, l: &'a Expr<'a>, r: &'a Expr<'a>) -> R<Type> {
        if op.is_comparison() {
            // Comparison used as a value: materialise the flags as 0 or 1.
            match self.compare(op, l, r)? {
                Flags::Cc(cc) => self.asm.setcc(cc, RAX),
                Flags::FloatEq => {
                    self.asm.setcc(CC_E, RAX);
                    self.asm.setcc(CC_NP, RCX);
                    self.asm.raw(&[0x20, 0xC8], "and al, cl");
                }
                Flags::FloatNe => {
                    self.asm.setcc(CC_NE, RAX);
                    self.asm.setcc(CC_P, RCX);
                    self.asm.raw(&[0x08, 0xC8], "or al, cl");
                }
            }
            self.asm.raw(&[0x0F, 0xB6, 0xC0], "movzx eax, al");
            return Ok(Type::Int);
        }
        let commutes = matches!(op, BinOp::Add | BinOp::Mul | BinOp::BitAnd | BinOp::BitOr | BinOp::BitXor);
        let (ready, _) = self.operands(op, l, r, commutes)?;
        match ready {
            Ready::Int(rhs) => self.int_op(e, op, rhs, r),
            Ready::Float(rm) => {
                let sse = match op {
                    BinOp::Add => Sse::Add,
                    BinOp::Sub => Sse::Sub,
                    BinOp::Mul => Sse::Mul,
                    BinOp::Div => Sse::Div,
                    _ => {
                        return Err(self
                            .diag(e.span, format!("`{}` only works on ints, but a float is involved", op.text()))
                            .hint("convert with `int(x)` first"))
                    }
                };
                self.asm.sse(sse, 0, rm);
                Ok(Type::Float)
            }
        }
    }

    /// Integer `rax = rax op rhs`.
    fn int_op(&mut self, e: &'a Expr<'a>, op: BinOp, rhs: IntRhs, r: &'a Expr<'a>) -> R<Type> {
        let alu = |op| match op {
            BinOp::Add => Some(Alu::Add),
            BinOp::Sub => Some(Alu::Sub),
            BinOp::BitAnd => Some(Alu::And),
            BinOp::BitOr => Some(Alu::Or),
            BinOp::BitXor => Some(Alu::Xor),
            _ => None,
        };
        if let Some(a) = alu(op) {
            match rhs {
                IntRhs::Imm(v) => self.asm.alu_i(a, Rm::Reg(RAX), v),
                IntRhs::Rm(m) => self.asm.alu(a, RAX, m),
            }
            return Ok(Type::Int);
        }
        match op {
            BinOp::Mul => match rhs {
                IntRhs::Imm(v) => self.asm.imul_i(RAX, Rm::Reg(RAX), v),
                IntRhs::Rm(m) => self.asm.imul(RAX, m),
            },
            BinOp::Div | BinOp::Mod => {
                let divisor = match rhs {
                    IntRhs::Imm(0) => {
                        return self.err(e.span, "division by zero");
                    }
                    IntRhs::Imm(v) => {
                        self.asm.mov_ri(RCX, v as i64);
                        Rm::Reg(RCX)
                    }
                    IntRhs::Rm(m) => {
                        if self.opts.checks {
                            match m {
                                Rm::Reg(reg) => self.asm.test_rr(reg, reg),
                                m => self.asm.alu_i(Alu::Cmp, m, 0),
                            }
                            let t = self.trap(Rt::TrapDiv, r.span.line);
                            self.asm.jcc(CC_E, t);
                        }
                        m
                    }
                };
                // Sign-extend rax into rdx:rax, then divide.
                self.asm.raw(&[0x48, 0x99], "cqo");
                self.asm.idiv(divisor);
                if op == BinOp::Mod {
                    self.asm.mov_r_rm(RAX, Rm::Reg(RDX));
                }
            }
            BinOp::Shl | BinOp::Shr => {
                // `>>` is an arithmetic shift: it keeps the sign.
                let ext = if op == BinOp::Shl { 4 } else { 7 };
                match rhs {
                    IntRhs::Imm(v) => self.asm.shift_i(ext, RAX, (v & 63) as u8),
                    IntRhs::Rm(m) => {
                        if m != Rm::Reg(RCX) {
                            self.asm.mov_r_rm(RCX, m);
                        }
                        self.asm.shift_cl(ext, RAX);
                    }
                }
            }
            _ => unreachable!(),
        }
        Ok(Type::Int)
    }

    // ----- expressions ------------------------------------------------------

    /// Evaluate `e` and require type `want`, converting int to float.
    fn expr_as(&mut self, e: &'a Expr<'a>, want: Type) -> R<Type> {
        if want == Type::Float {
            if let ExprKind::Int(v) = e.kind {
                self.fconst(0, v as f64);
                return Ok(Type::Float);
            }
        }
        let t = self.expr(e)?;
        if t == want {
            return Ok(t);
        }
        if t == Type::Int && want == Type::Float {
            self.asm.cvtsi2sd(0, Rm::Reg(RAX));
            return Ok(Type::Float);
        }
        let d = self.diag(e.span, format!("expected {}, but this is {}", describe(want), describe(t)));
        Err(if t == Type::Float && want == Type::Int {
            d.hint("floats are not converted silently; use `int(x)` to truncate")
        } else {
            d
        })
    }

    fn expr(&mut self, e: &'a Expr<'a>) -> R<Type> {
        match &e.kind {
            ExprKind::Int(v) => {
                self.asm.mov_ri(RAX, *v);
                Ok(Type::Int)
            }
            ExprKind::Float(v) => {
                self.fconst(0, *v);
                Ok(Type::Float)
            }
            ExprKind::Str(s) => {
                let l = self.string(s, true);
                self.asm.lea(RAX, Rm::Rip(l));
                Ok(Type::Str)
            }
            ExprKind::Var(name) => {
                let Some(v) = self.lookup(name) else {
                    return Err(self.unknown_var(name, e.span));
                };
                if v.ty == Type::Float {
                    self.asm.movsd_x_rm(0, v.rm);
                } else {
                    self.asm.mov_r_rm(RAX, v.rm);
                }
                Ok(v.ty)
            }
            ExprKind::Unary(UnOp::Not, _) | ExprKind::Binary(BinOp::And | BinOp::Or, _, _) => self.bool_value(e),
            ExprKind::Unary(op, a) => {
                let t = self.expr(a)?;
                match (op, t) {
                    (UnOp::Neg, Type::Int) => self.asm.neg(Rm::Reg(RAX)),
                    (UnOp::Neg, Type::Float) => {
                        // Flip the sign bit.
                        self.asm.movq_r_x(RAX, 0);
                        self.asm.raw(&[0x48, 0x0F, 0xBA, 0xF8, 0x3F], "btc rax, 63");
                        self.asm.movq_x_r(0, RAX);
                    }
                    (UnOp::BitNot, Type::Int) => self.asm.not(Rm::Reg(RAX)),
                    _ => {
                        let sym = if *op == UnOp::Neg { "-" } else { "~" };
                        return self.err(a.span, format!("`{}` cannot be applied to {}", sym, describe(t)));
                    }
                }
                Ok(t)
            }
            ExprKind::Binary(op, l, r) => self.binary(e, *op, l, r),
            ExprKind::Call(name, args) => self.call(e, name, args),
            ExprKind::Index(base, index) => {
                // Afterwards: rcx = base pointer, rax = index.
                let tb;
                if let Some(var) = self.indexable_var(base) {
                    tb = var.ty;
                    self.elem_type(base, tb, false)?;
                    self.expr_as(index, Type::Int)?;
                    self.asm.mov_r_rm(RCX, var.rm);
                } else {
                    tb = self.expr(base)?;
                    self.elem_type(base, tb, false)?;
                    self.asm.push(RAX);
                    self.expr_as(index, Type::Int)?;
                    self.asm.pop(RCX);
                }
                match tb {
                    Type::Ints => {
                        self.check_index(RAX, RCX, index.span.line);
                        self.asm.mov_r_rm(RAX, Rm::Idx(RCX, RAX, 3, 0));
                        Ok(Type::Int)
                    }
                    Type::Floats => {
                        self.check_index(RAX, RCX, index.span.line);
                        self.asm.movsd_x_rm(0, Rm::Idx(RCX, RAX, 3, 0));
                        Ok(Type::Float)
                    }
                    Type::Bytes => {
                        self.check_index(RAX, RCX, index.span.line);
                        self.asm.movzx_r_m8(RAX, Rm::Idx(RCX, RAX, 0, 0));
                        Ok(Type::Int)
                    }
                    // Strings carry no length, so there is nothing to check
                    // against; reading stops being meaningful after the NUL.
                    _ => {
                        self.asm.movzx_r_m8(RAX, Rm::Idx(RCX, RAX, 0, 0));
                        Ok(Type::Int)
                    }
                }
            }
            ExprKind::ArrayLit(items) => {
                let n = items.len() as i64;
                self.asm.mov_ri(RAX, n);
                self.asm.mov_ri(RDX, n * 8);
                self.call_rt(Rt::Alloc);
                self.asm.push(RAX);
                let mut elem = None;
                for (i, item) in items.iter().enumerate() {
                    let t = match elem {
                        None => {
                            let t = self.expr(item)?;
                            if !is_num(t) {
                                return self.err(item.span, format!("array elements must be numbers, but this is {}", describe(t)));
                            }
                            elem = Some(t);
                            t
                        }
                        Some(want) => self.expr_as(item, want)?,
                    };
                    self.asm.mov_r_rm(RCX, Rm::Base(RSP, 0));
                    let slot = Rm::Base(RCX, 8 * i as i32);
                    if t == Type::Float {
                        self.asm.movsd_rm_x(slot, 0);
                    } else {
                        self.asm.mov_rm_r(slot, RAX);
                    }
                }
                self.asm.pop(RAX);
                Ok(if elem == Some(Type::Float) { Type::Floats } else { Type::Ints })
            }
        }
    }

    // ----- calls ------------------------------------------------------------

    fn call(&mut self, e: &'a Expr<'a>, name: &'a str, args: &'a [Expr<'a>]) -> R<Type> {
        if let Some(t) = self.builtin(e, name, args)? {
            return Ok(t);
        }
        let Some((f, label)) = self.use_func(name)? else {
            let d = self.diag(Span { len: name.len() as u32, ..e.span }, format!("unknown function `{}`", name));
            let names = self
                .user_funcs
                .keys()
                .chain(self.prelude_funcs.keys())
                .copied()
                .chain(BUILTINS.iter().copied());
            return Err(match suggest(name, names) {
                Some(s) => d.hint(&format!("did you mean `{}`?", s)),
                None if self.lookup(name).is_some() => d.hint(&format!("`{}` is a variable, not a function", name)),
                None => d,
            });
        };
        if args.len() != f.params.len() {
            let sig: Vec<String> = f.params.iter().map(|p| format!("{}: {}", p.0, p.1.name())).collect();
            return Err(self
                .diag(e.span, format!(
                    "`{}` takes {}, but {} given",
                    name,
                    count(f.params.len(), "argument"),
                    if args.len() == 1 { "1 was".to_string() } else { format!("{} were", args.len()) }
                ))
                .hint(&format!("it is defined as `fn {}({})`", name, sig.join(", "))));
        }
        for (arg, param) in args.iter().zip(&f.params) {
            self.push_arg(arg, param.1)?;
        }
        self.asm.call(label);
        if !args.is_empty() {
            self.asm.alu_i(Alu::Add, Rm::Reg(RSP), 8 * args.len() as i32);
        }
        Ok(f.ret)
    }

    fn push_arg(&mut self, arg: &'a Expr<'a>, want: Type) -> R<()> {
        match (self.simple(arg), want) {
            (Some(Simple::Imm(v)), Type::Int) if fits32(v) => self.asm.push_i(v as i32),
            (Some(Simple::Mem(m, t)), _) if t == want => self.asm.push_rm(m),
            _ => {
                if self.expr_as(arg, want)? == Type::Float {
                    self.asm.movq_r_x(RAX, 0);
                }
                self.asm.push(RAX);
            }
        }
        Ok(())
    }

    fn arity(&self, e: &Expr<'a>, name: &str, args: &[Expr<'a>], n: usize) -> R<()> {
        if args.len() == n {
            return Ok(());
        }
        self.err(
            e.span,
            format!(
                "`{}` takes {}, but {} given",
                name,
                count(n, "argument"),
                if args.len() == 1 { "1 was".to_string() } else { format!("{} were", args.len()) }
            ),
        )
    }

    /// Built-in functions are generated inline.  Returns `None` if `name` is
    /// not a built-in.
    fn builtin(&mut self, e: &'a Expr<'a>, name: &'a str, args: &'a [Expr<'a>]) -> R<Option<Type>> {
        let t = match name {
            "print" | "println" => {
                self.print(args, name == "println")?;
                Type::Void
            }
            "putc" => {
                self.arity(e, name, args, 1)?;
                self.expr_as(&args[0], Type::Int)?;
                self.call_rt(Rt::Putc);
                Type::Void
            }
            "flush" => {
                self.arity(e, name, args, 0)?;
                self.call_rt(Rt::Flush);
                Type::Void
            }
            "exit" => {
                self.arity(e, name, args, 1)?;
                self.expr_as(&args[0], Type::Int)?;
                self.asm.mov_r_rm(RDI, Rm::Reg(RAX));
                let l = self.rt(Rt::Exit);
                self.asm.jmp(l);
                Type::Void
            }
            "syscall" => {
                if args.is_empty() || args.len() > 7 {
                    return Err(self
                        .diag(e.span, "`syscall` takes the call number and up to 6 arguments")
                        .hint("for example `syscall(1, 1, \"hi\\n\", 3)` is write(stdout, \"hi\\n\", 3)"));
                }
                // Linux x86-64: number in rax, arguments in rdi rsi rdx r10 r8 r9.
                const REGS: [u8; 7] = [RAX, RDI, RSI, RDX, R10, R8, R9];
                // When every argument is a constant or a variable, load the
                // registers directly; nothing can clobber them in between.
                let direct = args.iter().all(|a| match &a.kind {
                    ExprKind::Int(_) | ExprKind::Str(_) => true,
                    ExprKind::Var(n) => self.lookup(n).map_or(false, |v| v.ty != Type::Float),
                    _ => false,
                });
                if direct {
                    for (a, &reg) in args.iter().zip(&REGS) {
                        match &a.kind {
                            ExprKind::Int(v) => self.asm.mov_ri(reg, *v),
                            ExprKind::Str(s) => {
                                let l = self.string(s, true);
                                self.asm.lea(reg, Rm::Rip(l));
                            }
                            ExprKind::Var(n) => {
                                let v = self.lookup(n).unwrap();
                                self.asm.mov_r_rm(reg, v.rm);
                            }
                            _ => unreachable!(),
                        }
                    }
                    self.asm.raw(&[0x0F, 0x05], "syscall");
                    return Ok(Some(Type::Int));
                }
                for a in args {
                    let t = self.expr(a)?;
                    if t == Type::Float || t == Type::Void {
                        return self.err(a.span, format!("a system call argument must be an int or a pointer, not {}", describe(t)));
                    }
                    self.asm.push(RAX);
                }
                for i in (0..args.len()).rev() {
                    self.asm.pop(REGS[i]);
                }
                self.asm.raw(&[0x0F, 0x05], "syscall");
                Type::Int
            }
            "array" | "floats" | "bytes" => {
                self.arity(e, name, args, 1)?;
                self.expr_as(&args[0], Type::Int)?;
                self.asm.mov_r_rm(RDX, Rm::Reg(RAX));
                if name != "bytes" {
                    self.asm.shift_i(4, RDX, 3);
                }
                self.call_rt(Rt::Alloc);
                match name {
                    "array" => Type::Ints,
                    "floats" => Type::Floats,
                    _ => Type::Bytes,
                }
            }
            "len" => {
                self.arity(e, name, args, 1)?;
                if let ExprKind::Str(s) = &args[0].kind {
                    self.asm.mov_ri(RAX, s.len() as i64);
                    return Ok(Some(Type::Int));
                }
                match self.expr(&args[0])? {
                    Type::Str => {
                        self.asm.mov_r_rm(RSI, Rm::Reg(RAX));
                        self.call_rt(Rt::Strlen);
                        self.asm.mov_r_rm(RAX, Rm::Reg(RDX));
                    }
                    Type::Ints | Type::Floats | Type::Bytes => self.asm.mov_r_rm(RAX, Rm::Base(RAX, -8)),
                    t => return self.err(args[0].span, format!("{} has no length", describe(t))),
                }
                Type::Int
            }
            "int" => {
                self.arity(e, name, args, 1)?;
                match self.expr(&args[0])? {
                    Type::Int => {}
                    Type::Float => self.asm.cvttsd2si(RAX, 0),
                    t => {
                        return Err(self
                            .diag(args[0].span, format!("cannot convert {} to int", describe(t)))
                            .hint("to read a number from a string use `parse_int(s)`"))
                    }
                }
                Type::Int
            }
            "float" => {
                self.arity(e, name, args, 1)?;
                match self.expr(&args[0])? {
                    Type::Float => {}
                    Type::Int => self.asm.cvtsi2sd(0, Rm::Reg(RAX)),
                    t => return self.err(args[0].span, format!("cannot convert {} to float", describe(t))),
                }
                Type::Float
            }
            "sqrt" => {
                self.arity(e, name, args, 1)?;
                self.expr_as(&args[0], Type::Float)?;
                self.asm.sse(Sse::Sqrt, 0, Rm::Reg(0));
                Type::Float
            }
            "float_bits" => {
                self.arity(e, name, args, 1)?;
                self.expr_as(&args[0], Type::Float)?;
                self.asm.movq_r_x(RAX, 0);
                Type::Int
            }
            "bits_float" => {
                self.arity(e, name, args, 1)?;
                self.expr_as(&args[0], Type::Int)?;
                self.asm.movq_x_r(0, RAX);
                Type::Float
            }
            "argc" => {
                self.arity(e, name, args, 0)?;
                // At process start the kernel leaves argc at [rsp].
                self.asm.mov_r_rm(RAX, Rm::Abs(SAVED_RSP));
                self.asm.mov_r_rm(RAX, Rm::Base(RAX, 0));
                Type::Int
            }
            "arg" => {
                self.arity(e, name, args, 1)?;
                self.expr_as(&args[0], Type::Int)?;
                self.asm.mov_r_rm(RCX, Rm::Abs(SAVED_RSP));
                if self.opts.checks {
                    self.asm.alu(Alu::Cmp, RAX, Rm::Base(RCX, 0));
                    let t = self.trap(Rt::TrapIndex, e.span.line);
                    self.asm.jcc(CC_AE, t);
                }
                // argv[i] follows argc on the initial stack.
                self.asm.mov_r_rm(RAX, Rm::Idx(RCX, RAX, 3, 8));
                Type::Str
            }
            "sleep_ms" => {
                self.arity(e, name, args, 1)?;
                self.expr_as(&args[0], Type::Int)?;
                // Whatever was printed should be visible while we sleep.
                self.asm.push(RAX);
                self.call_rt(Rt::Flush);
                self.asm.pop(RAX);
                // Build a `struct timespec { seconds, nanoseconds }` on the stack.
                self.asm.mov_ri(RCX, 1000);
                self.asm.raw(&[0x48, 0x99], "cqo");
                self.asm.idiv(Rm::Reg(RCX));
                self.asm.imul_i(RDX, Rm::Reg(RDX), 1_000_000);
                self.asm.push(RDX);
                self.asm.push(RAX);
                self.asm.mov_r_rm(RDI, Rm::Reg(RSP));
                self.asm.mov_ri(RSI, 0);
                self.asm.mov_ri(RAX, 35); // nanosleep
                self.asm.raw(&[0x0F, 0x05], "syscall");
                self.asm.alu_i(Alu::Add, Rm::Reg(RSP), 16);
                Type::Void
            }
            "clock_ns" => {
                self.arity(e, name, args, 0)?;
                self.asm.alu_i(Alu::Sub, Rm::Reg(RSP), 16);
                self.asm.mov_ri(RDI, 1); // CLOCK_MONOTONIC
                self.asm.mov_r_rm(RSI, Rm::Reg(RSP));
                self.asm.mov_ri(RAX, 228); // clock_gettime
                self.asm.raw(&[0x0F, 0x05], "syscall");
                self.asm.pop(RAX);
                self.asm.pop(RCX);
                self.asm.imul_i(RAX, Rm::Reg(RAX), 1_000_000_000);
                self.asm.alu(Alu::Add, RAX, Rm::Reg(RCX));
                Type::Int
            }
            _ => return Ok(None),
        };
        Ok(Some(t))
    }

    /// `print(a, b, ...)`: each argument is printed according to its type.
    /// Neighbouring string literals are merged at compile time so that
    /// `println("x = ", x)` costs one buffer append per piece, not more.
    fn print(&mut self, args: &'a [Expr<'a>], newline: bool) -> R<()> {
        let mut lit: Vec<u8> = Vec::new();
        for a in args {
            if let ExprKind::Str(s) = &a.kind {
                lit.extend_from_slice(s);
                continue;
            }
            self.print_literal(&mut lit);
            match self.expr(a)? {
                Type::Int => self.call_rt(Rt::PrintInt),
                Type::Float => {
                    let (_, label) = self.use_func("__print_float")?.expect("prelude defines __print_float");
                    self.asm.movq_r_x(RAX, 0);
                    self.asm.push(RAX);
                    self.asm.call(label);
                    self.asm.alu_i(Alu::Add, Rm::Reg(RSP), 8);
                }
                Type::Str => {
                    self.asm.mov_r_rm(RSI, Rm::Reg(RAX));
                    self.call_rt(Rt::PrintStr);
                }
                t => {
                    let d = self.diag(a.span, format!("cannot print {}", describe(t)));
                    return Err(if t == Type::Void {
                        d.hint("this function does not return a value")
                    } else {
                        d.hint("print the elements one by one in a loop")
                    });
                }
            }
        }
        if newline {
            lit.push(b'\n');
        }
        self.print_literal(&mut lit);
        Ok(())
    }

    fn print_literal(&mut self, lit: &mut Vec<u8>) {
        if lit.is_empty() {
            return;
        }
        let l = self.string(lit, false);
        self.asm.lea(RSI, Rm::Rip(l));
        self.asm.mov_ri(RDX, lit.len() as i64);
        self.call_rt(Rt::Puts);
        lit.clear();
    }

    // ----- the hand-written runtime -----------------------------------------

    /// Emit the runtime routines that were referenced.  They are ordered from
    /// high level to low level because emitting one can reference another.
    fn runtime(&mut self) {
        let used = |g: &Gen, r: Rt| g.rt[r as usize].is_some();
        let begin = |g: &mut Gen, r: Rt| {
            let l = g.rt(r);
            g.asm.bind(l);
            g.asm.mark(Mark::Name(format!("{} (runtime)", RT_NAMES[r as usize])));
        };

        if used(self, Rt::TrapIndex) || used(self, Rt::TrapDiv) {
            // Runtime errors: edi = source line.  Print
            // "runtime error: <what> at line <n>" to stderr and exit(1).
            let trap = self.rt(Rt::Trap);
            if used(self, Rt::TrapIndex) {
                begin(self, Rt::TrapIndex);
                let msg = b"runtime error: index out of range at line ";
                let l = self.string(msg, false);
                self.asm.lea(RSI, Rm::Rip(l));
                self.asm.mov_ri(RDX, msg.len() as i64);
                if used(self, Rt::TrapDiv) {
                    self.asm.jmp(trap);
                }
            }
            if used(self, Rt::TrapDiv) {
                begin(self, Rt::TrapDiv);
                let msg = b"runtime error: division by zero at line ";
                let l = self.string(msg, false);
                self.asm.lea(RSI, Rm::Rip(l));
                self.asm.mov_ri(RDX, msg.len() as i64);
            }
            begin(self, Rt::Trap);
            self.asm.push(RDI);
            self.asm.push(RDX);
            self.asm.push(RSI);
            self.call_rt(Rt::Flush); // what the program printed so far comes first
            self.asm.pop(RSI);
            self.asm.pop(RDX);
            self.call_rt(Rt::Puts);
            self.asm.pop(RAX);
            self.call_rt(Rt::PrintInt);
            let nl = self.string(b"\n", false);
            self.asm.lea(RSI, Rm::Rip(nl));
            self.asm.mov_ri(RDX, 1);
            self.call_rt(Rt::Puts);
            self.asm.mov_ri(RDI, 2);
            self.call_rt(Rt::FlushFd);
            self.asm.mov_ri(RDI, 1);
            self.asm.mov_ri(RAX, 60);
            self.asm.raw(&[0x0F, 0x05], "syscall");
        }

        if used(self, Rt::Alloc) {
            // rax = element count, rdx = payload bytes  ->  rax = pointer.
            // A bump allocator: memory is never reused, and because it comes
            // from fresh zero pages it never needs clearing either.
            begin(self, Rt::Alloc);
            let fail = self.asm.label();
            self.asm.mov_r_rm(RCX, Rm::Reg(RAX));
            self.asm.shift_i(5, RCX, 31);
            self.asm.jcc(CC_NE, fail); // negative or absurdly large
            self.asm.alu_i(Alu::Add, Rm::Reg(RDX), 15); // 8-byte length header, rounded up to 8
            self.asm.alu_i(Alu::And, Rm::Reg(RDX), -8);
            self.asm.mov_r_rm(RCX, Rm::Abs(HEAP_PTR));
            self.asm.alu(Alu::Add, RDX, Rm::Reg(RCX));
            self.asm.alu_i(Alu::Cmp, Rm::Reg(RDX), self.opts.heap_bytes as i32);
            self.asm.jcc(CC_A, fail);
            self.asm.mov_rm_r(Rm::Abs(HEAP_PTR), RDX);
            self.asm.mov_rm_r(Rm::Base(RCX, self.heap_base as i32), RAX);
            self.asm.lea(RAX, Rm::Base(RCX, self.heap_base as i32 + 8));
            self.asm.raw(&[0xC3], "ret");
            self.asm.bind(fail);
            let msg = b"runtime error: out of memory\n";
            let l = self.string(msg, false);
            self.asm.lea(RSI, Rm::Rip(l));
            self.asm.mov_ri(RDX, msg.len() as i64);
            let die = self.rt(Rt::Die);
            self.asm.jmp(die);
        }

        if used(self, Rt::Die) {
            // rsi/rdx = message: flush stdout, write the message to stderr, exit(1).
            begin(self, Rt::Die);
            self.asm.push(RSI);
            self.asm.push(RDX);
            self.call_rt(Rt::Flush);
            self.asm.pop(RDX);
            self.asm.pop(RSI);
            self.asm.mov_ri(RDI, 2);
            self.call_rt(Rt::WriteAll);
            self.asm.mov_ri(RDI, 1);
            self.asm.mov_ri(RAX, 60);
            self.asm.raw(&[0x0F, 0x05], "syscall");
        }

        if used(self, Rt::PrintInt) {
            // rax = signed integer.  Digits are produced backwards into a
            // small buffer on the stack, then appended to the output.
            begin(self, Rt::PrintInt);
            let (pos, digit, nosign) = (self.asm.label(), self.asm.label(), self.asm.label());
            self.asm.alu_i(Alu::Sub, Rm::Reg(RSP), 32);
            self.asm.lea(RSI, Rm::Base(RSP, 32));
            self.asm.mov_r_rm(RCX, Rm::Reg(RAX));
            self.asm.test_rr(RAX, RAX);
            self.asm.jcc(CC_NS, pos);
            self.asm.neg(Rm::Reg(RAX));
            self.asm.bind(pos);
            self.asm.mov_ri(RDI, 10);
            self.asm.bind(digit);
            self.asm.mov_ri(RDX, 0);
            // Unsigned divide: this also gets the most negative number right,
            // whose negation does not fit in a signed 64-bit value.
            self.asm.div(Rm::Reg(RDI));
            self.asm.alu_i(Alu::Add, Rm::Reg(RDX), b'0' as i32);
            self.asm.dec(Rm::Reg(RSI));
            self.asm.mov_m8_r(Rm::Base(RSI, 0), RDX);
            self.asm.test_rr(RAX, RAX);
            self.asm.jcc(CC_NE, digit);
            self.asm.test_rr(RCX, RCX);
            self.asm.jcc(CC_NS, nosign);
            self.asm.dec(Rm::Reg(RSI));
            self.asm.mov_m8_i(Rm::Base(RSI, 0), b'-');
            self.asm.bind(nosign);
            self.asm.lea(RDX, Rm::Base(RSP, 32));
            self.asm.alu(Alu::Sub, RDX, Rm::Reg(RSI));
            self.call_rt(Rt::Puts);
            self.asm.alu_i(Alu::Add, Rm::Reg(RSP), 32);
            self.asm.raw(&[0xC3], "ret");
        }

        if used(self, Rt::PrintStr) {
            // rsi = NUL-terminated string.
            begin(self, Rt::PrintStr);
            self.call_rt(Rt::Strlen);
            let puts = self.rt(Rt::Puts);
            self.asm.jmp(puts);
        }

        if used(self, Rt::Strlen) {
            // rsi = string  ->  rdx = length.
            begin(self, Rt::Strlen);
            let (next, done) = (self.asm.label(), self.asm.label());
            self.asm.mov_ri(RDX, 0);
            self.asm.bind(next);
            self.asm.cmp_m8_i(Rm::Idx(RSI, RDX, 0, 0), 0);
            self.asm.jcc(CC_E, done);
            self.asm.inc(Rm::Reg(RDX));
            self.asm.jmp(next);
            self.asm.bind(done);
            self.asm.raw(&[0xC3], "ret");
        }

        if used(self, Rt::Putc) {
            // al = byte.  The pushed register doubles as a 1-byte buffer.
            begin(self, Rt::Putc);
            self.asm.push(RAX);
            self.asm.mov_r_rm(RSI, Rm::Reg(RSP));
            self.asm.mov_ri(RDX, 1);
            self.call_rt(Rt::Puts);
            self.asm.pop(RAX);
            self.asm.raw(&[0xC3], "ret");
        }

        // From here on it is known whether the program produces buffered
        // output at all; if not, exiting needs no flush.
        let uses_out = used(self, Rt::Puts) || used(self, Rt::Flush) || used(self, Rt::FlushFd) || used(self, Rt::WriteAll);

        if used(self, Rt::Exit) {
            // edi = exit status.
            begin(self, Rt::Exit);
            if uses_out {
                self.asm.push(RDI);
                self.call_rt(Rt::Flush);
                self.asm.pop(RDI);
            }
            self.asm.mov_ri(RAX, 60);
            self.asm.raw(&[0x0F, 0x05], "syscall");
        }

        if used(self, Rt::Puts) {
            // rsi = bytes, rdx = count: append to the output buffer.
            begin(self, Rt::Puts);
            let (copy, direct) = (self.asm.label(), self.asm.label());
            self.asm.mov_r_rm(RCX, Rm::Abs(OUT_LEN));
            self.asm.lea(RAX, Rm::Idx(RCX, RDX, 0, 0));
            self.asm.alu_i(Alu::Cmp, Rm::Reg(RAX), OUT_CAP as i32);
            self.asm.jcc(CC_BE, copy);
            // It does not fit: empty the buffer first.
            self.asm.push(RSI);
            self.asm.push(RDX);
            self.call_rt(Rt::Flush);
            self.asm.pop(RDX);
            self.asm.pop(RSI);
            self.asm.alu_i(Alu::Cmp, Rm::Reg(RDX), OUT_CAP as i32);
            self.asm.jcc(CC_A, direct); // bigger than the whole buffer
            self.asm.mov_ri(RCX, 0);
            self.asm.bind(copy);
            self.asm.lea(RDI, Rm::Base(RCX, self.out_buf as i32));
            self.asm.alu(Alu::Add, RCX, Rm::Reg(RDX));
            self.asm.mov_rm_r(Rm::Abs(OUT_LEN), RCX);
            self.asm.mov_r_rm(RCX, Rm::Reg(RDX));
            self.asm.raw(&[0xF3, 0xA4], "rep movsb");
            self.asm.raw(&[0xC3], "ret");
            self.asm.bind(direct);
            self.asm.mov_ri(RDI, 1);
            let w = self.rt(Rt::WriteAll);
            self.asm.jmp(w);
        }

        if uses_out {
            // __flush: write the buffer to stdout.  __flush_fd: to the file
            // descriptor in edi.  Both fall through into __write_all, which
            // loops because write(2) may accept only part of the data.
            begin(self, Rt::Flush);
            self.asm.mov_ri(RDI, 1);
            begin(self, Rt::FlushFd);
            self.asm.mov_r_rm(RDX, Rm::Abs(OUT_LEN));
            self.asm.mov_ri(RSI, self.out_buf as i64);
            self.asm.mov_rm_i(Rm::Abs(OUT_LEN), 0);
            begin(self, Rt::WriteAll);
            let (again, done) = (self.asm.label(), self.asm.label());
            self.asm.bind(again);
            self.asm.test_rr(RDX, RDX);
            self.asm.jcc(CC_LE, done);
            self.asm.mov_ri(RAX, 1); // write(fd, ptr, len)
            self.asm.raw(&[0x0F, 0x05], "syscall");
            self.asm.alu_i(Alu::Cmp, Rm::Reg(RAX), -4); // EINTR: just retry
            self.asm.jcc(CC_E, again);
            self.asm.test_rr(RAX, RAX);
            self.asm.jcc(CC_LE, done); // any other error: give up quietly
            self.asm.alu(Alu::Add, RSI, Rm::Reg(RAX));
            self.asm.alu(Alu::Sub, RDX, Rm::Reg(RAX));
            self.asm.jmp(again);
            self.asm.bind(done);
            self.asm.raw(&[0xC3], "ret");
        }
    }
}

fn count(n: usize, what: &str) -> String {
    match n {
        0 => format!("no {}s", what),
        1 => format!("1 {}", what),
        n => format!("{} {}s", n, what),
    }
}

/// A type as it reads in the middle of a sentence.
fn describe(t: Type) -> String {
    match t {
        Type::Int => "an int".into(),
        Type::Float => "a float".into(),
        Type::Str => "a string".into(),
        Type::Ints => "an [int] array".into(),
        Type::Floats => "a [float] array".into(),
        Type::Bytes => "a bytes buffer".into(),
        Type::Void => "nothing".into(),
    }
}
