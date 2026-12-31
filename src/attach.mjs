// Working inside the user's own Firefox: installing the agent next to it,
// finding or starting it, and the session that talks to it.
//
//   <Firefox>/defaults/pref/deepfox-attach.js    makes Firefox load the next file
//   <Firefox>/deepfox-attach.cfg                 starts the agent in the folder it names
//   <Firefox>/deepfox-<hash>/                    the agent; one folder per version
//   %LOCALAPPDATA%/deepfox/attach/live-<pid>.json  a running Firefox that accepts agents
//
// The agent has to be in Firefox's own folder: its page processes are sandboxed
// and can read code from nowhere else.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { ROOT, UserError, LineBuffer, homeDir, sleep, log, debug, rmrf } from "./util.mjs";
import { isProfileLocked } from "./profiles.mjs";
import { existingAutoConfig, findFirefox } from "./runtime.mjs";
import { Session } from "./session.mjs";

const AGENT_DIR = path.join(ROOT, "agent");
export const ATTACH_CFG = "deepfox-attach.cfg";
export const ATTACH_PREF = "deepfox-attach.js";
const START_TIMEOUT = 60000;
const INSTALL = `${path.join(ROOT, "deepfox.cmd")} install`;

export const attachDir = () => path.join(homeDir(), "attach");
const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

// ---------------------------------------------------------------- install
/**
 * Whoever can read live-<pid>.json can act as the user in their Firefox. The
 * parent folder may let other accounts in (sandbox users, for example), so
 * inherit nothing from it.
 */
function protect(dir) {
  const me = `${process.env.USERDOMAIN ?? os.hostname()}\\${os.userInfo().username}`;
  const full = [me, "*S-1-5-18", "*S-1-5-32-544"].map(who => `${who}:(OI)(CI)F`); // the user, SYSTEM, Administrators
  try {
    execFileSync("icacls.exe", [dir, "/inheritance:r", "/grant:r", ...full], { windowsHide: true, stdio: "ignore" });
  } catch {
    throw new UserError(`Could not restrict access to ${dir}, so it was not used.`);
  }
}

const agentFiles = () => fs.readdirSync(AGENT_DIR).filter(f => f.endsWith(".sys.mjs")).sort();

/** Folder name of the agent in this copy of deepfox. */
export function agentVersion() {
  const hash = createHash("sha256");
  for (const f of agentFiles()) {
    hash.update(f).update(fs.readFileSync(path.join(AGENT_DIR, f)));
  }
  return `deepfox-${hash.digest("hex").slice(0, 12)}`;
}

/** Folder name of the agent installed in a Firefox, or null. */
export function installedVersion(firefoxDir) {
  try {
    const name = /"(deepfox-[0-9a-f]+)"/.exec(fs.readFileSync(path.join(firefoxDir, ATTACH_CFG), "utf8"))[1];
    return fs.existsSync(path.join(firefoxDir, name)) && fs.existsSync(path.join(firefoxDir, "defaults", "pref", ATTACH_PREF)) ? name : null;
  } catch {
    return null;
  }
}

/**
 * Copy things into folders of the Firefox folder and remove others, as
 * administrator if needed. `copies` holds [what, folder to put it in].
 */
function change(dir, copies, removals) {
  try {
    const probe = path.join(dir, `.deepfox-${process.pid}`);
    fs.writeFileSync(probe, "");
    fs.rmSync(probe);
  } catch {
    log("Windows will ask for permission to change the Firefox folder");
    const q = p => `'${p.replace(/'/g, "''")}'`;
    const script = [
      "$ErrorActionPreference='Stop'",
      ...copies.map(([from, to]) => `Copy-Item -Recurse -Force -LiteralPath ${q(from)} -Destination ${q(to)}`),
      ...removals.map(p => `Remove-Item -Recurse -Force -LiteralPath ${q(p)}`),
    ].join("; ");
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    try {
      execFileSync(
        "powershell.exe",
        ["-NoProfile", "-Command", `$p = Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList '-NoProfile','-EncodedCommand','${encoded}'; exit $p.ExitCode`],
        { windowsHide: true, stdio: "ignore" }
      );
    } catch {
      throw new UserError(`The Firefox folder was not changed: permission was declined or the copy failed (${dir}).`);
    }
    return;
  }
  copies.forEach(([from, to]) => fs.cpSync(from, path.join(to, path.basename(from)), { recursive: true }));
  removals.forEach(p => fs.rmSync(p, { recursive: true, force: true }));
}

