/* deepfox agent — page and browser-UI interaction (parent-process side).
 *
 * Routes each command to the DeepfoxChild actor of the right document: the
 * tab's top frame, one of its (possibly out-of-process) iframes, or — with
 * scope "ui" — the browser window's own chrome document.
 */
import { Core, DeepfoxError } from "resource://deepfox/Core.sys.mjs";
import { LoadWatcher, settle, untilDialog, untilQuiet, openDialogs, pageState } from "resource://deepfox/Tabs.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  FocusGuard: "resource://deepfox/FocusGuard.sys.mjs",
  Net: "resource://deepfox/Net.sys.mjs",
});

const REF_RE = /^(?:f(\d+))?e(\d+)$/;

function rootContext(t, scope) {
  if (scope === "ui") {
    return t.win.browsingContext;
  }
  const bc = t.browser.browsingContext;
  if (!bc) {
    throw new DeepfoxError("the tab has no document yet");
  }
  return bc;
}

async function callFrame(bc, name, data, timeout = 30000) {
  const wgp = bc?.currentWindowGlobal;
  if (!wgp) {
    throw new DeepfoxError("that frame has no document (it is still loading or was removed)", { code: "no-document" });
  }
  let actor;
  try {
    actor = wgp.getActor("Deepfox");
  } catch (e) {
    throw new DeepfoxError(`cannot attach to ${wgp.documentURI?.spec ?? "this document"}: ${e.message}`, { code: "no-actor" });
  }
  let reply;
  try {
    reply = await Core.withTimeout(actor.sendQuery(name, Core.attached ? { ...data, emulate: true } : data), timeout, `"${name}" in the page`);
  } catch (e) {
    if (e instanceof DeepfoxError) {
      throw e;
    }
    throw new DeepfoxError(`the document went away while "${name}" was running (navigation or close)`, { code: "gone" });
  }
  if (!reply.ok) {
    throw new DeepfoxError(reply.error.message, { code: reply.error.code });
  }
  return reply.value;
}

/** Split command params into the frame to talk to and the element target. */
function parseTarget(t, p) {
  const root = rootContext(t, p.scope);
  if (p.ref !== undefined && p.ref !== null && p.ref !== "") {
    const m = REF_RE.exec(String(p.ref).trim().replace(/^\[|\]$/g, ""));
    if (!m) {
      throw new DeepfoxError(`"${p.ref}" is not an element reference; references look like e12 and come from page_snapshot`);
    }
    let bc = root;
    if (m[1]) {
      bc = BrowsingContext.get(Number(m[1]));
      if (!bc || bc.top !== root.top) {
        throw new DeepfoxError("that element reference belongs to a frame that no longer exists; take a new page_snapshot", { code: "stale-ref" });
      }
    }
    return { root, bc, target: { ref: Number(m[2]) } };
  }
  let target = null;
  if (p.selector) {
    target = { selector: p.selector };
  } else if (p.text_target ?? p.element_text) {
    target = { text: p.text_target ?? p.element_text, exact: !!p.exact };
  } else if (p.x !== undefined && p.y !== undefined) {
    return { root, bc: root, target: { x: p.x, y: p.y } };
  }
  const bc = p.frame ? BrowsingContext.get(Number(p.frame)) : null;
  return { root, bc, target };
}

/**
 * Run a child command against the element described by `p`. Selectors and
 * text are looked up in the top document first, then in each subframe.
 */
async function act(t, p, name, data = {}, { needsTarget = true, timeout } = {}) {
  const { root, bc, target } = parseTarget(t, p);
  if (!target) {
    if (needsTarget) {
      throw new DeepfoxError("which element? pass ref (from page_snapshot), selector, or element_text");
    }
    return { frame: root, value: await callFrame(bc ?? root, name, data, timeout) };
  }
  if (bc) {
    return { frame: bc, value: await callFrame(bc, name, { ...data, target }, timeout) };
  }
  let lastError;
  for (const frame of root.getAllBrowsingContextsInSubtree()) {
    if (p.scope === "ui" && frame.isContent) {
      continue;
    }
    try {
      return { frame, value: await callFrame(frame, name, { ...data, target }, timeout) };
    } catch (e) {
      if (!["not-found", "no-document", "no-actor"].includes(e.data?.code)) {
        throw e;
      }
      lastError ??= e;
    }
  }
  throw lastError ?? new DeepfoxError("element not found");
}

