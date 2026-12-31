"""Unit test for native/focusguard.bin.

Loads the thunk blob into this process, points every slot at a Python stub and
checks what each hook forwards. No real window is touched.

    python test/focusguard_test.py
"""
import ctypes, os, struct, sys
from ctypes import wintypes

HERE = os.path.dirname(os.path.abspath(__file__))
blob = open(os.path.join(HERE, "..", "native", "focusguard.bin"), "rb").read()

k32 = ctypes.WinDLL("kernel32", use_last_error=True)
k32.VirtualAlloc.restype = ctypes.c_void_p
k32.VirtualAlloc.argtypes = [ctypes.c_void_p, ctypes.c_size_t, wintypes.DWORD, wintypes.DWORD]
base = k32.VirtualAlloc(None, 0x2000, 0x3000, 0x40)  # RWX is fine for a test harness
ctypes.memmove(base, blob, len(blob))

calls = []
state = {"fg": 0x1111, "fg_pid": 999, "visible": 0, "style": 0}
P = ctypes.c_void_p
I = ctypes.c_int

@ctypes.WINFUNCTYPE(I, P, I)
def o_show(h, cmd): calls.append(("ShowWindow", h, cmd)); return 1
@ctypes.WINFUNCTYPE(I, P, P, I, I, I, I, ctypes.c_uint)
def o_pos(h, after, x, y, cx, cy, fl): calls.append(("SetWindowPos", h, after, x, y, cx, cy, fl)); return 1
@ctypes.WINFUNCTYPE(I, P)
def o_fg(h): calls.append(("SetForegroundWindow", h)); return 7
@ctypes.WINFUNCTYPE(I, P)
def o_top(h): calls.append(("BringWindowToTop", h)); return 7
@ctypes.WINFUNCTYPE(I, P)
def o_flash(p): calls.append(("FlashWindowEx", p)); return 7
@ctypes.WINFUNCTYPE(P)
def f_getfg(): return state["fg"]
@ctypes.WINFUNCTYPE(ctypes.c_uint, P, ctypes.POINTER(ctypes.c_uint))
def f_pid(h, out):
    out[0] = state["fg_pid"]; return 1
@ctypes.WINFUNCTYPE(I, P)
def f_vis(h): return state["visible"]
@ctypes.WINFUNCTYPE(ctypes.c_longlong, P, I)
def f_style(h, idx):
    assert idx == -16, idx
    return state["style"]

keep = [o_show, o_pos, o_fg, o_top, o_flash, f_getfg, f_pid, f_vis, f_style]
for i, fn in enumerate(keep):
    ctypes.memmove(base + i * 8, struct.pack("<Q", ctypes.cast(fn, ctypes.c_void_p).value), 8)
OUR_PID = 4242
ctypes.memmove(base + 0x48, struct.pack("<Q", OUR_PID), 8)

def mode(m): ctypes.memmove(base + 0x50, struct.pack("<Q", m), 8)
def counters(): return struct.unpack("<5Q", ctypes.string_at(base + 0x58, 40))
entries = struct.unpack("<5I", ctypes.string_at(base + 0x80, 20))
h_show = ctypes.WINFUNCTYPE(I, P, I)(base + entries[0])
h_pos = ctypes.WINFUNCTYPE(I, P, P, I, I, I, I, ctypes.c_uint)(base + entries[1])
h_fg = ctypes.WINFUNCTYPE(I, P)(base + entries[2])
h_top = ctypes.WINFUNCTYPE(I, P)(base + entries[3])
h_flash = ctypes.WINFUNCTYPE(I, P)(base + entries[4])

fails = 0
def check(name, got, want):
    global fails
    ok = got == want
    if not ok: fails += 1
    print(("ok   " if ok else "FAIL ") + name + ("" if ok else "\n       got  %r\n       want %r" % (got, want)))

def run(fn, *a):
    calls.clear(); r = fn(*a); return r, list(calls)

H = 0xABC0
TOPMOST = ctypes.c_void_p(-1).value

mode(0)
check("mode0 ShowWindow passes through", run(h_show, H, 1), (1, [("ShowWindow", H, 1)]))
check("mode0 SetWindowPos passes through", run(h_pos, H, None, 1, 2, 3, 4, 0x40), (1, [("SetWindowPos", H, None, 1, 2, 3, 4, 0x40)]))
check("mode0 SetForegroundWindow passes through", run(h_fg, H), (7, [("SetForegroundWindow", H)]))
check("mode0 BringWindowToTop passes through", run(h_top, H), (7, [("BringWindowToTop", H)]))
check("mode0 FlashWindowEx passes through", run(h_flash, H), (7, [("FlashWindowEx", H)]))
check("mode0 counters untouched", counters(), (0, 0, 0, 0, 0))

