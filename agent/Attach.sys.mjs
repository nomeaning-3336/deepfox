/* deepfox agent — working inside the user's own, already running Firefox.
 *
 * Here the browser belongs to the user, not to an agent. Until an agent
 * connects this is one idle loopback socket. Each connected agent (a Client)
 * works in tabs of its own, in the background of the user's window: it never
 * changes the selected tab, the focus, a preference or anything about tabs no
 * agent works in. When the last agent leaves, every hook is removed again.
 */
import { Core, DeepfoxError } from "resource://deepfox/Core.sys.mjs";
import { Agent, Connection } from "resource://deepfox/Agent.sys.mjs";
import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";

/** Attribute on agents' tabs, "busy" while a command is at work there. */
const MARK = "deepfox";
/** Their titles are a rainbow, which flows while the agent works. */
const RAINBOW = Array.from({ length: 7 }, (_, i) => `light-dark(oklch(0.56 0.19 ${i * 60}), oklch(0.82 0.14 ${i * 60}))`);
const SHEET =
  "data:text/css," +
  encodeURIComponent(`
@media not (forced-colors) {
  .tabbrowser-tab[${MARK}] .tab-label {
    color: transparent !important;
    background: linear-gradient(90deg in oklch, ${RAINBOW}) 0 0 / 240px 100% repeat-x text;
    animation: deepfox-flow 6s steps(90) infinite paused;
  }
  .tabbrowser-tab[${MARK}="busy"] .tab-label { animation-play-state: running; }
}
@media (prefers-reduced-motion) {
  .tabbrowser-tab[${MARK}] .tab-label { animation: none; }
}
@keyframes deepfox-flow { to { background-position-x: 240px; } }`);
const TAB_EVENTS = ["TabOpen", "TabSelect"];
const TOPICS = ["browser-delayed-startup-finished", "browsing-context-attached", "window-global-created"];
/** Marks agents' tabs in the saved session, see sweep(). */
const TAG = "deepfox-agent";
/** A tab or window opened this soon after agent input was opened by the agent. */
const INPUT_WINDOW = 2000;
/** An agent that has sent nothing for this long lets its tabs sleep. */
const DOZE_AFTER = 120000;

const keyOf = tab => tab?.linkedBrowser?.permanentKey;
const windowOf = tab => tab.ownerDocument.defaultView;

function mute(tab) {
  if (!tab.linkedBrowser.audioMuted) {
    tab.toggleMuteAudio();
  }
  // Muted before it had a tab (a pop-up): only the icon is missing.
  tab.toggleAttribute("muted", true);
}

const removeTab = tab =>
  windowOf(tab).gBrowser.removeTab(tab, { animate: false, skipPermitUnload: true, skipSessionStore: true, closeWindowWithLastTab: false });

class Client {
  tabs = new Map(); // permanentKey -> whether an agent opened the tab
  current = null; // permanentKey of the tab commands go to by default
  frame = null; // browsing context id that last received input
  busy = 0; // commands being worked on
  lit = new Set(); // tabs whose title is flowing
  lastInput = 0;

  constructor(conn) {
    this.conn = conn;
  }

  tabFor(key) {
    return key ? (Core.allTabs().find(tab => keyOf(tab) === key && !tab.closing) ?? null) : null;
  }

  get currentTab() {
    return this.tabFor(this.current);
  }

  set currentTab(tab) {
    if (tab) {
      this.engage(tab);
    }
    this.current = keyOf(tab) ?? null;
    this.frame = null;
  }

  /** Whether this agent opened the tab, as opposed to working in the user's. */
  opened(tab) {
    return this.tabs.get(keyOf(tab)) === true;
  }

  /** Start working in a tab: keep it rendering and record its activity. */
  engage(tab, opened = false) {
    const owner = Core.clientOf(tab);
    if (owner && owner !== this) {
      throw new DeepfoxError("another agent is working in that tab; open your own with tab_open");
    }
    if (!owner) {
      this.tabs.set(keyOf(tab), opened);
      if (opened) {
        mute(tab);
        windowOf(tab).SessionStore.setCustomTabValue(tab, TAG, "1");
      }
      hello(tab.linkedBrowser?.browsingContext);
    }
    if (this.opened(tab)) {
      // Every time: a tab moved to another window is a new element.
      tab.setAttribute(MARK, "busy");
      this.lit.add(tab);
      this.rest();
    }
    Core.wake(tab);
  }

  /** Titles stand still again a moment after the last command. */
  rest() {
    clearTimeout(this.restTimer);
    this.restTimer = setTimeout(() => {
      if (this.busy) {
        this.rest();
        return;
      }
      for (const tab of this.lit) {
        tab.setAttribute(MARK, "");
      }
      this.lit.clear();
    }, 1000);
  }

  /** Called whenever the agent uses a tab. */
  awake() {
    clearTimeout(this.dozeTimer);
    if (Core.clients.has(this)) {
      this.dozeTimer = setTimeout(() => this.doze(), DOZE_AFTER);
    }
  }

