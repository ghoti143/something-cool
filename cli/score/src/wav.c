/* wav.c: write a RIFF/WAVE file by hand, byte by byte, so the result is the
 * same on any machine whatever its endianness or struct padding. */
#include "score.h"
#include <math.h>
#include <string.h>

static void put16(unsigned char *p, unsigned v) { p[0] = v & 255; p[1] = (v >> 8) & 255; }
static void put32(unsigned char *p, uint32_t v) { put16(p, v & 65535); put16(p + 2, v >> 16); }

int wav_write(const char *path, const float *L, const float *R, int n, int rate, int bits) {
    FILE *f = fopen(path, "wb");
    if (!f) return -1;
    int is_float = (bits == 32), bytes = bits / 8, ch = 2;
    uint32_t data = (uint32_t)n * (uint32_t)(ch * bytes);
    /* PCM needs a 16-byte fmt chunk. Float needs the 18-byte form plus a
     * "fact" chunk giving the frame count. */
    uint32_t fmt_size = is_float ? 18 : 16, hdr = 12 + 8 + fmt_size + (is_float ? 12 : 0) + 8;
    unsigned char h[64]; memset(h, 0, sizeof h);
    unsigned char *p = h;
    memcpy(p, "RIFF", 4); put32(p + 4, hdr - 8 + data); memcpy(p + 8, "WAVE", 4); p += 12;
    memcpy(p, "fmt ", 4); put32(p + 4, fmt_size);
    put16(p + 8, is_float ? 3 : 1); put16(p + 10, (unsigned)ch); put32(p + 12, (uint32_t)rate);
    put32(p + 16, (uint32_t)(rate * ch * bytes)); put16(p + 20, (unsigned)(ch * bytes)); put16(p + 22, (unsigned)bits);
    p += 8 + fmt_size;
    if (is_float) { memcpy(p, "fact", 4); put32(p + 4, 4); put32(p + 8, (uint32_t)n); p += 12; }
    memcpy(p, "data", 4); put32(p + 4, data); p += 8;
    if (fwrite(h, 1, (size_t)(p - h), f) != (size_t)(p - h)) { fclose(f); return -1; }

    /* Triangular dither of +-1 step before rounding to 16 bits: without it a
     * fading reverb tail turns into distortion instead of hiss. The dither
     * has its own fixed seed, so a given piece is still the same bytes. */
    Rng dr = rng_make(0x5C0DEULL, 99);
    unsigned char buf[8 * 4096];
    int ok = 1;
    for (int i = 0; i < n && ok; ) {
        int m = n - i < 4096 ? n - i : 4096;
        unsigned char *q = buf;
        for (int k = 0; k < m; k++, i++) {
            for (int c = 0; c < 2; c++) {
                float x = c ? R[i] : L[i];
                if (is_float) {
                    uint32_t u; memcpy(&u, &x, 4); put32(q, u); q += 4;
                } else {
                    double v = x * 32767.0 + (rng_f(&dr) - rng_f(&dr));
                    long s = lrint(v);
                    if (s > 32767) s = 32767;
                    if (s < -32768) s = -32768;
                    put16(q, (unsigned)(s & 65535)); q += 2;
                }
            }
        }
        ok = fwrite(buf, 1, (size_t)(q - buf), f) == (size_t)(q - buf);
    }
    if (fclose(f) != 0) ok = 0;
    return ok ? 0 : -1;
}
