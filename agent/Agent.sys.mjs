/* deepfox agent — entry point.
 *
 * Runs in the Firefox parent process with system privileges (loaded by
 * deepfox.cfg through AutoConfig). It connects back to the deepfox launcher
 * over a loopback socket and executes commands by calling the same internal
 * APIs the browser's own front-end uses: gBrowser, Services.*, AddonManager,
 * JSWindowActors, nsIHttpChannel observers, and so on.
 *
 * Wire format: one JSON document per line, ASCII only (non-ASCII is \u
 * escaped) so both ends can treat the stream as bytes.
 *   launcher -> agent  {"id":1,"method":"tabs.list","params":{}}
 *   agent -> launcher  {"id":1,"result":...} | {"id":1,"error":{...}}
 *   agent -> launcher  {"event":"dialog","data":{...}}
 */
import { Core, DeepfoxError } from "resource://deepfox/Core.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  Attach: "resource://deepfox/Attach.sys.mjs",
  FocusGuard: "resource://deepfox/FocusGuard.sys.mjs",
  NetUtil: "resource://gre/modules/NetUtil.sys.mjs",
  setTimeout: "resource://gre/modules/Timer.sys.mjs",
});

const DOMAIN_MODULES = [
  "resource://deepfox/Tabs.sys.mjs",
  "resource://deepfox/Page.sys.mjs",
  "resource://deepfox/Net.sys.mjs",
  "resource://deepfox/Dev.sys.mjs",
  "resource://deepfox/Browser.sys.mjs",
  "resource://deepfox/Downloads.sys.mjs",
];

// Applied to the default branch only: they shape this session without ever
// being written to the profile's prefs.js. A value the user set explicitly in
// the profile still wins, except for the ones listed in FORCED below.
const SESSION_PREFS = {
  // Let Gecko treat its window as active without asking the OS for focus.
  "focusmanager.testmode": true,
  // Keep rendering and timers running while the window is covered or in the
  // background; otherwise pages freeze as soon as the user looks elsewhere.
  "widget.windows.window_occlusion_tracking.enabled": false,
  "dom.ipc.processPriorityManager.enabled": false,
  "threads.lower_mainthread_priority_in_background.enabled": false,
  // No modal questions on startup or shutdown.
  "browser.shell.checkDefaultBrowser": false,
  "browser.tabs.warnOnClose": false,
  "browser.warnOnQuit": false,
  "browser.warnOnQuitShortcut": false,
  "browser.sessionstore.warnOnQuit": false,
  "browser.startup.preXulSkeletonUI": false,
  // Synthesised input right after a navigation is not dropped.
  "dom.input_events.security.minNumTicks": 0,
  "dom.input_events.security.minTimeElapsedInMS": 0,
  // Doorhanger buttons are clickable immediately.
  "security.notification_enable_delay": 0,
};
// Hosts that hold a Google sign-in: google.<tld> (and subdomains), YouTube, Gmail.
const GOOGLE_HOST = /(^|\.)(google\.[a-z]{2,3}(\.[a-z]{2})?|youtube\.com|gmail\.com|googleusercontent\.com)$/;
const FORCED = ["focusmanager.testmode", "widget.windows.window_occlusion_tracking.enabled"];

function setDefaultPref(name, value) {
  const branch = Services.prefs.getDefaultBranch("");
  switch (typeof value) {
    case "boolean":
      branch.setBoolPref(name, value);
      break;
    case "number":
      branch.setIntPref(name, value);
      break;
    default:
      branch.setStringPref(name, String(value));
  }
}

