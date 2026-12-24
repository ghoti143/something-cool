; =============================================================================
;  PLASMA  -  a liquid, colour-cycling plasma in one 512-byte boot sector
; =============================================================================
;
;  What this file is
;  -----------------
;  When a PC is switched on, its firmware (the BIOS) reads the very first
;  512-byte block of the boot disk into memory at address 0x7C00, checks that
;  the last two bytes are 0x55 0xAA, and jumps to it. That is all the help we
;  get: no operating system, no files, no libraries. Everything below is the
;  whole program.
;
;  How to read assembly, in one paragraph
;  --------------------------------------
;  The CPU has a handful of 16-bit storage slots called registers: AX BX CX DX
;  SI DI BP SP. The first four can also be used as two 8-bit halves each
;  (AX = AH:AL, "high" and "low"). An instruction is "verb destination, source":
;  `mov ax, 5` puts 5 in AX; `add al, bl` adds BL into AL. Square brackets mean
;  "the memory at this address": `mov al, [bx]` reads the byte BX points at.
;  Bytes wrap around: 255 + 1 = 0. This demo leans on that constantly.
;
;  The effect
;  ----------
;  A plasma is a picture where every pixel's colour is a sum of a few smooth
;  waves. Here each wave is bent by the one before it ("domain warping"),
;  which gives marbled, liquid shapes instead of plain stripes:
;
;      a = sin[ x + t ]                 a wave along x, sliding with time t
;      b = sin[ 2y + a ]                a wave along y, pushed around by a
;      c = sin[ x + b - t ]             along x again, pushed by b
;      d = sin[ y + c + t ]             along y again, pushed by c
;      colour = 2 * (b + c + d)
;
;  `sin[]` is a 256-entry table we compute once at start-up with the maths
;  coprocessor (the x87 FPU), because 256 bytes of table would not fit in the
;  boot sector but 30 bytes of code to make it do.
; =============================================================================

        bits 16                 ; the CPU starts in 16-bit "real mode"
        org 0x7C00              ; the BIOS loads us at this address

SINTAB  equ 0x7E00              ; free memory just past our 512 bytes. Its low
                                ; byte is 00, so "table + index" is simply
                                ; "put the index in the low byte" (see below)
SCRATCH equ 0x7A00              ; two bytes of working memory, below our code
TICKS   equ 0x046C              ; the BIOS keeps a clock-tick counter here

start:
        ; ---- make the machine state known -----------------------------------
        xor     ax, ax          ; AX = 0 (xor of a value with itself is 0)
        mov     ds, ax          ; DS = 0: data addresses are plain 0..65535
        mov     ss, ax          ; SS = 0: stack segment
        mov     sp, 0x7000      ; stack: grows downward from here, in free
                                ; memory safely below our code
        cld                     ; string instructions count upward
        sti                     ; interrupts on (they normally already are):
                                ; the clock tick is an interrupt, and the
                                ; `hlt` in the main loop waits for one

        ; ---- 320x200, 256 colours -------------------------------------------
        mov     al, 0x13        ; AX = 0x0013: BIOS video mode 13h
        int     0x10            ; call the BIOS video service
        push    0xA000          ; in this mode the screen is 64000 bytes of
        pop     es              ; memory at segment A000h, one byte per pixel

        ; ---- speed up the clock ---------------------------------------------
        ; The BIOS clock ticks 18.2 times a second: too coarse for smooth
        ; motion. The tick comes from a timer chip that divides 1,193,182 Hz
        ; by a number we may change. Dividing by 29830 gives 40 ticks/second.
        ; The animation reads this clock instead of counting frames, so it
        ; moves at the same speed on a slow or a fast machine.
        mov     al, 0x36        ; "timer 0, set both bytes, square wave"
        out     0x43, al        ; ... to the timer's command port
        mov     ax, 29830       ; the divisor
        out     0x40, al        ; low byte first
        mov     al, ah
        out     0x40, al        ; then high byte

        ; ---- build the sine table -------------------------------------------
        ; For i = 0..255:  sin[i] = 64 + 63 * sin(2*pi*i/256)   (1..127)
        ; The FPU works like a calculator with a stack: values are pushed
        ; (fld...), operators replace the top items with the result.
        fninit                  ; reset the coprocessor
        mov     si, SCRATCH     ; SI = address of our working memory
        mov     bx, SINTAB      ; BX = address of entry 0 (BL = 0 = index)
