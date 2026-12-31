/* deepfox agent — developer-tools data: console, cookies, memory, profiler,
 * and opening the real DevTools toolbox for a tab. */
import { Core, DeepfoxError } from "resource://deepfox/Core.sys.mjs";

const lazy = {};
ChromeUtils.defineLazyGetter(lazy, "gDevTools", () => {
  const { require } = ChromeUtils.importESModule("resource://devtools/shared/loader/Loader.sys.mjs");
  return require("devtools/client/framework/devtools").gDevTools;
});

const MAX_CONSOLE = 5000;
const CONSOLE_TRIM_SLACK = 500;
const consoleLog = [];
let consoleSeq = 0;
let started = false;
const innerTabCache = new Map();

function pushConsole(entry) {
  entry.id = ++consoleSeq;
  consoleLog.push(entry);
  // Trim in batches instead of shifting a 5000-entry array on every log.
  if (consoleLog.length > MAX_CONSOLE + CONSOLE_TRIM_SLACK) {
    consoleLog.splice(0, consoleLog.length - MAX_CONSOLE);
  }
}

function tabOfInnerWindow(innerWindowID) {
  if (!innerWindowID) {
    return null;
  }
  if (innerTabCache.has(innerWindowID)) {
    return innerTabCache.get(innerWindowID);
  }
  // WindowGlobalParent is not exposed on every Firefox ES-module global.
  // Resolve against live browsing contexts, including OOP subframes.
  let found = null;
  for (const tab of Core.allTabs()) {
    const bc = tab.linkedBrowser?.browsingContext;
    for (const frame of bc?.getAllBrowsingContextsInSubtree() ?? []) {
      if (frame.currentWindowGlobal?.innerWindowId === innerWindowID) {
        found = Core.tabId(tab);
        break;
      }
    }
    if (found !== null) break;
  }
  if (innerTabCache.size >= 4096) {
    innerTabCache.clear();
  }
  innerTabCache.set(innerWindowID, found);
  return found;
}

const consoleListener = {
  QueryInterface: ChromeUtils.generateQI(["nsIConsoleListener"]),
  observe(message) {
    try {
      if (!(message instanceof Ci.nsIScriptError)) {
        return;
      }
      const tab = tabOfInnerWindow(message.innerWindowID);
      if (Core.attached && !Core.clientOf(Core.tabById(tab))) {
        return;
      }
      const flags = message.flags;
      let level = "error";
      if (flags & Ci.nsIScriptError.warningFlag) {
        level = "warn";
      } else if (flags & Ci.nsIScriptError.infoFlag) {
        level = "info";
      }
      pushConsole({
        time: message.timeStamp || Date.now(),
        tab,
        kind: "browser",
        level,
        text: message.errorMessage,
        source: message.sourceName || undefined,
        line: message.lineNumber || undefined,
        column: message.columnNumber || undefined,
        category: message.category || undefined,
        chrome: message.isFromChromeContext || undefined,
      });
    } catch (e) {}
  },
};

export const Dev = {
  /** console.* call forwarded from a page's process. */
  onConsoleAPI(browsingContext, data, kind = "console") {
    const tab = Core.tabForBrowsingContext(browsingContext);
    if (Core.attached && !Core.clientOf(tab)) {
      return;
    }
    pushConsole({
      time: data.time || Date.now(),
      tab: tab ? Core.tabId(tab) : null,
      kind,
      category: data.category,
      level: data.level === "warning" ? "warn" : data.level,
      text: data.text,
      source: data.source || undefined,
      line: data.line || undefined,
      column: data.column || undefined,
      frame: browsingContext?.parent ? browsingContext.id : undefined,
      ui: browsingContext && !browsingContext.isContent ? true : undefined,
    });
  },
};

const SAMESITE = ["none", "lax", "strict"];

function cookieInfo(c) {
  const info = {
    name: c.name,
    value: c.value,
    domain: c.host,
    path: c.path,
    secure: c.isSecure,
    httpOnly: c.isHttpOnly,
    sameSite: SAMESITE[c.sameSite] ?? "unset",
  };
  if (c.isSession) {
    info.session = true;
  } else {
    info.expires = new Date(c.expiry).toISOString();
  }
  const oa = c.originAttributes;
  if (oa.userContextId) {
    info.container = oa.userContextId;
  }
  if (oa.privateBrowsingId) {
    info.private = true;
  }
  if (oa.partitionKey) {
    info.partitionKey = oa.partitionKey;
  }
  return info;
}