// Matches every character outside printable ASCII.
const NON_ASCII = new RegExp("[" + String.fromCharCode(0x7f) + "-" + String.fromCharCode(0xffff) + "]", "g");
const asciiJSON = obj =>
  JSON.stringify(obj).replace(NON_ASCII, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

export class Connection {
  constructor(transport, { onMessage, onClose }) {
    this.onMessage = onMessage;
    this.onClose = onClose;
    this.lineParts = [];
    this.closed = false;

    // Streams to a socket need the thread that serves sockets.
    const sts = Cc["@mozilla.org/network/socket-transport-service;1"].getService(Ci.nsISocketTransportService);
    this.transport = transport;
    const input = this.transport.openInputStream(0, 0, 0);
    const output = this.transport.openOutputStream(0, 0, 0);

    // Outgoing data is written into an unbounded pipe (never blocks the main
    // thread) and copied to the socket on the socket thread.
    this.pipe = Cc["@mozilla.org/pipe;1"].createInstance(Ci.nsIPipe);
    this.pipe.init(true, true, 0, 0xffffffff, null);
    const copier = Cc["@mozilla.org/network/async-stream-copier;1"].createInstance(Ci.nsIAsyncStreamCopier);
    copier.init(this.pipe.inputStream, output, sts, true, false, 0, true, true);
    copier.asyncCopy({ onStartRequest() {}, onStopRequest: () => this.close() }, null);

    const pump = Cc["@mozilla.org/network/input-stream-pump;1"].createInstance(Ci.nsIInputStreamPump);
    pump.init(input, 0, 0, false);
    pump.asyncRead({
      onStartRequest() {},
      onDataAvailable: (request, stream, offset, count) => {
        this.pushChunk(lazy.NetUtil.readInputStreamToString(stream, count));
      },
      onStopRequest: () => this.close(),
    });
  }

  /** O(total bytes) newline framing; see src/util.mjs LineBuffer. */
  pushChunk(chunk) {
    let start = 0;
    let nl;
    while ((nl = chunk.indexOf("\n", start)) !== -1) {
      const piece = chunk.slice(start, nl);
      let line;
      if (this.lineParts.length === 0) {
        line = piece;
      } else {
        this.lineParts.push(piece);
        line = this.lineParts.join("");
        this.lineParts.length = 0;
      }
      if (line) {
        this.onMessage(line);
      }
      start = nl + 1;
    }
    if (start < chunk.length) {
      this.lineParts.push(chunk.slice(start));
    }
  }

  send(obj) {
    if (this.closed) {
      return;
    }
    const data = asciiJSON(obj) + "\n";
    try {
      this.pipe.outputStream.write(data, data.length);
    } catch (e) {
      this.close();
    }
  }

  close() {
    if (this.closed) {
      return;
    }
    this.closed = true;
    try {
      this.pipe.outputStream.close();
    } catch (e) {}
    try {
      this.transport.close(Cr.NS_OK);
    } catch (e) {}
    this.onClose();
  }
}

export const Agent = {
  methods: null,
  conn: null,
  guard: { wanted: false, installed: false, error: null },

  /** Called from deepfox.cfg, before the profile's prefs are read. */
  boot() {
    const config = JSON.parse(Services.env.get("DEEPFOX_CONTROL"));
    // Child processes inherit the environment; do not hand them the token.
    Services.env.set("DEEPFOX_CONTROL", "");
    Core.config = config;
    Core.emit = (event, data) => this.conn?.send({ event, data });

    this.installFocusGuard(config);

    for (const [name, value] of Object.entries({ ...SESSION_PREFS, ...(config.prefs ?? {}) })) {
      try {
        setDefaultPref(name, value);
      } catch (e) {}
    }

    this.disableSelfUpdate();

    Services.obs.addObserver(this, "profile-after-change");
    Services.obs.addObserver(this, "browser-window-before-show");
    Services.obs.addObserver(this, "browser-delayed-startup-finished");
    Services.obs.addObserver(this, "quit-application");
  },

  /**
   * Called from attach.cfg: this is the user's own Firefox. Change nothing
   * about it; wait for a window, then for agents that ask to work here.
   */
  bootAttached(home, agent) {
    Core.config = { attached: true };
    Core.emit = (event, data) => Core.clientOf(Core.tabById(data?.tab))?.conn.send({ event, data });
    const topic = "browser-delayed-startup-finished";
    const shown = win => this.nudge(win);
    Services.obs.addObserver(shown, "browser-window-before-show");
    const ready = win => {
      Services.obs.removeObserver(ready, topic);
      Services.obs.removeObserver(shown, "browser-window-before-show");
      Core.markReady(win);
      lazy.Attach.listen(home, agent).catch(e => dump(`deepfox: cannot accept agents: ${e}\n`));
    };
    Services.obs.addObserver(ready, topic);
  },

  /**
   * A visible session must never take the foreground. If the guard cannot be
   * installed the process leaves before a window exists (exit code 86) and
   * the launcher reports why.
   */
  installFocusGuard(config) {
    if (config.headless || config.activate) {
      return;
    }
    this.guard.wanted = true;
    try {
      lazy.FocusGuard.install(lazy.FocusGuard.MODE_BACKGROUND);
      this.guard.installed = true;
    } catch (e) {
      this.guard.error = String(e);
      dump(`deepfox: focus guard failed (${e}); refusing to open a visible window\n`);
      try {
        lazy.FocusGuard.terminateProcess(86);
      } catch (e2) {}
      Services.startup.quit(Ci.nsIAppStartup.eForceQuit);
      throw e;
    }
  },

  /**
   * This Firefox is a private copy of the installed one and is refreshed by
   * the launcher. Letting it update itself would move the profile to a newer
   * version than the user's own Firefox, which then refuses the profile.
   */
  disableSelfUpdate() {
    try {
      const { UpdateServiceStub } = ChromeUtils.importESModule("resource://gre/modules/UpdateServiceStub.sys.mjs");
      Object.defineProperty(UpdateServiceStub.prototype, "updateDisabled", {
        get: () => true,
        configurable: true,
      });
    } catch (e) {
      dump(`deepfox: could not disable self update: ${e}\n`);
    }
  },

  observe(subject, topic) {
    switch (topic) {
      case "profile-after-change":
        this.afterProfile();
        break;
      case "browser-window-before-show":
        this.beforeShow(subject);
        break;
      case "browser-delayed-startup-finished":
        this.windowReady(subject);
        break;
      case "quit-application":
        this.conn?.send({ event: "quit", data: {} });
        break;
    }
  },

  /**
   * Google replaces its session cookies every few minutes. A clone holding
   * the user's Google session does that too, which turns the copy in the
   * user's own Firefox stale, and Google signs all their accounts out. So a
   * clone (folder named by cloneProfile in src/profiles.mjs) drops them
   * before anything can load. If that fails, the clone must not run.
   */
  dropClonedGoogleSession() {
    if (!/^clone-s[0-9a-f]{6}$/.test(Services.dirsvc.get("ProfD", Ci.nsIFile).leafName)) {
      return;
    }
    try {
      for (const c of Services.cookies.cookies) {
        if (GOOGLE_HOST.test(c.host)) {
          Services.cookies.remove(c.host, c.name, c.path, c.originAttributes);
        }
      }
    } catch (e) {
      dump(`deepfox: could not remove the Google session from this clone (${e}); refusing to run\n`);
      Services.startup.quit(Ci.nsIAppStartup.eForceQuit, 87);
      throw e;
    }
  },

  afterProfile() {
    this.dropClonedGoogleSession();
    for (const name of FORCED) {
      // A stale user value must not defeat the non-intrusive behaviour.
      if (Services.prefs.prefHasUserValue(name)) {
        Services.prefs.lockPref(name);
      }
    }
    this.registerActor({ DOMWindowCreated: {} });
    this.connect();
    // Start the always-on observers (network log, console, dialogs).
    try {
      this.loadMethods();
    } catch (e) {
      dump(`deepfox: module load failed: ${e}\n${e.stack}\n`);
      this.loadError = e;
    }
  },

  registerActor(events) {
    ChromeUtils.registerWindowActor("Deepfox", {
      parent: { esModuleURI: "resource://deepfox/DeepfoxParent.sys.mjs" },
      child: { esModuleURI: "resource://deepfox/DeepfoxChild.sys.mjs", events },
      allFrames: true,
      includeChrome: true,
      safeForUntrustedWebProcess: true,
    });
  },

  /**
   * Firefox finishes starting a window when it has painted for the first time.
   * One that is covered, by a full-screen game for example, may never paint.
   */
  nudge(win, after = 4000) {
    lazy.setTimeout(() => {
      if (!win.closed && !win.gBrowserInit?.delayedStartupFinished) {
        win.gBrowserInit?._boundDelayedStartup?.();
      }
    }, after);
  },

  beforeShow(win) {
    this.nudge(win);
    const bounds = Core.config.window;
    if (!bounds || this.placedFirstWindow) {
      return;
    }
    this.placedFirstWindow = true;
    try {
      ChromeUtils.importESModule("resource://deepfox/Tabs.sys.mjs").placeWindow(win, bounds);
    } catch (e) {
      dump(`deepfox: window placement failed: ${e}\n`);
    }
  },

  windowReady(win) {
    if (this.guard.installed) {
      lazy.FocusGuard.verify();
    }
    try {
      // Gecko-level activation only (focusmanager.testmode): pages see a
      // focused document, the OS foreground window does not change.
      if (!Services.focus.activeWindow) {
        Services.focus.activeWindow = win;
      }
    } catch (e) {}
    Core.markReady(win);
    this.conn?.send({ event: "window-ready", data: { window: Core.windowId(win) } });
  },

  connect() {
    const { host, port, token } = Core.config;
    const sts = Cc["@mozilla.org/network/socket-transport-service;1"].getService(Ci.nsISocketTransportService);
    this.conn = new Connection(sts.createTransport([], host, port, null, null), {
      onMessage: line => this.dispatch(line, this.conn),
      onClose: () => this.onDisconnect(),
    });
    this.conn.send({
      hello: {
        token,
        session: Core.config.session,
        pid: Services.appinfo.processID,
        version: Services.appinfo.version,
        buildID: Services.appinfo.appBuildID,
        headless: !!Core.config.headless,
        profile: Services.dirsvc.get("ProfD", Ci.nsIFile).path,
        guard: this.guard.wanted ? lazy.FocusGuard.status() : null,
      },
    });
  },

  /** The launcher owns this session; without it nobody can stop us. */
  onDisconnect() {
    if (this.quitting) {
      return;
    }
    this.quitting = true;
    Services.startup.quit(Ci.nsIAppStartup.eForceQuit);
  },

  loadMethods() {
    if (this.methods) {
      return this.methods;
    }
    const methods = new Map();
    this.initializers = [];
    // Used by Attach, where hooks come and go with the connected agents.
    this.starters = [];
    this.stoppers = [];
    this.resetters = [];
    for (const url of DOMAIN_MODULES) {
      const mod = ChromeUtils.importESModule(url);
      for (const [name, fn] of Object.entries(mod.methods)) {
        methods.set(name, fn);
      }
      if (mod.start) this.starters.push(mod.start);
      if (mod.stop) this.stoppers.push(mod.stop);
      if (mod.reset) this.resetters.push(mod.reset);
      const pending = mod.init?.();
      if (pending?.then) this.initializers.push(pending.catch(e => { this.loadError = e; }));
    }
    methods.set("agent.ready", async () => { await this.waitReady(); return this.info(); });
    methods.set("agent.info", () => this.info());
    methods.set("agent.quit", params => this.quit(params));
    methods.set("agent.guard", params => this.guardControl(params));
    this.methods = methods;
    return methods;
  },

  /** Run one command. `client` is the agent it came from when attached. */
  async dispatch(line, conn, client = null) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (e) {
      return;
    }
    const { id, method, params } = msg;
    try {
      if (this.loadError) {
        throw this.loadError;
      }
      const fn = this.loadMethods().get(method);
      if (!fn) {
        throw new DeepfoxError(`unknown method ${method}`);
      }
      if (!method.startsWith("agent.")) {
        await this.waitReady();
      }
      let pending;
      Core.client = client;
      try {
        pending = fn(params ?? {});
      } finally {
        Core.client = null;
      }
      const result = await pending;
      conn.send({ id, result: result === undefined ? null : result });
    } catch (e) {
      conn.send({
        id,
        error: {
          name: e?.name ?? "Error",
          message: String(e?.message || e?.name || e) || "unknown error",
          expected: e instanceof DeepfoxError,
          data: e?.data,
          stack: e instanceof DeepfoxError ? undefined : String(e?.stack ?? "").slice(0, 3000),
        },
      });
    }
  },

  async waitReady() {
    await Core.ready();
    await Promise.all(this.initializers ?? []);
    if (this.loadError) throw this.loadError;
  },

  info() {
    const windows = Core.windows();
    return {
      session: Core.config.session,
      attached: Core.attached || undefined,
      pid: Services.appinfo.processID,
      firefox: Services.appinfo.version,
      buildID: Services.appinfo.appBuildID,
      headless: !!Core.config.headless,
      profile: Services.dirsvc.get("ProfD", Ci.nsIFile).path,
      uptimeMs: Date.now() - Core.startedAt,
      windows: windows.length,
      tabs: Core.allTabs().length,
      focusGuard: this.guard.wanted ? lazy.FocusGuard.status() : { installed: false, mode: "off" },
      ownsForeground: Core.config.headless ? false : lazy.FocusGuard.ownsForeground(),
      // What a start that takes too long is waiting for.
      starting: Core.isReady ? undefined : Array.from(Services.wm.getEnumerator(null), w => [w.document?.documentURI, w.document?.readyState, w.gBrowserInit?.delayedStartupFinished].join(" ")),
    };
  },

  guardControl({ mode }) {
    if (!this.guard.installed) {
      throw new DeepfoxError("the focus guard is not installed in this session (headless, or started with activate)");
    }
    if (mode !== undefined) {
      const n = { off: 0, background: 1, always: 2 }[mode];
      if (n === undefined) {
        throw new DeepfoxError("mode must be off, background or always");
      }
      lazy.FocusGuard.setMode(n);
    }
    return lazy.FocusGuard.status();
  },

  quit({ force = true } = {}) {
    if (Core.attached) {
      throw new DeepfoxError("this is the user's own Firefox; an agent does not quit it");
    }
    this.quitting = true;
    // Reply first, then leave.
    Services.tm.dispatchToMainThread(() => {
      Services.startup.quit(force ? Ci.nsIAppStartup.eForceQuit : Ci.nsIAppStartup.eAttemptQuit);
    });
    return { quitting: true };
  },
};