const versionsIn = dir => fs.readdirSync(dir).filter(f => /^deepfox-[0-9a-f]{12}$/.test(f));

export function install({ firefox } = {}) {
  const dir = findFirefox(firefox);
  const theirs = existingAutoConfig(dir);
  if (theirs) {
    throw new UserError(`This Firefox already has an AutoConfig file (${theirs.prefFile} -> ${theirs.cfgName}). Only one can be active, so deepfox was not installed.`);
  }
  fs.mkdirSync(attachDir(), { recursive: true });
  protect(attachDir());
  const version = agentVersion();
  const previous = installedVersion(dir);
  if (previous === version) {
    return { dir, changed: false };
  }
  const staged = path.join(attachDir(), "install");
  rmrf(staged);
  fs.mkdirSync(path.join(staged, version), { recursive: true });
  for (const f of agentFiles()) {
    fs.copyFileSync(path.join(AGENT_DIR, f), path.join(staged, version, f));
  }
  const fill = { "@HOME@": attachDir(), "@AGENT@": version };
  fs.writeFileSync(path.join(staged, ATTACH_CFG), fs.readFileSync(path.join(AGENT_DIR, "attach.cfg"), "utf8").replace(/"(@[A-Z]+@)"/g, (_, key) => JSON.stringify(fill[key])));
  fs.copyFileSync(path.join(AGENT_DIR, "attach.js"), path.join(staged, ATTACH_PREF));
  // The agent first, so that no start finds a loader without it. A running
  // Firefox may still need the previous version; only older ones go.
  change(
    dir,
    [
      [path.join(staged, version), dir],
      [path.join(staged, ATTACH_CFG), dir],
      [path.join(staged, ATTACH_PREF), path.join(dir, "defaults", "pref")],
    ],
    versionsIn(dir).filter(v => v !== version && v !== previous).map(v => path.join(dir, v))
  );
  rmrf(staged);
  if (installedVersion(dir) !== version) {
    throw new UserError(`The files did not arrive in ${dir}.`);
  }
  return { dir, changed: true };
}

export function uninstall({ firefox } = {}) {
  const dir = findFirefox(firefox);
  const present = [path.join("defaults", "pref", ATTACH_PREF), ATTACH_CFG, ...versionsIn(dir)].map(f => path.join(dir, f)).filter(f => fs.existsSync(f));
  if (present.length) {
    change(dir, [], present);
  }
  if (!liveFirefoxes().length) {
    rmrf(attachDir());
  }
  return { dir, removed: present.length > 0 };
}

// --------------------------------------------------------------- discovery
function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

/** Running Firefoxes that accept agents. */
export function liveFirefoxes() {
  const out = [];
  let names = [];
  try {
    names = fs.readdirSync(attachDir()).filter(f => /^live-\d+\.json$/.test(f));
  } catch {}
  for (const name of names) {
    const file = path.join(attachDir(), name);
    try {
      const live = JSON.parse(fs.readFileSync(file, "utf8"));
      if (isRunning(live.pid)) {
        out.push({ ...live, file });
      } else {
        fs.rmSync(file, { force: true });
      }
    } catch (e) {
      debug(`ignoring ${file}: ${e.message}`);
    }
  }
  return out;
}

