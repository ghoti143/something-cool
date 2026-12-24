//! A small x86-64 machine-code encoder.
//!
//! This is the "assembler" of the compiler, except that it never sees text:
//! the code generator calls one method per instruction and the bytes are
//! appended to a buffer straight away.  Three things cannot be known while
//! emitting and are patched in `finish`:
//!
//! * jump distances   - every jump is first written in its long form and then
//!   shrunk to the 2-byte form when the target turns out to be near;
//! * call targets and RIP-relative data addresses (`fixups`);
//! * nothing else: there is no linker, so there are no relocations.
//!
//! When a listing is requested, each method also records a human-readable
//! mnemonic.  The text is only for `--dump`; it is never parsed back.

use std::collections::HashMap;

pub const RAX: u8 = 0;
pub const RCX: u8 = 1;
pub const RDX: u8 = 2;
pub const RSP: u8 = 4;
pub const RBP: u8 = 5;
pub const RSI: u8 = 6;
pub const RDI: u8 = 7;
pub const R8: u8 = 8;
pub const R9: u8 = 9;
pub const R10: u8 = 10;

// Condition codes, as used in the low nibble of Jcc / SETcc opcodes.
// Flipping the lowest bit negates a condition, which the code generator
// relies on (`cc ^ 1`).
pub const CC_B: u8 = 0x2;
pub const CC_AE: u8 = 0x3;
pub const CC_E: u8 = 0x4;
pub const CC_NE: u8 = 0x5;
pub const CC_BE: u8 = 0x6;
pub const CC_A: u8 = 0x7;
pub const CC_S: u8 = 0x8;
pub const CC_NS: u8 = 0x9;
pub const CC_P: u8 = 0xA;
pub const CC_NP: u8 = 0xB;
pub const CC_L: u8 = 0xC;
pub const CC_GE: u8 = 0xD;
pub const CC_LE: u8 = 0xE;
pub const CC_G: u8 = 0xF;

const CC_NAMES: [&str; 16] = [
    "o", "no", "b", "ae", "e", "ne", "be", "a", "s", "ns", "p", "np", "l", "ge", "le", "g",
];
const R64: [&str; 16] = [
    "rax", "rcx", "rdx", "rbx", "rsp", "rbp", "rsi", "rdi", "r8", "r9", "r10", "r11", "r12", "r13",
    "r14", "r15",
];
const R32: [&str; 16] = [
    "eax", "ecx", "edx", "ebx", "esp", "ebp", "esi", "edi", "r8d", "r9d", "r10d", "r11d", "r12d",
    "r13d", "r14d", "r15d",
];
const R8L: [&str; 4] = ["al", "cl", "dl", "bl"];

/// A position in the code that may not be known yet.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Hash)]
pub struct Label(pub u32);

/// The "register or memory" operand of an instruction (the ModRM r/m side).
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Rm {
    /// A register.
    Reg(u8),
    /// `[base + disp]`
    Base(u8, i32),
    /// `[base + index * 2^scale + disp]`
    Idx(u8, u8, u8, i32),
    /// `[absolute 32-bit address]` - used for globals, which live at a fixed
    /// address chosen by the compiler.
    Abs(u32),
    /// `[rip + label]` - used for string data, which sits after the code.
    Rip(Label),
}

/// The eight classic two-operand arithmetic instructions share one encoding
/// pattern; the discriminant is the `/n` opcode extension.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Alu {
    Add = 0,
    Or = 1,
    And = 4,
    Sub = 5,
    Xor = 6,
    Cmp = 7,
}

impl Alu {
    fn name(self) -> &'static str {
        match self {
            Alu::Add => "add",
            Alu::Or => "or",
            Alu::And => "and",
            Alu::Sub => "sub",
            Alu::Xor => "xor",
            Alu::Cmp => "cmp",
        }
    }
}

/// Scalar double-precision SSE2 operations of the form `F2 0F xx /r`.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Sse {
    Add = 0x58,
    Mul = 0x59,
    Sub = 0x5C,
    Div = 0x5E,
    Sqrt = 0x51,
}

impl Sse {
    fn name(self) -> &'static str {
        match self {
            Sse::Add => "addsd",
            Sse::Mul => "mulsd",
            Sse::Sub => "subsd",
            Sse::Div => "divsd",
            Sse::Sqrt => "sqrtsd",
        }
    }
}

struct Jump {
    /// Offset of the first byte of the (long form) instruction.
    pos: u32,
    /// `None` for an unconditional jump.
    cc: Option<u8>,
    target: Label,
    short: bool,
    /// The target is the very next instruction, so the jump is dropped.
    gone: bool,
}

/// What a listing line is attached to.
#[derive(Clone, Debug)]
pub enum Mark {
    /// A source line (1-based) of the user's program, or of the prelude.
    Line(u32, bool),
    /// A named place: a function, a runtime routine, the data area.
    Name(String),
}

#[derive(Default)]
pub struct Listing {
    /// (offset, mnemonic, label the mnemonic refers to).  A `@` in the
    /// mnemonic is replaced by the label's name or address when printing.
    pub ins: Vec<(u32, String, Option<Label>)>,
    pub marks: Vec<(u32, Mark)>,
    pub names: HashMap<Label, String>,
}