  /** Back to what Firefox does with background tabs; the next use wakes them. */
  doze() {
    if (this.busy) {
      this.awake();
      return;
    }
    for (const key of this.tabs.keys()) {
      const tab = this.tabFor(key);
      if (tab?.linkedPanel && !tab.selected) {
        tab.linkedBrowser.docShellIsActive = false;
      }
    }
    Core.letWindowsRest();
  }

  openTab(win = Core.topWindow(), options = {}, url = "about:blank") {
    if (!win) {
      throw new DeepfoxError("the user has no ordinary Firefox window open (private windows are off limits); open one with window_open");
    }
    const tab = win.gBrowser.addTab(url, { triggeringPrincipal: Core.systemPrincipal, skipAnimation: true, ...options });
    this.engage(tab, true);
    this.current = keyOf(tab);
    this.frame = null;
    return tab;
  }

  /** Close what this agent opened, unless the user is looking at it. */
  release() {
    Core.clients.delete(this);
    clearTimeout(this.dozeTimer);
    clearTimeout(this.restTimer);
    for (const win of Core.windows({ all: true })) {
      // A window opened for the agent holds nothing of the user's.
      if (Core.windows().length > 1 && [...win.gBrowser.tabs].every(tab => this.opened(tab))) {
        win.skipNextCanClose = true;
        win.close();
      }
    }
    for (const [key, opened] of this.tabs) {
      const tab = this.tabFor(key);
      if (!tab) {
        continue;
      }
      try {
        if (opened && !tab.selected) {
          removeTab(tab);
          continue;
        }
        windowOf(tab).SessionStore.deleteCustomTabValue(tab, TAG);
        tab.removeAttribute(MARK);
        for (const bc of tab.linkedBrowser.browsingContext?.getAllBrowsingContextsInSubtree() ?? []) {
          bc.currentWindowGlobal?.getActor("Deepfox").sendAsyncMessage("release", {});
        }
        if (!tab.selected) {
          tab.linkedBrowser.docShellIsActive = false;
        }
      } catch (e) {
        dump(`deepfox: could not release a tab: ${e}\n`);
      }
    }
    this.tabs.clear();
    Core.letWindowsRest();
  }
}

/** Bring the page half up early, so console output is caught from the start. */
function hello(bc) {
  for (const frame of bc?.getAllBrowsingContextsInSubtree() ?? []) {
    try {
      frame.currentWindowGlobal?.getActor("Deepfox").sendAsyncMessage("hello", { emulate: true });
    } catch (e) {}
  }
}

