//! Tests of the PNG writer: checksums against published values, the inflate
//! decoder against streams made by zlib itself, and round trips of our own
//! compressor through that decoder.

use erosion::png;

/// zlib.compress output for "hello hello hello hello, erosion!" using fixed
/// Huffman codes (made with Python's zlib, strategy Z_FIXED).
const ZLIB_FIXED: [u8; 26] = [
    120, 1, 203, 72, 205, 201, 201, 87, 200, 64, 39, 117, 20, 82, 139, 242, 139, 51, 243, 243, 20,
    1, 208, 210, 12, 29,
];

/// zlib.compress(level 9) of 300 pseudo-random bytes drawn from "abcdefgh"
/// and spaces: a dynamic-Huffman block written by the reference library.
const ZLIB_DYNAMIC: [u8; 151] = [
    120, 218, 29, 143, 201, 17, 0, 48, 8, 2, 91, 161, 53, 20, 143, 254, 43, 8, 241, 229, 8, 186,
    104, 34, 42, 118, 23, 163, 88, 206, 128, 216, 130, 16, 77, 18, 224, 64, 95, 147, 39, 212, 114,
    45, 75, 136, 4, 42, 208, 0, 220, 169, 10, 6, 128, 43, 152, 144, 95, 70, 199, 222, 220, 244,
    218, 96, 225, 102, 51, 33, 10, 31, 218, 232, 61, 245, 3, 243, 75, 92, 111, 26, 177, 61, 205,
    99, 120, 85, 223, 203, 64, 17, 17, 31, 36, 7, 103, 87, 100, 150, 45, 19, 106, 61, 184, 193,
    154, 30, 155, 117, 12, 138, 147, 68, 238, 197, 58, 17, 62, 238, 162, 156, 49, 68, 165, 88, 17,
    190, 60, 199, 13, 255, 143, 216, 188, 115, 212, 161, 219, 218, 192, 248, 53, 182, 11, 83, 15,
    124, 159, 89, 178,
];

#[test]
fn checksums_match_published_values() {
    assert_eq!(png::crc32(b"123456789"), 0xCBF4_3926);
    assert_eq!(png::crc32(b""), 0);
    assert_eq!(png::adler32(b"Wikipedia"), 0x11E6_0398);
    assert_eq!(png::adler32(b""), 1);
}

#[test]
fn inflate_reads_streams_written_by_real_zlib() {
    let out = png::zlib_decompress(&ZLIB_FIXED).expect("fixed-Huffman stream");
    assert_eq!(out, b"hello hello hello hello, erosion!");
    // zlib_decompress checks the Adler-32 of what it decoded against the
    // one zlib stored, so a wrong decode cannot pass.
    let out = png::zlib_decompress(&ZLIB_DYNAMIC).expect("dynamic-Huffman stream");
    assert_eq!(out.len(), 300);
    assert_eq!(&out[..8], &[99, 32, 98, 101, 98, 104, 104, 104]);
    assert!(out.iter().all(|&b| b == b' ' || (b'a'..=b'h').contains(&b)));
    // A stored block, written by hand: final, type 0, LEN 3, NLEN !3.
    let stored = [0x01, 0x03, 0x00, 0xFC, 0xFF, b'a', b'b', b'c'];
    assert_eq!(png::inflate(&stored).unwrap().0, b"abc");
}

#[test]
fn inflate_rejects_corrupt_streams() {
    let mut bad = ZLIB_FIXED;
    bad[25] ^= 1; // break the checksum
    assert!(png::zlib_decompress(&bad).is_err());
    assert!(png::zlib_decompress(&ZLIB_DYNAMIC[..60]).is_err(), "truncated");
    assert!(png::zlib_decompress(&[0, 0, 0, 0, 0, 0]).is_err(), "bad header");
    let stored_bad = [0x01, 0x03, 0x00, 0x00, 0x00, b'a', b'b', b'c'];
    assert!(png::inflate(&stored_bad).is_err(), "LEN/NLEN mismatch");
}

/// Small deterministic generator for test data.
fn lcg(state: &mut u32) -> u8 {
    *state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
    (*state >> 24) as u8
}

