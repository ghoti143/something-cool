; A boot sector that is valid but does nothing: the emulator test must reject it.
        bits 16
        org 0x7C00
hang:   hlt                     ; sleep ...
        jmp     hang            ; ... for ever, still in the BIOS text mode
        times 510-($-$$) db 0
        dw 0xAA55
