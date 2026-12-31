// MCP tool definitions. Each tool maps onto one or two agent methods; this
// file owns the schemas, the descriptions an agent reads, and how results
// are rendered.
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { PROFILE_MODES } from "./manager.mjs";
import { persistentNames } from "./profiles.mjs";
import { UserError } from "./util.mjs";
import { runBrowserGoal } from "./browserGoal.mjs";
import { askPage, askText } from "./jev.mjs";

const S = {
  session: { type: "string", description: "Default: the current session." },
  tab: { type: "integer", description: "From tab_list. Default: the current tab." },
  scope: { type: "string", enum: ["page", "ui"], description: "ui: Firefox's own toolbars, menus and panels." },
  ref: { type: "string", description: "From page_ask or page_snapshot, e.g. e12." },
  selector: { type: "string", description: "CSS. Also finds in shadow DOM and iframes." },
  element_text: { type: "string", description: "Visible text or label." },
  timeout: { type: "integer", description: "Milliseconds." },
  wait: {
    type: "string",
    enum: ["ready", "load", "none"],
    description: "ready (default): the page can be read and used. load: pictures and adverts too. none: at once.",
  },
  ask: { type: "string", description: "Return only the parts of the result that answer this question (Jev picks them)." },
};
// With `ask` nobody reads the whole result but Jev, so it may be big.
const WHEN_ASKED = { max_chars: 1000000, max_body: 1000000, limit: 1000 };
const ELEMENT = { ref: S.ref, selector: S.selector, element_text: S.element_text };

const text = t => [{ type: "text", text: t }];
const json = v => {
  if (typeof v === "string") {
    return text(v);
  }
  // Without indentation: it is 11 % of what agents would read otherwise.
  return text(JSON.stringify(v));
};

function withNotes(content, notes) {
  if (notes?.length) {
    content.push({ type: "text", text: "Notes:\n" + notes.map(n => "- " + (typeof n === "string" ? n : JSON.stringify(n))).join("\n") });
  }
  return content;
}

/** Shallow-copy `args` keeping only the listed keys that are set. */
function pick(args, keys) {
  const out = {};
  for (const k of keys) {
    if (args[k] !== undefined && args[k] !== null) {
      out[k] = args[k];
    }
  }
  return out;
}

function renderInteraction(r) {
  if (r === null || r === undefined) {
    return "done";
  }
  return JSON.stringify(r);
}

function fetchBuffer(url, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, res => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => resolve(Buffer.concat(chunks)));
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
  });
}

