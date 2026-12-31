// End-to-end tests: a real headless Firefox on a throwaway profile, driven
// through the agent and through the MCP server, against a local test site.
//
//   node test/run.mjs            run everything
//   node test/run.mjs network    run only tests whose name contains "network"
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { SessionManager } from "../src/manager.mjs";
import { McpServer } from "../src/mcp.mjs";
import { buildTools } from "../src/tools.mjs";
import { configureLog, ROOT } from "../src/util.mjs";
import { startSite, startProxy, GZIP_TEXT } from "./server.mjs";

configureLog({ verbose: !!process.env.TEST_VERBOSE, sink: line => (process.env.TEST_VERBOSE ? process.stderr.write(line + "\n") : null) });

const filter = process.argv[2]?.toLowerCase();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "deepfox-test-"));
const site = await startSite();
const proxy = await startProxy();
const manager = new SessionManager({});
const results = [];
let session;
let call;

async function test(name, fn) {
  if (filter && !name.toLowerCase().includes(filter)) {
    return;
  }
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`ok    ${name} (${Date.now() - t0} ms)`);
  } catch (e) {
    results.push({ name, ok: false, error: e });
    console.log(`FAIL  ${name} (${Date.now() - t0} ms)\n      ${String(e.message).split("\n").join("\n      ")}`);
    if (process.env.TEST_VERBOSE && e.agentStack) {
      console.log(e.agentStack);
    }
  }
}

const go = (p, extra = {}) => call("tabs.navigate", { url: site.base + p, ...extra });
const evalPage = async (code, extra = {}) => (await call("page.eval", { code, ...extra })).value;
const refOf = (snapshot, pattern) => {
  const m = new RegExp(`\\[((?:f\\d+)?e\\d+)\\] ${pattern}`).exec(snapshot);
  assert.ok(m, `no element matching /${pattern}/ in snapshot:\n${snapshot}`);
  return m[1];
};

