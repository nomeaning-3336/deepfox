/* deepfox agent — the browser itself: about:config preferences, add-ons,
 * history, bookmarks, site permissions, clearing data,
 * containers, menu commands, and privileged script evaluation. */
import { Core, DeepfoxError } from "resource://deepfox/Core.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  AddonManager: "resource://gre/modules/AddonManager.sys.mjs",
  ContextualIdentityService: "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs",
  ExtensionPermissions: "resource://gre/modules/ExtensionPermissions.sys.mjs",
  FileUtils: "resource://gre/modules/FileUtils.sys.mjs",
  PlacesUtils: "resource://gre/modules/PlacesUtils.sys.mjs",
});

const INSTALL_ERRORS = {
  [-1]: "network failure while downloading the add-on",
  [-2]: "the downloaded file did not match the expected hash",
  [-3]: "the file is not a valid add-on package",
  [-4]: "the file could not be read or written",
  [-5]: "the add-on is not signed; release Firefox only installs unsigned add-ons temporarily (temporary: true)",
  [-10]: "the add-on is blocklisted",
  [-11]: "the add-on is not compatible with this Firefox version",
  [-12]: "this type of add-on is not supported",
};

// ------------------------------------------------------------------- prefs
function prefInfo(name) {
  const prefs = Services.prefs;
  const type = prefs.getPrefType(name);
  const read = branch => {
    try {
      switch (type) {
        case prefs.PREF_BOOL:
          return branch.getBoolPref(name);
        case prefs.PREF_INT:
          return branch.getIntPref(name);
        case prefs.PREF_STRING:
          return branch.getStringPref(name);
      }
    } catch (e) {}
    return undefined;
  };
  if (type === prefs.PREF_INVALID) {
    return { name, exists: false };
  }
  const info = {
    name,
    value: read(prefs),
    type: { [prefs.PREF_BOOL]: "boolean", [prefs.PREF_INT]: "integer", [prefs.PREF_STRING]: "string" }[type],
    modified: prefs.prefHasUserValue(name),
  };
  if (info.modified) {
    info.default = read(prefs.getDefaultBranch(""));
  }
  if (prefs.prefIsLocked(name)) {
    info.locked = true;
  }
  return info;
}

function setPref(name, value) {
  const prefs = Services.prefs;
  let type = prefs.getPrefType(name);
  if (type === prefs.PREF_INVALID) {
    type = typeof value === "boolean" ? prefs.PREF_BOOL : Number.isInteger(value) ? prefs.PREF_INT : prefs.PREF_STRING;
  }
  switch (type) {
    case prefs.PREF_BOOL:
      if (typeof value !== "boolean") {
        throw new DeepfoxError(`${name} is a boolean preference; got ${JSON.stringify(value)}`);
      }
      prefs.setBoolPref(name, value);
      break;
    case prefs.PREF_INT:
      if (!Number.isInteger(value)) {
        throw new DeepfoxError(`${name} is an integer preference; got ${JSON.stringify(value)}`);
      }
      prefs.setIntPref(name, value);
      break;
    default:
      prefs.setStringPref(name, String(value));
  }
}

// ------------------------------------------------------------------ addons
function addonInfo(addon) {
  const info = {
    id: addon.id,
    name: addon.name,
    version: addon.version,
    type: addon.type,
    enabled: addon.isActive,
  };
  if (addon.userDisabled) {
    info.userDisabled = true;
  }
  if (addon.temporarilyInstalled) {
    info.temporary = true;
  }
  if (addon.isSystem || addon.isBuiltin) {
    info.builtin = true;
  }
  if (addon.type === "extension") {
    const policy = WebExtensionPolicy.getByID(addon.id);
    if (policy) {
      info.baseURL = policy.getURL("");
      info.permissions = [...policy.permissions].slice(0, 40);
    }
    if (addon.optionsURL) {
      info.optionsURL = addon.optionsURL;
    }
  }
  return info;
}

async function runInstall(install) {
  try {
    return await install.install();
  } catch (e) {
    throw new DeepfoxError(`add-on install failed: ${INSTALL_ERRORS[install.error] ?? e?.message ?? "error " + install.error}`);
  }
}

