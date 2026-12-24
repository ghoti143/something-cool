//! A small x86-64 emulator: enough of the processor, and of the Linux system
//! call interface, to run the static executables that Mote writes.
//!
//! This is what lets the browser version run *real* output of the compiler.
//! The page compiles a program to an ELF file, and this reads that file the
//! way the kernel would: map the segments, build a stack with the arguments
//! on it, jump to the entry point, and carry out instructions one by one.
//!
//! Three things keep it quick:
//!
//! * Each instruction is decoded once, the first time it is reached, into a
//!   small fixed-size `Op`; loops then run from the decoded form.
//! * Flags are lazy. Arithmetic only remembers its operands, and a flag is
//!   worked out when something actually tests it.
//! * Memory is three flat arrays (file, zero-filled memory, stack) with one
//!   range check each, not a page table.
//!
//! Anything outside the supported set stops with a message naming the bytes
//! and the address, never with a wrong answer.

use std::io::Write;

const STACK_TOP: u64 = 0x7FFF_FFF0_0000;
const STACK_SIZE: usize = 8 << 20;
const RAX: usize = 0;
const RCX: usize = 1;
const RDX: usize = 2;
const RSP: usize = 4;
const RBP: usize = 5;
const RSI: usize = 6;
const RDI: usize = 7;
/// "No register" in an address: index 16 of the register file is always 0.
const ZERO: u8 = 16;

/// How the program ended.
#[derive(Debug, PartialEq)]
pub enum End {
    Exit(i32),
    /// Killed the way Linux would kill it, with the signal's name.
    Signal(&'static str, String),
    /// The emulator met something it does not implement.
    Unsupported(String),
    /// The instruction budget given to `run` ran out.
    Budget,
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum K {
    // Integer forms. "R" means the r/m operand is a register, "M" memory.
    MovRR, MovRI, Load, Store, StoreI, Load8, Load8R, Store8, Store8I, Lea, Mov32RR,
    AluRR, AluRM, AluMR, AluRI, AluMI, Alu32RR, Alu8RR, Cmp8MI, TestRR,
    ImulRR, ImulRM, ImulRRI, ImulRMI,
    NotR, NegR, NotM, NegM, DivR, DivM, IdivR, IdivM, MulR,
    IncR, DecR, IncM, DecM, ShiftI, ShiftC, Setcc, BtcRI, Cqo,
    Push, Pop, PushI, PushM, Jmp, Jcc, Call, Ret, Leave, Syscall, Movsb, Nop,
    // Doubles.
    XRR, XLoad, XStore, XFromR, RFromX, SseR, SseM, UcomR, UcomM,
    CvtXR, CvtXM, CvtRX, XorX,
}

#[derive(Clone, Copy)]
struct Op {
    k: K,
    /// ALU operation, SSE opcode, shift kind or condition code.
    sub: u8,
    r: u8,
    rm: u8,
    base: u8,
    index: u8,
    scale: u8,
    /// Displacement, already including rip for rip-relative addresses.
    disp: i64,
    imm: i64,
    next: u64,
}

#[derive(Clone, Copy, PartialEq)]
enum F { Add, Sub, Logic, Known }

pub struct Machine {
    r: [u64; 17],
    x: [f64; 16],
    rip: u64,
    // Lazy flags: the kind of the last operation and its operands, or, for
    // `Known`, the flags themselves.
    fk: F,
    fa: u64,
    fb: u64,
    fr: u64,
    zf: bool,
    sf: bool,
    cf: bool,
    of: bool,
    pf: bool,
    text_base: u64,
    text: Vec<u8>,
    bss_base: u64,
    bss: Vec<u8>,
    stack: Vec<u8>,
    ops: Vec<Op>,
    /// Byte offset in `text` -> index into `ops`, plus one.
    at: Vec<u32>,
    pub executed: u64,
    /// Nanoseconds since some fixed moment, for clock_gettime.
    pub clock: fn() -> u64,
    pub sleep: fn(u64),
}

fn default_clock() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(0)
}

fn default_sleep(ns: u64) {
    std::thread::sleep(std::time::Duration::from_nanos(ns));
}

type Fault = End;

fn segv(addr: u64) -> Fault {
    End::Signal("SIGSEGV", format!("bad memory access at {:#x}", addr))
}

impl Machine {
    /// Load an ELF file and set up the stack as the kernel does.
    pub fn new(elf: &[u8], args: &[Vec<u8>]) -> Result<Machine, String> {
        let u16at = |o: usize| u16::from_le_bytes([elf[o], elf[o + 1]]);
        let u32at = |o: usize| u32::from_le_bytes(elf[o..o + 4].try_into().unwrap());
        let u64at = |o: usize| u64::from_le_bytes(elf[o..o + 8].try_into().unwrap());
        if elf.len() < 64 || &elf[..4] != b"\x7fELF" {
            return Err("not an ELF file".into());
        }
        if elf[4] != 2 || u16at(18) != 62 || u16at(16) != 2 {
            return Err("not a static x86-64 executable".into());
        }
        let (phoff, phnum) = (u64at(32) as usize, u16at(56) as usize);
        if phoff.checked_add(phnum * 56).map_or(true, |e| e > elf.len()) {
            return Err("damaged program headers".into());
        }
        let (mut text, mut text_base, mut bss, mut bss_base) = (Vec::new(), 0, Vec::new(), 0);
        for i in 0..phnum {
            let p = phoff + i * 56;
            if u32at(p) != 1 {
                continue; // only LOAD segments occupy memory
            }
            let (off, vaddr, filesz, memsz) = (u64at(p + 8), u64at(p + 16), u64at(p + 32), u64at(p + 40));
            if memsz > 2 << 30 {
                return Err("the program asks for more than 2 GB of memory".into());
            }
            if filesz > 0 {
                let part = off.checked_add(filesz).and_then(|e| elf.get(off as usize..e as usize));
                text = part.ok_or("damaged segment")?.to_vec();
                text_base = vaddr;
            } else {
                bss = vec![0; memsz as usize];
                bss_base = vaddr;
            }
        }
        let mut m = Machine {
            r: [0; 17],
            x: [0.0; 16],
            rip: u64at(24),
            fk: F::Known,
            fa: 0,
            fb: 0,
            fr: 0,
            zf: false,
            sf: false,
            cf: false,
            of: false,
            pf: false,
            text_base,
            at: vec![0; text.len()],
            text,
            bss_base,
            bss,
            stack: vec![0; STACK_SIZE],
            ops: Vec::new(),
            executed: 0,
            clock: default_clock,
            sleep: default_sleep,
        };
        // Strings first, then argc, argv[], 0, envp's 0, and an empty auxv.
        let mut sp = STACK_TOP - 64;
        let mut ptrs = Vec::new();
        for a in args {
            sp -= a.len() as u64 + 1;
            for (i, &b) in a.iter().enumerate() {
                m.w8(sp + i as u64, b).map_err(|_| "arguments too long")?;
            }
            ptrs.push(sp);
        }
        let words: Vec<u64> = std::iter::once(args.len() as u64).chain(ptrs).chain([0, 0, 0, 0]).collect();
        sp = (sp - words.len() as u64 * 8) & !15;
        for (i, &w) in words.iter().enumerate() {
            m.w64(sp + i as u64 * 8, w).map_err(|_| "arguments too long")?;
        }
        m.r[RSP] = sp;
        Ok(m)
    }

