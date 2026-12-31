// Session lifecycle: turns "start a browser on profile X" into a running
// Session, and hands tools the session they should talk to.
import path from "node:path";
import { ensureRuntime, findFirefox } from "./runtime.mjs";
import { resolveProfile, listProfiles, isProfileLocked, cloneProfile, persistentProfile } from "./profiles.mjs";
import { LEAN_PREFS, prepareTemplate, warmProfile } from "./template.mjs";
import { Session, newSessionId } from "./session.mjs";
import { AttachedSession, agentVersion, findOrStart, liveFirefoxes } from "./attach.mjs";
import { UserError, log, mb } from "./util.mjs";

export const PROFILE_MODES = ["attach", "auto", "direct", "clone", "persistent", "temp"];

function parseSize(size) {
  if (!size) {
    return null;
  }
  if (typeof size === "object") {
    return { width: Number(size.width), height: Number(size.height) };
  }
  const m = /^(\d+)\s*[x,]\s*(\d+)$/i.exec(String(size));
  if (!m) {
    throw new UserError(`size must look like 1366x768, got "${size}"`);
  }
  return { width: Number(m[1]), height: Number(m[2]) };
}

export class SessionManager {
  /**
   * @param {object} defaults  options applied to sessions that do not specify
   *                           them (from the command line / environment)
   */
  constructor(defaults = {}) {
    this.defaults = defaults;
    this.sessions = new Map();
    this.currentId = null;
    this.starting = null;
    this.runtime = null;
    /** Set by servers, which live long enough to prepare the next start. */
    this.warmUp = false;
  }

  getRuntime() {
    // Re-checked on every start: picks up a Firefox update and agent changes.
    this.runtime = ensureRuntime({ firefox: this.defaults.firefox });
    return this.runtime;
  }

  profiles() {
    let firefoxDir;
    try {
      // Only discover Firefox here; do not prepare/copy the runtime just to
      // list profiles.
      firefoxDir = this.runtime?.source ?? findFirefox(this.defaults.firefox);
    } catch {}
    return listProfiles({ firefoxDir });
  }

  running() {
    return [...this.sessions.values()].filter(s => s.state === "running");
  }

