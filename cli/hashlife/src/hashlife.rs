//! Gosper's Hashlife: a canonicalised quadtree with memoised futures.
//!
//! The universe is a square of side 2^level cells stored as a quadtree.  Two
//! ideas make it fast:
//!
//! 1. **Canonical nodes.**  Every distinct square is stored exactly once: a
//!    node is looked up in a hash table by its four children before it is
//!    created.  Empty space, and every repeat of a gun's glider stream, costs
//!    one node however many times it occurs.
//! 2. **Memoised results.**  For a node of side 2^n we cache the centre
//!    2^(n-1) square as it will be 2^(n-2) generations later.  That future
//!    depends only on the node's own cells (signals travel one cell per
//!    generation), so the cached answer is valid wherever and whenever the
//!    same square turns up again.  Computing it takes two rounds of recursive
//!    calls on overlapping sub-squares, each of which is usually already
//!    cached, so time jumps double with each level for almost no extra work.
//!
//! Coordinates: the root is centred on the origin and covers
//! [-2^(level-1), 2^(level-1)) on both axes, x to the right and y downwards.

use crate::bigint::BigUint;
use std::collections::HashMap;
use std::hash::{BuildHasherDefault, Hasher};

/// Index of a node in the arena.  0 is the dead cell, 1 the live cell.
pub type NodeId = u32;

const NONE: u32 = u32::MAX;
/// `level` value marking an arena slot that is on the free list.
const FREE: u8 = 255;

/// The root may not grow past this level, so every cell coordinate fits i128.
pub const MAX_LEVEL: u8 = 126;
/// Largest single time jump is 2^MAX_STEP_LOG2 generations.
pub const MAX_STEP_LOG2: u32 = 120;

#[derive(Clone, Copy)]
struct Node {
    nw: u32,
    ne: u32,
    sw: u32,
    se: u32,
    /// Cached future of this node for the current step size, or NONE.
    result: u32,
    level: u8,
    mark: bool,
}

/// A life-like rule: bit k of `birth` means a dead cell with k live
/// neighbours is born; bit k of `survive` means a live cell with k stays.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rule {
    pub birth: u16,
    pub survive: u16,
}

impl Rule {
    pub const LIFE: Rule = Rule { birth: 1 << 3, survive: (1 << 2) | (1 << 3) };

    /// Parse "B3/S23" (any case) or the older "23/3" survival/birth form.
    pub fn parse(s: &str) -> Result<Rule, String> {
        let t = s.trim().to_ascii_uppercase();
        let bad = || format!("unsupported rule '{}': expected a life-like rule such as B3/S23", s);
        let digits = |d: &str| -> Result<u16, String> {
            let mut m = 0u16;
            for c in d.chars() {
                match c.to_digit(10) {
                    Some(k) if k <= 8 => m |= 1 << k,
                    _ => return Err(bad()),
                }
            }
            Ok(m)
        };
        let (a, b) = t.split_once('/').ok_or_else(bad)?;
        let rule = if let Some(bd) = a.strip_prefix('B') {
            Rule { birth: digits(bd)?, survive: digits(b.strip_prefix('S').ok_or_else(bad)?)? }
        } else if let Some(sd) = a.strip_prefix('S') {
            Rule { survive: digits(sd)?, birth: digits(b.strip_prefix('B').ok_or_else(bad)?)? }
        } else {
            Rule { survive: digits(a)?, birth: digits(b)? }
        };
        if rule.birth & 1 != 0 {
            // B0 turns empty space on, which breaks the "empty stays empty"
            // assumption the infinite universe relies on.
            return Err(format!("rule '{}' has B0 (births in empty space), which is not supported", s));
        }
        Ok(rule)
    }

    pub fn name(&self) -> String {
        let d = |m: u16| (0..9).filter(|k| m >> k & 1 == 1).map(|k| k.to_string()).collect::<String>();
        format!("B{}/S{}", d(self.birth), d(self.survive))
    }
}

