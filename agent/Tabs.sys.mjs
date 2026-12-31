/* deepfox agent — windows, tabs, navigation, screenshots, modal dialogs. */
import { Core, DeepfoxError } from "resource://deepfox/Core.sys.mjs";
import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  BrowserWindowTracker: "resource:///modules/BrowserWindowTracker.sys.mjs",
  FocusGuard: "resource://deepfox/FocusGuard.sys.mjs",
  Net: "resource://deepfox/Net.sys.mjs",
  ctypes: "resource://gre/modules/ctypes.sys.mjs",
});

const WPL = Ci.nsIWebProgressListener;
const XHTML = "http://www.w3.org/1999/xhtml";
const COMMON_DIALOG = "chrome://global/content/commonDialog.xhtml";

// ---------------------------------------------------------------- loading

/**
 * Watch a tab for a top-level document load. Create it *before* triggering
 * the action that may navigate; then ask whether a load started and wait for
 * it to finish.
 */
export class LoadWatcher {
  constructor(t) {
    this.t = t;
    this.started = false;
    this.finished = false;
    this.status = 0;
    this.waiters = [];
    this.commits = [];
    this.listener = {
      onStateChange: (browser, webProgress, request, flags, status) => {
        if (browser !== t.browser || !webProgress.isTopLevel || !(flags & WPL.STATE_IS_NETWORK)) {
          return;
        }
        if (flags & WPL.STATE_START) {
          this.started = true;
          this.finished = false;
          this.committed = false;
          clearTimeout(this.abortTimer);
        } else if (flags & WPL.STATE_STOP && this.started) {
          const done = () => {
            this.finished = true;
            this.status = status;
            this.wake("load");
          };
          if (status === Cr.NS_BINDING_ABORTED || !this.committed) {
            // Process swaps report an intermediate STOP (sometimes NS_OK!)
            // before starting the real load. Do not resolve until a document
            // committed, unless this was a genuine abort with no follow-up.
            clearTimeout(this.abortTimer);
            this.abortTimer = setTimeout(done, 600);
          } else {
            done();
          }
        }
      },
      onLocationChange: (browser, webProgress, request, location, flags) => {
        if (browser !== t.browser || !webProgress.isTopLevel) {
          return;
        }
        if (flags & WPL.LOCATION_CHANGE_SAME_DOCUMENT) {
          this.sameDocument = true;
          this.wake("same-document");
        } else {
          this.committed = true;
          for (const go of this.commits.splice(0)) {
            go();
          }
          if (flags & WPL.LOCATION_CHANGE_ERROR_PAGE) {
            // Some rejected loads have no subsequent network STOP.
            this.finished = true;
            this.wake("load");
          }
        }
      },
    };
    t.gBrowser.addTabsProgressListener(this.listener);
  }

  wake(event) {
    for (const w of this.waiters.splice(0)) {
      w(event);
    }
  }

  /** Resolves when the new document has replaced the old one. */
  commit() {
    return this.committed ? Promise.resolve() : new Promise(resolve => this.commits.push(resolve));
  }

  /**
   * Like wait(), but also resolves, with "ready", as soon as the page can be
   * read and used. Adverts and pictures keep many a page "loading" for ten
   * seconds more.
   */
  usable(timeout) {
    let over = false;
    const loaded = this.wait(timeout).then(event => {
      over = true;
      return event;
    });
    const usable = (async () => {
      await this.commit();
      while (!over) {
        try {
          const { value } = await this.t.browser.browsingContext.currentWindowGlobal.getActor("Deepfox").sendQuery("quiet", { max: timeout });
          if (value?.ready && !lazy.Net.busy(this.t.id)) {
            return "ready";
          }
        } catch (e) {
          // Replaced by yet another document.
        }
        await Core.sleep(50);
      }
      return loaded;
    })();
    return Promise.race([loaded, usable]);
  }

  /** Resolves with "load", "same-document" or "timeout". */
  wait(timeout) {
    if (this.finished) {
      return Promise.resolve("load");
    }
    if (this.sameDocument && !this.started) {
      return Promise.resolve("same-document");
    }
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter(w => w !== done);
        resolve("timeout");
      }, timeout);
      const done = event => {
        clearTimeout(timer);
        resolve(event);
      };
      this.waiters.push(done);
    });
  }

  stop() {
    clearTimeout(this.abortTimer);
    try {
      this.t.gBrowser.removeTabsProgressListener(this.listener);
    } catch (e) {}
  }
}

