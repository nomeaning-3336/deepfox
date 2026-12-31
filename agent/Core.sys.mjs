/* deepfox agent — shared state and helpers for the parent-process modules. */
import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  BrowserWindowTracker: "resource:///modules/BrowserWindowTracker.sys.mjs",
});

/**
 * The window a node lives in. Firefox renamed Node.ownerGlobal to
 * Node.documentGlobal; support both so a Firefox update does not break us.
 */
export const globalOf = node => node?.documentGlobal ?? node?.ownerGlobal ?? null;

/** An error whose message is meant to be read by the calling agent. */
export class DeepfoxError extends Error {
  constructor(message, data) {
    super(message);
    this.name = "DeepfoxError";
    this.data = data;
  }
}

const tabIds = new WeakMap(); // browser.permanentKey -> id
const windowIds = new WeakMap(); // chrome window -> id
let nextTabId = 1;
let nextWindowId = 1;
let crNames = null;
let currentTab = null; // WeakRef<tab> the agent is working in
let readyResolve;
const readyPromise = new Promise(r => (readyResolve = r));

export const Core = {
  /** Launcher supplied configuration (see Agent.boot). */
  config: {},
  startedAt: Date.now(),
  /** Replaced by Agent with a function that pushes an event to the launcher. */
  emit() {},

  // ---- working inside the user's own Firefox (see Attach.sys.mjs) ----
  /** Agents connected to this Firefox. */
  clients: new Set(),
  /** The agent whose command is being started; only valid until it awaits. */
  client: null,

  get attached() {
    return !!this.config.attached;
  },

  /** Call before an await; the returned function restores `client` after it. */
  hold() {
    const { client } = this;
    return () => {
      this.client = client;
      Services.tm.dispatchToMainThread(() => {
        if (this.client === client) {
          this.client = null;
        }
      });
    };
  },

  /** The agent working in a tab, or null for the user's own tabs. */
  clientOf(tab) {
    const key = tab?.linkedBrowser?.permanentKey;
    if (key) {
      for (const client of this.clients) {
        if (client.tabs.has(key)) {
          return client;
        }
      }
    }
    return null;
  },

  /** Refuse what would reach past an agent's own work in the user's Firefox. */
  spareUser(why) {
    if (this.attached) {
      throw new DeepfoxError(`this is the user's own Firefox: ${why}`);
    }
  },

  /** Let an agent's tab run and render at full speed without being selected. */
  wake(tab) {
    if (!this.clientOf(tab)) {
      return; // the agent left while a command of its was still running
    }
    this.clientOf(tab).awake();
    // Firefox stops drawing windows that are covered or minimised.
    const { browsingContext } = globalOf(tab);
    if (!browsingContext.forceAppWindowActive) {
      browsingContext.forceAppWindowActive = true;
    }
    if (tab.linkedPanel && !tab.linkedBrowser.docShellIsActive) {
      tab.linkedBrowser.docShellIsActive = true;
    }
  },

  systemPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),

  sleep: ms => new Promise(r => setTimeout(r, ms)),

  /** Reject with a readable error if `promise` does not settle in time. */
  withTimeout(promise, ms, what) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new DeepfoxError(`timed out after ${ms} ms: ${what}`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  },

  markReady(win) {
    this.isReady = true;
    readyResolve(win);
  },

  /** Resolves once the first browser window has finished starting up. */
  ready() {
    return readyPromise;
  },

  /**
   * Browser windows. The user's private windows are none of an agent's
   * business and are left out, unless one was opened by an agent.
   */
  windows({ all = !this.attached } = {}) {
    const out = [];
    for (const win of Services.wm.getEnumerator("navigator:browser")) {
      if (!win.closed && win.docShell && win.gBrowser) {
        if (all || !win.PrivateBrowsingUtils.isWindowPrivate(win) || [...win.gBrowser.tabs].some(tab => this.clientOf(tab))) {
          out.push(win);
        }
      }
    }
    return out;
  },

  topWindow() {
    if (this.attached) {
      // Where agents' tabs go: a window with a tab bar and the user's logins.
      return lazy.BrowserWindowTracker.getTopWindow({ private: false, allowFromInactiveWorkspace: true }) ?? null;
    }
    let win = null;
    try {
      win = lazy.BrowserWindowTracker.getTopWindow({ allowFromInactiveWorkspace: true });
    } catch (e) {}
    if (!win || win.closed || !win.docShell || !win.gBrowser) {
      win = Services.wm.getMostRecentWindow("navigator:browser");
    }
    if (!win || win.closed || !win.docShell || !win.gBrowser) {
      win = this.windows()[0] ?? null;
    }
    return win;
  },

  /** Stop forcing windows to draw in which no agent's tab is awake. */
  letWindowsRest() {
    for (const win of this.windows({ all: true })) {
      if (win.browsingContext.forceAppWindowActive && ![...win.gBrowser.tabs].some(tab => !tab.selected && this.clientOf(tab) && tab.linkedPanel && tab.linkedBrowser.docShellIsActive)) {
        win.browsingContext.forceAppWindowActive = false;
      }
    }
  },

  windowId(win) {
    let id = windowIds.get(win);
    if (!id) {
      id = nextWindowId++;
      windowIds.set(win, id);
    }
    return id;
  },

  windowById(id) {
    if (id === undefined || id === null) {
      const win = this.topWindow();
      if (!win) {
        throw new DeepfoxError("no browser window is open");
      }
      return win;
    }
    for (const win of this.windows()) {
      if (this.windowId(win) === Number(id)) {
        return win;
      }
    }
    throw new DeepfoxError(`no window with id ${id}; call window_list`);
  },

  tabId(tab) {
    const key = tab.linkedBrowser?.permanentKey ?? tab;
    let id = tabIds.get(key);
    if (!id) {
      id = nextTabId++;
      tabIds.set(key, id);
    }
    return id;
  },

  allTabs() {
    const out = [];
    for (const win of this.windows()) {
      for (const tab of win.gBrowser.tabs) {
        out.push(tab);
      }
    }
    return out;
  },

  tabById(id) {
    for (const tab of this.allTabs()) {
      if (this.tabId(tab) === Number(id)) {
        return tab;
      }
    }
    return null;
  },

  tabForBrowser(browser) {
    const win = globalOf(browser);
    return win?.gBrowser?.getTabForBrowser(browser) ?? null;
  },

  /** Tab that owns a browsing context (any frame depth), or null. */
  tabForBrowsingContext(bc) {
    const browser = bc?.top?.embedderElement;
    return browser ? this.tabForBrowser(browser) : null;
  },

  get currentTab() {
    if (this.attached) {
      return this.client?.currentTab ?? null;
    }
    const tab = currentTab?.deref();
    const win = globalOf(tab);
    if (tab && tab.isConnected && !tab.closing && win && !win.closed && win.docShell) {
      return tab;
    }
    return this.topWindow()?.gBrowser.selectedTab ?? null;
  },

  set currentTab(tab) {
    if (this.attached) {
      if (!this.client) {
        throw new Error("deepfox bug: tab used outside an agent's command");
      }
      this.client.currentTab = tab;
      return;
    }
    currentTab = tab ? new WeakRef(tab) : null;
  },

  /**
   * Resolve the `tab` argument of a command (a tab id, or nothing for the
   * tab the agent is currently working in).
   */
  resolveTab(id) {
    let tab;
    if (id === undefined || id === null || id === "") {
      // In the user's Firefox an agent without a tab gets one of its own.
      tab = this.currentTab ?? (this.attached ? this.client?.openTab() : null);
      if (!tab) {
        throw new DeepfoxError("no tab is open");
      }
    } else {
      tab = this.tabById(id);
      if (!tab) {
        throw new DeepfoxError(`no tab with id ${id}; call tab_list for the current ids`);
      }
    }
    const win = globalOf(tab);
    const gBrowser = win.gBrowser;
    if (!tab.linkedPanel) {
      // Lazy (not yet restored) tab: give it a real browser.
      gBrowser._insertBrowser(tab);
    }
    if (this.attached && this.client) {
      this.client.engage(tab);
    }
    return { tab, win, gBrowser, browser: tab.linkedBrowser, id: this.tabId(tab) };
  },

  tabInfo(tab) {
    const browser = tab.linkedBrowser;
    const win = globalOf(tab);
    let url = "";
    try {
      url = browser.currentURI?.spec ?? "";
    } catch (e) {}
    const info = {
      id: this.tabId(tab),
      window: this.windowId(win),
      index: Array.from(win.gBrowser.tabs).indexOf(tab),
      url,
      title: tab.label ?? "",
      selected: tab.selected,
      current: tab === this.currentTab,
    };
    if (tab.pinned) {
      info.pinned = true;
    }
    if (tab.hasAttribute("busy")) {
      info.loading = true;
    }
    if (tab.hasAttribute("pending") || !tab.linkedPanel) {
      info.unloaded = true;
    }
    if (tab.hasAttribute("muted")) {
      info.muted = true;
    }
    if (tab.hasAttribute("soundplaying")) {
      info.audible = true;
    }
    const agent = this.attached && this.clientOf(tab);
    if (agent) {
      info.agent = agent === this.client ? "you" : "another";
    }
    const container = Number(tab.getAttribute("usercontextid") || 0);
    if (container) {
      info.container = container;
    }
    if (browser && win.PrivateBrowsingUtils?.isBrowserPrivate(browser)) {
      info.private = true;
    }
    return info;
  },

  /** nsresult number -> symbolic name, for readable error reports. */
  resultName(code) {
    if (!code) {
      return "NS_OK";
    }
    if (!crNames) {
      crNames = new Map();
      for (const name in Cr) {
        const value = Cr[name];
        if (!crNames.has(value)) {
          crNames.set(value, name);
        }
      }
    }
    return crNames.get(code) ?? "0x" + (code >>> 0).toString(16);
  },

  /**
   * JSON-safe rendering of an arbitrary chrome-side value: bounded in depth
   * and size, tolerant of cycles, XPCOM objects and DOM nodes.
   */
  preview(value, depth = 0, seen = new Set()) {
    const t = typeof value;
    if (value === null || t === "boolean" || t === "string") {
      return value;
    }
    if (t === "number") {
      return Number.isFinite(value) ? value : String(value);
    }
    if (t === "undefined") {
      return undefined;
    }
    if (t === "bigint") {
      return value.toString() + "n";
    }
    if (t === "symbol") {
      return value.toString();
    }
    if (t === "function") {
      return `[function ${value.name || "anonymous"}]`;
    }
    try {
      if (seen.has(value)) {
        return "[circular]";
      }
      if (Element.isInstance?.(value)) {
        const id = value.id ? "#" + value.id : "";
        return `<${value.localName}${id}>`;
      }
      if (Node.isInstance?.(value)) {
        return `[${value.nodeName}]`;
      }
      if (value instanceof Error || (typeof value.message === "string" && typeof value.stack === "string")) {
        return { error: String(value.message), name: value.name, stack: String(value.stack).slice(0, 2000) };
      }
      if (value instanceof Ci.nsIURI) {
        return value.spec;
      }
      if (value instanceof Date) {
        return value.toISOString();
      }
      if (depth >= 6) {
        return Array.isArray(value) ? `[array(${value.length})]` : "[object]";
      }
      seen.add(value);
      if (value instanceof Map) {
        return { __map: [...value.entries()].slice(0, 200).map(([k, v]) => [this.preview(k, depth + 1, seen), this.preview(v, depth + 1, seen)]) };
      }
      if (value instanceof Set) {
        return { __set: [...value].slice(0, 200).map(v => this.preview(v, depth + 1, seen)) };
      }
      if (ArrayBuffer.isView(value)) {
        return { __bytes: value.byteLength };
      }
      if (Array.isArray(value) || typeof value[Symbol.iterator] === "function") {
        const arr = [];
        for (const item of value) {
          if (arr.length >= 500) {
            arr.push("[truncated]");
            break;
          }
          arr.push(this.preview(item, depth + 1, seen));
        }
        return arr;
      }
      const out = {};
      let n = 0;
      for (const key of Object.keys(value)) {
        if (n++ >= 200) {
          out["[truncated]"] = true;
          break;
        }
        try {
          out[key] = this.preview(value[key], depth + 1, seen);
        } catch (e) {
          out[key] = `[threw ${e}]`;
        }
      }
      if (!n) {
        const s = String(value);
        return s === "[object Object]" ? {} : s;
      }
      return out;
    } catch (e) {
      try {
        return String(value);
      } catch (e2) {
        return "[unserializable]";
      }
    }
  },
};
