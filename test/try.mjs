// Developer helper: start a throwaway headless session, run agent calls, print results.
//   node test/try.mjs tabs.navigate '{"url":"https://example.com"}' page.snapshot '{}'
// Options (env): TRY_VISIBLE=1, TRY_PROFILE_MODE=temp|clone|direct, TRY_PROFILE=name
import { SessionManager } from "../src/manager.mjs";
import { configureLog } from "../src/util.mjs";

configureLog({ verbose: !!process.env.TRY_VERBOSE });
const manager = new SessionManager({});
const args = process.argv.slice(2);
const { session, notes } = await manager.start({
  profile_mode: process.env.TRY_PROFILE_MODE ?? "temp",
  profile: process.env.TRY_PROFILE,
  visible: !!process.env.TRY_VISIBLE,
});
if (notes.length) console.log("notes:", notes);
let code = 0;
try {
  for (let i = 0; i < args.length; i += 2) {
    const method = args[i];
    const params = args[i + 1] ? JSON.parse(args[i + 1]) : {};
    const t0 = Date.now();
    try {
      const r = await session.call(method, params);
      const s = typeof r?.snapshot === "string" ? { ...r, snapshot: "\n" + r.snapshot } : r;
      let out = JSON.stringify(s, null, 1);
      if (typeof r?.snapshot === "string") out = out.replace(/\n/g, "\n");
      if (r?.data && r?.mimeType) out = `[image ${r.mimeType} ${r.width}x${r.height}, ${r.data.length} b64 chars]`;
      console.log(`\n### ${method} (${Date.now() - t0} ms)\n${out}`);
    } catch (e) {
      code = 1;
      console.log(`\n### ${method} FAILED (${Date.now() - t0} ms)\n${e.message}\n${e.agentStack ?? ""}`);
    }
    const n = session.drainNotices();
    if (n.length) console.log("notices:", JSON.stringify(n));
  }
} finally {
  await manager.stopAll();
}
process.exit(code);
