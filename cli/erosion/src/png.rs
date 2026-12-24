//! PNG writer and reader, from scratch: CRC-32, Adler-32, PNG row filters,
//! and a real DEFLATE compressor (LZ77 with hash chains + dynamic Huffman
//! codes). The reader (full inflate: stored, fixed and dynamic blocks) exists
//! so the tests can prove that what we write decodes to the same pixels.
//!
//! Compression is parallel in the same way `pigz` is: the image is cut into
//! bands of rows, each band is filtered and deflated independently and ends
//! on a byte boundary, and the pieces are concatenated. Band size depends
//! only on the image width, so the file is byte-identical for any thread
//! count.

use crate::util::par_map;
use std::sync::OnceLock;

// ---------------------------------------------------------------- checksums

fn crc_table() -> &'static [u32; 256] {
    static T: OnceLock<[u32; 256]> = OnceLock::new();
    T.get_or_init(|| {
        let mut t = [0u32; 256];
        for (n, e) in t.iter_mut().enumerate() {
            let mut c = n as u32;
            for _ in 0..8 {
                c = if c & 1 != 0 { 0xEDB8_8320 ^ (c >> 1) } else { c >> 1 };
            }
            *e = c;
        }
        t
    })
}

pub fn crc32(data: &[u8]) -> u32 {
    let t = crc_table();
    let mut c = 0xFFFF_FFFFu32;
    for &b in data {
        c = t[((c ^ b as u32) & 0xFF) as usize] ^ (c >> 8);
    }
    !c
}

const ADLER_MOD: u32 = 65521;

/// Adler-32 as its two halves (a, b), so bands can be combined.
fn adler_parts(data: &[u8]) -> (u32, u32) {
    let (mut a, mut b) = (1u32, 0u32);
    for chunk in data.chunks(5552) {
        for &v in chunk {
            a += v as u32;
            b += a;
        }
        a %= ADLER_MOD;
        b %= ADLER_MOD;
    }
    (a, b)
}

pub fn adler32(data: &[u8]) -> u32 {
    let (a, b) = adler_parts(data);
    (b << 16) | a
}

/// Checksum of the concatenation, from the checksums of two pieces.
fn adler_combine(x: (u32, u32), y: (u32, u32), len_y: usize) -> (u32, u32) {
    let l = (len_y % ADLER_MOD as usize) as u64;
    let m = ADLER_MOD as u64;
    let a = (x.0 as u64 + y.0 as u64 + m - 1) % m;
    let b = (x.1 as u64 + y.1 as u64 + l * ((x.0 as u64 + m - 1) % m)) % m;
    (a as u32, b as u32)
}

// ------------------------------------------------------------------ deflate