    // ---- memory ----------------------------------------------------------

    #[inline(always)]
    fn mem(&self, a: u64, n: usize) -> Result<&[u8], Fault> {
        let o = a.wrapping_sub(self.bss_base);
        if o < self.bss.len() as u64 {
            return self.bss.get(o as usize..(o as usize).saturating_add(n)).ok_or_else(|| segv(a));
        }
        let o = a.wrapping_sub(STACK_TOP - STACK_SIZE as u64);
        if o < STACK_SIZE as u64 {
            return self.stack.get(o as usize..(o as usize).saturating_add(n)).ok_or_else(|| segv(a));
        }
        let o = a.wrapping_sub(self.text_base);
        if o < self.text.len() as u64 {
            return self.text.get(o as usize..(o as usize).saturating_add(n)).ok_or_else(|| segv(a));
        }
        Err(segv(a))
    }

    #[inline(always)]
    fn mem_mut(&mut self, a: u64, n: usize) -> Result<&mut [u8], Fault> {
        let o = a.wrapping_sub(self.bss_base);
        if o < self.bss.len() as u64 {
            return self.bss.get_mut(o as usize..(o as usize).saturating_add(n)).ok_or_else(|| segv(a));
        }
        let o = a.wrapping_sub(STACK_TOP - STACK_SIZE as u64);
        if o < STACK_SIZE as u64 {
            return self.stack.get_mut(o as usize..(o as usize).saturating_add(n)).ok_or_else(|| segv(a));
        }
        // Writing to the code segment is a fault on Linux too: it is mapped
        // read + execute. That is also why decoded instructions never go stale.
        Err(segv(a))
    }

