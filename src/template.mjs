// A throwaway profile that Firefox does not have to set up from nothing. One
// clean run per Firefox version, without any browsing, leaves behind compiled
// scripts, certificate data and block lists; each temp session starts on a
// copy, in half the time and with half the processor work.
import fs from "node:fs";
import path from "node:path";
import { homeDir, log, debug, rmrf, sleep } from "./util.mjs";
import { createTempProfile } from "./profiles.mjs";
import { Session, newSessionId } from "./session.mjs";

const RUN_MS = 25000; // until Firefox has done its start-up chores
const MAX_AGE = 14 * 86400000; // block lists get old
const LEAVE_OUT = /^(cookies\.|sessionstore|sessioncheckpoints|datareporting|saved-telemetry-pings|crashes|minidumps|cache2|favicons\.|formhistory\.|logins|webappsstore|parent\.lock|\.parentlock|user\.js|times\.json)/i;
const IDENTITY = /client_?id|contextid|user_?id|profileid|profilegroupid|impressionid/i;

/** Settings of throwaway sessions: no new-tab page, telemetry or studies. */
export const LEAN_PREFS = {
  "browser.startup.page": 0,
  "browser.startup.homepage": "about:blank",
  "browser.newtabpage.enabled": false,
  "browser.newtab.preload": false,
  "datareporting.healthreport.uploadEnabled": false,
  "datareporting.policy.dataSubmissionEnabled": false,
  "toolkit.telemetry.unified": false,
  "toolkit.telemetry.enabled": false,
  "telemetry.fog.test.localhost_port": -1,
  "app.normandy.enabled": false,
  "app.shield.optoutstudies.enabled": false,
  "messaging-system.rsexperimentloader.enabled": false,
  "extensions.update.enabled": false,
  "extensions.systemAddon.update.enabled": false,
  "browser.search.update": false,
  "browser.region.network.url": "",
  "browser.region.update.enabled": false,
};

const templateDir = runtime => path.join(homeDir(), "template", path.basename(runtime.dir));

function age(dir) {
  try {
    return Date.now() - fs.statSync(path.join(dir, "ready")).mtimeMs;
  } catch {
    return null;
  }
}

/** A new throwaway profile, warm if there is a template for this Firefox. */
export async function warmProfile(id, runtime) {
  const dir = createTempProfile(id);
  const template = templateDir(runtime);
  if (age(template) !== null) {
    try {
      const names = (await fs.promises.readdir(template)).filter(n => n !== "ready");
      await Promise.all(names.map(n => fs.promises.cp(path.join(template, n), path.join(dir, n), { recursive: true })));
    } catch (e) {
      // Being replaced just now: start on whatever has arrived, or cold.
      debug(`template not used: ${e.message}`);
    }
  }
  return dir;
}

/** Make the template if it is missing or old. Runs beside the first session. */
export async function prepareTemplate(runtime) {
  const dir = templateDir(runtime);
  const old = age(dir);
  if (old !== null && old < MAX_AGE) {
    return false;
  }
  const work = `${dir}.new`;
  try {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    if (fs.existsSync(work) && Date.now() - fs.statSync(work).mtimeMs > 600000) {
      rmrf(work); // whoever was at it is gone
    }
    fs.mkdirSync(work); // fails if another server is at it
  } catch {
    return false;
  }
  const id = newSessionId();
  const profileDir = createTempProfile(id);
  try {
    const session = new Session({
      id,
      runtime,
      profileDir,
      profile: { name: "(template)", path: profileDir, mode: "temp" },
      headless: true,
      prefs: { ...LEAN_PREFS, "media.volume_scale": "0.0" },
    });
    await session.start();
    await sleep(RUN_MS);
    await session.stop(); // in good order, so that everything is on disk
    await sleep(1500);
    for (const name of fs.readdirSync(profileDir)) {
      if (!LEAVE_OUT.test(name)) {
        fs.cpSync(path.join(profileDir, name), path.join(work, name), { recursive: true });
      }
    }
    for (const kind of ["default", "temporary", "private", "to-be-removed"]) {
      rmrf(path.join(work, "storage", kind));
    }
    const prefs = path.join(work, "prefs.js");
    fs.writeFileSync(prefs, fs.readFileSync(prefs, "utf8").split(/\r?\n/).filter(line => !IDENTITY.test(line)).join("\n"));
    fs.writeFileSync(path.join(work, "ready"), "");
    rmrf(dir);
    fs.renameSync(work, dir);
    // Templates of earlier Firefox versions are of no use any more.
    for (const name of fs.readdirSync(path.dirname(dir))) {
      const other = path.join(path.dirname(dir), name);
      if (other !== dir && !name.endsWith(".new")) {
        rmrf(other);
      }
    }
    log("temp sessions start on a warm profile from now on");
    return true;
  } catch (e) {
    debug(`no template: ${e.message}`);
    rmrf(work);
    return false;
  } finally {
    rmrf(profileDir);
  }
}
