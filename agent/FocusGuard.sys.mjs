/* deepfox focus guard — installs the thunks from native/focusguard.asm into
 * xul.dll's delay-load import table for user32.dll, from inside the Firefox
 * parent process.
 *
 * Gecko's Windows widget code reaches user32 through those import slots, so
 * these thunks neutralise those calls during normal window creation,
 * window.focus(), getAttention(), popups and restore operations while the
 * user is working in another application. They do not instrument external
 * applications or native UI created internally by Windows/COM.
 */
import { ctypes } from "resource://gre/modules/ctypes.sys.mjs";
import { BLOB } from "resource://deepfox/FocusGuardBlob.sys.mjs";

const ABI = ctypes.winapi_abi;
const PTR = ctypes.voidptr_t;
const MEM_COMMIT_RESERVE = 0x3000;
const PAGE_READWRITE = 0x04;
const PAGE_EXECUTE_READ = 0x20;

let k32 = null;
let u32 = null;
const fn = {};

function libs() {
  if (k32) {
    return;
  }
  k32 = ctypes.open("kernel32.dll");
  u32 = ctypes.open("user32.dll");
  const d = (lib, name, ret, ...args) => (fn[name] = lib.declare(name, ABI, ret, ...args));
  d(k32, "GetModuleHandleW", PTR, ctypes.char16_t.ptr);
  d(k32, "GetProcAddress", PTR, PTR, ctypes.char.ptr);
  d(k32, "VirtualAlloc", PTR, PTR, ctypes.size_t, ctypes.uint32_t, ctypes.uint32_t);
  d(k32, "VirtualProtect", ctypes.int32_t, PTR, ctypes.size_t, ctypes.uint32_t, ctypes.uint32_t.ptr);
  d(k32, "FlushInstructionCache", ctypes.int32_t, PTR, PTR, ctypes.size_t);
  d(k32, "GetCurrentProcess", PTR);
  d(k32, "GetCurrentProcessId", ctypes.uint32_t);
  d(k32, "TerminateProcess", ctypes.int32_t, PTR, ctypes.uint32_t);
  d(u32, "GetForegroundWindow", PTR);
  d(u32, "GetWindowThreadProcessId", ctypes.uint32_t, PTR, ctypes.uint32_t.ptr);
  d(u32, "IsWindowVisible", ctypes.int32_t, PTR);
  d(u32, "IsIconic", ctypes.int32_t, PTR);
  d(u32, "IsZoomed", ctypes.int32_t, PTR);
}

// ---- raw memory helpers (addresses are BigInt) ---------------------------
const toBig = p => BigInt(ctypes.cast(p, ctypes.uintptr_t).value.toString());
const at = (addr, type) => ctypes.cast(ctypes.uintptr_t(addr.toString()), type.ptr);
const toPtr = addr => ctypes.cast(ctypes.uintptr_t(addr.toString()), PTR);
const readU16 = addr => at(addr, ctypes.uint16_t).contents;
const readU32 = addr => at(addr, ctypes.uint32_t).contents;
const readU64 = addr => BigInt(at(addr, ctypes.uint64_t).contents.toString());
const writeU64 = (addr, value) => {
  at(addr, ctypes.uint64_t).contents = ctypes.UInt64(value.toString());
};
const readCString = addr => at(addr, ctypes.char).readString();
const hexBytes = hex => hex.match(/../g).map(b => parseInt(b, 16));

const state = {
  installed: false,
  base: 0n, // address of the thunk blob
  slots: {}, // import name -> address of xul.dll's delay IAT slot
  thunks: {}, // import name -> address of our thunk
  originals: {}, // import name -> real user32 entry point
  error: null,
};

/** Locate xul.dll's delay-load import slots for the given user32 functions. */
function findDelayImportSlots(moduleName, dllName, wanted) {
  const base = toBig(fn.GetModuleHandleW(moduleName));
  if (!base) {
    throw new Error(`${moduleName} is not loaded`);
  }
  const pe = base + BigInt(readU32(base + 0x3cn));
  const opt = pe + 24n;
  if (readU16(opt) !== 0x20b) {
    throw new Error("not a PE32+ image");
  }
  // IMAGE_DIRECTORY_ENTRY_DELAY_IMPORT = 13
  const delayRva = readU32(opt + 112n + 13n * 8n);
  if (!delayRva) {
    throw new Error("image has no delay-load imports");
  }
  const found = {};
  for (let desc = base + BigInt(delayRva); ; desc += 32n) {
    const nameRva = readU32(desc + 4n);
    if (!nameRva) {
      break;
    }
    if (readCString(base + BigInt(nameRva)).toLowerCase() !== dllName) {
      continue;
    }
    if (!(readU32(desc) & 1)) {
      throw new Error("delay-load descriptor is not RVA based");
    }
    const iat = base + BigInt(readU32(desc + 12n));
    const names = base + BigInt(readU32(desc + 16n));
    for (let i = 0n; ; i++) {
      const entry = readU64(names + i * 8n);
      if (!entry) {
        break;
      }
      if (entry >> 63n) {
        continue; // imported by ordinal
      }
      const name = readCString(base + (entry & 0x7fffffffn) + 2n);
      if (wanted.includes(name)) {
        found[name] = iat + i * 8n;
      }
    }
  }
  return found;
}