    #[inline(always)]
    fn r64(&self, a: u64) -> Result<u64, Fault> {
        Ok(u64::from_le_bytes(self.mem(a, 8)?.try_into().unwrap()))
    }
    #[inline(always)]
    fn w64(&mut self, a: u64, v: u64) -> Result<(), Fault> {
        self.mem_mut(a, 8)?.copy_from_slice(&v.to_le_bytes());
        Ok(())
    }
    #[inline(always)]
    fn r8(&self, a: u64) -> Result<u8, Fault> {
        Ok(self.mem(a, 1)?[0])
    }
    #[inline(always)]
    fn w8(&mut self, a: u64, v: u8) -> Result<(), Fault> {
        self.mem_mut(a, 1)?[0] = v;
        Ok(())
    }
    #[inline(always)]
    fn push(&mut self, v: u64) -> Result<(), Fault> {
        let sp = self.r[RSP].wrapping_sub(8);
        self.w64(sp, v)?;
        self.r[RSP] = sp;
        Ok(())
    }
    #[inline(always)]
    fn pop(&mut self) -> Result<u64, Fault> {
        let v = self.r64(self.r[RSP])?;
        self.r[RSP] = self.r[RSP].wrapping_add(8);
        Ok(v)
    }

    // ---- flags -----------------------------------------------------------

    #[inline(always)]
    fn set(&mut self, k: F, a: u64, b: u64, r: u64) {
        self.fk = k;
        self.fa = a;
        self.fb = b;
        self.fr = r;
    }

    fn known(&mut self, r: u64, cf: bool, of: bool) {
        self.fk = F::Known;
        self.zf = r == 0;
        self.sf = (r as i64) < 0;
        self.pf = (r as u8).count_ones() % 2 == 0;
        self.cf = cf;
        self.of = of;
    }

    #[inline(always)]
    fn carry(&self) -> bool {
        match self.fk {
            F::Add => self.fr < self.fa,
            F::Sub => self.fa < self.fb,
            F::Logic => false,
            F::Known => self.cf,
        }
    }
    #[inline(always)]
    fn overflow(&self) -> bool {
        match self.fk {
            F::Add => ((self.fa ^ self.fr) & (self.fb ^ self.fr)) >> 63 != 0,
            F::Sub => ((self.fa ^ self.fb) & (self.fa ^ self.fr)) >> 63 != 0,
            F::Logic => false,
            F::Known => self.of,
        }
    }
    #[inline(always)]
    fn zero(&self) -> bool {
        if self.fk == F::Known { self.zf } else { self.fr == 0 }
    }
    #[inline(always)]
    fn sign(&self) -> bool {
        if self.fk == F::Known { self.sf } else { (self.fr as i64) < 0 }
    }

    #[inline(always)]
    fn cond(&self, cc: u8) -> bool {
        let v = match cc >> 1 {
            0 => self.overflow(),
            1 => self.carry(),
            2 => self.zero(),
            3 => self.carry() || self.zero(),
            4 => self.sign(),
            5 => if self.fk == F::Known { self.pf } else { (self.fr as u8).count_ones() % 2 == 0 },
            // The common case, a comparison, needs no flag arithmetic at all.
            6 if self.fk == F::Sub => (self.fa as i64) < self.fb as i64,
            7 if self.fk == F::Sub => self.fa as i64 <= self.fb as i64,
            6 => self.sign() != self.overflow(),
            _ => self.zero() || self.sign() != self.overflow(),
        };
        v != (cc & 1 != 0)
    }

    #[inline(always)]
    fn alu(&mut self, op: u8, a: u64, b: u64) -> u64 {
        match op {
            0 => { let r = a.wrapping_add(b); self.set(F::Add, a, b, r); r }
            5 | 7 => { let r = a.wrapping_sub(b); self.set(F::Sub, a, b, r); r }
            1 => { let r = a | b; self.set(F::Logic, 0, 0, r); r }
            4 => { let r = a & b; self.set(F::Logic, 0, 0, r); r }
            _ => { let r = a ^ b; self.set(F::Logic, 0, 0, r); r }
        }
    }

    // ---- decoding --------------------------------------------------------

