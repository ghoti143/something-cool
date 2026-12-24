//! Writing the executable file.
//!
//! An ELF executable needs surprisingly little: a 64-byte file header and
//! one 56-byte "program header" per region of memory the kernel should set
//! up.  Section headers, symbol tables and everything else a linker normally
//! adds are optional, so they are simply not written.
//!
//! ```text
//! file offset   contents
//! 0x00          ELF header                  64 bytes
//! 0x40          program header: code        56 bytes   LOAD, read + execute
//! 0x78          program header: memory      56 bytes   LOAD, read + write (only if needed)
//! ...           program header: stack       56 bytes   GNU_STACK: stack is not executable
//! then          machine code
//! then          string literals
//! ```
//!
//! The first LOAD maps the whole file (headers included) at 0x400000; the
//! entry point is an address inside it.  The second LOAD has a file size of
//! zero and a memory size of however much zero-filled memory the program
//! wants: that is where globals, the output buffer and the heap live.

/// Where the file is mapped.
pub const BASE: u64 = 0x40_0000;

pub const EHDR_SIZE: usize = 64;
pub const PHDR_SIZE: usize = 56;

const PT_LOAD: u32 = 1;
const PT_GNU_STACK: u32 = 0x6474_E551;
const PF_X: u32 = 1;
const PF_W: u32 = 2;
const PF_R: u32 = 4;

/// Size of the headers that precede the code.
pub fn header_size(bss_size: u64) -> usize {
    EHDR_SIZE + PHDR_SIZE * if bss_size > 0 { 3 } else { 2 }
}

fn phdr(out: &mut Vec<u8>, kind: u32, flags: u32, vaddr: u64, filesz: u64, memsz: u64, align: u64) {
    out.extend_from_slice(&kind.to_le_bytes()); // p_type
    out.extend_from_slice(&flags.to_le_bytes()); // p_flags
    out.extend_from_slice(&0u64.to_le_bytes()); // p_offset: from the start of the file
    out.extend_from_slice(&vaddr.to_le_bytes()); // p_vaddr
    out.extend_from_slice(&vaddr.to_le_bytes()); // p_paddr (unused on Linux)
    out.extend_from_slice(&filesz.to_le_bytes()); // p_filesz
    out.extend_from_slice(&memsz.to_le_bytes()); // p_memsz
    out.extend_from_slice(&align.to_le_bytes()); // p_align
}

