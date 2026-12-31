// Firefox profiles: discovery, lock detection, snapshot clones, throwaways.
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { UserError, homeDir, parseIni, dirSize, freeBytes, mb, rmrf, log, debug } from "./util.mjs";

const FIREFOX_DATA = path.join(process.env.APPDATA ?? "", "Mozilla", "Firefox");

// Install-path hashes Firefox uses in profiles.ini / installs.ini.
const KNOWN_INSTALL_HASHES = {
  "c:\\program files\\mozilla firefox": "308046B0AF4A39CB",
  "c:\\program files (x86)\\mozilla firefox": "E7CF176E110C211B",
};

function profileGroupNames() {
  // Firefox's profile-switcher ("profile groups") keeps display names in a
  // small SQLite store per group; profiles created there are not listed in
  // profiles.ini at all.
  const out = new Map();
  const dir = path.join(FIREFOX_DATA, "Profile Groups");
  let files = [];
  try {
    files = fs.readdirSync(dir).filter(f => f.endsWith(".sqlite"));
  } catch {
    return out;
  }
  let DatabaseSync;
  try {
    ({ DatabaseSync } = process.getBuiltinModule("node:sqlite"));
  } catch {
    return out;
  }
  for (const f of files) {
    try {
      const db = new DatabaseSync(path.join(dir, f), { readOnly: true });
      try {
        for (const row of db.prepare("SELECT path, name FROM Profiles").all()) {
          out.set(path.resolve(FIREFOX_DATA, row.path).toLowerCase(), { name: row.name, group: f.replace(".sqlite", "") });
        }
      } finally {
        db.close();
      }
    } catch {}
  }
  return out;
}

/** True when a running Firefox holds the profile. */
export function isProfileLocked(dir) {
  const lock = path.join(dir, "parent.lock");
  if (!fs.existsSync(lock)) {
    return false;
  }
  try {
    fs.closeSync(fs.openSync(lock, "r+"));
    return false;
  } catch (e) {
    return e.code === "EBUSY" || e.code === "EPERM" || e.code === "EACCES";
  }
}

export function listProfiles({ firefoxDir } = {}) {
  const profiles = [];
  const seen = new Set();
  let ini = {};
  try {
    ini = parseIni(fs.readFileSync(path.join(FIREFOX_DATA, "profiles.ini"), "utf8"));
  } catch {}
  const groups = profileGroupNames();

  let installDefault = null;
  const hash = firefoxDir ? KNOWN_INSTALL_HASHES[firefoxDir.toLowerCase()] : null;
  if (hash && ini[`Install${hash}`]?.Default) {
    installDefault = path.resolve(FIREFOX_DATA, ini[`Install${hash}`].Default).toLowerCase();
  }

  const add = (dir, name, extra = {}) => {
    const key = dir.toLowerCase();
    if (seen.has(key) || !fs.existsSync(dir)) {
      return;
    }
    seen.add(key);
    const group = groups.get(key);
    const p = { name, path: dir, ...extra };
    if (group && group.name && group.name !== name) {
      p.displayName = group.name;
    }
    if (key === installDefault) {
      p.default = true;
    }
    p.inUse = isProfileLocked(dir);
    try {
      p.lastUsed = fs.statSync(path.join(dir, "prefs.js")).mtime.toISOString();
    } catch {}
    profiles.push(p);
  };

  for (const [section, v] of Object.entries(ini)) {
    if (!/^Profile\d+$/.test(section) || !v.Path) {
      continue;
    }
    const dir = v.IsRelative === "1" ? path.resolve(FIREFOX_DATA, v.Path) : path.resolve(v.Path);
    add(dir, v.Name ?? path.basename(dir), v.Default === "1" ? { iniDefault: true } : {});
  }
  // Profiles that exist on disk but not in profiles.ini (profile groups).
  try {
    for (const e of fs.readdirSync(path.join(FIREFOX_DATA, "Profiles"), { withFileTypes: true })) {
      if (!e.isDirectory()) {
        continue;
      }
      const dir = path.join(FIREFOX_DATA, "Profiles", e.name);
      if (!fs.existsSync(path.join(dir, "prefs.js")) && !fs.existsSync(path.join(dir, "times.json"))) {
        continue;
      }
      const group = groups.get(dir.toLowerCase());
      add(dir, group?.name ?? e.name.replace(/^[^.]+\./, ""));
    }
  } catch {}

  if (!profiles.some(p => p.default)) {
    // No per-install default known: fall back to profiles.ini's Default=1,
    // then to the most recently used profile.
    const pick = profiles.find(p => p.iniDefault) ?? [...profiles].sort((a, b) => (b.lastUsed ?? "").localeCompare(a.lastUsed ?? ""))[0];
    if (pick) {
      pick.default = true;
    }
  }
  for (const p of profiles) {
    delete p.iniDefault;
  }
  return profiles;
}

