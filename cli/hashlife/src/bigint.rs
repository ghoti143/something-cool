//! A small unsigned big integer.
//!
//! Hashlife makes numbers that do not fit in machine words very quickly: a
//! breeder run to generation 2^100 has a population near 2^200.  Only the
//! handful of operations the program needs are implemented (add, subtract,
//! multiply, shift, divide by a small number, decimal conversion), all on
//! little-endian base-2^32 limbs with no leading zero limbs.

use std::cmp::Ordering;
use std::fmt;

#[derive(Clone, Debug, PartialEq, Eq, Default, Hash)]
pub struct BigUint {
    /// Little-endian limbs; never ends in a zero limb (zero is the empty vec).
    limbs: Vec<u32>,
}

impl BigUint {
    pub fn zero() -> Self {
        BigUint { limbs: Vec::new() }
    }

    pub fn one() -> Self {
        BigUint { limbs: vec![1] }
    }

    pub fn from_u128(mut v: u128) -> Self {
        let mut limbs = Vec::new();
        while v != 0 {
            limbs.push(v as u32);
            v >>= 32;
        }
        BigUint { limbs }
    }

    pub fn from_u64(v: u64) -> Self {
        Self::from_u128(v as u128)
    }

    /// 2^k.
    pub fn pow2(k: u32) -> Self {
        let mut limbs = vec![0u32; (k / 32) as usize];
        limbs.push(1 << (k % 32));
        BigUint { limbs }
    }

    pub fn is_zero(&self) -> bool {
        self.limbs.is_empty()
    }

    fn trim(&mut self) {
        while self.limbs.last() == Some(&0) {
            self.limbs.pop();
        }
    }

    /// Number of significant bits (0 for zero).
    pub fn bits(&self) -> u32 {
        match self.limbs.last() {
            None => 0,
            Some(&top) => (self.limbs.len() as u32) * 32 - top.leading_zeros(),
        }
    }

    pub fn bit(&self, i: u32) -> bool {
        let limb = (i / 32) as usize;
        limb < self.limbs.len() && (self.limbs[limb] >> (i % 32)) & 1 == 1
    }

    /// Value as u128 if it fits.
    pub fn to_u128(&self) -> Option<u128> {
        if self.limbs.len() > 4 {
            return None;
        }
        let mut v = 0u128;
        for (i, &l) in self.limbs.iter().enumerate() {
            v |= (l as u128) << (32 * i);
        }
        Some(v)
    }

    /// Nearest-ish f64 (good to full double precision for display purposes).
    pub fn to_f64(&self) -> f64 {
        let mut v = 0f64;
        for &l in self.limbs.iter().rev() {
            v = v * 4294967296.0 + l as f64;
        }
        v
    }

    pub fn add(&self, other: &BigUint) -> BigUint {
        let (long, short) = if self.limbs.len() >= other.limbs.len() {
            (self, other)
        } else {
            (other, self)
        };
        let mut out = Vec::with_capacity(long.limbs.len() + 1);
        let mut carry = 0u64;
        for i in 0..long.limbs.len() {
            let s = long.limbs[i] as u64 + *short.limbs.get(i).unwrap_or(&0) as u64 + carry;
            out.push(s as u32);
            carry = s >> 32;
        }
        if carry != 0 {
            out.push(carry as u32);
        }
        BigUint { limbs: out }
    }

    pub fn add_assign(&mut self, other: &BigUint) {
        *self = self.add(other);
    }

    /// self - other; None if the result would be negative.
    pub fn checked_sub(&self, other: &BigUint) -> Option<BigUint> {
        if self.cmp(other) == Ordering::Less {
            return None;
        }
        let mut out = Vec::with_capacity(self.limbs.len());
        let mut borrow = 0i64;
        for i in 0..self.limbs.len() {
            let mut d = self.limbs[i] as i64 - *other.limbs.get(i).unwrap_or(&0) as i64 - borrow;
            borrow = 0;
            if d < 0 {
                d += 1 << 32;
                borrow = 1;
            }
            out.push(d as u32);
        }
        let mut r = BigUint { limbs: out };
        r.trim();
        Some(r)
    }

    /// Schoolbook multiplication; operands here are at most a few dozen limbs.
    pub fn mul(&self, other: &BigUint) -> BigUint {
        if self.is_zero() || other.is_zero() {
            return BigUint::zero();
        }
        let mut out = vec![0u32; self.limbs.len() + other.limbs.len()];
        for (i, &a) in self.limbs.iter().enumerate() {
            let mut carry = 0u64;
            for (j, &b) in other.limbs.iter().enumerate() {
                let t = a as u64 * b as u64 + out[i + j] as u64 + carry;
                out[i + j] = t as u32;
                carry = t >> 32;
            }
            out[i + other.limbs.len()] = carry as u32;
        }
        let mut r = BigUint { limbs: out };
        r.trim();
        r
    }

    pub fn mul_small(&self, m: u32) -> BigUint {
        self.mul(&BigUint::from_u64(m as u64))
    }

