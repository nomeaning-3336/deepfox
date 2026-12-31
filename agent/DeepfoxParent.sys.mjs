/* deepfox agent — parent half of the per-document actor. Commands flow
 * parent -> child through sendQuery (see Page.sys.mjs); the only traffic in
 * the other direction is console output from the page's process. */
import { Core } from "resource://deepfox/Core.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  Dev: "resource://deepfox/Dev.sys.mjs",
});

export class DeepfoxParent extends JSWindowActorParent {
  receiveMessage({ name, data }) {
    if (name === "console" || name === "script-error") {
      lazy.Dev.onConsoleAPI(this.browsingContext, data, name === "script-error" ? "browser" : "console");
    } else if (name === "filechooser") {
      const tab = Core.tabForBrowsingContext(this.browsingContext);
      if (tab) {
        Core.emit("filechooser", { tab: Core.tabId(tab), multiple: data.multiple });
      }
    }
  }
}