/** Bring Gecko's notion of focus to the tab; the OS foreground is untouched. */
function prepareInput(t, scope) {
  if (Core.attached) {
    // The selected tab and the focus are the user's. Input goes straight to
    // the page, which is told it has the focus (DeepfoxChild.emulateFocus).
    Core.client.lastInput = Date.now();
    if (Core.currentTab !== t.tab) {
      Core.currentTab = t.tab;
    }
    return;
  }
  if (scope !== "ui" && !t.tab.selected) {
    t.gBrowser.selectedTab = t.tab;
  }
  try {
    if (Services.focus.activeWindow !== t.win) {
      Services.focus.activeWindow = t.win;
    }
    if (scope !== "ui" && t.win.document.activeElement !== t.browser) {
      t.browser.focus();
    }
  } catch (e) {}
  Core.currentTab = t.tab;
}

/**
 * Common shape of an input command: perform it, give up waiting if a modal
 * dialog blocks the page, then report any navigation it caused.
 */
async function interact(p, name, data, { input = true, needsTarget = true, timeout, quick = false } = {}) {
  const t = Core.resolveTab(p.tab);
  const { client } = Core;
  if (input) {
    prepareInput(t, p.scope);
  }
  if (!needsTarget && !p.frame && p.scope !== "ui" && !(p.ref || p.selector || p.element_text)) {
    // Keyboard input without an explicit element goes to whichever frame
    // holds the focus, like real key presses would.
    const focused = client ? BrowsingContext.get(client.frame) : Services.focus.focusedContentBrowsingContext;
    if (focused && focused.top === t.browser.browsingContext && focused !== focused.top) {
      p = { ...p, frame: focused.id };
    }
  }
  const watcher = new LoadWatcher(t);
  let result;
  let frame = null;
  try {
    result = await untilDialog(
      t,
      act(t, p, name, data, { needsTarget, timeout }).then(r => {
        ({ frame } = r);
        if (client && input) {
          client.frame = r.frame.id;
        }
        return r.value;
      })
    );
  } catch (e) {
    watcher.stop();
    throw e;
  }
  if (result?.blockedByDialog) {
    watcher.stop();
    return result;
  }
  const nav = await untilDialog(t, settle(t, watcher, { timeout: p.nav_timeout ?? 15000, quick: quick ? frame : null }));
  if (nav?.blockedByDialog) {
    return { ...result, ...nav };
  }
  if (nav) {
    result = { ...result, navigation: nav };
  }
  const dialogs = openDialogs(t.tab);
  if (dialogs.length) {
    result = { ...result, dialog: dialogs[0].info, note: "A modal dialog is open; answer it with dialog_handle." };
  }
  return result;
}

async function snapshotFrame(bc, opts, budget, depth, scope) {
  const snap = await callFrame(bc, "snapshot", { ...opts, maxChars: Math.max(0, budget.remaining), baseDepth: depth });
  budget.remaining -= snap.chars;
  let truncated = snap.truncated;
  const lines = [];
  let cursor = 0;
  for (const f of snap.frames) {
    lines.push(...snap.lines.slice(cursor, f.line));
    cursor = f.line;
    const child = BrowsingContext.get(f.bcId);
    if (!child?.currentWindowGlobal || (scope === "ui" && child.isContent)) {
      continue;
    }
    if (budget.remaining <= 0) {
      truncated = true;
      continue;
    }
    try {
      const sub = await snapshotFrame(child, { ...opts, selector: undefined }, budget, f.depth, scope);
      lines.push(...sub.lines);
      truncated ||= sub.truncated;
    } catch (e) {
      lines.push("  ".repeat(Math.min(f.depth, 12)) + `(frame content unavailable: ${e.message})`);
    }
  }
  lines.push(...snap.lines.slice(cursor));
  return { ...snap, lines, truncated };
}

