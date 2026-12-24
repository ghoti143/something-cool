//! Tests of everything around the engine: big integers, RLE, PNG, drawing.

use hashlife::bigint::BigUint;
use hashlife::hashlife::{Rule, Universe};
use hashlife::render::{raster, View};
use hashlife::view::{compose_picture, ColourMode, Glyphs};
use hashlife::{patterns, png, rle};

fn big(s: &str) -> BigUint {
    BigUint::parse(s).unwrap()
}

#[test]
fn bigint_arithmetic_agrees_with_u128() {
    let mut rng = patterns::Rng(42);
    for _ in 0..2000 {
        let a = (rng.next() as u128) << (rng.next() % 60) | rng.next() as u128;
        let b = (rng.next() as u128) >> (rng.next() % 64);
        let (ba, bb) = (BigUint::from_u128(a), BigUint::from_u128(b));
        assert_eq!(ba.add(&bb).to_u128(), Some(a + b));
        assert_eq!(ba.mul(&BigUint::from_u64(b as u64)).to_u128(), a.checked_mul(b as u64 as u128));
        assert_eq!(ba.checked_sub(&bb).and_then(|v| v.to_u128()), a.checked_sub(b));
        assert_eq!(ba.cmp(&bb), a.cmp(&b));
        assert_eq!(ba.to_string(), a.to_string());
        assert_eq!(big(&a.to_string()), ba);
        let d = (rng.next() as u32).max(1);
        let (q, r) = ba.divrem_small(d);
        assert_eq!((q.to_u128().unwrap(), r as u128), (a / d as u128, a % d as u128));
        let s = (rng.next() % 40) as u32;
        assert_eq!(bb.shl(s).shr(s), bb);
        assert_eq!(ba.shr(s).to_u128(), Some(a >> s));
        assert_eq!(ba.bits(), 128 - a.leading_zeros());
    }
}

#[test]
fn bigint_handles_numbers_far_beyond_128_bits() {
    // 2^200, digit for digit.
    assert_eq!(BigUint::pow2(200).to_string(), "1606938044258990275541962092341162602522202993782792835301376");
    assert_eq!(big("2^200"), BigUint::pow2(200));
    assert_eq!(big("10^40").to_string(), format!("1{}", "0".repeat(40)));
    assert_eq!(big("3*10^12"), big("3000000000000"));
    assert_eq!(big("1e15"), big("1_000_000_000_000_000"));
    assert_eq!(big("1,234,567").to_string(), "1234567");
    // (10^30 + 1)^2 = 10^60 + 2*10^30 + 1
    let x = big("10^30").add(&BigUint::one());
    assert_eq!(x.mul(&x), big("10^60").add(&big("2*10^30")).add(&BigUint::one()));
    assert_eq!(x.mul(&x).checked_sub(&big("10^60")).unwrap(), big("2*10^30").add(&BigUint::one()));
    assert!(BigUint::one().checked_sub(&x).is_none());
    assert_eq!(BigUint::pow2(200).shr(199).to_u128(), Some(2));
    assert!(BigUint::pow2(200).bit(200) && !BigUint::pow2(200).bit(199));
    assert_eq!(BigUint::pow2(200).to_u128(), None);
    assert_eq!(BigUint::zero().to_string(), "0");
    assert_eq!(big("1234567").grouped(), "1,234,567");
    assert_eq!(big("10^20").approx(), "1.0000e20");
    assert!((BigUint::pow2(200).to_f64() - 2f64.powi(200)).abs() < 1e45);
    for bad in ["", "abc", "-5", "1.5", "2^", "10^9999999"] {
        assert!(BigUint::parse(bad).is_err(), "{:?} should be rejected", bad);
    }
}

#[test]
fn rle_parses_the_format_as_published() {
    let p = rle::parse("#N Glider\n#C a comment\nx = 3, y = 3, rule = B3/S23\nbob$2bo$3o!\n").unwrap();
    assert_eq!(p.cells, vec![(1, 0), (2, 1), (0, 2), (1, 2), (2, 2)]);
    assert_eq!(p.rule, Rule::LIFE);
    assert!(p.comments.iter().any(|c| c == "a comment"));
    // Runs may be split across lines, rows may be skipped with a count, and
    // text after '!' is ignored.
    let q = rle::parse("x = 4, y = 5, rule = b36/s23\n2o\n2b$\n3$o!\nthis is ignored").unwrap();
    assert_eq!(q.cells, vec![(0, 0), (1, 0), (0, 4)]);
    assert_eq!(q.rule.name(), "B36/S23");
    // Headerless data is accepted.
    assert_eq!(rle::parse("3o!").unwrap().cells.len(), 3);
    assert!(rle::parse("3o$2b").is_err(), "missing '!'");
    assert!(rle::parse("x = 1, y = 1\n3o?!").is_err(), "bad character");
    assert!(rle::parse("x = 1, y = 1, rule = B0/S\no!").is_err(), "unsupported rule");
}

