#!/usr/bin/env node
// deepfox command line: starts the MCP server (HTTP on loopback, or stdio)
// and, unless told otherwise, a Firefox session to go with it.
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { SessionManager, PROFILE_MODES } from "../src/manager.mjs";
import { McpServer } from "../src/mcp.mjs";
import { buildTools } from "../src/tools.mjs";
import { ensureRuntime, removeRuntimes } from "../src/runtime.mjs";
import { sweepProfiles } from "../src/profiles.mjs";
import { install, uninstall } from "../src/attach.mjs";
import { VERSION, UserError, configureLog, log, homeDir, rmrf } from "../src/util.mjs";

const HELP = `deepfox ${VERSION} - Firefox, on your profiles, for agents

Usage
  deepfox [options] [url]        start the MCP server on http://127.0.0.1:<port>/mcp
                                 and open a Firefox session (visible, in the background)
  deepfox --stdio [options]      speak MCP on stdin/stdout (for clients that spawn the
                                 server); the browser starts on the first tool call
  deepfox install                let agents work inside your own Firefox (profile mode
                                 "attach"); asks for administrator rights once
  deepfox uninstall              undo that
  deepfox profiles               list Firefox profiles
  deepfox doctor                 check the installation end to end
  deepfox clean                  delete deepfox's Firefox runtime copy and leftover clones

Server
  --port <n>            HTTP port (default 7345, 0 = any free port)
  --token <t|auto>      bearer token (default: auto generates one; printed at startup)
  --stdio               MCP over stdio instead of HTTP
  --no-session          do not start a browser until a tool needs one

Session defaults (each can also be chosen per session with the session_start tool)
  --profile <name|path> profile to use (default: Firefox's default profile)
  --profile-mode <m>    attach | auto | direct | clone | persistent | temp   (default auto)
  --headless            no window at all
  --visible             a normal window that never takes focus (default without --stdio)
  --monitor <n>         put the window on monitor n (1 = primary)
  --window <x,y,w,h>    window position and size in screen pixels
  --size <WxH>          headless viewport, e.g. 1920x1080
  --proxy <url>         send page traffic through a proxy, e.g. http://127.0.0.1:8080
  --capture-dir <dir>   write every request/response to this folder
  --private             start in a private window
  --activate            let the visible window take focus like a normal app

Other
  --firefox <dir>       Firefox install to use (default: the installed Firefox)
  --home <dir>          where deepfox keeps its runtime, clones and logs
  --verbose             debug logging
  -h, --help            this text
  -v, --version

Connect an agent
  claude mcp add --transport http deepfox http://127.0.0.1:7345/mcp
  claude mcp add deepfox -- node "${path.resolve(process.argv[1] ?? "bin/deepfox.mjs")}" --stdio
`;

function parseArgs(argv) {
  const o = { defaults: {}, positional: [] };
  const need = (i, flag) => {
    if (i >= argv.length || argv[i].startsWith("--")) {
      throw new UserError(`${flag} needs a value`);
    }
    return argv[i];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "-h":
      case "--help":
        o.help = true;
        break;
      case "-v":
      case "--version":
        o.version = true;
        break;
      case "--stdio":
        o.stdio = true;
        break;
      case "--no-session":
        o.noSession = true;
        break;
      case "--verbose":
        o.verbose = true;
        break;
      case "--port":
        o.port = Number(need(++i, a));
        break;
      case "--token":
        o.token = need(++i, a);
        break;
      case "--home":
        process.env.DEEPFOX_HOME = path.resolve(need(++i, a));
        break;
      case "--firefox":
        o.defaults.firefox = need(++i, a);
        break;
      case "--profile":
        o.defaults.profile = need(++i, a);
        break;
      case "--profile-mode":
        o.defaults.profile_mode = need(++i, a);
        break;
      case "--headless":
        o.defaults.visible = false;
        break;
      case "--visible":
        o.defaults.visible = true;
        break;
      case "--monitor":
        o.defaults.window = { ...(o.defaults.window ?? {}), monitor: Number(need(++i, a)) };
        break;
      case "--window": {
        const [x, y, width, height] = need(++i, a).split(",").map(Number);
        if ([x, y, width, height].some(n => !Number.isFinite(n))) {
          throw new UserError("--window expects x,y,width,height");
        }
        o.defaults.window = { ...(o.defaults.window ?? {}), x, y, width, height };
        break;
      }
      case "--size":
        o.defaults.size = need(++i, a);
        break;
      case "--proxy":
        o.defaults.proxy = need(++i, a);
        break;
      case "--capture-dir":
        o.defaults.capture_dir = path.resolve(need(++i, a));
        break;
      case "--private":
        o.defaults.private = true;
        break;
      case "--activate":
        o.defaults.activate = true;
        break;
      default:
        if (a.startsWith("-")) {
          throw new UserError(`unknown option ${a} (see deepfox --help)`);
        }
        o.positional.push(a);
    }
  }
  if (o.defaults.profile_mode && !PROFILE_MODES.includes(o.defaults.profile_mode)) {
    throw new UserError(`--profile-mode must be one of ${PROFILE_MODES.join(", ")}`);
  }
  return o;
}