/** Wait until a tab's page has stopped changing, or starts to load, at most `max` ms. */
export async function untilQuiet(t, quiet, max, watcher = null) {
  const end = Date.now() + max;
  let calm = 2; // looks in a row at which nothing went on
  for (;;) {
    let r = null;
    try {
      const query = t.browser.browsingContext.currentWindowGlobal.getActor("Deepfox").sendQuery("quiet", { quiet, max: Math.max(0, end - Date.now()) });
      ({ value: r } = await Core.withTimeout(query, max + 2000, "waiting for the page to settle"));
    } catch (e) {
      // Navigating: the next document will tell.
    }
    // What a request brought needs a moment to show, hence the second look.
    calm = lazy.Net.busy(t.id) ? 0 : r?.quiet ? calm + 1 : Math.min(calm, 1);
    if (watcher?.started || Date.now() >= end || calm > 1) {
      return;
    }
    await Core.sleep(50);
  }
}

/** URL, title and (if any) the browser's own error page for a tab. */
export function pageState(t) {
  const browser = t.browser;
  const state = { tab: t.id, url: browser.currentURI?.spec ?? "", title: browser.contentTitle || t.tab.label || "" };
  const doc = browser.documentURI?.spec ?? "";
  if (doc.startsWith("about:neterror") || doc.startsWith("about:certerror") || doc.startsWith("about:blocked")) {
    const q = new URLSearchParams(doc.slice(doc.indexOf("?") + 1));
    state.errorPage = {
      kind: doc.slice(0, doc.indexOf("?")),
      code: q.get("e") ?? undefined,
      description: q.get("d") ?? undefined,
    };
  }
  return state;
}

/**
 * Shared tail of every command that may navigate: if a top-level load began,
 * wait for it (bounded) and describe where the tab ended up.
 */
export async function settle(t, watcher, { timeout = 15000, grace = 40, quick = null, wait = "ready" } = {}) {
  try {
    if (!watcher.started && !watcher.sameDocument) {
      // `quick` is the frame that got input which rarely leads anywhere, such
      // as typing: enough to let it work off what the input queued.
      const turn = quick?.currentWindowGlobal?.getActor("Deepfox").sendQuery("turn", {}).catch(() => {});
      await Promise.race([Core.sleep(grace), ...(turn ? [turn] : [])]);
      if (!watcher.started && !quick && lazy.Net.busy(t.id)) {
        // The page is fetching its answer to the input; it may well be a
        // navigation (sign-in forms). Wait for it to show.
        await untilQuiet(t, 150, 1500, watcher);
      }
    }
    if (!watcher.started) {
      return watcher.sameDocument ? { navigated: "same-document", ...pageState(t) } : null;
    }
    const event = await (wait === "load" ? watcher.wait(timeout) : watcher.usable(timeout));
    const state = pageState(t);
    if (event === "timeout") {
      state.loading = true;
      state.note = `page still loading after ${timeout} ms`;
    }
    if (watcher.status && watcher.status !== Cr.NS_BINDING_ABORTED) {
      state.loadError = Core.resultName(watcher.status);
    }
    return { navigated: "document", ...state };
  } finally {
    watcher.stop();
  }
}

// ---------------------------------------------------------------- dialogs

function describeDialog(dialogWin, t) {
  const dlg = dialogWin?.Dialog;
  const args = dlg?.args;
  if (!args) {
    return null;
  }
  const type = args.inPermitUnload ? "beforeunload" : args.promptType;
  const info = { tab: t?.id ?? null, type, message: args.text ?? "" };
  if (args.title) {
    info.title = args.title;
  }
  if (type === "prompt" || type === "promptUserAndPass" || type === "promptPassword") {
    info.value = dlg.ui?.loginTextbox?.value ?? args.value ?? "";
  }
  if (args.checkLabel) {
    info.checkbox = args.checkLabel;
  }
  return info;
}

