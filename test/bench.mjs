// How fast is deepfox? Every tool is called through the MCP server over stdio,
// the way an agent does, against local pages.  Nothing can be heard or seen.
//   node test/bench.mjs [temp|attach] [--json file]
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { ROOT } from "../src/util.mjs";
import { ensureRuntime } from "../src/runtime.mjs";
import { install, liveFirefoxes } from "../src/attach.mjs";

const mode = process.argv[2] === "attach" ? "attach" : "temp";
const jsonFile = process.argv.includes("--json") ? process.argv[process.argv.indexOf("--json") + 1] : null;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "deepfox-bench-"));

const row = i => `<tr><td>${i}</td><td><a href="/item/${i}">Order number ${i}</a></td><td>Customer ${i % 97}</td><td>${(i * 37) % 1000}.00 EUR</td><td><button onclick="this.dataset.n=1">Open</button></td></tr>`;
const table = n => `<!doctype html><meta charset=utf-8><title>Orders</title><h1>Orders</h1><input id=q placeholder="Search"><button id=b onclick="document.title='clicked'">Go</button><a id=next href="/small?next">Next page</a><table>${Array.from({ length: n }, (_, i) => row(i)).join("")}</table>`;
const site = http.createServer((q, r) => {
  r.setHeader("content-type", "text/html");
  const p = q.url.split("?")[0];
  r.end(p === "/large" ? table(700) : p === "/huge" ? table(4000) : p === "/late" ? table(3) + "<script>setTimeout(()=>{const d=document.createElement('p');d.id='late';d.textContent='it arrived';document.body.append(d);window.at=Date.now()},400)</script>" : table(5));
});
await new Promise(r => site.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${site.address().port}`;

function server(args = []) {
  const t0 = performance.now();
  const p = spawn(process.execPath, [path.join(ROOT, "bin", "deepfox.mjs"), "--stdio", "--profile-mode", "temp", ...args], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  let buf = "";
  let id = 0;
  const waiting = new Map();
  p.stdout.setEncoding("utf8");
  p.stdout.on("data", d => {
    buf += d;
    for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
      const m = JSON.parse(buf.slice(0, i));
      waiting.get(m.id)?.(m);
      waiting.delete(m.id);
    }
  });
  const rpc = (method, params = {}) => new Promise(r => (waiting.set(++id, r), p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")));
  const tool = async (name, args2 = {}) => {
    const r = (await rpc("tools/call", { name, arguments: args2 })).result;
    if (r.isError) throw new Error(`${name}: ${r.content[0].text}`);
    return r.content;
  };
  return { p, rpc, tool, t0 };
}

const results = {};
const record = (name, times, note = "") => {
  const s = [...times].sort((a, b) => a - b);
  results[name] = { median: +s[s.length >> 1].toFixed(1), worst: +s.at(-1).toFixed(1), note };
  console.log(`${name.padEnd(44)} ${results[name].median.toFixed(1).padStart(8)} ms   worst ${results[name].worst.toFixed(1).padStart(8)}   ${note}`);
};
async function time(name, n, fn, before = null, note) {
  const times = [];
  let out;
  for (let i = 0; i < n; i++) {
    if (before) await before(i);
    const t = performance.now();
    out = await fn(i);
    times.push(performance.now() - t);
  }
  record(name, times, note?.(out) ?? "");
}
const chars = c => `${c.reduce((n, x) => n + (x.text?.length ?? 0), 0)} chars`;
const cpu = pid => {
  // Processor seconds used so far by a Firefox and its children.
  const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", `$a=Get-CimInstance Win32_Process -Filter "Name='firefox.exe'"; $r=$a|?{$_.ProcessId -eq ${pid} -or $_.ParentProcessId -eq ${pid}}; ($r|measure KernelModeTime -Sum).Sum+($r|measure UserModeTime -Sum).Sum; ($r|measure WorkingSetSize -Sum).Sum`], { encoding: "utf8", windowsHide: true });
  const [ticks, bytes] = out.trim().split(/\s+/).map(Number);
  return { seconds: ticks / 1e7, mb: bytes / 1048576 };
};

let dummy = null;
try {
  const args = [];
  if (mode === "attach") {
    const firefox = path.join(tmp, "Mozilla Firefox");
    const profile = path.join(tmp, "profile");
    fs.cpSync(ensureRuntime().dir, firefox, { recursive: true });
    for (const f of ["deepfox.cfg", "deepfox", "deepfox-runtime.json", "defaults/pref/deepfox-autoconfig.js"]) fs.rmSync(path.join(firefox, f), { recursive: true, force: true });
    process.env.DEEPFOX_HOME = path.join(tmp, "home");
    install({ firefox });
    fs.mkdirSync(profile);
    fs.writeFileSync(path.join(profile, "user.js"), ['"browser.aboutwelcome.enabled", false', '"browser.preonboarding.enabled", false', '"termsofuse.bypassNotification", true', '"browser.shell.checkDefaultBrowser", false', '"media.volume_scale", "0.0"', '"datareporting.policy.dataSubmissionEnabled", false'].map(p => `user_pref(${p});`).join("\n"));
    dummy = spawn(path.join(firefox, "firefox.exe"), ["--headless", "-no-remote", "-profile", profile, `${base}/small`], { stdio: "ignore", windowsHide: true, env: { ...process.env, MOZ_CRASHREPORTER_DISABLE: "1" } });
    for (let i = 0; i < 300 && !liveFirefoxes().length; i++) await sleep(100);
    args.push("--firefox", firefox, "--profile", profile);
  }
  const start = mode === "attach" ? { profile_mode: "attach" } : { profile_mode: "temp", prefs: { "media.volume_scale": "0.0" } };

  console.log(`--- ${mode}`);
  const s = server(args);
  await s.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bench", version: "1" } });
  record("server process: spawn to first answer", [performance.now() - s.t0]);
  let info;
  await time("session_start", mode === "attach" ? 6 : 4, async () => (info = JSON.parse((await s.tool("session_start", start))[0].text)), async i => i && (await s.tool("session_stop")));
  await time("navigate, small page", 12, i => s.tool("navigate", { url: `${base}/small?${i}` }));
  await time("tab_open + load", 8, i => s.tool("tab_open", { url: `${base}/small?t${i}` }), async i => i && (await s.tool("tab_close")));
  await s.tool("tab_close");
  await s.tool("navigate", { url: `${base}/small` });
  await time("page_eval, trivial", 30, () => s.tool("page_eval", { code: "document.title" }));
  await time("page_snapshot, small page", 20, () => s.tool("page_snapshot"), null, chars);
  await time("page_query", 20, () => s.tool("page_query", { selector: "button" }), null, chars);
  await time("click, page stays", 20, () => s.tool("click", { selector: "#b" }));
  await time("fill", 20, i => s.tool("fill", { selector: "#q", value: `value ${i}` }));
  await time("type_text, 40 characters", 10, () => s.tool("type_text", { selector: "#q", text: "the quick brown fox jumps over a lazy dog", clear: true }));
  await time("press_key", 20, () => s.tool("press_key", { key: "Tab" }));
  await time("click, follows a link", 10, () => s.tool("click", { selector: "#next" }), () => s.tool("navigate", { url: `${base}/small` }));
  await time("screenshot", 10, () => s.tool("screenshot"));
  await time("wait_for, already true", 10, () => s.tool("wait_for", { selector: "#q" }));
  const lag = [];
  for (let i = 0; i < 6; i++) {
    await s.tool("navigate", { url: `${base}/late?${i}` });
    await s.tool("wait_for", { text: "it arrived" });
    lag.push(Date.now() - JSON.parse((await s.tool("page_eval", { code: "window.at" }))[0].text));
  }
  record("wait_for, delay after it became true", lag);
  await s.tool("navigate", { url: `${base}/large` });
  await time("page_snapshot, 3,500 elements", 8, () => s.tool("page_snapshot"), null, chars);
  await time("page_snapshot, same, all of it", 5, () => s.tool("page_snapshot", { max_chars: 500000 }), null, chars);
  await time("page_text, same", 8, () => s.tool("page_text"), null, chars);
  await time("click by text, same", 8, () => s.tool("click", { element_text: "Order number 650" }), () => s.tool("navigate", { url: `${base}/large` }));
  await s.tool("navigate", { url: `${base}/huge` });
  await time("page_snapshot, 28,000 elements", 5, () => s.tool("page_snapshot"), null, chars);
  await time("network_list", 10, () => s.tool("network_list"), null, chars);
  await s.tool("navigate", { url: `${base}/small` });
  const a = cpu(info.pid ?? dummy.pid);
  await sleep(8000);
  const b = cpu(info.pid ?? dummy.pid);
  results.idle = { cpuPercentOfOneCore: +(((b.seconds - a.seconds) / 8) * 100).toFixed(1), firefoxMB: Math.round(b.mb) };
  console.log(`idle with the session open`.padEnd(44), `${results.idle.cpuPercentOfOneCore} % of one core, Firefox ${results.idle.firefoxMB} MB`);
  await time("session_stop", 1, () => s.tool("session_stop"));
  s.p.stdin.end();
  if (jsonFile) fs.writeFileSync(jsonFile, JSON.stringify(results, null, 1));
} finally {
  if (dummy) execFileSync("taskkill", ["/PID", String(dummy.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  site.closeAllConnections();
  site.close();
  await sleep(2500);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
process.exit(0);
