// The instrumented Firefox runtime.
//
// deepfox never modifies the installed Firefox. It keeps a private copy of
// the install directory (the same signed binaries) and adds three things:
//
//   defaults/pref/deepfox-autoconfig.js   tells Firefox to load deepfox.cfg
//   deepfox.cfg                           AutoConfig bootstrap (privileged JS)
//   deepfox/*.sys.mjs                     the in-process agent
//
// The copy is rebuilt whenever the installed Firefox changes version, so a
// profile is never opened by a different build than the user's own.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { ROOT, UserError, homeDir, log, debug, parseIni, rmrf, freeBytes, mb } from "./util.mjs";

const AGENT_DIR = path.join(ROOT, "agent");
const MARKER = "deepfox-runtime.json";

// Not needed to run, and none of it should ever execute from the copy.
const SKIP_NAMES = new Set([
  "uninstall",
  "maintenanceservice.exe",
  "maintenanceservice_installer.exe",
  "updater.exe",
  "updater.ini",
  "default-browser-agent.exe",
  "install.log",
  "installation_telemetry.json",
  "postsigningdata",
  "precomplete",
  "removed-files",
  // For the user's own Firefox (src/attach.mjs); the copy has its own agent.
  "deepfox-attach.cfg",
  "deepfox-attach.js",
]);
const SKIP_AGENT = /^deepfox-[0-9a-f]{12}$/;

function registryInstallDirs() {
  const dirs = [];
  for (const root of ["HKLM", "HKCU"]) {
    for (const key of [`${root}\\SOFTWARE\\Mozilla\\Mozilla Firefox`, `${root}\\SOFTWARE\\WOW6432Node\\Mozilla\\Mozilla Firefox`]) {
      try {
        const out = execFileSync("reg", ["query", key, "/s", "/v", "Install Directory"], {
          encoding: "utf8",
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
        });
        for (const m of out.matchAll(/Install Directory\s+REG_SZ\s+(.+)/g)) {
          dirs.push(m[1].trim());
        }
      } catch {}
    }
  }
  return dirs;
}

/** Locate the Firefox install to instrument. `explicit` may be a dir or firefox.exe. */
export function findFirefox(explicit) {
  const candidates = [];
  const add = p => {
    if (!p) {
      return;
    }
    p = path.resolve(p);
    if (p.toLowerCase().endsWith(".exe")) {
      p = path.dirname(p);
    }
    if (!candidates.includes(p)) {
      candidates.push(p);
    }
  };
  const hasInstall = dir => fs.existsSync(path.join(dir, "firefox.exe")) && fs.existsSync(path.join(dir, "xul.dll"));
  if (explicit || process.env.DEEPFOX_FIREFOX) {
    add(explicit || process.env.DEEPFOX_FIREFOX);
  } else {
    add(path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Mozilla Firefox"));
    add(path.join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Mozilla Firefox"));
    add(path.join(process.env.LOCALAPPDATA ?? "", "Mozilla Firefox"));
    // Standard locations cover almost every install; avoid four synchronous
    // `reg query` subprocesses when one of them already has Firefox.
    for (const dir of candidates) {
      if (hasInstall(dir)) {
        return dir;
      }
    }
    registryInstallDirs().forEach(add);
  }
  for (const dir of candidates) {
    if (hasInstall(dir)) {
      return dir;
    }
  }
  throw new UserError(
    explicit
      ? `No Firefox found at ${explicit} (expected firefox.exe and xul.dll there).`
      : "Firefox does not appear to be installed. Install it, or point deepfox at it with --firefox <dir> / DEEPFOX_FIREFOX."
  );
}

export function firefoxBuild(dir) {
  const ini = parseIni(fs.readFileSync(path.join(dir, "application.ini"), "utf8"));
  const app = ini.App ?? {};
  if (!app.Version || !app.BuildID) {
    throw new UserError(`Cannot read the Firefox version from ${path.join(dir, "application.ini")}.`);
  }
  return { version: app.Version, buildID: app.BuildID, name: app.Name ?? "Firefox" };
}

function agentFiles() {
  return fs
    .readdirSync(AGENT_DIR)
    .filter(f => f.endsWith(".sys.mjs"))
    .sort();
}

/**
 * An AutoConfig the source install already has (enterprise deployments).
 * Only one .cfg can be loaded, so ours takes over and runs theirs afterwards.
 */
export function existingAutoConfig(sourceDir) {
  const prefDir = path.join(sourceDir, "defaults", "pref");
  let files = [];
  try {
    files = fs.readdirSync(prefDir).filter(f => f.endsWith(".js") && !SKIP_NAMES.has(f));
  } catch {}
  for (const f of files) {
    const text = fs.readFileSync(path.join(prefDir, f), "utf8");
    const m = /pref\(\s*"general\.config\.filename"\s*,\s*"([^"]+)"\s*\)/.exec(text);
    if (m) {
      const cfg = path.join(sourceDir, m[1]);
      const obscure = /pref\(\s*"general\.config\.obscure_value"\s*,\s*(\d+)\s*\)/.exec(text);
      return { prefFile: f, cfgName: m[1], cfgPath: cfg, obscure: obscure ? Number(obscure[1]) : 13, exists: fs.existsSync(cfg) };
    }
  }
  return null;
}

function buildCfg(sourceDir) {
  let cfg = fs.readFileSync(path.join(AGENT_DIR, "deepfox.cfg"), "utf8");
  const theirs = existingAutoConfig(sourceDir);
  if (theirs?.exists) {
    let body = fs.readFileSync(theirs.cfgPath);
    if (theirs.obscure) {
      body = Buffer.from(body.map(b => (b - theirs.obscure + 256) % 256));
    }
    // Their first line is skipped by AutoConfig too.
    const lines = body.toString("utf8").split(/\r?\n/).slice(1).join("\n");
    cfg += `\n// ---- AutoConfig of the original install (${theirs.cfgName}) ----\ntry {\n${lines}\n} catch (e) { try { dump("deepfox: original AutoConfig failed: " + e + "\\n"); } catch (_) {} }\n`;
  }
  return { cfg, theirs };
}

/** Copy the agent into a runtime directory; returns true if anything changed. */
function syncAgent(runtimeDir, sourceDir) {
  let changed = false;
  const write = (target, content) => {
    let current = null;
    try {
      current = fs.readFileSync(target);
    } catch {}
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    if (!current || !current.equals(buf)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, buf);
      changed = true;
    }
  };
  const { cfg, theirs } = buildCfg(sourceDir);
  write(path.join(runtimeDir, "deepfox.cfg"), cfg);
  write(path.join(runtimeDir, "defaults", "pref", "deepfox-autoconfig.js"), fs.readFileSync(path.join(AGENT_DIR, "autoconfig.js")));
  if (theirs) {
    // Their pref file would compete for general.config.filename.
    const p = path.join(runtimeDir, "defaults", "pref", theirs.prefFile);
    if (fs.existsSync(p)) {
      const text = fs.readFileSync(p, "utf8");
      const stripped = text.replace(/^.*general\.config\.(filename|obscure_value|sandbox_enabled).*$/gm, "// (moved into deepfox.cfg)");
      if (stripped !== text) {
        fs.writeFileSync(p, stripped);
        changed = true;
      }
    }
  }
  const wanted = agentFiles();
  for (const f of wanted) {
    write(path.join(runtimeDir, "deepfox", f), fs.readFileSync(path.join(AGENT_DIR, f)));
  }
  try {
    for (const f of fs.readdirSync(path.join(runtimeDir, "deepfox"))) {
      if (!wanted.includes(f)) {
        fs.rmSync(path.join(runtimeDir, "deepfox", f), { force: true });
        changed = true;
      }
    }
  } catch {}
  return changed;
}