/** Resolve a profile given by name, display name, folder name or path. */
export function resolveProfile(spec, { firefoxDir } = {}) {
  const profiles = listProfiles({ firefoxDir });
  if (!spec) {
    const def = profiles.find(p => p.default);
    if (!def) {
      throw new UserError("No Firefox profile found. Create one in Firefox first, or use profile_mode \"temp\" for a throwaway profile.");
    }
    return def;
  }
  if (path.isAbsolute(spec)) {
    if (!fs.existsSync(spec) || !fs.statSync(spec).isDirectory()) {
      throw new UserError(`Profile folder does not exist: ${spec}`);
    }
    const known = profiles.find(p => p.path.toLowerCase() === path.resolve(spec).toLowerCase());
    return known ?? { name: path.basename(spec), path: path.resolve(spec), inUse: isProfileLocked(spec) };
  }
  const want = spec.toLowerCase();
  const matches = profiles.filter(
    p => p.name.toLowerCase() === want || p.displayName?.toLowerCase() === want || path.basename(p.path).toLowerCase() === want
  );
  if (matches.length === 1) {
    return matches[0];
  }
  if (matches.length > 1) {
    // Display names such as "Original profile" repeat across groups.
    throw new UserError(`Profile name "${spec}" is ambiguous: ${matches.map(p => path.basename(p.path)).join(", ")}. Use the folder name.`);
  }
  throw new UserError(`No profile named "${spec}". Available: ${profiles.map(p => p.name).join(", ") || "(none)"}.`);
}

// ------------------------------------------------------------------ clones
const ALWAYS_SKIP = new Set([
  "parent.lock", "lock", ".parentlock",
  // caches and crash/telemetry spools
  "cache2", "startupcache", "jumplistcache", "thumbnails", "shader-cache", "safebrowsing",
  "crashes", "minidumps", "datareporting", "saved-telemetry-pings", "gmp-widevinecdm", "gmp-gmpopenh264",
  // the snapshot starts with its own session, not the user's open tabs
  "sessionstore.jsonlz4", "sessionstore-backups", "sessioncheckpoints.json",
  // A clone must not sync its changes back to the real account/profile.
  "signedinuser.json", "weave",
]);
const IDB_LIGHT_LIMIT = 50 * 1048576;

/**
 * Decide what to copy. `storage`:
 *   "light" (default)  cookies, logins, settings, extensions, history plus
 *                      each site's localStorage and small IndexedDB stores
 *   "full"             everything except HTTP/Cache-API caches
 *   "none"             no per-site storage at all
 */
function planClone(src, storage) {
  const plan = { copy: [], bytes: 0, skippedBytes: 0, skippedSites: 0 };
  const walk = (dir, rel) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const lower = e.name.toLowerCase();
      const r = rel ? rel + "/" + e.name : e.name;
      const full = path.join(dir, e.name);
      if (!rel && ALWAYS_SKIP.has(lower)) {
        continue;
      }
      if (e.isDirectory()) {
        const parts = r.toLowerCase().split("/");
        if (parts[0] === "storage") {
          if (storage === "none") {
            if (parts.length === 1) {
              plan.skippedBytes += dirSize(full).bytes;
            }
            continue;
          }
          // storage/<repository>/<origin>/<client>
          if (parts.length === 4) {
            const client = parts[3];
            if (client === "cache") {
              plan.skippedBytes += dirSize(full).bytes;
              continue;
            }
            if (storage === "light" && client === "idb") {
              // Walk once: if the site's IDB exceeds the light limit, roll
              // back its planned files instead of statting the tree twice.
              const start = plan.copy.length;
              const before = plan.bytes;
              walk(full, r);
              const size = plan.bytes - before;
              if (size > IDB_LIGHT_LIMIT) {
                plan.copy.length = start;
                plan.bytes = before;
                plan.skippedBytes += size;
                plan.skippedSites++;
              }
              continue;
            }
          }
          if (parts.length === 2 && parts[1] === "to-be-removed") {
            continue;
          }
        }
        walk(full, r);
      } else if (e.isFile()) {
        let size = 0;
        try {
          size = fs.statSync(full).size;
        } catch {
          continue;
        }
        plan.copy.push([full, r, size]);
        plan.bytes += size;
      }
    }
  };
  walk(src, "");
  return plan;
}