    pub fn pow(&self, mut e: u32) -> BigUint {
        let mut base = self.clone();
        let mut acc = BigUint::one();
        while e > 0 {
            if e & 1 == 1 {
                acc = acc.mul(&base);
            }
            e >>= 1;
            if e > 0 {
                base = base.mul(&base);
            }
        }
        acc
    }

    pub fn shl(&self, k: u32) -> BigUint {
        if self.is_zero() {
            return BigUint::zero();
        }
        let words = (k / 32) as usize;
        let bits = k % 32;
        let mut out = vec![0u32; words];
        let mut carry = 0u32;
        for &l in &self.limbs {
            if bits == 0 {
                out.push(l);
            } else {
                out.push((l << bits) | carry);
                carry = l >> (32 - bits);
            }
        }
        if carry != 0 {
            out.push(carry);
        }
        BigUint { limbs: out }
    }

    pub fn shr(&self, k: u32) -> BigUint {
        let words = (k / 32) as usize;
        let bits = k % 32;
        if words >= self.limbs.len() {
            return BigUint::zero();
        }
        let src = &self.limbs[words..];
        let mut out = Vec::with_capacity(src.len());
        for i in 0..src.len() {
            let lo = src[i] >> bits;
            let hi = if bits > 0 && i + 1 < src.len() { src[i + 1] << (32 - bits) } else { 0 };
            out.push(lo | hi);
        }
        let mut r = BigUint { limbs: out };
        r.trim();
        r
    }

    /// Divide by a small number, returning (quotient, remainder).
    pub fn divrem_small(&self, d: u32) -> (BigUint, u32) {
        assert!(d != 0, "division by zero");
        let mut out = vec![0u32; self.limbs.len()];
        let mut rem = 0u64;
        for i in (0..self.limbs.len()).rev() {
            let cur = (rem << 32) | self.limbs[i] as u64;
            out[i] = (cur / d as u64) as u32;
            rem = cur % d as u64;
        }
        let mut q = BigUint { limbs: out };
        q.trim();
        (q, rem as u32)
    }

    /// Parse a non-negative count.  Accepts plain decimal with optional `_` or
    /// `,` separators, and the shorthands `2^60`, `10^15`, `3*10^12`, `1e15`.
    pub fn parse(s: &str) -> Result<BigUint, String> {
        let s: String = s.chars().filter(|c| *c != '_' && *c != ',').collect();
        let s = s.trim();
        let bad = || format!("cannot read '{}' as a number (try 1000, 10^15, 2^60 or 1e12)", s);
        if let Some((a, b)) = s.split_once('*') {
            return Ok(BigUint::parse(a)?.mul(&BigUint::parse(b)?));
        }
        if let Some((a, b)) = s.split_once('^') {
            let e: u32 = b.parse().map_err(|_| bad())?;
            if e > 100_000 {
                return Err(format!("exponent in '{}' is too large", s));
            }
            return Ok(BigUint::parse(a)?.pow(e));
        }
        if let Some((a, b)) = s.split_once(|c| c == 'e' || c == 'E') {
            let e: u32 = b.parse().map_err(|_| bad())?;
            if e > 100_000 {
                return Err(format!("exponent in '{}' is too large", s));
            }
            return Ok(BigUint::parse(a)?.mul(&BigUint::from_u64(10).pow(e)));
        }
        if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
            return Err(bad());
        }
        let mut v = BigUint::zero();
        // Nine decimal digits at a time fit in one limb.
        for chunk in s.as_bytes().chunks(9) {
            let part: u32 = std::str::from_utf8(chunk).unwrap().parse().unwrap();
            v = v.mul_small(10u32.pow(chunk.len() as u32)).add(&BigUint::from_u64(part as u64));
        }
        Ok(v)
    }

    /// Decimal digits with thousands separators: 1,234,567.
    pub fn grouped(&self) -> String {
        group_digits(&self.to_string())
    }

    /// Short human form for huge values: "1.2345e37"; exact when small.
    pub fn approx(&self) -> String {
        let s = self.to_string();
        if s.len() <= 15 {
            group_digits(&s)
        } else {
            format!("{}.{}e{}", &s[..1], &s[1..5], s.len() - 1)
        }
    }
}

pub fn group_digits(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + s.len() / 3);
    for (i, c) in s.chars().enumerate() {
        if i > 0 && (s.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    out
}

impl PartialOrd for BigUint {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for BigUint {
    fn cmp(&self, other: &Self) -> Ordering {
        self.limbs
            .len()
            .cmp(&other.limbs.len())
            .then_with(|| self.limbs.iter().rev().cmp(other.limbs.iter().rev()))
    }
}

impl fmt::Display for BigUint {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.is_zero() {
            return write!(f, "0");
        }
        // Peel off nine decimal digits at a time.
        let mut parts = Vec::new();
        let mut cur = self.clone();
        while !cur.is_zero() {
            let (q, r) = cur.divrem_small(1_000_000_000);
            parts.push(r);
            cur = q;
        }
        let mut s = format!("{}", parts.pop().unwrap());
        for p in parts.iter().rev() {
            s.push_str(&format!("{:09}", p));
        }
        write!(f, "{}", s)
    }
}