/// Multiplicative hasher for maps keyed by node id (std's SipHash is overkill).
#[derive(Default)]
pub struct IdHasher(u64);

impl Hasher for IdHasher {
    fn finish(&self) -> u64 {
        self.0
    }
    fn write(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.0 = (self.0 ^ b as u64).wrapping_mul(0x100000001b3);
        }
    }
    fn write_u32(&mut self, v: u32) {
        self.0 = (v as u64 ^ self.0).wrapping_mul(0x9E3779B97F4A7C15).rotate_left(23);
    }
}

type IdMap<V> = HashMap<NodeId, V, BuildHasherDefault<IdHasher>>;

/// Inclusive bounding box of the live cells.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Bounds {
    pub x0: i128,
    pub y0: i128,
    pub x1: i128,
    pub y1: i128,
}

impl Bounds {
    pub fn width(&self) -> u128 {
        (self.x1 - self.x0) as u128 + 1
    }
    pub fn height(&self) -> u128 {
        (self.y1 - self.y0) as u128 + 1
    }
}

pub struct Universe {
    nodes: Vec<Node>,
    /// Open-addressing hash table of node ids (0 = empty slot).
    table: Vec<u32>,
    /// Interior nodes currently in use.
    live: usize,
    free_head: u32,
    /// Canonical all-dead node for each level.
    empties: Vec<NodeId>,
    rule: Rule,
    /// The cached results are valid for jumps of 2^step_log2 generations.
    step_log2: u32,
    /// Nodes that a computation in progress still needs; GC roots.
    stack: Vec<NodeId>,
    root: NodeId,
    generation: BigUint,
    /// Extra GC roots chosen by the caller (e.g. the pattern to reset to).
    saved: Vec<NodeId>,
    gc_limit: usize,
    pub gc_count: u64,
    /// Total nodes ever created, a measure of work done.
    pub created: u64,
    pop_small: IdMap<u128>,
    pop_big: IdMap<BigUint>,
    bounds_memo: IdMap<Option<[u128; 4]>>,
}

impl Universe {
    pub fn new(rule: Rule) -> Universe {
        let leaf = Node { nw: 0, ne: 0, sw: 0, se: 0, result: NONE, level: 0, mark: false };
        let mut u = Universe {
            nodes: vec![leaf, leaf],
            table: vec![0; 1 << 16],
            live: 0,
            free_head: NONE,
            empties: vec![0],
            rule,
            step_log2: 0,
            stack: Vec::new(),
            root: 0,
            generation: BigUint::zero(),
            saved: Vec::new(),
            gc_limit: 4_000_000,
            gc_count: 0,
            created: 0,
            pop_small: IdMap::default(),
            pop_big: IdMap::default(),
            bounds_memo: IdMap::default(),
        };
        u.root = u.empty(3);
        u
    }

    // ----------------------------------------------------------------- nodes

    #[inline]
    pub fn level(&self, n: NodeId) -> u8 {
        self.nodes[n as usize].level
    }

    /// Children in the order nw, ne, sw, se.
    #[inline]
    pub fn children(&self, n: NodeId) -> [NodeId; 4] {
        let node = &self.nodes[n as usize];
        [node.nw, node.ne, node.sw, node.se]
    }

    #[inline]
    fn hash(nw: u32, ne: u32, sw: u32, se: u32) -> usize {
        let a = (nw as u64) | ((ne as u64) << 32);
        let b = (sw as u64) | ((se as u64) << 32);
        let h = (a.wrapping_mul(0x9E3779B97F4A7C15) ^ b.rotate_left(29)).wrapping_mul(0xC2B2AE3D27D4EB4F);
        (h ^ (h >> 29)) as usize
    }