/**
 * Snapshot a profile into deepfox's own folder so it can be used while the
 * user's Firefox has the original open. Changes made in the snapshot are not
 * written back.
 */
export async function cloneProfile(profile, { storage = "light", id } = {}) {
  if (!["light", "full", "none"].includes(storage)) throw new UserError("clone_storage must be light, full or none");
  const src = profile.path;
  const dst = path.join(homeDir(), "profiles", `clone-${id ?? randomBytes(4).toString("hex")}`);
  const plan = planClone(src, storage);
  const free = freeBytes(homeDir().split(path.sep)[0] + path.sep);
  if (free !== null && plan.bytes + 300 * 1048576 > free) {
    throw new UserError(
      `Cloning profile "${profile.name}" needs ${mb(plan.bytes)} but only ${mb(free)} is free. ` +
        `Try clone_storage "none" (skips per-site storage), profile_mode "temp", or close Firefox and use profile_mode "direct".`
    );
  }
  log(`cloning profile "${profile.name}" (${mb(plan.bytes)}, ${plan.copy.length} files, storage: ${storage})`);
  fs.mkdirSync(dst, { recursive: true });
  let copied = 0;
  let failed = 0;
  let lastProgress = Date.now();
  const madeDirs = new Set();
  // SQLite's online backup API snapshots each database transactionally,
  // including committed WAL data. Raw-copying a running profile's DB + WAL
  // is not safe (and copying just the main file loses recent cookies).
  const { DatabaseSync, backup } = process.getBuiltinModule("node:sqlite");
  const sqlitePaths = new Set(plan.copy.filter(([p]) => /\.sqlite$/i.test(p)).map(([p]) => p.toLowerCase()));
  const noteProgress = () => {
    if (Date.now() - lastProgress > 5000) {
      log(`profile snapshot: ${copied + failed}/${plan.copy.length} files copied`);
      lastProgress = Date.now();
    }
  };
  try {
  const regular = [];
  const perSite = [];
  const snapshot = async (from, to, rel) => {
    noteProgress();
    try {
      const db = new DatabaseSync(from, { readOnly: true });
      try {
        db.exec("PRAGMA busy_timeout=3000");
        await backup(db, to);
      } finally {
        db.close();
      }
      copied++;
    } catch (e) {
      if (/^[^/]+\.sqlite$/i.test(rel)) {
        // Never silently substitute a torn cookies/history/credential DB.
        throw new UserError(`Cannot snapshot ${rel}: ${e.message}. Close Firefox and retry, or use profile_mode temp.`);
      }
      failed++;
      debug(`clone: could not copy ${rel}: ${e.code ?? e.message}`);
    }
  };
  for (const item of plan.copy) {
    const from = item[0];
    const rel = item[1];
    if (/\.sqlite-(wal|shm)$/i.test(from) && sqlitePaths.has(from.replace(/-(wal|shm)$/i, "").toLowerCase())) continue;
    const to = path.join(dst, rel);
    const parent = path.dirname(to);
    if (!madeDirs.has(parent)) {
      fs.mkdirSync(parent, { recursive: true });
      madeDirs.add(parent);
    }
    if (sqlitePaths.has(from.toLowerCase())) {
      if (rel.includes("/")) {
        perSite.push([from, to, rel]);
      } else {
        await snapshot(from, to, rel);
      }
    } else {
      regular.push([from, to, rel]);
    }
  }
  // Sites have thousands of small files and databases of their own; those do
  // not depend on each other, so they are copied side by side.
  const queue = [...perSite.map(x => () => snapshot(...x)), ...regular.map(([from, to, rel]) => async () => {
    noteProgress();
    try {
      await fs.promises.copyFile(from, to);
      copied++;
    } catch (e) {
      failed++;
      debug(`clone: could not copy ${rel}: ${e.code ?? e.message}`);
    }
  })];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(16, queue.length) }, async () => {
      while (next < queue.length) {
        await queue[next++]();
      }
    })
  );
  // Profile groups live outside the profile folder. A clone must not reuse
  // their store id and mutate the user's shared profile-switcher database.
  for (const file of ["prefs.js", "user.js"]) {
    const prefsPath = path.join(dst, file);
    if (fs.existsSync(prefsPath)) {
      const prefs = fs.readFileSync(prefsPath, "utf8");
      fs.writeFileSync(prefsPath, prefs.replace(/^.*user_pref\("toolkit\.profiles\.storeID".*\r?\n?/gm, ""));
    }
  }
  // The snapshot must not look like a crashed session of the original.
  rmrf(path.join(dst, "compatibility.ini"));
  } catch (e) {
    rmrf(dst);
    throw e;
  }
  return {
    path: dst,
    copiedFiles: copied,
    failedFiles: failed,
    bytes: plan.bytes,
    skippedBytes: plan.skippedBytes,
    skippedLargeSiteStores: plan.skippedSites,
    storage,
  };
}