#[test]
fn rle_round_trips() {
    let mut cases: Vec<rle::Pattern> = patterns::BUILTINS.iter().map(|b| rle::parse(b.rle).unwrap()).collect();
    for seed in 0..6 {
        cases.push(patterns::soup(10 + seed as i64 * 37, 90 - seed as i64 * 11, 5 + seed as u32 * 15, seed));
    }
    cases.push(patterns::guns(5));
    cases.push(rle::Pattern::new(vec![]));
    cases.push(rle::Pattern::new(vec![(1000, 0), (0, 2000)]));
    for original in cases {
        let text = rle::write(&original);
        assert!(text.lines().all(|l| l.len() <= 80 || l.starts_with('#')), "long line in RLE output");
        let back = rle::parse(&text).unwrap();
        // write() moves the bounding box to (0,0); compare in that frame.
        let x0 = original.cells.iter().map(|c| c.0).min().unwrap_or(0);
        let y0 = original.cells.iter().map(|c| c.1).min().unwrap_or(0);
        let mut want: Vec<_> = original.cells.iter().map(|&(x, y)| (x - x0, y - y0)).collect();
        want.sort_by_key(|&(x, y)| (y, x));
        assert_eq!(back.cells, want);
        assert_eq!(back.rule, original.rule);
        // Writing what we read gives the same text: a fixed point.
        assert_eq!(rle::write(&back), text);
    }
}

#[test]
fn universe_cells_round_trip_through_the_quadtree() {
    let p = patterns::soup(100, 60, 30, 11);
    let mut u = Universe::new(Rule::LIFE);
    let start = p.centred();
    u.set_cells(&start);
    let mut got: Vec<(i64, i64)> = u.cells(1_000_000).unwrap().iter().map(|&(x, y)| (x as i64, y as i64)).collect();
    let mut want = start.clone();
    got.sort();
    want.sort();
    assert_eq!(got, want);
    assert_eq!(u.population().to_u128().unwrap() as usize, want.len());
    let b = u.bounds().unwrap();
    assert_eq!(b.x0 as i64, want.iter().map(|c| c.0).min().unwrap());
    assert_eq!(b.y1 as i64, want.iter().map(|c| c.1).max().unwrap());
    // A window returns only the cells inside it.
    let inside = u.cells_in(-10, -5, 10, 5, 1_000_000).unwrap();
    assert_eq!(inside.len(), want.iter().filter(|c| c.0.abs() <= 10 && c.1.abs() <= 5).count());
    assert!(u.cells(3).is_err(), "limit is enforced");
}

/// Minimal DEFLATE decoder for the two block types our encoder could emit
/// (stored and fixed Huffman), written separately from the encoder.
fn inflate(data: &[u8]) -> Vec<u8> {
    const LEN_BASE: [usize; 29] = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
    const LEN_EXTRA: [u32; 29] = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
    let mut pos = 0usize; // bit position
    let bit = |n: u32, pos: &mut usize| -> u32 {
        let mut v = 0;
        for i in 0..n {
            v |= ((data[*pos / 8] >> (*pos % 8)) as u32 & 1) << i;
            *pos += 1;
        }
        v
    };
    let mut out = Vec::new();
    loop {
        let last = bit(1, &mut pos);
        assert_eq!(bit(2, &mut pos), 1, "expected a fixed-Huffman block");
        loop {
            // Huffman codes are sent most significant bit first.
            let mut code = 0;
            for _ in 0..7 {
                code = code << 1 | bit(1, &mut pos);
            }
            let sym = if code <= 0x17 {
                256 + code
            } else {
                code = code << 1 | bit(1, &mut pos);
                if (0x30..=0xBF).contains(&code) {
                    code - 0x30
                } else if (0xC0..=0xC7).contains(&code) {
                    280 + code - 0xC0
                } else {
                    code = code << 1 | bit(1, &mut pos);
                    144 + code - 0x190
                }
            };
            if sym < 256 {
                out.push(sym as u8);
            } else if sym == 256 {
                break;
            } else {
                let lc = (sym - 257) as usize;
                let len = LEN_BASE[lc] + bit(LEN_EXTRA[lc], &mut pos) as usize;
                let mut dc = 0;
                for _ in 0..5 {
                    dc = dc << 1 | bit(1, &mut pos);
                }
                // Distance codes 0-3 are 1-4; after that each pair of codes
                // shares a number of extra bits.
                let dist = if dc < 4 {
                    (dc + 1) as usize
                } else {
                    let extra = dc / 2 - 1;
                    (((2 + (dc & 1)) << extra) + 1 + bit(extra, &mut pos)) as usize
                };
                for _ in 0..len {
                    out.push(out[out.len() - dist]);
                }
            }
        }
        if last == 1 {
            return out;
        }
    }
}