export const methods = {
  /**
   * Outline of the page (or, with scope "ui", of the browser window itself)
   * with a [ref] for every interactive element.
   */
  async "page.snapshot"({ tab, scope = "page", interactive_only = false, max_chars = 30000, selector, include_hidden = false } = {}) {
    const t = Core.resolveTab(tab);
    const root = rootContext(t, scope);
    const budget = { remaining: max_chars };
    const snap = await snapshotFrame(
      root,
      { interactiveOnly: interactive_only, selector, includeHidden: include_hidden },
      budget,
      0,
      scope
    );
    const out = {
      tab: t.id,
      url: scope === "ui" ? "browser UI of window " + Core.windowId(t.win) : snap.url,
      title: snap.title,
      scroll: snap.scroll,
      snapshot: snap.lines.join("\n"),
    };
    if (snap.truncated) {
      out.truncated = true;
      out.note = `Output was cut at ${max_chars} characters. Narrow it with selector, set interactive_only, or raise max_chars.`;
    }
    const dialogs = openDialogs(t.tab);
    if (dialogs.length) {
      out.dialog = dialogs[0].info;
    }
    return out;
  },

  /** The whole page in units, frames included, for src/jev.mjs. */
  async "page.outline"({ tab, selector, size, quiet = 300, max = 4000 } = {}) {
    const t = Core.resolveTab(tab);
    const dialogs = openDialogs(t.tab);
    if (dialogs.length) {
      return { dialog: dialogs[0].info };
    }
    const root = rootContext(t, "page");
    await untilQuiet(t, quiet, max);
    const parts = [];
    const read = async (bc, data) => {
      const { frames, ...part } = await callFrame(bc, "outline", data);
      part.frame = bc.id;
      parts.push(part);
      await Promise.all(
        frames.map(f => {
          const child = BrowsingContext.get(f.bcId);
          return child?.currentWindowGlobal ? read(child, { size }).catch(() => {}) : null;
        })
      );
    };
    await read(root, { selector, size });
    return { tab: t.id, parts };
  },

  /** Wait until the page has stopped changing, at most `max` ms. */
  async "page.quiet"({ tab, quiet = 300, max = 4000 } = {}) {
    const t = Core.resolveTab(tab);
    await untilQuiet(t, quiet, max);
    return pageState(t);
  },

  "page.click"(p) {
    return interact(p, "click", { button: p.button, count: p.double ? 2 : (p.count ?? 1), modifiers: p.modifiers, offset: p.offset, force: p.force });
  },

  "page.hover"(p) {
    return interact(p, "hover", {}, { quick: true });
  },

  "page.type"(p) {
    return interact(p, "type", { text: p.text, clear: p.clear, submit: p.submit }, { needsTarget: false, quick: !p.submit && !String(p.text ?? "").includes("\n") });
  },

  "page.key"(p) {
    return interact(p, "key", { keys: p.keys ?? p.key }, { needsTarget: false });
  },

  "page.fill"(p) {
    return interact(p, "fill", { value: p.value }, { quick: true });
  },

  "page.select"(p) {
    return interact(p, "select", { values: p.values, labels: p.labels, indexes: p.indexes });
  },

  "page.scroll"(p) {
    return interact(p, "scroll", { dx: p.dx, dy: p.dy, to: p.to }, { input: false, needsTarget: false, quick: true });
  },

  async "page.drag"(p) {
    const t = Core.resolveTab(p.tab);
    prepareInput(t, p.scope);
    const from = parseTarget(t, { ...p, ...p.from });
    const to = parseTarget(t, { ...p, ...p.to });
    const frame = from.bc ?? from.root;
    if ((to.bc ?? to.root) !== frame) {
      throw new DeepfoxError("drag source and destination must be in the same frame");
    }
    return callFrame(frame, "drag", { from: from.target, to: to.target, steps: p.steps });
  },

  /** Attach local files to an <input type=file> without opening a picker. */
  async "page.upload"(p) {
    const resume = Core.hold();
    const paths = Array.isArray(p.paths) ? p.paths : [p.paths];
    const files = [];
    for (const path of paths) {
      try {
        files.push(await File.createFromFileName(path));
      } catch (e) {
        throw new DeepfoxError(`cannot read file ${path}: ${e.message ?? e}`);
      }
    }
    resume();
    return interact(p, "setFiles", { files }, { input: false });
  },

  async "page.eval"(p) {
    const t = Core.resolveTab(p.tab);
    if (p.scope === "ui") {
      throw new DeepfoxError("to run code in the browser itself use chrome_eval");
    }
    const hasTarget = p.ref || p.selector;
    const watcher = new LoadWatcher(t);
    let result;
    try {
      result = await untilDialog(
        t,
        act(t, p, "eval", { code: p.code, world: p.world, args: p.args }, { needsTarget: !!hasTarget, timeout: p.timeout ?? 30000 }).then(r => r.value)
      );
    } finally {
      watcher.stop();
    }
    if (result?.error) {
      throw new DeepfoxError(`page script failed: ${result.error}${result.stack ? "\n" + result.stack : ""}`);
    }
    return result;
  },

  async "page.text"(p) {
    const t = Core.resolveTab(p.tab);
    const hasTarget = p.ref || p.selector;
    return (await act(t, p, "text", { maxChars: p.max_chars }, { needsTarget: !!hasTarget })).value;
  },

  async "page.html"(p) {
    const t = Core.resolveTab(p.tab);
    const hasTarget = p.ref || p.selector;
    return (await act(t, p, "html", { maxChars: p.max_chars, inner: p.inner }, { needsTarget: !!hasTarget })).value;
  },

  async "page.query"(p) {
    const t = Core.resolveTab(p.tab);
    const root = rootContext(t, p.scope);
    const frames = p.frame ? [BrowsingContext.get(Number(p.frame))] : root.getAllBrowsingContextsInSubtree();
    let count = 0;
    const elements = [];
    for (const frame of frames) {
      if (p.scope === "ui" && frame.isContent) {
        continue;
      }
      try {
        const r = await callFrame(frame, "query", { selector: p.selector, limit: Math.max(0, (p.limit ?? 50) - elements.length), attributes: p.attributes });
        count += r.count;
        elements.push(...r.elements);
      } catch (e) {
        if (e.data?.code === "bad-selector") {
          throw e;
        }
      }
    }
    return { count, elements };
  },

  /** Element box for a clipped screenshot: {frame, x, y, width, height}. */
  async "page.rect"(p) {
    const t = Core.resolveTab(p.tab);
    const { frame, value } = await act(t, p, "rect", {});
    return { frame: frame.id, ...value };
  },

  /**
   * Wait until a condition holds: an element state, text appearing or
   * disappearing, the URL matching, a script returning truthy, or the
   * network going quiet.
   */
  async "page.wait"(p) {
    const t = Core.resolveTab(p.tab);
    const timeout = p.timeout ?? 15000;
    const deadline = Date.now() + timeout;
    const started = Date.now();
    const conditions = [];
    if (p.selector) {
      conditions.push(`selector ${p.selector} ${p.state ?? "visible"}`);
    }
    if (p.text) {
      conditions.push(`text "${p.text}"`);
    }
    if (p.text_gone) {
      conditions.push(`text "${p.text_gone}" gone`);
    }
    if (p.url) {
      conditions.push(`url contains "${p.url}"`);
    }
    if (p.script) {
      conditions.push("script truthy");
    }
    if (p.network_idle_ms) {
      conditions.push(`network idle ${p.network_idle_ms} ms`);
    }
    if (!conditions.length) {
      if (p.ms) {
        await Core.sleep(Math.min(p.ms, 120000));
        return { waitedMs: p.ms, ...pageState(t) };
      }
      conditions.push("document loaded");
    }
    const anyFrame = async (name, data) => {
      const root = rootContext(t, p.scope);
      for (const frame of root.getAllBrowsingContextsInSubtree()) {
        try {
          if (await callFrame(frame, name, data, 5000)) {
            return true;
          }
        } catch (e) {}
      }
      return false;
    };
    const check = async () => {
      if (p.url && !(t.browser.currentURI?.spec ?? "").includes(p.url)) {
        return false;
      }
      if (p.selector) {
        const state = p.state ?? "visible";
        const negative = state === "hidden" || state === "detached";
        const root = rootContext(t, p.scope);
        let any = false;
        let all = true;
        for (const frame of root.getAllBrowsingContextsInSubtree()) {
          try {
            const ok = await callFrame(frame, "check", { selector: p.selector, state }, 5000);
            any ||= ok;
            all &&= ok;
          } catch (e) {}
        }
        if (negative ? !all : !any) {
          return false;
        }
      }
      if (p.text && !(await anyFrame("check", { text: p.text }))) {
        return false;
      }
      if (p.text_gone && (await anyFrame("check", { text: p.text_gone }))) {
        return false;
      }
      if (p.script) {
        try {
          const r = await callFrame(rootContext(t, p.scope), "eval", { code: p.script }, 5000);
          if (r.error || !r.value) {
            return false;
          }
        } catch (e) {
          return false;
        }
      }
      if (p.network_idle_ms && !lazy.Net.isIdle(t.id, p.network_idle_ms)) {
        return false;
      }
      if (!p.selector && !p.text && !p.text_gone && !p.url && !p.script && !p.network_idle_ms) {
        if (!(await anyFrame("check", {})) || t.browser.webProgress?.isLoadingDocument) {
          return false;
        }
        await untilQuiet(t, 300, Math.min(4000, Math.max(0, deadline - Date.now())));
      }
      return true;
    };
    for (;;) {
      const dialogs = openDialogs(t.tab);
      if (dialogs.length) {
        return { satisfied: false, blockedByDialog: dialogs[0].info, note: "A modal dialog is open; answer it with dialog_handle." };
      }
      if (Core.attached) {
        // The user may have looked at the tab and left it again.
        Core.wake(t.tab);
      }
      if (await check()) {
        return { satisfied: true, waitedMs: Date.now() - started, ...pageState(t) };
      }
      if (Date.now() >= deadline) {
        throw new DeepfoxError(`wait_for timed out after ${timeout} ms waiting for: ${conditions.join(", ")} (page is at ${t.browser.currentURI?.spec})`);
      }
      await Core.sleep(50);
    }
  },

  async "page.storage"(p) {
    const t = Core.resolveTab(p.tab);
    const bc = p.frame ? BrowsingContext.get(Number(p.frame)) : rootContext(t, "page");
    return callFrame(bc, "storage", { type: p.type, op: p.op, key: p.key, value: p.value });
  },

  /** Frames of a tab, for commands that take an explicit frame id. */
  "page.frames"({ tab } = {}) {
    const t = Core.resolveTab(tab);
    return rootContext(t, "page")
      .getAllBrowsingContextsInSubtree()
      .map(bc => ({
        frame: bc.id,
        parent: bc.parent?.id ?? null,
        url: bc.currentWindowGlobal?.documentURI?.spec ?? "",
        process: bc.currentWindowGlobal?.osPid,
      }));
  },
};

