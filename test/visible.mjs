// Visible-mode proof. Run under `python test/foreground.py` to independently
// watch the OS foreground while Firefox is driven. No user profile is opened.
import assert from "node:assert/strict";
import { SessionManager } from "../src/manager.mjs";
import { startSite } from "./server.mjs";
const manager = new SessionManager();
const site = await startSite();
try {
  console.log("[visible] start a normal window behind the user's applications");
  const { session: s } = await manager.start({ profile_mode: "temp", visible: true, window: { width: 1000, height: 750 } });
  let info = await s.call("agent.info");
  assert.equal(info.focusGuard.installed, true);
  assert.equal(info.ownsForeground, false);
  console.log("[visible] trusted input works without OS foreground focus");
  await s.call("tabs.navigate", { url: site.base + "/form" });
  await s.call("page.type", { selector: "#name", text: "Background input" });
  assert.equal((await s.call("page.eval", { code: "document.getElementById('name').value" })).value, "Background input");
  console.log("[visible] window.focus() is contained inside Gecko");
  await s.call("page.eval", { code: "window.focus(); document.hasFocus()" });
  await s.call("browser.eval", { code: "window.focus(); true" });
  console.log("[visible] browser dialogs, file picker requests, second windows and DevTools");
  await s.call("tabs.navigate", { url: site.base + "/dialogs" });
  assert.ok((await s.call("page.click", { selector: "#a" })).blockedByDialog);
  await s.call("dialogs.handle", {});
  await s.call("tabs.navigate", { url: site.base + "/upload" });
  await s.call("page.click", { selector: "#file" });
  assert.ok(s.drainNotices().some(n => /file chooser/.test(n.event)));
  const w = await s.call("windows.open", { url: site.base + "/form" });
  await s.call("windows.bounds", { window: w.id, state: "minimized" });
  await s.call("windows.bounds", { window: w.id, state: "normal" });
  await s.call("dev.toolbox", { panel: "network", host: "bottom" });
  await s.call("dev.toolbox", { action: "close" });
  await s.call("windows.close", { window: w.id });
  const monitors = (await s.call("windows.list")).monitors;
  if (monitors.length > 1) {
    console.log("[visible] move to monitor 2 without activating the window");
    await s.call("windows.bounds", { monitor: 2, width: 1000, height: 750 });
  }
  info = await s.call("agent.info");
  assert.equal(info.ownsForeground, false);
  assert.ok(info.focusGuard.rewritten.ShowWindow >= 2);
  console.log("[visible] guard counters:", JSON.stringify(info.focusGuard.rewritten));
  await new Promise(r => setTimeout(r, 750));
} finally {
  await manager.stopAll();
  site.server.closeAllConnections();
  await site.close();
}
console.log("visible session checks passed");
process.exit(0);