#[test]
fn deflate_output_inflates_back_to_the_input() {
    let mut rng = patterns::Rng(5);
    let mut cases: Vec<Vec<u8>> = vec![vec![], vec![7], vec![0; 100_000], (0..=255u8).cycle().take(70_000).collect()];
    // Random data with long repeats at long distances.
    let noise: Vec<u8> = (0..40_000).map(|_| rng.next() as u8).collect();
    let mut mixed = noise.clone();
    mixed.extend_from_slice(&noise[1000..35_000]);
    mixed.extend(std::iter::repeat(200u8).take(1000));
    cases.push(noise);
    cases.push(mixed);
    cases.push((0..50_000).map(|i| if rng.next() % 50 == 0 { (i % 7) as u8 } else { 0 }).collect());
    for data in cases {
        let packed = png::deflate(&data);
        assert_eq!(inflate(&packed), data);
    }
}

#[test]
fn checksums_match_published_values() {
    assert_eq!(png::crc32(b"123456789"), 0xCBF43926);
    assert_eq!(png::crc32(b"IEND"), 0xAE426082);
    assert_eq!(png::adler32(b"Wikipedia"), 0x11E60398);
    assert_eq!(png::adler32(&[]), 1);
}

#[test]
fn png_file_structure_is_valid() {
    let (w, h) = (37u32, 21u32);
    let rgb: Vec<u8> = (0..w * h * 3).map(|i| (i * 7 % 251) as u8).collect();
    let file = png::encode_rgb(w, h, &rgb);
    assert_eq!(&file[..8], &[0x89, b'P', b'N', b'G', 13, 10, 26, 10]);
    // Walk the chunks, checking lengths and CRCs.
    let mut i = 8;
    let mut kinds = Vec::new();
    let mut idat = Vec::new();
    while i < file.len() {
        let len = u32::from_be_bytes(file[i..i + 4].try_into().unwrap()) as usize;
        let kind = &file[i + 4..i + 8];
        let body = &file[i + 8..i + 8 + len];
        let crc = u32::from_be_bytes(file[i + 8 + len..i + 12 + len].try_into().unwrap());
        assert_eq!(crc, png::crc32(&file[i + 4..i + 8 + len]));
        kinds.push(String::from_utf8_lossy(kind).to_string());
        if kind == b"IHDR" {
            assert_eq!(body, [&w.to_be_bytes()[..], &h.to_be_bytes()[..], &[8, 2, 0, 0, 0]].concat());
        }
        if kind == b"IDAT" {
            idat.extend_from_slice(body);
        }
        i += 12 + len;
    }
    assert_eq!(kinds, ["IHDR", "IDAT", "IEND"]);
    // zlib wrapper: header, deflate stream, Adler-32 of the raw scanlines.
    assert_eq!((idat[0] as u32 * 256 + idat[1] as u32) % 31, 0);
    let raw = inflate(&idat[2..idat.len() - 4]);
    assert_eq!(u32::from_be_bytes(idat[idat.len() - 4..].try_into().unwrap()), png::adler32(&raw));
    assert_eq!(raw.len(), ((w * 3 + 1) * h) as usize);
    for (y, line) in raw.chunks((w * 3 + 1) as usize).enumerate() {
        assert_eq!(line[0], 0, "filter byte");
        assert_eq!(&line[1..], &rgb[y * (w as usize) * 3..(y + 1) * (w as usize) * 3]);
    }
    let ppm = png::encode_ppm(w, h, &rgb);
    assert!(ppm.starts_with(b"P6\n37 21\n255\n") && ppm.ends_with(&rgb));
}