/** Every open modal prompt as [{win (dialog window), info}]. */
export function openDialogs(onlyTab = null) {
  const out = [];
  for (const tab of Core.allTabs()) {
    if (onlyTab && tab !== onlyTab) {
      continue;
    }
    const box = tab.linkedBrowser?.tabDialogBox;
    if (!box) {
      continue;
    }
    const t = { id: Core.tabId(tab) };
    for (const manager of [box.getTabDialogManager(), box.getContentDialogManager()]) {
      for (const dialog of manager?.dialogs ?? []) {
        const info = describeDialog(dialog.frameContentWindow, t);
        if (info) {
          out.push({ win: dialog.frameContentWindow, info });
        }
      }
    }
  }
  if (!onlyTab) {
    for (const win of Services.wm.getEnumerator(null)) {
      if (win.document?.documentURI === COMMON_DIALOG) {
        const info = describeDialog(win, null);
        if (info) {
          info.windowModal = true;
          out.push({ win, info });
        }
      }
    }
  }
  return out;
}

/** Dialogs an agent may answer: in the user's Firefox, those of its tabs. */
function agentDialogs(id, client = Core.client) {
  const only = id === undefined ? null : Core.tabById(id);
  if (id !== undefined && !only) {
    throw new DeepfoxError(`no tab with id ${id}; call tab_list for the current ids`);
  }
  const dialogs = openDialogs(only);
  return Core.attached ? dialogs.filter(d => client && Core.clientOf(Core.tabById(d.info.tab)) === client) : dialogs;
}

/**
 * Run `promise` (a command talking to page content) but return early when a
 * modal dialog opens in the tab: alert()/confirm()/prompt() block the page,
 * and with it the command that triggered them.
 */
const dialogWaiters = new Set();

/** Called from the common-dialog-loaded observer to wake blocked commands. */
function notifyDialogWaiters() {
  for (const fn of [...dialogWaiters]) {
    try {
      fn();
    } catch (e) {}
  }
}

export async function untilDialog(t, promise) {
  const existing = openDialogs(t.tab);
  if (existing.length) {
    // The command is blocked by the dialog; let it settle/reject unwatched.
    promise.then(() => {}, () => {});
    return {
      blockedByDialog: existing[0].info,
      note: "A modal dialog opened and is blocking the page. Answer it with dialog_handle.",
    };
  }
  let done = false;
  const guarded = promise.then(
    value => ({ value }),
    error => ({ error })
  ).finally(() => (done = true));
  let wake;
  const interrupted = new Promise(resolve => (wake = resolve));
  const check = () => {
    if (done) {
      return;
    }
    const dialogs = openDialogs(t.tab);
    if (dialogs.length) {
      wake({ dialog: dialogs[0].info });
    }
  };
  dialogWaiters.add(check);
  // Safety net for modal paths that do not announce common-dialog-loaded.
  let pollTimer = setTimeout(function poll() {
    check();
    if (!done) {
      pollTimer = setTimeout(poll, 500);
    }
  }, 500);
  try {
    const first = await Promise.race([guarded, interrupted]);
    if (first?.dialog) {
      return {
        blockedByDialog: first.dialog,
        note: "A modal dialog opened and is blocking the page. Answer it with dialog_handle.",
      };
    }
    if (first.error) {
      throw first.error;
    }
    return first.value;
  } finally {
    dialogWaiters.delete(check);
    clearTimeout(pollTimer);
  }
}

// ---------------------------------------------------------------- windows

function baseWindow(win) {
  return win.docShell.treeOwner.QueryInterface(Ci.nsIInterfaceRequestor).getInterface(Ci.nsIBaseWindow);
}

let monitorApi = null;
function getMonitorApi() {
  if (monitorApi) {
    return monitorApi;
  }
  const { ctypes } = lazy;
  const user32 = ctypes.open("user32.dll");
  const RECT = ctypes.StructType("RECT", [
    { left: ctypes.int32_t },
    { top: ctypes.int32_t },
    { right: ctypes.int32_t },
    { bottom: ctypes.int32_t },
  ]);
  const MONITORINFO = ctypes.StructType("MONITORINFO", [
    { cbSize: ctypes.uint32_t },
    { rcMonitor: RECT },
    { rcWork: RECT },
    { dwFlags: ctypes.uint32_t },
  ]);
  const EnumProc = ctypes.FunctionType(ctypes.default_abi, ctypes.int32_t, [
    ctypes.voidptr_t,
    ctypes.voidptr_t,
    ctypes.voidptr_t,
    ctypes.intptr_t,
  ]).ptr;
  const EnumDisplayMonitors = user32.declare(
    "EnumDisplayMonitors",
    ctypes.winapi_abi,
    ctypes.int32_t,
    ctypes.voidptr_t,
    ctypes.voidptr_t,
    EnumProc,
    ctypes.intptr_t
  );
  const GetMonitorInfoW = user32.declare(
    "GetMonitorInfoW",
    ctypes.winapi_abi,
    ctypes.int32_t,
    ctypes.voidptr_t,
    MONITORINFO.ptr
  );
  monitorApi = { MONITORINFO, EnumProc, EnumDisplayMonitors, GetMonitorInfoW };
  return monitorApi;
}

