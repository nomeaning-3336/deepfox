// Profile preservation checks using only a synthetic profile, never a user's.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { SessionManager } from "../src/manager.mjs";
import { cloneProfile, persistentProfile, sweepProfiles } from "../src/profiles.mjs";
import { googleLoginNotes } from "../src/tools.mjs";
import { startSite } from "./server.mjs";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "deepfox-profile-proof-"));
const source = path.join(tmp, "source");
fs.mkdirSync(source);
fs.writeFileSync(path.join(source, "user.js"), `user_pref("browser.aboutwelcome.enabled", false);
user_pref("browser.startup.homepage_override.mstone", "ignore");
user_pref("browser.preonboarding.enabled", false);
user_pref("identity.fxaccounts.enabled", false);
user_pref("browser.startup.homepage", "about:blank");
user_pref("termsofuse.bypassNotification", true);
`);
const manager = new SessionManager();
const site = await startSite();
let copies = [];
try {
  console.log("[profiles] seed a real Firefox profile with preferences, a cookie and a bookmark");
  const { session: original } = await manager.start({ profile: source, profile_mode: "direct" });
  await original.call("tabs.navigate", { url: site.base + "/setcookie" });
  await original.call("browser.prefs", { op: "set", name: "deepfox.preservation", value: "source" });
  await original.call("dev.cookies", { op: "set", url: site.base, name: "persistent", value: "cloned", expires: "2030-01-01T00:00:00Z" });
  // Stand-ins for a signed-in Google session, including one in a container.
  const google = [[".google.com", "SID"], [".google.com", "__Secure-1PSIDTS"], ["accounts.google.com", "LSID"], [".youtube.com", "SID"], [".google.com.cy", "SID"], ["mail.google.com", "OSID"]];
  for (const [domain, name] of google) {
    await original.call("dev.cookies", { op: "set", domain, name, value: "fake", secure: true, expires: "2030-01-01T00:00:00Z" });
  }
  await original.call("dev.cookies", { op: "set", domain: ".google.com", name: "SID", value: "fake", secure: true, expires: "2030-01-01T00:00:00Z", container: 1 });
  await original.call("dev.cookies", { op: "set", domain: ".notgoogle.com", name: "SID", value: "kept", secure: true, expires: "2030-01-01T00:00:00Z" });
  const googleCookies = async s => (await s.call("dev.cookies", { all: true, limit: 5000 })).cookies.filter(c => /(^|\.)(google|youtube)\./.test(c.host ?? c.domain)).length;
  assert.equal(await googleCookies(original), google.length + 1);
  await original.call("browser.bookmarks", { op: "add", title: "Preservation marker", url: site.base + "/" });
  await original.call("browser.eval", { code: "Services.prefs.savePrefFile(null); true" });
  // The cookie service batches disk writes; only on-disk state can be
  // snapshotted from an unmanaged Firefox. Memory-only session cookies are
  // intentionally not part of this preservation assertion.
  await new Promise(r => setTimeout(r, 1500));
  console.log("[profiles] a second direct open must be refused while the first Firefox owns it");
  await assert.rejects(manager.start({ profile: source, profile_mode: "direct" }), /already open|in use/);
  console.log("[profiles] clone the live profile, including committed WAL data");
  const { session: clone } = await manager.start({ profile: source, profile_mode: "clone", clone_storage: "none" });
  assert.equal(clone.profile.mode, "clone");
  assert.equal((await clone.call("browser.prefs", { name: "deepfox.preservation" })).value, "source");
  const cookies = await clone.call("dev.cookies", { url: site.base });
  assert.equal(cookies.cookies.find(c => c.name === "persistent")?.value, "cloned");
  assert.ok((await clone.call("browser.bookmarks", { query: "Preservation marker" })).length);
  console.log("[profiles] the clone holds no Google session; other sites and the original keep theirs");
  assert.equal(await googleCookies(clone), 0);
  const gmail = ["https://mail.google.com/mail/"];
  assert.match((await googleLoginNotes(clone, gmail))[0], /This clone session has no Google login.*persistent/);
  assert.match((await googleLoginNotes(clone, [undefined, "https://workspace.google.com/intl/en-US/gmail/"]))[0], /no Google login/);
  assert.deepEqual(await googleLoginNotes(clone, ["https://www.google.com/search?q=gmail", "https://mail.google.com.evil.test/"]), []);
  assert.equal((await clone.call("dev.cookies", { url: "https://notgoogle.com/" })).count, 1);
  assert.equal(await googleCookies(original), google.length + 1);
  await clone.call("browser.prefs", { op: "set", name: "deepfox.preservation", value: "copy only" });
  await clone.call("dev.cookies", { op: "set", url: site.base, name: "cloneOnly", value: "1" });
  assert.equal((await original.call("browser.prefs", { name: "deepfox.preservation" })).value, "source");
  assert.ok(!(await original.call("dev.cookies", { url: site.base })).cookies.some(c => c.name === "cloneOnly"));
  await manager.stop(clone.id);
  await manager.stop(original.id);
  console.log("[profiles] direct edits persisted; reopening retains the cookie and preference");
  const { session: reopened } = await manager.start({ profile: source, profile_mode: "direct" });
  assert.equal((await reopened.call("browser.prefs", { name: "deepfox.preservation" })).value, "source");
  assert.equal((await reopened.call("dev.cookies", { url: site.base })).cookies.find(c => c.name === "persistent")?.value, "cloned");
  await manager.stop(reopened.id);
  console.log("[profiles] clone strips Sync identity and external profile-group linkage");
  fs.appendFileSync(path.join(source, "prefs.js"), '\nuser_pref("toolkit.profiles.storeID", "not-a-real-store");\n');
  fs.writeFileSync(path.join(source, "signedInUser.json"), '{"testOnly":true}');
  const hash = p => createHash("sha256").update(fs.readFileSync(p)).digest("hex");
  const before = hash(path.join(source, "prefs.js"));
  const copy = await cloneProfile({ name: "synthetic", path: source }, { storage: "none" });
  copies.push(copy.path);
  assert.equal(fs.existsSync(path.join(copy.path, "signedInUser.json")), false);
  assert.ok(!fs.readFileSync(path.join(copy.path, "prefs.js"), "utf8").includes("toolkit.profiles.storeID"));
  assert.equal(hash(path.join(source, "prefs.js")), before);
  console.log("[profiles] a persistent profile keeps its Google login, has one owner and survives the sweep");
  const name = `test-${process.pid}`;
  const { session: kept } = await manager.start({ profile_mode: "persistent", profile: name });
  copies.push(kept.profileDir);
  assert.equal(kept.profile.mode, "persistent");
  assert.match((await googleLoginNotes(kept, gmail))[0], /not signed in to Google\. Ask the user/);
  await kept.call("dev.cookies", { op: "set", domain: ".google.com", name: "SID", value: "own", secure: true, expires: "2030-01-01T00:00:00Z" });
  assert.deepEqual(await googleLoginNotes(kept, gmail), []);
  await assert.rejects(manager.start({ profile_mode: "persistent", profile: name }), /already open/);
  await assert.rejects(new SessionManager().start({ profile_mode: "persistent", profile: name }), /another agent's session/);
  await assert.rejects(manager.start({ profile_mode: "persistent", profile: "../escape" }), /may only use/);
  await manager.stop(kept.id);
  sweepProfiles([], { minAgeMs: 0 });
  const { session: again } = await manager.start({ profile_mode: "persistent", profile: name });
  assert.equal((await again.call("dev.cookies", { url: "https://www.google.com/" })).cookies.find(c => c.name === "SID")?.value, "own");
  await manager.stop(again.id);
  console.log("[profiles] an unnamed persistent profile is the only one there is, never a new empty one");
  const home = process.env.DEEPFOX_HOME;
  try {
    process.env.DEEPFOX_HOME = path.join(tmp, "home");
    const kinds = path.join(tmp, "home", "persistent");
    fs.mkdirSync(path.join(kinds, "personal"), { recursive: true });
    assert.equal(persistentProfile().name, "personal");
    fs.mkdirSync(path.join(kinds, "work"));
    assert.throws(() => persistentProfile(), /personal, work/);
    assert.deepEqual(fs.readdirSync(kinds).sort(), ["personal", "work"]);
  } finally {
    if (home === undefined) delete process.env.DEEPFOX_HOME;
    else process.env.DEEPFOX_HOME = home;
  }
  console.log("profile preservation checks passed");
} finally {
  await manager.stopAll();
  site.server.closeAllConnections();
  await site.close();
  // Firefox leaves a helper (pingsender.exe) running in the profile for a second.
  await new Promise(r => setTimeout(r, 2500));
  for (const dir of copies) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
process.exit(0);