const TEMP_USER_JS = `// deepfox-owned profile: skip first-run pages and prompts.
user_pref("browser.aboutwelcome.enabled", false);
user_pref("browser.startup.homepage_override.mstone", "ignore");
user_pref("startup.homepage_welcome_url", "");
user_pref("startup.homepage_welcome_url.additional", "");
user_pref("browser.startup.firstrunSkipsHomepage", true);
user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("browser.preonboarding.enabled", false);
user_pref("datareporting.policy.dataSubmissionPolicyBypassNotification", true);
user_pref("termsofuse.bypassNotification", true);
user_pref("browser.newtabpage.activity-stream.showSponsored", false);
user_pref("browser.newtabpage.activity-stream.showSponsoredTopSites", false);
user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);
// A brand-new profile is a first run: without these, Firefox's default
// launch-on-login experiment writes a Mozilla-Firefox-<hash> Run key for the
// throwaway runtime copy, so Windows opens the runtime on every boot.
user_pref("browser.startup.windowsLaunchOnLogin.defaultEnabled", false);
user_pref("browser.startup.windowsLaunchOnLogin.alreadyApplied", true);
`;

export function createTempProfile(id) {
  const dir = path.join(homeDir(), "profiles", `temp-${id ?? randomBytes(4).toString("hex")}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "user.js"), TEMP_USER_JS);
  return dir;
}

/** Names of the persistent profiles that exist. */
export function persistentNames() {
  try {
    return fs
      .readdirSync(path.join(homeDir(), "persistent"), { withFileTypes: true })
      .filter(e => e.isDirectory())
      .map(e => e.name);
  } catch {
    return [];
  }
}

/** The profile meant when none is named: the only one there is, else "default". */
function defaultPersistentName() {
  const names = persistentNames();
  if (names.length === 1) {
    return names[0];
  }
  if (names.length && !names.includes("default")) {
    throw new UserError(`Name the persistent profile to use. There are: ${names.join(", ")}.`);
  }
  return "default";
}

/**
 * A profile deepfox owns and keeps, with its own logins. It lives outside
 * "profiles", so neither the sweep below nor `deepfox clean` removes it.
 */
export function persistentProfile(name = defaultPersistentName()) {
  if (!/^[\w-]{1,40}$/.test(name)) {
    throw new UserError(`A persistent profile name may only use letters, digits, "-" and "_", got "${name}".`);
  }
  const dir = path.join(homeDir(), "persistent", name);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "user.js"), TEMP_USER_JS);
  }
  return { name, path: dir };
}

/** Delete clones/temp profiles left behind by sessions that are gone. */
export function sweepProfiles(activeDirs = [], { minAgeMs = 10 * 60 * 1000 } = {}) {
  const base = path.join(homeDir(), "profiles");
  const keep = new Set(activeDirs.map(d => d.toLowerCase()));
  let removed = 0;
  try {
    for (const e of fs.readdirSync(base, { withFileTypes: true })) {
      const dir = path.join(base, e.name);
      if (!e.isDirectory() || keep.has(dir.toLowerCase()) || isProfileLocked(dir)) {
        continue;
      }
      // A very recent folder may be a clone another deepfox is still making.
      try {
        if (Date.now() - fs.statSync(dir).mtimeMs < minAgeMs) {
          continue;
        }
      } catch {
        continue;
      }
      if (rmrf(dir)) {
        removed++;
      }
    }
  } catch {}
  return removed;
}