    fn decode(&self, start: u64) -> Result<Op, Fault> {
        let mut p = start;
        let mut byte = || -> Result<u8, Fault> {
            let o = p.wrapping_sub(self.text_base);
            let b = *self.text.get(usize::try_from(o).unwrap_or(usize::MAX)).ok_or_else(|| segv(p))?;
            p += 1;
            Ok(b)
        };
        let mut b = byte()?;
        let mut prefix = 0;
        while matches!(b, 0x66 | 0xF2 | 0xF3) {
            prefix = b;
            b = byte()?;
        }
        let mut rex = 0;
        if b & 0xF0 == 0x40 {
            rex = b;
            b = byte()?;
        }
        let w = rex & 8 != 0;
        let (rx, xx, bx) = ((rex & 4) << 1, (rex & 2) << 2, (rex & 1) << 3);
        let mut op = Op { k: K::Nop, sub: 0, r: 0, rm: 0, base: ZERO, index: ZERO, scale: 0, disp: 0, imm: 0, next: 0 };
        let opcode: u16 = if b == 0x0F { 0x0F00 | byte()? as u16 } else { b as u16 };

        let has_modrm = match opcode {
            0x00..=0x3F => opcode & 7 < 4,
            0x69 | 0x6B | 0x80 | 0x81 | 0x83 | 0x85 | 0x88 | 0x89 | 0x8B | 0x8D | 0xC1 | 0xC6 | 0xC7 | 0xD3 | 0xF7 | 0xFF => true,
            0x0F05 => false,
            0x0F80..=0x0F8F => false,
            o => o >= 0x0F00,
        };
        let (mut is_reg, mut rip_rel, mut ext) = (false, false, 0);
        if has_modrm {
            let m = byte()?;
            let (mode, rm) = (m >> 6, m & 7);
            ext = m >> 3 & 7;
            op.r = ext | rx;
            if mode == 3 {
                is_reg = true;
                op.rm = rm | bx;
            } else {
                let mut disp32 = mode == 2;
                if rm == 4 {
                    let s = byte()?;
                    op.scale = s >> 6;
                    let idx = s >> 3 & 7 | xx;
                    op.index = if idx == 4 { ZERO } else { idx };
                    if s & 7 == 5 && mode == 0 { disp32 = true } else { op.base = s & 7 | bx }
                } else if rm == 5 && mode == 0 {
                    disp32 = true;
                    rip_rel = true;
                } else {
                    op.base = rm | bx;
                }
                if disp32 {
                    let d = [byte()?, byte()?, byte()?, byte()?];
                    op.disp = i32::from_le_bytes(d) as i64;
                } else if mode == 1 {
                    op.disp = byte()? as i8 as i64;
                }
            }
        }
        // Immediates.
        let mut bad = false;
        match opcode {
            0x6A | 0x6B | 0x80 | 0x83 | 0xC1 | 0xC6 | 0xEB | 0x70..=0x7F | 0x0FBA => op.imm = byte()? as i8 as i64,
            0x68 | 0x69 | 0x81 | 0xC7 | 0xE8 | 0xE9 | 0x0F80..=0x0F8F => {
                let d = [byte()?, byte()?, byte()?, byte()?];
                op.imm = i32::from_le_bytes(d) as i64;
            }
            0xB8..=0xBF => {
                let mut v = 0u64;
                for i in 0..if w { 8 } else { 4 } {
                    v |= (byte()? as u64) << (8 * i);
                }
                op.imm = v as i64;
            }
            _ => {}
        }
        op.next = p;
        if rip_rel {
            op.disp = op.disp.wrapping_add(p as i64);
        }
        let pick = |reg: K, mem: K| if is_reg { reg } else { mem };
        op.k = match (prefix, opcode) {
            (0, 0x00..=0x3F) if opcode & 7 < 4 => {
                op.sub = (opcode >> 3) as u8;
                bad = matches!(op.sub, 2 | 3); // adc, sbb
                let to_reg = opcode & 2 != 0;
                if to_reg && is_reg {
                    // Normalise "reg <- rm" to "rm <- reg".
                    std::mem::swap(&mut op.r, &mut op.rm);
                }
                match (opcode & 1 == 1, w, is_reg, to_reg) {
                    (true, true, true, _) => K::AluRR,
                    (true, true, false, true) => K::AluRM,
                    (true, true, false, false) => K::AluMR,
                    (true, false, true, _) => K::Alu32RR,
                    // Only and/or on the plain low bytes: no ah..bh trouble.
                    (false, _, true, _) if op.r < 4 && op.rm < 4 => K::Alu8RR,
                    _ => { bad = true; K::Nop }
                }
            }
            (0, 0x50..=0x57) => { op.r = b & 7 | bx; K::Push }
            (0, 0x58..=0x5F) => { op.r = b & 7 | bx; K::Pop }
            (0, 0x68 | 0x6A) => K::PushI,
            (0, 0x69 | 0x6B) if w => pick(K::ImulRRI, K::ImulRMI),
            (0, 0x70..=0x7F) => { op.sub = b & 15; op.imm += p as i64; K::Jcc }
            (0, 0x0F80..=0x0F8F) => { op.sub = opcode as u8 & 15; op.imm += p as i64; K::Jcc }
            (0, 0x80) if ext == 7 && !is_reg => K::Cmp8MI,
            (0, 0x81 | 0x83) if w && !matches!(ext, 2 | 3) => { op.sub = ext; pick(K::AluRI, K::AluMI) }
            (0, 0x85) if w && is_reg => K::TestRR,
            (0, 0x88) if !is_reg && (rex != 0 || op.r < 4) => K::Store8,
            (0, 0x89) if w => { pick(K::MovRR, K::Store) }
            (0, 0x89) if is_reg => K::Mov32RR,
            (0, 0x8B) if w => {
                if is_reg { std::mem::swap(&mut op.r, &mut op.rm) }
                pick(K::MovRR, K::Load)
            }
            (0, 0x8B) if is_reg => { std::mem::swap(&mut op.r, &mut op.rm); K::Mov32RR }
            (0, 0x8D) if w && !is_reg => K::Lea,
            (0, 0x90) => K::Nop,
            (0, 0x99) if w => K::Cqo,
            (0, 0xB8..=0xBF) => { op.rm = b & 7 | bx; K::MovRI }
            (0, 0xC1) if w && is_reg && matches!(ext, 4 | 5 | 7) => { op.sub = ext; K::ShiftI }
            (0, 0xD3) if w && is_reg && matches!(ext, 4 | 5 | 7) => { op.sub = ext; K::ShiftC }
            (0, 0xC3) => K::Ret,
            (0, 0xC6) if ext == 0 && !is_reg => K::Store8I,
            (0, 0xC7) if w && ext == 0 => pick(K::MovRI, K::StoreI),
            (0, 0xC9) => K::Leave,
            (0, 0xE8) => { op.imm += p as i64; K::Call }
            (0, 0xE9 | 0xEB) => { op.imm += p as i64; K::Jmp }
            (0, 0xF7) if w => match ext {
                2 => pick(K::NotR, K::NotM),
                3 => pick(K::NegR, K::NegM),
                4 if is_reg => K::MulR,
                6 => pick(K::DivR, K::DivM),
                7 => pick(K::IdivR, K::IdivM),
                _ => { bad = true; K::Nop }
            },
            (0, 0xFF) if w && ext == 0 => pick(K::IncR, K::IncM),
            (0, 0xFF) if w && ext == 1 => pick(K::DecR, K::DecM),
            (0, 0xFF) if ext == 6 && !is_reg => K::PushM,
            (0xF3, 0xA4) => K::Movsb,
            (0, 0x0F05) => K::Syscall,
            (0, 0x0F90..=0x0F9F) if is_reg && (rex != 0 || op.rm < 4) => { op.sub = opcode as u8 & 15; K::Setcc }
            (0, 0x0FAF) if w => pick(K::ImulRR, K::ImulRM),
            (0, 0x0FB6) if !is_reg => K::Load8,
            (0, 0x0FB6) if rex != 0 || op.rm < 4 => K::Load8R,
            (0, 0x0FBA) if w && is_reg && ext == 7 => K::BtcRI,
            (0xF2, 0x0F10) => pick(K::XRR, K::XLoad),
            (0xF2, 0x0F11) if !is_reg => K::XStore,
            (0xF2, 0x0F51 | 0x0F58 | 0x0F59 | 0x0F5C | 0x0F5E) => { op.sub = opcode as u8; pick(K::SseR, K::SseM) }
            (0x66, 0x0F6E) if w && is_reg => K::XFromR,
            (0x66, 0x0F7E) if w && is_reg => K::RFromX,
            (0x66, 0x0F2E) => pick(K::UcomR, K::UcomM),
            (0x66, 0x0F57) if is_reg => K::XorX,
            (0xF2, 0x0F2A) if w => pick(K::CvtXR, K::CvtXM),
            (0xF2, 0x0F2C) if w && is_reg => K::CvtRX,
            _ => { bad = true; K::Nop }
        };
        if bad {
            let o = (start - self.text_base) as usize;
            let hex: Vec<String> = self.text[o..self.text.len().min(o + 8)].iter().map(|b| format!("{:02x}", b)).collect();
            return Err(End::Unsupported(format!("instruction not supported at {:#x}: {}", start, hex.join(" "))));
        }
        Ok(op)
    }

