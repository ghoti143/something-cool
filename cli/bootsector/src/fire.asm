; =============================================================================
;  FIRE  -  burning letters over a bed of flames, in one 512-byte boot sector
; =============================================================================
;
;  New to assembly? Read the header of plasma.asm first: it explains what a
;  boot sector is and how to read the instructions. This file only explains
;  what is new.
;
;  The effect
;  ----------
;  The classic demo-scene fire is a tiny simulation, not a drawing:
;
;    1. Keep a grid of "heat" values, one byte per pixel (0 = cold).
;    2. Every frame, put heat into the places that are burning: two hidden
;       rows under the screen (the fire bed), and the dots of some letters.
;    3. Every frame, replace each cell by the average of the cells just
;       below it, minus a small random amount. Heat therefore drifts upward
;       one row per frame, spreads sideways, and cools unevenly, which is
;       what makes separate licking tongues instead of a smooth glow.
;    4. Show heat through a palette that runs black - red - orange - yellow
;       - white, like hot metal.
;
;  The letters cost nothing to store: every PC has a character set in its
;  BIOS ROM, and one BIOS call tells us where it is. We read the 8x16 dot
;  pattern of each character straight out of the ROM and blow it up 4x.
;
;  Memory use
;  ----------
;  Real mode addresses are "segment:offset" pairs, each segment a 64 KB
;  window. We use three windows:
;     DS = 1000h   the heat grid (ordinary RAM, far above our code)
;     ES = A000h   the screen
;     FS           wherever the BIOS says its font lives
;  SS stays 0, so "[ss:...]" reaches our own code and the text string.
; =============================================================================

        bits 16
        org 0x7C00

TEXTW   equ 9*32                ; 9 characters, each 8 dots * 4 = 32 pixels wide
TEXTH   equ 16*4                ; 16 dots * 4 = 64 pixels tall
TEXTAT  equ 56*320 + (320-TEXTW)/2   ; grid offset of the text's top-left corner
ROWS    equ 202                 ; grid rows that get simulated: the 200 on
                                ; screen plus 2 hidden ones that hide the
                                ; blocky look of raw fuel
FUEL    equ ROWS*320            ; grid offset of the 2 fuel rows below those
CALM    equ 130*320             ; cells above this offset cool faster

start:
        xor     ax, ax
        mov     ss, ax          ; stack segment 0 ...
        mov     sp, 0x7000      ; ... stack well below our code (not right
                                ;   under it: CPUs and emulators slow down
                                ;   badly when data is written next to code)
        cld                     ; string instructions count upward
        sti                     ; interrupts on (see plasma.asm)

        mov     al, 0x13        ; BIOS video mode 13h: 320x200, 256 colours
        int     0x10

        ; ---- 60 frames per second -------------------------------------------
        ; The PC timer chip interrupts the CPU at 1,193,182 / divisor Hz.
        ; With divisor 19886 that is 60 times a second. The main loop below
        ; sleeps until the next interrupt, so the fire burns at the same
        ; speed on any machine.
        mov     al, 0x36        ; "timer 0, set both bytes, square wave"
        out     0x43, al
        mov     ax, 19886
        out     0x40, al        ; low byte
        mov     al, ah
        out     0x40, al        ; high byte

        ; ---- palette: black - red - orange - yellow - white ------------------
        ; Port 3C8h takes the first colour number, port 3C9h then takes
        ; red, green, blue (0..63 each) for colour 0, 1, 2, ...
        ; For heat h:   red   = h * 3/2
        ;               green = (h - 40) * 3/4
        ;               blue  = h - 144          each clamped to 0..63.
        ; Red saturates first, then green joins it (orange, yellow), and
        ; blue comes last (white): the colours of something glowing hot.
        mov     dx, 0x3C8
        xor     ax, ax
        out     dx, al
        inc     dx              ; DX = 3C9h
        xor     ecx, ecx        ; CX = heat value h, 0..255
.pal:   lea     ax, [ecx+ecx*2] ; LEA means "do this address arithmetic but
                                ;   just keep the number": AX = 3h
        shr     ax, 1           ; / 2
        call    clamp_out       ; red
        lea     eax, [ecx-40]
        lea     ax, [eax+eax*2] ; 3(h - 40)
        sar     ax, 2           ; / 4, keeping the sign
        call    clamp_out       ; green
        lea     ax, [ecx-144]
        call    clamp_out       ; blue
        inc     cl
        jnz     .pal

        ; ---- find the BIOS font ----------------------------------------------
        mov     ax, 0x1130      ; BIOS: "give me a font address"
        mov     bh, 6           ; font number 6 = the 8x16 ROM font
        int     0x10            ; answer comes back in ES:BP
        push    es
        pop     fs              ; FS = font segment
        mov     si, bp          ; SI = font offset (stays put from here on)

        push    0x1000
        pop     ds              ; DS = the heat grid
        push    0xA000
        pop     es              ; ES = the screen

        ; The grid starts as whatever was in memory: wipe all 64 KB of it,
        ; or the first second would show burning garbage.
        xor     bx, bx
.wipe:  mov     byte [bx], 0
        inc     bx              ; BX wraps from 65535 to 0 ...
        jnz     .wipe           ; ... which ends the loop

; =============================================================================
;  One frame
; =============================================================================
frame:
        hlt                     ; sleep until the next timer interrupt (1/60 s)

        ; ---- 1. fuel for the fire bed -----------------------------------------
        ; Fresh noise on every pixel every frame would average out to a dull
        ; even glow. Instead the fuel rows persist, and each frame we repaint
        ; 24 random 8-pixel runs with a random heat. Hot and cold patches
        ; then last a few frames: long enough to grow into tongues of flame.
        mov     dl, 24