/// Assemble the final file.  `image` is code followed by data; `entry` is the
/// offset of the first instruction inside `image`; `bss_addr`/`bss_size`
/// describe the zero-filled memory.
pub fn write(image: &[u8], entry: u32, bss_addr: u64, bss_size: u64) -> Vec<u8> {
    let hdr = header_size(bss_size);
    let phnum: u16 = if bss_size > 0 { 3 } else { 2 };
    let total = (hdr + image.len()) as u64;
    let mut out = Vec::with_capacity(total as usize);

    // ----- ELF header -----
    out.extend_from_slice(&[0x7F, b'E', b'L', b'F']); // magic
    out.push(2); // EI_CLASS: 64-bit
    out.push(1); // EI_DATA: little-endian
    out.push(1); // EI_VERSION
    out.push(0); // EI_OSABI: System V
    out.extend_from_slice(&[0; 8]); // padding
    out.extend_from_slice(&2u16.to_le_bytes()); // e_type: ET_EXEC, fixed addresses
    out.extend_from_slice(&0x3Eu16.to_le_bytes()); // e_machine: x86-64
    out.extend_from_slice(&1u32.to_le_bytes()); // e_version
    out.extend_from_slice(&(BASE + hdr as u64 + entry as u64).to_le_bytes()); // e_entry
    out.extend_from_slice(&(EHDR_SIZE as u64).to_le_bytes()); // e_phoff: right after this header
    out.extend_from_slice(&0u64.to_le_bytes()); // e_shoff: no section headers
    out.extend_from_slice(&0u32.to_le_bytes()); // e_flags
    out.extend_from_slice(&(EHDR_SIZE as u16).to_le_bytes()); // e_ehsize
    out.extend_from_slice(&(PHDR_SIZE as u16).to_le_bytes()); // e_phentsize
    out.extend_from_slice(&phnum.to_le_bytes()); // e_phnum
    out.extend_from_slice(&64u16.to_le_bytes()); // e_shentsize
    out.extend_from_slice(&0u16.to_le_bytes()); // e_shnum
    out.extend_from_slice(&0u16.to_le_bytes()); // e_shstrndx
    debug_assert_eq!(out.len(), EHDR_SIZE);

    // ----- program headers -----
    phdr(&mut out, PT_LOAD, PF_R | PF_X, BASE, total, total, 0x1000);
    if bss_size > 0 {
        phdr(&mut out, PT_LOAD, PF_R | PF_W, bss_addr, 0, bss_size, 0x1000);
    }
    phdr(&mut out, PT_GNU_STACK, PF_R | PF_W, 0, 0, 0, 16);
    debug_assert_eq!(out.len(), hdr);

    out.extend_from_slice(image);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u16_at(b: &[u8], i: usize) -> u16 {
        u16::from_le_bytes([b[i], b[i + 1]])
    }
    fn u32_at(b: &[u8], i: usize) -> u32 {
        u32::from_le_bytes(b[i..i + 4].try_into().unwrap())
    }
    fn u64_at(b: &[u8], i: usize) -> u64 {
        u64::from_le_bytes(b[i..i + 8].try_into().unwrap())
    }

    #[test]
    fn header_fields_are_where_the_spec_says() {
        let image = [0x90u8; 10];
        let f = write(&image, 4, 0x1000_0000, 4096);
        assert_eq!(&f[..4], b"\x7fELF");
        assert_eq!(u16_at(&f, 16), 2); // ET_EXEC
        assert_eq!(u16_at(&f, 18), 0x3E); // x86-64
        assert_eq!(u64_at(&f, 24), BASE + 64 + 3 * 56 + 4); // entry
        assert_eq!(u64_at(&f, 32), 64); // phoff
        assert_eq!(u16_at(&f, 54), 56); // phentsize
        assert_eq!(u16_at(&f, 56), 3); // phnum
        assert_eq!(f.len(), 64 + 3 * 56 + 10);

        // First program header: the whole file, readable and executable.
        let p = 64;
        assert_eq!(u32_at(&f, p), PT_LOAD);
        assert_eq!(u32_at(&f, p + 4), PF_R | PF_X);
        assert_eq!(u64_at(&f, p + 8), 0);
        assert_eq!(u64_at(&f, p + 16), BASE);
        assert_eq!(u64_at(&f, p + 32), f.len() as u64);
        assert_eq!(u64_at(&f, p + 40), f.len() as u64);

        // Second: zero-fill memory, nothing in the file.
        let p = 64 + 56;
        assert_eq!(u32_at(&f, p + 4), PF_R | PF_W);
        assert_eq!(u64_at(&f, p + 16), 0x1000_0000);
        assert_eq!(u64_at(&f, p + 32), 0);
        assert_eq!(u64_at(&f, p + 40), 4096);

        // Third: non-executable stack marker.
        let p = 64 + 2 * 56;
        assert_eq!(u32_at(&f, p), PT_GNU_STACK);
        assert_eq!(u32_at(&f, p + 4), PF_R | PF_W);
    }

    #[test]
    fn no_memory_segment_when_none_is_needed() {
        let f = write(&[0xC3], 0, 0x1000_0000, 0);
        assert_eq!(u16_at(&f, 56), 2);
        assert_eq!(f.len(), 64 + 2 * 56 + 1);
        assert_eq!(u64_at(&f, 24), BASE + 64 + 2 * 56);
    }
}
