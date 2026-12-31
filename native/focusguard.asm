; deepfox focus guard
; --------------------------------------------------------------------------
; x64 thunks that the in-process agent installs into xul.dll's delay-load
; import table for user32.dll. They sit between Gecko's widget code and the
; five Win32 calls that can move a window in front of the user or take the
; keyboard away from another application:
;
;   ShowWindow, SetWindowPos, SetForegroundWindow, BringWindowToTop,
;   FlashWindowEx
;
; While another application owns the foreground, every call is rewritten to
; its non-activating form and new top-level windows are shown at the bottom
; of the Z order. While a deepfox window owns the foreground (the user is
; looking at it), the calls pass through untouched.
;
; Layout: one RW data page followed by one RX code page. All references are
; RIP-relative, so the blob can be copied to any address.
;
; Build:  nasm -f bin native/focusguard.asm -o native/focusguard.bin
;         node native/embed.mjs        (regenerates agent/FocusGuardBlob.sys.mjs)
; --------------------------------------------------------------------------
bits 64
default rel
org 0

; ---------------- data page (read/write) ----------------------------------
orig_ShowWindow:              dq 0    ; 0x00
orig_SetWindowPos:            dq 0    ; 0x08
orig_SetForegroundWindow:     dq 0    ; 0x10
orig_BringWindowToTop:        dq 0    ; 0x18
orig_FlashWindowEx:           dq 0    ; 0x20
fn_GetForegroundWindow:       dq 0    ; 0x28
fn_GetWindowThreadProcessId:  dq 0    ; 0x30
fn_IsWindowVisible:           dq 0    ; 0x38
fn_GetWindowLongPtrW:         dq 0    ; 0x40
our_pid:                      dq 0    ; 0x48
guard_mode:                   dq 0    ; 0x50  0 = pass through
                                      ;       1 = guard while another app is foreground
                                      ;       2 = always guard
cnt_show:                     dq 0    ; 0x58  calls rewritten, per hook
cnt_pos:                      dq 0    ; 0x60
cnt_fg:                       dq 0    ; 0x68
cnt_top:                      dq 0    ; 0x70
cnt_flash:                    dq 0    ; 0x78
entry_table:                          ; 0x80  code offsets, same order as orig_*
    dd hook_ShowWindow
    dd hook_SetWindowPos
    dd hook_SetForegroundWindow
    dd hook_BringWindowToTop
    dd hook_FlashWindowEx
    dd 0
; nCmdShow -> non-activating equivalent, indexed by nCmdShow (0..11)
;   SW_HIDE 0            -> 0
;   SW_SHOWNORMAL 1      -> SW_SHOWNOACTIVATE 4
;   SW_SHOWMINIMIZED 2   -> SW_SHOWMINNOACTIVE 7
;   SW_SHOWMAXIMIZED 3   -> SW_SHOWNOACTIVATE 4   (no non-activating maximise exists)
;   SW_SHOWNOACTIVATE 4  -> 4
;   SW_SHOW 5            -> SW_SHOWNA 8
;   SW_MINIMIZE 6        -> SW_SHOWMINNOACTIVE 7  (6 would activate the next window)
;   SW_SHOWMINNOACTIVE 7 -> 7
;   SW_SHOWNA 8          -> 8
;   SW_RESTORE 9         -> SW_SHOWNOACTIVATE 4
;   SW_SHOWDEFAULT 10    -> SW_SHOWNOACTIVATE 4
;   SW_FORCEMINIMIZE 11  -> 11
showmap:                              ; 0x98
    db 0, 4, 7, 4, 4, 8, 7, 7, 8, 4, 4, 11

times 0x1000 - ($ - $$) db 0

; ---------------- code page (read/execute) --------------------------------

; eax = 1 when the pending call must be neutralised, else 0.
; Clobbers volatile registers. Caller's stack must be 16-byte aligned.
should_guard:
    mov     rax, [guard_mode]
    test    rax, rax
    jz      .no
    cmp     rax, 2
    je      .yes
    sub     rsp, 0x28
    call    [fn_GetForegroundWindow]
    test    rax, rax
    jz      .yes_pop
    mov     dword [rsp+0x20], 0
    mov     rcx, rax
    lea     rdx, [rsp+0x20]
    call    [fn_GetWindowThreadProcessId]
    mov     eax, [rsp+0x20]
    cmp     eax, dword [our_pid]
    je      .no_pop
.yes_pop:
    add     rsp, 0x28
.yes:
    mov     eax, 1
    ret
.no_pop:
    add     rsp, 0x28
.no:
    xor     eax, eax
    ret

; BOOL ShowWindow(HWND rcx, int edx)
    align 16