.sine:  mov     [si], bx        ; the FPU can only load numbers from memory,
                                ; so park BX there. BX is 0x7E00+i, and
                                ; 0x7E00 is a multiple of 256, a whole number
                                ; of turns, so sin() sees it as just i.
        fild    word [si]       ; push i
        fldpi                   ; push pi
        fmulp   st1, st0        ; i*pi
        fidiv   word [k128]     ; i*pi/128  = angle in radians
        fsin                    ; sin(angle), -1..+1
        fimul   word [k63]      ; scale to -63..+63
        fistp   word [si]       ; round to an integer, store, pop
        mov     al, [si]
        add     al, 64          ; shift to 1..127 so it is never negative
        mov     [bx], al        ; sin[i] = AL
        inc     bl              ; next i; BL wraps 255 -> 0 ...
        jnz     .sine           ; ... and that ends the loop

        ; ---- palette: 256 smooth colours ------------------------------------
        ; The video card turns each pixel byte into a colour through a table
        ; of 256 (red, green, blue) entries, 0..63 each. We program it through
        ; ports 3C8h (start index) and 3C9h (R, G, B, R, G, B, ...).
        ; Three waves out of step make a seamless loop of colours:
        ; deep blue -> black-red -> orange -> pale gold -> lilac -> blue,
        ; with no hard edge anywhere, so colours may wrap around freely.
        mov     dx, 0x3C8
        xor     ax, ax
        out     dx, al          ; start at colour 0
        inc     dx              ; DX = 3C9h, the data port
        xor     cx, cx          ; CL = colour index i
.pal:   mov     bl, cl
        mov     al, [bx]        ; red = sin[i] / 2            (0..63)
        mov     ah, al          ; remember sin[i] for green
        shr     al, 1
        out     dx, al
        add     bl, 40
        mov     al, [bx]        ; green = sin[i] * sin[i+40] / 256
        mul     ah              ;   (AX = AL * AH). A product of two waves
        mov     al, ah          ;   is only bright where both are: green
        out     dx, al          ;   joins red late, turning orange to gold
        add     bl, 56          ; BL = i + 96
        mov     al, [bx]        ; blue = sin[i+96] / 2: peaks where red is
        shr     al, 1           ;   lowest, so the dark half is blue
        out     dx, al
        inc     cl
        jnz     .pal            ; 256 colours, then CL wraps to 0

; =============================================================================
;  Main loop: one pass draws one whole frame, then we start again. Forever.
;
;  Registers during a frame:
;     DI  where on screen the next pixel goes (0 = top left)
;     CX  pixels left in this row (320..1). Its low byte CL is our "x".
;         It wraps once per row (320 > 255), but the sine table is 256 long
;         and seamless, so the wrap is invisible.
;     DL  rows left (200..1): our "y".      DH  the time t.
;     BX  points into the sine table; BL is the index.
; =============================================================================
frame:
        hlt                     ; sleep until the next clock tick: no point
                                ; drawing the same t twice, and it lets the
                                ; CPU (or the emulator's host) rest
        mov     dh, [TICKS]     ; DH = t = low byte of the 40 Hz clock
        mov     dl, 200         ; 200 rows
        xor     di, di          ; start at the top left
.row:   mov     cx, 320         ; 320 pixels per row
.pix:   mov     al, cl          ; ---- a = sin[x + t]
        add     al, dh
        mov     bl, al          ; index into the table ...
        mov     al, [bx]        ; ... and look up. AL = a

        add     al, dl          ; ---- b = sin[2y + a]
        add     al, dl
        mov     bl, al
        mov     al, [bx]        ; AL = b
        mov     ah, al          ; AH = running total = b

        add     al, cl          ; ---- c = sin[x + b - t]
        sub     al, dh
        mov     bl, al
        mov     al, [bx]        ; AL = c
        add     ah, al          ; total = b + c

        add     al, dl          ; ---- d = sin[y + c + t]
        add     al, dh
        mov     bl, al
        mov     al, [bx]        ; AL = d

        add     al, ah          ; b + c + d
        add     al, al          ; doubled: more colour bands across a blob
        stosb                   ; write AL to the screen at ES:DI, DI += 1
        loop    .pix            ; CX -= 1; repeat until the row is done
        dec     dl
        jnz     .row            ; next row
        jmp     frame           ; next frame, with a new t

; ---- constants ---------------------------------------------------------------
k128:   dw 128
k63:    dw 63

; ---- pad to 510 bytes, then the two-byte signature the BIOS looks for ----------
; (The Makefile also assembles with -DCODE_ONLY, which leaves the padding off,
; simply to measure how many bytes the program itself takes.)
%ifndef CODE_ONLY
        times 510-($-$$) db 0           ; zeros up to byte 510. If the code is
                                        ; too long this count goes negative and
                                        ; NASM refuses to build: a free size check
        dw 0xAA55                       ; stored low byte first: 55 AA
%endif