const LEN_BASE: [u16; 29] = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
    163, 195, 227, 258,
];
const LEN_EXTRA: [u8; 29] =
    [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE: [u16; 30] = [
    1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537,
    2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA: [u8; 30] = [
    0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13,
    13,
];
const CLEN_ORDER: [usize; 19] = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

struct BitWriter {
    out: Vec<u8>,
    acc: u64,
    n: u32,
}

impl BitWriter {
    fn new() -> BitWriter {
        BitWriter { out: Vec::new(), acc: 0, n: 0 }
    }
    /// DEFLATE packs bits starting at the least significant bit of each byte.
    #[inline]
    fn put(&mut self, v: u32, bits: u32) {
        self.acc |= (v as u64) << self.n;
        self.n += bits;
        while self.n >= 8 {
            self.out.push(self.acc as u8);
            self.acc >>= 8;
            self.n -= 8;
        }
    }
    fn align(&mut self) {
        if self.n > 0 {
            self.out.push(self.acc as u8);
            self.acc = 0;
            self.n = 0;
        }
    }
}

/// Huffman code lengths for the given frequencies, none longer than `limit`.
/// Lengths come from the classic two-smallest merge; if the tree is too deep
/// the frequencies are flattened (halved, rounding up) and it is rebuilt.
/// That is slightly sub-optimal next to package-merge but always valid.
fn huff_lengths(freq: &[u32], limit: u8) -> Vec<u8> {
    use std::cmp::Reverse;
    use std::collections::BinaryHeap;
    let mut f: Vec<u64> = freq.iter().map(|&x| x as u64).collect();
    // A decoder needs at least two codes to form a complete tree.
    let mut used = f.iter().filter(|&&x| x > 0).count();
    let mut i = 0;
    while used < 2 {
        if f[i] == 0 {
            f[i] = 1;
            used += 1;
        }
        i += 1;
    }
    loop {
        let n = f.len();
        let mut parent: Vec<u32> = vec![0; n];
        let mut heap: BinaryHeap<Reverse<(u64, u32)>> = BinaryHeap::new();
        for (s, &x) in f.iter().enumerate() {
            if x > 0 {
                heap.push(Reverse((x, s as u32)));
            }
        }
        while heap.len() > 1 {
            let Reverse((fa, a)) = heap.pop().unwrap();
            let Reverse((fb, b)) = heap.pop().unwrap();
            let id = parent.len() as u32;
            parent.push(0);
            parent[a as usize] = id;
            parent[b as usize] = id;
            heap.push(Reverse((fa + fb, id)));
        }
        // Internal nodes were created after their children, so walking the
        // array backwards sees every parent before its children.
        let total = parent.len();
        let mut depth = vec![0u8; total];
        let mut too_deep = false;
        for i in (0..total - 1).rev() {
            if i < n && f[i] == 0 {
                continue;
            }
            let d = depth[parent[i] as usize] as u32 + 1;
            if d > limit as u32 {
                too_deep = true;
                break;
            }
            depth[i] = d as u8;
        }
        if !too_deep {
            depth.truncate(n);
            return depth;
        }
        for x in f.iter_mut() {
            if *x > 0 {
                *x = (*x + 1) / 2;
            }
        }
    }
}

/// Canonical Huffman codes for a set of lengths, bit-reversed ready to be
/// written LSB-first.
fn canonical(lengths: &[u8]) -> Vec<u16> {
    let mut count = [0u16; 16];
    for &l in lengths {
        count[l as usize] += 1;
    }
    count[0] = 0;
    let mut next = [0u16; 16];
    let mut code = 0u16;
    for b in 1..16 {
        code = (code + count[b - 1]) << 1;
        next[b] = code;
    }
    lengths
        .iter()
        .map(|&l| {
            if l == 0 {
                return 0;
            }
            let c = next[l as usize];
            next[l as usize] += 1;
            c.reverse_bits() >> (16 - l)
        })
        .collect()
}

#[inline]
fn len_symbol(len: usize) -> usize {
    let mut s = 28;
    while LEN_BASE[s] as usize > len {
        s -= 1;
    }
    s
}

#[inline]
fn dist_symbol(dist: usize) -> usize {
    let mut s = 29;
    while DIST_BASE[s] as usize > dist {
        s -= 1;
    }
    s
}

/// Tokens: a literal is the byte value; a match has bit 31 set and holds
/// (length << 16 | distance - 1).
fn write_block(bw: &mut BitWriter, tokens: &[u32]) {
    let mut lf = [0u32; 286];
    let mut df = [0u32; 30];
    lf[256] = 1;
    for &t in tokens {
        if t & 0x8000_0000 == 0 {
            lf[t as usize] += 1;
        } else {
            lf[257 + len_symbol(((t >> 16) & 0x1FF) as usize)] += 1;
            df[dist_symbol((t & 0xFFFF) as usize + 1)] += 1;
        }
    }
    let ll = huff_lengths(&lf, 15);
    let dl = huff_lengths(&df, 15);
    let lc = canonical(&ll);
    let dc = canonical(&dl);
    let hlit = (257..=286).rev().find(|&n| ll[n - 1] != 0).unwrap_or(257);
    let hdist = (1..=30).rev().find(|&n| dl[n - 1] != 0).unwrap_or(1);

    // The two length tables are themselves run-length coded (symbols 16-18)
    // and then Huffman coded with a third, tiny code.
    let mut all: Vec<u8> = ll[..hlit].to_vec();
    all.extend_from_slice(&dl[..hdist]);
    let mut rle: Vec<(u8, u8)> = Vec::new(); // (symbol, extra value)
    let mut i = 0;
    while i < all.len() {
        let v = all[i];
        let mut run = 1;
        while i + run < all.len() && all[i + run] == v {
            run += 1;
        }
        i += run;
        if v == 0 {
            while run >= 11 {
                let r = run.min(138);
                rle.push((18, (r - 11) as u8));
                run -= r;
            }
            if run >= 3 {
                rle.push((17, (run - 3) as u8));
                run = 0;
            }
        } else {
            rle.push((v, 0));
            run -= 1;
            while run >= 3 {
                let r = run.min(6);
                rle.push((16, (r - 3) as u8));
                run -= r;
            }
        }
        for _ in 0..run {
            rle.push((v, 0));
        }
    }
    let mut cf = [0u32; 19];
    for &(s, _) in &rle {
        cf[s as usize] += 1;
    }
    let cl = huff_lengths(&cf, 7);
    let cc = canonical(&cl);
    let hclen = (4..=19).rev().find(|&n| cl[CLEN_ORDER[n - 1]] != 0).unwrap_or(4);

    bw.put(0, 1); // not the final block; the stream is closed separately
    bw.put(2, 2); // dynamic Huffman
    bw.put(hlit as u32 - 257, 5);
    bw.put(hdist as u32 - 1, 5);
    bw.put(hclen as u32 - 4, 4);
    for &o in CLEN_ORDER.iter().take(hclen) {
        bw.put(cl[o] as u32, 3);
    }
    for &(s, e) in &rle {
        bw.put(cc[s as usize] as u32, cl[s as usize] as u32);
        match s {
            16 => bw.put(e as u32, 2),
            17 => bw.put(e as u32, 3),
            18 => bw.put(e as u32, 7),
            _ => {}
        }
    }
    for &t in tokens {
        if t & 0x8000_0000 == 0 {
            bw.put(lc[t as usize] as u32, ll[t as usize] as u32);
        } else {
            let len = ((t >> 16) & 0x1FF) as usize;
            let dist = (t & 0xFFFF) as usize + 1;
            let ls = len_symbol(len);
            bw.put(lc[257 + ls] as u32, ll[257 + ls] as u32);
            bw.put((len - LEN_BASE[ls] as usize) as u32, LEN_EXTRA[ls] as u32);
            let ds = dist_symbol(dist);
            bw.put(dc[ds] as u32, dl[ds] as u32);
            bw.put((dist - DIST_BASE[ds] as usize) as u32, DIST_EXTRA[ds] as u32);
        }
    }
    bw.put(lc[256] as u32, ll[256] as u32);
}

/// Compress one independent piece of data into complete, non-final DEFLATE
/// blocks ending on a byte boundary (an empty stored block, the same trick
/// as zlib's "sync flush"), so pieces can simply be concatenated.
fn deflate_piece(data: &[u8]) -> Vec<u8> {
    const HASH_BITS: u32 = 15;
    const WINDOW: usize = 32768;
    const CHAIN: usize = 24;
    let n = data.len();
    let mut head = vec![u32::MAX; 1 << HASH_BITS];
    let mut prev = vec![u32::MAX; n];
    let mut tokens: Vec<u32> = Vec::with_capacity(n / 2 + 16);
    let hash = |i: usize| -> usize {
        let v = (data[i] as u32) | ((data[i + 1] as u32) << 8) | ((data[i + 2] as u32) << 16);
        (v.wrapping_mul(0x9E37_79B1) >> (32 - HASH_BITS)) as usize
    };
    let mut i = 0;
    while i < n {
        let (mut best_len, mut best_dist) = (0usize, 0usize);
        if i + 3 <= n {
            let hsh = hash(i);
            let mut cand = head[hsh];
            let max = (n - i).min(258);
            let mut chain = 0;
            while cand != u32::MAX && chain < CHAIN {
                let c = cand as usize;
                if i - c > WINDOW {
                    break;
                }
                if data[c + best_len.min(max - 1)] == data[i + best_len.min(max - 1)] {
                    let mut l = 0;
                    while l < max && data[c + l] == data[i + l] {
                        l += 1;
                    }
                    if l > best_len {
                        best_len = l;
                        best_dist = i - c;
                        if l == max {
                            break;
                        }
                    }
                }
                cand = prev[c];
                chain += 1;
            }
            prev[i] = head[hsh];
            head[hsh] = i as u32;
        }
        if best_len >= 3 {
            tokens.push(0x8000_0000 | ((best_len as u32) << 16) | (best_dist as u32 - 1));
            for j in i + 1..i + best_len {
                if j + 3 <= n {
                    let hsh = hash(j);
                    prev[j] = head[hsh];
                    head[hsh] = j as u32;
                }
            }
            i += best_len;
        } else {
            tokens.push(data[i] as u32);
            i += 1;
        }
    }
    let mut bw = BitWriter::new();
    for block in tokens.chunks(1 << 15) {
        write_block(&mut bw, block);
    }
    bw.put(0, 3); // empty stored block, not final
    bw.align();
    bw.out.extend_from_slice(&[0, 0, 0xFF, 0xFF]);
    bw.out
}

/// zlib-wrap (header, deflate stream, Adler-32) pieces compressed in parallel.
fn zlib_parallel(pieces: Vec<(Vec<u8>, (u32, u32), usize)>) -> Vec<u8> {
    let mut out = vec![0x78, 0xDA];
    let mut ad = (1u32, 0u32);
    for (bytes, a, len) in pieces {
        out.extend_from_slice(&bytes);
        ad = adler_combine(ad, a, len);
    }
    out.extend_from_slice(&[0x03, 0x00]); // final, empty fixed-Huffman block
    out.extend_from_slice(&((ad.1 << 16) | ad.0).to_be_bytes());
    out
}

/// Compress arbitrary bytes to a zlib stream (used by tests and small data).
pub fn zlib_compress(data: &[u8], threads: usize) -> Vec<u8> {
    let chunks: Vec<&[u8]> = data.chunks(1 << 18).collect();
    let pieces = par_map(chunks.len(), threads, |i| {
        (deflate_piece(chunks[i]), adler_parts(chunks[i]), chunks[i].len())
    });
    zlib_parallel(pieces)
}

// ---------------------------------------------------------------- PNG write

#[inline]
fn paeth(a: u8, b: u8, c: u8) -> u8 {
    let (ia, ib, ic) = (a as i32, b as i32, c as i32);
    let p = ia + ib - ic;
    let (pa, pb, pc) = ((p - ia).abs(), (p - ib).abs(), (p - ic).abs());
    if pa <= pb && pa <= pc {
        a
    } else if pb <= pc {
        b
    } else {
        c
    }
}

/// Filter one row with every PNG filter type and keep the one whose output
/// has the smallest sum of absolute values (the usual heuristic: small
/// residuals compress well).
fn filter_row(cur: &[u8], prev: Option<&[u8]>, bpp: usize, out: &mut Vec<u8>) {
    let n = cur.len();
    let mut best: Vec<u8> = Vec::new();
    let mut best_cost = u64::MAX;
    let mut best_type = 0u8;
    let mut tmp = vec![0u8; n];
    for ft in 0..5u8 {
        for i in 0..n {
            let a = if i >= bpp { cur[i - bpp] } else { 0 };
            let b = prev.map_or(0, |p| p[i]);
            let c = if i >= bpp { prev.map_or(0, |p| p[i - bpp]) } else { 0 };
            let pred = match ft {
                0 => 0,
                1 => a,
                2 => b,
                3 => ((a as u16 + b as u16) / 2) as u8,
                _ => paeth(a, b, c),
            };
            tmp[i] = cur[i].wrapping_sub(pred);
        }
        let cost: u64 = tmp.iter().map(|&v| (v as i8).unsigned_abs() as u64).sum();
        if cost < best_cost {
            best_cost = cost;
            best_type = ft;
            std::mem::swap(&mut best, &mut tmp);
            if tmp.len() != n {
                tmp = vec![0u8; n];
            }
        }
    }
    out.push(best_type);
    out.extend_from_slice(&best);
}

fn chunk(out: &mut Vec<u8>, kind: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    let start = out.len();
    out.extend_from_slice(kind);
    out.extend_from_slice(data);
    let c = crc32(&out[start..]);
    out.extend_from_slice(&c.to_be_bytes());
}

/// Encode 8-bit RGB pixels as a PNG file.
pub fn encode_rgb(w: usize, h: usize, rgb: &[u8], threads: usize) -> Vec<u8> {
    assert_eq!(rgb.len(), w * h * 3);
    let stride = w * 3;
    let rows_per_band = ((1usize << 18) / (stride + 1)).max(1);
    let bands = h.div_ceil(rows_per_band);
    let pieces = par_map(bands, threads, |b| {
        let y0 = b * rows_per_band;
        let y1 = (y0 + rows_per_band).min(h);
        let mut filtered: Vec<u8> = Vec::with_capacity((y1 - y0) * (stride + 1));
        for y in y0..y1 {
            let cur = &rgb[y * stride..(y + 1) * stride];
            let prev = if y > 0 { Some(&rgb[(y - 1) * stride..y * stride]) } else { None };
            filter_row(cur, prev, 3, &mut filtered);
        }
        (deflate_piece(&filtered), adler_parts(&filtered), filtered.len())
    });
    let z = zlib_parallel(pieces);

    let mut out = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    let mut ihdr = Vec::new();
    ihdr.extend_from_slice(&(w as u32).to_be_bytes());
    ihdr.extend_from_slice(&(h as u32).to_be_bytes());
    ihdr.extend_from_slice(&[8, 2, 0, 0, 0]); // 8-bit, truecolour, no interlace
    chunk(&mut out, b"IHDR", &ihdr);
    chunk(&mut out, b"IDAT", &z);
    chunk(&mut out, b"IEND", &[]);
    out
}

// --------------------------------------------------------------- PNG / zlib read

struct BitReader<'a> {
    d: &'a [u8],
    pos: usize,
    acc: u32,
    n: u32,
}

impl<'a> BitReader<'a> {
    fn bits(&mut self, need: u32) -> Result<u32, String> {
        while self.n < need {
            let b = *self.d.get(self.pos).ok_or("deflate: out of input")?;
            self.pos += 1;
            self.acc |= (b as u32) << self.n;
            self.n += 8;
        }
        let v = self.acc & ((1u32 << need) - 1);
        self.acc >>= need;
        self.n -= need;
        Ok(if need == 0 { 0 } else { v })
    }
}

struct Huff {
    count: [u16; 16],
    symbol: Vec<u16>,
}

fn build_huff(lengths: &[u8]) -> Result<Huff, String> {
    let mut count = [0u16; 16];
    for &l in lengths {
        count[l as usize] += 1;
    }
    count[0] = 0;
    // Reject over-subscribed codes (more codes than the bit lengths allow).
    let mut left = 1i32;
    for c in count.iter().skip(1) {
        left = (left << 1) - *c as i32;
        if left < 0 {
            return Err("deflate: over-subscribed Huffman code".into());
        }
    }
    let mut offs = [0u16; 16];
    for l in 1..15 {
        offs[l + 1] = offs[l] + count[l];
    }
    let mut symbol = vec![0u16; lengths.len()];
    for (s, &l) in lengths.iter().enumerate() {
        if l != 0 {
            symbol[offs[l as usize] as usize] = s as u16;
            offs[l as usize] += 1;
        }
    }
    Ok(Huff { count, symbol })
}

fn decode_sym(br: &mut BitReader, h: &Huff) -> Result<u16, String> {
    let (mut code, mut first, mut index) = (0i32, 0i32, 0i32);
    for len in 1..16 {
        code |= br.bits(1)? as i32;
        let count = h.count[len] as i32;
        if code - count < first {
            return Ok(h.symbol[(index + (code - first)) as usize]);
        }
        index += count;
        first += count;
        first <<= 1;
        code <<= 1;
    }
    Err("deflate: invalid Huffman code".into())
}

/// Decode a raw DEFLATE stream (RFC 1951): all three block types.
pub fn inflate(data: &[u8]) -> Result<(Vec<u8>, usize), String> {
    let mut br = BitReader { d: data, pos: 0, acc: 0, n: 0 };
    let mut out: Vec<u8> = Vec::new();
    loop {
        let last = br.bits(1)?;
        let kind = br.bits(2)?;
        match kind {
            0 => {
                br.acc = 0;
                br.n = 0;
                if br.pos + 4 > data.len() {
                    return Err("deflate: truncated stored block".into());
                }
                let len = data[br.pos] as usize | (data[br.pos + 1] as usize) << 8;
                let nlen = data[br.pos + 2] as usize | (data[br.pos + 3] as usize) << 8;
                if len != (!nlen & 0xFFFF) {
                    return Err("deflate: stored length check failed".into());
                }
                br.pos += 4;
                if br.pos + len > data.len() {
                    return Err("deflate: truncated stored data".into());
                }
                out.extend_from_slice(&data[br.pos..br.pos + len]);
                br.pos += len;
            }
            1 | 2 => {
                let (lh, dh) = if kind == 1 {
                    let mut l = [8u8; 288];
                    l[144..256].fill(9);
                    l[256..280].fill(7);
                    (build_huff(&l)?, build_huff(&[5u8; 30])?)
                } else {
                    let hlit = br.bits(5)? as usize + 257;
                    let hdist = br.bits(5)? as usize + 1;
                    let hclen = br.bits(4)? as usize + 4;
                    let mut cl = [0u8; 19];
                    for &o in CLEN_ORDER.iter().take(hclen) {
                        cl[o] = br.bits(3)? as u8;
                    }
                    let ch = build_huff(&cl)?;
                    let mut lens: Vec<u8> = Vec::with_capacity(hlit + hdist);
                    while lens.len() < hlit + hdist {
                        let s = decode_sym(&mut br, &ch)?;
                        match s {
                            0..=15 => lens.push(s as u8),
                            16 => {
                                let p = *lens.last().ok_or("deflate: repeat with no previous")?;
                                let r = 3 + br.bits(2)?;
                                lens.extend(std::iter::repeat(p).take(r as usize));
                            }
                            17 => {
                                let r = 3 + br.bits(3)?;
                                lens.extend(std::iter::repeat(0).take(r as usize));
                            }
                            _ => {
                                let r = 11 + br.bits(7)?;
                                lens.extend(std::iter::repeat(0).take(r as usize));
                            }
                        }
                    }
                    if lens.len() != hlit + hdist {
                        return Err("deflate: code lengths overrun".into());
                    }
                    (build_huff(&lens[..hlit])?, build_huff(&lens[hlit..])?)
                };
                loop {
                    let s = decode_sym(&mut br, &lh)? as usize;
                    if s < 256 {
                        out.push(s as u8);
                    } else if s == 256 {
                        break;
                    } else {
                        let ls = s - 257;
                        if ls >= 29 {
                            return Err("deflate: bad length symbol".into());
                        }
                        let len = LEN_BASE[ls] as usize + br.bits(LEN_EXTRA[ls] as u32)? as usize;
                        let ds = decode_sym(&mut br, &dh)? as usize;
                        if ds >= 30 {
                            return Err("deflate: bad distance symbol".into());
                        }
                        let dist =
                            DIST_BASE[ds] as usize + br.bits(DIST_EXTRA[ds] as u32)? as usize;
                        if dist > out.len() {
                            return Err("deflate: distance too far back".into());
                        }
                        let start = out.len() - dist;
                        for k in 0..len {
                            out.push(out[start + k]);
                        }
                    }
                }
            }
            _ => return Err("deflate: reserved block type".into()),
        }
        if last == 1 {
            break;
        }
    }
    Ok((out, br.pos))
}

/// Decode a zlib stream (RFC 1950) and verify its Adler-32.
pub fn zlib_decompress(z: &[u8]) -> Result<Vec<u8>, String> {
    if z.len() < 6 || z[0] & 0x0F != 8 || (((z[0] as u16) << 8) | z[1] as u16) % 31 != 0 {
        return Err("zlib: bad header".into());
    }
    let (out, used) = inflate(&z[2..])?;
    let tail = &z[2 + used..];
    if tail.len() < 4 {
        return Err("zlib: missing checksum".into());
    }
    let want = u32::from_be_bytes([tail[0], tail[1], tail[2], tail[3]]);
    if want != adler32(&out) {
        return Err("zlib: Adler-32 mismatch".into());
    }
    Ok(out)
}

/// Decode an 8-bit RGB PNG: checks the signature, every chunk CRC, the zlib
/// checksum, and undoes the row filters. Returns (width, height, pixels).
pub fn decode(png: &[u8]) -> Result<(usize, usize, Vec<u8>), String> {
    if png.len() < 8 || png[..8] != [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A] {
        return Err("png: bad signature".into());
    }
    let mut pos = 8;
    let (mut w, mut h) = (0usize, 0usize);
    let mut idat: Vec<u8> = Vec::new();
    let mut seen_end = false;
    while pos + 12 <= png.len() {
        let len = u32::from_be_bytes([png[pos], png[pos + 1], png[pos + 2], png[pos + 3]]) as usize;
        if pos + 12 + len > png.len() {
            return Err("png: truncated chunk".into());
        }
        let kind = &png[pos + 4..pos + 8];
        let data = &png[pos + 8..pos + 8 + len];
        let crc = u32::from_be_bytes([
            png[pos + 8 + len],
            png[pos + 9 + len],
            png[pos + 10 + len],
            png[pos + 11 + len],
        ]);
        if crc != crc32(&png[pos + 4..pos + 8 + len]) {
            return Err(format!("png: CRC mismatch in {}", String::from_utf8_lossy(kind)));
        }
        match kind {
            b"IHDR" => {
                if len != 13 || data[8..13] != [8, 2, 0, 0, 0] {
                    return Err("png: only 8-bit RGB, non-interlaced is supported".into());
                }
                w = u32::from_be_bytes([data[0], data[1], data[2], data[3]]) as usize;
                h = u32::from_be_bytes([data[4], data[5], data[6], data[7]]) as usize;
            }
            b"IDAT" => idat.extend_from_slice(data),
            b"IEND" => seen_end = true,
            _ => {}
        }
        pos += 12 + len;
    }
    if !seen_end || w == 0 || h == 0 {
        return Err("png: missing IHDR or IEND".into());
    }
    let raw = zlib_decompress(&idat)?;
    let stride = w * 3;
    if raw.len() != h * (stride + 1) {
        return Err("png: wrong amount of pixel data".into());
    }
    let mut out = vec![0u8; h * stride];
    for y in 0..h {
        let ft = raw[y * (stride + 1)];
        let src = &raw[y * (stride + 1) + 1..(y + 1) * (stride + 1)];
        for i in 0..stride {
            let a = if i >= 3 { out[y * stride + i - 3] } else { 0 };
            let b = if y > 0 { out[(y - 1) * stride + i] } else { 0 };
            let c = if i >= 3 && y > 0 { out[(y - 1) * stride + i - 3] } else { 0 };
            let pred = match ft {
                0 => 0,
                1 => a,
                2 => b,
                3 => ((a as u16 + b as u16) / 2) as u8,
                4 => paeth(a, b, c),
                _ => return Err("png: unknown filter type".into()),
            };
            out[y * stride + i] = src[i].wrapping_add(pred);
        }
    }
    Ok((w, h, out))
}