    /// The canonical node with these four children, created if new.
    pub fn join(&mut self, nw: NodeId, ne: NodeId, sw: NodeId, se: NodeId) -> NodeId {
        let mask = self.table.len() - 1;
        let mut slot = Self::hash(nw, ne, sw, se) & mask;
        loop {
            let id = self.table[slot];
            if id == 0 {
                break;
            }
            let n = &self.nodes[id as usize];
            if n.nw == nw && n.ne == ne && n.sw == sw && n.se == se {
                return id;
            }
            slot = (slot + 1) & mask;
        }
        let node = Node { nw, ne, sw, se, result: NONE, level: self.nodes[nw as usize].level + 1, mark: false };
        let id = if self.free_head != NONE {
            let id = self.free_head;
            self.free_head = self.nodes[id as usize].nw;
            self.nodes[id as usize] = node;
            id
        } else {
            assert!(self.nodes.len() < NONE as usize, "node arena is full (2^32 nodes)");
            self.nodes.push(node);
            (self.nodes.len() - 1) as u32
        };
        self.table[slot] = id;
        self.live += 1;
        self.created += 1;
        if self.live * 2 > self.table.len() {
            let size = self.table.len() * 2;
            self.rebuild_table(size);
        }
        id
    }

    fn rebuild_table(&mut self, size: usize) {
        self.table.clear();
        self.table.resize(size, 0);
        let mask = size - 1;
        for id in 2..self.nodes.len() {
            let n = &self.nodes[id];
            if n.level == FREE {
                continue;
            }
            let mut slot = Self::hash(n.nw, n.ne, n.sw, n.se) & mask;
            while self.table[slot] != 0 {
                slot = (slot + 1) & mask;
            }
            self.table[slot] = id as u32;
        }
    }

    /// The all-dead node of a given level.
    pub fn empty(&mut self, level: u8) -> NodeId {
        while self.empties.len() <= level as usize {
            let e = *self.empties.last().unwrap();
            let n = self.join(e, e, e, e);
            self.empties.push(n);
        }
        self.empties[level as usize]
    }

    pub fn is_empty_node(&mut self, n: NodeId) -> bool {
        let level = self.level(n);
        n == self.empty(level)
    }

    // ------------------------------------------------------------ evolution

    /// One generation for the centre 2x2 of a 4x4 node.
    fn base_case(&mut self, n: NodeId) -> NodeId {
        let [a, b, c, d] = self.children(n);
        let (a, b, c, d) = (self.children(a), self.children(b), self.children(c), self.children(d));
        // 4x4 grid, row-major.
        let g = [
            a[0], a[1], b[0], b[1], //
            a[2], a[3], b[2], b[3], //
            c[0], c[1], d[0], d[1], //
            c[2], c[3], d[2], d[3],
        ];
        let rule = self.rule;
        let next = |x: usize, y: usize| -> u32 {
            let mut count = 0;
            for dy in 0..3 {
                for dx in 0..3 {
                    if dx != 1 || dy != 1 {
                        count += g[(y + dy - 1) * 4 + (x + dx - 1)];
                    }
                }
            }
            let mask = if g[y * 4 + x] == 1 { rule.survive } else { rule.birth };
            (mask >> count & 1) as u32
        };
        let (p, q, r, s) = (next(1, 1), next(2, 1), next(1, 2), next(2, 2));
        self.join(p, q, r, s)
    }

