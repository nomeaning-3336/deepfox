/* deepfox agent — per-document half (JSWindowActorChild).
 *
 * One instance lives next to every document: web pages in content processes
 * (including out-of-process iframes) and, because the actor is registered
 * with includeChrome, the browser's own UI documents in the parent process.
 * The same code therefore drives a web page and Firefox's toolbars, panels,
 * about: pages and doorhangers.
 *
 * Input goes through Gecko's own event synthesis (Window.synthesizeMouseEvent
 * and nsITextInputProcessor, via the EventUtils helper that ships inside
 * Firefox), so pages receive trusted events that take the normal dispatch
 * path: hit testing, focus handling, default actions.
 */

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  setTimeout: "resource://gre/modules/Timer.sys.mjs",
});

const XUL_NS = "http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul";

// ------------------------------------------------------------ console tap
// console.log() & friends never leave the process they run in, so each
// process forwards them through the actor of the window that produced them.
const actorsByInnerId = new Map();
let consoleHooked = false;

function hookConsole() {
  if (consoleHooked) {
    return;
  }
  consoleHooked = true;
  try {
    const storage = Cc["@mozilla.org/consoleAPI-storage;1"].getService(Ci.nsIConsoleAPIStorage);
    storage.addLogEventListener(
      onConsoleMessage,
      Cc["@mozilla.org/systemprincipal;1"].createInstance(Ci.nsIPrincipal)
    );
    // nsIScriptError notifications forwarded to the parent can lose their
    // window identity. Associate them here, where their document lives.
    Services.console.registerListener({
      QueryInterface: ChromeUtils.generateQI(["nsIConsoleListener"]),
      observe(message) {
        try {
          if (!(message instanceof Ci.nsIScriptError)) return;
          const actor = actorsByInnerId.get(message.innerWindowID)?.deref();
          if (!actor) return;
          actor.sendAsyncMessage("script-error", {
            level: message.flags & Ci.nsIScriptError.warningFlag ? "warn" : message.flags & Ci.nsIScriptError.infoFlag ? "info" : "error",
            text: message.errorMessage,
            source: message.sourceName,
            line: message.lineNumber,
            column: message.columnNumber,
            time: message.timeStamp,
            category: message.category,
          });
        } catch (_) {}
      },
    });
  } catch (e) {}
}

function onConsoleMessage(message) {
  try {
    const m = message.wrappedJSObject;
    const actor = actorsByInnerId.get(m.innerID)?.deref();
    if (!actor) {
      return;
    }
    const args = [];
    for (const arg of m.arguments ?? []) {
      args.push(previewForLog(arg));
    }
    actor.sendAsyncMessage("console", {
      level: m.level,
      text: args.join(" "),
      source: m.filename,
      line: m.lineNumber,
      column: m.columnNumber,
      time: m.timeStamp,
    });
  } catch (e) {}
}

function previewForLog(value) {
  const t = typeof value;
  if (value === null || t === "undefined" || t === "number" || t === "boolean" || t === "bigint") {
    return String(value);
  }
  if (t === "string") {
    return value.length > 4000 ? value.slice(0, 4000) + "…" : value;
  }
  if (t === "function") {
    return "[function]";
  }
  try {
    const raw = Cu.waiveXrays(value);
    if (raw instanceof Cu.getGlobalForObject(raw).Error || (typeof raw.stack === "string" && typeof raw.message === "string")) {
      return `${raw.name ?? "Error"}: ${raw.message}\n${String(raw.stack).slice(0, 1500)}`;
    }
    const json = JSON.stringify(raw, (key, v) => (typeof v === "bigint" ? v.toString() + "n" : v));
    if (json !== undefined) {
      return json.length > 4000 ? json.slice(0, 4000) + "…" : json;
    }
  } catch (e) {}
  try {
    return String(value);
  } catch (e) {
    return "[object]";
  }
}

// ------------------------------------------------------------ event utils
const eventUtilsCache = new WeakMap();

function eventUtils(win) {
  let eu = eventUtilsCache.get(win);
  if (!eu) {
    eu = { window: win, parent: win, _EU_Ci: Ci, _EU_Cc: Cc };
    Services.scriptloader.loadSubScript("chrome://remote/content/external/EventUtils.js", eu);
    eventUtilsCache.set(win, eu);
  }
  return eu;
}

const KEY_ALIASES = {
  esc: "Escape",
  escape: "Escape",
  enter: "Enter",
  return: "Enter",
  tab: "Tab",
  backspace: "Backspace",
  delete: "Delete",
  del: "Delete",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
  arrowup: "ArrowUp",
  arrowdown: "ArrowDown",
  arrowleft: "ArrowLeft",
  arrowright: "ArrowRight",
  space: " ",
  spacebar: " ",
  contextmenu: "ContextMenu",
  capslock: "CapsLock",
};
const MODIFIER_ALIASES = {
  ctrl: "ctrlKey",
  control: "ctrlKey",
  shift: "shiftKey",
  alt: "altKey",
  option: "altKey",
  meta: "metaKey",
  cmd: "metaKey",
  command: "metaKey",
  win: "metaKey",
  super: "metaKey",
  accel: "ctrlKey",
};

/** "Control+Shift+K" -> { key: "K", event: {ctrlKey:true, shiftKey:true} } in EventUtils terms. */
function parseKeyCombo(combo) {
  const parts = combo.length > 1 ? combo.split("+") : [combo];
  // "Control++" means Control and the plus key.
  if (combo.length > 1 && combo.endsWith("++")) {
    parts.splice(-2, 2, "+");
  }
  const event = {};
  let key = parts.pop();
  for (const p of parts) {
    const mod = MODIFIER_ALIASES[p.trim().toLowerCase()];
    if (!mod) {
      throw new Error(`unknown modifier "${p}" in key "${combo}"`);
    }
    event[mod] = true;
  }
  const lower = key.toLowerCase();
  if (KEY_ALIASES[lower]) {
    key = KEY_ALIASES[lower];
  } else if (/^f([1-9]|1[0-9]|2[0-4])$/.test(lower)) {
    key = lower.toUpperCase();
  } else if (MODIFIER_ALIASES[lower]) {
    key = { ctrlKey: "Control", shiftKey: "Shift", altKey: "Alt", metaKey: "Meta" }[MODIFIER_ALIASES[lower]];
  }
  if (key.length === 1) {
    if (event.shiftKey && /[a-z]/.test(key)) {
      key = key.toUpperCase();
    }
    return { key, event };
  }
  return { key: "KEY_" + key, event };
}

function modifierFlags(modifiers) {
  const event = {};
  for (const m of modifiers ?? []) {
    const mod = MODIFIER_ALIASES[String(m).toLowerCase()];
    if (!mod) {
      throw new Error(`unknown modifier "${m}"`);
    }
    event[mod] = true;
  }
  return event;
}

// ------------------------------------------------------------- snapshot
const SKIP_TAGS = new Set(["script", "style", "noscript", "template", "head", "meta", "link", "title", "base", "param", "source", "track", "datalist", "colgroup", "col"]);
const BLOCK_TAGS = new Set([
  "address", "article", "aside", "blockquote", "br", "dd", "details", "dialog", "div", "dl", "dt", "fieldset",
  "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "main",
  "nav", "ol", "p", "pre", "section", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "ul", "option",
  "vbox", "hbox", "toolbar", "richlistitem", "menupopup", "panel", "description", "label",
]);
const INTERACTIVE_ROLES = new Set([
  "button", "link", "checkbox", "radio", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option",
  "switch", "textbox", "searchbox", "combobox", "slider", "spinbutton", "treeitem", "listbox",
]);
const XUL_ROLES = {
  toolbarbutton: "button",
  button: "button",
  menuitem: "menuitem",
  menu: "menu",
  menulist: "combobox",
  checkbox: "checkbox",
  radio: "radio",
  tab: "tab",
  richlistitem: "listitem",
  treeitem: "treeitem",
  toolbaritem: null,
  "moz-button": "button",
  "moz-toggle": "switch",
  "moz-checkbox": "checkbox",
  "moz-radio": "radio",
  "moz-select": "combobox",
  "moz-input-text": "textbox",
  "moz-input-search": "textbox",
  "moz-box-button": "button",
  "moz-box-link": "link",
  "moz-box-item": null,
  "panel-item": "menuitem",
};
const TEXT_INPUT_TYPES = new Set(["text", "search", "email", "url", "tel", "password", "number", ""]);