/** Monitors in physical pixels: [{index, primary, x, y, width, height, work:{...}}]. */
export function listMonitors() {
  if (Core.config.headless || Services.appinfo.OS !== "WINNT") {
    return [];
  }
  const { MONITORINFO, EnumProc, EnumDisplayMonitors, GetMonitorInfoW } = getMonitorApi();
  const monitors = [];
  const callback = EnumProc(hMonitor => {
    const mi = new MONITORINFO();
    mi.cbSize = MONITORINFO.size;
    if (GetMonitorInfoW(hMonitor, mi.address())) {
      const r = mi.rcMonitor;
      const w = mi.rcWork;
      monitors.push({
        primary: !!(mi.dwFlags & 1),
        x: r.left,
        y: r.top,
        width: r.right - r.left,
        height: r.bottom - r.top,
        work: { x: w.left, y: w.top, width: w.right - w.left, height: w.bottom - w.top },
      });
    }
    return 1;
  });
  EnumDisplayMonitors(null, null, callback, 0);
  monitors.sort((a, b) => Number(b.primary) - Number(a.primary) || a.x - b.x || a.y - b.y);
  monitors.forEach((m, i) => (m.index = i + 1));
  return monitors;
}

/**
 * Move/resize a chrome window. `bounds` is in physical screen pixels:
 * {x, y, width, height} and/or {monitor: n} (1 = primary), optionally with
 * fill: true to cover that monitor's work area.
 */
export function placeWindow(win, bounds) {
  let { x, y, width, height } = bounds;
  if (bounds.monitor !== undefined) {
    const monitors = listMonitors();
    const m = monitors.find(mon => mon.index === Number(bounds.monitor));
    if (!m) {
      throw new DeepfoxError(`no monitor ${bounds.monitor}; this machine has ${monitors.length}`);
    }
    if (bounds.fill) {
      ({ x, y, width, height } = m.work);
    } else {
      width = Math.min(width ?? Math.round(m.work.width * 0.8), m.work.width);
      height = Math.min(height ?? Math.round(m.work.height * 0.85), m.work.height);
      x = m.work.x + (x ?? Math.round((m.work.width - width) / 2));
      y = m.work.y + (y ?? Math.round((m.work.height - height) / 2));
    }
  }
  const base = baseWindow(win);
  const cur = {};
  {
    const ox = {}, oy = {}, ow = {}, oh = {};
    base.getPositionAndSize(ox, oy, ow, oh);
    Object.assign(cur, { x: ox.value, y: oy.value, width: ow.value, height: oh.value });
  }
  if (win.windowState !== win.STATE_NORMAL && !Core.config.headless) {
    win.restore();
  }
  base.setPositionAndSize(x ?? cur.x, y ?? cur.y, width ?? cur.width, height ?? cur.height, Ci.nsIBaseWindow.eRepaint);
}

function windowInfo(win) {
  const base = baseWindow(win);
  const ox = {}, oy = {}, ow = {}, oh = {};
  base.getPositionAndSize(ox, oy, ow, oh);
  const info = {
    id: Core.windowId(win),
    tabs: win.gBrowser.tabs.length,
    selectedTab: Core.tabId(win.gBrowser.selectedTab),
    title: win.document.title,
    bounds: { x: ox.value, y: oy.value, width: ow.value, height: oh.value },
    state: ["", "maximized", "minimized", "normal", "fullscreen"][win.windowState] ?? String(win.windowState),
  };
  if (win.PrivateBrowsingUtils?.isWindowPrivate(win)) {
    info.private = true;
  }
  if (!Core.config.headless) {
    try {
      Object.assign(info, { os: lazy.FocusGuard.nativeState(base.nativeHandle) });
    } catch (e) {}
  }
  return info;
}

