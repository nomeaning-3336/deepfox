// Diagnostic for navigation event ordering across tab creation/process swaps.
import { SessionManager } from "../src/manager.mjs";
import { startSite } from "./server.mjs";
const manager = new SessionManager();
const site = await startSite();
try {
  const { session: s } = await manager.start({ profile_mode: "temp" });
  await s.call("browser.eval", { code: `
    window.__navTrace = [];
    const WPL = Ci.nsIWebProgressListener;
    const record = (b, wp, req, flags, status, location) => {
      let reqName = ''; try { reqName = req?.name ?? ''; } catch (_) {}
      window.__navTrace.push({t:Date.now(),tab:Core.tabId(gBrowser.getTabForBrowser(b)), flags:flags.toString(16),status:status?.toString(16),location:location?.spec,reqName,url:b.currentURI.spec,title:b.contentTitle,bc:b.browsingContext?.id,inner:b.browsingContext?.currentWindowGlobal?.innerWindowId});
    };
    gBrowser.addTabsProgressListener({onStateChange:(...a)=>record(...a),onLocationChange:(b,wp,r,loc,f)=>record(b,wp,r,f,0,loc)});
    return true;
  ` });
  for (let i=0;i<4;i++) {
    console.log('OPEN', await s.call("tabs.open", { url: site.base + "/" }));
  }
  await new Promise(r=>setTimeout(r,1000));
  console.log(JSON.stringify((await s.call("browser.eval", {code:"window.__navTrace"})).value,null,1));
} finally { await manager.stopAll(); site.server.closeAllConnections(); await site.close(); }
process.exit(0);