function hostOf(p) {
  if (p.domain) {
    return String(p.domain).replace(/^\./, "");
  }
  let url = p.url;
  if (!url) {
    url = Core.resolveTab(p.tab).browser.currentURI.spec;
  }
  try {
    return Services.io.newURI(url).host;
  } catch (e) {
    throw new DeepfoxError(`cannot derive a host from ${url}; pass url or domain`);
  }
}

const domainMatches = (cookieHost, host) => {
  const c = cookieHost.replace(/^\./, "");
  return host === c || host.endsWith("." + c) || c.endsWith("." + host);
};

function originAttributesFor(p) {
  const oa = {};
  if (p.container !== undefined) {
    oa.userContextId = Number(p.container);
  }
  if (p.private) {
    oa.privateBrowsingId = 1;
  }
  if (p.container === undefined && !p.private && p.tab !== undefined) {
    const o = Core.resolveTab(p.tab).browser.contentPrincipal?.originAttributes;
    if (o) {
      oa.userContextId = o.userContextId;
      oa.privateBrowsingId = o.privateBrowsingId;
    }
  }
  return oa;
}

function censusSummary(census, top) {
  const out = { totalBytes: 0, totalCount: 0, byType: {}, topObjectClasses: [] };
  for (const [type, value] of Object.entries(census)) {
    if (type === "objects") {
      let bytes = 0;
      let count = 0;
      const classes = [];
      for (const [cls, v] of Object.entries(value)) {
        bytes += v.bytes;
        count += v.count;
        classes.push({ class: cls, count: v.count, bytes: v.bytes });
      }
      classes.sort((a, b) => b.bytes - a.bytes);
      out.topObjectClasses = classes.slice(0, top);
      out.byType.objects = { count, bytes };
    } else if (typeof value.bytes === "number") {
      out.byType[type] = { count: value.count, bytes: value.bytes };
    } else {
      let bytes = 0;
      let count = 0;
      for (const v of Object.values(value)) {
        bytes += v.bytes ?? 0;
        count += v.count ?? 0;
      }
      out.byType[type] = { count, bytes };
    }
  }
  for (const v of Object.values(out.byType)) {
    out.totalBytes += v.bytes;
    out.totalCount += v.count;
  }
  return out;
}