    /// The centre half of `n`, advanced by min(2^step_log2, 2^(level-2))
    /// generations.  `n` must be reachable from a GC root.
    fn result(&mut self, n: NodeId) -> NodeId {
        let cached = self.nodes[n as usize].result;
        if cached != NONE {
            return cached;
        }
        let level = self.nodes[n as usize].level;
        if level == 2 {
            let r = self.base_case(n);
            self.nodes[n as usize].result = r;
            return r;
        }
        // The only place a collection can start.  Everything this call chain
        // still needs is on `stack`, so nothing in use is freed.
        if self.live > self.gc_limit {
            self.gc();
        }
        let [a, b, c, d] = self.children(n);
        let (ca, cb, cc, cd) = (self.children(a), self.children(b), self.children(c), self.children(d));
        // Nine overlapping squares of half the size, in a 3x3 arrangement.
        let subs = [
            a,
            self.join(ca[1], cb[0], ca[3], cb[2]),
            b,
            self.join(ca[2], ca[3], cc[0], cc[1]),
            self.join(ca[3], cb[2], cc[1], cd[0]),
            self.join(cb[2], cb[3], cd[0], cd[1]),
            c,
            self.join(cc[1], cd[0], cc[3], cd[2]),
            d,
        ];
        let base = self.stack.len();
        self.stack.extend_from_slice(&subs);
        let mut r = [0u32; 9];
        for i in 0..9 {
            r[i] = self.result(subs[i]);
            self.stack.push(r[i]);
        }
        let quads = [[0, 1, 3, 4], [1, 2, 4, 5], [3, 4, 6, 7], [4, 5, 7, 8]];
        let mut out = [0u32; 4];
        if self.step_log2 >= level as u32 - 2 {
            // Full speed: the nine results are 2^(level-3) generations on.
            // Regroup them into four squares and take the same jump again.
            for (k, q) in quads.iter().enumerate() {
                let sq = self.join(r[q[0]], r[q[1]], r[q[2]], r[q[3]]);
                self.stack.push(sq);
                out[k] = self.result(sq);
                self.stack.push(out[k]);
            }
        } else {
            // The requested jump is shorter than this node's natural one and
            // the nine results already made it; just cut out the centre.
            for (k, q) in quads.iter().enumerate() {
                let (se, sw) = (self.nodes[r[q[0]] as usize].se, self.nodes[r[q[1]] as usize].sw);
                let (ne, nw) = (self.nodes[r[q[2]] as usize].ne, self.nodes[r[q[3]] as usize].nw);
                out[k] = self.join(se, sw, ne, nw);
            }
        }
        let res = self.join(out[0], out[1], out[2], out[3]);
        self.stack.truncate(base);
        self.nodes[n as usize].result = res;
        res
    }

    /// A node one level up with `n` in its centre and empty space around.
    fn expand(&mut self, n: NodeId) -> NodeId {
        let level = self.level(n);
        let e = self.empty(level - 1);
        let [a, b, c, d] = self.children(n);
        let nw = self.join(e, e, e, a);
        let ne = self.join(e, e, b, e);
        let sw = self.join(e, c, e, e);
        let se = self.join(d, e, e, e);
        self.join(nw, ne, sw, se)
    }

    /// True if all live cells are inside the centre half of `n`.
    fn fits_centre(&mut self, n: NodeId) -> bool {
        let e = self.empty(self.level(n) - 2);
        let [a, b, c, d] = self.children(n);
        let (ca, cb, cc, cd) = (self.children(a), self.children(b), self.children(c), self.children(d));
        ca[0] == e && ca[1] == e && ca[2] == e
            && cb[0] == e && cb[1] == e && cb[3] == e
            && cc[0] == e && cc[2] == e && cc[3] == e
            && cd[1] == e && cd[2] == e && cd[3] == e
    }

    pub fn step_log2(&self) -> u32 {
        self.step_log2
    }

    /// Choose the jump size, 2^j generations per `step`.
    pub fn set_step_log2(&mut self, j: u32) -> Result<(), String> {
        if j > MAX_STEP_LOG2 {
            return Err(format!("step 2^{} is too large (limit 2^{})", j, MAX_STEP_LOG2));
        }
        if j != self.step_log2 {
            // A node of level n caches a jump of min(2^j, 2^(n-2)).  Nodes
            // small enough to run at full speed under both the old and new
            // step keep their cache; the rest must forget it.
            let keep_below = self.step_log2.min(j) + 2;
            for n in self.nodes.iter_mut().skip(2) {
                if n.level != FREE && n.level as u32 > keep_below {
                    n.result = NONE;
                }
            }
            self.step_log2 = j;
        }
        Ok(())
    }

