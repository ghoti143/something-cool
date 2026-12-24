; =============================================================================
;  TUNNEL  -  flying down a twisting neon-grid tunnel, in a 512-byte boot sector
; =============================================================================
;
;  New to assembly? Read the header of plasma.asm first: it explains what a
;  boot sector is and how to read the instructions.
;
;  The effect
;  ----------
;  Looking straight down a round tunnel, every pixel on screen sees one spot
;  on the tunnel wall. Which spot depends only on where the pixel is:
;
;     angle  around the tunnel  = the direction from screen centre to the pixel
;     depth  down the tunnel    = 1 / (distance from screen centre)
;                                 (far things look small, so pixels near the
;                                 centre are looking a long way down)
;
;  Those two numbers never change, so we work them out once for all 64000
;  pixels and store them. That is the slow part (a square root, a division
;  and an arctangent per pixel, done by the x87 maths coprocessor), and it
;  takes about a quarter of the code. After that a frame is cheap:
;
;     u = angle + time           turning
;     v = depth + 2 * time       flying forward
;     colour = pattern(u, v) * brightness
;
;  The pattern is a grid of glowing lines, the brightness fades to black in
;  the distance, and u is also nudged by a sine wave of the depth, which
;  makes the whole tube twist like a rope.
;
;  Memory map (each "segment" is a 64 KB window, see fire.asm):
;     DS = 0000h   our code, two 256-byte lookup tables, the BIOS clock
;     FS = 1000h   angle  for each pixel  (64000 bytes)
;     GS = 2000h   depth  for each pixel  (64000 bytes)
;     SS = 3000h   brightness per pixel   (64000 bytes) and, in the unused
;                  1.5 KB at the top of the same window, the stack
;     ES = A000h   the screen
; =============================================================================

        bits 16
        org 0x7C00

SINTAB  equ 0x7E00              ; 256-byte sine table, just past our 512 bytes
GLOWTAB equ 0x7F00              ; 256-byte "glowing line" table, right after
                                ; (both addresses end in 00 so that the low
                                ; byte of a pointer is the table index)
SCRATCH equ 0x7A00              ; a few bytes of working memory
TICKS   equ 0x046C              ; the BIOS clock-tick counter

start:
        xor     ax, ax
        mov     ds, ax          ; DS = 0
        mov     ah, 0x30
        mov     ss, ax          ; SS = 3000h (the CPU holds interrupts off for
        xor     sp, sp          ;   one instruction here, so SS:SP is never
                                ;   half-set). SP = 0: the first push wraps
                                ;   to FFFEh, the top of the window.
        cld                     ; string instructions count upward
        sti                     ; interrupts on (see plasma.asm)
        xor     bp, bp          ; BP = 0 for good: "[bp+di]" will then mean
                                ;   "byte DI of the stack segment", which is
                                ;   how we reach the brightness table
        mov     ax, 0x13        ; BIOS: video mode 13h, 320x200, 256 colours
        int     0x10
        push    0xA000
        pop     es              ; ES = screen
        push    0x1000
        pop     fs              ; FS = angle table
        push    0x2000
        pop     gs              ; GS = depth table

        ; ---- clock: 40 ticks a second instead of 18.2 --------------------------
        ; (explained in plasma.asm: 1,193,182 Hz / 29830 = 40 Hz)
        mov     al, 0x36
        out     0x43, al
        mov     ax, 29830
        out     0x40, al
        mov     al, ah
        out     0x40, al

        ; ---- sine table:  sin[i] = 64 + 63 * sin(2*pi*i/256)  ------------------
        fninit                  ; reset the maths coprocessor (FPU)
        mov     si, SCRATCH     ; SI -> working memory the FPU can read/write
        mov     bx, SINTAB      ; BX -> entry 0; BL is the index i
.sine:  mov     [si], bx        ; BX = 7E00h + i; the 7E00h is a whole number
        fild    word [si]       ;   of turns, so sin() only sees i. Push it.
        fldpi                   ; push pi
        fmulp   st1, st0        ; i * pi
        fidiv   word [k128]     ; / 128  -> the angle in radians
        fsin                    ; -1 .. +1
        fimul   word [k63]      ; -63 .. +63
        fistp   word [si]       ; round, store, pop
        mov     al, [si]
        add     al, 64          ; 1 .. 127
        mov     [bx], al
        inc     bl
        jnz     .sine           ; 256 entries, then BL is 0 again

        ; ---- glow table: the cross-section of one neon line ---------------------
        ; glow[i] peaks at i = 0, 32, 64, ... (eight lines per 256) and falls
        ; off steeply either side: take a sine wave with period 32, then
        ; raise it to the 4th power so only the very top survives.
.glow:  mov     di, bx          ; remember where entry i is
        shl     bl, 3           ; 8i : eight waves across the table
        add     bl, 64          ; start at the crest
        mov     al, [bx]        ; s = 1..127
        mul     al              ; AX = s*s           (up to 16129)
        shr     ax, 6           ; AL = s*s/64        (up to 252)
        mul     al              ; AX = that squared  (up to 63504)
        mov     [di+256], ah    ; glow[i] = high byte = /256   (0..248)
        mov     bx, di
        inc     bl
        jnz     .glow

        ; ---- per-pixel geometry: angle, depth, brightness ------------------------
        ; x runs -160..159 and y runs -100..99, so (0,0) is the screen centre.
        ; x and y live in memory because the FPU can only load from memory.
        xor     di, di                  ; DI = pixel number, 0..63999
        mov     word [si+2], -100       ; y