    // ---- running ---------------------------------------------------------

    /// Run until the program ends, or until about `budget` instructions.
    pub fn run(&mut self, out: &mut dyn Write, err: &mut dyn Write, budget: u64) -> End {
        let limit = self.executed.saturating_add(budget);
        let mut n = self.executed;
        let end = loop {
            if n >= limit {
                break End::Budget;
            }
            n += 1;
            if let Err(e) = self.step(out, err) {
                break e;
            }
        };
        self.executed = n;
        end
    }

    #[inline(always)]
    fn step(&mut self, out: &mut dyn Write, err: &mut dyn Write) -> Result<(), Fault> {
        let off = self.rip.wrapping_sub(self.text_base) as usize;
        let slot = match self.at.get(off) {
            Some(&s) if s != 0 => s as usize - 1,
            _ => {
                let op = self.decode(self.rip)?;
                self.ops.push(op);
                self.at[off] = self.ops.len() as u32;
                self.ops.len() - 1
            }
        };
        let o = self.ops[slot];
        let (r, rm) = ((o.r & 15) as usize, (o.rm & 15) as usize);
        macro_rules! ea {
            () => {
                self.r[(o.base & 31) as usize % 17]
                    .wrapping_add(self.r[(o.index & 31) as usize % 17] << o.scale)
                    .wrapping_add(o.disp as u64)
            };
        }
        self.rip = o.next;
        match o.k {
            K::MovRR => self.r[rm] = self.r[r],
            K::Mov32RR => self.r[rm] = self.r[r] as u32 as u64,
            K::MovRI => self.r[rm] = o.imm as u64,
            K::Load => self.r[r] = self.r64(ea!())?,
            K::Store => self.w64(ea!(), self.r[r])?,
            K::StoreI => self.w64(ea!(), o.imm as u64)?,
            K::Load8 => self.r[r] = self.r8(ea!())? as u64,
            K::Load8R => self.r[r] = self.r[rm] & 0xFF,
            K::Store8 => self.w8(ea!(), self.r[r] as u8)?,
            K::Store8I => self.w8(ea!(), o.imm as u8)?,
            K::Lea => self.r[r] = ea!(),
            K::AluRR => {
                let v = self.alu(o.sub, self.r[rm], self.r[r]);
                if o.sub != 7 { self.r[rm] = v }
            }
            K::AluRM => {
                let b = self.r64(ea!())?;
                let v = self.alu(o.sub, self.r[r], b);
                if o.sub != 7 { self.r[r] = v }
            }
            K::AluMR => {
                let (a, b) = (ea!(), self.r[r]);
                let m = self.r64(a)?;
                let v = self.alu(o.sub, m, b);
                if o.sub != 7 { self.w64(a, v)? }
            }
            K::AluRI => {
                let v = self.alu(o.sub, self.r[rm], o.imm as u64);
                if o.sub != 7 { self.r[rm] = v }
            }
            K::AluMI => {
                let a = ea!();
                let m = self.r64(a)?;
                let v = self.alu(o.sub, m, o.imm as u64);
                if o.sub != 7 { self.w64(a, v)? }
            }
            // Narrow operands are compared in the top bits of a word, where
            // carry, overflow and sign fall in the same places as for 64 bits.
            K::Alu32RR => {
                let v = self.alu(o.sub, self.r[rm] << 32, self.r[r] << 32) >> 32;
                if o.sub != 7 { self.r[rm] = v }
            }
            K::Alu8RR => {
                let v = self.alu(o.sub, self.r[rm] << 56, self.r[r] << 56) >> 56;
                if o.sub != 7 { self.r[rm] = self.r[rm] & !0xFF | v }
            }
            K::Cmp8MI => {
                let m = self.r8(ea!())? as u64;
                self.alu(7, m << 56, (o.imm as u64) << 56);
            }
            K::TestRR => { self.alu(4, self.r[rm], self.r[r]); }
            K::ImulRR => self.r[r] = self.imul(self.r[r], self.r[rm]),
            K::ImulRM => { let m = self.r64(ea!())?; self.r[r] = self.imul(self.r[r], m) }
            K::ImulRRI => self.r[r] = self.imul(self.r[rm], o.imm as u64),
            K::ImulRMI => { let m = self.r64(ea!())?; self.r[r] = self.imul(m, o.imm as u64) }
            K::NotR => self.r[rm] = !self.r[rm],
            K::NotM => { let a = ea!(); let m = self.r64(a)?; self.w64(a, !m)? }
            K::NegR => self.r[rm] = self.alu(5, 0, self.r[rm]),
            K::NegM => { let a = ea!(); let m = self.r64(a)?; let v = self.alu(5, 0, m); self.w64(a, v)? }
            K::MulR => {
                let p = self.r[RAX] as u128 * self.r[rm] as u128;
                self.r[RAX] = p as u64;
                self.r[RDX] = (p >> 64) as u64;
                let hi = p >> 64 != 0;
                self.known(p as u64, hi, hi);
            }
            K::DivR => self.div(self.r[rm])?,
            K::DivM => { let m = self.r64(ea!())?; self.div(m)? }
            K::IdivR => self.idiv(self.r[rm])?,
            K::IdivM => { let m = self.r64(ea!())?; self.idiv(m)? }
            K::IncR => self.r[rm] = self.inc(self.r[rm]),
            K::DecR => self.r[rm] = self.dec(self.r[rm]),
            K::IncM => { let a = ea!(); let m = self.r64(a)?; let v = self.inc(m); self.w64(a, v)? }
            K::DecM => { let a = ea!(); let m = self.r64(a)?; let v = self.dec(m); self.w64(a, v)? }
            K::ShiftI => self.r[rm] = self.shift(o.sub, self.r[rm], o.imm as u32),
            K::ShiftC => self.r[rm] = self.shift(o.sub, self.r[rm], self.r[RCX] as u32),
            K::Setcc => self.r[rm] = self.r[rm] & !0xFF | self.cond(o.sub) as u64,
            K::BtcRI => {
                let bit = 1u64 << (o.imm & 63);
                let (z, s, p, of) = (self.zero(), self.sign(), self.pf, self.overflow());
                let cf = self.r[rm] & bit != 0;
                self.r[rm] ^= bit;
                self.known(0, cf, of);
                (self.zf, self.sf, self.pf) = (z, s, p);
            }
            K::Cqo => self.r[RDX] = (self.r[RAX] as i64 >> 63) as u64,
            K::Push => self.push(self.r[r])?,
            K::Pop => self.r[r] = self.pop()?,
            K::PushI => self.push(o.imm as u64)?,
            K::PushM => { let m = self.r64(ea!())?; self.push(m)? }
            K::Jmp => self.rip = o.imm as u64,
            K::Jcc => if self.cond(o.sub) { self.rip = o.imm as u64 },
            K::Call => { self.push(o.next)?; self.rip = o.imm as u64 }
            K::Ret => self.rip = self.pop()?,
            K::Leave => { self.r[RSP] = self.r[RBP]; self.r[RBP] = self.pop()? }
            K::Nop => {}
            K::Movsb => {
                // Byte by byte, as the processor defines it: overlapping
                // copies must repeat bytes just as the real thing would.
                for _ in 0..self.r[RCX] {
                    let b = self.r8(self.r[RSI])?;
                    self.w8(self.r[RDI], b)?;
                    self.r[RSI] = self.r[RSI].wrapping_add(1);
                    self.r[RDI] = self.r[RDI].wrapping_add(1);
                }
                self.r[RCX] = 0;
            }
            K::Syscall => self.syscall(out, err)?,

            K::XRR => self.x[r] = self.x[rm],
            K::XLoad => self.x[r] = f64::from_bits(self.r64(ea!())?),
            K::XStore => self.w64(ea!(), self.x[r].to_bits())?,
            K::XFromR => self.x[r] = f64::from_bits(self.r[rm]),
            K::RFromX => self.r[rm] = self.x[r].to_bits(),
            K::SseR => self.x[r] = sse(o.sub, self.x[r], self.x[rm]),
            K::SseM => { let m = f64::from_bits(self.r64(ea!())?); self.x[r] = sse(o.sub, self.x[r], m) }
            K::UcomR => self.ucomi(self.x[r], self.x[rm]),
            K::UcomM => { let m = f64::from_bits(self.r64(ea!())?); self.ucomi(self.x[r], m) }
            K::CvtXR => self.x[r] = self.r[rm] as i64 as f64,
            K::CvtXM => { let m = self.r64(ea!())?; self.x[r] = m as i64 as f64 }
            K::CvtRX => {
                let v = self.x[rm];
                // Out of range or NaN gives the "integer indefinite" value.
                let fits = v >= -9223372036854775808.0 && v < 9223372036854775808.0;
                self.r[r] = if fits { v as i64 as u64 } else { 1 << 63 };
            }
            K::XorX => self.x[r] = f64::from_bits(self.x[r].to_bits() ^ self.x[rm].to_bits()),
        }
        Ok(())
    }