    /// Advance by 2^step_log2 generations.
    pub fn step(&mut self) -> Result<(), String> {
        let j = self.step_log2;
        // Nothing can travel faster than one cell per generation, so if the
        // pattern sits in the centre half of a root at least 2^(j+2) wide it
        // is still inside the root after 2^j generations.
        let mut root = self.root;
        while (self.level(root) as u32) < j + 2 || !self.fits_centre(root) {
            if self.level(root) >= MAX_LEVEL - 1 {
                return Err(format!(
                    "the pattern has outgrown the 2^{} x 2^{} universe this program addresses",
                    MAX_LEVEL, MAX_LEVEL
                ));
            }
            root = self.expand(root);
        }
        self.root = root;
        let padded = self.expand(root);
        self.stack.push(padded);
        let next = self.result(padded);
        self.stack.pop();
        self.root = next;
        self.generation.add_assign(&BigUint::pow2(j));
        Ok(())
    }

    /// Advance by exactly `gens` generations: one jump per set bit.
    pub fn advance(&mut self, gens: &BigUint) -> Result<(), String> {
        if gens.bits() > MAX_STEP_LOG2 + 1 {
            return Err(format!("cannot advance more than 2^{} generations in one call", MAX_STEP_LOG2 + 1));
        }
        let before = self.step_log2;
        // Small jumps first: each change of step only discards the caches of
        // nodes above the previous step's level.
        for i in 0..gens.bits() {
            if gens.bit(i) {
                self.set_step_log2(i)?;
                self.step()?;
            }
        }
        self.set_step_log2(before)
    }

    pub fn generation(&self) -> &BigUint {
        &self.generation
    }

    pub fn root(&self) -> NodeId {
        self.root
    }

    pub fn rule(&self) -> Rule {
        self.rule
    }

    // --------------------------------------------------- garbage collection

    /// Keep `n` alive across collections (used for "reset to start").
    pub fn save(&mut self, n: NodeId) {
        self.saved.push(n);
    }

    /// Replace the universe contents with a previously saved root.
    pub fn restore(&mut self, n: NodeId, generation: BigUint) {
        self.root = n;
        self.generation = generation;
    }

    /// Ask for a collection once more than `nodes` nodes are in use.
    pub fn set_gc_limit(&mut self, nodes: usize) {
        self.gc_limit = nodes.max(1 << 12);
    }

    /// Free every node not reachable from the root, the saved roots or a
    /// computation in progress.  Node ids are stable (nothing moves), which
    /// is what lets this run in the middle of a recursive step.
    pub fn gc(&mut self) {
        let mut work: Vec<NodeId> = Vec::new();
        work.push(self.root);
        work.extend_from_slice(&self.saved);
        work.extend_from_slice(&self.stack);
        work.extend_from_slice(&self.empties);
        while let Some(id) = work.pop() {
            let n = &mut self.nodes[id as usize];
            if id < 2 || n.mark {
                continue;
            }
            n.mark = true;
            work.extend_from_slice(&[n.nw, n.ne, n.sw, n.se]);
        }
        // Sweep.  Cached results are not roots: that cache is exactly the
        // memory we are trying to get back.
        for id in 2..self.nodes.len() {
            let n = self.nodes[id];
            if n.level == FREE || n.mark {
                continue;
            }
            self.nodes[id] = Node { nw: self.free_head, ne: 0, sw: 0, se: 0, result: NONE, level: FREE, mark: false };
            self.free_head = id as u32;
            self.live -= 1;
        }
        for id in 2..self.nodes.len() {
            if !self.nodes[id].mark {
                continue;
            }
            self.nodes[id].mark = false;
            let r = self.nodes[id].result;
            if r != NONE && r >= 2 && self.nodes[r as usize].level == FREE {
                self.nodes[id].result = NONE;
            }
        }
        // A cached result may also point at a slot that was freed and is
        // about to be reused, so the check above must happen before any new
        // node is created; it does, since nothing is allocated in between.
        let size = self.table.len();
        self.rebuild_table(size);
        // These are keyed by node id, and ids are about to be recycled.
        self.pop_small.clear();
        self.pop_big.clear();
        self.bounds_memo.clear();
        self.gc_count += 1;
        // If most of the nodes survived, the pattern really is this big:
        // raise the limit rather than collect over and over.
        if self.live > self.gc_limit / 2 {
            self.gc_limit = self.live * 2;
        }
    }