pub struct Asm {
    pub code: Vec<u8>,
    labels: Vec<u32>,
    /// Places holding a 32-bit displacement relative to the end of the field.
    fixups: Vec<(u32, Label)>,
    jumps: Vec<Jump>,
    pub list: Option<Listing>,
}

const UNBOUND: u32 = u32::MAX;

fn fits8(v: i32) -> bool {
    v >= -128 && v <= 127
}

fn fmt_disp(d: i32) -> String {
    if d == 0 {
        String::new()
    } else if d > 0xFFFF {
        format!("+0x{:x}", d)
    } else if d < 0 {
        format!("-{}", -(d as i64))
    } else {
        format!("+{}", d)
    }
}

/// Text form of an operand; `size` is "qword", "byte" or "" (for registers
/// the size picks the register name).
fn fmt_rm(rm: Rm, size: &str) -> String {
    let p = if size.is_empty() { String::new() } else { format!("{} ", size) };
    match rm {
        Rm::Reg(r) => match size {
            "byte" => R8L[r as usize].to_string(),
            "dword" => R32[r as usize].to_string(),
            "xmm" => format!("xmm{}", r),
            _ => R64[r as usize].to_string(),
        },
        _ if size == "xmm" => fmt_rm(rm, "qword"),
        Rm::Base(b, d) => format!("{}[{}{}]", p, R64[b as usize], fmt_disp(d)),
        Rm::Idx(b, i, s, d) => {
            let scale = if s == 0 { String::new() } else { format!("*{}", 1 << s) };
            format!("{}[{}+{}{}{}]", p, R64[b as usize], R64[i as usize], scale, fmt_disp(d))
        }
        Rm::Abs(a) => format!("{}[0x{:x}]", p, a),
        Rm::Rip(_) => format!("{}[rel @]", p),
    }
}

fn rm_label(rm: Rm) -> Option<Label> {
    match rm {
        Rm::Rip(l) => Some(l),
        _ => None,
    }
}

impl Asm {
    pub fn new(listing: bool) -> Asm {
        Asm {
            code: Vec::with_capacity(4096),
            labels: Vec::new(),
            fixups: Vec::new(),
            jumps: Vec::new(),
            list: if listing { Some(Listing::default()) } else { None },
        }
    }

    pub fn pos(&self) -> u32 {
        self.code.len() as u32
    }

    // ----- labels ---------------------------------------------------------

    pub fn label(&mut self) -> Label {
        self.labels.push(UNBOUND);
        Label(self.labels.len() as u32 - 1)
    }

    pub fn bind(&mut self, l: Label) {
        assert_eq!(self.labels[l.0 as usize], UNBOUND, "internal error: label bound twice");
        self.labels[l.0 as usize] = self.pos();
    }

    pub fn is_bound(&self, l: Label) -> bool {
        self.labels[l.0 as usize] != UNBOUND
    }

    /// Offset of a label; only meaningful after `finish`.
    pub fn offset_of(&self, l: Label) -> u32 {
        self.labels[l.0 as usize]
    }

    /// Give a label a name for the listing.
    pub fn name(&mut self, l: Label, name: &str) {
        if let Some(list) = &mut self.list {
            list.names.insert(l, name.to_string());
        }
    }

    pub fn mark(&mut self, m: Mark) {
        let pos = self.pos();
        if let Some(list) = &mut self.list {
            list.marks.push((pos, m));
        }
    }

    #[inline]
    fn note(&mut self, text: impl FnOnce() -> String) {
        if self.list.is_some() {
            self.note_l(None, text());
        }
    }

    #[inline(never)]
    fn note_l(&mut self, l: Option<Label>, text: String) {
        let pos = self.pos();
        if let Some(list) = &mut self.list {
            list.ins.push((pos, text, l));
        }
    }

    // ----- raw bytes ------------------------------------------------------

    fn u8(&mut self, b: u8) {
        self.code.push(b);
    }

    fn u32(&mut self, v: u32) {
        self.code.extend_from_slice(&v.to_le_bytes());
    }

    /// An instruction with a fixed encoding.
    pub fn raw(&mut self, bytes: &[u8], text: &str) {
        self.note(|| text.to_string());
        self.code.extend_from_slice(bytes);
    }

    /// Plain data (string literals).
    pub fn data(&mut self, bytes: &[u8]) {
        self.code.extend_from_slice(bytes);
    }

