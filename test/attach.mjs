// Working inside a Firefox that belongs to someone else. A private copy with a
// synthetic profile plays the user's Firefox; never a real profile.
//   node test/attach.mjs            headless
//   VISIBLE=1 node test/attach.mjs  a minimised window, never activated
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { SessionManager } from "../src/manager.mjs";
import { ensureRuntime } from "../src/runtime.mjs";
import { createTempProfile } from "../src/profiles.mjs";
import { Session, newSessionId } from "../src/session.mjs";
import { install, uninstall, installedVersion, liveFirefoxes, attachDir } from "../src/attach.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "deepfox-attach-"));
process.env.DEEPFOX_HOME ??= path.join(tmp, "home");
const firefox = path.join(tmp, "Mozilla Firefox");
const profile = path.join(tmp, "user-profile");
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (what, fn, ms = 20000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    const v = await fn();
    if (v) return v;
  }
  throw new Error(`timed out waiting for ${what}`);
};

const alive = pid => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

const requests = [];
const downloads = { now: 0, most: 0 };
const WHOLE = "first half,second half";
// "sound" pages play at once. Nothing is heard: the profile scales volume to 0.
const SOUND = `const c=new AudioContext(),o=c.createOscillator();o.connect(c.destination);o.start();`;
const PAGE = (name, loud = name.startsWith("sound")) => `<!doctype html><title>${name}</title><body>
<input id=i><input id=j><input id=f type=file><button id=pick onclick="setTimeout(()=>f.click(),50)">pick</button>
<button id=b>go</button><a id=blank target=_blank href="/blank">new tab</a><button id=pop onclick="open('/${loud ? "sound-" : ""}popup','p','width=300,height=200')">pop up</button>
<a id=dl href="/file/clicked.bin">file</a><a id=dlnew target=_blank href="/file/new-tab.bin">file</a>
<button id=al onclick="alert('hello from ${name}')">alert</button><iframe src="/frame" id=fr></iframe><div style="height:3000px"></div><script>${loud ? SOUND : ""}
window.log=[];for(const e of ["focus","blur","focusin","focusout","keydown","change","contextmenu"])i.addEventListener(e,x=>log.push(e+(x.isTrusted?"":"!")));
b.addEventListener("click",x=>log.push("click"+(x.isTrusted?"":"!")+(navigator.userActivation.isActive?"+activation":"")));
window.raf=0;(function f(){raf++;requestAnimationFrame(f)})();window.tick=0;setInterval(()=>tick++,50);console.log("console from ${name}");</script>`;
const site = http.createServer((q, r) => {
  requests.push({ url: q.url, cookie: q.headers.cookie ?? "", agent: q.headers["user-agent"], via: q.headers["x-via"] });
  if (/^\/(file|slow)\//.test(q.url)) {
    const slow = q.url.startsWith("/slow/");
    r.writeHead(200, { "content-type": "application/x-deepfox-test", "content-disposition": `attachment; filename="${path.basename(q.url)}"` });
    r.write("first half,");
    downloads.now = Math.max(downloads.now + 1, 1);
    downloads.most = Math.max(downloads.most, downloads.now);
    r.on("close", () => downloads.now--);
    setTimeout(() => r.end("second half"), slow ? 2500 : 0);
    return;
  }
  if (q.url === "/missing") {
    r.writeHead(404);
    r.end("not here");
    return;
  }
  r.setHeader("content-type", "text/html");
  if (q.url === "/sound-isolated") {
    r.setHeader("cross-origin-opener-policy", "same-origin");
    r.setHeader("cross-origin-embedder-policy", "require-corp");
  }
  if (q.url === "/login") r.setHeader("set-cookie", "account=the-user; Path=/; HttpOnly");
  r.end(q.url === "/frame" ? "<input id=inner>" : PAGE(q.url.slice(1) || "home"));
});
await new Promise(r => site.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${site.address().port}`;

const procs = [];
function openFirefox() {
  const env = { ...process.env, MOZ_CRASHREPORTER_DISABLE: "1", MOZ_LOG: "timestamp,sync,AudioChannel:5", MOZ_LOG_FILE: path.join(tmp, "audio.log") };
  const args = ["-profile", profile, "-no-remote", `${base}/login`];
  if (!process.env.VISIBLE) {
    const p = spawn(path.join(firefox, "firefox.exe"), ["--headless", ...args], { env, stdio: "ignore", windowsHide: true });
    procs.push(p);
    return p;
  }
  const code = "import subprocess,sys; s=subprocess.STARTUPINFO(); s.dwFlags=1; s.wShowWindow=7; sys.exit(subprocess.Popen(sys.argv[1:],startupinfo=s).wait())";
  const p = spawn("python", ["-I", "-c", code, path.join(firefox, "firefox.exe"), ...args], { env, stdio: "ignore", windowsHide: true });
  procs.push(p);
  return p;
}

let passed = 0;
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    passed++;
    console.log(`ok    ${name} (${Date.now() - t0} ms)`);
  } catch (e) {
    console.log(`FAIL  ${name}\n      ${String(e.stack).split("\n").slice(0, 8).join("\n      ")}`);
    process.exitCode = 1;
  }
}

const A = new SessionManager({ firefox });
const B = new SessionManager({ firefox });
const watcher = new SessionManager({ firefox });
try {
  const runtime = ensureRuntime();
  fs.cpSync(runtime.dir, firefox, { recursive: true });
  for (const f of ["deepfox.cfg", "deepfox-runtime.json", "deepfox", "defaults/pref/deepfox-autoconfig.js"]) fs.rmSync(path.join(firefox, f), { recursive: true, force: true });
  fs.mkdirSync(profile);
  fs.writeFileSync(path.join(profile, "user.js"), ['"browser.aboutwelcome.enabled", false', '"browser.preonboarding.enabled", false', '"termsofuse.bypassNotification", true', '"browser.startup.homepage_override.mstone", "ignore"', '"browser.shell.checkDefaultBrowser", false', '"browser.startup.windowsLaunchOnLogin.defaultEnabled", false', '"browser.startup.windowsLaunchOnLogin.alreadyApplied", true', '"browser.tabs.warnOnClose", false', '"media.volume_scale", "0.0"', '"media.autoplay.default", 0', '"media.autoplay.blocking_policy", 0', '"browser.startup.page", 3', '"browser.sessionstore.interval", 1000', '"browser.sessionstore.max_resumed_crashes", 5', '"toolkit.startup.max_resumed_crashes", -1', '"datareporting.policy.dataSubmissionEnabled", false'].map(p => `user_pref(${p});`).join("\n"));
  const start = { profile_mode: "attach", profile };

  await test("install: without it an agent is told what the user must do", async () => {
    await assert.rejects(A.start(start), /deepfox\.cmd install/);
    assert.equal(install({ firefox }).changed, true);
    assert.equal(install({ firefox }).changed, false);
    assert.ok(installedVersion(firefox));
    const acl = dir => execFileSync("icacls.exe", [dir], { encoding: "utf8", windowsHide: true });
    assert.doesNotMatch(acl(attachDir()), /\(I\)|Users:|Everyone/);
  });

  await test("other deepfox sessions: a private copy that took over the loader works", async () => {
    // What versions before attach do with an AutoConfig they find in Firefox.
    const copy = ensureRuntime({ firefox });
    assert.ok(!fs.readdirSync(copy.dir).some(f => /^deepfox-(attach|[0-9a-f]{12})/.test(f)));
    const theirs = fs.readFileSync(path.join(firefox, "deepfox-attach.cfg"), "utf8").split("\n").slice(1).join("\n");
    fs.appendFileSync(path.join(copy.dir, "deepfox.cfg"), `\ntry {\n${theirs}\n} catch (e) {}\n`);
    const dir = createTempProfile(`compat-${process.pid}`);
    const s = new Session({ id: newSessionId(), runtime: copy, profileDir: dir, profile: { name: "t", path: dir, mode: "temp" }, ephemeral: true, headless: true });
    await s.start();
    await s.call("tabs.navigate", { url: base + "/frame" });
    assert.equal((await s.call("page.eval", { code: "6 * 7" })).value, 42);
    assert.equal(liveFirefoxes().length, 0);
    await s.stop();
  });

  openFirefox();
  const live = await until("the user's Firefox", () => liveFirefoxes()[0], 60000);
  const { session: w } = await watcher.start(start);
  const look = code => w.call("browser.eval", { code }).then(r => r.value);
  // The user is typing into the first tab.
  await look(`await new Promise(r => setTimeout(r, 1500)); gBrowser.selectedBrowser.focus(); true`);
  const userState = () =>
    look(`const b = gBrowser.selectedBrowser; return JSON.stringify({ url: b.currentURI.spec, tabs: gBrowser.tabs.length, windows: [...Services.wm.getEnumerator("navigator:browser")].length, focus: document.activeElement === b })`);
  const before = await userState();
  const HIJACK = `Services.prefs.getBoolPref("network.proxy.allow_hijacking_localhost", false)`;
  const hijack = await look(HIJACK);
  assert.match(before, /\/login/);

  const { session: a, notes } = await A.start(start);
  let tab;
  await test("attach: the agent gets a muted background tab with a rainbow title and the user's logins", async () => {
    assert.match(notes[0], /user's own Firefox/);
    tab = (await a.call("tabs.open", { url: base + "/agent" })).id;
    assert.equal(requests.find(r => r.url === "/agent").cookie, "account=the-user");
    const info = (await a.call("tabs.list")).find(t => t.id === tab);
    assert.equal(info.agent, "you");
    assert.equal(info.current, true);
    assert.equal(info.muted, true);
    assert.equal(info.selected, false);
    const title = () => look(`JSON.stringify([...gBrowser.tabs].map(t => { const s = getComputedStyle(t.querySelector(".tab-label")); return [s.backgroundClip, s.animationPlayState, s.color === "rgba(0, 0, 0, 0)"].join(); }))`).then(JSON.parse);
    const [user, agent] = await title();
    assert.match(agent, /^text,\w+,true$/);
    assert.doesNotMatch(user, /text|true/);
    await until("the title to stand still", async () => (await title())[1] === "text,paused,true");
    const flowing = a.call("page.wait", { ms: 1500 }).catch(e => e);
    await until("the title to flow", async () => (await title())[1] === "text,running,true", 1400);
    await flowing;
    assert.equal(await look(`gBrowser.tabGroups.length`), 0);
  });

  await test("input: trusted clicks and keys, focus and change events, as for a focused page", async () => {
    await a.call("page.click", { selector: "#b" });
    const typed = await a.call("page.type", { selector: "#i", text: "héllo wörld" });
    assert.equal(typed.value, "héllo wörld");
    await a.call("page.key", { key: "Tab" });
    const r = (await a.call("page.eval", { code: "({log:[...new Set(log)],has:document.hasFocus(),active:document.activeElement.id})" })).value;
    for (const e of ["click+activation", "focus", "focusin", "keydown", "blur", "change"]) assert.ok(r.log.includes(e), `${e} missing in ${r.log}`);
    assert.ok(!r.log.some(e => e.endsWith("!")), `untrusted events: ${r.log}`);
    assert.deepEqual([r.has, r.active], [true, "j"]);
    const click = await a.call("page.click", { selector: "#i" });
    assert.equal(click.obscuredBy, undefined);
  });

  await test("input: keys follow a click into a frame", async () => {
    const { snapshot } = await a.call("page.snapshot", {});
    const ref = /\[(f\d+e\d+)\]/.exec(snapshot)[1];
    await a.call("page.click", { ref });
    assert.equal((await a.call("page.type", { text: "inside" })).value, "inside");
  });

  await test("rendering: timers and animation run at full speed in the background", async () => {
    if (process.env.VISIBLE) await look(`window.minimize(); true`);
    await sleep(3000);
    const count = () => a.call("page.eval", { code: "({raf,tick})" }).then(r => r.value);
    const x = await count();
    await sleep(1000);
    const y = await count();
    assert.ok(y.tick - x.tick >= 15, `only ${y.tick - x.tick} ticks`);
    assert.ok(y.raf - x.raf >= 25, `only ${y.raf - x.raf} frames`);
    assert.ok((await a.call("tabs.screenshot", {})).data.length > 1000);
  });

  await test("the user: same tab, same window, same focus after all of it", async () => {
    const now = JSON.parse(await userState());
    const was = JSON.parse(before);
    assert.deepEqual({ ...now, tabs: 0 }, { ...was, tabs: 0 });
    assert.equal(now.tabs, was.tabs + 1);
  });

  await test("pages: new tabs and pop-ups stay in the background and are reported", async () => {
    a.drainNotices();
    await a.call("page.click", { selector: "#blank" });
    await a.call("page.click", { selector: "#pop" });
    await until("both notices", () => a.notices.length >= 2);
    const opened = a.drainNotices().map(n => n.tab);
    await until("the pop-up window to go", async () => JSON.parse(await userState()).windows === JSON.parse(before).windows);
    const now = JSON.parse(await userState());
    assert.equal(now.url, JSON.parse(before).url);
    const urls = (await a.call("tabs.list")).filter(t => opened.includes(t.id));
    assert.deepEqual(urls.map(t => new URL(t.url).pathname).sort(), ["/blank", "/popup"]);
    assert.equal((await a.call("page.eval", { tab: urls.find(t => t.url.endsWith("popup")).id, code: "opener !== null" })).value, true);
    for (const t of urls) await a.call("tabs.close", { tab: t.id });
    await a.call("tabs.select", { tab });
  });

  await test("pages: file pickers and context menus of an agent's click do not open", async () => {
    a.drainNotices();
    await a.call("page.click", { selector: "#pick" });
    await until("the file chooser notice", () => a.drainNotices().some(n => /file chooser/.test(n.event)));
    await a.call("page.click", { selector: "#i", button: "right" });
    await sleep(300);
    assert.equal(await look(`document.getElementById("contentAreaContextMenu").state`), "closed");
    fs.writeFileSync(path.join(tmp, "up.txt"), "x");
    assert.equal((await a.call("page.upload", { selector: "#f", paths: [path.join(tmp, "up.txt")] })).files[0].name, "up.txt");
  });

  await test("sound: pages of an agent are muted before they can play, pop-ups too", async () => {
    const port = site.address().port;
    await a.call("tabs.open", { url: base + "/sound-first" });
    await a.call("tabs.navigate", { url: `http://localhost:${port}/sound-other-site` });
    await a.call("tabs.navigate", { url: `http://localhost:${port}/sound-isolated` });
    await a.call("tabs.navigate", { url: base + "/sound-again" });
    a.drainNotices();
    await a.call("page.click", { selector: "#pop" });
    await until("the pop-up", () => a.notices.length);
    await sleep(1500);
    const popup = a.drainNotices()[0].tab;
    assert.equal((await a.call("tabs.list")).find(t => t.id === popup).muted, true);
    const starts = fs.readdirSync(tmp).filter(f => f.startsWith("audio.log")).flatMap(f => fs.readFileSync(path.join(tmp, f), "utf8").match(/PullInitialUpdate.*?mute=\w+/g) ?? []);
    assert.equal(starts.length, 5, `expected 5 pages to play, saw ${starts.length}`);
    assert.ok(starts.every(l => l.endsWith("mute=true")), starts.join("\n"));
    await a.call("tabs.close", { tab: popup });
    await a.call("tabs.close", {});
    await a.call("tabs.select", { tab });
  });

  await test("private windows: not shown to agents and never used by them", async () => {
    await look(`window.pw = BrowserWindowTracker.openWindow({ private: true }); await new Promise(r => { const o = s => { if (s === window.pw) { Services.obs.removeObserver(o, "browser-delayed-startup-finished"); r(); } }; Services.obs.addObserver(o, "browser-delayed-startup-finished"); }); window.pw.gBrowser.fixupAndLoadURIString("${base}/secret", { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() }); await new Promise(r => setTimeout(r, 1500)); window.pw.focus(); return window.pw.gBrowser.currentURI.spec;`);
    assert.ok(requests.some(r => r.url === "/secret"));
    assert.doesNotMatch(JSON.stringify([await a.call("tabs.list"), await a.call("windows.list")]), /secret/);
    const mine = await a.call("tabs.open", { url: base + "/not-in-private" });
    assert.equal(mine.private, undefined);
    assert.equal(requests.findLast(r => r.url === "/not-in-private").cookie, "account=the-user");
    await a.call("tabs.close", {});
    await a.call("tabs.select", { tab });
    await look(`window.pw.close(); await new Promise(r => setTimeout(r, 500)); true`);
  });

  await test("dialogs: an agent answers its own, and never the user's", async () => {
    await look(`const p = gBrowser.selectedBrowser.browsingContext.currentWindowGlobal.getActor("Deepfox"); p.sendQuery("eval", { code: "setTimeout(() => alert('for the user'), 0)" }); await new Promise(r => setTimeout(r, 1200)); true`);
    await assert.rejects(a.call("dialogs.handle", {}), /no modal dialog/);
    assert.ok((await a.call("page.click", { selector: "#al" })).blockedByDialog);
    assert.match((await a.call("dialogs.handle", {})).handled.message, /hello from agent/);
    assert.match((await w.call("tabs.list")).find(t => t.selected).url, /login/);
    await look(`const box = gBrowser.selectedBrowser.tabDialogBox; for (const m of [box.getTabDialogManager(), box.getContentDialogManager()]) for (const d of m.dialogs) d.frameContentWindow.Dialog.ui.button0.click(); true`);
  });

  await test("an agent that is idle lets its tabs sleep; the next command wakes them", async () => {
    await a.call("tabs.select", { tab });
    const awake = () => look(`const t = Core.tabById(${tab}); return JSON.stringify([t.linkedBrowser.docShellIsActive, window.browsingContext.forceAppWindowActive])`).then(JSON.parse);
    assert.deepEqual(await awake(), [true, true]);
    await look(`for (const c of Core.clients) if ([...c.tabs.keys()].length && c.dozeTimer) c.doze(); return true`);
    assert.deepEqual(await awake(), [false, false]);
    await a.call("page.eval", { code: "1" });
    assert.deepEqual(await awake(), [true, true]);
  });

  const files = path.join(tmp, "downloads");
  const file = name => path.join(files, name);
  const read = name => fs.readFileSync(file(name), "utf8");
  // Everything of a download the user could see, with the settings that show the most.
  await look(`Services.prefs.setStringPref("browser.download.dir", ${JSON.stringify(files)}); Services.prefs.setIntPref("browser.download.folderList", 2);
    Services.prefs.setBoolPref("browser.download.alwaysOpenPanel", true); Services.prefs.setBoolPref("browser.download.always_ask_before_handling_new_types", true); Services.prefs.setBoolPref("browser.download.useDownloadDir", false);
    window.seen = []; DownloadsPanel.showPanel = () => { window.seen.push("panel"); }; DownloadsIndicatorView.showEventNotification = type => { window.seen.push(type); };
    Services.ww.registerNotification(window.ww = (w, topic) => topic === "domwindowopened" && window.seen.push("window")); await IOUtils.makeDirectory(${JSON.stringify(files)}); true`);
  const LIST = `ChromeUtils.importESModule("resource://gre/modules/Downloads.sys.mjs").Downloads.getList("{Downloads.ALL}")`;
  const seen = () => look(`JSON.stringify([window.seen, (await (await ${LIST}).getAll()).length])`).then(JSON.parse);

  await test("downloads: many addresses at once, without a trace in the user's window", async () => {
    const names = Array.from({ length: 6 }, (_, i) => `many-${i}.bin`);
    const t0 = Date.now();
    const started = await a.call("browser.downloads", { op: "start", files: [...names.map(n => ({ url: `${base}/slow/${n}`, path: file(n) })), { url: base + "/missing", path: file("missing.bin") }] });
    assert.ok(Date.now() - t0 < 1500, "start waited for the files");
    assert.deepEqual(started.map(d => d.state), ["downloading", "downloading", "downloading", "downloading", "queued", "queued", "queued"]);
    assert.equal((await a.call("page.eval", { code: "1 + 1" })).value, 2);
    const ended = await a.call("browser.downloads", { op: "wait" });
    assert.deepEqual(ended.map(d => d.state), [...names.map(() => "done"), "failed"]);
    assert.match(ended.at(-1).error, /404/);
    for (const n of names) assert.equal(read(n), WHOLE);
    assert.ok(downloads.most <= 4, `${downloads.most} at once`);
    assert.deepEqual(fs.readdirSync(files).sort(), names);
    assert.deepEqual(await a.call("browser.downloads", { op: "wait" }), []);
    const one = await a.call("browser.downloads", { op: "start", url: base + "/file/one.bin", path: file("one.bin") });
    assert.deepEqual([one.state, read("one.bin")], ["done", WHOLE]);
    await assert.rejects(a.call("browser.downloads", { op: "start", url: base + "/missing", path: file("missing.bin") }), /404/);
    assert.deepEqual(await seen(), [[], 0]);
  });

  await test("downloads: a file that an agent's click brings opens no dialog and is reported", async () => {
    await a.call("tabs.select", { tab });
    for (const [selector, name] of [["#dl", "clicked.bin"], ["#dlnew", "new-tab.bin"]]) {
      a.drainNotices();
      await a.call("page.click", { selector });
      let notice;
      await until("the notice", () => (notice = a.drainNotices().find(n => /download/.test(n.event))));
      assert.equal(notice.path, file(name));
      const [d] = await a.call("browser.downloads", { op: "wait" });
      assert.deepEqual([d.state, d.id, read(name)], ["done", notice.id, WHOLE]);
    }
    assert.deepEqual(await seen(), [[], 0]);
  });

  await test("downloads: cancel leaves no file", async () => {
    await a.call("browser.downloads", { op: "start", files: [{ url: base + "/slow/stop.bin", path: file("stop.bin") }] });
    await sleep(500);
    assert.deepEqual((await a.call("browser.downloads", { op: "cancel" })).map(d => d.state), ["canceled"]);
    assert.ok(!fs.readdirSync(files).some(f => f.startsWith("stop")));
  });

  await test("downloads: the user's own still ask, show and are listed", async () => {
    const click = `gBrowser.selectedBrowser.browsingContext.currentWindowGlobal.getActor("Deepfox").sendQuery("eval", { code: "document.getElementById('dl').click()" })`;
    await look(`${click}; true`);
    await until("the question what to do with the file", async () => (await seen())[0].includes("window"));
    await look(`for (const w of Services.wm.getEnumerator(null)) if (/unknownContentType/.test(w.location.href)) w.close(); Services.prefs.setBoolPref("browser.download.always_ask_before_handling_new_types", false); Services.prefs.setBoolPref("browser.download.useDownloadDir", true); true`);
    await look(`${click}; true`);
    await until("it to be listed", async () => (await seen())[1] === 1);
    await until("it to be shown", async () => (await seen())[0].length > 1);
    await until("the list to be empty again", async () => (await look(`await (await ${LIST}).removeFinished(); return true`)) && (await seen())[1] === 0);
  });

  const { session: b } = await B.start(start);
  await test("two agents: separate current tabs, no access to each other's", async () => {
    const theirs = (await b.call("tabs.open", { url: base + "/second" })).id;
    assert.notEqual(theirs, tab);
    assert.equal((await a.call("page.eval", { code: "document.title" })).value, "agent");
    assert.equal((await b.call("page.eval", { code: "document.title" })).value, "second");
    await assert.rejects(b.call("page.click", { tab, selector: "#b" }), /another agent/);
    await assert.rejects(b.call("tabs.close", { tab }), /another agent/);
  });

  await test("network: only the agent's own tabs are recorded and proxied", async () => {
    const via = [];
    const proxy = http.createServer((q, r) => {
      via.push(q.url);
      r.setHeader("content-type", "text/html");
      r.end("<title>proxied</title>");
    });
    await new Promise(r => proxy.listen(0, "127.0.0.1", r));
    await a.call("net.proxy", { url: `http://127.0.0.1:${proxy.address().port}` });
    await assert.rejects(a.call("net.proxy", { url: "http://127.0.0.1:1", scope: "all" }), /user's own Firefox/);
    await assert.rejects(b.call("net.proxy", { url: "http://127.0.0.1:1" }), /another agent/);
    await a.call("net.rules", { user_agent: "agent-a" });
    await a.call("tabs.navigate", { url: base + "/through-proxy" });
    await b.call("tabs.navigate", { url: base + "/b-direct" });
    await look(`gBrowser.selectedBrowser.reload(); await new Promise(r => setTimeout(r, 1000)); true`);
    assert.ok(via.some(u => u.endsWith("/through-proxy")));
    assert.ok(!via.some(u => /b-direct|login/.test(u)), via.join());
    assert.notEqual(requests.findLast(r => r.url === "/b-direct").agent, "agent-a");
    assert.notEqual(requests.findLast(r => r.url === "/login").agent, "agent-a");
    const seen = async s => JSON.stringify(await s.call("net.list", {}));
    assert.match(await seen(a), /through-proxy/);
    assert.doesNotMatch(await seen(a), /b-direct|\/login/);
    assert.doesNotMatch(await seen(b), /through-proxy|\/login/);
    const texts = JSON.stringify(await a.call("dev.console", {}));
    assert.match(texts, /console from agent/);
    assert.doesNotMatch(texts, /console from (login|second)/);
    proxy.close();
  });

  await test("safety: strangers and web pages cannot connect", async () => {
    const talk = data =>
      new Promise(resolve => {
        const s = net.connect(live.port, "127.0.0.1", () => s.write(data));
        let got = "";
        s.on("data", d => (got += d));
        s.on("error", () => {});
        s.on("close", () => resolve(got));
      });
    assert.equal(await talk('{"hello":{"token":"wrong"}}\n{"id":1,"method":"tabs.list"}\n'), "");
    assert.equal(await talk(`POST / HTTP/1.1\r\nHost: x\r\n\r\n{"hello":{"token":"x"}}\n`), "");
    await assert.rejects(a.call("agent.quit", {}), /does not quit/);
    await assert.rejects(a.call("dev.cookies", { op: "clear", all: true }), /sign them out/);
    await assert.rejects(a.call("browser.clear_data", { types: ["cookies"] }), /sign them out/);
    await assert.rejects(a.call("net.trust_ca", { pem: "x" }), /user's own Firefox/);
  });

  await test("the user's own tabs: usable by id when asked, left as they were", async () => {
    const mine = (await b.call("tabs.list")).find(t => t.url.endsWith("/login"));
    assert.equal((await b.call("page.type", { tab: mine.id, selector: "#i", text: "for you" })).value, "for you");
  });

  await test("an agent that crashes takes its tabs along and nothing else", async () => {
    await look(`window.seen.length = 0; true`);
    await a.call("browser.downloads", { op: "start", files: [{ url: base + "/slow/left.bin", path: file("left.bin") }] });
    a.socket.destroy();
    // What it was downloading becomes the user's, who can now see and stop it.
    await until("the download in the user's list", async () => (await seen())[1] === 1);
    await until("the rest of the file", () => fs.statSync(file("left.bin")).size === WHOLE.length);
    assert.ok(!(await seen())[0].includes("panel"));
    await until("its tabs to close", async () => !(await b.call("tabs.list")).some(t => /through-proxy|\/agent/.test(t.url)));
    const rules = await b.call("net.status", {});
    assert.deepEqual([rules.proxy, rules.rules.user_agent], [null, null]);
    assert.ok(alive(live.pid));
  });

  await test("last agent gone: Firefox runs on, clean, and keeps the user's text", async () => {
    await B.stopAll();
    await watcher.stopAll();
    await sleep(300);
    assert.ok(alive(live.pid));
    const { session: s } = await watcher.start(start);
    const state = JSON.parse(await s.call("browser.eval", { code: `JSON.stringify({ tabs: [...gBrowser.tabs].map(t => t.linkedBrowser.currentURI.spec), groups: gBrowser.tabGroups.length, testmode: Services.prefs.prefHasUserValue("focusmanager.testmode"), hijack: ${HIJACK}, forced: window.browsingContext.forceAppWindowActive, closed: SessionStore.getClosedTabCountForWindow(window), saved: SessionStore.savedGroups.length, marked: document.querySelectorAll("tab[deepfox]").length })` }).then(r => r.value));
    assert.deepEqual(state, { tabs: [base + "/login"], groups: 0, testmode: false, hijack, forced: false, closed: 0, saved: 0, marked: 0 });
    const id = (await s.call("tabs.list"))[0].id;
    assert.equal((await s.call("page.eval", { tab: id, code: "document.getElementById('i').value + document.hasFocus.toString().includes('native')" })).value.startsWith("for you"), true);
    await assert.rejects(watcher.start(start), /already attached/);
    await watcher.stopAll();
  });

  await test("quitting: Firefox withdraws its invitation, and the agent hears about it", async () => {
    const { session: s } = await watcher.start(start);
    await s.call("tabs.open", { url: base + "/left-by-quit" });
    await sleep(2500); // let Firefox save the session with that tab in it
    const ended = new Promise(r => s.once("exit", r));
    s.call("browser.eval", { code: "Services.tm.dispatchToMainThread(() => Services.startup.quit(Ci.nsIAppStartup.eAttemptQuit)); true" }).catch(() => {});
    await ended;
    assert.match(s.endReason, /user closed Firefox/);
    await until("Firefox to exit", () => !alive(live.pid), 30000);
    assert.equal(liveFirefoxes().length, 0);
  });

  await test("closed Firefox: an agent opens it, and it outlives the agent", async () => {
    const { session: s, notes: n } = await A.start({ ...start, firefox_args: ["--headless"], url: base + "/started" });
    assert.match(n[0], /was closed, so it was started/);
    assert.equal(requests.findLast(r => r.url === "/started").url, "/started");
    const { pid } = s.info;
    const back = JSON.stringify(await s.call("tabs.list"));
    assert.match(back, /\/login/);
    assert.doesNotMatch(back, /left-by-quit/);
    await A.stopAll();
    await sleep(1000);
    assert.ok(alive(pid));
    const { session: again } = await A.start(start);
    assert.equal(again.info.pid, pid);
    again.call("browser.eval", { code: "Services.tm.dispatchToMainThread(() => Services.startup.quit(Ci.nsIAppStartup.eForceQuit)); true" }).catch(() => {});
    await until("it to exit", () => !alive(pid));
  });

  await test("a crash: the user's tabs come back, an agent's do not", async () => {
    const again = { ...start, firefox_args: ["--headless"] };
    const { session: s } = await A.start(again);
    await s.call("tabs.open", { url: base + "/left-by-crash" });
    await sleep(2500);
    execFileSync("taskkill", ["/PID", String(s.info.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    await until("the end of it", () => s.state === "ended" && !alive(s.info.pid));
    const { session: next } = await A.start(again);
    assert.notEqual(next.info.pid, s.info.pid);
    let state;
    const read = async () => JSON.parse((await next.call("browser.eval", { code: `JSON.stringify({ tabs: Core.windows({ all: true }).flatMap(w => [...w.gBrowser.tabs].map(t => t.linkedBrowser.currentURI.spec)), saved: SessionStore.savedGroups.map(g => g.name) })` })).value);
    // A tab that is being restored is still blank for a moment.
    await until("the user's tab to come back", async () => (state = await read()).tabs.includes(base + "/login"));
    assert.ok(!state.tabs.some(u => /left-by/.test(u)), JSON.stringify(state));
    assert.deepEqual(state.saved, []);
    next.call("browser.eval", { code: "Services.tm.dispatchToMainThread(() => Services.startup.quit(Ci.nsIAppStartup.eForceQuit)); true" }).catch(() => {});
    await until("it to exit", () => !alive(next.info.pid));
  });

  await test("uninstall: nothing is left behind", async () => {
    assert.equal(uninstall({ firefox }).removed, true);
    assert.ok(!installedVersion(firefox));
    assert.ok(!fs.readdirSync(firefox).some(f => f.startsWith("deepfox")));
    assert.ok(!fs.existsSync(attachDir()));
    assert.deepEqual(fs.readdirSync(path.join(firefox, "defaults", "pref")), ["channel-prefs.js"]);
  });
  console.log(`${passed} passed${process.exitCode ? ", SOME FAILED" : ", 0 failed"}`);
} finally {
  for (const m of [A, B, watcher]) await m.stopAll();
  for (const p of procs) if (p.exitCode === null) spawn("taskkill", ["/PID", String(p.pid), "/T", "/F"], { windowsHide: true });
  site.closeAllConnections();
  site.close();
  await sleep(1500);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
process.exit();