const clean = (s, max = 120) => {
  if (!s) {
    return "";
  }
  s = String(s).replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
};
const quote = s => JSON.stringify(s);

/** Collects what cmd_snapshot walks over and cuts it into units. */
class Outline {
  items = []; // text, or { r: ref, k: role, n: name, a: attributes, o: options, f: frame }
  breaks = []; // items that start a new block; others continue the line
  broken = true;
  weights = [0]; // running total of characters
  top = { from: 0, kids: [], records: 0 };
  node = this.top;
  pre = 0;

  constructor(size) {
    this.size = size;
  }

  add(item, weight) {
    if (this.broken) {
      this.breaks.push(this.items.length);
      this.broken = false;
    }
    this.items.push(item);
    this.weights.push(this.weights.at(-1) + weight);
  }

  get full() {
    return this.weights.at(-1) > 4e6;
  }

  text(raw) {
    let line = "";
    const put = () => {
      if (line.trim()) {
        this.add(line, line.length);
      } else if (line && !this.broken) {
        this.add(" ", 1);
      }
      line = "";
    };
    for (const piece of this.pre ? raw.split("\n") : [raw]) {
      let rest = this.pre ? piece.trimEnd() : piece.replace(/\s+/g, " ");
      if (line && line.length + rest.length > this.size) {
        put();
      }
      // Long paragraphs are cut at the end of a sentence, else of a word.
      while (rest.length > this.size) {
        const head = rest.slice(0, this.size);
        const cut = Math.max(head.lastIndexOf(". "), head.lastIndexOf("; "), head.lastIndexOf("! "), head.lastIndexOf("? ")) + 2;
        const at = cut > this.size / 3 ? cut : head.lastIndexOf(" ") + 1 || this.size;
        this.add(rest.slice(0, at), at);
        rest = rest.slice(at);
      }
      line += (line ? "\n" : "") + rest;
    }
    put();
  }

  element(actor, el, info, bc) {
    const item = { k: info.role };
    if (info.interactive || bc) {
      item.r = actor.refFor(el);
    }
    if (info.name) {
      item.n = info.name;
    }
    if (info.attrs.length) {
      item.a = info.attrs.join(" ");
    }
    if (el.localName === "select") {
      item.o = Array.from(el.options, o => clean(o.label || o.textContent, 100)).slice(0, 250);
    }
    if (bc) {
      item.f = bc.id;
    }
    this.add(item, info.role.length + (item.n?.length ?? 0) + (item.a?.length ?? 0));
  }

  /** Whether an element's name already says all the text inside it. */
  covers(el, name) {
    const inner = clean(el.textContent, 1e6);
    return inner.length <= 300 && name.includes(inner);
  }

  enter(el, block) {
    if (el.localName === "pre") {
      this.pre++;
    }
    if (!block) {
      return null;
    }
    this.broken = true;
    const outer = this.node;
    const role = el.getAttribute("role");
    this.node = { from: this.items.length, kids: [], el: el.localName, records: 0 };
    this.node.record = ["tr", "li", "article"].includes(el.localName) || ["row", "listitem", "article", "option", "treeitem"].includes(role);
    if (el.localName === "tr" && el.querySelector(":scope > th") && !el.querySelector(":scope > td")) {
      this.node.head = true;
    }
    return outer;
  }

  leave(outer) {
    if (!outer) {
      return;
    }
    this.broken = true;
    const { node } = this;
    if (node.el === "pre") {
      this.pre--;
    }
    node.to = this.items.length;
    this.node = outer;
    if (node.to > node.from) {
      outer.records += node.record ? 1 : node.records;
      const only = node.kids.length === 1 && node.kids[0].from === node.from && node.kids[0].to === node.to ? node.kids[0] : null;
      outer.kids.push(only ?? node);
    }
  }

  weight(from, to) {
    return this.weights[to] - this.weights[from];
  }

  /** Units as [from, to, index of the table header row that explains them]. */
  finish() {
    const units = [];
    // Tiny neighbours (menu entries, short rows) share a unit; a heading
    // always starts one.
    const add = (from, to, head) => {
      const last = units.at(-1);
      const tiny = last && last[1] === from && last[2] === head && this.weight(last[0], to) <= 120;
      if (tiny && !this.items[from].k?.startsWith("heading")) {
        last[1] = to;
      } else {
        units.push([from, to, head]);
      }
    };
    const pack = (node, head) => {
      if (node.head) {
        units.push([node.from, node.to]);
        return;
      }
      // Rows and entries are what one points at: never lump them together
      // just because they are short.
      if (this.weight(node.from, node.to) <= this.size && node.records < 2) {
        add(node.from, node.to, head);
        return;
      }
      if (node.el === "table") {
        head = undefined;
      }
      let at = node.from;
      for (const kid of node.kids) {
        for (; at < kid.from; at++) {
          add(at, at + 1, head);
        }
        const n = units.length;
        pack(kid, head);
        if (kid.head) {
          head = n;
        }
        at = kid.to;
      }
      for (; at < node.to; at++) {
        add(at, at + 1, head);
      }
    };
    this.top.to = this.items.length;
    if (this.items.length) {
      pack(this.top);
    }
    return { items: this.items, breaks: this.breaks, units, full: this.full || undefined };
  }
}

export class DeepfoxChild extends JSWindowActorChild {
  actorCreated() {
    this.refCounter = 0;
    this.refIds = new WeakMap();
    this.refEls = new Map();
    this.innerId = this.manager.innerWindowId;
    actorsByInnerId.set(this.innerId, new WeakRef(this));
    hookConsole();
    // In the user's own Firefox the page may have run for a while already.
    const storage = Cc["@mozilla.org/consoleAPI-storage;1"].getService(Ci.nsIConsoleAPIStorage);
    for (const event of storage.getEvents(this.innerId)) {
      onConsoleMessage({ wrappedJSObject: event });
    }
  }

  didDestroy() {
    actorsByInnerId.delete(this.innerId);
    for (const sandbox of Object.values(this.evalSandboxes ?? {})) {
      Cu.nukeSandbox(sandbox);
    }
    this.evalSandboxes = null;
  }

  // DOMWindowCreated only exists to bring the actor up early.
  handleEvent() {}

