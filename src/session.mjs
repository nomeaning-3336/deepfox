// One running Firefox and the control channel to the agent inside it.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { UserError, LineBuffer, homeDir, log, debug, sleep, rmrf } from "./util.mjs";

const HANDSHAKE_TIMEOUT = 90000;
/** Once in a while Firefox never finishes starting; a second try does. */
const STUCK_AFTER = 25000;
// Matches every character outside printable ASCII; the wire format is ASCII
// JSON so both ends can frame on bytes.
const NON_ASCII = new RegExp("[" + String.fromCharCode(0x7f) + "-" + String.fromCharCode(0xffff) + "]", "g");
const asciiJSON = obj => JSON.stringify(obj).replace(NON_ASCII, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

const EXIT_REASONS = {
  86: "the focus guard could not be installed, so Firefox refused to open a visible window. Use a headless session, or start with activate: true to allow normal focus behaviour.",
  87: 'the Google session copied into this clone could not be removed, so Firefox refused to run it. Use profile_mode "persistent" or "temp".',
};

export class AgentError extends Error {
  constructor(error) {
    super(error.message);
    this.name = error.name ?? "AgentError";
    this.expected = !!error.expected;
    this.agentStack = error.stack;
    this.data = error.data;
  }
}

export class Session extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.id
   * @param {object} o.runtime        result of ensureRuntime()
   * @param {string} o.profileDir     folder Firefox runs on
   * @param {object} o.profile        description for session_list
   * @param {boolean} o.headless
   * @param {boolean} [o.activate]    allow the window to take focus
   * @param {boolean} [o.ephemeral]   delete profileDir when the session ends
   */
  constructor(o) {
    super();
    Object.assign(this, o);
    this.token = randomBytes(24).toString("hex");
    this.nextId = 1;
    this.pending = new Map();
    this.notices = [];
    this.state = "new";
    this.startedAt = null;
    this.info = null;
    this.dir = path.join(homeDir(), "sessions", this.id);
    this.logPath = path.join(this.dir, "firefox.log");
  }

  async start() {
    fs.mkdirSync(this.dir, { recursive: true });
    this.state = "starting";
    const hello = this.listen();
    const port = await this.listening;

    const control = {
      host: "127.0.0.1",
      port,
      token: this.token,
      session: this.id,
      headless: !!this.headless,
      activate: !!this.activate,
      window: this.window ?? null,
      prefs: this.prefs ?? {},
      network: this.network ?? {},
    };
    const args = ["-profile", this.profileDir, "-no-remote", "-wait-for-browser"];
    if (this.headless) {
      args.push("--headless");
      if (this.size) {
        args.push("--window-size", `${this.size.width},${this.size.height}`);
      }
    }
    if (this.privateWindow) {
      args.push("-private-window");
    }
    args.push(...(this.firefoxArgs ?? []));

    const env = { ...process.env, DEEPFOX_CONTROL: JSON.stringify(control), MOZ_CRASHREPORTER_DISABLE: "1" };
    // A profile handed over by a previous Firefox must not be reused via the
    // environment (set when Firefox restarts itself).
    delete env.XRE_PROFILE_PATH;
    delete env.XRE_PROFILE_LOCAL_PATH;
    delete env.MOZ_HEADLESS;
    if (this.headless && this.size) {
      env.MOZ_HEADLESS_WIDTH = String(this.size.width);
      env.MOZ_HEADLESS_HEIGHT = String(this.size.height);
    }

    const logFd = fs.openSync(this.logPath, "a");
    debug(`spawn ${this.runtime.exe} ${args.join(" ")}`);
    this.child = spawn(this.runtime.exe, args, {
      env,
      cwd: this.runtime.dir,
      stdio: ["ignore", logFd, logFd],
      windowsHide: true,
    });
    fs.closeSync(logFd);
    this.startedAt = Date.now();

    const exited = new Promise(resolve => {
      this.child.once("exit", (code, signal) => {
        this.exitCode = code;
        this.onExit(code, signal);
        resolve(code);
      });
      this.child.once("error", e => {
        this.spawnError = e;
        this.onExit(-1, null);
        resolve(-1);
      });
    });

    const patience = this.impatient ? STUCK_AFTER : HANDSHAKE_TIMEOUT;
    let timer;
    const timeout = new Promise(resolve => (timer = setTimeout(() => resolve("timeout"), patience)));
    const first = await Promise.race([hello, exited.then(() => "exit"), timeout]);
    clearTimeout(timer);
    if (first === "exit" || first === "timeout") {
      const reason =
        first === "timeout"
          ? `Firefox did not report in within ${patience / 1000} s`
          : this.spawnError
            ? `could not start Firefox: ${this.spawnError.message}`
            : (EXIT_REASONS[this.exitCode] ?? `Firefox exited during startup (code ${this.exitCode})`);
      await this.kill();
      this.cleanup();
      throw Object.assign(new UserError(`Session failed to start: ${reason}${this.logTail()}`), { stuck: first === "timeout" });
    }
    this.info = first;
    this.state = "running";
    try {
      this.readyInfo = await this.call("agent.ready", {}, { timeout: patience });
    } catch (e) {
      const { starting } = await this.call("agent.info", {}, { timeout: 2000 }).catch(() => ({}));
      await this.stop();
      const windows = starting ? ` (windows: ${starting.join(", ") || "none"})` : "";
      throw Object.assign(new UserError(`Firefox connected but did not finish starting: ${e.message}${windows}${this.logTail()}`), { stuck: true });
    }
    if (this.url) {
      try {
        await this.call("tabs.navigate", { url: this.url });
      } catch (e) {
        await this.stop();
        throw e;
      }
    }
    return this;
  }

  /** Accept exactly one authenticated connection from the agent. */
  listen() {
    let resolveHello;
    const hello = new Promise(r => (resolveHello = r));
    this.server = net.createServer(socket => {
      socket.setNoDelay(true);
      socket.setTimeout(10000, () => socket.destroy());
      let authed = false;
      socket.setEncoding("latin1");
      const lines = new LineBuffer(line => {
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (!authed) {
          if (msg.hello?.token === this.token && !this.socket) {
            authed = true;
            socket.setTimeout(0);
            this.socket = socket;
            resolveHello(msg.hello);
          } else {
            socket.destroy();
          }
          return;
        }
        this.onMessage(msg);
      });
      socket.on("data", chunk => lines.push(chunk));
      socket.on("error", () => {});
      socket.on("close", () => {
        if (this.socket === socket) {
          this.socket = null;
          this.failPending(new UserError("The browser session ended."));
        }
      });
    });
    this.listening = new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => resolve(this.server.address().port));
    });
    return hello;
  }

  onMessage(msg) {
    if (msg.event) {
      this.onEvent(msg.event, msg.data ?? {});
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) {
      return;
    }
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) {
      p.reject(new AgentError(msg.error));
    } else {
      p.resolve(msg.result);
    }
  }

  onEvent(event, data) {
    if (event === "dialog") {
      this.notices.push({ event: "dialog", ...data, hint: "answer with dialog_handle" });
    } else if (event === "filechooser") {
      this.notices.push({ event: "file chooser requested by the page (cancelled)", ...data, hint: "attach files with upload_file" });
    } else if (event === "opened") {
      this.notices.push({ event: "the page opened a new tab (in the background)", ...data, hint: "tab_select it to work there" });
    } else if (event === "download") {
      this.notices.push({ event: "the page started a download (in the background)", ...data, hint: "downloads op wait says when it is finished" });
    }
    if (this.notices.length > 20) {
      this.notices.splice(0, this.notices.length - 20);
    }
    this.emit("agent-event", event, data);
  }

  /** Notices (dialogs, file choosers) that arrived since the last call. */
  drainNotices() {
    return this.notices.splice(0);
  }

  /** Invoke an agent method. */
  call(method, params = {}, { timeout = 120000 } = {}) {
    if (this.state !== "running" || !this.socket) {
      return Promise.reject(new UserError(`Session ${this.id} is not running${this.endReason ? ` (${this.endReason})` : ""}. Start a new one with session_start.`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new UserError(`${method} did not finish within ${timeout / 1000} s. The browser may be busy or blocked by a modal dialog (see dialog_handle).`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(asciiJSON({ id, method, params }) + "\n", "latin1");
    });
  }

  failPending(error) {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
  }

  onExit(code) {
    if (this.state === "ended") {
      return;
    }
    const wasRunning = this.state === "running";
    this.state = "ended";
    this.endReason = this.stopping ? "stopped" : `Firefox exited (code ${code}); the window may have been closed`;
    this.failPending(new UserError(`The browser session ended: ${this.endReason}.`));
    try {
      this.server?.close();
    } catch {}
    try {
      this.socket?.destroy();
    } catch {}
    if (wasRunning) {
      this.cleanup();
    }
    this.emit("exit", code);
  }

  logTail(lines = 12) {
    try {
      const text = fs.readFileSync(this.logPath, "utf8").trim();
      if (!text) {
        return "";
      }
      return `\nLast output from Firefox (${this.logPath}):\n` + text.split(/\r?\n/).slice(-lines).join("\n");
    } catch {
      return "";
    }
  }

  async kill() {
    const pid = this.child?.pid;
    if (!pid || this.child.exitCode !== null) {
      return;
    }
    await new Promise(resolve => {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => resolve());
    });
    for (let i = 0; i < 50 && this.child.exitCode === null; i++) {
      await sleep(100);
    }
  }

  /** Quit Firefox cleanly; force it if it will not go. */
  async stop() {
    if (this.state === "ended") {
      return;
    }
    this.stopping = true;
    const exited = new Promise(resolve => {
      if (this.child.exitCode !== null) {
        resolve();
      } else {
        this.child.once("exit", resolve);
      }
    });
    if (this.ephemeral) {
      // The profile is about to be deleted, so there is nothing to put in
      // order, except for traffic still being written to a capture folder.
      if (this.state === "running" && this.socket) {
        await this.call("net.capture", { stop: true }, { timeout: 5000 }).catch(() => {});
      }
      this.child.kill();
    } else if (this.state === "running" && this.socket) {
      await this.call("agent.quit", {}, { timeout: 5000 }).catch(() => {});
    }
    const done = await Promise.race([exited.then(() => true), sleep(15000).then(() => false)]);
    if (!done) {
      debug(`session ${this.id}: Firefox did not quit in time, killing it`);
      await this.kill();
    }
    this.onExit(this.child.exitCode ?? 0);
    this.cleanup();
  }

  cleanup() {
    if (this.cleaned) {
      return;
    }
    this.cleaned = true;
    if (this.ephemeral) {
      // Firefox's child processes may hold files for a moment after exit.
      this.gone = (async () => {
        for (let i = 0; i < 40 && !rmrf(this.profileDir); i++) {
          await sleep(150);
        }
      })();
    }
  }

  describe() {
    const d = {
      session: this.id,
      state: this.state,
      mode: this.headless ? "headless" : this.activate ? "visible (normal focus)" : "visible (background, never takes focus)",
      profile: this.profile,
      firefox: this.runtime.version,
      pid: this.info?.pid ?? null,
      started: this.startedAt ? new Date(this.startedAt).toISOString() : null,
      log: this.logPath,
    };
    if (this.endReason) {
      d.ended = this.endReason;
    }
    return d;
  }
}

export function newSessionId() {
  return "s" + randomBytes(3).toString("hex");
}

export { log };