    fn imul(&mut self, a: u64, b: u64) -> u64 {
        let (r, o) = (a as i64).overflowing_mul(b as i64);
        self.known(r as u64, o, o);
        r as u64
    }

    fn div(&mut self, d: u64) -> Result<(), Fault> {
        let n = (self.r[RDX] as u128) << 64 | self.r[RAX] as u128;
        if d == 0 || n / d as u128 > u64::MAX as u128 {
            return Err(End::Signal("SIGFPE", "division error".into()));
        }
        self.r[RAX] = (n / d as u128) as u64;
        self.r[RDX] = (n % d as u128) as u64;
        Ok(())
    }

    fn idiv(&mut self, d: u64) -> Result<(), Fault> {
        let (lo, d) = (self.r[RAX] as i64, d as i64);
        let fpe = || End::Signal("SIGFPE", "division error".into());
        if d == 0 {
            return Err(fpe());
        }
        // Almost always the dividend is a sign-extended 64-bit number, and
        // 64-bit division is several times faster than 128-bit.
        if self.r[RDX] as i64 == lo >> 63 {
            self.r[RAX] = lo.checked_div(d).ok_or_else(fpe)? as u64;
            self.r[RDX] = (lo % d) as u64;
            return Ok(());
        }
        let n = ((self.r[RDX] as u128) << 64 | lo as u64 as u128) as i128;
        let q = n.checked_div(d as i128).ok_or_else(fpe)?;
        self.r[RAX] = i64::try_from(q).map_err(|_| fpe())? as u64;
        self.r[RDX] = (n % d as i128) as i64 as u64;
        Ok(())
    }