    /// The heart of the encoder: optional prefix, REX, opcode, ModRM, SIB and
    /// displacement for an instruction with one register field and one
    /// register-or-memory operand.
    ///
    /// ```text
    ///   [prefix] [REX 0100WRXB] opcode...  ModRM mm rrr bbb  [SIB ss iii bbb] [disp8/32]
    /// ```
    fn modrm(&mut self, prefix: u8, w: bool, opcode: &[u8], reg: u8, rm: Rm) {
        if prefix != 0 {
            self.u8(prefix);
        }
        let (x, b) = match rm {
            Rm::Reg(r) => (0, r >> 3),
            Rm::Base(b, _) => (0, b >> 3),
            Rm::Idx(b, i, _, _) => (i >> 3, b >> 3),
            Rm::Abs(_) | Rm::Rip(_) => (0, 0),
        };
        let rex = 0x40 | (w as u8) << 3 | (reg >> 3) << 2 | x << 1 | b;
        if rex != 0x40 {
            self.u8(rex);
        }
        self.code.extend_from_slice(opcode);
        let r = (reg & 7) << 3;
        match rm {
            Rm::Reg(m) => self.u8(0xC0 | r | (m & 7)),
            Rm::Base(base, d) => {
                let bb = base & 7;
                // mod=00 with base rbp/r13 means "disp32 only", so those
                // always need an explicit displacement.
                let mode = if d == 0 && bb != 5 { 0 } else if fits8(d) { 1 } else { 2 };
                if bb == 4 {
                    // rsp/r12 as base can only be expressed through a SIB byte.
                    self.u8(mode << 6 | r | 4);
                    self.u8(0x24);
                } else {
                    self.u8(mode << 6 | r | bb);
                }
                self.disp(mode, d);
            }
            Rm::Idx(base, index, scale, d) => {
                debug_assert!(index != RSP, "rsp cannot be an index register");
                let mode = if d == 0 && base & 7 != 5 { 0 } else if fits8(d) { 1 } else { 2 };
                self.u8(mode << 6 | r | 4);
                self.u8(scale << 6 | (index & 7) << 3 | (base & 7));
                self.disp(mode, d);
            }
            Rm::Abs(addr) => {
                // In 64-bit mode a bare disp32 means RIP-relative; an absolute
                // address needs the "SIB with no base and no index" form.
                self.u8(r | 4);
                self.u8(0x25);
                self.u32(addr);
            }
            Rm::Rip(l) => {
                self.u8(r | 5);
                self.fixups.push((self.pos(), l));
                self.u32(0);
            }
        }
    }

    fn disp(&mut self, mode: u8, d: i32) {
        match mode {
            1 => self.u8(d as i8 as u8),
            2 => self.u32(d as u32),
            _ => {}
        }
    }

    // ----- integer instructions -------------------------------------------

    /// Load a constant, picking the shortest encoding.  Note that the zero
    /// form (`xor`) changes the flags.
    pub fn mov_ri(&mut self, dst: u8, v: i64) {
        if v == 0 {
            self.note(|| format!("xor {}, {}", R32[dst as usize], R32[dst as usize]));
            self.modrm(0, false, &[0x31], dst, Rm::Reg(dst));
        } else if v > 0 && v <= u32::MAX as i64 {
            // Writing a 32-bit register clears the upper half.
            self.note(|| {
                if v > 0xFFFFF {
                    format!("mov {}, 0x{:x}", R32[dst as usize], v)
                } else {
                    format!("mov {}, {}", R32[dst as usize], v)
                }
            });
            if dst >= 8 {
                self.u8(0x41);
            }
            self.u8(0xB8 + (dst & 7));
            self.u32(v as u32);
        } else if v >= i32::MIN as i64 && v <= i32::MAX as i64 {
            self.note(|| format!("mov {}, {}", R64[dst as usize], v));
            self.modrm(0, true, &[0xC7], 0, Rm::Reg(dst));
            self.u32(v as u32);
        } else {
            self.note(|| format!("movabs {}, 0x{:x}", R64[dst as usize], v));
            self.u8(0x48 | (dst >> 3));
            self.u8(0xB8 + (dst & 7));
            self.code.extend_from_slice(&v.to_le_bytes());
        }
    }

    /// `mov r64, r/m64`
    pub fn mov_r_rm(&mut self, dst: u8, src: Rm) {
        self.note_rm(src, || format!("mov {}, {}", R64[dst as usize], fmt_rm(src, "qword")));
        self.modrm(0, true, &[0x8B], dst, src);
    }

    /// `mov r/m64, r64`
    pub fn mov_rm_r(&mut self, dst: Rm, src: u8) {
        self.note_rm(dst, || format!("mov {}, {}", fmt_rm(dst, "qword"), R64[src as usize]));
        self.modrm(0, true, &[0x89], src, dst);
    }

    /// `mov qword r/m64, imm32` (sign-extended)
    pub fn mov_rm_i(&mut self, dst: Rm, v: i32) {
        self.note(|| format!("mov {}, {}", fmt_rm(dst, "qword"), v));
        self.modrm(0, true, &[0xC7], 0, dst);
        self.u32(v as u32);
    }

    /// `movzx r32, byte [mem]` - loads one byte, zero-extended to 64 bits.
    pub fn movzx_r_m8(&mut self, dst: u8, src: Rm) {
        self.note(|| format!("movzx {}, {}", R32[dst as usize], fmt_rm(src, "byte")));
        self.modrm(0, false, &[0x0F, 0xB6], dst, src);
    }

    /// `mov byte [mem], r8` - `src` must be al, cl, dl or bl.
    pub fn mov_m8_r(&mut self, dst: Rm, src: u8) {
        debug_assert!(src < 4);
        self.note(|| format!("mov {}, {}", fmt_rm(dst, "byte"), R8L[src as usize]));
        self.modrm(0, false, &[0x88], src, dst);
    }

    /// `mov byte [mem], imm8`
    pub fn mov_m8_i(&mut self, dst: Rm, v: u8) {
        self.note(|| format!("mov {}, {}", fmt_rm(dst, "byte"), v));
        self.modrm(0, false, &[0xC6], 0, dst);
        self.u8(v);
    }