export const Attach = {
  async listen(home, agent) {
    // Made, and closed to other accounts, by `deepfox install`.
    if (!(await IOUtils.exists(home))) {
      throw new Error(`${home} is missing; run "deepfox install"`);
    }
    // Restoring a session replaces tabs; agents have to wait until it is done.
    await Core.topWindow()?.SessionStore.promiseAllWindowsRestored;
    this.sweep();
    const token = Array.from(crypto.getRandomValues(new Uint8Array(24)), b => b.toString(16).padStart(2, "0")).join("");
    this.token = token;
    this.socket = Cc["@mozilla.org/network/server-socket;1"].createInstance(Ci.nsIServerSocket);
    this.socket.init(-1, true, -1);
    this.socket.asyncListen({
      onSocketAccepted: (socket, transport) => this.accept(transport),
      onStopListening() {},
    });
    // Whoever can read this file can already read the profile beside it.
    const pid = Services.appinfo.processID;
    this.live = PathUtils.join(home, `live-${pid}.json`);
    Services.obs.addObserver(this, "quit-application");
    await IOUtils.writeJSON(
      this.live,
      { pid, agent, port: this.socket.port, token, profile: PathUtils.profileDir, version: Services.appinfo.version, buildID: Services.appinfo.appBuildID },
      { tmpPath: this.live + ".tmp" }
    );
  },

  /** Agents' tabs that a crash or quit left in the session the user got back. */
  sweep() {
    for (const { gBrowser, SessionStore } of Core.windows()) {
      for (const tab of [...gBrowser.tabs]) {
        if (SessionStore.getCustomTabValue(tab, TAG) && !Core.clientOf(tab)) {
          removeTab(tab);
        }
      }
    }
  },

  /** Nothing is accepted before a first line carrying the right token. */
  accept(transport) {
    let client = null;
    const conn = new Connection(transport, {
      onMessage: line => {
        if (client) {
          this.command(line, client);
          return;
        }
        let token;
        try {
          token = JSON.parse(line).hello?.token;
        } catch (e) {}
        if (token !== this.token) {
          conn.close();
          return;
        }
        clearTimeout(timer);
        client = new Client(conn);
        this.join(client);
        conn.send({ hello: { pid: Services.appinfo.processID, version: Services.appinfo.version, profile: PathUtils.profileDir } });
      },
      onClose: () => {
        clearTimeout(timer);
        if (client) {
          this.leave(client);
        }
      },
    });
    const timer = setTimeout(() => conn.close(), 10000);
  },

  command(line, client) {
    if (/^\{"id":\d+,"method":"agent\.leave"/.test(line)) {
      this.leave(client);
      client.conn.send({ id: JSON.parse(line).id, result: { left: true } });
      return;
    }
    client.busy++;
    Agent.dispatch(line, client.conn, client).finally(() => client.busy--);
  },

  join(client) {
    if (!Core.clients.size) {
      Agent.registerActor({});
      Agent.loadMethods();
      for (const start of Agent.starters) {
        start();
      }
      for (const win of Core.windows({ all: true })) {
        this.watch(win);
      }
      for (const topic of TOPICS) {
        Services.obs.addObserver(this, topic);
      }
      this.sweep();
    }
    Core.clients.add(client);
  },

  leave(client) {
    if (!Core.clients.has(client)) {
      return;
    }
    client.release();
    for (const reset of Agent.resetters) {
      reset(client);
    }
    if (Core.clients.size) {
      return;
    }
    for (const stop of Agent.stoppers) {
      stop();
    }
    for (const win of Core.windows({ all: true })) {
      for (const type of TAB_EVENTS) {
        win.gBrowser.tabContainer.removeEventListener(type, this);
      }
      try {
        win.windowUtils.removeSheetUsingURIString(SHEET, win.windowUtils.AUTHOR_SHEET);
      } catch (e) {} // a window that never got it
    }
    for (const topic of TOPICS) {
      Services.obs.removeObserver(this, topic);
    }
    ChromeUtils.unregisterWindowActor("Deepfox");
  },

  watch(win) {
    for (const type of TAB_EVENTS) {
      win.gBrowser.tabContainer.addEventListener(type, this);
    }
    try {
      win.windowUtils.loadSheetUsingURIString(SHEET, win.windowUtils.AUTHOR_SHEET);
    } catch (e) {
      dump(`deepfox: could not style agents' tabs: ${e}\n`);
    }
  },

  observe(subject, topic) {
    switch (topic) {
      case "quit-application":
        for (const client of [...Core.clients]) {
          this.leave(client);
        }
        this.socket.close();
        try {
          new FileUtils.File(this.live).remove(false);
        } catch (e) {}
        break;
      case "browser-delayed-startup-finished":
        this.watch(subject);
        this.pullPopup(subject);
        break;
      case "browsing-context-attached":
        if (subject.isContent && !subject.parent) {
          this.muteContext(subject);
        }
        break;
      case "window-global-created": {
        const bc = subject.browsingContext;
        if (bc?.isContent && Core.clientOf(Core.tabForBrowsingContext(bc))) {
          // The document is not reachable yet at this point.
          Services.tm.dispatchToMainThread(() => hello(bc));
        }
        break;
      }
    }
  },

  /**
   * The mute state belongs to a tab's browsing context, and going to another
   * site replaces that. Firefox mutes the new one once its page is running;
   * do it before, so that no page of an agent is ever heard.
   */
  muteContext(bc) {
    const tab = Core.allTabs().find(t => t.linkedPanel && t.linkedBrowser.browserId === bc.browserId);
    const opener = bc.opener && Core.tabForBrowsingContext(bc.opener);
    if (tab ? Core.clientOf(tab) && tab.hasAttribute("muted") : opener && this.causedBy(opener)) {
      bc.mediaController?.mute();
    }
  },

  /** The agent whose page caused `opener`'s tab to open something just now. */
  causedBy(opener) {
    const client = Core.clientOf(opener);
    return client && (!opener.selected || Date.now() - client.lastInput < INPUT_WINDOW) ? client : null;
  },

  adopt(client, tab) {
    client.engage(tab, true);
    client.conn.send({ event: "opened", data: { tab: Core.tabId(tab) } });
  },

  handleEvent({ type, target: tab, detail }) {
    if (type === "TabOpen") {
      const client = this.causedBy(tab.openerTab);
      if (client && !Core.clientOf(tab)) {
        // The user stays where they are, whatever the page asked for.
        this.pulled = { tab, until: Date.now() + INPUT_WINDOW };
        this.adopt(client, tab);
      }
    } else if (type === "TabSelect" && this.pulled?.tab === tab && Date.now() < this.pulled.until) {
      this.pulled = null;
      const back = detail?.previousTab;
      Services.tm.dispatchToMainThread(() => {
        if (back?.isConnected && !back.closing && tab.selected) {
          windowOf(back).gBrowser.selectedTab = back;
          Core.wake(tab);
        }
      });
    }
  },

  /** A pop-up window opened by an agent's page becomes a background tab. */
  pullPopup(win) {
    const tab = win.gBrowser.selectedTab;
    const opener = Core.tabForBrowsingContext(tab.linkedBrowser.browsingContext?.opener);
    const client = opener && this.causedBy(opener);
    if (client) {
      const { gBrowser } = windowOf(opener);
      this.adopt(client, gBrowser.adoptTab(tab, { tabIndex: gBrowser.tabs.length }));
    }
  },
};

const { FileUtils } = ChromeUtils.importESModule("resource://gre/modules/FileUtils.sys.mjs");