    fn inc(&mut self, a: u64) -> u64 {
        let c = self.carry(); // inc and dec leave the carry flag alone
        let r = a.wrapping_add(1);
        self.known(r, c, r == 1 << 63);
        r
    }

    fn dec(&mut self, a: u64) -> u64 {
        let c = self.carry();
        let r = a.wrapping_sub(1);
        self.known(r, c, a == 1 << 63);
        r
    }

    fn shift(&mut self, kind: u8, a: u64, n: u32) -> u64 {
        let n = n & 63;
        if n == 0 {
            return a; // flags unchanged
        }
        let (r, cf, of) = match kind {
            4 => { let r = a << n; let c = a >> (64 - n) & 1 != 0; (r, c, (r >> 63 != 0) != c) }
            5 => (a >> n, a >> (n - 1) & 1 != 0, a >> 63 != 0),
            _ => ((a as i64 >> n) as u64, a >> (n - 1) & 1 != 0, false),
        };
        self.known(r, cf, of);
        r
    }

    fn ucomi(&mut self, a: f64, b: f64) {
        let nan = a.is_nan() || b.is_nan();
        self.fk = F::Known;
        self.zf = nan || a == b;
        self.pf = nan;
        self.cf = nan || a < b;
        self.sf = false;
        self.of = false;
    }