// Where a Gmail or Google sign-in ends up when the session is signed out.
const GOOGLE_LOGIN_PAGE = /^https?:\/\/((accounts|mail)\.google\.com|workspace\.google\.com\/([^?#]*\/)?gmail)([/?#]|$)/i;

/**
 * A page that needs a Google login, opened in a session without one: say
 * which profile to use, so nobody copies the user's own Google session.
 */
export async function googleLoginNotes(session, urls) {
  if (!urls.some(u => GOOGLE_LOGIN_PAGE.test(u ?? ""))) {
    return [];
  }
  const { cookies } = await session.call("dev.cookies", { url: "https://www.google.com/" });
  if (cookies.some(c => c.name === "SID" || c.name === "__Secure-1PSID")) {
    return [];
  }
  const never = "Never copy the Google session of the user's own Firefox: that signs them out of every Google account.";
  if (session.profile.mode === "attach") {
    return ["The user is not signed in to Google in this Firefox. Ask them to sign in."];
  }
  if (session.profile.mode === "persistent") {
    return [`The persistent profile "${session.profile.name}" is not signed in to Google. Ask the user to sign in once in a visible session of it; the login is then kept. ${never}`];
  }
  const names = persistentNames();
  return [
    `This ${session.profile.mode} session has no Google login. If the user wants their own accounts used, call session_start with profile_mode "attach" (their own Firefox). For separate accounts use "persistent"${names.length ? ` (profiles: ${names.join(", ")})` : ""}. ${never}`,
  ];
}

export function buildTools(manager) {
  const tools = [];

  /** Resolve the session, call the agent, collect notices. */
  async function agent(args, method, params = {}, opts) {
    const { session, notes } = await manager.resolve(args.session);
    const result = await session.call(method, params, opts);
    return { result, notes: [...notes, ...session.drainNotices()], session };
  }

  function def(name, description, properties, required, handler, annotations) {
    tools.push({
      name,
      description,
      inputSchema: { type: "object", properties, required: required ?? [], additionalProperties: false },
      handler: properties.ask ? args => answered(handler, properties, args) : handler,
      annotations,
    });
  }

  /** Run a tool and, if it was asked something, pass on only the answer. */
  async function answered(handler, properties, { ask, ...args }) {
    if (!ask) {
      return handler(args);
    }
    for (const [name, value] of Object.entries(WHEN_ASKED)) {
      if (properties[name]) {
        args[name] ??= value;
      }
    }
    const [first, ...rest] = await handler(args);
    try {
      return [...text(await askText(first.text, ask)), ...rest];
    } catch (e) {
      const all = first.text.length > 20000 ? `${first.text.slice(0, 20000)}\n[truncated: ${first.text.length} characters in total]` : first.text;
      return withNotes([...text(all), ...rest], [`Jev could not pick the answer (${e.message}), so this is the result itself.`]);
    }
  }

  /** Tool that forwards its arguments to one agent method and prints JSON. */
  function simple(name, description, properties, required, method, { keys, timeout, render, advise } = {}) {
    def(name, description, { ...properties, session: S.session }, required, async args => {
      const params = keys ? pick(args, keys) : pick(args, Object.keys(properties));
      const callTimeout = (args.timeout ?? timeout ?? 60000) + 15000;
      const { result, notes, session } = await agent(args, method, params, { timeout: Math.max(callTimeout, 30000) });
      if (advise) {
        // Advice is optional: a failure here must not fail the call itself.
        notes.push(...(await advise(session, [args.url, result?.url]).catch(() => [])));
      }
      return withNotes(render ? render(result, args) : json(result), notes);
    });
  }

  // ================================================================ session
  def(
    "session_start",
    "Start a Firefox session. Only needed to choose something: the first browser tool call starts a default one. " +
      "Pick profile_mode by whether the task needs a login. Headless by default; visible: true opens a window in the background that never takes the focus.",
    {
      profile: { type: "string", description: "Which user profile (name, folder or path; default: Firefox's own default), or which persistent one." },
      profile_mode: {
        type: "string",
        enum: PROFILE_MODES,
        description:
          "temp: throwaway profile, for anything that needs no login. " +
          "attach: the user's own running Firefox with all their logins; only when they want their own accounts used. " +
          "persistent: deepfox's own profile that keeps its logins; if signed out, start it visible and let the user sign in. " +
          "clone: copy of a user profile without its Google logins, only if the user asks for a copy. " +
          "direct: the user's profile itself, while their Firefox is closed. auto: attach if the user's Firefox accepts agents, else direct if the profile is free, otherwise clone. " +
          `Default: ${manager.defaults.profile_mode ?? "auto"}.`,
      },
      clone_storage: { type: "string", enum: ["light", "full", "none"], description: "Site storage to copy into a clone (default light)." },
      visible: { type: "boolean" },
      window: {
        type: "object",
        description: "Where a visible window goes, in screen pixels.",
        properties: {
          monitor: { type: "integer", description: "1 = primary." },
          fill: { type: "boolean", description: "Cover that monitor." },
          x: { type: "integer" },
          y: { type: "integer" },
          width: { type: "integer" },
          height: { type: "integer" },
        },
        additionalProperties: false,
      },
      size: { type: "string", description: 'Headless viewport size, e.g. "1366x768" (default) or "1920x1080".' },
      url: { type: "string", description: "Page to open first." },
      private: { type: "boolean" },
      proxy: { type: "string", description: "e.g. http://127.0.0.1:8080 (Burp) or socks5://127.0.0.1:1080." },
      capture_dir: { type: "string", description: "Write every request and response to this folder." },
      activate: { type: "boolean", description: "Visible window may take the focus." },
      prefs: { type: "object", description: "about:config values for this session only.", additionalProperties: true },
    },
    [],
    async args => {
      const { session, notes } = await manager.start(args);
      const info = session.readyInfo ?? (await session.call("agent.info", {}));
      const out = { ...session.describe(), focusGuard: info.focusGuard, tabs: info.tabs };
      delete out.state;
      return withNotes(json(out), [...notes, ...(await googleLoginNotes(session, [args.url]).catch(() => []))]);
    }
  );

  def(
    "session_stop",
    "End a session. Temp and clone profiles are deleted; attach closes your tabs, never the user's Firefox.",
    { session: S.session },
    [],
    async args => {
      const s = await manager.stop(args.session);
      return json({ stopped: s.id, profile: s.profile.name, mode: s.profile.mode });
    }
  );

  def("session_list", "List deepfox sessions (running and ended) and which one is current.", {}, [], async () => {
    const list = manager.list();
    return json(list.length ? list : "No sessions yet. The first browser tool call starts one, or use session_start.");
  });

  def(
    "profile_list",
    "List the Firefox profiles on this machine: name, folder, whether it is the default and whether a running Firefox is using it right now.",
    {},
    [],
    async () => json(manager.profiles())
  );

  // ============================================================ tabs/windows
  simple("tab_list", "List open tabs with their ids, URLs and titles.", { window: { type: "integer", description: "Only this window (id from window_list)." } }, [], "tabs.list");

  simple(
    "tab_open",
    "Open a tab, load a URL in it and make it the current tab.",
    {
      url: { type: "string" },
      background: { type: "boolean", description: "Do not switch the window to it." },
      window: { type: "integer", description: "From window_list." },
      container: { type: "integer", description: "From containers." },
      wait: S.wait,
      timeout: S.timeout,
    },
    [],
    "tabs.open",
    { advise: googleLoginNotes }
  );

  simple("tab_close", "Close a tab (the last tab is replaced with a blank one).",  { tab: S.tab }, [], "tabs.close");
  simple("tab_select", "Switch to a tab (make it the selected tab of its window and the current tab for later calls).", { tab: S.tab }, [], "tabs.select");

  simple(
    "tab_action",
    "Other tab operations: reload, back, forward, stop, duplicate, pin, unpin, mute, unmute, discard (unload from memory), move (index and/or window), zoom.",
    {
      action: { type: "string", enum: ["reload", "back", "forward", "stop", "duplicate", "pin", "unpin", "mute", "unmute", "discard", "move", "zoom"] },
      tab: S.tab,
      bypass_cache: { type: "boolean", description: "reload: skip the HTTP cache (Ctrl+F5)." },
      index: { type: "integer", description: "move: new position in the tab strip (0-based)." },
      window: { type: "integer", description: "move: target window id." },
      zoom: { type: "number", description: "zoom: factor, 1 = 100%." },
      wait: S.wait,
      timeout: S.timeout,
    },
    ["action"],
    "tabs.action"
  );

  simple("window_list", "List browser windows (id, tabs, position, size, state) and the monitors of this machine.", {}, [], "windows.list");

  simple(
    "window_open",
    "Open another browser window (normal or private). In a visible session it opens in the background like every deepfox window.",
    {
      private: { type: "boolean", description: "Private-browsing window." },
      url: { type: "string" },
      bounds: { type: "object", description: "Placement: {monitor, fill, x, y, width, height} in screen pixels.", additionalProperties: true },
    },
    [],
    "windows.open"
  );

  simple("window_close", "Close a browser window (not the last one; use session_stop to end the session).", { window: { type: "integer" } }, [], "windows.close");

  simple(
    "window_set_bounds",
    "Move, resize, minimize or restore a browser window; for headless sessions this sets the viewport size. Never activates the window.",
    {
      window: { type: "integer", description: "Window id (default: frontmost)." },
      monitor: { type: "integer", description: "Move to this monitor (1 = primary)." },
      fill: { type: "boolean", description: "With monitor: cover its work area." },
      x: { type: "integer" },
      y: { type: "integer" },
      width: { type: "integer" },
      height: { type: "integer" },
      state: { type: "string", enum: ["normal", "minimized", "maximized"] },
    },
    [],
    "windows.bounds"
  );

  // ================================================================== pages
  simple(
    "navigate",
    "Load a URL and wait until the page can be used. Returns the final URL, the title and any error page.",
    {
      url: { type: "string", description: "URL or search terms." },
      tab: S.tab,
      wait: S.wait,
      timeout: { type: "integer", description: "Milliseconds (default 30000)." },
    },
    ["url"],
    "tabs.navigate",
    { advise: googleLoginNotes }
  );

  def(
    "page_ask",
    "Ask about the page instead of reading it. Jev, a small fast model, goes through all of it, however long, and you get the parts that answer, word for word, with [refs] to click. " +
      "Use this first; it waits for the page to settle, so it needs no wait before it.",
    {
      question: { type: "string", description: 'In plain words: "What does it cost?", "Where do I change my e-mail address?", "Which orders are late?" Several at once: one per line.' },
      wait: { type: "integer", description: "Seconds to keep looking until there is an answer, for something still to appear (default 0)." },
      selector: { type: "string", description: "Only this part of the page." },
      max_chars: { type: "integer", description: "Per question (default 2000)." },
      tab: S.tab,
      session: S.session,
    },
    ["question"],
    async args => {
      const { session, notes } = await manager.resolve(args.session);
      const answer = await askPage(session, { ...args, wait: Math.min(args.wait ?? 0, 600) * 1000 });
      return withNotes(text(answer), [...notes, ...session.drainNotices()]);
    }
  );

  def(
    "page_snapshot",
    "Outline of the whole page: every control with a [ref], headings and text, frames included. Long; page_ask finds single things for far fewer tokens. Refs go stale when the page changes.",
    {
      tab: S.tab,
      scope: S.scope,
      interactive_only: { type: "boolean", description: "Only controls." },
      selector: { type: "string", description: "Only this part of the page." },
      max_chars: { type: "integer", description: "Default 30000." },
      include_hidden: { type: "boolean" },
      session: S.session,
    },
    [],
    async args => {
      const { result, notes } = await agent(args, "page.snapshot", pick(args, ["tab", "scope", "interactive_only", "selector", "max_chars", "include_hidden"]));
      let head = `${result.title || "(untitled)"}\n${result.url}  [tab ${result.tab}]`;
      if (result.scroll && result.scroll.maxY > 0) {
        head += `\nscrolled ${result.scroll.y} of ${result.scroll.maxY} px`;
      }
      if (result.dialog) {
        head += `\nMODAL DIALOG OPEN (${result.dialog.type}): ${JSON.stringify(result.dialog.message)} - answer with dialog_handle`;
      }
      const body = result.snapshot || "(the document has no visible content)";
      const out = text(`${head}\n\n${body}`);
      if (result.note) {
        notes.unshift(result.note);
      }
      return withNotes(out, notes);
    }
  );

  def(
    "browser_goal",
    "Have a flow of several steps done for you: fill in a form, search and filter, click through to a page. Jev, a small fast model, picks each step in about a second; you get how it ended and what you asked to have reported, none of the pages in between. " +
      "It types only what you give in values, and stops before anything that pays, sends or deletes unless the goal asks for exactly that. If it stops short, go on by hand.",
    {
      goal: { type: "string", description: "What should be true at the end, and any limits. The outcome, not the clicks." },
      url: { type: "string", description: "Where to start (default: the current page)." },
      values: { type: "object", description: 'Everything it may type, by what the field is for: {"full name": "Ada Lovelace"}.', additionalProperties: true },
      secrets: { type: "object", description: 'Like values, but names of environment variables; Jev never sees the text: {"password": "SITE_PASSWORD"}.', additionalProperties: { type: "string" } },
      report: { type: "string", description: 'What to answer from the last page, as with page_ask: "What is the order number?"' },
      verify: {
        type: "array",
        description: "Checks made in code before the goal counts as done.",
        items: {
          type: "object",
          properties: {
            type: { type: "string", enum: ["url_contains", "title_contains", "text_contains", "text_gone", "selector_exists"] },
            text: { type: "string" },
            selector: { type: "string" },
          },
          required: ["type"],
          additionalProperties: false,
        },
      },
      max_steps: { type: "integer", description: "Default 25." },
      max_ms: { type: "integer", description: "Default 180000." },
      tab: S.tab,
      session: S.session,
    },
    ["goal"],
    async args => {
      const { session, notes } = await manager.resolve(args.session);
      const result = await runBrowserGoal(session, args);
      notes.push(...session.drainNotices());
      return withNotes(json(result), notes);
    }
  );

  simple(
    "page_text",
    "Visible text of the page, or of one element.",
    { ask: S.ask, tab: S.tab, ref: S.ref, selector: S.selector, max_chars: { type: "integer", description: "Default 50000." } },
    [],
    "page.text",
    {
      render: r => text(`${r.title ?? ""}\n${r.url}\n\n${r.text}${r.truncated ? `\n\n[truncated: ${r.truncated} characters in total]` : ""}`),
    }
  );

  simple(
    "page_html",
    "HTML source (live DOM) of the page or of one element.",
    { tab: S.tab, ref: S.ref, selector: S.selector, inner: { type: "boolean", description: "innerHTML instead of outerHTML." }, max_chars: { type: "integer", description: "Default 100000." } },
    [],
    "page.html",
    { render: r => text(`${r.html}${r.truncated ? `\n\n[truncated: ${r.truncated} characters in total]` : ""}`) }
  );

  simple(
    "page_query",
    "Find elements by CSS selector. Returns a ref, tag, text and key attributes for each match.",
    {
      selector: { type: "string" },
      tab: S.tab,
      scope: S.scope,
      limit: { type: "integer", description: "Default 50." },
      attributes: { type: "array", items: { type: "string" }, description: "Attributes to report (default id, class, name, type, href, src, value, placeholder)." },
    },
    ["selector"],
    "page.query"
  );

  simple(
    "page_eval",
    "Run JavaScript in the page and get its result as JSON. For what page_ask cannot do: computing, calling the site's API, changing things. " +
      "`code` is an expression or the body of an async function (return, await). ref/selector give it `element`.",
    {
      code: { type: "string" },
      ask: S.ask,
      tab: S.tab,
      ref: S.ref,
      selector: S.selector,
      world: { type: "string", enum: ["page", "isolated"], description: "page (default) shares the page's variables." },
      args: { description: "Available to the code as `args`." },
      frame: { type: "integer", description: "From page_frames." },
      timeout: S.timeout,
    },
    ["code"],
    "page.eval",
    { render: r => json(r.undefined ? "undefined" : r.value) }
  );

  simple("page_frames", "List the frames (iframes) of a tab with their ids, URLs and process ids.", { tab: S.tab }, [], "page.frames");

  def(
    "screenshot",
    "Picture of the page, all of it (full_page) or one element.",
    {
      tab: S.tab,
      ...ELEMENT,
      full_page: { type: "boolean" },
      scope: S.scope,
      format: { type: "string", enum: ["png", "jpeg"] },
      quality: { type: "number", description: "JPEG, 0-1." },
      scale: { type: "number" },
      max_width: { type: "integer", description: "Shrink to this width; saves tokens." },
      path: { type: "string", description: "Save to this file instead of returning the picture." },
      session: S.session,
    },
    [],
    async args => {
      const { session, notes } = await manager.resolve(args.session);
      const params = pick(args, ["tab", "full_page", "format", "quality", "scale", "max_width"]);
      const file = args.path ? path.resolve(args.path) : null;
      if (file) {
        params.path = file;
      }
      if (args.scope === "ui") {
        params.target = "ui";
      } else if (args.ref || args.selector || args.element_text) {
        const rect = await session.call("page.rect", pick(args, ["tab", "ref", "selector", "element_text"]));
        params.clip = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
        params.frame = rect.frame;
      }
      const shot = await session.call("tabs.screenshot", params, { timeout: 90000 });
      const meta = { tab: shot.tab, width: shot.width, height: shot.height, scale: shot.scale, area: shot.area };
      notes.push(...session.drainNotices());
      if (file) {
        let bytes = shot.bytes;
        if (!shot.saved && shot.data) {
          // Compatibility with an agent runtime that writes files on the launcher side.
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, Buffer.from(shot.data, "base64"));
          bytes = fs.statSync(file).size;
        }
        return withNotes(json({ saved: file, bytes, ...meta }), notes);
      }
      return withNotes([{ type: "image", data: shot.data, mimeType: shot.mimeType }, { type: "text", text: JSON.stringify(meta) }], notes);
    }
  );

  simple(
    "wait_for",
    "Wait until something is true. Without a condition: until the page has loaded and stopped changing. Rarely needed: navigate, click and page_ask wait by themselves, and page_ask has a wait of its own.",
    {
      tab: S.tab,
      selector: S.selector,
      state: { type: "string", enum: ["visible", "hidden", "attached", "detached"], description: "Of selector (default visible)." },
      text: { type: "string", description: "Text that appears." },
      text_gone: { type: "string", description: "Text that disappears." },
      url: { type: "string", description: "Part of the tab's URL." },
      script: { type: "string", description: "JavaScript expression that becomes truthy." },
      network_idle_ms: { type: "integer", description: "No requests for this long." },
      ms: { type: "integer", description: "Fixed delay; a condition is faster and safer." },
      timeout: { type: "integer", description: "Default 15000." },
    },
    [],
    "page.wait",
    { timeout: 15000 }
  );

  simple(
    "save_pdf",
    "Print the page to a PDF file using Firefox's print pipeline.",
    {
      path: { type: "string", description: "Absolute path of the PDF to write." },
      tab: S.tab,
      landscape: { type: "boolean" },
      background: { type: "boolean", description: "Print background colours and images (default true)." },
      scale: { type: "number" },
    },
    ["path"],
    "tabs.pdf",
    { timeout: 120000 }
  );

  // ================================================================== input
  simple(
    "click",
    "Click an element or a point, and wait for the page or data it brings. The user's mouse and keyboard are not touched.",
    {
      ...ELEMENT,
      tab: S.tab,
      scope: S.scope,
      button: { type: "string", enum: ["left", "middle", "right"] },
      double: { type: "boolean" },
      modifiers: { type: "array", items: { type: "string", enum: ["Control", "Shift", "Alt", "Meta"] } },
      x: { type: "number", description: "Point in the viewport, instead of an element." },
      y: { type: "number" },
      force: { type: "boolean", description: "Even if something covers it." },
    },
    [],
    "page.click",
    { render: r => text(renderInteraction(r)) }
  );

  simple("hover", "Move the pointer over an element (triggers hover menus and tooltips).", { ...ELEMENT, tab: S.tab, scope: S.scope }, [], "page.hover");

  simple(
    "type_text",
    "Type text key by key into an element, or into whatever has the focus, so that autocomplete and rich editors react. fill is faster.",
    {
      text: { type: "string", description: "Text to type. \\n presses Enter, \\t presses Tab." },
      ...ELEMENT,
      tab: S.tab,
      scope: S.scope,
      clear: { type: "boolean", description: "Empty the field first." },
      submit: { type: "boolean", description: "Press Enter afterwards." },
    },
    ["text"],
    "page.type"
  );

  simple(
    "press_key",
    "Press a key or combination: Enter, Escape, ArrowDown, Control+A. With scope ui it goes to the browser itself (Control+T, F12).",
    {
      key: { type: "string" },
      keys: { type: "array", items: { type: "string" }, description: "Several, one after another." },
      ...ELEMENT,
      tab: S.tab,
      scope: S.scope,
    },
    [],
    "page.key"
  );

  simple(
    "fill",
    "Set a form field: text, a checkbox or radio (true/false), a select (value or label).",
    { value: { type: "string" }, ...ELEMENT, tab: S.tab, scope: S.scope },
    ["value"],
    "page.fill"
  );

  simple(
    "select_option",
    "Choose option(s) in a <select> by value, label or index.",
    {
      ...ELEMENT,
      values: { type: "array", items: { type: "string" }, description: "Option values (or labels) to select." },
      labels: { type: "array", items: { type: "string" } },
      indexes: { type: "array", items: { type: "integer" } },
      tab: S.tab,
    },
    [],
    "page.select"
  );

  simple(
    "scroll",
    "Scroll the page or a scrollable element: by pixels (dx, dy), to top/bottom, or an element into view (give only the element).",
    {
      dy: { type: "number", description: "Pixels down (negative = up)." },
      dx: { type: "number" },
      to: { type: "string", enum: ["top", "bottom", "view"] },
      ...ELEMENT,
      tab: S.tab,
    },
    [],
    "page.scroll"
  );

  simple(
    "drag",
    "Drag from one element/point to another with the mouse held down.",
    {
      from: { type: "object", description: "{ref} | {selector} | {x, y}", additionalProperties: true },
      to: { type: "object", description: "{ref} | {selector} | {x, y}", additionalProperties: true },
      steps: { type: "integer", description: "Intermediate mouse moves (default 8)." },
      tab: S.tab,
    },
    ["from", "to"],
    "page.drag"
  );

  simple(
    "upload_file",
    "Attach local files to a file input (<input type=file>) directly; no file dialog is shown.",
    { paths: { type: "array", items: { type: "string" }, description: "Absolute file paths." }, ...ELEMENT, tab: S.tab },
    ["paths"],
    "page.upload"
  );

  def(
    "dialog_handle",
    "Answer a modal dialog (alert, confirm, prompt, beforeunload, HTTP authentication). Without arguments other than accept it lists and answers the first open dialog. Use list: true to only look.",
    {
      accept: { type: "boolean", description: "OK/Leave (true, default) or Cancel/Stay (false)." },
      text: { type: "string", description: "Text for a prompt()." },
      username: { type: "string", description: "For HTTP authentication dialogs." },
      password: { type: "string" },
      list: { type: "boolean", description: "Only list open dialogs." },
      tab: S.tab,
      session: S.session,
    },
    [],
    async args => {
      if (args.list) {
        const { result, notes } = await agent(args, "dialogs.list", pick(args, ["tab"]));
        return withNotes(json(result.length ? result : "No modal dialog is open."), notes);
      }
      const { result, session } = await agent(args, "dialogs.handle", pick(args, ["tab", "accept", "text", "username", "password"]));
      session.drainNotices();
      return json(result);
    }
  );

  // ================================================================ network
  simple(
    "network_list",
    "List HTTP requests the browser made (always recorded). Filter by tab, URL substring or /regex/, method, status (200, 404, 4xx, 5xx), type (document, script, stylesheet, image, xhr, fetch, font, websocket, ...). Use network_get for headers and bodies.",
    {
      ask: S.ask,
      tab: S.tab,
      url: { type: "string", description: "Substring, or /regex/flags." },
      method: { type: "string" },
      status: { type: "string", description: "Exact code or class like 4xx." },
      type: { type: "string" },
      since: { type: "integer", description: "Only requests with id greater than this." },
      only_failed: { type: "boolean", description: "Only network errors and HTTP >= 400." },
      limit: { type: "integer", description: "Default 50 (most recent)." },
    },
    [],
    "net.list"
  );

  def(
    "network_get",
    "Full details of one logged request: request and response headers as observed by Firefox, and bodies (text, or base64 for binary).",
    {
      id: { type: "integer", description: "Request id from network_list." },
      ask: S.ask,
      body: { type: "string", enum: ["both", "request", "response", "none"], description: "Which bodies to include (default both)." },
      max_body: { type: "integer", description: "Maximum body characters to return (default 20000)." },
      raw: { type: "boolean", description: "Return the exchange as raw HTTP text instead of structured JSON." },
      save_to: { type: "string", description: "Write the complete response body to this file." },
      session: S.session,
    },
    ["id"],
    async args => {
      if (args.save_to) {
        const file = path.resolve(args.save_to);
        const { result, notes } = await agent(args, "net.get", { id: args.id, save_to: file });
        return withNotes(json(result), notes);
      }
      if (args.raw) {
        const { result, notes } = await agent(args, "net.raw", pick(args, ["id", "max_body"]));
        return withNotes(text(`${result.request ?? ""}\n\n--- response ---\n${result.response ?? ""}`), notes);
      }
      const { result, notes } = await agent(args, "net.get", pick(args, ["id", "body", "max_body"]));
      return withNotes(json(result), notes);
    }
  );

  simple(
    "network_capture",
    "Store traffic in a folder: each finished request is written as NNNNNN.request and NNNNNN.response (HTTP-style messages, bodies decoded) with a line in index.jsonl. " +
      "Call with dir to start (appends if the folder already has a capture), stop: true to stop, or no arguments for status.",
    {
      dir: { type: "string", description: "Absolute folder path (created if missing)." },
      stop: { type: "boolean" },
      bodies: { type: "boolean", description: "Include response bodies (default true)." },
      tab: { type: "integer", description: "Only capture this tab." },
      url_filter: { type: "string", description: "Only capture URLs containing this (or /regex/)." },
      include_existing: { type: "boolean", description: "Also write the requests already in the log." },
    },
    [],
    "net.capture"
  );

  def(
    "network_proxy",
    "Send traffic through an upstream proxy such as Burp Suite, mitmproxy or ZAP (http://127.0.0.1:8080), or a SOCKS tunnel. Applies immediately, for this session only; the profile's own proxy settings are not changed. " +
      "For HTTPS interception import the proxy's CA (trust_ca: \"burp\" fetches Burp's CA from the proxy and trusts it, or a path to a PEM/DER file) before browsing HTTPS. Call with clear: true to go direct again, or no arguments for status.",
    {
      url: { type: "string", description: "http://host:port, https://host:port, socks5://host:port or socks4://host:port. May include user:pass@." },
      scope: { description: 'What to proxy: "tabs" (page traffic, default), "all" (also Firefox\'s own background requests) or a tab id.' },
      bypass: { type: "array", items: { type: "string" }, description: "Hosts (and their subdomains) that stay direct." },
      trust_ca: { type: "string", description: '"burp" (or "auto") to download the CA from http://<proxy>/cert, or a path to a CA certificate file. Stored in the session\'s profile.' },
      clear: { type: "boolean", description: "Remove the proxy." },
      session: S.session,
    },
    [],
    async args => {
      const { session, notes } = await manager.resolve(args.session);
      const status = await session.call("net.proxy", pick(args, ["url", "scope", "bypass", "clear"]));
      const out = { ...status };
      if (args.trust_ca) {
        let params;
        if (/^(burp|auto)$/i.test(args.trust_ca)) {
          const proxyUrl = args.url ?? status.proxy;
          if (!proxyUrl) {
            throw new UserError("trust_ca burp needs a proxy URL.");
          }
          const u = new URL(proxyUrl.replace(/^[a-z0-9]+:\/\//i, "http://"));
          let der;
          try {
            der = await fetchBuffer(`http://${u.host}/cert`);
          } catch (e) {
            throw new UserError(`Could not download the CA certificate from http://${u.host}/cert (${e.message}). Is the proxy running? Otherwise export its CA and pass the file path.`);
          }
          params = { der_base64: der.toString("base64") };
        } else {
          params = { path: path.resolve(args.trust_ca) };
        }
        out.trustedCA = await session.call("net.trust_ca", params);
      }
      return withNotes(json(out), [...notes, ...session.drainNotices()]);
    }
  );

  simple(
    "network_rules",
    "Modify outgoing requests: block URL patterns, set/remove request headers, override the User-Agent. Each argument replaces that part of the rule set; clear: true removes all rules. No arguments: show current rules.",
    {
      block: { type: "array", items: { type: "string" }, description: 'URL patterns to block: globs like "*://*.doubleclick.net/*" or /regex/.' },
      headers: { type: "object", description: 'Request headers to set on every request, e.g. {"X-Pentest": "1"}. A null value removes the header.', additionalProperties: true },
      user_agent: { type: "string", description: "User-Agent override (empty string to restore)." },
      clear: { type: "boolean" },
    },
    [],
    "net.rules"
  );

  simple(
    "network_request",
    "Send a hand-built HTTP request through the browser's network stack (a repeater): the profile's cookies, TLS session, proxy and capture apply, and there are no CORS or forbidden-header limits. Returns status, headers and body.",
    {
      ask: S.ask,
      url: { type: "string" },
      method: { type: "string", description: "Default GET." },
      headers: { type: "object", additionalProperties: true },
      body: { description: "Request body: a string, or a JSON value (sent as application/json)." },
      body_base64: { type: "string", description: "Binary body, base64." },
      tab: { type: "integer", description: "Use this tab's cookie jar (container / private browsing)." },
      follow_redirects: { type: "boolean", description: "Default true." },
      anonymous: { type: "boolean", description: "Do not send cookies or stored credentials." },
      max_body: { type: "integer", description: "Maximum response body characters to return (default 20000)." },
      timeout: S.timeout,
    },
    ["url"],
    "net.request"
  );

  simple(
    "network_export_har",
    "Export logged requests (optionally filtered like network_list) to a HAR 1.2 file with bodies, loadable in DevTools, Burp, ZAP, Charles.",
    {
      path: { type: "string", description: "Absolute path of the .har file." },
      tab: S.tab,
      url: { type: "string" },
      method: { type: "string" },
      status: { type: "string" },
      type: { type: "string" },
      since: { type: "integer" },
    },
    ["path"],
    "net.har"
  );

  def(
    "network_control",
    "Network log housekeeping: status of capture/proxy/rules, clear the log, or change what is recorded (include Firefox's own background requests, per-body size limit).",
    {
      clear: { type: "boolean", description: "Drop finished requests from the log." },
      tab: { type: "integer", description: "With clear: only this tab's requests." },
      include_background: { type: "boolean", description: "Also record requests not tied to a tab (updates, telemetry, extensions)." },
      body_limit: { type: "integer", description: "Bytes of each body to keep (default 5 MB)." },
      max_entries: { type: "integer", description: "Requests kept in memory (default 3000)." },
      session: S.session,
    },
    [],
    async args => {
      const { session, notes } = await manager.resolve(args.session);
      const out = {};
      if (args.clear) {
        out.cleared = await session.call("net.clear", pick(args, ["tab"]));
      }
      const cfg = pick(args, ["include_background", "body_limit", "max_entries"]);
      out.status = Object.keys(cfg).length ? await session.call("net.configure", cfg) : await session.call("net.status", {});
      return withNotes(json(out), notes);
    }
  );

  // =============================================================== devtools
  simple(
    "console_messages",
    "Console output of a tab: console.log/warn/error calls and JavaScript, CSS, network and security errors reported by Firefox. Use since (last id you saw) to poll.",
    {
      ask: S.ask,
      tab: S.tab,
      level: { type: "string", description: "error, warn, info, log or debug." },
      search: { type: "string", description: "Only messages containing this text." },
      since: { type: "integer" },
      limit: { type: "integer", description: "Default 100 (most recent)." },
      include_browser: { type: "boolean", description: "When no tab is given: also messages from the browser itself." },
      clear: { type: "boolean", description: "Remove the returned messages from the log." },
    },
    [],
    "dev.console"
  );

  simple(
    "cookies",
    "Read or change cookies. op list (default): cookies for the tab's site, a url or a domain (all: true for every cookie). op set: create/replace a cookie. op delete: remove by name. op clear: remove all for a domain (or all: true).",
    {
      op: { type: "string", enum: ["list", "set", "delete", "clear"] },
      tab: S.tab,
      url: { type: "string" },
      domain: { type: "string" },
      name: { type: "string" },
      value: { type: "string" },
      path: { type: "string" },
      secure: { type: "boolean" },
      httpOnly: { type: "boolean" },
      sameSite: { type: "string", enum: ["none", "lax", "strict"] },
      expires: { description: "Expiry as ISO date or seconds since epoch. Omit for a session cookie." },
      host_only: { type: "boolean", description: "set: false makes it a domain cookie (.example.com)." },
      container: { type: "integer" },
      private: { type: "boolean" },
      all: { type: "boolean" },
      limit: { type: "integer" },
    },
    [],
    "dev.cookies"
  );

  def(
    "storage",
    "Inspect or edit a page's web storage. type local/session: op get (all keys or one key), set, remove, clear. type indexeddb / cache: lists databases and object stores, or Cache API caches and their entries.",
    {
      type: { type: "string", enum: ["local", "session", "indexeddb", "cache"] },
      op: { type: "string", enum: ["get", "set", "remove", "clear"] },
      key: { type: "string" },
      value: { type: "string" },
      tab: S.tab,
      frame: { type: "integer", description: "Frame id (from page_frames) for a third-party iframe's storage." },
      session: S.session,
    },
    [],
    async args => {
      const type = args.type ?? "local";
      if (type === "indexeddb" || type === "cache") {
        const code =
          type === "indexeddb"
            ? `const dbs = await indexedDB.databases(); const out = [];
               for (const d of dbs) {
                 const info = { name: d.name, version: d.version, stores: [] };
                 try {
                   const db = await new Promise((res, rej) => { const r = indexedDB.open(d.name); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); r.onblocked = () => rej(new Error("blocked")); });
                   for (const name of db.objectStoreNames) {
                     const count = await new Promise(res => { try { const r = db.transaction(name).objectStore(name).count(); r.onsuccess = () => res(r.result); r.onerror = () => res(null); } catch (e) { res(null); } });
                     info.stores.push({ name, count });
                   }
                   db.close();
                 } catch (e) { info.error = String(e); }
                 out.push(info);
               }
               return { origin: location.origin, databases: out };`
            : `const names = await caches.keys(); const out = [];
               for (const n of names) { const c = await caches.open(n); const keys = await c.keys(); out.push({ name: n, entries: keys.length, urls: keys.slice(0, 50).map(r => r.url) }); }
               return { origin: location.origin, caches: out };`;
        const { result, notes } = await agent(args, "page.eval", { code, world: "isolated", ...pick(args, ["tab", "frame"]) });
        return withNotes(json(result.value), notes);
      }
      const { result, notes } = await agent(args, "page.storage", { type, ...pick(args, ["op", "key", "value", "tab", "frame"]) });
      return withNotes(json(result), notes);
    }
  );

  def(
    "memory",
    "Memory tools. what processes (default): memory and CPU of every Firefox process with the tabs it hosts. what heap: heap census of a tab's page (object classes, strings, scripts, DOM nodes by bytes), like the DevTools Memory panel.",
    {
      what: { type: "string", enum: ["processes", "heap"] },
      tab: S.tab,
      target: { type: "string", enum: ["page", "process", "browser"], description: "heap: the page's globals (default), its whole content process, or the browser's main process." },
      top: { type: "integer", description: "heap: number of object classes to list (default 25)." },
      keep_file: { type: "boolean", description: "heap: keep the .fxsnapshot file and return its path." },
      session: S.session,
    },
    [],
    async args => {
      const { result, notes } =
        args.what === "heap"
          ? await agent(args, "dev.heap", pick(args, ["tab", "target", "top", "keep_file"]), { timeout: 180000 })
          : await agent(args, "dev.memory", {});
      return withNotes(json(result), notes);
    }
  );

  simple(
    "devtools_open",
    "Open (or close) Firefox's real DevTools toolbox on a tab, e.g. so a person watching a visible session can use the Inspector or Network panel. The data itself is available through the network_*, console_messages, cookies, storage and memory tools without opening it.",
    {
      panel: { type: "string", description: "inspector, console, debugger, network, storage, memory, performance, style, accessibility, application." },
      action: { type: "string", enum: ["open", "close"] },
      host: { type: "string", enum: ["bottom", "right", "left", "window"], description: "Where to dock the toolbox." },
      tab: S.tab,
    },
    [],
    "dev.toolbox",
    { timeout: 60000 }
  );

  simple(
    "profiler",
    "Firefox performance profiler. action start begins recording; action stop with path saves the profile (JSON, viewable at profiler.firefox.com); status tells whether it is recording.",
    {
      action: { type: "string", enum: ["start", "stop", "status"] },
      path: { type: "string", description: "stop: absolute path for the profile file." },
      interval: { type: "number", description: "start: sampling interval in ms (default 1)." },
      features: { type: "array", items: { type: "string" } },
      threads: { type: "array", items: { type: "string" } },
    },
    [],
    "dev.profiler",
    { timeout: 120000 }
  );

  // ================================================================ browser
  simple(
    "prefs",
    "about:config. op get (name or list of names), set (name + value, or name as an object of several), reset (back to default), search (substring; modified_only for changed prefs). Values set here are saved in the profile like a user edit.",
    {
      op: { type: "string", enum: ["get", "set", "reset", "search"] },
      name: { description: "Preference name; for get an array of names is allowed; for set an object {name: value}." },
      value: { description: "set: boolean, integer or string matching the preference type." },
      query: { type: "string", description: "search: substring of the name." },
      modified_only: { type: "boolean" },
      limit: { type: "integer" },
    },
    [],
    "browser.prefs"
  );

  simple(
    "addons",
    "Extensions and themes. op list; install (amo: addons.mozilla.org slug such as \"ublock-origin\", url: direct .xpi link, or path: .xpi file / unpacked folder; temporary: true for unsigned development builds); uninstall, enable, disable, reload (by id).",
    {
      op: { type: "string", enum: ["list", "install", "uninstall", "enable", "disable", "reload"] },
      id: { type: "string", description: "Add-on id, e.g. uBlock0@raymondhill.net." },
      amo: { type: "string" },
      url: { type: "string" },
      path: { type: "string" },
      temporary: { type: "boolean" },
      private_browsing: { type: "boolean", description: "install: allow the extension in private windows." },
      type: { type: "string", description: "list: extension, theme, dictionary or locale." },
      include_builtin: { type: "boolean" },
    },
    [],
    "browser.addons",
    { timeout: 120000 }
  );

  simple(
    "chrome_eval",
    "Run JavaScript with full browser privileges inside Firefox's main process, in the scope of a browser window: window, document (the browser UI), gBrowser, Services, Cc, Ci, Cu, ChromeUtils, IOUtils, PathUtils, plus tab and browser for the current tab. " +
      "`code` is an expression or async function body. This reaches every internal API, for anything the dedicated tools do not cover. It can change or break the browser and read everything in the profile; use deliberately.",
    {
      code: { type: "string" },
      tab: S.tab,
      window: { type: "integer" },
      timeout: S.timeout,
    },
    ["code"],
    "browser.eval",
    { render: r => json(r.type === "undefined" ? "undefined" : r.value) }
  );

  simple(
    "browser_command",
    "Run one of Firefox's own menu/shortcut commands by id (op run), e.g. View:PageSource, Browser:AddBookmarkAs, cmd_print, View:FullScreen, Tools:Sanitize, History:UndoCloseTab. op list (with query) shows the ids available.",
    {
      op: { type: "string", enum: ["run", "list"] },
      id: { type: "string" },
      query: { type: "string" },
      window: { type: "integer" },
    },
    [],
    "browser.command"
  );

  simple(
    "history",
    "Search browsing history (most recent first), or remove a URL from it (op remove).",
    { query: { type: "string" }, limit: { type: "integer" }, op: { type: "string", enum: ["search", "remove"] }, url: { type: "string" } },
    [],
    "browser.history"
  );

  simple(
    "bookmarks",
    "Bookmarks: op search (default), add (url, title, folder toolbar|menu|unfiled), remove (guid or url).",
    {
      op: { type: "string", enum: ["search", "add", "remove"] },
      query: { type: "string" },
      url: { type: "string" },
      title: { type: "string" },
      folder: { type: "string" },
      guid: { type: "string" },
      limit: { type: "integer" },
    },
    [],
    "browser.bookmarks"
  );

  simple(
    "downloads",
    "Download files in the background, several at once, with the browser's cookies; the user sees nothing of it. " +
      "Use this instead of clicking whenever you have the addresses. op start: url and path for one file, or files for many. " +
      "op wait: until yours are finished, and which failed; also for files a page downloaded after a click. op list (default): recent downloads and their state. op cancel, op clear (forget the finished ones).",
    {
      op: { type: "string", enum: ["list", "start", "wait", "cancel", "clear"] },
      url: { type: "string" },
      path: { type: "string", description: "start: absolute destination file." },
      files: {
        type: "array",
        description: "start: many at once; returns immediately.",
        items: { type: "object", properties: { url: { type: "string" }, path: { type: "string" } }, required: ["url", "path"] },
      },
      id: { type: "integer", description: "wait, cancel: only this one (default: all of yours)." },
      wait: { type: "boolean", description: "start: wait until finished (default: true for one file, false for files)." },
      limit: { type: "integer" },
      timeout: S.timeout,
    },
    [],
    "browser.downloads",
    { timeout: 120000 }
  );

  simple(
    "permissions",
    "Site permissions (the padlock panel): op list, set (type such as geo, camera, microphone, desktop-notification, popup, autoplay-media, cookie; value allow|deny|prompt), remove. origin defaults to the current tab's site.",
    {
      op: { type: "string", enum: ["list", "set", "remove"] },
      origin: { type: "string", description: "e.g. https://example.com" },
      type: { type: "string" },
      value: { type: "string", enum: ["allow", "deny", "prompt"] },
      tab: S.tab,
    },
    [],
    "browser.permissions"
  );

  simple(
    "clear_data",
    'Clear browsing data like the "Clear recent history" dialog. types: cookies, cache, storage, history, downloads, permissions, auth, hsts, cert_exceptions, site_settings, all. Limit it to one host or to the last N minutes.',
    {
      types: { type: "array", items: { type: "string" } },
      host: { type: "string" },
      since_minutes: { type: "integer" },
    },
    ["types"],
    "browser.clear_data",
    { timeout: 120000 }
  );

  simple(
    "containers",
    "Container tabs (separate cookie jars): op list, create (name, color, icon), remove (id). Open a tab in one with tab_open container.",
    {
      op: { type: "string", enum: ["list", "create", "remove"] },
      name: { type: "string" },
      color: { type: "string", description: "blue, turquoise, green, yellow, orange, red, pink, purple." },
      icon: { type: "string", description: "fingerprint, briefcase, dollar, cart, circle, gift, vacation, food, fruit, pet, tree, chill, fence." },
      id: { type: "integer" },
    },
    [],
    "browser.containers"
  );

  def("browser_info", "Facts about the running browser: Firefox version, profile folder, user agent, locale, window/tab counts, focus-guard state.", { session: S.session }, [], async args => {
    const { session, notes } = await manager.resolve(args.session);
    const [info, agentInfo] = await Promise.all([session.call("browser.info", {}), session.call("agent.info", {})]);
    return withNotes(json({ session: session.id, ...info, mode: session.describe().mode, focusGuard: agentInfo.focusGuard, profileMode: session.profile.mode, log: session.logPath }), notes);
  });

  def(
    "lab_login",
    "Keep a lab/CTF instance session alive: signs in to an authorised target's login page in the browser so the session cookie persists for later requests. Use it after the instance rotates. It only talks to the given origin; it never leaves that site.",
    {
      origin: { type: "string", description: "Base origin, e.g. https://host.ctfbox.net" },
      email: { type: "string" },
      password: { type: "string" },
      signup: { type: "boolean", description: "Create the account first if the sign-in fails with an unknown account." },
    },
    ["origin", "email", "password"],
    async (args, ctx) => {
      const origin = String(args.origin).replace(/\/+$/, "");
      if (!/^https?:\/\//i.test(origin)) throw new UserError("origin must be an http(s) URL");
      const s = ctx.session;
      const snap = async () => s.call("page.snapshot", { interactive_only: true });
      const field = (sn, label) => (sn.elements ?? []).find(e => e.label === label) ?? (sn.elements ?? []).find(e => String(e.label).toLowerCase().includes(label.toLowerCase()));
      const button = (sn, label) => (sn.elements ?? []).find(e => e.role === "button" && String(e.label).toLowerCase().includes(label.toLowerCase()));
      const submit = async (path, values, submitLabel) => {
        await s.call("tab.open", { url: origin + path });
        await s.call("page.wait", { timeout: 10000 });
        for (const [label, value] of values) {
          const el = field(await snap(), label);
          if (!el) throw new UserError(`no ${label} field on ${path}`);
          await s.call("fill", { ref: el.ref, value });
        }
        const btn = button(await snap(), submitLabel);
        if (!btn) throw new UserError(`no ${submitLabel} button on ${path}`);
        await s.call("click", { ref: btn.ref });
        await s.call("page.wait", { timeout: 8000 });
        const text = await s.call("page.text", {});
        return typeof text === "string" ? text : (text?.text ?? JSON.stringify(text));
      };
      let text = await submit("/login", [["Email", args.email], ["Password", args.password]], "Sign in");
      let created = false;
      if (args.signup && !/\/app/.test(text) && /invalid|unknown|credentials/i.test(text)) {
        text = await submit("/signup", [["Name", String(args.email).split("@")[0]], ["Email", args.email], ["Password", args.password]], "Create account");
        created = true;
        if (!/\/app/.test(text)) text = await submit("/login", [["Email", args.email], ["Password", args.password]], "Sign in");
      }
      const url = await s.call("tab.list", {});
      return json({ ok: /\/app/.test(JSON.stringify(url)) || !/invalid|error|taken/i.test(text), created, tail: text.slice(-200).trim() });
    },
  );

  return tools;
}