  /** Remember when the document last changed, for cmd_quiet and cmd_check. */
  trackChanges() {
    const { document: doc, contentWindow: win } = this;
    if (this.changes?.doc === doc || !win || !doc) {
      return this.changes;
    }
    const changes = (this.changes = { doc, version: 0, at: Date.now() });
    changes.observer = new win.MutationObserver(() => {
      changes.version++;
      changes.at = Date.now();
    });
    // Not "style": script-driven animations change it all the time.
    const attributeFilter = ["class", "hidden", "disabled", "open", "value", "checked", "src", "aria-busy", "aria-hidden", "aria-expanded", "aria-disabled"];
    changes.observer.observe(doc, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter });
    return changes;
  }

  /**
   * Resolves once the page can be read and used: parsed, styled, painted and
   * not changing any more for `quiet` ms; or after `max` ms regardless.
   */
  cmd_quiet({ quiet = 300, max = 5000 }) {
    const { win, document: doc } = this;
    const end = Date.now() + max;
    const ready = () =>
      doc.readyState === "complete" ||
      (doc.readyState === "interactive" && win.performance.getEntriesByName("first-contentful-paint").length > 0);
    return new Promise(resolve => {
      const look = () => {
        const now = Date.now();
        const usable = ready();
        // Changes do not matter, and cost time, while the parser is at work.
        const left = usable ? quiet - (now - this.trackChanges().at) : 40;
        if ((usable && left <= 0) || now >= end) {
          resolve({ ready: usable, quiet: usable && left <= 0 });
        } else {
          lazy.setTimeout(look, Math.min(Math.max(left, 15), end - now));
        }
      };
      look();
    });
  }

  /** What input sets off (link clicks, form submits, rendering) is queued: let it run. */
  async cmd_turn() {
    await new Promise(resolve => Services.tm.dispatchToMainThread(resolve));
    await new Promise(resolve => lazy.setTimeout(resolve, 0));
    await new Promise(resolve => Services.tm.dispatchToMainThread(resolve));
  }

  get win() {
    const win = this.contentWindow;
    if (!win) {
      throw new Error("the document is gone (the page navigated or closed)");
    }
    return win;
  }

  get isTop() {
    return this.browsingContext.top === this.browsingContext;
  }

  // ------------------------------------------ in the user's own Firefox
  // An agent's tab there is usually not the selected one, so Gecko gives its
  // page no focus. Real focus would have to be taken from the user; instead
  // the page is told what it would have seen, and nothing an agent's click
  // triggers may open native UI over what the user is doing.
  emulateFocus() {
    this.emulating = true;
    const { contentWindow: win, document: doc } = this;
    if (this.emulationReady || !win || !doc || doc.nodePrincipal.isSystemPrincipal) {
      return;
    }
    this.emulationReady = true;
    Cu.exportFunction(() => this.emulating || doc.hasFocus(), Cu.waiveXrays(doc), { defineAs: "hasFocus" });
    const last = { capture: true, mozSystemGroup: true };
    win.addEventListener("contextmenu", e => this.acting && e.preventDefault(), last);
    win.addEventListener(
      "click",
      e => {
        const input = e.composedTarget;
        if (this.acting && input?.localName === "input" && input.type === "file") {
          e.preventDefault();
          this.sendAsyncMessage("filechooser", { multiple: input.multiple });
        }
      },
      last
    );
  }

  /** Whether what happens in the page now follows from an agent's input. */
  get acting() {
    return this.emulating && Date.now() < this.actingUntil;
  }

  /** Deliver the focus events Gecko withholds from a page without focus. */
  syncFocus() {
    if (!this.emulating || !this.document || this.document.hasFocus()) {
      this.focused = null;
      return;
    }
    const { win } = this;
    const active = this.deepActiveElement();
    const now = active && active !== this.document.body && active !== this.document.documentElement ? active : null;
    const before = this.focused?.deref();
    if (now === (before ?? null)) {
      return;
    }
    this.focused = now ? new WeakRef(now) : null;
    const send = (el, type, relatedTarget, bubbles) =>
      el.dispatchEvent(new win.FocusEvent(type, { view: win, relatedTarget, bubbles, composed: true }));
    if (before?.isConnected) {
      send(before, "blur", now, false);
      send(before, "focusout", now, true);
    }
    if (now?.isConnected) {
      send(now, "focus", before, false);
      send(now, "focusin", before, true);
    }
  }

  cmd_hello() {}

  async receiveMessage({ name, data }) {
    if (name === "release") {
      this.changes?.observer.disconnect();
      this.changes = null;
      this.emulating = false;
      return undefined;
    }
    if (this.document?.readyState !== "loading") {
      this.trackChanges();
    }
    if (data?.emulate) {
      this.emulateFocus();
      if (["click", "type", "key", "fill", "select", "drag"].includes(name)) {
        this.actingUntil = Date.now() + 2000;
      }
    }
    const handler = this["cmd_" + name];
    if (!handler) {
      return { ok: false, error: { message: `unknown child command ${name}` } };
    }
    try {
      const value = await handler.call(this, data ?? {});
      if (this.emulating) {
        this.syncFocus();
      }
      return { ok: true, value };
    } catch (e) {
      return {
        ok: false,
        error: { message: String(e?.message || e?.name || e) || "unknown error", code: e?.code, result: e?.result, stack: String(e?.stack ?? "").slice(0, 1500) },
      };
    }
  }

  // ----------------------------------------------------------- elements
  refFor(el) {
    let n = this.refIds.get(el);
    if (!n) {
      n = ++this.refCounter;
      this.refIds.set(el, n);
      this.refEls.set(n, new WeakRef(el));
    }
    return (this.isTop ? "" : `f${this.browsingContext.id}`) + "e" + n;
  }

  fail(message, code) {
    const e = new Error(message);
    e.code = code;
    return e;
  }

  /** Deep querySelector: light DOM first, then every (open or closed) shadow root. */
  queryDeep(selector, root = this.document, all = false, out = []) {
    let hits;
    try {
      hits = all ? root.querySelectorAll(selector) : [root.querySelector(selector)].filter(Boolean);
    } catch (e) {
      throw this.fail(`invalid CSS selector ${quote(selector)}: ${e.message}`, "bad-selector");
    }
    out.push(...hits);
    if (out.length && !all) {
      return out;
    }
    const walker = this.document.createTreeWalker(root, 1 /* SHOW_ELEMENT */);
    for (let node = walker.currentNode; node; node = walker.nextNode()) {
      const shadow = node.openOrClosedShadowRoot;
      if (shadow) {
        this.queryDeep(selector, shadow, all, out);
        if (out.length && !all) {
          return out;
        }
      }
    }
    return out;
  }

  /** Elements whose name could contain `wanted`, without describing the whole page. */
  *namedLike(wanted) {
    const doc = this.document;
    if (!this.browsingContext.isContent) {
      yield* doc.getElementsByTagName("*");
      return;
    }
    // Only has to let every match through, so long texts get a cheap look.
    const longest = wanted.split(" ").reduce((a, b) => (b.length > a.length ? b : a), "");
    const has = s => !!s && (s.length > 4000 ? s.toLowerCase().includes(longest) : clean(s, 1e6).toLowerCase().includes(wanted));
    // Named by what they contain: follow the text down from the root.
    const stack = [doc.documentElement];
    while (stack.length) {
      const el = stack.pop();
      if (el && !SKIP_TAGS.has(el.localName) && has(el.textContent)) {
        yield el;
        stack.push(...el.children);
      }
    }
    // Named by an attribute, a label or a picture inside.
    for (const el of doc.querySelectorAll("[aria-label], [title], [label]")) {
      if (has(el.getAttribute("aria-label")) || has(el.getAttribute("title")) || has(el.getAttribute("label"))) {
        yield el;
      }
    }
    yield* doc.querySelectorAll("input, textarea, select, [aria-labelledby]");
    for (const label of doc.querySelectorAll("label")) {
      if (label.control && has(label.textContent)) {
        yield label.control;
      }
    }
    for (const img of doc.querySelectorAll("img[alt]")) {
      if (has(img.alt)) {
        for (let el = img; el; el = el.parentElement) {
          yield el;
        }
      }
    }
  }

  findByText(text, exact) {
    const wanted = clean(text, 1e6).toLowerCase();
    let best = null;
    for (const node of new Set(this.namedLike(wanted))) {
      if (SKIP_TAGS.has(node.localName)) {
        continue;
      }
      const info = this.describe(node);
      const own = clean(info?.name ?? "", 1e6).toLowerCase();
      if (!own) {
        continue;
      }
      const match = exact ? own === wanted : own.includes(wanted);
      if (match && this.isRendered(node)) {
        // Prefer interactive elements, then the tightest match.
        const score = (info.interactive ? 0 : 1000) + own.length;
        if (!best || score < best.score || (score === best.score && node.compareDocumentPosition(best.el) & 4 /* best follows */)) {
          best = { el: node, score };
        }
      }
    }
    return best?.el ?? null;
  }

  /**
   * target: {ref: <number>} | {selector} | {text, exact?}. Returns the
   * element, or null when `optional` and nothing matches.
   */
  resolveElement(target, optional = false) {
    let el = null;
    if (target.ref !== undefined && target.ref !== null) {
      el = this.refEls.get(Number(target.ref))?.deref() ?? null;
      if (!el || !el.isConnected) {
        throw this.fail(
          `element reference is stale: the page changed since the snapshot. Take a new page_snapshot.`,
          "stale-ref"
        );
      }
      return el;
    }
    if (target.selector) {
      el = this.queryDeep(target.selector)[0] ?? null;
    } else if (target.text) {
      el = this.findByText(target.text, !!target.exact);
    } else {
      throw this.fail("an element is required: pass ref (from page_snapshot), selector or text", "no-target");
    }
    if (!el && !optional) {
      throw this.fail(
        target.selector ? `no element matches selector ${quote(target.selector)}` : `no element with text ${quote(target.text)}`,
        "not-found"
      );
    }
    return el;
  }

  isRendered(el) {
    try {
      if (!el.checkVisibility({ visibilityProperty: true })) {
        return false;
      }
    } catch (e) {}
    return el.getClientRects().length > 0;
  }

  /** Scroll the element into view and pick the point a user would click. */
  locate(target, { scroll = true, offset } = {}) {
    const win = this.win;
    if (target.x !== undefined && target.y !== undefined && target.ref === undefined && !target.selector && !target.text) {
      return { el: null, x: Number(target.x), y: Number(target.y) };
    }
    const el = this.resolveElement(target);
    if (scroll) {
      try {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      } catch (e) {}
    }
    const rects = el.getClientRects();
    if (!rects.length) {
      throw this.fail(`${this.describeBrief(el)} is not rendered (display:none or detached), so it cannot be interacted with`, "not-visible");
    }
    const vw = win.innerWidth;
    const vh = win.innerHeight;
    // First rect that intersects the viewport (inline elements wrap over several).
    let rect = null;
    for (const r of rects) {
      if (r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < vw && r.top < vh) {
        rect = r;
        break;
      }
    }
    rect ??= rects[0];
    if (rect.width <= 0 || rect.height <= 0) {
      throw this.fail(`${this.describeBrief(el)} has no size, so it cannot be interacted with`, "not-visible");
    }
    let x, y;
    if (offset) {
      x = rect.left + offset.x;
      y = rect.top + offset.y;
    } else {
      const left = Math.max(rect.left, 0);
      const top = Math.max(rect.top, 0);
      const right = Math.min(rect.right, vw);
      const bottom = Math.min(rect.bottom, vh);
      x = right > left ? (left + right) / 2 : rect.left + rect.width / 2;
      y = bottom > top ? (top + bottom) / 2 : rect.top + rect.height / 2;
    }
    return { el, x, y, rect };
  }

  /** What is on top at a point, if it is not `el` itself. */
  obstruction(el, x, y) {
    if (!el) {
      return null;
    }
    let hit = this.document.elementFromPoint(x, y);
    // Descend through shadow roots.
    for (let i = 0; hit && i < 20; i++) {
      const inner = hit.openOrClosedShadowRoot?.elementFromPoint(x, y);
      if (!inner || inner === hit) {
        break;
      }
      hit = inner;
    }
    // Text fields are hit on a part Firefox builds inside them.
    while (hit?.isNativeAnonymous && hit.flattenedTreeParentNode) {
      hit = hit.flattenedTreeParentNode;
    }
    if (!hit || hit === el || el.contains(hit) || hit.contains(el)) {
      return null;
    }
    // Same shadow host / label relationships count as the element itself.
    if (el.getRootNode().host && (el.getRootNode().host === hit || el.getRootNode().host.contains(hit))) {
      return null;
    }
    if (hit.localName === "label" && hit.control === el) {
      return null;
    }
    return this.describeBrief(hit);
  }

  describeBrief(el) {
    const info = this.describe(el);
    const tag = el.localName + (el.id ? "#" + el.id : "");
    if (info?.role) {
      return `${info.role}${info.name ? " " + quote(info.name) : ""} <${tag}>`;
    }
    const text = clean(el.textContent, 60);
    return `<${tag}>${text ? " " + quote(text) : ""}`;
  }

  // ----------------------------------------------------------- describe
  accessibleName(el, tag) {
    let name = el.getAttribute("aria-label");
    if (!name) {
      const ids = el.getAttribute("aria-labelledby");
      if (ids) {
        name = ids
          .split(/\s+/)
          .map(id => this.document.getElementById(id)?.textContent ?? "")
          .join(" ");
      }
    }
    if (!name && el.namespaceURI === XUL_NS) {
      name = el.getAttribute("label") || el.getAttribute("tooltiptext") || el.getAttribute("value") || el.getAttribute("title");
    }
    if (!name && el.labels?.length) {
      name = Array.from(el.labels, l => l.textContent).join(" ");
    }
    if (!name && (tag === "input" || tag === "textarea" || tag === "select")) {
      const type = el.type;
      if (type === "button" || type === "submit" || type === "reset") {
        name = el.value || type;
      } else {
        name = el.placeholder || el.title || el.getAttribute("name") || el.id;
      }
    }
    if (!name && tag === "img") {
      name = el.alt || el.title;
    }
    if (!name && el.getAttribute("label")) {
      name = el.getAttribute("label");
    }
    if (!name) {
      const text = el.textContent;
      if (text && text.length < 3000) {
        name = text;
      } else if (text) {
        name = text.slice(0, 200);
      }
    }
    const cleaned = clean(name, this.nameLimit);
    if (cleaned) {
      return cleaned;
    }
    name =
      el.title ||
      el.getAttribute("tooltiptext") ||
      el.querySelector?.("img[alt]")?.alt ||
      el.querySelector?.("svg title")?.textContent ||
      el.getAttribute("data-l10n-id") ||
      "";
    return clean(name);
  }

  /**
   * Classify an element for the snapshot.
   * Returns null for elements that are neither interactive nor landmarks.
   */
  describe(el) {
    const tag = el.localName;
    const attrs = [];
    let role = null;
    let interactive = false;
    let named = true;
    const ariaRole = el.getAttribute("role");

    if (el.namespaceURI === XUL_NS || tag.startsWith("moz-") || tag === "panel-item") {
      if (tag in XUL_ROLES) {
        role = XUL_ROLES[tag];
        interactive = !!role;
      }
      if (tag === "textbox" || tag === "search-textbox") {
        role = "textbox";
        interactive = true;
      }
      if (interactive) {
        if (el.disabled || el.getAttribute("disabled") === "true") {
          attrs.push("disabled");
        }
        if (el.getAttribute("checked") === "true" || el.checked === true || el.pressed === true) {
          attrs.push("checked");
        }
        if (el.getAttribute("selected") === "true" || el.selected === true) {
          attrs.push("selected");
        }
        if (el.getAttribute("open") === "true") {
          attrs.push("open");
        }
        if (tag === "menulist" && el.value !== undefined) {
          attrs.push(`value=${quote(clean(el.label || el.value))}`);
        }
      }
    }

    if (!role) {
      switch (tag) {
        case "a":
        case "area":
          if (el.hasAttribute("href")) {
            role = "link";
            interactive = true;
            const href = el.getAttribute("href");
            if (href && !href.startsWith("javascript:")) {
              attrs.push(`href=${quote(clean(href, 100))}`);
            }
          }
          break;
        case "button":
        case "summary":
          role = "button";
          interactive = true;
          break;
        case "input": {
          const type = (el.getAttribute("type") || "text").toLowerCase();
          if (type === "hidden") {
            return null;
          }
          interactive = true;
          if (type === "button" || type === "submit" || type === "reset" || type === "image") {
            role = "button";
          } else if (type === "checkbox") {
            role = "checkbox";
            if (el.checked) {
              attrs.push("checked");
            }
          } else if (type === "radio") {
            role = "radio";
            if (el.checked) {
              attrs.push("checked");
            }
          } else if (type === "file") {
            role = "filechooser";
            if (el.multiple) {
              attrs.push("multiple");
            }
            if (el.files?.length) {
              attrs.push(`files=${el.files.length}`);
            }
          } else if (type === "range") {
            role = "slider";
            attrs.push(`value=${quote(el.value)}`);
          } else {
            role = "textbox";
            if (!TEXT_INPUT_TYPES.has(type) || type === "password" || type === "email" || type === "search") {
              attrs.push(`type=${type}`);
            }
            attrs.push(`value=${quote(type === "password" ? "•".repeat(Math.min(el.value.length, 12)) : clean(el.value, 80))}`);
          }
          break;
        }
        case "textarea":
          role = "textbox";
          interactive = true;
          attrs.push("multiline", `value=${quote(clean(el.value, 80))}`);
          break;
        case "select": {
          role = el.multiple || el.size > 1 ? "listbox" : "combobox";
          interactive = true;
          const selected = Array.from(el.selectedOptions, o => clean(o.label || o.textContent, 40));
          attrs.push(`value=${quote(selected.join(", "))}`);
          const options = Array.from(el.options, o => clean(o.label || o.textContent, 40));
          attrs.push(`options=${JSON.stringify(options.slice(0, 20))}${options.length > 20 ? `(+${options.length - 20} more)` : ""}`);
          break;
        }
        case "option":
          return null; // summarised on the <select>
        case "iframe":
        case "frame":
        case "browser":
          role = tag === "browser" ? "browser" : "iframe";
          named = false;
          break;
        case "img":
          if (el.alt || el.title) {
            role = "img";
          }
          break;
        case "h1":
        case "h2":
        case "h3":
        case "h4":
        case "h5":
        case "h6":
          role = `heading(${tag[1]})`;
          break;
        case "video":
        case "audio":
          role = tag;
          interactive = true;
          named = false;
          if (el.paused === false) {
            attrs.push("playing");
          }
          break;
        case "dialog":
          if (el.open) {
            role = "dialog";
            named = false;
          }
          break;
        case "label":
          // Clicking a label activates its control; expose it when the
          // control itself is not reachable (custom checkboxes).
          if (el.control && !this.isRendered(el.control)) {
            role = "label";
            interactive = true;
          }
          break;
      }
    }

    if (ariaRole && (!role || INTERACTIVE_ROLES.has(ariaRole) || ariaRole === "dialog" || ariaRole === "alert")) {
      if (INTERACTIVE_ROLES.has(ariaRole)) {
        interactive = true;
      }
      if (!role || role === "clickable" || INTERACTIVE_ROLES.has(ariaRole)) {
        role = ariaRole;
      }
      for (const state of ["checked", "selected", "expanded", "pressed"]) {
        const v = el.getAttribute("aria-" + state);
        if (v === "true" && !attrs.includes(state)) {
          attrs.push(state);
        } else if (v === "false" && state === "expanded") {
          attrs.push("collapsed");
        }
      }
    }

    if (!role) {
      if (el.isContentEditable && (!el.parentElement || !el.parentElement.isContentEditable)) {
        role = "textbox";
        interactive = true;
        attrs.push("editable");
      } else if (el.hasAttribute("onclick") || (el.hasAttribute("tabindex") && el.tabIndex >= 0)) {
        role = "clickable";
        interactive = true;
      } else if (this.clickListeners && Services.els.hasListenersFor(el, "click")) {
        role = "clickable";
        interactive = true;
      }
    }

    if (!role) {
      return null;
    }
    if (interactive) {
      if (el.disabled === true || el.getAttribute("aria-disabled") === "true") {
        if (!attrs.includes("disabled")) {
          attrs.push("disabled");
        }
      }
      if (el.required === true) {
        attrs.push("required");
      }
      if (el.readOnly === true) {
        attrs.push("readonly");
      }
      if (this.document.activeElement === el) {
        attrs.push("focused");
      }
    }
    return { role, interactive, attrs, name: named ? this.accessibleName(el, tag) : clean(el.getAttribute("title") || el.getAttribute("name") || "") };
  }

  /**
   * Text outline of the document: one line per interactive element (with a
   * [ref] usable by the other commands), headings, images and text.
   */
  cmd_snapshot({ interactiveOnly = false, maxChars = 30000, selector, includeHidden = false, baseDepth = 0 }, whole = null) {
    const win = this.win;
    const doc = this.document;
    const lines = [];
    const frames = [];
    let chars = 0;
    let truncated = false;
    let pending = "";
    let pendingDepth = 0;
    // Only pay for listener lookups on pages that are small enough.
    this.clickListeners = doc.getElementsByTagName("*").length < 6000;

    const push = (depth, text) => {
      if (truncated) {
        return;
      }
      const line = "  ".repeat(Math.min(depth + baseDepth, 12)) + text;
      chars += line.length + 1;
      if (chars > maxChars) {
        truncated = true;
        return;
      }
      lines.push(line);
    };
    const flush = () => {
      if (whole) {
        whole.text(pending);
        pending = "";
        return;
      }
      const text = clean(pending, 300);
      pending = "";
      if (text && !interactiveOnly) {
        push(pendingDepth, `text ${quote(text)}`);
      }
    };

    const walk = (node, depth, insideNamed) => {
      if (truncated || whole?.full) {
        return;
      }
      if (node.nodeType === 3) {
        if (!insideNamed && !interactiveOnly) {
          const v = node.nodeValue;
          if (v && !/\S/.test(v)) {
            // The space between two words may be a node of its own.
            if (whole || (pending && pending.length < 400)) {
              pending += whole ? v : " ";
            }
          } else if (v) {
            if (!pending) {
              pendingDepth = depth;
            }
            if (pending.length < 400 || whole) {
              pending += v;
            }
          }
        }
        return;
      }
      if (node.nodeType !== 1) {
        return;
      }
      const el = node;
      const tag = el.localName;
      if (SKIP_TAGS.has(tag)) {
        return;
      }
      let visible = true;
      if (!includeHidden) {
        try {
          // One call for the common visible case; distinguish a hidden
          // subtree from visibility:hidden only when it returns false
          // (children of visibility:hidden may set visibility:visible).
          // Parts that content-visibility: auto has not drawn yet are there
          // for the user as soon as they scroll, so they count as visible.
          if (!el.checkVisibility({ visibilityProperty: true })) {
            let skipSubtree = false;
            try {
              skipSubtree = !el.checkVisibility();
            } catch (e) {}
            // display: contents has no box of its own; its children do.
            const wrapper = skipSubtree && win.getComputedStyle(el).display === "contents";
            if (skipSubtree && !wrapper) {
              return;
            }
            visible = wrapper;
          }
        } catch (e) {}
        if (el.namespaceURI === XUL_NS) {
          if (el.hidden || el.collapsed) {
            return;
          }
          if ((tag === "menupopup" || tag === "panel" || tag === "tooltip") && el.state !== "open" && el.state !== "showing") {
            return;
          }
        }
      }
      // Custom elements are laid out as blocks more often than not.
      const block = BLOCK_TAGS.has(tag) || (tag.includes("-") && win.getComputedStyle(el).display !== "inline");
      if (block) {
        flush();
      }
      const outer = whole?.enter(el, block);
      let info = visible ? this.describe(el) : null;
      if (info && !info.interactive && el.hasAttribute("role") && !/^(heading|img|iframe|browser)/.test(info.role)) {
        // Lists, rows, groups: what they contain follows anyway, so only a
        // name the author gave them is worth repeating.
        info.name = el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") ? info.name : clean(el.title);
        if (!info.name && (whole || info.role === "presentation" || info.role === "none")) {
          info = null;
        }
      }
      let childDepth = depth;
      let childNamed = insideNamed;
      if (info && (info.interactive || !interactiveOnly || info.role === "iframe" || info.role === "browser")) {
        flush();
        let line = info.interactive || info.role === "iframe" || info.role === "browser" ? `[${this.refFor(el)}] ` : "";
        line += info.role;
        if (info.name) {
          line += " " + quote(info.name);
        }
        if (info.attrs.length) {
          line += " " + info.attrs.join(" ");
        }
        if (whole) {
          const bc = info.role === "iframe" ? el.browsingContext : null;
          whole.element(this, el, info, bc);
          if (bc) {
            frames.push({ bcId: bc.id });
            whole.leave(outer);
            return;
          }
        } else if (info.role === "iframe" || info.role === "browser") {
          const bc = el.browsingContext;
          const src = el.getAttribute("src");
          if (src) {
            line += ` src=${quote(clean(src, 100))}`;
          }
          push(depth, line);
          if (bc) {
            frames.push({ line: lines.length, bcId: bc.id, depth: depth + 1 + baseDepth });
          }
          return;
        }
        if (!whole) {
          push(depth, line);
        }
        childDepth = depth + 1;
        // The name already carries the text of simple interactive elements.
        if ((info.interactive && info.name) || info.role.startsWith("heading") || info.role === "img") {
          childNamed = !whole || whole.covers(el, info.name);
        }
      }
      // Shadow trees are part of what the user sees. Browser-internal ones
      // (the editor inside <input>, <video> controls) are not page content.
      let shadow = el.openOrClosedShadowRoot;
      if (shadow && (typeof shadow.isUAWidget === "function" ? shadow.isUAWidget() : shadow.isUAWidget)) {
        whole?.leave(outer);
        return;
      }
      if (shadow) {
        for (const child of shadow.childNodes) {
          walk(child, childDepth, childNamed);
        }
      }
      if (tag === "slot" && el.assignedNodes) {
        for (const child of el.assignedNodes({ flatten: true })) {
          walk(child, childDepth, childNamed);
        }
      } else if (!shadow) {
        for (const child of el.childNodes) {
          walk(child, childDepth, childNamed);
        }
      }
      if (block) {
        flush();
      }
      whole?.leave(outer);
    };

    let root = doc.documentElement;
    if (selector) {
      root = this.resolveElement({ selector });
    }
    if (root) {
      walk(root, 0, false);
      flush();
    }
    this.clickListeners = false;
    return {
      url: doc.documentURI,
      title: doc.title,
      lines,
      frames,
      truncated,
      chars,
      scroll: this.isTop
        ? { x: Math.round(win.scrollX), y: Math.round(win.scrollY), maxY: Math.round(win.scrollMaxY) }
        : undefined,
    };
  }

  // ------------------------------------------------------------ pointer
  cmd_click({ target, button = "left", count = 1, modifiers, offset, force = false }) {
    const win = this.win;
    const { el, x, y } = this.locate(target, { offset });
    if (el && el.localName === "option") {
      return this.cmd_select({ target, optionElement: true });
    }
    const result = { x: Math.round(x), y: Math.round(y) };
    if (el) {
      result.element = this.describeBrief(el);
      if (el.disabled === true) {
        result.warning = "the element is disabled; the click will have no effect";
      }
      const over = this.obstruction(el, x, y);
      if (over) {
        if (force) {
          el.click();
          result.forced = true;
          result.note = `covered by ${over}; activated with element.click() instead of a pointer click`;
          return result;
        }
        result.obscuredBy = over;
        result.warning = `another element is on top at the click point (${over}); it received the click. Close/scroll it away, or retry with force: true.`;
      }
      if (el.localName === "select" && !el.multiple && el.size <= 1) {
        // A real click would open the native dropdown, which lives outside
        // the page. Focus it instead; select_option changes the value.
        el.focus();
        result.note = "focused the dropdown; use select_option to choose a value";
        return result;
      }
    }
    const eu = eventUtils(win);
    const mods = modifierFlags(modifiers);
    const b = { left: 0, middle: 1, right: 2 }[button] ?? 0;
    eu.synthesizeMouseAtPoint(x, y, { type: "mousemove", ...mods }, win);
    for (let i = 1; i <= count; i++) {
      if (this.emulating) {
        eu.synthesizeMouseAtPoint(x, y, { type: "mousedown", button: b, clickCount: i, ...mods }, win);
        this.syncFocus();
        eu.synthesizeMouseAtPoint(x, y, { type: "mouseup", button: b, clickCount: i, ...mods }, win);
      } else {
        eu.synthesizeMouseAtPoint(x, y, { button: b, clickCount: i, ...mods }, win);
      }
    }
    if (b === 2) {
      eu.synthesizeMouseAtPoint(x, y, { type: "contextmenu", button: 2, ...mods }, win);
    }
    return result;
  }

  cmd_hover({ target }) {
    const win = this.win;
    const { el, x, y } = this.locate(target);
    eventUtils(win).synthesizeMouseAtPoint(x, y, { type: "mousemove" }, win);
    return { x: Math.round(x), y: Math.round(y), element: el ? this.describeBrief(el) : undefined };
  }

  async cmd_drag({ from, to, steps = 8 }) {
    const win = this.win;
    const eu = eventUtils(win);
    const a = this.locate(from);
    eu.synthesizeMouseAtPoint(a.x, a.y, { type: "mousemove" }, win);
    eu.synthesizeMouseAtPoint(a.x, a.y, { type: "mousedown", button: 0 }, win);
    const b = this.locate(to, { scroll: false });
    for (let i = 1; i <= steps; i++) {
      const x = a.x + ((b.x - a.x) * i) / steps;
      const y = a.y + ((b.y - a.y) * i) / steps;
      eu.synthesizeMouseAtPoint(x, y, { type: "mousemove", buttons: 1 }, win);
      await new Promise(r => lazy.setTimeout(r, 15));
    }
    eu.synthesizeMouseAtPoint(b.x, b.y, { type: "mouseup", button: 0 }, win);
    return {
      from: { x: Math.round(a.x), y: Math.round(a.y) },
      to: { x: Math.round(b.x), y: Math.round(b.y) },
    };
  }

  cmd_scroll({ target, dx = 0, dy = 0, to }) {
    const win = this.win;
    let scroller = win;
    let el = null;
    if (target && (target.ref !== undefined || target.selector || target.text)) {
      el = this.resolveElement(target);
      if (to === "view" || (!dx && !dy && !to)) {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        return { scrolledIntoView: this.describeBrief(el), x: Math.round(win.scrollX), y: Math.round(win.scrollY) };
      }
      scroller = el;
    }
    if (to === "top") {
      scroller.scrollTo({ top: 0, behavior: "instant" });
    } else if (to === "bottom") {
      scroller.scrollTo({ top: el ? el.scrollHeight : win.scrollMaxY, behavior: "instant" });
    } else {
      scroller.scrollBy({ left: dx, top: dy, behavior: "instant" });
    }
    return el
      ? { x: Math.round(el.scrollLeft), y: Math.round(el.scrollTop), maxY: el.scrollHeight - el.clientHeight }
      : { x: Math.round(win.scrollX), y: Math.round(win.scrollY), maxY: Math.round(win.scrollMaxY) };
  }

  /**
   * The whole page, nothing cut, in units a reader would point at: a table
   * row, a list item, a paragraph, a field with its label. Read by a decision
   * model instead of the agent, see src/jev.mjs.
   */
  cmd_outline({ selector, size = 450 }) {
    const whole = new Outline(size);
    this.nameLimit = 300;
    try {
      const { url, title, frames, scroll } = this.cmd_snapshot({ selector }, whole);
      return { url, title, frames, scroll, ...whole.finish() };
    } finally {
      this.nameLimit = undefined;
    }
  }

  // ----------------------------------------------------------- keyboard
  focusForTyping(target) {
    const win = this.win;
    const { el, x, y } = this.locate(target);
    el.focus();
    const active = this.deepActiveElement();
    if (active !== el && !el.contains(active)) {
      // Not focusable by script (custom widgets): click it like a user would.
      eventUtils(win).synthesizeMouseAtPoint(x, y, {}, win);
    }
    return el;
  }

  deepActiveElement() {
    let active = this.document.activeElement;
    while (active?.openOrClosedShadowRoot?.activeElement) {
      active = active.openOrClosedShadowRoot.activeElement;
    }
    return active;
  }

  cmd_type({ target, text, clear = false, submit = false }) {
    const win = this.win;
    const eu = eventUtils(win);
    let el = null;
    if (target) {
      el = this.focusForTyping(target);
      this.syncFocus();
    }
    const active = this.deepActiveElement();
    if (clear && active) {
      if (typeof active.select === "function" && "value" in active) {
        active.select();
        if (active.value) {
          eu.synthesizeKey("KEY_Delete", {}, win);
        }
      } else if (active.isContentEditable) {
        win.getSelection().selectAllChildren(active);
        eu.synthesizeKey("KEY_Delete", {}, win);
      }
    }
    // Typed character by character: keydown, keypress, beforeinput, input, keyup.
    let run = "";
    const flushRun = () => {
      if (run) {
        eu.sendString(run, win);
        run = "";
      }
    };
    for (const ch of String(text ?? "")) {
      if (ch === "\n") {
        flushRun();
        eu.synthesizeKey("KEY_Enter", {}, win);
      } else if (ch === "\t") {
        flushRun();
        eu.synthesizeKey("KEY_Tab", {}, win);
      } else if (ch !== "\r") {
        run += ch;
      }
    }
    flushRun();
    if (submit) {
      eu.synthesizeKey("KEY_Enter", {}, win);
    }
    const now = this.deepActiveElement();
    const result = { typed: String(text ?? "").length };
    if (now && now !== this.document.body) {
      result.focused = this.describeBrief(now);
      if ("value" in now && now.type !== "password") {
        result.value = clean(now.value, 200);
      }
    } else {
      result.warning = "no element has keyboard focus; the keys went to the document";
    }
    return result;
  }

  cmd_key({ target, keys }) {
    const win = this.win;
    const eu = eventUtils(win);
    if (target) {
      this.focusForTyping(target);
    }
    const pressed = [];
    for (const combo of Array.isArray(keys) ? keys : [keys]) {
      const { key, event } = parseKeyCombo(String(combo));
      eu.synthesizeKey(key, event, win);
      this.syncFocus();
      pressed.push(combo);
    }
    const active = this.deepActiveElement();
    return { pressed, focused: active && active !== this.document.body ? this.describeBrief(active) : null };
  }

  // -------------------------------------------------------------- forms
  fire(el, type) {
    const win = el.documentGlobal ?? el.ownerGlobal;
    const event = type === "input" ? new win.InputEvent("input", { bubbles: true, composed: true }) : new win.Event(type, { bubbles: true });
    el.dispatchEvent(event);
  }

  cmd_fill({ target, value }) {
    const el = this.resolveElement(target);
    const tag = el.localName;
    const win = this.win;
    value = String(value ?? "");
    try {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    } catch (e) {}
    if (tag === "select") {
      return this.cmd_select({ target, values: [value] });
    }
    if (tag === "input" && (el.type === "checkbox" || el.type === "radio")) {
      const want = /^(true|1|on|yes|checked)$/i.test(value);
      if (el.checked !== want) {
        return this.cmd_click({ target });
      }
      return { element: this.describeBrief(el), unchanged: true };
    }
    el.focus();
    if (typeof el.setUserInput === "function") {
      // Same entry point autofill uses: sets the value as user input and
      // fires beforeinput/input/change the way typing would.
      el.setUserInput(value);
    } else if (el.isContentEditable) {
      win.getSelection().selectAllChildren(el);
      this.document.execCommand("insertText", false, value);
    } else if ("value" in el) {
      el.value = value;
      this.fire(el, "input");
      this.fire(el, "change");
    } else {
      throw this.fail(`${this.describeBrief(el)} is not a form field`, "not-editable");
    }
    return { element: this.describeBrief(el), value: el.type === "password" ? undefined : clean("value" in el ? el.value : el.textContent, 200) };
  }

  cmd_select({ target, values, labels, indexes, optionElement = false }) {
    let el = this.resolveElement(target);
    let chosen = [];
    if (optionElement || el.localName === "option") {
      chosen = [el];
      el = el.closest("select");
      if (!el) {
        throw this.fail("the option is not inside a <select>", "not-select");
      }
    } else if (el.localName !== "select") {
      throw this.fail(`${this.describeBrief(el)} is not a <select>; for custom dropdowns click the widget and then the option`, "not-select");
    } else {
      const options = Array.from(el.options);
      for (const v of values ?? []) {
        const o = options.find(opt => opt.value === String(v)) ?? options.find(opt => clean(opt.label || opt.textContent, 1e4) === clean(v, 1e4));
        if (!o) {
          throw this.fail(`no option with value or label ${quote(String(v))}. Options: ${JSON.stringify(options.map(x => x.value || x.label))}`, "not-found");
        }
        chosen.push(o);
      }
      for (const l of labels ?? []) {
        const o = options.find(opt => clean(opt.label || opt.textContent, 1e4) === clean(l, 1e4));
        if (!o) {
          throw this.fail(`no option labelled ${quote(String(l))}`, "not-found");
        }
        chosen.push(o);
      }
      for (const i of indexes ?? []) {
        if (!options[i]) {
          throw this.fail(`no option at index ${i} (the select has ${options.length})`, "not-found");
        }
        chosen.push(options[i]);
      }
    }
    if (!chosen.length) {
      throw this.fail("pass values, labels or indexes to select", "no-target");
    }
    el.focus();
    if (el.multiple) {
      for (const o of el.options) {
        o.selected = chosen.includes(o);
      }
    } else {
      chosen[chosen.length - 1].selected = true;
    }
    this.fire(el, "input");
    this.fire(el, "change");
    return { element: this.describeBrief(el), selected: Array.from(el.selectedOptions, o => o.label || o.textContent) };
  }

  cmd_setFiles({ target, files }) {
    const el = this.resolveElement(target);
    if (el.localName !== "input" || el.type !== "file") {
      throw this.fail(`${this.describeBrief(el)} is not a file input`, "not-file-input");
    }
    if (files.length > 1 && !el.multiple) {
      throw this.fail("this file input accepts a single file", "single-file");
    }
    el.mozSetFileArray(files);
    this.fire(el, "input");
    this.fire(el, "change");
    return { element: this.describeBrief(el), files: Array.from(el.files, f => ({ name: f.name, size: f.size, type: f.type })) };
  }

  // ---------------------------------------------------------- inspection
  cmd_metrics() {
    const win = this.win;
    const root = this.document.documentElement;
    return {
      url: this.document.documentURI,
      title: this.document.title,
      readyState: this.document.readyState,
      scrollX: win.scrollX,
      scrollY: win.scrollY,
      innerWidth: win.innerWidth,
      innerHeight: win.innerHeight,
      scrollWidth: Math.max(root?.scrollWidth ?? 0, win.innerWidth + win.scrollMaxX),
      scrollHeight: Math.max(root?.scrollHeight ?? 0, win.innerHeight + win.scrollMaxY),
      dpr: win.devicePixelRatio,
    };
  }

  /** Element box in page coordinates (for clipped screenshots). */
  cmd_rect({ target }) {
    const win = this.win;
    const { el } = this.locate(target);
    const r = el.getBoundingClientRect();
    return { x: r.left + win.scrollX, y: r.top + win.scrollY, width: r.width, height: r.height, element: this.describeBrief(el) };
  }

  cmd_text({ target, maxChars = 50000 }) {
    const el = target ? this.resolveElement(target) : (this.document.body ?? this.document.documentElement);
    let text = el ? (el.innerText ?? el.textContent ?? "") : "";
    const total = text.length;
    if (total > maxChars) {
      text = text.slice(0, maxChars);
    }
    return { url: this.document.documentURI, title: this.document.title, text, truncated: total > maxChars ? total : undefined };
  }

  cmd_html({ target, maxChars = 100000, inner = false }) {
    const el = target ? this.resolveElement(target) : this.document.documentElement;
    let html = el ? (inner ? el.innerHTML : el.outerHTML) : "";
    const total = html.length;
    if (total > maxChars) {
      html = html.slice(0, maxChars);
    }
    return { url: this.document.documentURI, html, truncated: total > maxChars ? total : undefined };
  }

  cmd_query({ selector, limit = 50, attributes }) {
    const all = this.queryDeep(selector, this.document, true);
    const out = [];
    for (const el of all.slice(0, limit)) {
      const info = this.describe(el);
      const item = { ref: this.refFor(el), tag: el.localName, visible: this.isRendered(el) };
      if (info?.role) {
        item.role = info.role;
      }
      const name = info?.name || clean(el.textContent, 120);
      if (name) {
        item.text = name;
      }
      const wanted = attributes ?? ["id", "class", "name", "type", "href", "src", "value", "placeholder"];
      for (const a of wanted) {
        const v = a === "value" && "value" in el ? el.value : el.getAttribute(a);
        if (v !== null && v !== undefined && v !== "") {
          item[a] = clean(String(v), 200);
        }
      }
      out.push(item);
    }
    return { count: all.length, elements: out };
  }

  /** One poll of a wait_for condition. */
  cmd_check({ selector, text, state = "visible", gone = false }) {
    if (selector) {
      const el = this.queryDeep(selector)[0] ?? null;
      const present = !!el;
      const visible = present && this.isRendered(el);
      switch (state) {
        case "attached":
          return present;
        case "detached":
          return !present;
        case "hidden":
          return !visible;
        default:
          return visible;
      }
    }
    if (text) {
      // Reading all the text of a page is slow; do it when it has changed,
      // or now and then for what style sheets and animations reveal.
      const { version } = this.trackChanges() ?? {};
      const seen = this.seenText;
      let has = seen?.text === text && seen.version === version && Date.now() - seen.at < 500 ? seen.has : null;
      if (has === null) {
        const body = this.document.body ?? this.document.documentElement;
        has = !!body && (body.innerText ?? body.textContent ?? "").includes(text);
        this.seenText = { text, version, has, at: Date.now() };
      }
      return gone ? !has : has;
    }
    return this.document.readyState === "complete";
  }

  cmd_storage({ type = "local", op = "get", key, value }) {
    const win = this.win;
    let store;
    try {
      store = type === "session" ? win.sessionStorage : win.localStorage;
    } catch (e) {
      throw this.fail(`${type}Storage is not available for this document: ${e.message}`, "no-storage");
    }
    switch (op) {
      case "get": {
        if (key !== undefined) {
          return { origin: win.origin, key, value: store.getItem(key) };
        }
        const items = {};
        for (let i = 0; i < store.length; i++) {
          const k = store.key(i);
          items[k] = store.getItem(k);
        }
        return { origin: win.origin, count: store.length, items };
      }
      case "set":
        store.setItem(key, String(value));
        return { origin: win.origin, key, set: true };
      case "remove":
        store.removeItem(key);
        return { origin: win.origin, key, removed: true };
      case "clear": {
        const n = store.length;
        store.clear();
        return { origin: win.origin, cleared: n };
      }
    }
    throw this.fail(`unknown storage op ${op}`, "bad-op");
  }

  /** Save a heap snapshot of this page (or its whole process) to a temp file. */
  cmd_heapSnapshot({ scope = "window" }) {
    if (scope === "runtime") return { path: ChromeUtils.saveHeapSnapshot({ runtime: true }) };
    // Window proxies are not raw JS globals, which the globals: boundary
    // requires. The Debugger boundary does the correct cross-compartment
    // unwrap, exactly as the DevTools Memory actor does.
    if (!globalThis.Debugger) Cc["@mozilla.org/jsdebugger;1"].createInstance(Ci.IJSDebugger).addClass(globalThis);
    const dbg = new globalThis.Debugger();
    try {
      dbg.addDebuggee(this.win);
      return { path: ChromeUtils.saveHeapSnapshot({ debugger: dbg }) };
    } finally {
      dbg.removeAllDebuggees();
    }
  }

  // --------------------------------------------------------------- eval
  /**
   * Run JavaScript in the page. `code` is the body of an async function (or
   * a single expression). world "page" shares the page's own globals, like
   * the DevTools console; world "isolated" sees the DOM but not the page's
   * JS state and cannot be observed by the page.
   */
  async cmd_eval({ code, world = "page", target, args }) {
    const win = this.win;
    // Keep each world's sandbox alive for the document lifetime: timers,
    // event handlers and other closures created by eval must keep working
    // after the command returns.
    this.evalSandboxes ??= {};
    const sandbox = this.evalSandboxes[world] ??= Cu.Sandbox(win, {
      sandboxPrototype: win,
      wantXrays: world === "isolated",
      sandboxName: "deepfox-eval",
    });
    try {
      if (target) {
        const el = this.resolveElement(target);
        sandbox.element = world === "isolated" ? el : Cu.waiveXrays(el);
      }
      sandbox.args = Cu.cloneInto(args ?? null, sandbox);
      const serializer = `(${SERIALIZE_SOURCE})`;
      const wrap = body => `(async () => { const __serialize = ${serializer}; const __v = await (async () => { ${body}\n })(); return __serialize(__v); })()`;
      let promise;
      try {
        // A bare expression first ...
        promise = Cu.evalInSandbox(wrap(`return (\n${code}\n);`), sandbox, "latest", "deepfox-eval", 1);
      } catch (e) {
        if (e?.name !== "SyntaxError") {
          throw e;
        }
        // ... otherwise statements with an explicit return.
        promise = Cu.evalInSandbox(wrap(code), sandbox, "latest", "deepfox-eval", 1);
      }
      const json = await promise;
      return { value: json === undefined || json === null ? null : JSON.parse(json), undefined: json === undefined || undefined };
    } catch (e) {
      let message;
      let stack;
      try {
        message = `${e?.name ?? "Error"}: ${e?.message ?? e}`;
        stack = String(e?.stack ?? "").split("\n").filter(l => l && !l.includes("DeepfoxChild.sys.mjs")).slice(0, 8).join("\n");
      } catch (e2) {
        message = "page code threw a value that could not be read";
      }
      return { error: message, stack };
    } finally {
      delete sandbox.element;
      delete sandbox.args;
    }
  }
}