.y:     mov     word [si], -160         ; x
.x:     fild    word [si+2]             ; FPU stack: y
        fild    word [si]               ;            x  y
        fld     st1                     ;            y  x  y
        fmul    st0, st0                ;            yy x  y
        fld     st1                     ;            x  yy x  y
        fmul    st0, st0                ;            xx yy x  y
        faddp   st1, st0                ;            xx+yy  x  y
        fsqrt                           ;            r  x  y   (distance)

        fist    word [si+4]             ; store r as an integer (no pop)
        imul    ax, [si+4], 5           ; brightness = r * 5 / 2 ...
        shr     ax, 1
        cmp     ax, 255
        jbe     .lit
        mov     al, 255                 ; ... at most 255 (full) beyond r = 102
.lit:   mov     [bp+di], al             ; -> brightness table (SS)

        fidivr  word [kdepth]           ; 16384 / r     x  y
        fistp   word [si+4]             ; store the depth, pop: x  y
        mov     al, [si+4]              ; keep only the low byte: the pattern
        mov     [gs:di], al             ;   repeats every 256 anyway

        fpatan                          ; angle of (x, y), -pi..+pi; pops both
        fmul    dword [kangle]          ; * 256/pi: a full turn = 512, so the
        fistp   word [si+4]             ;   256-wide pattern wraps twice
        mov     al, [si+4]
        mov     [fs:di], al

        inc     di
        inc     word [si]               ; next x
        cmp     word [si], 160
        jne     .x
        inc     word [si+2]             ; next y
        cmp     word [si+2], 100
        jne     .y

        ; ---- palette: black - deep blue - electric blue - white ------------------
        ; Colour number = brightness. Blue rises first, then green, then red,
        ; so dim light is pure blue and only the hottest lines reach white.
        mov     dx, 0x3C8
        xor     ax, ax
        out     dx, al                  ; start at colour 0
        inc     dx                      ; DX = 3C9h: red, green, blue in turn
        xor     ecx, ecx                ; CX = colour number i
.pal:   lea     ax, [ecx-128]           ; LEA = "compute, don't load":
        sar     ax, 1                   ;   red = (i - 128) / 2
        call    clamp_out
        lea     eax, [ecx-48]
        lea     ax, [eax+eax*2]
        sar     ax, 3                   ;   green = (i - 48) * 3/8
        call    clamp_out
        lea     ax, [ecx+ecx*2]
        shr     ax, 2                   ;   blue = i * 3/4
        call    clamp_out
        inc     cl
        jnz     .pal

; =============================================================================
;  One frame. Per pixel: two table reads for the geometry, a sine lookup for
;  the twist, two glow lookups for the grid, one multiply for the fade.
;     CH = time    DI = pixel number    BX -> lookup tables (BL = index)
; =============================================================================
frame:  hlt                             ; sleep until the next clock tick
        mov     ch, [TICKS]             ; CH = time, in 1/40 s
        xor     di, di
.pix:   mov     al, [gs:di]             ; AL = depth of this pixel
        mov     bl, al
        add     bl, ch
        mov     ah, [bx]                ; AH = sin[depth + t] ...
        shr     ah, 1                   ; ... / 2 = how far the tube is twisted
                                        ;   at this depth, right now
        add     ah, [fs:di]             ; + angle of this pixel
        add     ah, ch                  ; + t          -> AH = u (around)
        add     al, ch
        add     al, ch                  ; depth + 2t   -> AL = v (along)

        ; Tint: each grid cell is 32 x 32 in (u, v). Bits 5..7 of u XOR v
        ; give every cell its own number 0..7; scaled up, that is a faint
        ; glow that differs from panel to panel, like tiles.
        mov     cl, al
        xor     cl, ah
        shr     cl, 2
        and     cl, 0x38                ; 0, 8, 16, ... 56

        ; Grid: a line wherever u or v is near a multiple of 32.
        inc     bh                      ; BX -> glow table (7Fxxh)
        mov     bl, al
        mov     al, [bx]                ; glow[v]: the rings
        mov     bl, ah
        mov     ah, [bx]                ; glow[u]: the lines running away
        dec     bh                      ; BX -> sine table again
        cmp     al, ah
        jae     .max
        mov     al, ah                  ; AL = the brighter of the two
.max:   add     al, cl                  ; + tint
        jnc     .fits
        mov     al, 255                 ; (never brighter than 255)
.fits:  mul     byte [bp+di]            ; AX = pattern * brightness
        mov     al, ah                  ; / 256
        stosb                           ; plot; DI moves to the next pixel
        cmp     di, 64000
        jb      .pix
        jmp     frame

; clamp_out: force AX into 0..63 and send it to the palette port in DX.
clamp_out:
        test    ax, ax
        jns     .pos                    ; negative -> 0
        xor     ax, ax
.pos:   cmp     ax, 63
        jbe     .ok                     ; above 63 -> 63
        mov     al, 63
.ok:    out     dx, al
        ret

; ---- constants -----------------------------------------------------------------
k128:   dw 128
k63:    dw 63
kdepth: dw 16384                        ; bigger = the grid looks finer
kangle: dd 81.4873309                   ; 256 / pi, as a 32-bit float

; ---- pad to 510 bytes, then the two-byte signature the BIOS looks for ----------
; (The Makefile also assembles with -DCODE_ONLY, which leaves the padding off,
; simply to measure how many bytes the program itself takes.)
%ifndef CODE_ONLY
        times 510-($-$$) db 0           ; zeros up to byte 510. If the code is
                                        ; too long this count goes negative and
                                        ; NASM refuses to build: a free size check
        dw 0xAA55                       ; stored low byte first: 55 AA
%endif