.fuel:  call    random          ; EAX = random number, AL = a random byte
        mov     di, ax
        shr     di, 6           ; a different 10 bits of it: 0..1023
        cmp     di, 640-8
        jae     .fuel           ; off the end of the two rows? draw again
        mov     cx, 8
.run:   mov     [di+FUEL], al
        inc     di
        loop    .run            ; CX -= 1, repeat until 0
        dec     dl
        jnz     .fuel

        ; ---- 2. fuel: the letters ---------------------------------------------
        ; Walk over a 288 x 64 rectangle of the grid. For each cell work out
        ; which character, and which dot of that character, it falls on, and
        ; look the dot up in the ROM font. If the dot is set, heat the cell.
        mov     di, TEXTAT      ; DI = grid offset of the current cell
        xor     dx, dx          ; DX = row inside the rectangle, 0..63
.trow:  xor     cx, cx          ; CX = column inside the rectangle, 0..287
.tcol:  mov     bx, cx
        shr     bx, 5           ; column / 32 = which of the 9 characters
        movzx   bx, byte [ss:bx+text]   ; its character code (movzx = load
                                ;   a byte and zero the upper half)
        shl     bx, 4           ; * 16: each font entry is 16 bytes, one per
                                ;   row of dots
        mov     al, dl
        shr     al, 2           ; row / 4 = which row of dots (0..15)
        or      bl, al          ; (the low 4 bits of BX are free after the shift)
        movzx   ax, byte [fs:bx+si]     ; that row's 8 dots, leftmost = bit 7
        mov     bx, cx
        shr     bx, 2           ; column / 4 = dot number across all text
        not     bx              ; NOT then AND 7 turns "dot 0..7 from the
        and     bx, 7           ;   left" into "bit 7..0"
        bt      ax, bx          ; test that bit: result lands in the carry flag
        jnc     .cold           ; dot not set: leave the cell alone
        call    random
        and     al, 63
        add     al, 144         ; heat 144..207: a flickering yellow-orange
        mov     [di], al        ;   glow, not a white-hot blob
.cold:  inc     di
        inc     cx
        cmp     cx, TEXTW
        jb      .tcol           ; next column
        add     di, 320-TEXTW   ; down one row, back to the left edge
        inc     dx
        cmp     dl, TEXTH
        jb      .trow           ; next row

        ; ---- 3. burn: every cell becomes the average of the cells below ------
        ;
        ;                 . X .          X  = cell being computed
        ;                 a b c          new X = (a + b + c + d) / 4 - cooling
        ;                 . d .
        ;
        ; Going top to bottom means the cells we read are still last frame's.
        ; The result goes back into the grid and, the same instant, onto the
        ; screen: same offset, different segment. (The two hidden rows land
        ; in video memory past the visible picture, which shows nothing.)
        xor     bx, bx          ; BX = cell offset, 0 = top left
.burn:  call    random
        mov     dx, ax          ; DL = random byte
        mov     al, 3           ; cooling is 0..3 in the fire bed ...
        cmp     bx, CALM
        jae     .bed
        mov     al, 15          ; ... but 0..15 higher up, so the letters
.bed:   and     dx, ax          ;   wear short caps of flame and stay
                                ;   readable. (AH is random junk, but DH
                                ;   is cleared on the next line.)
        mov     dh, 0           ; DX = cooling
        push    dx              ; park it on the stack: DX is needed below
        movzx   ax, byte [bx+319]       ; a
        mov     dl, [bx+320]
        add     ax, dx          ; + b
        mov     dl, [bx+321]
        add     ax, dx          ; + c
        mov     dl, [bx+640]
        add     ax, dx          ; + d   (up to 1020: needs all 16 bits of AX)
        shr     ax, 2           ; / 4
        pop     dx
        sub     ax, dx          ; - cooling
        jns     .set            ; went below zero? clamp to cold
        xor     ax, ax
.set:   mov     [bx], al        ; into the grid
        mov     [es:bx], al     ; and onto the screen
        inc     bx
        cmp     bx, ROWS*320
        jb      .burn

        jmp     frame

; ---- subroutines ---------------------------------------------------------------

; random: EAX = a pseudo-random number; AL is a good random byte.
; EBP holds the state. "Multiply by a big odd constant and add one" walks
; through all 4 billion states in scrambled order. The low bits of such a
; generator are poor (the lowest just alternates), so we hand back the top
; half of the state.
random: imul    ebp, ebp, 69069
        inc     ebp
        mov     eax, ebp
        shr     eax, 16
        ret

; clamp_out: force AX into 0..63 and send it to the palette port in DX.
clamp_out:
        test    ax, ax
        jns     .pos            ; negative -> 0
        xor     ax, ax
.pos:   cmp     ax, 63
        jbe     .ok             ; above 63 -> 63
        mov     al, 63
.ok:    out     dx, al
        ret

text:   db "512 BYTES"          ; what burns

; ---- pad to 510 bytes, then the two-byte signature the BIOS looks for ----------
; (The Makefile also assembles with -DCODE_ONLY, which leaves the padding off,
; simply to measure how many bytes the program itself takes.)
%ifndef CODE_ONLY
        times 510-($-$$) db 0           ; zeros up to byte 510. If the code is
                                        ; too long this count goes negative and
                                        ; NASM refuses to build: a free size check
        dw 0xAA55                       ; stored low byte first: 55 AA
%endif