  /**
   * Start a session.
   *   profile       name/folder/path; default: Firefox's default profile
   *   profile_mode  attach | auto | direct | clone | persistent | temp
   *   visible       show a window (never takes focus) instead of headless
   */
  async start(options = {}, { again = false } = {}) {
    const o = { ...this.defaults, ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined && v !== null)) };
    const mode = o.profile_mode ?? "auto";
    if (!PROFILE_MODES.includes(mode)) throw new UserError(`profile_mode must be one of ${PROFILE_MODES.join(", ")}`);
    if (mode === "attach" || (mode === "auto" && this.isLive(o))) {
      return this.attach(o, options);
    }
    const runtime = this.getRuntime();
    const id = newSessionId();
    const headless = !o.visible;
    const notes = [];
    let profileDir;
    let ephemeral = false;
    let profile;

    if (mode === "temp") {
      profileDir = await warmProfile(id, runtime);
      ephemeral = true;
      profile = { name: "(temporary)", path: profileDir, mode: "temp" };
    } else {
      const found = mode === "persistent" ? persistentProfile(o.profile) : resolveProfile(o.profile, { firefoxDir: runtime.source });
      const locked = isProfileLocked(found.path);
      const alreadyOurs = this.running().find(s => s.profileDir.toLowerCase() === found.path.toLowerCase());
      if (alreadyOurs && mode !== "clone") {
        throw new UserError(`Profile "${found.name}" is already open in deepfox session ${alreadyOurs.id}. Use that session.`);
      }
      if (mode === "persistent" && locked) {
        throw new UserError(`The persistent profile "${found.name}" is open in another agent's session. Wait for it to finish, or use profile_mode "temp" if this task needs no login.`);
      }
      if (mode === "direct" && locked) {
        throw new UserError(
          `Profile "${found.name}" is in use by a running Firefox, and a profile can only be opened by one Firefox at a time. ` +
            `Use profile_mode "attach" to work inside that Firefox.`
        );
      }
      if (mode === "clone" || (mode === "auto" && locked)) {
        const clone = await cloneProfile(found, { storage: o.clone_storage ?? "light", id });
        profileDir = clone.path;
        ephemeral = true;
        profile = { name: found.name, path: found.path, mode: "clone", workingCopy: clone.path };
        if (mode === "auto") {
          notes.push(`Profile "${found.name}" is open in the user's own Firefox, so this session runs on a snapshot of it (${mb(clone.bytes)}). On-disk cookies, logins, extensions and settings are included; memory-only session cookies and unsaved state may be absent. Changes are not written back to the real profile.`);
        }
        notes.push('Google, Gmail and YouTube are signed out in this clone on purpose: sharing that session signs the user out of every Google account. If the task needs them, use profile_mode "attach".');
        if (clone.skippedBytes > 0) {
          notes.push(`Not copied: ${mb(clone.skippedBytes)} of caches${clone.skippedLargeSiteStores ? ` and ${clone.skippedLargeSiteStores} large site database(s)` : ""}. Use clone_storage "full" to include site databases.`);
        }
        if (clone.failedFiles) {
          notes.push(`${clone.failedFiles} file(s) were locked and could not be copied.`);
        }
      } else {
        profileDir = found.path;
        profile = { name: found.name, path: found.path, mode: mode === "persistent" ? mode : "direct" };
      }
    }

    const network = {};
    if (o.proxy) {
      network.proxy = typeof o.proxy === "string" ? { url: o.proxy } : { ...o.proxy };
    }
    if (o.capture_dir) {
      network.captureDir = path.resolve(o.capture_dir);
    }

    const session = new Session({
      id,
      runtime,
      profileDir,
      profile,
      ephemeral,
      impatient: mode === "temp" && !again,
      headless,
      activate: !!o.activate,
      window: o.window ?? (o.monitor ? { monitor: o.monitor } : null),
      size: parseSize(o.size),
      url: o.url,
      privateWindow: !!o.private,
      firefoxArgs: o.firefox_args,
      prefs: { ...(mode === "temp" ? LEAN_PREFS : ephemeral ? { "identity.fxaccounts.enabled": false } : {}), ...(o.prefs ?? {}) },
      network,
    });
    this.sessions.set(id, session);
    session.on("exit", () => {
      if (this.currentId === id) {
        this.currentId = this.running().at(-1)?.id ?? null;
      }
    });
    try {
      await session.start();
    } catch (e) {
      this.sessions.delete(id);
      if (e.stuck && session.impatient) {
        log(`${e.message.split("\n")[0]}; trying once more`);
        return this.start(options, { again: true });
      }
      throw e;
    }
    this.currentId = id;
    if (mode === "temp" && this.warmUp) {
      this.warmUp = false;
      setTimeout(() => prepareTemplate(runtime), 5000).unref();
    }
    log(`session ${id} started: Firefox ${runtime.version}, ${session.describe().mode}, profile ${profile.name} (${profile.mode})`);
    return { session, notes };
  }

  ownProfile(o) {
    let firefoxDir;
    try {
      firefoxDir = findFirefox(o.firefox);
    } catch {}
    return resolveProfile(o.profile, { firefoxDir });
  }

  /** Whether the user's Firefox is running and accepts agents. */
  isLive(o) {
    const { path: dir } = this.ownProfile(o);
    return liveFirefoxes().some(l => l.profile.toLowerCase() === dir.toLowerCase());
  }

  /** Work inside the user's own Firefox, starting it if it is closed. */
  async attach(o, asked = o) {
    const unsupported = ["prefs", "proxy", "capture_dir", "private", "window", "size"].filter(k => asked[k] !== undefined && asked[k] !== null);
    if (unsupported.length) {
      throw new UserError(`${unsupported.join(", ")} cannot be set for the user's own Firefox. Leave them out (your tabs there are muted already; for a proxy or capture use the network tools), or use another profile_mode.`);
    }
    const found = this.ownProfile(o);
    const open = this.running().find(s => s.profile.mode === "attach" && s.profile.path === found.path);
    if (open) {
      throw new UserError(`You are already attached to this Firefox in session ${open.id}. Use that session; tab_open gives you more tabs.`);
    }
    const { live, started } = await findOrStart(found, { firefox: o.firefox, args: o.firefox_args });
    const session = new AttachedSession({ id: newSessionId(), live, profile: { name: found.name, path: found.path, mode: "attach" }, headless: false, url: o.url });
    await session.start();
    this.sessions.set(session.id, session);
    session.on("exit", () => {
      if (this.currentId === session.id) {
        this.currentId = this.running().at(-1)?.id ?? null;
      }
    });
    this.currentId = session.id;
    log(`session ${session.id} attached to Firefox ${live.version} (pid ${live.pid}), profile ${found.name}`);
    return {
      session,
      notes: [
        (started ? "The user's Firefox was closed, so it was started. " : "") +
          "This is the user's own Firefox with all their logins: what you do there, you do as them. You work in background tabs of your own, muted and grouped as \"Deepfox\"; the tab the user is looking at does not change. " +
          "tab_list also shows the user's tabs: touch those only if the user asked for it. session_stop closes your tabs, never Firefox.",
        ...(live.agent === agentVersion() ? [] : ['This Firefox runs another version of deepfox than you do, so page_ask, browser_goal and other newer tools may not work in it. The user can fix that with "deepfox install" and a restart of Firefox.']),
      ],
    };
  }

  /**
   * The session a tool call should use: the one named, else the current
   * one, else a freshly started default session.
   */
  async resolve(id) {
    if (id) {
      const s = this.sessions.get(id);
      if (!s) {
        throw new UserError(`No session "${id}". Running sessions: ${this.running().map(x => x.id).join(", ") || "none"}.`);
      }
      if (s.state !== "running") {
        throw new UserError(`Session ${id} has ended (${s.endReason ?? s.state}). Start a new one with session_start.`);
      }
      return { session: s, notes: [] };
    }
    const current = this.currentId && this.sessions.get(this.currentId);
    if (current?.state === "running") {
      return { session: current, notes: [] };
    }
    const running = this.running();
    if (running.length) {
      this.currentId = running.at(-1).id;
      return { session: running.at(-1), notes: [] };
    }
    // Nothing is running: bring up the default session. Concurrent callers
    // share the same start.
    if (!this.starting) {
      this.starting = this.start({}).finally(() => (this.starting = null));
    }
    const { session, notes } = await this.starting;
    return { session, notes: [`Started browser session ${session.id} (${session.describe().mode}).`, ...notes] };
  }

  async stop(id) {
    const s = id ? this.sessions.get(id) : this.currentId ? this.sessions.get(this.currentId) : this.running().at(-1);
    if (!s) {
      throw new UserError(id ? `No session "${id}".` : "No session is running.");
    }
    await s.stop();
    return s;
  }

  /** Stop everything and see the throwaway profiles off the disk. */
  async stopAll() {
    await Promise.allSettled(this.running().map(s => s.stop()));
    await Promise.race([Promise.all([...this.sessions.values()].map(s => s.gone)), new Promise(r => setTimeout(r, 5000))]);
  }

  list() {
    return [...this.sessions.values()].map(s => ({ ...s.describe(), current: s.id === this.currentId || undefined }));
  }
}