    /// Forget every cached result (kept for tests and benchmarking).
    pub fn clear_cache(&mut self) {
        for n in self.nodes.iter_mut().skip(2) {
            n.result = NONE;
        }
    }

    pub fn node_count(&self) -> usize {
        self.live
    }

    /// Bytes held by the node arena and hash table.
    pub fn memory_bytes(&self) -> usize {
        self.nodes.capacity() * std::mem::size_of::<Node>() + self.table.capacity() * 4
    }

    // ------------------------------------------------------------- queries

    fn pop_u128(&mut self, n: NodeId) -> u128 {
        if n < 2 {
            return n as u128;
        }
        if let Some(&p) = self.pop_small.get(&n) {
            return p;
        }
        let [a, b, c, d] = self.children(n);
        let p = self.pop_u128(a) + self.pop_u128(b) + self.pop_u128(c) + self.pop_u128(d);
        self.pop_small.insert(n, p);
        p
    }

    /// Exact number of live cells in a node.
    pub fn population_of(&mut self, n: NodeId) -> BigUint {
        // Up to level 63 a count is at most 2^126 and fits a u128.
        if self.level(n) <= 63 {
            return BigUint::from_u128(self.pop_u128(n));
        }
        if let Some(p) = self.pop_big.get(&n) {
            return p.clone();
        }
        let mut total = BigUint::zero();
        for child in self.children(n) {
            total.add_assign(&self.population_of(child));
        }
        self.pop_big.insert(n, total.clone());
        total
    }

    pub fn population(&mut self) -> BigUint {
        self.population_of(self.root)
    }

    /// Population as a float, for drawing densities.
    pub fn population_f64(&mut self, n: NodeId) -> f64 {
        if self.level(n) <= 63 {
            self.pop_u128(n) as f64
        } else {
            self.population_of(n).to_f64()
        }
    }

    /// Extent of the live cells inside a node as offsets from its top-left
    /// corner: [min x, min y, max x, max y].
    fn node_bounds(&mut self, n: NodeId) -> Option<[u128; 4]> {
        if n < 2 {
            return if n == 1 { Some([0, 0, 0, 0]) } else { None };
        }
        if let Some(b) = self.bounds_memo.get(&n) {
            return *b;
        }
        let half = 1u128 << (self.level(n) - 1);
        let kids = self.children(n);
        let mut acc: Option<[u128; 4]> = None;
        for (i, &k) in kids.iter().enumerate() {
            if let Some(b) = self.node_bounds(k) {
                let (ox, oy) = (if i & 1 == 1 { half } else { 0 }, if i & 2 == 2 { half } else { 0 });
                let b = [b[0] + ox, b[1] + oy, b[2] + ox, b[3] + oy];
                acc = Some(match acc {
                    None => b,
                    Some(a) => [a[0].min(b[0]), a[1].min(b[1]), a[2].max(b[2]), a[3].max(b[3])],
                });
            }
        }
        self.bounds_memo.insert(n, acc);
        acc
    }

    /// Bounding box of all live cells, or None if the universe is empty.
    pub fn bounds(&mut self) -> Option<Bounds> {
        let root = self.root;
        let origin = self.origin();
        self.node_bounds(root).map(|b| Bounds {
            x0: origin + b[0] as i128,
            y0: origin + b[1] as i128,
            x1: origin + b[2] as i128,
            y1: origin + b[3] as i128,
        })
    }

    /// Coordinate of the root's top-left corner (same on both axes).
    pub fn origin(&self) -> i128 {
        -(1i128 << (self.level(self.root) - 1))
    }

