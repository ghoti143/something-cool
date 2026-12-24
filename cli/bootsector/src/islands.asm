; =============================================================================
;  ISLANDS  -  a flight over an endless archipelago, in a 512-byte boot sector
; =============================================================================
;
;  New to assembly? Read the header of plasma.asm first: it explains what a
;  boot sector is and how to read the instructions. fire.asm explains
;  segments. This is the biggest of the four, so it is the most squeezed.
;
;  The effect
;  ----------
;  A 3-D landscape with hills, beaches, sea and snow, drawn with the "voxel
;  landscape" trick that early-90s flight games used on machines far too
;  slow for polygons. It has two halves.
;
;  1. Make a world (once, at start-up)
;     - A height map: 256 x 256 cells, one byte each = how high the ground
;       is there. We fill it with random values in 16 x 16 blocks (a city of
;       square towers), then blur it 96 times. Blurring melts the towers
;       into rounded hills and valleys.
;     - A colour map of the same size. A cell's colour family comes from its
;       height (sea, sand, grass, forest, rock, snow) and its brightness
;       from its slope: ground that rises toward the light is bright, ground
;       that falls away is dark. That shading is what makes it look solid.
;
;  2. Draw it (every frame)
;     For each of the 320 screen columns, walk a ray away from the camera
;     across the map, one cell per step. At each step look up the ground
;     height and work out where on the screen that point would appear:
;
;           screen_y = horizon + (camera_height - ground_height) * 32 / distance
;
;     (dividing by distance is all that perspective is). Nearer ground is
;     lower on screen, so we draw each column from the bottom up: whenever
;     a step lands higher than anything drawn so far, fill the gap with
;     that cell's colour. Hills hide what is behind them automatically,
;     because hidden ground never gets above the line already drawn.
;
;  The camera flies round a big circle (so it banks gently and never needs
;  steering), and the map wraps at its edges, so the sea goes on for ever.
;
;  Memory map:
;     DS = SS = 0   our code, variables, the BIOS clock
;     FS = 1000h    height map   (65536 bytes; a cell's address is simply
;     GS = 2000h    colour map    row * 256 + column, so one 16-bit register
;                                 holds a map position and wraps for free)
;     ES = 3000h    the frame being drawn, copied to the screen when complete
;                   so you never see a half-finished picture
; =============================================================================

        bits 16
        org 0x7C00

VARS    equ 0x7A00              ; working memory, below our code
sinv    equ VARS                ; 127 * sin(heading)
cosv    equ VARS+2              ; 127 * cos(heading)
raydx   equ VARS+4              ; how far the current ray moves per step, in
raydy   equ VARS+6              ;   1/256ths of a cell (east, south)
column  equ VARS+8              ; screen column being drawn, 0..319
TICKS   equ 0x046C              ; BIOS clock-tick counter

SEA     equ 136                 ; heights below this are under water
CAMH    equ 300                 ; camera altitude: above the highest peak (255)
HORIZON equ 26                  ; screen row of the horizon
ZNEAR   equ 12                  ; first and last distance sampled along a ray,
ZFAR    equ 255                 ;   in cells
RADIUS  equ 160                 ; flight circle radius, in half cells
%ifndef SEED
SEED    equ 7                   ; which world: any 32-bit number gives a
                                ; different archipelago (nasm -DSEED=123)
%endif

start:
        xor     ax, ax
        mov     ss, ax
        mov     sp, 0x7000      ; stack well away from the code (see fire.asm)
        cld                     ; string instructions count upward
        sti                     ; interrupts on (see plasma.asm)
        mov     al, 0x13        ; BIOS: video mode 13h, 320x200, 256 colours
        int     0x10

        ; ---- clock at 40 Hz (see plasma.asm) -----------------------------------
        mov     al, 0x36
        out     0x43, al
        mov     ax, 29830
        out     0x40, al
        mov     al, ah
        out     0x40, al

        push    0x2000
        pop     gs              ; GS = colour map
        push    0x1000
        pop     ds              ; DS = height map while we build the world,
        push    ds
        pop     fs              ; FS = height map from now on

        ; ---- world, step 1: random towers ---------------------------------------
        ; Walk all 65536 cells. BL is the column, BH the row. A cell copies
        ; its left neighbour, except at the left edge of a 16-wide block,
        ; where it copies the cell above, except at the top-left corner of a
        ; block, where it gets a fresh random number.
        mov     ebp, SEED       ; EBP = random-number state
        xor     bx, bx
.seed:  mov     al, [bx-1]      ; assume "copy the left neighbour"
        test    bl, 15
        jnz     .put
        mov     al, [bx-256]    ; left edge of a block: copy from above
        test    bh, 15
        jnz     .put
        imul    ebp, ebp, 69069 ; block corner: next random number
        inc     ebp             ;   (new = old * 69069 + 1, a classic recipe;
        mov     eax, ebp        ;   the high bits are the random ones, so
        shr     eax, 16         ;   take the byte from the upper half)