    pub fn lea(&mut self, dst: u8, src: Rm) {
        self.note_rm(src, || format!("lea {}, {}", R64[dst as usize], fmt_rm(src, "")));
        self.modrm(0, true, &[0x8D], dst, src);
    }

    /// `op r64, r/m64`
    pub fn alu(&mut self, op: Alu, dst: u8, src: Rm) {
        self.note(|| format!("{} {}, {}", op.name(), R64[dst as usize], fmt_rm(src, "qword")));
        self.modrm(0, true, &[0x03 + 8 * op as u8], dst, src);
    }

    /// `op r/m64, r64`
    pub fn alu_mr(&mut self, op: Alu, dst: Rm, src: u8) {
        self.note(|| format!("{} {}, {}", op.name(), fmt_rm(dst, "qword"), R64[src as usize]));
        self.modrm(0, true, &[0x01 + 8 * op as u8], src, dst);
    }

    /// `op r/m64, imm` - uses the one-byte immediate form when it fits.
    pub fn alu_i(&mut self, op: Alu, dst: Rm, v: i32) {
        self.note(|| format!("{} {}, {}", op.name(), fmt_rm(dst, "qword"), v));
        if fits8(v) {
            self.modrm(0, true, &[0x83], op as u8, dst);
            self.u8(v as i8 as u8);
        } else {
            self.modrm(0, true, &[0x81], op as u8, dst);
            self.u32(v as u32);
        }
    }

    /// `cmp byte [mem], imm8`
    pub fn cmp_m8_i(&mut self, dst: Rm, v: u8) {
        self.note(|| format!("cmp {}, {}", fmt_rm(dst, "byte"), v));
        self.modrm(0, false, &[0x80], 7, dst);
        self.u8(v);
    }

    pub fn test_rr(&mut self, a: u8, b: u8) {
        self.note(|| format!("test {}, {}", R64[a as usize], R64[b as usize]));
        self.modrm(0, true, &[0x85], b, Rm::Reg(a));
    }

    /// `imul r64, r/m64`
    pub fn imul(&mut self, dst: u8, src: Rm) {
        self.note(|| format!("imul {}, {}", R64[dst as usize], fmt_rm(src, "qword")));
        self.modrm(0, true, &[0x0F, 0xAF], dst, src);
    }

    /// `imul r64, r/m64, imm`
    pub fn imul_i(&mut self, dst: u8, src: Rm, v: i32) {
        self.note(|| format!("imul {}, {}, {}", R64[dst as usize], fmt_rm(src, "qword"), v));
        if fits8(v) {
            self.modrm(0, true, &[0x6B], dst, src);
            self.u8(v as i8 as u8);
        } else {
            self.modrm(0, true, &[0x69], dst, src);
            self.u32(v as u32);
        }
    }

    /// One-operand group F7: `/2 not`, `/3 neg`, `/6 div`, `/7 idiv`.
    fn group_f7(&mut self, ext: u8, name: &str, rm: Rm) {
        self.note(|| format!("{} {}", name, fmt_rm(rm, "qword")));
        self.modrm(0, true, &[0xF7], ext, rm);
    }
    pub fn not(&mut self, rm: Rm) {
        self.group_f7(2, "not", rm)
    }
    pub fn neg(&mut self, rm: Rm) {
        self.group_f7(3, "neg", rm)
    }
    /// Unsigned divide of rdx:rax.
    pub fn div(&mut self, rm: Rm) {
        self.group_f7(6, "div", rm)
    }
    /// Signed divide of rdx:rax; quotient in rax, remainder in rdx.
    pub fn idiv(&mut self, rm: Rm) {
        self.group_f7(7, "idiv", rm)
    }

    pub fn inc(&mut self, rm: Rm) {
        self.note(|| format!("inc {}", fmt_rm(rm, "qword")));
        self.modrm(0, true, &[0xFF], 0, rm);
    }
    pub fn dec(&mut self, rm: Rm) {
        self.note(|| format!("dec {}", fmt_rm(rm, "qword")));
        self.modrm(0, true, &[0xFF], 1, rm);
    }