/** The user's running Firefox on `profile`, started if it is closed. */
export async function findOrStart(profile, { firefox, args = [] } = {}) {
  const find = () => liveFirefoxes().find(l => samePath(l.profile, profile.path));
  const dir = findFirefox(firefox);
  const installed = installedVersion(dir);
  // A Firefox that holds the profile but takes no agents may just be starting
  // or closing; give it a moment to do either.
  for (const deadline = Date.now() + 10000; ; await sleep(200)) {
    const live = find();
    if (live) {
      return { live, started: false };
    }
    if (!installed || !isProfileLocked(profile.path) || Date.now() > deadline) {
      break;
    }
  }
  if (isProfileLocked(profile.path)) {
    throw new UserError(
      installed
        ? `The user's Firefox is running but was started before deepfox was installed or updated in it. Ask the user to restart Firefox once (menu > Exit, then open it again).`
        : `The user's Firefox does not have deepfox installed. Ask the user to run "${INSTALL}" and restart Firefox once.`
    );
  }
  if (!installed) {
    throw new UserError(`The user's Firefox does not have deepfox installed. Ask the user to run "${INSTALL}".`);
  }
  const env = { ...process.env };
  delete env.DEEPFOX_CONTROL;
  delete env.XRE_PROFILE_PATH;
  delete env.XRE_PROFILE_LOCAL_PATH;
  // Detached: this Firefox is the user's and outlives us.
  const child = spawn(path.join(dir, "firefox.exe"), [...(profile.default ? [] : ["-profile", profile.path]), ...args], { env, detached: true, stdio: "ignore" });
  let failed = null;
  child.on("error", e => (failed = e));
  child.unref();
  for (const deadline = Date.now() + START_TIMEOUT; Date.now() < deadline; await sleep(200)) {
    if (failed) {
      throw new UserError(`Could not start Firefox: ${failed.message}`);
    }
    const live = find();
    if (live) {
      return { live, started: true };
    }
  }
  throw new UserError(`Firefox was started but did not accept agents within ${START_TIMEOUT / 1000} s. It may be showing a question or a profile chooser.`);
}

// ----------------------------------------------------------------- session
/** A connection to the user's Firefox. Ending it never closes the browser. */
export class AttachedSession extends Session {
  async start() {
    this.state = "starting";
    this.startedAt = Date.now();
    this.runtime = { version: this.live.version };
    const socket = net.connect({ host: "127.0.0.1", port: this.live.port });
    socket.setNoDelay(true);
    socket.setEncoding("latin1");
    this.info = await new Promise((resolve, reject) => {
      const fail = why => reject(new UserError(`Could not connect to the user's Firefox: ${why}.`));
      const timer = setTimeout(() => {
        socket.destroy();
        fail("no answer within 15 s");
      }, 15000);
      const lines = new LineBuffer(line => {
        const msg = JSON.parse(line);
        if (msg.hello) {
          clearTimeout(timer);
          resolve(msg.hello);
        } else {
          this.onMessage(msg);
        }
      });
      socket.on("data", chunk => lines.push(chunk));
      socket.on("error", e => {
        if (e.code === "ECONNREFUSED") {
          // Left behind by a Firefox that crashed, its process id reused.
          fs.rmSync(this.live.file, { force: true });
        }
        fail(e.message);
      });
      socket.on("close", () => {
        fail("it closed the connection");
        this.onExit();
      });
      socket.write(JSON.stringify({ hello: { token: this.live.token } }) + "\n");
    });
    this.socket = socket;
    this.state = "running";
    try {
      this.readyInfo = await this.call("agent.ready", {}, { timeout: 60000 });
      if (this.url) {
        await this.call("tabs.open", { url: this.url });
      }
    } catch (e) {
      await this.stop();
      throw new UserError(`Connected to the user's Firefox, but it did not get ready: ${e.message}`);
    }
    return this;
  }

  /** Until Firefox is restarted after an update, its agent is an older one. */
  async call(method, params, options) {
    try {
      return await super.call(method, params, options);
    } catch (e) {
      if (/^unknown method/.test(e.message)) {
        throw new UserError(`The user's Firefox still runs an older deepfox, which cannot do this. Ask the user to run "${INSTALL}" and restart Firefox. Until then use page_snapshot, page_text and click.`);
      }
      throw e;
    }
  }

  onExit() {
    if (this.state === "ended") {
      return;
    }
    this.state = "ended";
    this.endReason = this.stopping ? "stopped; the user's Firefox keeps running" : "the user closed Firefox";
    this.failPending(new UserError(`The browser session ended: ${this.endReason}.`));
    this.emit("exit", 0);
  }

  async stop() {
    if (this.state === "ended") {
      return;
    }
    this.stopping = true;
    if (this.state === "running") {
      await this.call("agent.leave", {}, { timeout: 5000 }).catch(() => {});
    }
    this.socket?.destroy();
    this.onExit();
  }

  describe() {
    return { ...super.describe(), mode: "attached to the user's own Firefox", log: undefined };
  }
}