.put:   mov     [bx], al
        inc     bx
        jnz     .seed           ; BX wraps to 0 after the last cell

        ; ---- world, step 2: blur 96 times ---------------------------------------
        ; Each cell becomes the average of itself and its right, lower and
        ; lower-right neighbours. One pass barely shows; 96 passes spread
        ; every tower over a dozen cells. The "+2" rounds to nearest: without
        ; it every pass would round down and the land would slowly sink.
        mov     cx, 96
.blur:  movzx   ax, byte [bx]   ; movzx = load a byte, zero the upper half
        movzx   dx, byte [bx+1]
        add     ax, dx
        mov     dl, [bx+256]
        add     ax, dx
        mov     dl, [bx+257]
        add     ax, dx
        inc     ax
        inc     ax
        shr     ax, 2           ; (a + b + c + d + 2) / 4
        mov     [bx], al
        inc     bx
        jnz     .blur           ; one whole pass ...
        loop    .blur           ; ... CX times

        ; ---- world, step 3: colours ----------------------------------------------
        ; Colour byte = family * 32 + brightness (0..31). Eight families of
        ; 32 shades fill the 256-colour palette exactly.
.tint:  movzx   ax, byte [bx]           ; AX = this cell's height h
        movzx   cx, byte [bx+257]       ; CX = height one step south-east
        neg     cx
        add     cx, ax                  ; CX = h - neighbour = slope toward
        shl     cx, 2                   ;   the light, exaggerated 4x,
        add     cx, 20                  ;   around a middling brightness
        cmp     al, SEA
        jae     .land
        mov     cx, ax                  ; under water: brightness = depth.
        sub     cx, 74                  ;   Shallows are bright, deep water
        sar     cx, 1                   ;   dark: (h - 74) / 2
        mov     al, 64+12               ;   family 2 (after the "- 12" below)
.land:  sub     al, 12                  ; land: family = (h - 12) / 32, which
        and     al, 0xE0                ;   is 3..7; keep it as the top 3 bits
        cmp     cx, 10                  ; clamp brightness to 10..31
        jge     .lo
        mov     cx, 10
.lo:    cmp     cx, 31
        jle     .hi
        mov     cx, 31
.hi:    or      al, cl
        mov     [gs:bx], al
        inc     bx
        jnz     .tint

        push    ss
        pop     ds                      ; DS = 0 again: our variables

        ; ---- palette: 8 families x 32 shades ------------------------------------
        ; shade j of a family = its base colour * (j + 1) / 32.
        mov     dx, 0x3C8
        xor     ax, ax
        out     dx, al                  ; start at colour 0
        inc     dx                      ; DX = 3C9h: red, green, blue in turn
        xor     cx, cx                  ; CL = colour number
.pal:   mov     bl, cl
        shr     bl, 5                   ; BX = family 0..7 (BH is already 0)
        imul    si, bx, 3
        add     si, base-3              ; SI -> that family's 3 base bytes
                                        ;   (family 0 is never used, so the
                                        ;   table starts at family 1)
        mov     ch, cl
        and     ch, 31
        inc     ch                      ; CH = j + 1 = 1..32
        mov     di, 3                   ; three components
.rgb:   lodsb                           ; AL = next base byte, SI += 1
        mul     ch                      ; AX = base * (j + 1)
        shr     ax, 5                   ; / 32
        out     dx, al
        dec     di
        jnz     .rgb
        inc     cl
        jnz     .pal

        fninit                          ; wake the maths coprocessor (FPU)

; =============================================================================
;  One frame
; =============================================================================
frame:  hlt                             ; sleep until the next clock tick, so
                                        ;   we draw at most 40 frames a second
        push    0x3000
        pop     es                      ; ES = the frame under construction

        ; ---- where are we, which way are we facing? -------------------------------
        ; heading = time * (2*pi / 2048): one lap of the circle every 2048
        ; ticks, about 51 seconds. The FPU gives us its sine and cosine,
        ; which we keep as integers scaled by 127.
        fild    word [TICKS]            ; push the time
        fmul    dword [kturn]           ; -> heading in radians
        fsincos                         ; -> cos on top, sin below it
        fimul   word [k127]
        fistp   word [cosv]             ; store 127*cos, pop
        fimul   word [k127]
        fistp   word [sinv]             ; store 127*sin, pop

        ; ---- sky: rows 0..47, darker at the top ------------------------------------
        ; (anything lower is always covered: even flat sea at the far limit
        ; of the rays reaches up to row 26 + (300 - 136) * 32 / 254 = 46)
        xor     di, di
        xor     bx, bx                  ; BX = row