function waitForWindow(win) {
  return new Promise(resolve => {
    if (win.gBrowserInit?.delayedStartupFinished) {
      resolve(win);
      return;
    }
    const obs = subject => {
      if (subject === win) {
        Services.obs.removeObserver(obs, "browser-delayed-startup-finished");
        resolve(win);
      }
    };
    Services.obs.addObserver(obs, "browser-delayed-startup-finished");
  });
}

// ---------------------------------------------------------------- capture

async function capture(win, browsingContext, rect, { scale, format, quality, maxPixels = 16e6 }) {
  const maxSize = Services.prefs.getIntPref("gfx.canvas.max-size", 32767);
  let s = scale;
  if (rect.width * s > maxSize) {
    s = maxSize / rect.width;
  }
  if (rect.height * s > maxSize) {
    s = maxSize / rect.height;
  }
  if (rect.width * rect.height * s * s > maxPixels) {
    s = Math.sqrt(maxPixels / (rect.width * rect.height));
  }
  const width = Math.max(1, Math.round(rect.width * s));
  const height = Math.max(1, Math.round(rect.height * s));
  const snapshot = await browsingContext.currentWindowGlobal.drawSnapshot(
    new win.DOMRect(rect.x, rect.y, rect.width, rect.height),
    s,
    "rgb(255,255,255)"
  );
  try {
    const canvas = win.document.createElementNS(XHTML, "canvas");
    canvas.width = width;
    canvas.height = height;
    canvas.getContext("2d").drawImage(snapshot, 0, 0, width, height);
    const mime = format === "jpeg" ? "image/jpeg" : "image/png";
    const url = format === "jpeg" ? canvas.toDataURL(mime, quality) : canvas.toDataURL(mime);
    return { mimeType: mime, data: url.slice(url.indexOf(",") + 1), width, height, scale: Number(s.toFixed(4)) };
  } finally {
    snapshot.close();
  }
}

// ---------------------------------------------------------------- methods

function loadURL(t, url) {
  t.browser.fixupAndLoadURIString(url, {
    triggeringPrincipal: Core.systemPrincipal,
    loadFlags: Ci.nsIWebNavigation.LOAD_FLAGS_ALLOW_THIRD_PARTY_FIXUP | Ci.nsIWebNavigation.LOAD_FLAGS_FIXUP_SCHEME_TYPOS,
  });
}

async function navigateAndWait(t, url, wait, timeout, { started = false } = {}) {
  const watcher = new LoadWatcher(t);
  // A new tab may have announced its load before anybody could listen.
  watcher.started = started;
  try {
    if (!started) {
      loadURL(t, url);
    }
  } catch (e) {
    watcher.stop();
    throw new DeepfoxError(`cannot load ${url}: ${e.message ?? e}`);
  }
  if (wait === "none") {
    watcher.stop();
    return { ...pageState(t), loading: true };
  }
  const event = await untilDialog(t, wait === "load" ? watcher.wait(timeout) : watcher.usable(timeout));
  watcher.stop();
  if (event?.blockedByDialog) {
    return { ...pageState(t), ...event };
  }
  const state = pageState(t);
  if (event === "timeout") {
    state.loading = true;
    state.note = `still loading after ${timeout} ms; the page is usable, use wait_for if you need a specific element`;
  }
  if (watcher.status && watcher.status !== Cr.NS_BINDING_ABORTED) {
    state.loadError = Core.resultName(watcher.status);
  }
  return state;
}