// Runs inside the evaluation sandbox, with the page's privileges: turns the
// result into JSON without assuming it is plain data.
const SERIALIZE_SOURCE = String(function serialize(value) {
  const seen = new Set();
  const conv = (v, depth) => {
    const t = typeof v;
    if (v === null || t === "string" || t === "boolean") {
      return v;
    }
    if (t === "number") {
      return Number.isFinite(v) ? v : String(v);
    }
    if (t === "undefined") {
      return depth === 0 ? undefined : null;
    }
    if (t === "bigint") {
      return v.toString() + "n";
    }
    if (t === "symbol" || t === "function") {
      return t === "function" ? "[function " + (v.name || "anonymous") + "]" : v.toString();
    }
    if (seen.has(v)) {
      return "[circular]";
    }
    if (depth > 8) {
      return "[max depth]";
    }
    try {
      if (typeof v.nodeType === "number" && typeof v.nodeName === "string") {
        if (v.nodeType === 1) {
          const html = v.outerHTML || "";
          return html.length > 300 ? html.slice(0, 300) + "…" : html;
        }
        if (v.nodeType === 9) {
          return "[document " + v.URL + "]";
        }
        return "[" + v.nodeName + "] " + String(v.nodeValue || "").slice(0, 200);
      }
      if (v instanceof Error || (typeof v.message === "string" && typeof v.stack === "string")) {
        return { name: v.name, message: v.message, stack: String(v.stack).slice(0, 1500) };
      }
      if (v instanceof Date) {
        return v.toISOString();
      }
      if (v instanceof RegExp) {
        return v.toString();
      }
      if (typeof v.toJSON === "function") {
        return conv(v.toJSON(), depth + 1);
      }
      seen.add(v);
      if (v instanceof Map) {
        return { __map: Array.from(v.entries()).slice(0, 500).map(e => [conv(e[0], depth + 1), conv(e[1], depth + 1)]) };
      }
      if (v instanceof Set) {
        return { __set: Array.from(v).slice(0, 500).map(e => conv(e, depth + 1)) };
      }
      if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) {
        return { __bytes: v.byteLength };
      }
      if (Array.isArray(v) || (typeof v.length === "number" && typeof v.item === "function")) {
        const out = [];
        for (let i = 0; i < v.length && i < 2000; i++) {
          const c = conv(v[i], depth + 1);
          out.push(c === undefined ? null : c);
        }
        if (v.length > 2000) {
          out.push("[" + (v.length - 2000) + " more]");
        }
        return out;
      }
      const out = {};
      let n = 0;
      for (const k in v) {
        if (n++ > 1000) {
          out["[truncated]"] = true;
          break;
        }
        try {
          const c = conv(v[k], depth + 1);
          if (c !== undefined) {
            out[k] = c;
          }
        } catch (e) {
          out[k] = "[threw " + e + "]";
        }
      }
      if (n === 0) {
        const s = Object.prototype.toString.call(v);
        return s === "[object Object]" ? {} : s;
      }
      return out;
    } catch (e) {
      return "[unserializable: " + e + "]";
    }
  };
  const result = conv(value, 0);
  return result === undefined ? undefined : JSON.stringify(result);
});