try {
  ({ session } = await manager.start({ profile_mode: "temp", visible: false }));
  call = (method, params, opts) => session.call(method, params, opts);

  // ------------------------------------------------------------ basics
  await test("session: agent reports a headless Firefox on the temp profile", async () => {
    const info = await call("agent.info");
    assert.equal(info.headless, true);
    assert.match(info.firefox, /^\d+\./);
    assert.ok(info.profile.includes("temp-"));
    assert.equal(info.tabs >= 1, true);
  });

  await test("navigate: loads a page and reports url and title", async () => {
    const r = await go("/");
    assert.equal(r.url, site.base + "/");
    assert.equal(r.title, "Home");
  });

  await test("navigate: follows redirects", async () => {
    const r = await go("/redirect");
    assert.equal(r.url, site.base + "/");
  });

  await test("navigate: reports Firefox's error page when nothing listens", async () => {
    const r = await call("tabs.navigate", { url: "http://127.0.0.1:9/" });
    assert.ok(r.errorPage, JSON.stringify(r));
    assert.match(r.errorPage.kind, /about:neterror/);
  });

  await test("navigate: wait none returns before the load finishes", async () => {
    const t0 = Date.now();
    const r = await go("/slow?ms=1500", { wait: "none" });
    assert.ok(Date.now() - t0 < 1200, "returned too late");
    assert.equal(r.loading, true);
    const w = await call("page.wait", { text: "finally", timeout: 8000 });
    assert.equal(w.satisfied, true);
  });

  // ---------------------------------------------------------- snapshot
  await test("snapshot: lists interactive elements with refs, headings, images, text", async () => {
    await go("/");
    const s = await call("page.snapshot");
    assert.match(s.snapshot, /heading\(1\) "Welcome"/);
    assert.match(s.snapshot, /text "Intro text here\."/);
    assert.match(s.snapshot, /\[e\d+\] link "Go to form" href="\/form"/);
    assert.match(s.snapshot, /img "logo"/);
  });

  await test("snapshot: describes form controls with their labels and state", async () => {
    await go("/form");
    const s = (await call("page.snapshot")).snapshot;
    assert.match(s, /\[e\d+\] textbox "Full name" value=""/);
    assert.match(s, /\[e\d+\] textbox "Email address" type=email value=""/);
    assert.match(s, /\[e\d+\] textbox "Password" type=password/);
    assert.match(s, /\[e\d+\] combobox .*value="Free" options=\["Free","Pro","Enterprise"\]/);
    assert.match(s, /\[e\d+\] checkbox "Accept terms"/);
    assert.match(s, /\[e\d+\] radio "Red"/);
    assert.match(s, /\[e\d+\] textbox .*editable/);
    assert.match(s, /\[e\d+\] button "Create account"/);
    assert.ok(!/editable[\s\S]*editable[\s\S]*editable/.test(s), "browser-internal editor nodes leaked into the snapshot");
  });

  await test("snapshot: interactive_only drops prose", async () => {
    await go("/");
    const s = (await call("page.snapshot", { interactive_only: true })).snapshot;
    assert.ok(!s.includes("Intro text"));
    assert.match(s, /link "Go to form"/);
  });

  await test("snapshot: reaches into closed shadow DOM", async () => {
    await go("/shadow");
    const s = (await call("page.snapshot")).snapshot;
    const ref = refOf(s, 'button "Shadow button"');
    await call("page.click", { ref });
    assert.equal(await evalPage("document.getElementById('out').textContent"), "shadow clicked");
  });

  await test("snapshot: inlines a cross-origin (out-of-process) iframe and its refs work", async () => {
    await go("/frames");
    const s = (await call("page.snapshot")).snapshot;
    assert.match(s, /\[e\d+\] iframe/);
    const ref = refOf(s, 'button "Inner button"');
    assert.match(ref, /^f\d+e\d+$/);
    const frames = await call("page.frames");
    assert.equal(frames.length, 2);
    assert.notEqual(frames[0].process, frames[1].process, "iframe should live in another process (Fission)");
    await call("page.click", { ref });
    const again = (await call("page.snapshot")).snapshot;
    assert.match(again, /button "inner clicked"/);
  });

  await test("snapshot and outline: nothing the user can see is missing", async () => {
    await go("/hidden");
    const snap = (await call("page.snapshot", {})).snapshot;
    const { parts } = await call("page.outline", {});
    const all = JSON.stringify(parts[0].items);
    for (const [what, where] of [["snapshot", snap], ["outline", all]]) {
      for (const word of ["inside contents", "far below", "import requests", "custom one", "custom two"]) {
        assert.ok(where.includes(word), `${word} missing in the ${what}`);
      }
      assert.ok(!where.includes("really hidden"), what);
    }
    assert.ok(all.includes("word199"), "long paragraphs are cut");
    assert.ok(parts[0].units.length > 5);
  });

  await test("navigate: ready before slow pictures, load waits for them", async () => {
    let t0 = Date.now();
    assert.equal((await go("/slowpicture")).title, "Slow picture");
    assert.ok(Date.now() - t0 < 1500, `ready took ${Date.now() - t0} ms`);
    t0 = Date.now();
    await go("/slowpicture", { wait: "load" });
    assert.ok(Date.now() - t0 >= 1900, `load took ${Date.now() - t0} ms`);
  });

  await test("click: waits for the data it asks for, and for where that leads", async () => {
    await go("/ajax");
    await call("page.click", { selector: "#more" });
    assert.equal(await evalPage("document.getElementById('list').textContent"), "more came");
    const r = await call("page.click", { selector: "#login" });
    assert.match(r.navigation?.url ?? "", /\/form$/);
  });

  await test("snapshot: stale refs are reported as such after navigation", async () => {
    await go("/");
    const s = (await call("page.snapshot")).snapshot;
    const ref = refOf(s, 'link "Go to form"');
    await go("/form");
    await assert.rejects(call("page.click", { ref }), /stale|snapshot/i);
  });

  // ------------------------------------------------------------- input
  await test("click: delivers trusted pointer events in the normal order", async () => {
    await go("/keys");
    await call("page.click", { selector: "#k" });
    const log = await evalPage("window.eventLog");
    const types = log.map(l => l.split(":")[0]);
    assert.deepEqual(types.filter(t => ["mousedown", "mouseup", "click"].includes(t)), ["mousedown", "mouseup", "click"]);
    assert.ok(log.every(l => l.endsWith(":true")), "every event must be trusted: " + log.join(" "));
    assert.ok(types.includes("focus"));
  });

  await test("click: a link click reports the navigation it caused", async () => {
    await go("/");
    const r = await call("page.click", { element_text: "Go to form" });
    assert.equal(r.navigation?.url, site.base + "/form");
    assert.equal(r.navigation?.title, "Form");
  });

  await test("click: scrolls an off-screen element into view first", async () => {
    await go("/long");
    await call("page.click", { selector: "#bottom" });
    assert.equal(await evalPage("document.getElementById('bottom').textContent"), "bottom clicked");
    assert.ok((await evalPage("scrollY")) > 1000);
  });

  await test("click: reports an overlay that intercepts the click; force bypasses it", async () => {
    await go("/cover");
    const r = await call("page.click", { selector: "#under" });
    assert.ok(r.obscuredBy, JSON.stringify(r));
    assert.equal(await evalPage("document.getElementById('under').textContent"), "Under");
    assert.equal(await evalPage("document.getElementById('overlay').dataset.hit"), "1");
    await call("page.click", { selector: "#under", force: true });
    assert.equal(await evalPage("document.getElementById('under').textContent"), "under clicked");
  });

  await test("click: double click", async () => {
    await go("/");
    await evalPage("document.querySelector('h1').ondblclick = () => document.title = 'dbl'; 1");
    await call("page.click", { selector: "h1", double: true });
    assert.equal(await evalPage("document.title"), "dbl");
  });

  await test("type_text: real key events per character, value ends up in the field", async () => {
    await go("/keys");
    const r = await call("page.type", { selector: "#k", text: "Ab1!" });
    assert.equal(r.value, "Ab1!");
    const log = await evalPage("window.eventLog");
    const forA = log.filter(l => /^(keydown|keypress|beforeinput|input|keyup):/.test(l)).slice(0, 5).map(l => l.split(":")[0]);
    assert.deepEqual(forA, ["keydown", "keypress", "beforeinput", "input", "keyup"]);
    assert.ok(log.includes("keydown:A:true"), log.join(" "));
    assert.ok(log.every(l => l.endsWith(":true")));
  });

  await test("type_text: clear replaces existing content; submit presses Enter", async () => {
    await go("/form");
    await call("page.type", { selector: "#name", text: "first" });
    await call("page.type", { selector: "#name", text: "Ada Lovelace", clear: true });
    assert.equal(await evalPage("document.getElementById('name').value"), "Ada Lovelace");
    const r = await call("page.type", { selector: "#name", text: "", submit: true });
    assert.ok(r.navigation?.url.endsWith("/echo"), JSON.stringify(r));
  });

  await test("type_text: the page sees a focused document (no OS focus needed)", async () => {
    await go("/keys");
    await call("page.click", { selector: "#k" });
    assert.equal(await evalPage("document.hasFocus()"), true);
    assert.equal(await evalPage("document.activeElement.id"), "k");
  });

  await test("press_key: shortcuts and named keys", async () => {
    await go("/form");
    await call("page.type", { selector: "#name", text: "hello world" });
    await call("page.key", { keys: ["Control+A", "Backspace"] });
    assert.equal(await evalPage("document.getElementById('name').value"), "");
    await call("page.type", { text: "x" });
    await call("page.key", { key: "Tab" });
    assert.equal(await evalPage("document.activeElement.name"), "email");
  });

  await test("fill, select_option, checkbox and form submission", async () => {
    await go("/form");
    const s = (await call("page.snapshot")).snapshot;
    await call("page.fill", { ref: refOf(s, 'textbox "Full name"'), value: "Grace Hopper" });
    await call("page.fill", { selector: "[name=email]", value: "grace@example.com" });
    await call("page.fill", { selector: "[name=pw]", value: "s3cret" });
    await call("page.fill", { selector: "[name=bio]", value: "line1\nline2" });
    await call("page.fill", { selector: "#rich", value: "rich text" });
    const sel = await call("page.select", { selector: "#plan", values: ["pro"] });
    assert.deepEqual(sel.selected, ["Pro"]);
    await call("page.click", { ref: refOf(s, 'checkbox "Accept terms"') });
    await call("page.click", { element_text: "Blue" });
    assert.equal(await evalPage("document.getElementById('rich').textContent"), "rich text");
    const r = await call("page.click", { ref: refOf(s, 'button "Create account"') });
    assert.ok(r.navigation?.url.endsWith("/echo"), JSON.stringify(r));
    // Firefox's JSON viewer replaces document.body; inspect what the local
    // server actually received rather than the viewer's UI text.
    const posted = site.requests.filter(r => r.url === "/echo" && r.method === "POST").at(-1);
    assert.ok(posted, "form did not reach the server");
    const form = new URLSearchParams(posted.body);
    assert.equal(form.get("name"), "Grace Hopper");
    assert.equal(form.get("email"), "grace@example.com");
    assert.equal(form.get("pw"), "s3cret");
    assert.equal(form.get("bio"), "line1\r\nline2");
    assert.equal(form.get("plan"), "pro");
    assert.equal(form.get("tos"), "yes");
    assert.equal(form.get("color"), "blue");
  });

  await test("select_option: unknown option names the available ones", async () => {
    await go("/form");
    await assert.rejects(call("page.select", { selector: "#plan", values: ["nope"] }), /free|Free/);
  });

  await test("hover and scroll", async () => {
    await go("/long");
    await evalPage("document.getElementById('bottom').onmouseover = e => e.target.dataset.h = '1'; 1");
    const s = await call("page.scroll", { to: "bottom" });
    assert.ok(s.y > 1000);
    await call("page.hover", { selector: "#bottom" });
    assert.equal(await evalPage("document.getElementById('bottom').dataset.h"), "1");
    const top = await call("page.scroll", { to: "top" });
    assert.equal(top.y, 0);
    const by = await call("page.scroll", { dy: 250 });
    assert.equal(by.y, 250);
  });

  await test("upload_file: attaches a local file without a picker", async () => {
    const file = path.join(tmp, "upload.txt");
    fs.writeFileSync(file, "hello upload");
    await go("/upload");
    const r = await call("page.upload", { selector: "#file", paths: [file] });
    assert.equal(r.files[0].name, "upload.txt");
    assert.equal(await evalPage("document.getElementById('out').textContent"), "upload.txt:12");
  });

  await test("file chooser opened by the page is cancelled and reported, not shown", async () => {
    await go("/upload");
    session.drainNotices();
    await call("page.click", { selector: "#file" });
    await new Promise(r => setTimeout(r, 400));
    const notices = session.drainNotices();
    assert.ok(notices.some(n => /file chooser/.test(n.event)), JSON.stringify(notices));
  });

  // ----------------------------------------------------------- dialogs
  await test("dialogs: alert blocks the click, dialog_handle releases it", async () => {
    await go("/dialogs");
    const r = await call("page.click", { selector: "#a" });
    assert.equal(r.blockedByDialog?.type, "alert", JSON.stringify(r));
    assert.equal(r.blockedByDialog.message, "hello alert");
    const list = await call("dialogs.list");
    assert.equal(list.length, 1);
    await call("dialogs.handle", { accept: true });
    await call("page.wait", { text: "alert done", timeout: 5000 });
  });

  await test("dialogs: confirm can be dismissed, prompt takes text", async () => {
    await go("/dialogs");
    await call("page.click", { selector: "#c" });
    await call("dialogs.handle", { accept: false });
    await call("page.wait", { text: "confirm:false", timeout: 5000 });
    const r = await call("page.click", { selector: "#p" });
    assert.equal(r.blockedByDialog?.type, "prompt");
    assert.equal(r.blockedByDialog.value, "anon");
    await call("dialogs.handle", { text: "Zoe" });
    await call("page.wait", { text: "prompt:Zoe", timeout: 5000 });
  });

  await test("dialogs: beforeunload prompt is surfaced by navigate", async () => {
    await go("/beforeunload");
    await call("page.type", { selector: "#x", text: "dirty" });
    const r = await go("/", { timeout: 6000 });
    assert.equal(r.blockedByDialog?.type, "beforeunload", JSON.stringify(r));
    await call("dialogs.handle", { accept: true });
    await call("page.wait", { url: site.base + "/", text: "Welcome", timeout: 8000 });
  });

  // -------------------------------------------------------------- eval
  await test("page_eval: expressions, statements, async, DOM nodes, errors", async () => {
    await go("/");
    assert.equal(await evalPage("1 + 1"), 2);
    assert.equal(await evalPage("const a = 2; return a * 21;"), 42);
    assert.equal(await evalPage("await new Promise(r => setTimeout(() => r('later'), 50))"), "later");
    assert.deepEqual(await evalPage("({ a: [1, { b: null }], d: new Date(0) })"), { a: [1, { b: null }], d: "1970-01-01T00:00:00.000Z" });
    assert.match(await evalPage("document.querySelector('h1')"), /^<h1>Welcome<\/h1>$/);
    assert.equal((await call("page.eval", { code: "undefined" })).undefined, true);
    await assert.rejects(call("page.eval", { code: "nope.nope" }), /ReferenceError/);
    assert.equal(await evalPage("element.textContent", { selector: "h1" }), "Welcome");
    assert.equal(await evalPage("args.x + 1", { args: { x: 4 } }), 5);
  });

  await test("page_eval: page world sees page variables, isolated world does not", async () => {
    await go("/keys");
    assert.equal(await evalPage("typeof window.eventLog"), "object");
    assert.equal(await evalPage("typeof window.eventLog", { world: "isolated" }), "undefined");
    assert.equal(await evalPage("document.title", { world: "isolated" }), "Keys");
  });

  await test("page_text, page_html, page_query", async () => {
    await go("/");
    const t = await call("page.text");
    assert.match(t.text, /Welcome/);
    const h = await call("page.html", { selector: "h1" });
    assert.equal(h.html, "<h1>Welcome</h1>");
    const q = await call("page.query", { selector: "a" });
    assert.equal(q.count, 2);
    assert.equal(q.elements[0].href, "/form");
    await call("page.click", { ref: q.elements[0].ref });
    assert.equal(await evalPage("location.pathname"), "/form");
  });

  // -------------------------------------------------------------- wait
  await test("wait_for: element appearing, text, url; timeout names the condition", async () => {
    await go("/spa");
    await call("page.click", { selector: "#load" });
    const w = await call("page.wait", { selector: "#late", timeout: 5000 });
    assert.equal(w.satisfied, true);
    await call("page.wait", { text: "Late content arrived" });
    const push = await call("page.click", { selector: "#push" });
    assert.equal(push.navigation?.navigated, "same-document", JSON.stringify(push));
    await call("page.wait", { url: "/spa/next" });
    await assert.rejects(call("page.wait", { selector: "#never", timeout: 700 }), /timed out.*#never/);
  });

  await test("wait_for: network idle", async () => {
    await go("/spa");
    await call("page.click", { selector: "#fetch" });
    await call("page.wait", { network_idle_ms: 300, timeout: 8000 });
    assert.equal(await evalPage("document.getElementById('res').textContent"), '{"hello":"world"}');
  });

  // -------------------------------------------------------- screenshot
  await test("screenshot: viewport, full page and element clip", async () => {
    await go("/long");
    const png = await call("tabs.screenshot", {});
    assert.equal(Buffer.from(png.data, "base64").subarray(1, 4).toString(), "PNG");
    assert.ok(png.width > 300 && png.height > 200);
    const full = await call("tabs.screenshot", { full_page: true, format: "jpeg" });
    assert.ok(full.height > 2500, `full page height ${full.height}`);
    assert.equal(full.mimeType, "image/jpeg");
    const rect = await call("page.rect", { selector: "#bottom" });
    const el = await call("tabs.screenshot", { clip: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, frame: rect.frame });
    assert.ok(Math.abs(el.width - Math.round(rect.width)) <= 1);
  });

  await test("screenshot: browser UI", async () => {
    const ui = await call("tabs.screenshot", { target: "ui" });
    assert.ok(ui.width > 500 && ui.height > 300);
  });

  // -------------------------------------------------------------- tabs
  await test("tabs: open, list, select, duplicate, move, close", async () => {
    const before = (await call("tabs.list")).length;
    const a = await call("tabs.open", { url: site.base + "/" });
    assert.equal(a.title, "Home");
    assert.equal(a.selected, true);
    const b = await call("tabs.open", { url: site.base + "/form", background: true });
    assert.equal(b.selected, false);
    assert.equal((await call("tabs.list")).length, before + 2);
    // Commands default to the tab opened last.
    assert.equal(await evalPage("document.title"), "Form");
    await call("tabs.select", { tab: a.id });
    assert.equal(await evalPage("document.title"), "Home");
    const dup = await call("tabs.action", { action: "duplicate", tab: a.id });
    await call("page.wait", { tab: dup.id, text: "Welcome", timeout: 8000 });
    await call("tabs.action", { action: "move", tab: dup.id, index: 0 });
    assert.equal((await call("tabs.list")).find(t => t.id === dup.id).index, 0);
    for (const id of [a.id, b.id, dup.id]) {
      await call("tabs.close", { tab: id });
    }
    assert.equal((await call("tabs.list")).length, before);
  });

  await test("tabs: back, forward, reload", async () => {
    await go("/");
    await go("/form");
    const back = await call("tabs.action", { action: "back" });
    assert.equal(back.url, site.base + "/");
    const fwd = await call("tabs.action", { action: "forward" });
    assert.equal(fwd.url, site.base + "/form");
    const n = site.requests.length;
    await call("tabs.action", { action: "reload", bypass_cache: true });
    assert.ok(site.requests.length > n);
  });

  await test("tabs: closing the last tab keeps the session alive", async () => {
    const tabs = await call("tabs.list");
    for (const t of tabs) {
      await call("tabs.close", { tab: t.id });
    }
    const left = await call("tabs.list");
    assert.equal(left.length, 1);
    await go("/");
  });

  await test("windows: one that never paints still finishes starting", async () => {
    await call("browser.eval", {
      code: `const topic = "browser-window-before-show"; const block = w => { Services.obs.removeObserver(block, topic); w.addEventListener("MozAfterPaint", e => e.stopImmediatePropagation(), true); }; Services.obs.addObserver(block, topic); true`,
    });
    const t0 = Date.now();
    const w = await call("windows.open", {});
    assert.ok(Date.now() - t0 >= 3500, "it was not held up, so this proves nothing");
    await call("windows.close", { window: w.id });
  });

  await test("windows: open a second window, list, resize, close", async () => {
    const w = await call("windows.open", { url: site.base + "/form" });
    const list = await call("windows.list");
    assert.equal(list.windows.length, 2);
    const sized = await call("windows.bounds", { window: w.id, width: 900, height: 700 });
    assert.equal(sized.bounds.width, 900);
    await call("windows.close", { window: w.id });
    assert.equal((await call("windows.list")).windows.length, 1);
    await assert.rejects(call("windows.close", {}), /last window/);
    await go("/");
  });

  // ----------------------------------------------------------- network
  await test("network: log records page requests with wire-level heads and bodies", async () => {
    await call("net.clear");
    await go("/spa");
    await call("page.click", { selector: "#fetch" });
    await call("page.wait", { network_idle_ms: 300 });
    const list = await call("net.list", { url: "/echo" });
    assert.equal(list.total, 1);
    const item = list.requests[0];
    assert.equal(item.method, "POST");
    assert.equal(item.status, 200);
    assert.equal(item.type, "fetch");
    const full = await call("net.get", { id: item.id });
    assert.equal(full.requestBody.text, '{"hello":"world"}');
    assert.ok(full.requestHeaders.some(([k, v]) => k.toLowerCase() === "x-from" && v === "page"));
    assert.equal(JSON.parse(full.responseBody.text).body, '{"hello":"world"}');
    const raw = await call("net.raw", { id: item.id });
    assert.match(raw.request, /^POST \/echo HTTP\/1\.1\r\nHost: 127\.0\.0\.1:\d+\r\n/);
    assert.match(raw.request, /\r\n\r\n\{"hello":"world"\}$/);
    assert.match(raw.response, /^HTTP\/1\.1 200 OK\r\n/);
    const doc = (await call("net.list", { type: "document" })).requests.at(-1);
    assert.ok(doc.url.endsWith("/spa"));
  });

  await test("network: compressed responses are stored decoded", async () => {
    await go("/gzip");
    const item = (await call("net.list", { url: "/gzip" })).requests.at(-1);
    const full = await call("net.get", { id: item.id, max_body: 100000 });
    assert.equal(full.responseBody.text, GZIP_TEXT);
    assert.ok(full.responseHeaders.some(([k, v]) => k.toLowerCase() === "content-encoding" && v === "gzip"));
  });

  await test("network: filters and failures", async () => {
    await call("net.clear");
    await go("/nothing-here");
    const failed = await call("net.list", { only_failed: true });
    assert.ok(failed.requests.some(r => r.status === 404 && r.url.endsWith("/nothing-here")));
    assert.equal((await call("net.list", { status: "4xx" })).total >= 1, true);
    assert.equal((await call("net.list", { method: "POST" })).total, 0);
    assert.equal((await call("net.list", { url: "/\\/nothing-\\w+$/" })).total, 1);
  });

  await test("network: capture writes raw request/response files and an index", async () => {
    const dir = path.join(tmp, "capture");
    const started = await call("net.capture", { dir });
    assert.equal(started.capturing, true);
    await go("/spa");
    await call("page.click", { selector: "#fetch" });
    await call("page.wait", { network_idle_ms: 300 });
    const stopped = await call("net.capture", { stop: true });
    assert.ok(stopped.written >= 2, JSON.stringify(stopped));
    const index = fs.readFileSync(path.join(dir, "index.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
    const post = index.find(e => e.method === "POST");
    assert.ok(post, "POST not captured");
    const req = fs.readFileSync(path.join(dir, post.request), "latin1");
    const res = fs.readFileSync(path.join(dir, post.response), "latin1");
    assert.match(req, /^POST \/echo HTTP\/1\.1\r\n/);
    assert.ok(req.endsWith('{"hello":"world"}'));
    assert.match(res, /^HTTP\/1\.1 200 OK\r\n/);
    assert.ok(res.includes('"hello'));
    // A second capture into the same folder continues the numbering.
    const again = await call("net.capture", { dir });
    assert.equal(again.startingAt, index.length + 1);
    await call("net.capture", { stop: true });
  });

  await test("network: HAR export", async () => {
    const file = path.join(tmp, "out.har");
    const r = await call("net.har", { path: file });
    const har = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(har.log.version, "1.2");
    assert.equal(har.log.entries.length, r.entries);
    assert.ok(har.log.entries.some(e => e.request.method === "POST" && e.request.postData?.text === '{"hello":"world"}'));
  });

  await test("network: rules add headers, override the user agent and block URLs", async () => {
    await call("net.rules", { headers: { "X-Pentest": "deepfox" }, user_agent: "DeepfoxTest/1.0", block: ["*/pixel.png"] });
    await go("/echo-page");
    const seen = JSON.parse(await evalPage("document.getElementById('out').textContent"));
    assert.equal(seen.headers["x-pentest"], "deepfox");
    assert.equal(seen.headers["user-agent"], "DeepfoxTest/1.0");
    const n = site.requests.filter(r => r.url === "/pixel.png").length;
    await go("/");
    await call("page.wait", { network_idle_ms: 200 });
    assert.equal(site.requests.filter(r => r.url === "/pixel.png").length, n, "blocked image was requested");
    const blocked = (await call("net.list", { url: "/pixel.png" })).requests.at(-1);
    assert.equal(blocked.blocked, "rule");
    await call("net.rules", { clear: true });
    await go("/echo-page");
    const after = JSON.parse(await evalPage("document.getElementById('out').textContent"));
    assert.equal(after.headers["x-pentest"], undefined);
    assert.match(after.headers["user-agent"], /Firefox/);
  });

  await test("network: crafted request uses the browser's cookies and any header", async () => {
    await go("/setcookie");
    const r = await call("net.request", {
      url: site.base + "/echo",
      method: "PUT",
      headers: { "X-Custom": "1", Referer: "https://spoofed.example/", "Content-Type": "text/plain" },
      body: "raw body",
    });
    assert.equal(r.status, 200);
    const echoed = JSON.parse(r.body.text);
    assert.equal(echoed.method, "PUT");
    assert.equal(echoed.body, "raw body");
    assert.equal(echoed.headers["x-custom"], "1");
    assert.equal(echoed.headers.referer, "https://spoofed.example/");
    assert.match(echoed.headers.cookie, /sid=abc123/);
    assert.ok(r.logId, "crafted request should appear in the log");
    const anon = await call("net.request", { url: site.base + "/echo", anonymous: true });
    assert.equal(JSON.parse(anon.body.text).headers.cookie, undefined);
  });

  await test("network: proxy routes page traffic through the proxy, then direct again", async () => {
    const status = await call("net.proxy", { url: proxy.url });
    assert.equal(status.proxy, `http://127.0.0.1:${proxy.port}`);
    proxy.seen.length = 0;
    // The host does not exist: only a proxy can answer for it.
    const r = await call("tabs.navigate", { url: "http://deepfox-proxy-check.invalid/hello" });
    assert.equal(r.title, "Proxied", JSON.stringify(r));
    assert.ok(proxy.seen.some(s => s.url === "http://deepfox-proxy-check.invalid/hello"));
    const logged = (await call("net.list", { url: "deepfox-proxy-check.invalid/hello" })).requests.at(-1);
    assert.equal(logged.proxied, `http://127.0.0.1:${proxy.port}`);
    // Loopback goes through it as well (Firefox normally exempts localhost).
    proxy.seen.length = 0;
    await go("/");
    assert.ok(proxy.seen.some(s => s.url.startsWith(site.base)), "localhost traffic bypassed the proxy");
    // Bypass list.
    await call("net.proxy", { url: proxy.url, bypass: ["127.0.0.1"] });
    proxy.seen.length = 0;
    const direct = await go("/");
    assert.equal(direct.title, "Home");
    assert.equal(proxy.seen.length, 0);
    const cleared = await call("net.proxy", { clear: true });
    assert.equal(cleared.proxy, null);
    proxy.seen.length = 0;
    assert.equal((await go("/")).title, "Home");
    assert.equal(proxy.seen.length, 0);
  });

  await test("network: HTTPS through the proxy (CONNECT) with a real site", async () => {
    await call("net.proxy", { url: proxy.url });
    proxy.seen.length = 0;
    const r = await call("tabs.navigate", { url: "https://example.com/", timeout: 30000 });
    await call("net.proxy", { clear: true });
    assert.equal(r.title, "Example Domain", JSON.stringify(r));
    assert.ok(proxy.seen.some(s => s.method === "CONNECT" && s.url === "example.com:443"), JSON.stringify(proxy.seen));
  });

  await test("network: capture is ready before the session's initial URL is loaded", async () => {
    const dir = path.join(tmp, "startup-capture");
    const { session: fresh } = await manager.start({ profile_mode: "temp", url: site.base + "/form", capture_dir: dir });
    try {
      await fresh.call("page.wait", { network_idle_ms: 200 });
      await fresh.call("net.capture", { stop: true });
      const index = fs.readFileSync(path.join(dir, "index.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
      assert.ok(index.some(r => r.url === site.base + "/form" && r.status === 200));
    } finally {
      await manager.stop(fresh.id);
    }
  });

  // ---------------------------------------------------------- devtools
  await test("console: page logs and uncaught errors are captured per tab", async () => {
    const before = (await call("dev.console", {})).lastId;
    const nav = await go("/console");
    await new Promise(r => setTimeout(r, 400));
    const log = await call("dev.console", { tab: nav.tab, since: before });
    const texts = log.messages.map(m => `${m.level}:${m.text}`);
    assert.ok(texts.includes('log:log from page {"n":42}'), texts.join(" | "));
    assert.ok(texts.includes("warn:warn from page"));
    assert.ok(texts.includes("error:error from page"));
    assert.ok(log.messages.some(m => m.level === "error" && /undefinedFunctionCall is not defined/.test(m.text)), texts.join(" | "));
    const errors = await call("dev.console", { tab: nav.tab, since: before, level: "error" });
    assert.ok(errors.messages.every(m => m.level === "error"));
  });

  await test("cookies: list (incl. HttpOnly), set, delete", async () => {
    await go("/setcookie");
    const list = await call("dev.cookies", {});
    const sid = list.cookies.find(c => c.name === "sid");
    assert.equal(sid.value, "abc123");
    assert.equal(sid.httpOnly, true);
    await call("dev.cookies", { op: "set", url: site.base + "/", name: "injected", value: "v1" });
    assert.match(await evalPage("document.cookie"), /injected=v1/);
    const del = await call("dev.cookies", { op: "delete", url: site.base + "/", name: "injected" });
    assert.equal(del.removed, 1);
    assert.ok(!/injected/.test(await evalPage("document.cookie")));
  });

  await test("storage: localStorage and sessionStorage", async () => {
    await go("/storage");
    const all = await call("page.storage", { type: "local" });
    assert.equal(all.items.fromPage, "yes");
    await call("page.storage", { type: "local", op: "set", key: "k", value: "v" });
    assert.equal(await evalPage("localStorage.getItem('k')"), "v");
    assert.equal((await call("page.storage", { type: "session", key: "s" })).value, "1");
    await call("page.storage", { type: "local", op: "clear" });
    assert.equal(await evalPage("localStorage.length"), 0);
  });

  await test("memory: process list and heap census", async () => {
    await go("/");
    const mem = await call("dev.memory");
    assert.ok(mem.processes.some(p => p.type === "parent" && p.memoryMB > 10));
    assert.ok(mem.processes.some(p => p.tabs?.length));
    const heap = await call("dev.heap", { top: 5 }, { timeout: 120000 });
    assert.ok(heap.totalBytes > 0);
    assert.ok(heap.byType.objects.count > 0);
    assert.equal(heap.topObjectClasses.length, 5);
  });

  await test("devtools: the real toolbox opens on a tab and closes again", async () => {
    await go("/");
    const opened = await call("dev.toolbox", { panel: "network" }, { timeout: 90000 });
    assert.equal(opened.open, true);
    assert.equal(opened.panel, "netmonitor");
    const closed = await call("dev.toolbox", { action: "close" }, { timeout: 60000 });
    assert.equal(closed.open, false);
  });

  // ----------------------------------------------------------- browser
  await test("prefs: get, set, search, reset", async () => {
    const name = "deepfox.test.flag";
    assert.equal((await call("browser.prefs", { name })).exists, false);
    const set = await call("browser.prefs", { op: "set", name, value: true });
    assert.equal(set.value, true);
    assert.equal(set.type, "boolean");
    const found = await call("browser.prefs", { op: "search", query: "deepfox.test" });
    assert.equal(found.count, 1);
    await assert.rejects(call("browser.prefs", { op: "set", name, value: "text" }), /boolean/);
    await call("browser.prefs", { op: "reset", name });
    assert.equal((await call("browser.prefs", { name })).exists, false);
    const ua = await call("browser.prefs", { op: "set", name: "general.useragent.override", value: "PrefUA/9" });
    assert.equal(ua.modified, true);
    await go("/echo-page");
    assert.equal(JSON.parse(await evalPage("document.getElementById('out').textContent")).headers["user-agent"], "PrefUA/9");
    await call("browser.prefs", { op: "reset", name: "general.useragent.override" });
  });

  await test("session prefs keep the non-intrusive defaults out of the profile", async () => {
    const fm = await call("browser.prefs", { name: "focusmanager.testmode" });
    assert.equal(fm.value, true);
    assert.equal(fm.modified, false, "session default must not be stored as a user value");
  });

  await test("chrome_eval: privileged code in the browser window scope", async () => {
    assert.equal((await call("browser.eval", { code: "gBrowser.tabs.length" })).value >= 1, true);
    assert.equal((await call("browser.eval", { code: "Services.appinfo.name" })).value, "Firefox");
    assert.match((await call("browser.eval", { code: "browser.currentURI.spec" })).value, /^http/);
    assert.equal((await call("browser.eval", { code: "const x = await IOUtils.exists(PathUtils.profileDir); return x;" })).value, true);
    await assert.rejects(call("browser.eval", { code: "throw new Error('boom')" }), /boom/);
  });

  await test("addons: install an unpacked extension temporarily, see it act, uninstall", async () => {
    const dir = path.join(tmp, "ext");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "manifest.json"),
      JSON.stringify({
        manifest_version: 2,
        name: "deepfox test extension",
        version: "1.0",
        browser_specific_settings: { gecko: { id: "deepfox-test@example.com" } },
        content_scripts: [{ matches: ["<all_urls>"], js: ["cs.js"], run_at: "document_end" }],
      })
    );
    fs.writeFileSync(path.join(dir, "cs.js"), "document.documentElement.dataset.ext = 'active';");
    const r = await call("browser.addons", { op: "install", path: dir });
    assert.equal(r.installed.id, "deepfox-test@example.com");
    assert.equal(r.installed.temporary, true);
    await go("/");
    assert.equal(await evalPage("document.documentElement.dataset.ext"), "active");
    const list = await call("browser.addons", { op: "list" });
    assert.ok(list.some(a => a.id === "deepfox-test@example.com" && a.enabled));
    await call("browser.addons", { op: "disable", id: "deepfox-test@example.com" });
    await go("/");
    assert.equal(await evalPage("document.documentElement.dataset.ext ?? null"), null);
    await call("browser.addons", { op: "uninstall", id: "deepfox-test@example.com" });
    assert.ok(!(await call("browser.addons", { op: "list" })).some(a => a.id === "deepfox-test@example.com"));
  });

  await test("history, bookmarks, permissions, containers", async () => {
    await go("/form");
    await new Promise(r => setTimeout(r, 600));
    const hist = await call("browser.history", { query: "/form" });
    assert.ok(hist.some(h => h.url === site.base + "/form"), JSON.stringify(hist));
    const bm = await call("browser.bookmarks", { op: "add", url: site.base + "/", title: "Test site" });
    assert.ok((await call("browser.bookmarks", { query: "Test site" })).some(b => b.guid === bm.guid));
    assert.equal((await call("browser.bookmarks", { op: "remove", guid: bm.guid })).removed, 1);
    await call("browser.permissions", { op: "set", origin: site.base, type: "geo", value: "allow" });
    assert.ok((await call("browser.permissions", { origin: site.base })).some(p => p.type === "geo" && p.value === "allow"));
    await call("browser.permissions", { op: "remove", origin: site.base, type: "geo" });
    const c = await call("browser.containers", { op: "create", name: "Pentest", color: "red" });
    assert.ok((await call("browser.containers")).some(x => x.id === c.id && x.name === "Pentest"));
    // A container tab has its own cookie jar.
    const tab = await call("tabs.open", { url: site.base + "/echo-page", container: c.id });
    assert.equal(tab.container, c.id);
    const seen = JSON.parse(await evalPage("document.getElementById('out').textContent"));
    assert.equal(seen.headers.cookie, undefined, "container tab leaked the default jar's cookies");
    await call("tabs.close", { tab: tab.id });
    await call("browser.containers", { op: "remove", id: c.id });
  });

  await test("downloads and PDF export", async () => {
    const file = path.join(tmp, "dl", "file.bin");
    const d = await call("browser.downloads", { op: "start", url: site.base + "/download", path: file });
    assert.equal(d.state, "done");
    assert.equal(fs.readFileSync(file, "utf8"), "downloaded-bytes");
    assert.ok((await call("browser.downloads")).some(x => x.path === file));
    await assert.rejects(call("browser.downloads", { op: "start", url: site.base + "/no-such-page", path: file + "2" }), /404/);
    assert.ok(!fs.existsSync(file + "2"));
    // A file type with a program of its own is saved, not opened or asked about.
    await call("browser.prefs", { op: "set", name: "browser.download.dir", value: tmp });
    await call("browser.prefs", { op: "set", name: "browser.download.folderList", value: 2 });
    await call("browser.prefs", { op: "set", name: "browser.download.always_ask_before_handling_new_types", value: true });
    await evalPage(`const a = document.createElement("a"); a.href = "${site.base}/download"; document.body.append(a); a.click(); return 1`);
    let clicked;
    for (let i = 0; i < 100 && !clicked; i++) {
      [clicked] = await call("browser.downloads", { op: "wait" });
      await new Promise(r => setTimeout(r, 50));
    }
    assert.deepEqual([clicked.state, path.basename(clicked.path)], ["done", "file.bin"]);
    await go("/");
    const pdf = path.join(tmp, "page.pdf");
    const r = await call("tabs.pdf", { path: pdf }, { timeout: 120000 });
    assert.ok(r.bytes > 500);
    assert.equal(fs.readFileSync(pdf).subarray(0, 4).toString(), "%PDF");
  });

  await test("clear_data removes cookies for a host", async () => {
    await go("/setcookie");
    assert.ok((await call("dev.cookies", {})).count >= 1);
    await call("browser.clear_data", { types: ["cookies"], host: "127.0.0.1" });
    assert.equal((await call("dev.cookies", {})).count, 0);
  });

  // ---------------------------------------------------------- browser UI
  await test("ui scope: snapshot of Firefox's own interface and a click on it", async () => {
    await go("/");
    const s = (await call("page.snapshot", { scope: "ui", interactive_only: true, max_chars: 60000 })).snapshot;
    assert.match(s, /\[e\d+\] /);
    assert.match(s, /button "(Open a new tab|New Tab)/i, s.slice(0, 3000));
    const before = (await call("tabs.list")).length;
    await call("page.click", { scope: "ui", selector: "#tabs-newtab-button, #new-tab-button" });
    await new Promise(r => setTimeout(r, 500));
    const after = await call("tabs.list");
    assert.equal(after.length, before + 1);
    await call("tabs.close", { tab: after.find(t => t.selected).id });
  });

  await test("ui scope: browser shortcuts via press_key, and menu commands", async () => {
    const before = (await call("tabs.list")).length;
    await call("page.key", { scope: "ui", key: "Control+T" });
    await new Promise(r => setTimeout(r, 500));
    let tabs = await call("tabs.list");
    assert.equal(tabs.length, before + 1, "Ctrl+T should open a tab");
    await call("tabs.close", { tab: tabs.find(t => t.selected).id });
    const cmds = await call("browser.command", { op: "list", query: "newnavigatortab" });
    assert.ok(cmds.commands.includes("cmd_newNavigatorTab"), JSON.stringify(cmds));
    await call("browser.command", { id: "cmd_newNavigatorTab" });
    await new Promise(r => setTimeout(r, 500));
    tabs = await call("tabs.list");
    assert.equal(tabs.length, before + 1);
    await call("tabs.close", { tab: tabs.find(t => t.selected).id });
  });

  // ------------------------------------------------------------- MCP
  const mcp = new McpServer({ tools: buildTools(manager) });
  const served = await mcp.serveHttp({ port: 0 });
  let rpcId = 0;
  const rpc = async (method, params, headers = {}) => {
    const res = await fetch(served.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    });
    return { status: res.status, headers: res.headers, json: res.status === 200 ? await res.json() : null };
  };
  const tool = async (name, args = {}) => {
    const r = await rpc("tools/call", { name, arguments: args });
    assert.equal(r.status, 200);
    assert.ok(!r.json.error, JSON.stringify(r.json.error));
    return r.json.result;
  };

  await test("mcp http: initialize, list tools with valid schemas", async () => {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    assert.equal(init.json.result.protocolVersion, "2025-06-18");
    assert.equal(init.json.result.serverInfo.name, "deepfox");
    assert.ok(init.headers.get("mcp-session-id"));
    const list = await rpc("tools/list", {});
    const tools = list.json.result.tools;
    assert.ok(tools.length >= 50, `only ${tools.length} tools`);
    for (const t of tools) {
      assert.match(t.name, /^[a-z_]+$/);
      assert.ok(t.description.length > 20, t.name);
      assert.equal(t.inputSchema.type, "object");
      for (const req of t.inputSchema.required) {
        assert.ok(req in t.inputSchema.properties, `${t.name}: required ${req} not in properties`);
      }
    }
    for (const name of ["session_start", "navigate", "page_snapshot", "browser_goal", "click", "type_text", "screenshot", "network_list", "network_proxy", "network_capture", "console_messages", "cookies", "storage", "prefs", "addons", "chrome_eval", "tab_open", "tab_close", "tab_action", "devtools_open", "memory"]) {
      assert.ok(tools.some(t => t.name === name), `missing tool ${name}`);
    }
  });

  await test("mcp http: drive the browser through tools", async () => {
    const nav = await tool("navigate", { url: site.base + "/form" });
    assert.match(nav.content[0].text, /"title":"Form"/);
    const snap = await tool("page_snapshot", {});
    assert.match(snap.content[0].text, /^Form\n/);
    const ref = refOf(snap.content[0].text, 'textbox "Full name"');
    await tool("type_text", { ref, text: "Via MCP" });
    const val = await tool("page_eval", { code: "document.getElementById('name').value" });
    assert.equal(val.content[0].text, "Via MCP");
    const shot = await tool("screenshot", {});
    assert.equal(shot.content[0].type, "image");
    assert.equal(shot.content[0].mimeType, "image/png");
    const file = path.join(tmp, "mcp-shot.png");
    const saved = await tool("screenshot", { path: file, selector: "#go" });
    assert.match(saved.content[0].text, /"saved"/);
    assert.ok(fs.statSync(file).size > 100);
    const net = await tool("network_list", { url: "/form" });
    assert.match(net.content[0].text, /"status": ?200/);
    const sessions = await tool("session_list", {});
    assert.match(sessions.content[0].text, /"mode": ?"headless"/);
  });

  // A stand-in for Jev: no request leaves this machine in the tests.
  async function withMockJev(run) {
    const requests = [];
    const mock = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", c => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        requests.push(body);
        const { state, questions } = body;
        const answers = {};
        for (const [id, q] of Object.entries(questions)) {
          if (q.type === "noul") {
            // "part 7 answers the question" holds for what the test looks for.
            const part = /^(\w+)\.(p\d+)/.exec(q.instructions.slice(5));
            answers[id] = { type: "noul", noul: part && /Ada.Lovelace|late order/.test(state[part[1]][part[2]]) ? 0.9 : 0.01 };
          } else if (id.startsWith("value_")) {
            answers[id] = { type: "choice", choice: /Full name/.test(q.instructions) ? "0" : "none" };
          } else if (id === "entry") {
            answers[id] = { type: "choice", choice: Object.keys(q.criteria).find(k => q.criteria[k] === "Pro") };
          } else {
            const page = state.page.content.join("\n");
            const key = (kind, label) => Object.keys(q.criteria).find(k => k.startsWith(kind) && q.criteria[k].includes(label));
            const choice = state.page.url.endsWith("/echo")
              ? "DONE"
              : !/value="Ada Lovelace"/.test(page)
                ? key("type_", "Full name")
                : !/value="Pro"/.test(page)
                  ? key("choose_", "plan")
                  : key("click_", "Create account");
            answers[id] = { type: "choice", choice: choice ?? "BLOCKED" };
          }
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ model: "mock/system1", answers, usage: { input_tokens: 100, output_tokens: 10, cost: 0 } }));
      });
    });
    await new Promise(resolve => mock.listen(0, "127.0.0.1", resolve));
    const oldEnv = {
      url: process.env.DEEPFOX_SYSTEM1_URL,
      model: process.env.DEEPFOX_SYSTEM1_MODEL,
      secret: process.env.DEEPFOX_TEST_SECRET,
    };
    process.env.DEEPFOX_SYSTEM1_URL = `http://127.0.0.1:${mock.address().port}/v1/systemone`;
    process.env.DEEPFOX_SYSTEM1_MODEL = "mock/system1";
    process.env.DEEPFOX_TEST_SECRET = "TopSecret123!";
    try {
      await run(requests);
    } finally {
      for (const [key, env] of [
        ["url", "DEEPFOX_SYSTEM1_URL"],
        ["model", "DEEPFOX_SYSTEM1_MODEL"],
        ["secret", "DEEPFOX_TEST_SECRET"],
      ]) {
        if (oldEnv[key] === undefined) delete process.env[env];
        else process.env[env] = oldEnv[key];
      }
      mock.closeAllConnections?.();
      await new Promise(resolve => mock.close(resolve));
    }
  }

  await test("mcp http: browser_goal fills, chooses and submits, and reports", () => withMockJev(async requests => {
      const r = await tool("browser_goal", {
        url: site.base + "/form",
        goal: "Fill the Full name field with Ada Lovelace, choose the Pro plan, and submit the form.",
        values: { "full name": "Ada Lovelace" },
        secrets: { "unused secret": "DEEPFOX_TEST_SECRET" },
        verify: [{ type: "url_contains", text: "/echo" }],
        report: "Which name was sent?",
        max_steps: 12,
      });
      assert.equal(r.isError, undefined, JSON.stringify(r));
      const result = JSON.parse(r.content[0].text);
      assert.equal(result.status, "done", JSON.stringify(result));
      assert.equal(result.verified?.pass, true, JSON.stringify(result));
      assert.match(result.report, /Ada\+Lovelace|Ada Lovelace/);
      assert.ok(result.did.length >= 3 && JSON.stringify(result).length < 1500, JSON.stringify(result));
      const posts = site.requests.filter(x => x.method === "POST" && x.url === "/echo");
      const form = new URLSearchParams(posts.at(-1).body);
      assert.equal(form.get("name"), "Ada Lovelace");
      assert.equal(form.get("plan"), "pro");
      assert.ok(!JSON.stringify(requests).includes("TopSecret123!"), "secret leaked to the decision model");
  }));

  await test("mcp http: browser_goal stops before harm nobody asked for", () => withMockJev(async requests => {
    // The mock wants to press the button; harm_ and asked_ decide.
    const real = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const res = await real(url, init);
      if (!String(url).includes("systemone")) return res;
      const out = await res.json();
      for (const id in out.answers) if (id.startsWith("harm_")) out.answers[id].noul = 0.95;
      return new Response(JSON.stringify(out), { headers: { "content-type": "application/json" } });
    };
    try {
      const before = site.requests.length;
      const r = JSON.parse((await tool("browser_goal", { url: site.base + "/form", goal: "Look at the form", values: { "full name": "Ada Lovelace" } })).content[0].text);
      assert.equal(r.status, "needs_approval", JSON.stringify(r));
      assert.match(r.next.control, /Create account/);
      assert.ok(!site.requests.slice(before).some(x => x.method === "POST"));
    } finally {
      globalThis.fetch = real;
    }
    assert.ok(requests.length);
  }));

  await test("mcp http: page_ask returns the parts that answer, with refs and table header", () => withMockJev(async requests => {
    await tool("navigate", { url: site.base + "/orders" });
    const r = (await tool("page_ask", { question: "Which are late?" })).content[0].text;
    assert.match(r, /\(Order \| Customer \| State\)\n/);
    assert.match(r, /#2.*Bob.*late order.*button "Open"\[e\d+\]/);
    assert.doesNotMatch(r, /Ann|Cleo/);
    const ref = /button "Open"\[(e\d+)\]/.exec(r)[1];
    await tool("click", { ref });
    assert.match((await tool("page_eval", { code: "document.title" })).content[0].text, /opened 2/);
    // Credentials and card numbers on the page do not leave the machine.
    const sent = JSON.stringify(requests);
    assert.doesNotMatch(sent, /hunter2secret|4111 1111 1111 1111|eyJhbGciOi/);
    assert.match(sent, /card ending 1111/);
    assert.match((await tool("page_ask", { question: "Where is the unicorn?", selector: "h1" })).content[0].text, /Nothing here answers that/);
  }));

  await test("mcp http: page_ask can wait for the answer to appear", () => withMockJev(async () => {
    await tool("navigate", { url: site.base + "/orders?later" });
    const t0 = Date.now();
    const r = (await tool("page_ask", { question: "Any news?", wait: 10 })).content[0].text;
    assert.match(r, /Ada Lovelace has arrived/);
    assert.ok(Date.now() - t0 < 6000);
  }));

  await test("mcp http: ask narrows the result of other tools", () => withMockJev(async () => {
    const r = (await tool("page_eval", { code: "Array.from({ length: 300 }, (_, i) => ({ id: i, name: i === 217 ? 'Ada Lovelace' : 'Person ' + i, note: 'x'.repeat(40) }))", ask: "Who is Ada?" })).content[0].text;
    assert.match(r, /\[217\]: \{"id":217,"name":"Ada Lovelace"/);
    assert.ok(r.length < 1500, `${r.length} characters`);
  }));

  await test("mcp http: without Jev, ask falls back to the whole result", async () => {
    process.env.DEEPFOX_JEV = "off";
    try {
      const r = await tool("page_eval", { code: "'all of it'", ask: "anything" });
      assert.match(r.content[0].text, /all of it/);
      assert.match(r.content.at(-1).text, /switched off/);
      assert.equal((await tool("page_ask", { question: "x" })).isError, true);
    } finally {
      delete process.env.DEEPFOX_JEV;
    }
  });

  await test("mcp http: tool errors are readable results, not protocol errors", async () => {
    const r = await tool("click", { ref: "e99999" });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /stale|snapshot/i);
    const missing = await rpc("tools/call", { name: "no_such_tool", arguments: {} });
    assert.equal(missing.json.error.code, -32602);
    const bad = await rpc("no/such/method", {});
    assert.equal(bad.json.error.code, -32601);
  });

  await test("mcp http: dialogs opened between calls are announced on the next result", async () => {
    await tool("navigate", { url: site.base + "/dialogs" });
    await tool("page_eval", { code: "setTimeout(() => alert('surprise'), 50); 1" });
    await new Promise(r => setTimeout(r, 500));
    const r = await tool("tab_list", {});
    const notes = r.content.map(c => c.text).join("\n");
    assert.match(notes, /surprise/);
    await tool("dialog_handle", {});
  });

  await test("mcp http: refuses web origins and foreign hosts", async () => {
    const evil = await rpc("tools/list", {}, { Origin: "https://evil.example" });
    assert.equal(evil.status, 403);
    const local = await rpc("tools/list", {}, { Origin: `http://127.0.0.1:${served.port}` });
    assert.equal(local.status, 200);
    const res = await new Promise((resolve, reject) => {
      import("node:http").then(({ default: http }) => {
        const req = http.request({ host: "127.0.0.1", port: served.port, path: "/mcp", method: "POST", headers: { Host: "attacker.example", "Content-Type": "application/json" } }, r => resolve(r.statusCode));
        req.on("error", reject);
        req.end("{}");
      });
    });
    assert.equal(res, 403);
  });

  await test("mcp http: bearer token is enforced when configured", async () => {
    const secured = await mcp.serveHttp({ port: 0, token: "s3cr3t" });
    const post = headers =>
      fetch(secured.url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) }).then(r => r.status);
    assert.equal(await post({}), 401);
    assert.equal(await post({ Authorization: "Bearer wrong" }), 401);
    assert.equal(await post({ Authorization: "Bearer s3cr3t" }), 200);
    secured.server.close();
  });

  served.server.close();
  served.server.closeAllConnections?.();

  await test("session_stop quits Firefox and removes the throwaway profile", async () => {
    const dir = session.profileDir;
    const pid = session.info.pid;
    await manager.stop(session.id);
    assert.equal(session.state, "ended");
    await new Promise(r => setTimeout(r, 3500));
    assert.equal(fs.existsSync(dir), false, "temp profile still on disk");
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false, "Firefox still running");
  });

  await test("mcp stdio: server spawned by a client starts a browser on first use and exits with it", async () => {
    const child = spawn(process.execPath, [path.join(ROOT, "bin", "deepfox.mjs"), "--stdio", "--profile-mode", "temp"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let out = "";
    const waiters = new Map();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", d => {
      out += d;
      let nl;
      while ((nl = out.indexOf("\n")) !== -1) {
        const line = out.slice(0, nl);
        out = out.slice(nl + 1);
        if (line.trim()) {
          const msg = JSON.parse(line);
          waiters.get(msg.id)?.(msg);
        }
      }
    });
    let id = 0;
    const send = (method, params) =>
      new Promise((resolve, reject) => {
        const myId = ++id;
        const timer = setTimeout(() => reject(new Error(`stdio ${method} timed out`)), 120000);
        waiters.set(myId, msg => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: myId, method, params }) + "\n");
      });
    try {
      const init = await send("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } });
      assert.equal(init.result.protocolVersion, "2024-11-05");
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      const info = await send("tools/call", { name: "browser_info", arguments: {} });
      const text = info.result.content.map(c => c.text).join("\n");
      assert.match(text, /"headless":true/);
      assert.match(text, /Started browser session/);
      const pid = Number(/"pid": ?(\d+)/.exec((await send("tools/call", { name: "session_list", arguments: {} })).result.content[0].text)[1]);
      child.stdin.end();
      const code = await new Promise(resolve => child.once("exit", resolve));
      assert.equal(code, 0);
      await new Promise(r => setTimeout(r, 1500));
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      assert.equal(alive, false, "Firefox outlived the MCP server");
    } finally {
      child.kill();
    }
  });
} catch (e) {
  console.log(`FATAL ${e.stack ?? e}`);
  results.push({ name: "suite", ok: false, error: e });
} finally {
  await manager.stopAll().catch(() => {});
  await site.close();
  await proxy.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
if (failed.length) {
  console.log("failed: " + failed.map(f => f.name).join("; "));
}
process.exit(failed.length ? 1 : 0);