    pub fn root_level(&self) -> u8 {
        self.level(self.root)
    }

    // -------------------------------------------------------- cells in/out

    /// Replace the contents with the given live cells at generation 0.
    pub fn set_cells(&mut self, cells: &[(i64, i64)]) {
        let mut cells = cells.to_vec();
        let mut level = 3u8;
        let reach = cells.iter().map(|&(x, y)| x.max(-x - 1).max(y.max(-y - 1))).max().unwrap_or(0);
        while (1i64 << (level - 1)) <= reach {
            level += 1;
        }
        let half = 1i64 << (level - 1);
        self.root = self.build(&mut cells, level, -half, -half);
        self.generation = BigUint::zero();
    }

    fn build(&mut self, cells: &mut [(i64, i64)], level: u8, x0: i64, y0: i64) -> NodeId {
        if cells.is_empty() {
            return self.empty(level);
        }
        if level == 0 {
            return 1;
        }
        let half = 1i64 << (level - 1);
        // Split into top/bottom, then each into left/right.
        let split = |s: &mut [(i64, i64)], pred: &dyn Fn(&(i64, i64)) -> bool| -> usize {
            let mut i = 0;
            for j in 0..s.len() {
                if pred(&s[j]) {
                    s.swap(i, j);
                    i += 1;
                }
            }
            i
        };
        let top = split(cells, &|c| c.1 < y0 + half);
        let (north, south) = cells.split_at_mut(top);
        let nl = split(north, &|c| c.0 < x0 + half);
        let sl = split(south, &|c| c.0 < x0 + half);
        let (n_w, n_e) = north.split_at_mut(nl);
        let (s_w, s_e) = south.split_at_mut(sl);
        let nw = self.build(n_w, level - 1, x0, y0);
        let ne = self.build(n_e, level - 1, x0 + half, y0);
        let sw = self.build(s_w, level - 1, x0, y0 + half);
        let se = self.build(s_e, level - 1, x0 + half, y0 + half);
        self.join(nw, ne, sw, se)
    }

    /// Live cells inside the inclusive rectangle, in row-major order.  Stops
    /// with an error once more than `limit` cells are found.
    pub fn cells_in(&mut self, x0: i128, y0: i128, x1: i128, y1: i128, limit: usize) -> Result<Vec<(i128, i128)>, String> {
        let mut out = Vec::new();
        let (root, origin) = (self.root, self.origin());
        self.collect(root, origin, origin, (x0, y0, x1, y1), limit, &mut out)?;
        out.sort_by_key(|&(x, y)| (y, x));
        Ok(out)
    }

    fn collect(
        &mut self,
        n: NodeId,
        x: i128,
        y: i128,
        rect: (i128, i128, i128, i128),
        limit: usize,
        out: &mut Vec<(i128, i128)>,
    ) -> Result<(), String> {
        let level = self.level(n);
        let size = 1i128 << level;
        if n == self.empty(level) || x > rect.2 || y > rect.3 || x + size <= rect.0 || y + size <= rect.1 {
            return Ok(());
        }
        if level == 0 {
            if out.len() >= limit {
                return Err(format!("more than {} live cells in the requested region", limit));
            }
            out.push((x, y));
            return Ok(());
        }
        let half = size / 2;
        let [a, b, c, d] = self.children(n);
        self.collect(a, x, y, rect, limit, out)?;
        self.collect(b, x + half, y, rect, limit, out)?;
        self.collect(c, x, y + half, rect, limit, out)?;
        self.collect(d, x + half, y + half, rect, limit, out)
    }

    /// All live cells (errors if there are more than `limit`).
    pub fn cells(&mut self, limit: usize) -> Result<Vec<(i128, i128)>, String> {
        match self.bounds() {
            None => Ok(Vec::new()),
            Some(b) => self.cells_in(b.x0, b.y0, b.x1, b.y1, limit),
        }
    }
}