#[test]
fn deflate_round_trips_awkward_inputs() {
    let mut s = 1u32;
    let random: Vec<u8> = (0..70_000).map(|_| lcg(&mut s)).collect();
    let text: Vec<u8> = b"the river runs down to the sea; ".iter().cycle().take(90_000).cloned().collect();
    let skewed: Vec<u8> = (0..50_000).map(|_| if lcg(&mut s) < 250 { 0 } else { lcg(&mut s) }).collect();
    let big: Vec<u8> = (0..700_000u32).map(|i| ((i / 7) ^ (i >> 9)) as u8).collect(); // spans several pieces
    let cases: Vec<(&str, Vec<u8>)> = vec![
        ("empty", vec![]),
        ("one byte", vec![42]),
        ("two bytes", vec![1, 2]),
        ("zeros", vec![0; 100_000]),
        ("run of 258s", vec![7; 258 * 3 + 1]),
        ("random", random),
        ("text", text),
        ("skewed", skewed),
        ("big", big),
    ];
    for (name, data) in &cases {
        let z1 = png::zlib_compress(data, 1);
        let z4 = png::zlib_compress(data, 4);
        assert!(z1 == z4, "{name}: output depends on thread count");
        let back = png::zlib_decompress(&z1).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert!(&back == data, "{name}: round trip changed the data");
    }
    // It really compresses: repetitive input shrinks a lot, and random input
    // does not blow up.
    assert!(png::zlib_compress(&cases[3].1, 2).len() < 2_000);
    assert!(png::zlib_compress(&cases[6].1, 2).len() < 3_000);
    assert!(png::zlib_compress(&cases[5].1, 2).len() < 71_500);
}

#[test]
fn png_structure_and_pixels_survive_a_round_trip() {
    let (w, h) = (317usize, 203usize); // odd sizes, more than one band of rows
    let mut s = 9u32;
    let mut rgb = vec![0u8; w * h * 3];
    for y in 0..h {
        for x in 0..w {
            let o = (y * w + x) * 3;
            // Smooth gradients (exercise the filters) plus a noisy stripe.
            rgb[o] = (x * 255 / w) as u8;
            rgb[o + 1] = (y * 255 / h) as u8;
            rgb[o + 2] = if y % 17 == 0 { lcg(&mut s) } else { ((x + y) / 3) as u8 };
        }
    }
    let file = png::encode_rgb(w, h, &rgb, 3);
    assert!(file == png::encode_rgb(w, h, &rgb, 1), "PNG bytes depend on thread count");

    // Walk the chunks by hand: signature, IHDR first, IEND last, CRCs right.
    assert_eq!(&file[..8], &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
    let mut pos = 8;
    let mut kinds: Vec<String> = Vec::new();
    while pos < file.len() {
        let len = u32::from_be_bytes([file[pos], file[pos + 1], file[pos + 2], file[pos + 3]]) as usize;
        let kind = &file[pos + 4..pos + 8];
        let crc = u32::from_be_bytes([
            file[pos + 8 + len],
            file[pos + 9 + len],
            file[pos + 10 + len],
            file[pos + 11 + len],
        ]);
        assert_eq!(crc, png::crc32(&file[pos + 4..pos + 8 + len]), "bad CRC");
        if kind == b"IHDR" {
            assert_eq!(len, 13);
            let d = &file[pos + 8..pos + 21];
            assert_eq!(u32::from_be_bytes([d[0], d[1], d[2], d[3]]) as usize, w);
            assert_eq!(u32::from_be_bytes([d[4], d[5], d[6], d[7]]) as usize, h);
            assert_eq!(&d[8..], &[8, 2, 0, 0, 0]);
        }
        kinds.push(String::from_utf8_lossy(kind).into_owned());
        pos += 12 + len;
    }
    assert_eq!(pos, file.len(), "no trailing bytes");
    assert_eq!(kinds, ["IHDR", "IDAT", "IEND"]);
    assert!(file.len() < rgb.len() / 2, "gradients should compress well");

    let (dw, dh, px) = png::decode(&file).expect("decode");
    assert_eq!((dw, dh), (w, h));
    assert!(px == rgb, "decoded pixels differ from the source");

    // Flip one bit in the image data: the chunk CRC must catch it.
    let mut broken = file.clone();
    let mid = broken.len() / 2;
    broken[mid] ^= 0x10;
    assert!(png::decode(&broken).is_err());
}