.sky:   mov     al, bl
        shr     al, 1
        add     al, 32+8                ; family 1 (sky), shade 8..31
        mov     cx, 320
        rep stosb                       ; fill one row: 320 x "store AL, DI += 1"
        inc     bx
        cmp     bl, 48
        jb      .sky

        ; ---- land: one ray per screen column ---------------------------------------
        mov     word [column], 319
.col:   ; The ray for column c points along   forward + right * (c - 160) / 128.
        ; forward = (cos, sin), right = (-sin, cos). In 1/256ths of a cell:
        ;     raydx = 2*cosv - sinv * k / 64
        ;     raydy = 2*sinv + cosv * k / 64          with k = c - 160
        mov     cx, [column]
        sub     cx, 160                 ; CX = k
        mov     ax, [sinv]
        imul    ax, cx                  ; signed multiply
        sar     ax, 6                   ; signed divide by 64
        neg     ax
        mov     bx, [cosv]
        add     ax, bx
        add     ax, bx                  ; AX = raydx
        mov     [raydx], ax
        imul    si, ax, ZNEAR            ; skip the first ZNEAR cells
        imul    dx, [sinv], RADIUS      ; camera east  =  radius * sin
        add     si, dx                  ; SI = ray position, east (1/256 cells)

        imul    cx, bx                  ; k * cosv
        sar     cx, 6
        mov     ax, [sinv]
        add     cx, ax
        add     cx, ax                  ; CX = raydy
        mov     [raydy], cx
        imul    di, cx, ZNEAR
        imul    dx, bx, RADIUS          ; camera south = -radius * cos
        sub     di, dx                  ; DI = ray position, south

        mov     bp, 200                 ; BP = lowest row not yet drawn in this
                                        ;   column (200 = nothing drawn)
        mov     cx, ZNEAR                ; CX = distance along the ray
.step:  mov     bx, di                  ; BH = whole-cell row ...
        mov     ax, si
        mov     bl, ah                  ; ... BL = whole-cell column: BX = cell
        movzx   ax, byte [fs:bx]        ; AX = ground height here
        cmp     al, SEA
        jae     .dry
        mov     al, SEA                 ; the sea surface is flat
.dry:   neg     ax
        add     ax, CAMH                ; camera height above this ground
        shl     ax, 5                   ; * 32
        cwd                             ; (prepare DX for the division)
        div     cx                      ; / distance
        add     ax, HORIZON             ; AX = screen row of this ground
        cmp     ax, bp
        jae     .hidden                 ; not above what is already drawn
        push    di
        imul    di, ax, 320
        add     di, [column]            ; DI = address of pixel (column, AX)
        mov     dl, [gs:bx]             ; DL = this cell's colour
        sub     bp, ax                  ; BP = rows to fill
.fill:  mov     [es:di], dl
        add     di, 320                 ; one row down
        dec     bp
        jnz     .fill
        mov     bp, ax                  ; new top of the drawn part
        pop     di
.hidden:
        add     si, [raydx]             ; one cell further along the ray
        add     di, [raydy]
        inc     cx
        cmp     cl, ZFAR
        jb      .step
        dec     word [column]
        jns     .col                    ; next column, until it goes below 0

        ; ---- show it: copy the finished frame to the screen ------------------------
        push    es
        pop     ds                      ; DS = finished frame
        push    0xA000
        pop     es                      ; ES = screen
        xor     si, si
        xor     di, di
        mov     cx, 16000
        rep movsd                       ; 16000 x 4 bytes = 64000 pixels
        push    ss
        pop     ds                      ; DS = 0 again
        jmp     frame

; ---- constants -----------------------------------------------------------------
kturn:  dd 0.00306796158                ; 2*pi / 2048, as a 32-bit float
k127:   dw 127
; base colours (red, green, blue; 0..63) for families 1..7
base:   db 28, 44, 63                   ; 1 sky
        db 10, 30, 60                   ; 2 sea
        db 60, 54, 36                   ; 3 sand
        db 24, 50, 16                   ; 4 grass
        db 14, 38, 14                   ; 5 forest
        db 44, 36, 28                   ; 6 rock
        db 63, 63, 63                   ; 7 snow

; ---- pad to 510 bytes, then the two-byte signature the BIOS looks for ----------
; (The Makefile also assembles with -DCODE_ONLY, which leaves the padding off,
; simply to measure how many bytes the program itself takes.)
%ifndef CODE_ONLY
        times 510-($-$$) db 0           ; zeros up to byte 510. If the code is
                                        ; too long this count goes negative and
                                        ; NASM refuses to build: a free size check
        dw 0xAA55                       ; stored low byte first: 55 AA
%endif