    /// Shifts: `ext` is 4 for shl, 5 for shr, 7 for sar.
    fn shift_name(ext: u8) -> &'static str {
        match ext {
            4 => "shl",
            5 => "shr",
            _ => "sar",
        }
    }
    pub fn shift_i(&mut self, ext: u8, reg: u8, count: u8) {
        self.note(|| format!("{} {}, {}", Self::shift_name(ext), R64[reg as usize], count));
        self.modrm(0, true, &[0xC1], ext, Rm::Reg(reg));
        self.u8(count);
    }
    pub fn shift_cl(&mut self, ext: u8, reg: u8) {
        self.note(|| format!("{} {}, cl", Self::shift_name(ext), R64[reg as usize]));
        self.modrm(0, true, &[0xD3], ext, Rm::Reg(reg));
    }

    /// `setCC al` followed by `movzx eax, al`: turn a condition into 0 or 1.
    pub fn setcc(&mut self, cc: u8, reg: u8) {
        debug_assert!(reg < 4);
        self.note(|| format!("set{} {}", CC_NAMES[cc as usize], R8L[reg as usize]));
        self.code.extend_from_slice(&[0x0F, 0x90 + cc, 0xC0 | reg]);
    }

    pub fn push(&mut self, reg: u8) {
        self.note(|| format!("push {}", R64[reg as usize]));
        if reg >= 8 {
            self.u8(0x41);
        }
        self.u8(0x50 + (reg & 7));
    }

    pub fn pop(&mut self, reg: u8) {
        self.note(|| format!("pop {}", R64[reg as usize]));
        if reg >= 8 {
            self.u8(0x41);
        }
        self.u8(0x58 + (reg & 7));
    }

    pub fn push_i(&mut self, v: i32) {
        self.note(|| format!("push {}", v));
        if fits8(v) {
            self.u8(0x6A);
            self.u8(v as i8 as u8);
        } else {
            self.u8(0x68);
            self.u32(v as u32);
        }
    }

    /// `push qword [mem]`
    pub fn push_rm(&mut self, rm: Rm) {
        self.note(|| format!("push {}", fmt_rm(rm, "qword")));
        self.modrm(0, false, &[0xFF], 6, rm);
    }

    // ----- control flow ---------------------------------------------------

    /// Jumps are written long (5 bytes) and shrunk later in `finish`.
    pub fn jmp(&mut self, target: Label) {
        self.note_l_if(target, || "jmp @".to_string());
        self.jumps.push(Jump { pos: self.pos(), cc: None, target, short: false, gone: false });
        self.u8(0xE9);
        self.u32(0);
    }

    /// Conditional jumps are written long (6 bytes) and shrunk later.
    pub fn jcc(&mut self, cc: u8, target: Label) {
        self.note_l_if(target, || format!("j{} @", CC_NAMES[cc as usize]));
        self.jumps.push(Jump { pos: self.pos(), cc: Some(cc), target, short: false, gone: false });
        self.u8(0x0F);
        self.u8(0x80 + cc);
        self.u32(0);
    }

    pub fn call(&mut self, target: Label) {
        self.note_l_if(target, || "call @".to_string());
        self.u8(0xE8);
        self.fixups.push((self.pos(), target));
        self.u32(0);
    }

    #[inline]
    fn note_l_if(&mut self, l: Label, text: impl FnOnce() -> String) {
        if self.list.is_some() {
            self.note_l(Some(l), text());
        }
    }

    #[inline]
    fn note_rm(&mut self, rm: Rm, text: impl FnOnce() -> String) {
        if self.list.is_some() {
            self.note_l(rm_label(rm), text());
        }
    }

    // ----- SSE2 scalar doubles --------------------------------------------

    /// `movsd xmm, [mem]` / `movsd xmm, xmm`
    pub fn movsd_x_rm(&mut self, dst: u8, src: Rm) {
        self.note(|| format!("movsd xmm{}, {}", dst, fmt_rm(src, "xmm")));
        self.modrm(0xF2, false, &[0x0F, 0x10], dst, src);
    }

    /// `movsd [mem], xmm`
    pub fn movsd_rm_x(&mut self, dst: Rm, src: u8) {
        self.note(|| format!("movsd {}, xmm{}", fmt_rm(dst, "xmm"), src));
        self.modrm(0xF2, false, &[0x0F, 0x11], src, dst);
    }

    /// `movq xmm, r64` - copy the raw 64 bits of an integer register.
    pub fn movq_x_r(&mut self, dst: u8, src: u8) {
        self.note(|| format!("movq xmm{}, {}", dst, R64[src as usize]));
        self.modrm(0x66, true, &[0x0F, 0x6E], dst, Rm::Reg(src));
    }

    /// `movq r64, xmm`
    pub fn movq_r_x(&mut self, dst: u8, src: u8) {
        self.note(|| format!("movq {}, xmm{}", R64[dst as usize], src));
        self.modrm(0x66, true, &[0x0F, 0x7E], src, Rm::Reg(dst));
    }

    /// `addsd/subsd/mulsd/divsd/sqrtsd xmm, xmm/m64`
    pub fn sse(&mut self, op: Sse, dst: u8, src: Rm) {
        self.note(|| format!("{} xmm{}, {}", op.name(), dst, fmt_rm(src, "xmm")));
        self.modrm(0xF2, false, &[0x0F, op as u8], dst, src);
    }

    /// `ucomisd xmm, xmm/m64` - compare, setting CF/ZF/PF like an unsigned
    /// integer compare (PF=1 means one side was NaN).
    pub fn ucomisd(&mut self, a: u8, b: Rm) {
        self.note(|| format!("ucomisd xmm{}, {}", a, fmt_rm(b, "xmm")));
        self.modrm(0x66, false, &[0x0F, 0x2E], a, b);
    }

    /// `cvtsi2sd xmm, r/m64` - integer to double.
    pub fn cvtsi2sd(&mut self, dst: u8, src: Rm) {
        self.note(|| format!("cvtsi2sd xmm{}, {}", dst, fmt_rm(src, "qword")));
        self.modrm(0xF2, true, &[0x0F, 0x2A], dst, src);
    }

    /// `cvttsd2si r64, xmm` - double to integer, truncating toward zero.
    pub fn cvttsd2si(&mut self, dst: u8, src: u8) {
        self.note(|| format!("cvttsd2si {}, xmm{}", R64[dst as usize], src));
        self.modrm(0xF2, true, &[0x0F, 0x2C], dst, Rm::Reg(src));
    }

    /// `xorpd xmm, xmm`
    pub fn xorpd(&mut self, dst: u8, src: u8) {
        self.note(|| format!("xorpd xmm{}, xmm{}", dst, src));
        self.modrm(0x66, false, &[0x0F, 0x57], dst, Rm::Reg(src));
    }

    // ----- finishing ------------------------------------------------------

    /// Shrink jumps, then resolve every displacement.  After this the code
    /// buffer is final and `offset_of` returns final offsets.
    pub fn finish(&mut self) {
        self.relax();
        for &(pos, l) in &self.fixups {
            let target = self.labels[l.0 as usize];
            assert!(target != UNBOUND, "internal error: unbound label {}", l.0);
            let rel = target as i64 - (pos as i64 + 4);
            self.code[pos as usize..pos as usize + 4].copy_from_slice(&(rel as i32).to_le_bytes());
        }
    }

    /// Branch relaxation.
    ///
    /// A jump to a target within -128..+127 bytes can use a 2-byte encoding
    /// instead of 5 (jmp) or 6 (jcc) bytes.  Whether a target is that close
    /// depends on how many *other* jumps in between were shrunk, so we iterate:
    /// start with everything long, mark a jump short when it would reach its
    /// target given the current set of short jumps, and repeat until nothing
    /// changes.  Shrinking only ever brings things closer together, so a jump
    /// marked short stays valid and the loop terminates.
    fn relax(&mut self) {
        if self.jumps.is_empty() {
            return;
        }
        let n = self.jumps.len();
        // saved[i] = bytes removed by short jumps among the first i jumps.
        let mut saved = vec![0u32; n + 1];
        let long_len = |j: &Jump| if j.cc.is_some() { 6u32 } else { 5 };
        // A jump to the instruction right after it does nothing; drop it.
        // (This is decided on the original layout: nothing lies in between,
        // so no amount of shrinking elsewhere can change it.)
        for i in 0..n {
            let j = &self.jumps[i];
            if self.labels[j.target.0 as usize] == j.pos + long_len(j) {
                self.jumps[i].gone = true;
                self.jumps[i].short = true;
            }
        }
        let saving = |j: &Jump| if j.gone { long_len(j) } else { long_len(j) - 2 };
        loop {
            for i in 0..n {
                let j = &self.jumps[i];
                saved[i + 1] = saved[i] + if j.short { saving(j) } else { 0 };
            }
            let mut changed = false;
            for i in 0..n {
                let j = &self.jumps[i];
                if j.short {
                    continue;
                }
                let target = self.labels[j.target.0 as usize];
                assert!(target != UNBOUND, "internal error: unbound jump target");
                // Number of jumps that start before the target position.
                let k = self.jumps.partition_point(|x| x.pos < target);
                // A forward jump also pulls its own target closer by shrinking.
                let own = if target > j.pos { saving(j) as i64 } else { 0 };
                let new_target = target as i64 - saved[k] as i64 - own;
                let new_end = j.pos as i64 - saved[i] as i64 + 2;
                let d = new_target - new_end;
                if d >= -128 && d <= 127 {
                    self.jumps[i].short = true;
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }

        // Rebuild the code with the chosen encodings.
        let old = std::mem::take(&mut self.code);
        let mut new = Vec::with_capacity(old.len());
        let mut at = 0usize;
        let mut field: Vec<(usize, bool)> = Vec::with_capacity(n); // where each displacement lives
        for j in &self.jumps {
            new.extend_from_slice(&old[at..j.pos as usize]);
            let long_len = if j.cc.is_some() { 6 } else { 5 };
            at = j.pos as usize + long_len;
            if j.gone {
                field.push((0, true));
                continue;
            }
            match (j.short, j.cc) {
                (true, None) => new.push(0xEB),
                (true, Some(cc)) => new.push(0x70 + cc),
                (false, None) => new.push(0xE9),
                (false, Some(cc)) => new.extend_from_slice(&[0x0F, 0x80 + cc]),
            }
            field.push((new.len(), j.short));
            new.extend_from_slice(if j.short { &[0] } else { &[0, 0, 0, 0] });
        }
        new.extend_from_slice(&old[at..]);

        // Everything that remembered an old offset must be moved.
        let jumps = &self.jumps;
        let remap = |p: u32| -> u32 { p - saved[jumps.partition_point(|x| x.pos < p)] };
        for l in self.labels.iter_mut() {
            if *l != UNBOUND {
                *l = remap(*l);
            }
        }
        for f in self.fixups.iter_mut() {
            f.0 = remap(f.0);
        }
        if let Some(list) = &mut self.list {
            for i in list.ins.iter_mut() {
                i.0 = remap(i.0);
            }
            for m in list.marks.iter_mut() {
                m.0 = remap(m.0);
            }
        }
        for (j, &(pos, short)) in self.jumps.iter().zip(&field) {
            if j.gone {
                continue;
            }
            let target = self.labels[j.target.0 as usize] as i64;
            if short {
                let d = target - (pos as i64 + 1);
                debug_assert!(d >= -128 && d <= 127);
                new[pos] = d as i8 as u8;
            } else {
                let d = target - (pos as i64 + 4);
                new[pos..pos + 4].copy_from_slice(&(d as i32).to_le_bytes());
            }
        }
        self.code = new;
        self.jumps.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Encode one instruction and return its bytes.
    fn enc(f: impl FnOnce(&mut Asm)) -> Vec<u8> {
        let mut a = Asm::new(false);
        f(&mut a);
        a.finish();
        a.code
    }

    // The expected bytes below were checked against GNU objdump.

    #[test]
    fn mov_immediates_pick_the_shortest_form() {
        assert_eq!(enc(|a| a.mov_ri(RAX, 0)), [0x31, 0xC0]);
        assert_eq!(enc(|a| a.mov_ri(RDI, 1)), [0xBF, 1, 0, 0, 0]);
        assert_eq!(enc(|a| a.mov_ri(R8, 10)), [0x41, 0xB8, 10, 0, 0, 0]);
        assert_eq!(enc(|a| a.mov_ri(RAX, -1)), [0x48, 0xC7, 0xC0, 0xFF, 0xFF, 0xFF, 0xFF]);
        assert_eq!(
            enc(|a| a.mov_ri(RAX, 0x1122334455667788)),
            [0x48, 0xB8, 0x88, 0x77, 0x66, 0x55, 0x44, 0x33, 0x22, 0x11]
        );
    }

    #[test]
    fn modrm_addressing_modes() {
        // mov rax, [rbp-8]: disp8
        assert_eq!(enc(|a| a.mov_r_rm(RAX, Rm::Base(RBP, -8))), [0x48, 0x8B, 0x45, 0xF8]);
        // mov rax, [rbp-1024]: disp32
        assert_eq!(
            enc(|a| a.mov_r_rm(RAX, Rm::Base(RBP, -1024))),
            [0x48, 0x8B, 0x85, 0x00, 0xFC, 0xFF, 0xFF]
        );
        // mov rax, [rcx]: no displacement
        assert_eq!(enc(|a| a.mov_r_rm(RAX, Rm::Base(RCX, 0))), [0x48, 0x8B, 0x01]);
        // mov rax, [rbp]: rbp always needs a displacement
        assert_eq!(enc(|a| a.mov_r_rm(RAX, Rm::Base(RBP, 0))), [0x48, 0x8B, 0x45, 0x00]);
        // mov rcx, [rsp]: rsp needs a SIB byte
        assert_eq!(enc(|a| a.mov_r_rm(RCX, Rm::Base(RSP, 0))), [0x48, 0x8B, 0x0C, 0x24]);
        // mov rax, [rcx+rax*8]
        assert_eq!(enc(|a| a.mov_r_rm(RAX, Rm::Idx(RCX, RAX, 3, 0))), [0x48, 0x8B, 0x04, 0xC1]);
        // mov [rcx+rdx*8], rax
        assert_eq!(enc(|a| a.mov_rm_r(Rm::Idx(RCX, RDX, 3, 0), RAX)), [0x48, 0x89, 0x04, 0xD1]);
        // mov rax, [0x10000018]: absolute
        assert_eq!(
            enc(|a| a.mov_r_rm(RAX, Rm::Abs(0x1000_0018))),
            [0x48, 0x8B, 0x04, 0x25, 0x18, 0x00, 0x00, 0x10]
        );
        // cmp rax, [rcx-8]
        assert_eq!(enc(|a| a.alu(Alu::Cmp, RAX, Rm::Base(RCX, -8))), [0x48, 0x3B, 0x41, 0xF8]);
        // mov r10, [rsp+8] exercises REX.R
        assert_eq!(enc(|a| a.mov_r_rm(R10, Rm::Base(RSP, 8))), [0x4C, 0x8B, 0x54, 0x24, 0x08]);
    }

    #[test]
    fn arithmetic() {
        assert_eq!(enc(|a| a.alu(Alu::Add, RAX, Rm::Reg(RCX))), [0x48, 0x03, 0xC1]);
        assert_eq!(enc(|a| a.alu_i(Alu::Sub, Rm::Reg(RSP), 16)), [0x48, 0x83, 0xEC, 0x10]);
        assert_eq!(
            enc(|a| a.alu_i(Alu::Cmp, Rm::Reg(RAX), 1000)),
            [0x48, 0x81, 0xF8, 0xE8, 0x03, 0x00, 0x00]
        );
        assert_eq!(enc(|a| a.alu_i(Alu::Add, Rm::Base(RBP, -8), 1)), [0x48, 0x83, 0x45, 0xF8, 0x01]);
        assert_eq!(enc(|a| a.imul(RAX, Rm::Reg(RCX))), [0x48, 0x0F, 0xAF, 0xC1]);
        assert_eq!(enc(|a| a.imul_i(RAX, Rm::Reg(RAX), 10)), [0x48, 0x6B, 0xC0, 0x0A]);
        assert_eq!(enc(|a| a.idiv(Rm::Reg(RCX))), [0x48, 0xF7, 0xF9]);
        assert_eq!(enc(|a| a.neg(Rm::Reg(RAX))), [0x48, 0xF7, 0xD8]);
        assert_eq!(enc(|a| a.shift_i(4, RAX, 3)), [0x48, 0xC1, 0xE0, 0x03]);
        assert_eq!(enc(|a| a.shift_cl(7, RAX)), [0x48, 0xD3, 0xF8]);
        assert_eq!(enc(|a| a.test_rr(RAX, RAX)), [0x48, 0x85, 0xC0]);
        assert_eq!(enc(|a| a.setcc(CC_L, RAX)), [0x0F, 0x9C, 0xC0]);
    }

    #[test]
    fn stack_and_bytes() {
        assert_eq!(enc(|a| a.push(RBP)), [0x55]);
        assert_eq!(enc(|a| a.pop(R9)), [0x41, 0x59]);
        assert_eq!(enc(|a| a.push_i(7)), [0x6A, 0x07]);
        assert_eq!(enc(|a| a.push_rm(Rm::Base(RBP, 16))), [0xFF, 0x75, 0x10]);
        assert_eq!(enc(|a| a.movzx_r_m8(RAX, Rm::Idx(RCX, RAX, 0, 0))), [0x0F, 0xB6, 0x04, 0x01]);
        assert_eq!(enc(|a| a.mov_m8_r(Rm::Idx(RCX, RDX, 0, 0), RAX)), [0x88, 0x04, 0x11]);
    }

    #[test]
    fn sse_doubles() {
        assert_eq!(enc(|a| a.movsd_x_rm(0, Rm::Base(RBP, -8))), [0xF2, 0x0F, 0x10, 0x45, 0xF8]);
        assert_eq!(enc(|a| a.movsd_rm_x(Rm::Base(RSP, 0), 0)), [0xF2, 0x0F, 0x11, 0x04, 0x24]);
        assert_eq!(enc(|a| a.sse(Sse::Mul, 0, Rm::Reg(1))), [0xF2, 0x0F, 0x59, 0xC1]);
        assert_eq!(enc(|a| a.movq_x_r(0, RAX)), [0x66, 0x48, 0x0F, 0x6E, 0xC0]);
        assert_eq!(enc(|a| a.movq_r_x(RAX, 0)), [0x66, 0x48, 0x0F, 0x7E, 0xC0]);
        assert_eq!(enc(|a| a.ucomisd(1, Rm::Reg(0))), [0x66, 0x0F, 0x2E, 0xC8]);
        assert_eq!(enc(|a| a.cvtsi2sd(0, Rm::Reg(RAX))), [0xF2, 0x48, 0x0F, 0x2A, 0xC0]);
        assert_eq!(enc(|a| a.cvttsd2si(RAX, 0)), [0xF2, 0x48, 0x0F, 0x2C, 0xC0]);
    }

    #[test]
    fn near_jumps_shrink_to_two_bytes() {
        // A forward jump over one byte.
        let code = enc(|a| {
            let l = a.label();
            a.jmp(l);
            a.raw(&[0x90], "nop");
            a.bind(l);
        });
        assert_eq!(code, [0xEB, 0x01, 0x90]);
        // A backward conditional jump.
        let code = enc(|a| {
            let l = a.label();
            a.bind(l);
            a.raw(&[0x90], "nop");
            a.jcc(CC_NE, l);
        });
        assert_eq!(code, [0x90, 0x75, 0xFD]);
    }

    #[test]
    fn a_jump_to_the_next_instruction_disappears() {
        let code = enc(|a| {
            let l = a.label();
            a.raw(&[0x90], "nop");
            a.jmp(l);
            a.bind(l);
            a.raw(&[0xC3], "ret");
        });
        assert_eq!(code, [0x90, 0xC3]);
    }

    #[test]
    fn far_jumps_stay_long_and_land_correctly() {
        let code = enc(|a| {
            let l = a.label();
            a.jcc(CC_E, l);
            for _ in 0..200 {
                a.raw(&[0x90], "nop");
            }
            a.bind(l);
        });
        assert_eq!(&code[..6], [0x0F, 0x84, 200, 0, 0, 0]);
        assert_eq!(code.len(), 206);
    }

    #[test]
    fn shrinking_one_jump_lets_another_shrink() {
        // The forward jump spans 125 bytes of padding plus a backward jump.
        // With the backward jump long (5 bytes) the distance is 130: too far.
        // Once that one is short (2 bytes) the distance is 127: near.
        let code = enc(|a| {
            let end = a.label();
            let top = a.label();
            a.jmp(end);
            a.bind(top);
            for _ in 0..125 {
                a.raw(&[0x90], "nop");
            }
            a.jmp(top);
            a.bind(end);
        });
        assert_eq!(&code[..3], [0xEB, 127, 0x90]);
        assert_eq!(&code[127..], [0xEB, 0x81]);
        assert_eq!(code.len(), 129);
    }

    #[test]
    fn calls_and_rip_relative_data_survive_relaxation() {
        let mut a = Asm::new(false);
        let f = a.label();
        let s = a.label();
        let skip = a.label();
        a.jmp(skip); // will shrink by 3 bytes, moving everything after it
        a.raw(&[0x90], "nop");
        a.bind(skip);
        a.call(f);
        a.lea(RSI, Rm::Rip(s));
        a.bind(f);
        a.raw(&[0xC3], "ret");
        a.bind(s);
        a.data(b"hi");
        a.finish();
        assert_eq!(
            a.code,
            [
                0xEB, 0x01, 0x90, // jmp +1, nop
                0xE8, 0x07, 0x00, 0x00, 0x00, // call +7 (over the lea)
                0x48, 0x8D, 0x35, 0x01, 0x00, 0x00, 0x00, // lea rsi, [rip+1]
                0xC3, b'h', b'i'
            ]
        );
        assert_eq!(a.offset_of(f), 15);
        assert_eq!(a.offset_of(s), 16);
    }
}