#[test]
fn raster_shows_cells_exactly_and_blocks_by_density() {
    let mut u = Universe::new(Rule::LIFE);
    // A 2x2 block at (0,0) and a single cell at (5,-3).
    u.set_cells(&[(0, 0), (1, 0), (0, 1), (1, 1), (5, -3)]);
    let v = View { cx: 0, cy: 0, zoom: 0 };
    let px = raster(&mut u, v, 16, 16);
    let lit: Vec<(usize, usize)> = (0..256).filter(|&i| px[i] > 0.0).map(|i| (i % 16, i / 16)).collect();
    assert_eq!(lit, vec![(13, 5), (8, 8), (9, 8), (8, 9), (9, 9)]);
    // Zoomed in 4x: every cell becomes a 4x4 square.
    let px = raster(&mut u, View { cx: 0, cy: 0, zoom: -2 }, 64, 64);
    assert_eq!(px.iter().filter(|&&p| p > 0.0).count(), 5 * 16);
    // Zoomed out so each pixel is 4x4 cells: the block's pixel is brighter
    // than the lone cell's, and nothing else is lit.
    let px = raster(&mut u, View { cx: 0, cy: 0, zoom: 2 }, 8, 8);
    let lit: Vec<f32> = px.iter().cloned().filter(|&p| p > 0.0).collect();
    assert_eq!(lit.len(), 2);
    assert!(lit[1] > lit[0], "denser pixel should be brighter: {:?}", lit);
    // Zoomed out far beyond the root: still one visible speck, no panic.
    let px = raster(&mut u, View { cx: 0, cy: 0, zoom: 100 }, 8, 8);
    assert!(px.iter().filter(|&&p| p > 0.0).count() >= 1);
    // View::fit shows everything.
    let b = u.bounds();
    let f = View::fit(b, 8, 8, -3);
    let px = raster(&mut u, f, 8, 8);
    assert!(px.iter().any(|&p| p > 0.0));
}

#[test]
fn terminal_frames_draw_the_right_glyphs() {
    let mut u = Universe::new(Rule::LIFE);
    // Glider with its top-left at (0,0).
    u.set_cells(&[(1, 0), (2, 1), (0, 2), (1, 2), (2, 2)]);
    // 4 columns x 2 rows of braille = 8x8 pixels centred on the view centre,
    // so cell (0,0) is pixel (4,4): row 1, column 2, dot (0,0).
    let text = compose_picture(&mut u, View { cx: 0, cy: 0, zoom: 0 }, 4, 2, Glyphs::Braille, ColourMode::Mono, "\n");
    let rows: Vec<&str> = text.lines().collect();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0], "    ");
    // Left char holds x=0,1 of rows 0-2: dots (1,0), (0,2), (1,2) = 0x08|0x04|0x20.
    // Right char holds x=2: dots (0,1), (0,2) = 0x02|0x04.
    let want: String = [' ', ' ', char::from_u32(0x2800 + 0x2C).unwrap(), char::from_u32(0x2800 + 0x06).unwrap()].iter().collect();
    assert_eq!(rows[1], want);
    // Half blocks: 4 columns x 2 rows = 4x4 pixels, cell (0,0) at pixel (2,2).
    let text = compose_picture(&mut u, View { cx: 0, cy: 0, zoom: 0 }, 4, 2, Glyphs::HalfBlock, ColourMode::Mono, "\n");
    let rows: Vec<&str> = text.lines().collect();
    assert_eq!(rows, vec!["    ", "   ▀"]);
    // Colour output carries 24-bit escapes and resets at the end of each row.
    let text = compose_picture(&mut u, View { cx: 0, cy: 0, zoom: 0 }, 8, 4, Glyphs::HalfBlock, ColourMode::True, "\n");
    assert!(text.contains("\x1b[38;2;") && text.contains("\x1b[48;2;"));
    assert_eq!(text.matches("\x1b[0m\n").count(), 4);
    let text = compose_picture(&mut u, View { cx: 0, cy: 0, zoom: 0 }, 8, 4, Glyphs::Braille, ColourMode::Ansi256, "\n");
    assert!(text.contains("\x1b[38;5;"));
}
