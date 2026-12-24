"""CRC-32 (IEEE 802.3, the zlib/PNG one) and CRC-16/CCITT-FALSE.

Written out rather than imported from zlib so the whole link is visible in
this repo; the tests check both against published vectors and against zlib.
The 32-bit one guards the payload end to end (Reed-Solomon can, rarely,
"correct" to the wrong codeword; the CRC is what makes the receiver refuse
to hand back wrong bytes).  The 16-bit one guards the small header.
"""

_T32 = []
for _n in range(256):
    _c = _n
    for _ in range(8):
        _c = (_c >> 1) ^ 0xEDB88320 if _c & 1 else _c >> 1
    _T32.append(_c)

_T16 = []
for _n in range(256):
    _c = _n << 8
    for _ in range(8):
        _c = ((_c << 1) ^ 0x1021) & 0xFFFF if _c & 0x8000 else (_c << 1) & 0xFFFF
    _T16.append(_c)


def crc32(data, crc=0):
    """Reflected CRC-32, init and final XOR 0xFFFFFFFF. crc32(b"123456789") == 0xCBF43926."""
    c = crc ^ 0xFFFFFFFF
    t = _T32
    for b in bytes(data):
        c = t[(c ^ b) & 0xFF] ^ (c >> 8)
    return c ^ 0xFFFFFFFF


def crc16(data):
    """CRC-16/CCITT-FALSE: poly 0x1021, init 0xFFFF. crc16(b"123456789") == 0x29B1."""
    c = 0xFFFF
    t = _T16
    for b in bytes(data):
        c = ((c << 8) & 0xFFFF) ^ t[(c >> 8) ^ b]
    return c