// ------------------------------------------------------------ file pickers
// A native "Open file" dialog is a top-level OS window: it would appear on
// the user's screen and block the page until someone answers it. While the
// user is not the one driving this browser, the picker is cancelled and
// reported instead, and the agent supplies files with upload_file.
let pickerFactory = null;

export function shouldSuppressPicker() {
  if (Core.config.headless) {
    return true;
  }
  if (Core.config.activate) {
    return false;
  }
  try {
    return !lazy.FocusGuard.ownsForeground();
  } catch (e) {
    return true;
  }
}

export function init() {
  if (Core.attached) {
    // The user's own file pickers must keep working; DeepfoxChild stops the
    // ones an agent's click would open.
    return;
  }
  const CONTRACT = "@mozilla.org/filepicker;1";
  const registrar = Components.manager.QueryInterface(Ci.nsIComponentRegistrar);
  let originalCID;
  try {
    originalCID = registrar.contractIDToCID(CONTRACT);
  } catch (e) {
    return;
  }
  pickerFactory = {
    createInstance(iid) {
      if (!shouldSuppressPicker()) {
        return Components.classesByID[originalCID.number].createInstance(iid);
      }
      const picker = {
        init(browsingContext, title, mode) {
          this.bc = browsingContext;
          this.title = title;
          this.mode = mode;
        },
        appendFilters() {},
        appendFilter() {},
        appendRawFilter() {},
        open(callback) {
          const tab = Core.tabForBrowsingContext(this.bc);
          Core.emit("filechooser", {
            tab: tab ? Core.tabId(tab) : null,
            title: this.title,
            multiple: this.mode === Ci.nsIFilePicker.modeOpenMultiple,
            save: this.mode === Ci.nsIFilePicker.modeSave,
          });
          callback.done(Ci.nsIFilePicker.returnCancel);
        },
        displayDirectory: null,
        file: null,
        fileURL: null,
        files: null,
        domFileOrDirectory: null,
        QueryInterface: ChromeUtils.generateQI(["nsIFilePicker"]),
      };
      return picker.QueryInterface(iid);
    },
    QueryInterface: ChromeUtils.generateQI(["nsIFactory"]),
  };
  registrar.registerFactory(Services.uuid.generateUUID(), "deepfox file picker gate", CONTRACT, pickerFactory);
}