export const methods = {
  /** Console output: console.* calls plus JS/CSS/security errors and warnings. */
  "dev.console"({ tab, level, since, limit = 100, search, include_browser = false, clear = false } = {}) {
    const tabId = tab === undefined || tab === null ? null : Core.resolveTab(tab).id;
    const levels = level ? new Set([].concat(level).map(l => (l === "warning" ? "warn" : l))) : null;
    const needle = search ? String(search).toLowerCase() : null;
    const matches = consoleLog.filter(e => {
      if (tabId !== null && e.tab !== tabId) {
        return false;
      }
      if (Core.attached && Core.clientOf(Core.tabById(e.tab)) !== Core.client) {
        return false;
      }
      if (tabId === null && e.tab === null && !include_browser) {
        return false;
      }
      if (since !== undefined && e.id <= Number(since)) {
        return false;
      }
      if (levels && !levels.has(e.level)) {
        return false;
      }
      if (needle && !e.text?.toLowerCase().includes(needle)) {
        return false;
      }
      return true;
    });
    const shown = matches.slice(-limit).map(e => ({
      ...e,
      time: new Date(e.time).toISOString(),
      text: e.text?.length > 2000 ? e.text.slice(0, 2000) + "…" : e.text,
    }));
    if (clear) {
      const ids = new Set(matches.map(e => e.id));
      for (let i = consoleLog.length - 1; i >= 0; i--) {
        if (ids.has(consoleLog[i].id)) {
          consoleLog.splice(i, 1);
        }
      }
    }
    return { total: matches.length, shown: shown.length, lastId: consoleSeq, messages: shown };
  },

  "dev.cookies"(p = {}) {
    const op = p.op ?? "list";
    switch (op) {
      case "list": {
        let cookies;
        if (p.all) {
          cookies = Services.cookies.cookies;
        } else {
          const host = hostOf(p);
          const pattern = p.private || (p.tab !== undefined && originAttributesFor(p).privateBrowsingId) ? { privateBrowsingId: 1 } : {};
          cookies = Services.cookies.getCookiesWithOriginAttributes(JSON.stringify(pattern), host).filter(c => domainMatches(c.host, host));
        }
        if (p.name) {
          cookies = cookies.filter(c => c.name === p.name);
        }
        if (p.container !== undefined) {
          cookies = cookies.filter(c => (c.originAttributes.userContextId ?? 0) === Number(p.container));
        }
        const limit = p.limit ?? 200;
        return { count: cookies.length, cookies: cookies.slice(0, limit).map(cookieInfo) };
      }
      case "set": {
        if (!p.name) {
          throw new DeepfoxError("name is required");
        }
        const host = hostOf(p);
        let secure = p.secure;
        let scheme = Ci.nsICookie.SCHEME_UNSET;
        const url = p.url ?? (p.domain ? null : Core.resolveTab(p.tab).browser.currentURI.spec);
        if (url) {
          const https = url.startsWith("https:");
          scheme = https ? Ci.nsICookie.SCHEME_HTTPS : Ci.nsICookie.SCHEME_HTTP;
          secure ??= https;
        }
        const session = p.expires === undefined || p.expires === null;
        const expiry = session
          ? Number.MAX_SAFE_INTEGER
          : Services.cookies.maybeCapExpiry(typeof p.expires === "number" ? p.expires * 1000 : Date.parse(p.expires));
        const sameSite = { none: Ci.nsICookie.SAMESITE_NONE, lax: Ci.nsICookie.SAMESITE_LAX, strict: Ci.nsICookie.SAMESITE_STRICT }[
          String(p.sameSite ?? "").toLowerCase()
        ] ?? Ci.nsICookie.SAMESITE_UNSET;
        const domain = p.domain && String(p.domain).startsWith(".") ? p.domain : p.host_only === false ? "." + host : host;
        const cv = Services.cookies.add(
          domain,
          p.path ?? "/",
          p.name,
          String(p.value ?? ""),
          !!secure,
          !!p.httpOnly,
          session,
          expiry,
          originAttributesFor(p),
          sameSite,
          scheme
        );
        if (cv.result !== Ci.nsICookieValidation.eOK) {
          throw new DeepfoxError(`cookie rejected: ${cv.errorString}`);
        }
        return { set: true, domain, name: p.name, path: p.path ?? "/" };
      }
      case "delete": {
        const host = hostOf(p);
        let removed = 0;
        for (const c of Services.cookies.getCookiesWithOriginAttributes("{}", host)) {
          if (!domainMatches(c.host, host)) {
            continue;
          }
          if (p.name && c.name !== p.name) {
            continue;
          }
          if (p.path && c.path !== p.path) {
            continue;
          }
          Services.cookies.remove(c.host, c.name, c.path, c.originAttributes);
          removed++;
        }
        return { removed };
      }
      case "clear":
        if (!p.all && !p.domain && !p.url) {
          throw new DeepfoxError("clear needs domain, url, or all: true");
        }
        if (p.all) {
          Core.spareUser("clearing every cookie would sign them out everywhere; pass a domain");
          const n = Services.cookies.cookies.length;
          Services.cookies.removeAll();
          return { removed: n };
        }
        return methods["dev.cookies"]({ ...p, op: "delete", name: undefined });
    }
    throw new DeepfoxError(`unknown cookie op ${op}`);
  },

  /** Per-process memory and CPU, with the tabs each content process hosts. */
  async "dev.memory"() {
    const info = await ChromeUtils.requestProcInfo();
    const tabsByPid = new Map();
    for (const tab of Core.allTabs()) {
      const pid = tab.linkedBrowser?.browsingContext?.currentWindowGlobal?.osPid;
      if (pid && pid !== -1) {
        if (!tabsByPid.has(pid)) {
          tabsByPid.set(pid, []);
        }
        tabsByPid.get(pid).push({ tab: Core.tabId(tab), url: tab.linkedBrowser.currentURI?.spec });
      }
    }
    const mb = n => Math.round((n / 1048576) * 10) / 10;
    const procs = [{ pid: info.pid, type: "parent", memoryMB: mb(info.memory), cpuMs: Math.round(info.cpuTime / 1e6) }];
    for (const child of info.children) {
      const p = { pid: child.pid, type: child.type, memoryMB: mb(child.memory), cpuMs: Math.round(child.cpuTime / 1e6) };
      if (child.origin) {
        p.origin = child.origin;
      }
      if (tabsByPid.has(child.pid)) {
        p.tabs = tabsByPid.get(child.pid);
      }
      procs.push(p);
    }
    procs.sort((a, b) => b.memoryMB - a.memoryMB);
    return { totalMB: mb(procs.reduce((n, p) => n + p.memoryMB * 1048576, 0)), processes: procs };
  },

  /**
   * Heap snapshot of a tab's page (or of the browser process), summarised
   * the way the DevTools Memory panel's census does.
   */
  async "dev.heap"({ tab, target = "page", top = 25, keep_file = false } = {}) {
    let path;
    if (target === "browser") {
      path = ChromeUtils.saveHeapSnapshot({ runtime: true });
    } else {
      const t = Core.resolveTab(tab);
      const actor = t.browser.browsingContext.currentWindowGlobal.getActor("Deepfox");
      // The parent broker only accepts snapshot-file requests while a
      // DevTools consumer is active. Use its public lifecycle API; otherwise
      // Firefox correctly kills the content process for the unexpected IPC.
      ChromeUtils.notifyDevToolsOpened();
      let reply;
      try {
        reply = await Core.withTimeout(actor.sendQuery("heapSnapshot", { scope: target === "process" ? "runtime" : "window" }), 120000, "heap snapshot");
      } finally {
        ChromeUtils.notifyDevToolsClosed();
      }
      if (!reply.ok) {
        throw new DeepfoxError(`heap snapshot failed: ${reply.error.message}`);
      }
      path = reply.value.path;
    }
    const snapshot = ChromeUtils.readHeapSnapshot(path);
    const census = snapshot.takeCensus({
      breakdown: {
        by: "coarseType",
        objects: { by: "objectClass", then: { by: "count", count: true, bytes: true }, other: { by: "count", count: true, bytes: true } },
        scripts: { by: "count", count: true, bytes: true },
        strings: { by: "count", count: true, bytes: true },
        other: { by: "internalType", then: { by: "count", count: true, bytes: true } },
        domNode: { by: "descriptiveType", then: { by: "count", count: true, bytes: true } },
      },
    });
    const out = censusSummary(census, top);
    out.snapshotCreated = new Date(snapshot.creationTime / 1000).toISOString();
    if (keep_file) {
      out.file = path;
    } else {
      IOUtils.remove(path, { ignoreAbsent: true }).catch(() => {});
    }
    return out;
  },

  /** Gecko profiler: start, then stop with a path to save the profile JSON. */
  async "dev.profiler"({ action = "status", path, interval = 1, entries = 4000000, features, threads } = {}) {
    const profiler = Services.profiler;
    switch (action) {
      case "start":
        profiler.StartProfiler(entries, interval, features ?? ["js", "stackwalk", "cpu", "screenshots"], threads ?? ["GeckoMain", "Compositor", "Renderer", "DOM Worker"]);
        return { active: true };
      case "stop": {
        if (!profiler.IsActive()) {
          throw new DeepfoxError("the profiler is not running");
        }
        let saved = null;
        if (path) {
          await profiler.dumpProfileToFileAsync(path);
          saved = { path, bytes: (await IOUtils.stat(path)).size, view: "open it at https://profiler.firefox.com (Load a profile from file)" };
        }
        profiler.StopProfiler();
        return { active: false, saved };
      }
      default:
        return { active: profiler.IsActive() };
    }
  },

  /**
   * Open (or close) the real DevTools toolbox on a tab, e.g. for a human
   * watching a visible session. The data itself is available without the
   * UI through the network_*, console_* and storage tools.
   */
  async "dev.toolbox"({ tab, panel = "webconsole", action = "open", host } = {}) {
    const t = Core.resolveTab(tab);
    if (action === "close") {
      await lazy.gDevTools.closeToolboxForTab(t.tab);
      return { open: false };
    }
    const ids = { console: "webconsole", debugger: "jsdebugger", network: "netmonitor", style: "styleeditor" };
    const toolId = ids[panel] ?? panel;
    const options = { toolId };
    if (host) {
      options.hostType = host;
    }
    const toolbox = await lazy.gDevTools.showToolboxForTab(t.tab, options);
    return { open: true, panel: toolbox.currentToolId, host: toolbox.hostType };
  },
};

export function start() {
  if (!started) {
    started = true;
    Services.console.registerListener(consoleListener);
  }
}

export function stop() {
  started = false;
  Services.console.unregisterListener(consoleListener);
  consoleLog.length = 0;
  innerTabCache.clear();
}

export function init() {
  if (!Core.attached) {
    start();
  }
}