export const methods = {
  "tabs.list"({ window } = {}) {
    const tabs = window === undefined ? Core.allTabs() : [...Core.windowById(window).gBrowser.tabs];
    return tabs.map(tab => Core.tabInfo(tab));
  },

  async "tabs.open"({ url, window, background = false, container, wait = "ready", timeout = 30000 } = {}) {
    const win = Core.windowById(window);
    const options = { triggeringPrincipal: Core.systemPrincipal };
    if (container !== undefined) {
      options.userContextId = Number(container);
    }
    // A plain address is loaded by the new tab itself, which saves a round
    // through about:blank; anything else goes through the address bar logic.
    const direct = /^https?:\/\//i.test(url ?? "") && URL.canParse(url);
    const first = direct ? url : "about:blank";
    let tab;
    if (Core.attached) {
      tab = Core.client.openTab(win, options, first);
    } else {
      tab = win.gBrowser.addTab(first, options);
      if (!background) {
        win.gBrowser.selectedTab = tab;
      }
      Core.currentTab = tab;
    }
    const t = Core.resolveTab(Core.tabId(tab));
    if (!url || url === "about:blank") {
      return Core.tabInfo(tab);
    }
    const resume = Core.hold();
    const state = await navigateAndWait(t, url, wait, timeout, { started: direct });
    resume();
    return { ...Core.tabInfo(tab), ...state };
  },

  "tabs.close"({ tab } = {}) {
    const t = Core.resolveTab(tab);
    const lastOverall = Core.allTabs().length === 1;
    // Closing the very last tab would close the window and end the session;
    // Firefox replaces it with a blank tab instead.
    t.gBrowser.removeTab(t.tab, {
      closeWindowWithLastTab: !lastOverall && Core.windows().length > 1,
      // An agent's own tabs do not belong in the user's recently closed ones.
      skipSessionStore: !!Core.client?.opened(t.tab),
    });
    if (Core.currentTab === t.tab) {
      Core.currentTab = null;
    }
    const current = Core.currentTab;
    return { closed: t.id, current: current ? Core.tabInfo(current) : null };
  },

  "tabs.select"({ tab } = {}) {
    const t = Core.resolveTab(tab);
    if (!Core.attached) {
      t.gBrowser.selectedTab = t.tab;
    }
    Core.currentTab = t.tab;
    return Core.tabInfo(t.tab);
  },

  async "tabs.action"({ tab, action, index, window, bypass_cache = false, zoom, wait = "ready", timeout = 30000 } = {}) {
    const t = Core.resolveTab(tab);
    const { browser, gBrowser } = t;
    switch (action) {
      case "reload":
      case "back":
      case "forward": {
        if (action === "back" && !browser.canGoBack) {
          throw new DeepfoxError("this tab has no earlier history entry");
        }
        if (action === "forward" && !browser.canGoForward) {
          throw new DeepfoxError("this tab has no later history entry");
        }
        const watcher = new LoadWatcher(t);
        if (action === "reload") {
          browser.reloadWithFlags(
            bypass_cache ? Ci.nsIWebNavigation.LOAD_FLAGS_BYPASS_CACHE : Ci.nsIWebNavigation.LOAD_FLAGS_NONE
          );
        } else if (action === "back") {
          browser.goBack();
        } else {
          browser.goForward();
        }
        if (wait === "none") {
          watcher.stop();
          return pageState(t);
        }
        const result = await untilDialog(t, settle(t, watcher, { timeout, grace: 400, wait }));
        return result?.blockedByDialog ? { ...pageState(t), ...result } : (result ?? pageState(t));
      }
      case "stop":
        browser.stop();
        return pageState(t);
      case "duplicate": {
        const copy = gBrowser.duplicateTab(t.tab, true);
        Core.currentTab = copy;
        return Core.tabInfo(copy);
      }
      case "pin":
        gBrowser.pinTab(t.tab);
        break;
      case "unpin":
        gBrowser.unpinTab(t.tab);
        break;
      case "mute":
      case "unmute":
        if (t.tab.hasAttribute("muted") !== (action === "mute")) {
          t.tab.toggleMuteAudio();
        }
        break;
      case "discard":
        if (t.tab.selected) {
          throw new DeepfoxError("the selected tab of a window cannot be unloaded; select another tab first");
        }
        gBrowser.discardBrowser(t.tab);
        break;
      case "move": {
        if (window !== undefined && Core.windowById(window) !== t.win) {
          const target = Core.windowById(window);
          const moved = target.gBrowser.adoptTab(t.tab, { tabIndex: index ?? target.gBrowser.tabs.length });
          Core.currentTab = moved;
          return Core.tabInfo(moved);
        }
        if (index === undefined) {
          throw new DeepfoxError("move needs index and/or window");
        }
        gBrowser.moveTabTo(t.tab, { tabIndex: Number(index) });
        break;
      }
      case "zoom":
        if (typeof zoom !== "number" || zoom < 0.3 || zoom > 5) {
          throw new DeepfoxError("zoom must be a factor between 0.3 and 5 (1 = 100%)");
        }
        t.win.ZoomManager.setZoomForBrowser(browser, zoom);
        break;
      default:
        throw new DeepfoxError(`unknown tab action ${action}`);
    }
    return Core.tabInfo(t.tab);
  },

  async "tabs.navigate"({ tab, url, wait = "ready", timeout = 30000 } = {}) {
    if (!url) {
      throw new DeepfoxError("url is required");
    }
    const t = Core.resolveTab(tab);
    Core.currentTab = t.tab;
    return navigateAndWait(t, url, wait, timeout);
  },

  /**
   * target: "page" (default) renders web content through the compositor-
   * independent snapshot path, so it works for background tabs and headless
   * sessions; "ui" renders the whole browser window including toolbars.
   */
  async "tabs.screenshot"({
    tab,
    target = "page",
    full_page = false,
    clip,
    frame,
    format = "png",
    quality = 0.8,
    scale,
    max_width,
    max_height,
    path,
  } = {}) {
    const t = Core.resolveTab(tab);
    let bc;
    let rect;
    let dpr = 1;
    if (target === "ui") {
      bc = t.win.browsingContext;
      rect = { x: 0, y: 0, width: t.win.innerWidth, height: t.win.innerHeight };
      dpr = t.win.devicePixelRatio;
    } else {
      bc = frame ? BrowsingContext.get(frame) : t.browser.browsingContext;
      if (!bc?.currentWindowGlobal) {
        throw new DeepfoxError("the tab has no document to capture");
      }
      const reply = await Core.withTimeout(
        bc.currentWindowGlobal.getActor("Deepfox").sendQuery("metrics", {}),
        10000,
        "reading page metrics"
      );
      if (!reply.ok) {
        throw new DeepfoxError(`cannot measure the page: ${reply.error.message}`);
      }
      const metrics = reply.value;
      dpr = metrics.dpr;
      if (clip) {
        rect = clip;
      } else if (full_page) {
        rect = { x: 0, y: 0, width: metrics.scrollWidth, height: metrics.scrollHeight };
      } else {
        rect = { x: metrics.scrollX, y: metrics.scrollY, width: metrics.innerWidth, height: metrics.innerHeight };
      }
    }
    rect.width = Math.max(1, rect.width);
    rect.height = Math.max(1, rect.height);
    let s = scale ?? 1;
    if (max_width && rect.width * s > max_width) {
      s = max_width / rect.width;
    }
    if (max_height && rect.height * s > max_height) {
      s = max_height / rect.height;
    }
    const shot = await capture(t.win, bc, rect, { scale: s, format, quality });
    if (path) {
      const binary = atob(shot.data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      await IOUtils.makeDirectory(PathUtils.parent(path), { createAncestors: true, ignoreExisting: true });
      await IOUtils.write(path, bytes);
      delete shot.data;
      return { ...shot, saved: path, bytes: bytes.length, tab: t.id, devicePixelRatio: dpr, area: rect };
    }
    return { ...shot, tab: t.id, devicePixelRatio: dpr, area: rect };
  },

  /** Print the page to PDF with the browser's own print pipeline. */
  async "tabs.pdf"({ tab, path, landscape = false, background = true, scale = 1, paper_width, paper_height } = {}) {
    if (!path) {
      throw new DeepfoxError("path is required");
    }
    const t = Core.resolveTab(tab);
    const psService = Cc["@mozilla.org/gfx/printsettings-service;1"].getService(Ci.nsIPrintSettingsService);
    const settings = psService.createNewPrintSettings();
    settings.isInitializedFromPrinter = true;
    settings.isInitializedFromPrefs = true;
    settings.outputFormat = Ci.nsIPrintSettings.kOutputFormatPDF;
    settings.printerName = "";
    settings.printSilent = true;
    settings.outputDestination = Ci.nsIPrintSettings.kOutputDestinationFile;
    settings.toFileName = path;
    settings.paperSizeUnit = Ci.nsIPrintSettings.kPaperSizeInches;
    settings.paperWidth = paper_width ?? 8.5;
    settings.paperHeight = paper_height ?? 11;
    settings.usePageRuleSizeAsPaperSize = true;
    settings.orientation = landscape
      ? Ci.nsIPrintSettings.kLandscapeOrientation
      : Ci.nsIPrintSettings.kPortraitOrientation;
    settings.printBGColors = background;
    settings.printBGImages = background;
    settings.scaling = scale;
    settings.headerStrLeft = settings.headerStrCenter = settings.headerStrRight = "";
    settings.footerStrLeft = settings.footerStrCenter = settings.footerStrRight = "";
    await Core.withTimeout(t.browser.browsingContext.print(settings), 120000, "printing to PDF");
    const stat = await IOUtils.stat(path);
    return { path, bytes: stat.size };
  },

  "windows.list"() {
    return { windows: Core.windows().map(windowInfo), monitors: listMonitors() };
  },

  async "windows.open"({ private: isPrivate = false, url, bounds } = {}) {
    const resume = Core.hold();
    const win = lazy.BrowserWindowTracker.openWindow({ private: isPrivate });
    await waitForWindow(win);
    resume();
    if (bounds) {
      placeWindow(win, bounds);
    }
    const tab = win.gBrowser.selectedTab;
    Core.client?.engage(tab, true);
    Core.currentTab = tab;
    let state = {};
    if (url) {
      state = await navigateAndWait(Core.resolveTab(Core.tabId(tab)), url, "ready", 30000);
      resume();
    }
    return { ...windowInfo(win), tab: { ...Core.tabInfo(tab), ...state } };
  },

  "windows.close"({ window } = {}) {
    const win = Core.windowById(window);
    if (Core.windows().length === 1) {
      throw new DeepfoxError("this is the last window; closing it ends the session. Use session_stop instead.");
    }
    if (Core.attached && [...win.gBrowser.tabs].some(tab => Core.clientOf(tab) !== Core.client)) {
      throw new DeepfoxError("that window has tabs that are not yours; close your own with tab_close");
    }
    const id = Core.windowId(win);
    win.close();
    return { closed: id };
  },

  "windows.bounds"({ window, x, y, width, height, monitor, fill, state } = {}) {
    const win = Core.windowById(window);
    if ([x, y, width, height, monitor].some(v => v !== undefined)) {
      placeWindow(win, { x, y, width, height, monitor, fill });
    }
    if (state) {
      // With the focus guard active, minimise and restore never activate.
      if (state === "minimized") {
        win.minimize();
      } else if (state === "normal") {
        win.restore();
      } else if (state === "maximized") {
        if (Core.config.headless || lazy.FocusGuard.ownsForeground() || !lazy.FocusGuard.installed) {
          win.maximize();
        } else {
          // Windows has no way to maximise without activating; cover the
          // monitor's work area instead.
          placeWindow(win, { monitor: monitor ?? currentMonitor(win), fill: true });
        }
      } else {
        throw new DeepfoxError("state must be normal, minimized or maximized");
      }
    }
    return windowInfo(win);
  },

  "dialogs.list"({ tab } = {}) {
    return agentDialogs(tab).map(d => d.info);
  },

  async "dialogs.handle"({ tab, accept = true, text, username, password, checkbox } = {}) {
    const { client } = Core;
    const dialogs = agentDialogs(tab);
    if (!dialogs.length) {
      throw new DeepfoxError("no modal dialog is open");
    }
    const { win, info } = dialogs[0];
    const ui = win.Dialog.ui;
    if (text !== undefined) {
      ui.loginTextbox.value = text;
    }
    if (username !== undefined) {
      ui.loginTextbox.value = username;
    }
    if (password !== undefined) {
      ui.password1Textbox.value = password;
    }
    if (checkbox !== undefined && ui.checkbox) {
      ui.checkbox.checked = !!checkbox;
    }
    (accept ? ui.button0 : (ui.button1 ?? ui.button0)).click();
    await Core.sleep(50);
    return { handled: info, accepted: !!accept, remaining: agentDialogs(tab, client).map(d => d.info) };
  },
};

function currentMonitor(win) {
  const base = baseWindow(win);
  const ox = {}, oy = {}, ow = {}, oh = {};
  base.getPositionAndSize(ox, oy, ow, oh);
  const cx = ox.value + ow.value / 2;
  const cy = oy.value + oh.value / 2;
  const monitors = listMonitors();
  const hit = monitors.find(m => cx >= m.x && cx < m.x + m.width && cy >= m.y && cy < m.y + m.height);
  return (hit ?? monitors[0])?.index ?? 1;
}

export function init() {
  // Tell the launcher when a modal prompt appears so the agent hears about
  // it even if no command is in flight.
  Services.obs.addObserver(subject => {
    try {
      const bc = subject.args?.owningBrowsingContext;
      const tab = Core.tabForBrowsingContext(bc);
      const info = describeDialog(subject, tab ? { id: Core.tabId(tab) } : null);
      if (info) {
        Core.emit("dialog", info);
        notifyDialogWaiters();
      }
    } catch (e) {}
  }, "common-dialog-loaded");
}