async function doctor(manager) {
  const out = line => process.stdout.write(line + "\n");
  let ok = true;
  const step = async (name, fn) => {
    try {
      const detail = await fn();
      out(`  ok    ${name}${detail ? ": " + detail : ""}`);
      return true;
    } catch (e) {
      ok = false;
      out(`  FAIL  ${name}: ${e.message}`);
      return false;
    }
  };
  out(`deepfox ${VERSION} doctor`);
  let runtime;
  await step("Firefox runtime", () => {
    runtime = ensureRuntime({ firefox: manager.defaults.firefox });
    return `Firefox ${runtime.version} (${runtime.buildID}) from ${runtime.source}`;
  });
  await step("profiles", () => {
    const list = manager.profiles();
    const def = list.find(p => p.default);
    return `${list.length} found, default "${def?.name ?? "?"}"${def?.inUse ? " (in use by a running Firefox)" : ""}`;
  });
  if (runtime) {
    let session;
    if (
      await step("headless session on a temporary profile", async () => {
        ({ session } = await manager.start({ profile_mode: "temp", visible: false }));
        const info = await session.call("agent.info", {});
        return `agent connected, pid ${info.pid}`;
      })
    ) {
      await step("page load, snapshot and script", async () => {
        const html = "data:text/html,<title>deepfox doctor</title><button id=b onclick=\"document.title='clicked'\">Press</button>";
        await session.call("tabs.navigate", { url: html });
        const snap = await session.call("page.snapshot", {});
        const ref = /\[(e\d+)\] button "Press"/.exec(snap.snapshot)?.[1];
        if (!ref) {
          throw new Error("button not found in snapshot");
        }
        await session.call("page.click", { ref });
        const r = await session.call("page.eval", { code: "document.title" });
        if (r.value !== "clicked") {
          throw new Error(`click had no effect (title is ${JSON.stringify(r.value)})`);
        }
        return "trusted click delivered";
      });
      await step("stop session", async () => {
        await session.stop();
      });
    }
  }
  out(ok ? "all checks passed" : "some checks failed");
  return ok ? 0 : 1;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`deepfox: ${e.message}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (opts.version) {
    process.stdout.write(VERSION + "\n");
    return 0;
  }
  if (process.platform !== "win32") {
    process.stderr.write("deepfox currently supports Windows only.\n");
    return 1;
  }
  configureLog({ verbose: !!opts.verbose });

  const command = ["install", "uninstall", "profiles", "doctor", "clean"].includes(opts.positional[0]) ? opts.positional.shift() : null;
  const manager = new SessionManager(opts.defaults);

  if (command === "install") {
    const { dir, changed } = install(manager.defaults);
    process.stdout.write(changed ? `installed in ${dir}\nRestart Firefox once to start using it.\n` : `already installed in ${dir}\n`);
    return 0;
  }
  if (command === "uninstall") {
    const { dir, removed } = uninstall(manager.defaults);
    process.stdout.write(`${removed ? "removed from" : "was not installed in"} ${dir}\n${removed ? "Firefox drops it at its next restart.\n" : ""}`);
    return 0;
  }
  if (command === "profiles") {
    for (const p of manager.profiles()) {
      const flags = [p.default ? "default" : null, p.inUse ? "in use" : null].filter(Boolean).join(", ");
      process.stdout.write(`${p.name.padEnd(22)} ${flags.padEnd(16)} ${p.path}${p.displayName ? `   ("${p.displayName}")` : ""}\n`);
    }
    return 0;
  }
  if (command === "clean") {
    const removedProfiles = sweepProfiles([], { minAgeMs: 0 });
    const removedRuntime = removeRuntimes();
    rmrf(path.join(homeDir(), "template"));
    rmrf(path.join(homeDir(), "sessions"));
    process.stdout.write(`removed ${removedProfiles} leftover profile copies${removedRuntime ? ", the Firefox runtime copy" : ""} and session logs from ${homeDir()}\n`);
    return 0;
  }
  if (command === "doctor") {
    const code = await doctor(manager);
    await manager.stopAll();
    return code;
  }

  // Sessions default to a visible background window when a person starts
  // deepfox, and to headless when an agent client spawns it over stdio.
  if (manager.defaults.visible === undefined) {
    manager.defaults.visible = !opts.stdio;
  }
  if (opts.positional[0]) {
    manager.defaults.url = opts.positional[0];
  }

  let shuttingDown = false;
  const shutdown = async code => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    log("shutting down");
    // Never hang on exit: Firefox quits on its own when the control
    // connection drops.
    const timer = setTimeout(() => process.exit(code), 20000);
    timer.unref();
    await manager.stopAll().catch(() => {});
    process.exit(code);
  };
  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
  process.on("SIGHUP", () => shutdown(0));
  process.on("uncaughtException", e => {
    log(`unexpected error: ${e.stack ?? e}`);
  });
  process.on("unhandledRejection", e => {
    log(`unexpected rejection: ${e?.stack ?? e}`);
  });

  sweepProfiles([]);
  manager.warmUp = true;
  const mcp = new McpServer({ tools: buildTools(manager) });

  if (opts.stdio) {
    mcp.serveStdio({ onClose: () => shutdown(0) });
    log(`MCP server ready on stdio (${mcp.toolList.length} tools)`);
  } else {
    let token = opts.token ?? process.env.DEEPFOX_TOKEN ?? "auto";
    if (token === "auto") {
      token = randomBytes(18).toString("base64url");
    }
    let served;
    try {
      served = await mcp.serveHttp({
        port: opts.port ?? 7345,
        token,
        status: () => ({ sessions: manager.running().length }),
      });
    } catch (e) {
      process.stderr.write(`deepfox: ${e.message}\n`);
      return 1;
    }
    fs.mkdirSync(homeDir(), { recursive: true });
    fs.writeFileSync(path.join(homeDir(), "server.json"), JSON.stringify({ url: served.url, pid: process.pid, token: token ? "(set)" : null, started: new Date().toISOString() }, null, 1));
    process.stdout.write(
      `\ndeepfox MCP server: ${served.url}\n` +
        (token ? `bearer token:       ${token}\n` : "") +
        `connect an agent:   claude mcp add --transport http deepfox ${served.url}${token ? ` --header "Authorization: Bearer ${token}"` : ""}\n` +
        `tools:              ${mcp.toolList.length}\n\n`
    );
  }

  if (!opts.noSession && !opts.stdio) {
    try {
      const { session, notes } = await manager.start({});
      const d = session.describe();
      log(`browser ready: ${d.mode}, profile "${d.profile.name}" (${d.profile.mode}), pid ${d.pid}`);
      for (const n of notes) {
        log(n);
      }
      session.on("exit", () => log(`session ${session.id} ended (${session.endReason}); the MCP server keeps running and starts a new browser on demand. Ctrl+C to exit.`));
    } catch (e) {
      log(`could not start the browser: ${e.message}`);
      log("the MCP server is running; agents can start a session with session_start");
    }
  }
  return null; // keep running
}

main().then(
  code => {
    if (code !== null && code !== undefined) {
      process.exit(code);
    }
  },
  e => {
    process.stderr.write(`deepfox: ${e instanceof UserError ? e.message : (e.stack ?? e)}\n`);
    process.exit(1);
  }
);