export const FocusGuard = {
  MODE_OFF: 0,
  MODE_BACKGROUND: 1, // guard while another application owns the foreground
  MODE_ALWAYS: 2,

  get installed() {
    return state.installed;
  },

  /**
   * Install the thunks. Must run before the first window is created.
   * Throws if anything is off; nothing is patched in that case.
   */
  install(mode = 1) {
    if (state.installed) {
      this.setMode(mode);
      return;
    }
    if (Services.appinfo.OS !== "WINNT" || !/^x86_64/.test(Services.appinfo.XPCOMABI)) {
      throw new Error(`focus guard supports Windows x64 only (this is ${Services.appinfo.XPCOMABI})`);
    }
    libs();
    const user32 = fn.GetModuleHandleW("user32.dll");
    const resolve = name => {
      const p = toBig(fn.GetProcAddress(user32, name));
      if (!p) {
        throw new Error(`user32!${name} not found`);
      }
      return p;
    };

    const slots = findDelayImportSlots("xul.dll", "user32.dll", BLOB.hooked);
    for (const name of BLOB.hooked) {
      if (!slots[name]) {
        throw new Error(`xul.dll does not delay-import user32!${name}`);
      }
    }

    const base = toBig(fn.VirtualAlloc(null, BLOB.size, MEM_COMMIT_RESERVE, PAGE_READWRITE));
    if (!base) {
      throw new Error("VirtualAlloc failed");
    }
    const mem = at(base, ctypes.uint8_t.array(BLOB.size)).contents;
    hexBytes(BLOB.data).forEach((b, i) => (mem[i] = b));
    hexBytes(BLOB.code).forEach((b, i) => (mem[BLOB.codeOffset + i] = b));

    const originals = {};
    for (const name of [
      ...BLOB.hooked,
      "GetForegroundWindow",
      "GetWindowThreadProcessId",
      "IsWindowVisible",
      "GetWindowLongPtrW",
    ]) {
      originals[name] = resolve(name);
      writeU64(base + BigInt(BLOB.slots[name]), originals[name]);
    }
    writeU64(base + BigInt(BLOB.slots.pid), BigInt(fn.GetCurrentProcessId()));
    writeU64(base + BigInt(BLOB.slots.mode), BigInt(mode));

    const old = ctypes.uint32_t(0);
    if (!fn.VirtualProtect(toPtr(base + BigInt(BLOB.codeOffset)), 0x1000, PAGE_EXECUTE_READ, old.address())) {
      throw new Error("VirtualProtect failed");
    }
    fn.FlushInstructionCache(fn.GetCurrentProcess(), toPtr(base + BigInt(BLOB.codeOffset)), 0x1000);

    const thunks = {};
    BLOB.hooked.forEach((name, i) => {
      thunks[name] = base + BigInt(readU32(base + BigInt(BLOB.slots.entries + i * 4)));
    });

    // Point of no return: swing the import slots. They live in xul.dll's
    // writable .data section, and an aligned 8-byte store is atomic.
    for (const name of BLOB.hooked) {
      writeU64(slots[name], thunks[name]);
    }
    Object.assign(state, { installed: true, base, slots, thunks, originals, error: null });
  },

  /** Re-point any import slot that something else has overwritten. */
  verify() {
    if (!state.installed) {
      return 0;
    }
    let repaired = 0;
    for (const name of BLOB.hooked) {
      if (readU64(state.slots[name]) !== state.thunks[name]) {
        writeU64(state.slots[name], state.thunks[name]);
        repaired++;
      }
    }
    return repaired;
  },

  setMode(mode) {
    if (!state.installed) {
      throw new Error("focus guard is not installed");
    }
    writeU64(state.base + BigInt(BLOB.slots.mode), BigInt(mode));
  },

  get mode() {
    return state.installed ? Number(readU64(state.base + BigInt(BLOB.slots.mode))) : 0;
  },

  /** How many calls each thunk has rewritten so far. */
  counters() {
    if (!state.installed) {
      return null;
    }
    const c = i => Number(readU64(state.base + BigInt(BLOB.slots.counters + i * 8)));
    return {
      ShowWindow: c(0),
      SetWindowPos: c(1),
      SetForegroundWindow: c(2),
      BringWindowToTop: c(3),
      FlashWindowEx: c(4),
    };
  },

  status() {
    return {
      installed: state.installed,
      mode: ["off", "background", "always"][this.mode] ?? this.mode,
      rewritten: this.counters(),
      error: state.error,
    };
  },

  /** True when one of this process's windows is the OS foreground window. */
  ownsForeground() {
    libs();
    const hwnd = fn.GetForegroundWindow();
    if (hwnd.isNull()) {
      return false;
    }
    const pid = ctypes.uint32_t(0);
    fn.GetWindowThreadProcessId(hwnd, pid.address());
    return pid.value === fn.GetCurrentProcessId();
  },

  /** OS-level state of a native window handle given as "0x..." string. */
  nativeState(handle) {
    libs();
    const hwnd = toPtr(BigInt(handle));
    return {
      visible: !!fn.IsWindowVisible(hwnd),
      minimized: !!fn.IsIconic(hwnd),
      maximized: !!fn.IsZoomed(hwnd),
      foreground: toBig(fn.GetForegroundWindow()) === BigInt(handle),
    };
  },

  /** Last resort for "must not show a window": leave before one exists. */
  terminateProcess(code) {
    libs();
    fn.TerminateProcess(fn.GetCurrentProcess(), code);
  },

  noteError(e) {
    state.error = String(e);
  },
};