async function getAddon(id) {
  const addon = await lazy.AddonManager.getAddonByID(id);
  if (!addon) {
    throw new DeepfoxError(`no add-on with id ${id}; call addons with op "list"`);
  }
  return addon;
}

// -------------------------------------------------------------- clear data
const CLEAR_FLAGS = {
  cookies: "CLEAR_COOKIES",
  cache: ["CLEAR_NETWORK_CACHE", "CLEAR_IMAGE_CACHE", "CLEAR_JS_CACHE", "CLEAR_CSS_CACHE", "CLEAR_PREFLIGHT_CACHE"],
  storage: "CLEAR_DOM_STORAGES",
  history: ["CLEAR_HISTORY", "CLEAR_SESSION_HISTORY"],
  downloads: "CLEAR_DOWNLOADS",
  permissions: "CLEAR_SITE_PERMISSIONS",
  auth: ["CLEAR_AUTH_TOKENS", "CLEAR_AUTH_CACHE"],
  hsts: "CLEAR_HSTS",
  cert_exceptions: "CLEAR_CERT_EXCEPTIONS",
  site_settings: "CLEAR_CONTENT_PREFERENCES",
  all: "CLEAR_ALL",
};

export const methods = {
  /** about:config. op: get | set | reset | search. */
  "browser.prefs"({ op = "get", name, value, query, limit = 60, modified_only = false } = {}) {
    switch (op) {
      case "get": {
        if (Array.isArray(name)) {
          return name.map(prefInfo);
        }
        if (!name) {
          throw new DeepfoxError("name is required");
        }
        return prefInfo(name);
      }
      case "set": {
        const entries = name && typeof name === "object" ? Object.entries(name) : [[name, value]];
        const out = [];
        for (const [n, v] of entries) {
          if (!n || v === undefined) {
            throw new DeepfoxError("set needs name and value");
          }
          const wasLocked = Services.prefs.prefIsLocked(n);
          if (wasLocked) {
            Services.prefs.unlockPref(n);
          }
          setPref(n, v);
          const info = prefInfo(n);
          if (wasLocked) {
            info.note = "the preference was locked (policy or session default) and has been unlocked";
          }
          out.push(info);
        }
        return out.length === 1 ? out[0] : out;
      }
      case "reset":
        if (!name) {
          throw new DeepfoxError("name is required");
        }
        Services.prefs.clearUserPref(name);
        return prefInfo(name);
      case "search": {
        const q = String(query ?? name ?? "").toLowerCase();
        let names = Services.prefs.getChildList("").filter(n => n.toLowerCase().includes(q));
        if (modified_only) {
          names = names.filter(n => Services.prefs.prefHasUserValue(n));
        }
        names.sort();
        return { count: names.length, prefs: names.slice(0, limit).map(prefInfo) };
      }
    }
    throw new DeepfoxError(`unknown prefs op ${op}`);
  },

  /** Extensions and themes. op: list | install | uninstall | enable | disable | reload. */
  async "browser.addons"({ op = "list", id, path, url, amo, temporary = false, private_browsing = false, type, include_builtin = false } = {}) {
    switch (op) {
      case "list": {
        const addons = await lazy.AddonManager.getAddonsByTypes(type ? [].concat(type) : ["extension", "theme", "dictionary", "locale"]);
        return addons.filter(a => include_builtin || !(a.isSystem || a.isBuiltin || a.hidden)).map(addonInfo);
      }
      case "install": {
        let addon;
        if (amo) {
          // Resolve an addons.mozilla.org slug/id to its signed XPI.
          const res = await fetch(`https://addons.mozilla.org/api/v5/addons/addon/${encodeURIComponent(amo)}/`);
          if (!res.ok) {
            throw new DeepfoxError(`addons.mozilla.org has no add-on "${amo}" (HTTP ${res.status})`);
          }
          url = (await res.json()).current_version?.file?.url;
          if (!url) {
            throw new DeepfoxError(`"${amo}" has no downloadable version`);
          }
        }
        if (path) {
          const file = new lazy.FileUtils.File(path.replace(/\//g, "\\"));
          if (!file.exists()) {
            throw new DeepfoxError(`no such file or folder: ${path}`);
          }
          if (temporary || file.isDirectory()) {
            try {
              addon = await lazy.AddonManager.installTemporaryAddon(file);
            } catch (e) {
              throw new DeepfoxError(`temporary install failed: ${e.message ?? e}`);
            }
          } else {
            const install = await lazy.AddonManager.getInstallForFile(file, null, { source: "internal" });
            addon = await runInstall(install);
          }
        } else if (url) {
          const install = await lazy.AddonManager.getInstallForURL(url, { telemetryInfo: { source: "internal" } });
          addon = await runInstall(install);
        } else {
          throw new DeepfoxError("install needs amo (slug), url (.xpi) or path (.xpi file, or an unpacked folder for a temporary install)");
        }
        if (private_browsing) {
          await lazy.ExtensionPermissions.add(addon.id, { permissions: ["internal:privateBrowsingAllowed"], origins: [] });
          await addon.reload();
        }
        return { installed: addonInfo(await getAddon(addon.id)) };
      }
      case "uninstall": {
        const addon = await getAddon(id);
        await addon.uninstall();
        return { uninstalled: id };
      }
      case "enable":
      case "disable": {
        const addon = await getAddon(id);
        await (op === "enable" ? addon.enable() : addon.disable());
        return addonInfo(await getAddon(id));
      }
      case "reload": {
        const addon = await getAddon(id);
        await addon.reload();
        return addonInfo(await getAddon(id));
      }
    }
    throw new DeepfoxError(`unknown addons op ${op}`);
  },

  /**
   * Run JavaScript with full browser privileges in a browser window's scope
   * (window, document, gBrowser, Services, Cc, Ci, Cu, ChromeUtils, plus
   * `tab` and `browser` for the current tab). `code` is an async function
   * body or a single expression.
   */
  async "browser.eval"({ code, tab, window, timeout = 30000 } = {}) {
    if (typeof code !== "string" || !code.trim()) {
      throw new DeepfoxError("code is required");
    }
    let win;
    let t = null;
    if (Core.attached && tab === undefined && (window !== undefined || !Core.currentTab)) {
      // Browser code needs no tab: neither open one nor work in the user's.
      win = Core.windowById(window);
      t = { win, tab: win.gBrowser.selectedTab, browser: win.gBrowser.selectedBrowser };
    } else if (window !== undefined) {
      win = Core.windowById(window);
    } else {
      try {
        t = Core.resolveTab(tab);
        win = t.win;
      } catch (e) {
        win = Core.topWindow();
      }
    }
    if (!t && win) {
      try {
        t = Core.resolveTab(Core.tabId(win.gBrowser.selectedTab));
      } catch (e) {}
    }
    const sandbox = Cu.Sandbox(Core.systemPrincipal, {
      sandboxPrototype: win,
      wantXrays: false,
      sandboxName: "deepfox-chrome-eval",
    });
    sandbox.tab = t?.tab ?? null;
    sandbox.browser = t?.browser ?? null;
    sandbox.Core = Core;
    const wrap = body => `(async () => { ${body}\n })()`;
    let promise;
    try {
      try {
        promise = Cu.evalInSandbox(wrap(`return (\n${code}\n);`), sandbox, "latest", "deepfox-chrome-eval", 1, false);
      } catch (e) {
        if (e?.name !== "SyntaxError") {
          throw e;
        }
        promise = Cu.evalInSandbox(wrap(code), sandbox, "latest", "deepfox-chrome-eval", 1, false);
      }
      const value = await Core.withTimeout(promise, timeout, "chrome_eval");
      return { value: Core.preview(value) ?? null, type: value === undefined ? "undefined" : typeof value };
    } catch (e) {
      if (e instanceof DeepfoxError) {
        throw e;
      }
      const stack = String(e?.stack ?? "")
        .split("\n")
        .filter(l => l.includes("deepfox-chrome-eval"))
        .slice(0, 6)
        .join("\n");
      throw new DeepfoxError(`chrome script failed: ${e?.name ?? "Error"}: ${e?.message ?? e}${stack ? "\n" + stack : ""}`);
    }
  },

  /** Browsing history search (most recent first). */
  async "browser.history"({ query = "", limit = 30, op = "search", url } = {}) {
    if (op === "remove") {
      if (!url) {
        throw new DeepfoxError("url is required");
      }
      const removed = await lazy.PlacesUtils.history.remove(url);
      return { removed };
    }
    const db = await lazy.PlacesUtils.promiseDBConnection();
    const rows = await db.execute(
      `SELECT url, title, visit_count, last_visit_date FROM moz_places
       WHERE last_visit_date NOT NULL AND (url LIKE :q OR IFNULL(title, '') LIKE :q)
       ORDER BY last_visit_date DESC LIMIT :limit`,
      { q: `%${query}%`, limit: Math.min(limit, 500) }
    );
    return rows.map(r => ({
      url: r.getResultByName("url"),
      title: r.getResultByName("title"),
      visits: r.getResultByName("visit_count"),
      lastVisit: new Date(r.getResultByName("last_visit_date") / 1000).toISOString(),
    }));
  },

  async "browser.bookmarks"({ op = "search", query = "", url, title, folder = "unfiled", guid, limit = 50 } = {}) {
    const B = lazy.PlacesUtils.bookmarks;
    switch (op) {
      case "search": {
        const found = await B.search(query ? { query } : {});
        return found.slice(0, limit).map(b => ({ guid: b.guid, title: b.title, url: b.url?.href, added: b.dateAdded?.toISOString() }));
      }
      case "add": {
        if (!url) {
          throw new DeepfoxError("url is required");
        }
        const parentGuid = { toolbar: B.toolbarGuid, menu: B.menuGuid, unfiled: B.unfiledGuid, mobile: B.mobileGuid }[folder] ?? folder;
        const b = await B.insert({ parentGuid, url, title: title ?? url });
        return { guid: b.guid, title: b.title, url: b.url.href };
      }
      case "remove": {
        if (guid) {
          await B.remove(guid);
          return { removed: 1 };
        }
        if (!url) {
          throw new DeepfoxError("remove needs guid or url");
        }
        const found = await B.search({ url });
        for (const b of found) {
          await B.remove(b.guid);
        }
        return { removed: found.length };
      }
    }
    throw new DeepfoxError(`unknown bookmarks op ${op}`);
  },

  /** Site permissions (camera, geo, notifications, popups, cookies, ...). */
  "browser.permissions"({ op = "list", origin, type, value = "allow", tab } = {}) {
    const principalFor = () => {
      const o = origin ?? Core.resolveTab(tab).browser.contentPrincipal.origin;
      try {
        return Services.scriptSecurityManager.createContentPrincipalFromOrigin(o);
      } catch (e) {
        throw new DeepfoxError(`not an origin: ${o} (expected e.g. https://example.com)`);
      }
    };
    const actions = { allow: Services.perms.ALLOW_ACTION, deny: Services.perms.DENY_ACTION, prompt: Services.perms.PROMPT_ACTION };
    const names = { [Services.perms.ALLOW_ACTION]: "allow", [Services.perms.DENY_ACTION]: "deny", [Services.perms.PROMPT_ACTION]: "prompt" };
    switch (op) {
      case "list": {
        const perms = origin || tab !== undefined ? Services.perms.getAllForPrincipal(principalFor()) : Services.perms.all;
        return perms.slice(0, 500).map(p => ({
          origin: p.principal.origin,
          type: p.type,
          value: names[p.capability] ?? p.capability,
          session: p.expireType === Services.perms.EXPIRE_SESSION || undefined,
        }));
      }
      case "set": {
        if (!type || !(value in actions)) {
          throw new DeepfoxError("set needs type (e.g. geo, camera, microphone, desktop-notification, popup) and value allow|deny|prompt");
        }
        const principal = principalFor();
        Services.perms.addFromPrincipal(principal, type, actions[value]);
        return { origin: principal.origin, type, value };
      }
      case "remove": {
        if (!type) {
          throw new DeepfoxError("remove needs type");
        }
        const principal = principalFor();
        Services.perms.removeFromPrincipal(principal, type);
        return { origin: principal.origin, type, removed: true };
      }
    }
    throw new DeepfoxError(`unknown permissions op ${op}`);
  },

  /** "Clear recent history"/"Clear cookies and site data", scriptable. */
  async "browser.clear_data"({ types = [], host, since_minutes } = {}) {
    if (!host) {
      Core.spareUser("clearing data of all sites would sign them out everywhere; pass a host");
    }
    const svc = Services.clearData;
    let flags = 0;
    for (const t of [].concat(types)) {
      const names = CLEAR_FLAGS[t];
      if (!names) {
        throw new DeepfoxError(`unknown data type "${t}"; choose from ${Object.keys(CLEAR_FLAGS).join(", ")}`);
      }
      for (const n of [].concat(names)) {
        flags |= Ci.nsIClearDataService[n] ?? 0;
      }
    }
    if (!flags) {
      throw new DeepfoxError(`pass types: some of ${Object.keys(CLEAR_FLAGS).join(", ")}`);
    }
    const failed = await new Promise(resolve => {
      if (host) {
        svc.deleteDataFromHost(host, true, flags, resolve);
      } else if (since_minutes) {
        const now = Date.now() * 1000;
        svc.deleteDataInTimeRange(now - since_minutes * 60e6, now, true, flags, resolve);
      } else {
        svc.deleteData(flags, resolve);
      }
    });
    return { cleared: [].concat(types), host: host ?? null, failedFlags: failed };
  },

  /** Container tabs ("contextual identities"). */
  "browser.containers"({ op = "list", name, color = "blue", icon = "circle", id } = {}) {
    const svc = lazy.ContextualIdentityService;
    const describe = c => ({ id: c.userContextId, name: svc.getUserContextLabel(c.userContextId), color: c.color, icon: c.icon });
    switch (op) {
      case "list":
        return svc.getPublicIdentities().map(describe);
      case "create": {
        if (!name) {
          throw new DeepfoxError("name is required");
        }
        return describe(svc.create(name, icon, color));
      }
      case "remove":
        if (!svc.remove(Number(id))) {
          throw new DeepfoxError(`no container with id ${id}`);
        }
        return { removed: Number(id) };
    }
    throw new DeepfoxError(`unknown containers op ${op}`);
  },

  /**
   * Menu and keyboard-shortcut actions are XUL <command>s. op "list" shows
   * the ids available in a window; op "run" executes one (for example
   * View:PageSource, Browser:Reload, cmd_print, Tools:Sanitize).
   */
  "browser.command"({ op = "run", id, window, query } = {}) {
    const win = Core.windowById(window);
    if (op === "list") {
      const q = String(query ?? "").toLowerCase();
      const ids = [];
      for (const el of win.document.querySelectorAll("command[id], key[id][command], key[id][oncommand]")) {
        if (!q || el.id.toLowerCase().includes(q)) {
          ids.push(el.localName === "key" ? `${el.id} (shortcut)` : el.id);
        }
      }
      return { count: ids.length, commands: ids.slice(0, 400) };
    }
    if (!id) {
      throw new DeepfoxError("id is required");
    }
    const el = win.document.getElementById(id);
    if (!el || (el.localName !== "command" && el.localName !== "key")) {
      throw new DeepfoxError(`no command with id ${id} in this window; use op "list" with a query`);
    }
    if (el.getAttribute("disabled") === "true") {
      throw new DeepfoxError(`command ${id} is currently disabled`);
    }
    el.doCommand();
    return { ran: id };
  },

  "browser.info"() {
    const info = {
      firefox: Services.appinfo.version,
      buildID: Services.appinfo.appBuildID,
      channel: Services.prefs.getDefaultBranch("").getCharPref("app.update.channel", ""),
      os: `${Services.appinfo.OS} ${Services.sysinfo.getProperty("version")}`,
      profile: Services.dirsvc.get("ProfD", Ci.nsIFile).path,
      installDir: Services.dirsvc.get("GreD", Ci.nsIFile).path,
      headless: !!Core.config.headless,
      locale: Services.locale.appLocaleAsBCP47,
      userAgent: Cc["@mozilla.org/network/protocol;1?name=http"].getService(Ci.nsIHttpProtocolHandler).userAgent,
      windows: Core.windows().length,
      tabs: Core.allTabs().length,
      privateBrowsingAutostart: Services.prefs.getBoolPref("browser.privatebrowsing.autostart", false),
      policies: Services.policies?.status === Services.policies?.ACTIVE ? "active" : "none",
    };
    return info;
  },
};
