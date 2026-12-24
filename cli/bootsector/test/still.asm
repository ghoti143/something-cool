; A boot sector that draws a colourful picture and then freezes: the emulator
; test must notice that nothing moves.
        bits 16
        org 0x7C00
        mov     ax, 0x13        ; 320x200, 256 colours
        int     0x10
        push    0xA000
        pop     es              ; ES = screen
        xor     di, di
fill:   mov     ax, di          ; colour = low byte of the pixel's address:
        stosb                   ;   diagonal stripes in all 256 BIOS colours
        cmp     di, 64000
        jb      fill
hang:   hlt
        jmp     hang
        times 510-($-$$) db 0
        dw 0xAA55