hook_ShowWindow:
    push    rbx
    push    rsi
    sub     rsp, 0x48
    mov     rbx, rcx
    mov     esi, edx
    call    should_guard
    test    eax, eax
    jz      .pass
    cmp     esi, 11
    ja      .pass
    lea     rax, [showmap]
    movzx   esi, byte [rax+rsi]
    cmp     esi, 4
    je      .bottom
    cmp     esi, 8
    jne     .count
.bottom:
    ; A hidden top-level window is about to appear: park it at the bottom of
    ; the Z order first so that it comes up behind whatever the user is doing.
    mov     rcx, rbx
    call    [fn_IsWindowVisible]
    test    eax, eax
    jnz     .count
    mov     rcx, rbx
    mov     edx, -16                ; GWL_STYLE
    call    [fn_GetWindowLongPtrW]
    test    eax, 0x40000000         ; WS_CHILD
    jnz     .count
    mov     rcx, rbx
    mov     edx, 1                  ; HWND_BOTTOM
    xor     r8d, r8d
    xor     r9d, r9d
    mov     dword [rsp+0x20], 0
    mov     dword [rsp+0x28], 0
    mov     dword [rsp+0x30], 0x13  ; SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE
    call    [orig_SetWindowPos]
.count:
    lock inc qword [cnt_show]
.pass:
    mov     rcx, rbx
    mov     edx, esi
    add     rsp, 0x48
    pop     rsi
    pop     rbx
    jmp     [orig_ShowWindow]

; BOOL SetWindowPos(HWND rcx, HWND rdx, int r8d, int r9d, int cx, int cy, UINT uFlags)
;   on entry: [rsp+0x28] = cx, [rsp+0x30] = cy, [rsp+0x38] = uFlags
    align 16
hook_SetWindowPos:
    cmp     qword [guard_mode], 0
    je      .pass
    mov     [rsp+0x08], rcx         ; home space belongs to the callee
    mov     [rsp+0x10], rdx
    mov     [rsp+0x18], r8
    mov     [rsp+0x20], r9
    sub     rsp, 0x28
    call    should_guard
    add     rsp, 0x28
    mov     rcx, [rsp+0x08]
    mov     rdx, [rsp+0x10]
    mov     r8,  [rsp+0x18]
    mov     r9,  [rsp+0x20]
    test    eax, eax
    jz      .pass
    mov     eax, [rsp+0x38]
    mov     r10d, eax               ; remember the original flags
    mov     r11, rdx                ; and the original insert-after
    or      eax, 0x10               ; SWP_NOACTIVATE
    test    eax, 0x04               ; SWP_NOZORDER
    jnz     .store
    test    rdx, rdx                ; HWND_TOP
    jz      .bottom
    cmp     rdx, -1                 ; HWND_TOPMOST
    jne     .store
.bottom:
    mov     edx, 1                  ; HWND_BOTTOM
.store:
    mov     [rsp+0x38], eax
    cmp     eax, r10d
    jne     .count
    cmp     rdx, r11
    je      .pass
.count:
    lock inc qword [cnt_pos]
.pass:
    jmp     [orig_SetWindowPos]

; BOOL SetForegroundWindow(HWND rcx)
    align 16
hook_SetForegroundWindow:
    cmp     qword [guard_mode], 0
    je      .pass
    mov     [rsp+0x08], rcx
    sub     rsp, 0x28
    call    should_guard
    add     rsp, 0x28
    mov     rcx, [rsp+0x08]
    test    eax, eax
    jz      .pass
    lock inc qword [cnt_fg]
    mov     eax, 1                  ; report success, do nothing
    ret
.pass:
    jmp     [orig_SetForegroundWindow]

; BOOL BringWindowToTop(HWND rcx)
    align 16
hook_BringWindowToTop:
    cmp     qword [guard_mode], 0
    je      .pass
    mov     [rsp+0x08], rcx
    sub     rsp, 0x28
    call    should_guard
    add     rsp, 0x28
    mov     rcx, [rsp+0x08]
    test    eax, eax
    jz      .pass
    lock inc qword [cnt_top]
    mov     eax, 1
    ret
.pass:
    jmp     [orig_BringWindowToTop]

; BOOL FlashWindowEx(PFLASHWINFO rcx) - a flashing taskbar button is a
; distraction whether or not we own the foreground, so it is always dropped.
    align 16
hook_FlashWindowEx:
    cmp     qword [guard_mode], 0
    je      .pass
    lock inc qword [cnt_flash]
    xor     eax, eax
    ret
.pass:
    jmp     [orig_FlashWindowEx]

code_end:
