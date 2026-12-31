// Local-site diagnostic runner. Pairs of METHOD JSON arguments; strings in
// params beginning with / for url are prefixed with the local site's URL.
// Example: node test/probe.mjs tabs.navigate '{"url":"/form"}' page.snapshot '{}'
import { SessionManager } from "../src/manager.mjs";
import { startSite } from "./server.mjs";
const site = await startSite();
const manager = new SessionManager();
let failed = false;
try {
  const { session } = await manager.start({ profile_mode: "temp", visible: !!process.env.TEST_VISIBLE });
  for (let i = 2; i < process.argv.length; i += 2) {
    const name = process.argv[i];
    const params = JSON.parse(process.argv[i + 1] ?? "{}");
    if (params.url?.startsWith("/")) params.url = site.base + params.url;
    console.log("\n###", name);
    try {
      const r = await session.call(name, params);
      console.log(r?.data && r?.mimeType ? { ...r, data: "[image omitted]" } : r);
    } catch (e) {
      failed = true;
      console.log(e.message, e.agentStack);
    }
  }
} finally {
  await manager.stopAll();
  site.server.closeAllConnections();
  await site.close();
}
process.exit(failed ? 1 : 0);