    /// The Linux system calls a Mote program can reasonably make.
    fn syscall(&mut self, out: &mut dyn Write, err: &mut dyn Write) -> Result<(), Fault> {
        const EBADF: i64 = -9;
        const EFAULT: i64 = -14;
        const ENOSYS: i64 = -38;
        let (a, b, c) = (self.r[RDI], self.r[RSI], self.r[RDX]);
        let ret: i64 = match self.r[RAX] {
            0 => if a == 0 { 0 } else { EBADF }, // read: end of file
            1 => match self.mem(b, c as usize) {
                Ok(bytes) if a == 1 => out.write_all(bytes).map_or(-5, |_| { let _ = out.flush(); c as i64 }),
                Ok(bytes) if a == 2 => err.write_all(bytes).map_or(-5, |_| c as i64),
                Ok(_) => EBADF,
                Err(_) => EFAULT,
            },
            3 => if a <= 2 { 0 } else { EBADF }, // close
            35 => {
                let (s, ns) = (self.r64(a)?, self.r64(a.wrapping_add(8))?);
                (self.sleep)(s.saturating_mul(1_000_000_000).saturating_add(ns));
                0
            }
            39 => 1, // getpid
            60 | 231 => return Err(End::Exit(a as i32 & 0xFF)),
            228 => {
                let t = (self.clock)();
                self.w64(b, t / 1_000_000_000)?;
                self.w64(b.wrapping_add(8), t % 1_000_000_000)?;
                0
            }
            _ => ENOSYS,
        };
        self.r[RAX] = ret as u64;
        // The processor's own side effects of `syscall`.
        self.r[RCX] = self.rip;
        self.r[11] = 0x202;
        Ok(())
    }
}

#[inline(always)]
fn sse(op: u8, a: f64, b: f64) -> f64 {
    match op {
        0x58 => a + b,
        0x59 => a * b,
        0x5C => a - b,
        0x5E => a / b,
        _ => b.sqrt(),
    }
}
