"""Observe the foreground while test/visible.mjs drives a real Firefox.

Test-only Win32 *observation*, not UI automation: no keyboard/mouse injection,
accessibility API, window activation or focus restoration. Requires Python 3
(no packages) and Node on PATH. Do not intentionally focus a Deepfox window
while this test runs; that would count as a foreground violation.

    python test/foreground.py
"""
import ctypes
from ctypes import wintypes as W
import os
import subprocess
import sys
import time

if sys.platform != "win32":
    raise SystemExit("Windows only")
sys.stdout.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
u = ctypes.WinDLL("user32", use_last_error=True)
k = ctypes.WinDLL("kernel32", use_last_error=True)
u.GetForegroundWindow.restype = W.HWND
u.GetTopWindow.restype = W.HWND
u.GetWindow.argtypes = [W.HWND, W.UINT]
u.GetWindow.restype = W.HWND
u.GetWindowThreadProcessId.argtypes = [W.HWND, ctypes.POINTER(W.DWORD)]
k.OpenProcess.argtypes = [W.DWORD, W.BOOL, W.DWORD]
k.OpenProcess.restype = W.HANDLE
k.QueryFullProcessImageNameW.argtypes = [W.HANDLE, W.DWORD, W.LPWSTR, ctypes.POINTER(W.DWORD)]
k.CloseHandle.argtypes = [W.HANDLE]
try:
    u.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))  # test metrics in physical pixels
except Exception:
    pass
marker = os.sep.join(["", "deepfox", "runtime", ""])
exe_cache = {}

def pid_of(h):
    p = W.DWORD()
    u.GetWindowThreadProcessId(h, ctypes.byref(p))
    return p.value

def is_deepfox(h):
    if not h:
        return False
    pid = pid_of(h)
    if pid not in exe_cache:
        exe_cache[pid] = ""
        proc = k.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if proc:
            try:
                buf = ctypes.create_unicode_buffer(32768)
                n = W.DWORD(len(buf))
                if k.QueryFullProcessImageNameW(proc, 0, buf, ctypes.byref(n)):
                    exe_cache[pid] = buf.value.lower()
            finally:
                k.CloseHandle(proc)
    return marker in exe_cache[pid]

def title(h):
    buf = ctypes.create_unicode_buffer(128)
    u.GetWindowTextW(W.HWND(h), buf, len(buf))
    return buf.value

def visible_order():
    windows = []
    h = u.GetTopWindow(None)
    while h:
        if u.IsWindowVisible(W.HWND(h)):
            windows.append(h)
        h = u.GetWindow(h, 2)  # GW_HWNDNEXT
    return windows

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
print("[foreground] Watching only; other apps may remain in use. Do not manually focus the test Firefox.")
child = subprocess.Popen(["node", os.path.join(root, "test", "visible.mjs")], cwd=root, stdout=sys.stdout, stderr=sys.stderr, creationflags=subprocess.CREATE_NO_WINDOW)
started = time.monotonic()
violations = []
last_fg = None
seen = set()
try:
    while child.poll() is None:
        h = u.GetForegroundWindow()
        if h != last_fg:
            last_fg = h
            if is_deepfox(h):
                violations.append(h)
                print("FAIL: Deepfox became foreground:", title(h))
        for idx, hwnd in enumerate(visible_order()):
            if hwnd not in seen and is_deepfox(hwnd):
                seen.add(hwnd)
                print("[foreground] new Deepfox window, Z-order index", idx, "(0=front):", title(hwnd))
        if time.monotonic() - started > 150:
            child.terminate()
            raise RuntimeError("visible test exceeded 150 seconds")
        time.sleep(0.005)
    rc = child.wait(timeout=5)
    print("[foreground] Deepfox foreground violations:", len(violations), "; windows observed:", len(seen))
    if rc or violations:
        raise SystemExit(1)
    print("foreground preservation check passed")
finally:
    if child.poll() is None:
        child.terminate()
        child.wait(timeout=10)