function copyInstall(sourceDir, targetDir) {
  fs.cpSync(sourceDir, targetDir, {
    recursive: true,
    force: true,
    preserveTimestamps: true,
    filter: src => !SKIP_NAMES.has(path.basename(src).toLowerCase()) && !SKIP_AGENT.test(path.basename(src)),
  });
}

/**
 * Make sure an instrumented runtime for the installed Firefox exists and
 * carries the current agent. Returns { dir, exe, version, buildID, source }.
 */
export function ensureRuntime({ firefox } = {}) {
  const source = findFirefox(firefox);
  const build = firefoxBuild(source);
  const base = path.join(homeDir(), "runtime");
  const tag = createHash("sha1").update(source.toLowerCase()).digest("hex").slice(0, 6);
  const dir = path.join(base, `${build.version}_${build.buildID}_${tag}`);
  const markerPath = path.join(dir, MARKER);

  let marker = null;
  try {
    marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
  } catch {}

  if (!marker || marker.buildID !== build.buildID || !fs.existsSync(path.join(dir, "firefox.exe"))) {
    const free = freeBytes(homeDir().split(path.sep)[0] + path.sep);
    if (free !== null && free < 600 * 1048576) {
      throw new UserError(`Not enough free disk space to prepare the Firefox runtime (${mb(free)} free, about 400 MB needed) in ${base}.`);
    }
    log(`preparing instrumented Firefox ${build.version} runtime (one-time copy of ${source})`);
    fs.mkdirSync(base, { recursive: true });
    const staging = `${dir}.staging-${process.pid}`;
    rmrf(staging);
    rmrf(dir);
    const t0 = Date.now();
    copyInstall(source, staging);
    fs.renameSync(staging, dir);
    marker = { source, version: build.version, buildID: build.buildID, createdAt: new Date().toISOString() };
    fs.writeFileSync(markerPath, JSON.stringify(marker, null, 1));
    log(`runtime ready in ${((Date.now() - t0) / 1000).toFixed(1)} s: ${dir}`);
    // Do not delete other runtimes here: a second deepfox server may still
    // have a session using one of them. Explicit `deepfox clean` owns cleanup.
  }
  if (syncAgent(dir, source)) {
    debug("agent files synchronised into the runtime");
  }
  return { dir, exe: path.join(dir, "firefox.exe"), source, ...build };
}

/** Remove every runtime copy (they are rebuilt on demand). */
export function removeRuntimes() {
  const base = path.join(homeDir(), "runtime");
  if (fs.existsSync(base)) {
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dll = path.join(base, entry.name, "xul.dll");
      if (!fs.existsSync(dll)) continue;
      try {
        // Windows will not grant write access to a mapped executable image.
        fs.closeSync(fs.openSync(dll, "r+"));
      } catch {
        throw new UserError("A deepfox Firefox runtime is in use. Stop all deepfox sessions before running clean.");
      }
    }
  }
  return rmrf(base);
}