mode(2)
state.update(visible=0, style=0)
check("guard: hidden top-level SW_SHOWNORMAL -> bottom, then SW_SHOWNOACTIVATE",
      run(h_show, H, 1), (1, [("SetWindowPos", H, 1, 0, 0, 0, 0, 0x13), ("ShowWindow", H, 4)]))
check("guard: hidden top-level SW_SHOW -> bottom, then SW_SHOWNA",
      run(h_show, H, 5), (1, [("SetWindowPos", H, 1, 0, 0, 0, 0, 0x13), ("ShowWindow", H, 8)]))
state.update(visible=1)
check("guard: visible window SW_SHOWMAXIMIZED -> SW_SHOWNOACTIVATE, no reorder", run(h_show, H, 3), (1, [("ShowWindow", H, 4)]))
check("guard: SW_RESTORE -> SW_SHOWNOACTIVATE", run(h_show, H, 9), (1, [("ShowWindow", H, 4)]))
check("guard: SW_MINIMIZE -> SW_SHOWMINNOACTIVE", run(h_show, H, 6), (1, [("ShowWindow", H, 7)]))
check("guard: SW_SHOWMINIMIZED -> SW_SHOWMINNOACTIVE", run(h_show, H, 2), (1, [("ShowWindow", H, 7)]))
check("guard: SW_HIDE unchanged", run(h_show, H, 0), (1, [("ShowWindow", H, 0)]))
check("guard: unknown nCmdShow unchanged", run(h_show, H, 99), (1, [("ShowWindow", H, 99)]))
state.update(visible=0, style=0x40000000)
check("guard: hidden child window is shown but never reordered", run(h_show, H, 1), (1, [("ShowWindow", H, 4)]))
state.update(style=0)

check("guard: SetWindowPos(HWND_TOP, SHOWWINDOW) -> HWND_BOTTOM + NOACTIVATE",
      run(h_pos, H, None, 1, 2, 3, 4, 0x40), (1, [("SetWindowPos", H, 1, 1, 2, 3, 4, 0x50)]))
check("guard: SetWindowPos(HWND_TOPMOST) -> HWND_BOTTOM + NOACTIVATE",
      run(h_pos, H, TOPMOST, 0, 0, 0, 0, 0x43), (1, [("SetWindowPos", H, 1, 0, 0, 0, 0, 0x53)]))
check("guard: SetWindowPos relative to another window keeps its anchor",
      run(h_pos, H, 0x777, 0, 0, 0, 0, 0x03), (1, [("SetWindowPos", H, 0x777, 0, 0, 0, 0, 0x13)]))
check("guard: SetWindowPos with NOZORDER keeps HWND_TOP, gains NOACTIVATE",
      run(h_pos, H, None, 5, 6, 7, 8, 0x04), (1, [("SetWindowPos", H, None, 5, 6, 7, 8, 0x14)]))
check("guard: negative coordinates survive", run(h_pos, H, 0x777, -1920, -5, 800, 600, 0x14),
      (1, [("SetWindowPos", H, 0x777, -1920, -5, 800, 600, 0x14)]))
check("guard: SetForegroundWindow swallowed, reports success", run(h_fg, H), (1, []))
check("guard: BringWindowToTop swallowed, reports success", run(h_top, H), (1, []))
check("guard: FlashWindowEx swallowed", run(h_flash, H), (0, []))

mode(1)
state.update(fg=0x1111, fg_pid=OUR_PID, visible=0)
check("mode1, we own the foreground: ShowWindow passes through", run(h_show, H, 1), (1, [("ShowWindow", H, 1)]))
check("mode1, we own the foreground: SetWindowPos passes through", run(h_pos, H, None, 1, 2, 3, 4, 0x40), (1, [("SetWindowPos", H, None, 1, 2, 3, 4, 0x40)]))
check("mode1, we own the foreground: SetForegroundWindow passes through", run(h_fg, H), (7, [("SetForegroundWindow", H)]))
check("mode1: FlashWindowEx is dropped even then", run(h_flash, H), (0, []))
state.update(fg_pid=31337)
check("mode1, another app is foreground: ShowWindow guarded",
      run(h_show, H, 1), (1, [("SetWindowPos", H, 1, 0, 0, 0, 0, 0x13), ("ShowWindow", H, 4)]))
check("mode1, another app is foreground: SetForegroundWindow swallowed", run(h_fg, H), (1, []))
state.update(fg=0)
check("mode1, no foreground window at all: guarded", run(h_fg, H), (1, []))

c = counters()
check("counters moved for every rewritten call", all(v > 0 for v in c), True)
print("counters show/pos/fg/top/flash =", c)
print("FAILED %d" % fails if fails else "all focus guard thunk checks passed")
sys.exit(1 if fails else 0)
