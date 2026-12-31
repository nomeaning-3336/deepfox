# deepfox

A **Windows x64 Firefox wrapper with a local MCP server**, driven from **inside the real Firefox process**.

Uses the installed Firefox's signed `firefox.exe` / `xul.dll`, existing profiles and extensions. No Playwright, Selenium, ChromeDriver, WebDriver/Marionette server, Windows accessibility API, screen scraping or OS input automation. A private copy of the installation loads a privileged in-process agent through Firefox AutoConfig. Page commands run through Gecko's IPC actors and input APIs; browser commands call its actual front-end/XPCOM APIs.

**Status:** working implementation, main test suite passing on Firefox **162.0.2 / build 20261218144139** on Windows. Internal Firefox APIs are version-sensitive; this is not a promise of compatibility with every Firefox build or of a dedicated tool for every possible feature.

## Run

Requirements: installed Firefox, **Node.js 22.16+** (tested on 24.19), Windows x64. No npm dependencies or build step. About 400 MB of disk space for the runtime copy, plus space for any profile snapshots.

In PowerShell, from this folder:

```powershell
# Visible browser in the background + local HTTP MCP server
.\deepfox.cmd

# Spectate on the second monitor, on a kept profile with its own logins
.\deepfox.cmd --profile-mode persistent --monitor 2

# No browser window at all
.\deepfox.cmd --headless --profile-mode temp

# Proxy and request-folder recording from the start
.\deepfox.cmd --profile-mode clone --proxy http://127.0.0.1:8080 --capture-dir C:\captures\deepfox

.\deepfox.cmd profiles
.\deepfox.cmd doctor
.\deepfox.cmd --help
```

Default HTTP endpoint: **`http://127.0.0.1:7345/mcp`**. A random bearer token and a client connection command are printed at startup. Use `--port 0` for an available port, or `--token <value>` / `DEEPFOX_TOKEN` for a fixed token.

Ctrl+C quits the server and its browser sessions. Closing a browser window does not stop the MCP server; an agent can start another session.

### Connect an agent

**Stdio** — the client starts deepfox; default sessions are headless and start on first use:

```json
{
  "mcpServers": {
    "deepfox": {
      "command": "node",
      "args": [
        "C:\\path\\to\\deepfox\\bin\\deepfox.mjs",
        "--stdio"
      ]
    }
  }
}
```

Add `"--visible", "--monitor", "2"` to those arguments for a spectator window. Add `"--profile-mode", "temp"` for an empty throwaway profile, or `"--profile-mode", "persistent"` for one that keeps its logins.

**HTTP** — start deepfox first, then use the token printed by it:

```powershell
claude mcp add --transport http deepfox http://127.0.0.1:7345/mcp --header "Authorization: Bearer <token>"
```

Or configure an MCP client with:

```json
{
  "type": "http",
  "url": "http://127.0.0.1:7345/mcp",
  "headers": { "Authorization": "Bearer <token>" }
}
```

## Profiles and ordinary Firefox behaviour

`profile_list` lists names, folders, the detected default and lock status. A session can use:

| `profile_mode` | Behaviour |
|---|---|
| `attach` | **Work inside your own Firefox**, with every login you have. Started if closed. Needs `deepfox install` once; see below. |
| `auto` (default) | `attach` if your Firefox accepts agents; else open the real profile if free, otherwise snapshot it. |
| `direct` | Run on the real profile. **Close the Firefox using it first.** Cookies, history, add-ons and preference edits persist there normally. |
| `clone` | Independent, disposable snapshot; the original may remain open. Changes do not write back. **Google logins are never included.** |
| `persistent` | Deepfox's own profile, kept between sessions with its own logins. `profile` names it (default: the only one there is, else `default`). Sign in once in a visible session. One session at a time. |
| `temp` | Empty disposable profile. |

Firefox cannot safely open one profile in two processes, and Deepfox never removes another Firefox's lock. `attach` needs neither: agents work in the process you already have open.

### Your own Firefox (`attach`)

```
deepfox install      asks for administrator rights once; then restart Firefox
deepfox uninstall    removes every file again
```

There is one browser and one set of cookies, so nothing can go stale and sign you out. Each agent gets background tabs of its own in your window, muted, their titles in rainbow colours that flow while the agent works and stand still while it does not. Their pages are muted before they load, so they are never heard. Your selected tab, focus, open dialogs and file pickers stay yours. Agents see and can use your other tabs, but only by naming them; your private windows are left out of the tab and window lists. These are guard rails, not walls: `chrome_eval` runs code in the browser itself and can reach everything in it. Traffic log, console, proxy and request rules cover only the agent's tabs. When an agent leaves or crashes, its tabs close and its settings are undone; what it was still downloading moves to your list of downloads and goes on. Firefox never closes. If Firefox itself crashes, agents' tabs are left out of the session you get back. While agents work, a covered or minimised window keeps drawing, so pages in it do not notice that it is hidden; two minutes after an agent's last command its tabs go to sleep until the next one.

**An attached agent acts as you on every site you are signed in to**, and a hostile page may try to talk it into something. Use it when you want your own accounts used, and `temp` for everything else. Clearing the cookies or data of all sites and trusting interception certificates are refused.

`install` adds `deepfox-attach.cfg`, `defaults/pref/deepfox-attach.js` and a `deepfox-<hash>` folder to the Firefox folder. With no agent connected that is one idle loopback socket. An agent must present the key in `%LOCALAPPDATA%\deepfox\attach\live-<pid>.json`, which only your Windows account can read. Run `install` again after updating Deepfox.

**Google logins and clones.** Google replaces its session cookies (`__Secure-1PSIDTS` and others) every few minutes. When a clone and your own Firefox hold the same session, each makes the other's copy stale, and Google signs every account out. So the agent deletes all Google, Gmail and YouTube cookies when a clone starts, before any page or extension loads, and the clone refuses to run if it cannot. Use `persistent` for anything that needs a Google login: it signs in separately, so it never touches your session. When any session opens Gmail or a Google sign-in page without a Google login, the result says which persistent profile to use. Persistent profiles live in `%LOCALAPPDATA%\deepfox\persistent`; `deepfox clean` keeps them.

Clones include saved cookies (except Google's), passwords, extensions, settings, history and bookmarks. SQLite databases are copied using online backups, including committed WAL data. **This is not a snapshot of another process's memory:** session-only cookies, unsaved preferences, unlocked Primary Password state and unflushed changes may be absent. Multi-database/site-blob snapshots are not globally atomic. Close Firefox and use `direct` when complete current profile state matters.

`clone_storage`: `light` (default) copies localStorage and IndexedDB stores up to 50 MB per site; `full` includes larger databases; `none` skips site storage. HTTP and Cache API caches are omitted. Clones omit saved tab restoration, Sync identity and profile-group linkage to avoid syncing changes back through your account. Extensions/native integrations can still have external side effects: a clone is **not an OS sandbox**.

Only `deepfox install` adds files to the installed Firefox directory. Copies live in `%LOCALAPPDATA%\deepfox\runtime`; clones, logs and temporary profiles are also under `%LOCALAPPDATA%\deepfox`. `--home` / `DEEPFOX_HOME` changes this location. `--firefox` / `DEEPFOX_FIREFOX` selects an installation, including a matching Beta/ESR installation for those profiles. Do not open a newer profile with an older build.

Temp sessions skip the new-tab page, telemetry and studies, and start on a copy of a warm profile: once per Firefox version the server makes one from a clean 25-second run without any browsing (`%LOCALAPPDATA%\deepfox\template`). That halves both start time and processor use.

The private runtime's self-updater is disabled; deepfox refreshes the runtime from the installed Firefox on later starts. It does not disable your installed Firefox's updater. Several session-only defaults enable background input/rendering and suppress startup/quit prompts; it does not enable WebDriver or replace normal browser security settings wholesale.

## Visible monitoring without focus theft

```json
{
  "visible": true,
  "profile_mode": "persistent",
  "window": { "monitor": 2, "width": 1200, "height": 900 }
}
```

Pass this to `session_start`. The result is a real, usable Firefox window: watch it, alt-tab to it, or browse manually. Agent input stays inside Firefox and does not move your physical pointer or type into another application.

Before any browser window is shown, Deepfox installs **in-memory, x64 import-table hooks in its own `xul.dll`** for `ShowWindow`, `SetWindowPos`, `SetForegroundWindow`, `BringWindowToTop` and `FlashWindowEx`. While another process has foreground focus, activating calls are suppressed/replaced with non-activating calls and newly shown browser windows are placed behind existing windows. When you deliberately activate Deepfox, normal foreground interaction is allowed. Gecko's internal focus manager supplies page focus independently of OS foreground focus.

If the guard cannot be installed, a visible session **exits before showing its browser window**, rather than silently falling back to focus-stealing behaviour. `--activate` / `activate: true` explicitly opts into normal application activation. Headless mode creates no browser window and needs no hooks.

**Boundaries:** the guard covers the instrumented Firefox widget calls, not every Windows/COM dialog, external protocol handler, hardware/security prompt or native application an extension might launch. Those external flows are not supported for guaranteed unattended non-interruption. Native file-picker requests are cancelled while the agent operates in the background and reported as notices; use `upload_file` instead. Normal visible launch, typing, dialogs, additional windows, restore/minimise and docked DevTools are covered by the foreground test below. These tests do not certify an absolute OS-wide guarantee for arbitrary privileged code.

## MCP tools

Tools auto-start a default session if none exists. Most accept an optional `session`; page tools accept `tab` (defaults to the current agent tab).

Typical sequence:

1. `navigate({"url":"https://example.com/orders"})` — returns as soon as the page can be read, not when the last advert has loaded (`wait: "load"` for that).
2. `page_ask({"question":"Which orders are late?"})` — returns those rows, with refs such as `button "Open"[e7]`.
3. `click({"ref":"e7"})` — waits for the page or data it brings.

Or all of it at once: `browser_goal({"goal":"Open the oldest late order","report":"What is its tracking number?"})`.

Refs become stale after navigation or element replacement. CSS selectors are also accepted and search shadow roots and frames. `scope: "ui"` on supported tools targets Firefox's own interface, not the page.

| Area | Tools |
|---|---|
| Sessions | `session_start`, `session_stop`, `session_list`, `profile_list`, `browser_info` |
| Tabs | `tab_list`, `tab_open`, `tab_close`, `tab_select`, `tab_action` (duplicate, reload, back/forward, pin, move, mute, unload, zoom) |
| Windows | `window_list` (also lists monitors), `window_open`, `window_close`, `window_set_bounds` |
| Reading by Jev | `page_ask`; `ask` on `page_eval`, `page_text`, `network_list`, `network_get`, `network_request`, `console_messages` |
| Reading everything | `page_snapshot`, `page_text`, `page_html`, `page_query`, `page_frames`, `screenshot`, `save_pdf` |
| Flows by Jev | `browser_goal` (goal + values + report + optional code-checked verify) |
| Input | `click`, `hover`, `type_text`, `press_key`, `fill`, `select_option`, `scroll`, `drag`, `upload_file`, `dialog_handle`, `wait_for` |
| Network | `network_list`, `network_get`, `network_capture`, `network_proxy`, `network_request`, `network_rules`, `network_export_har`, `network_control` |
| DevTools data | `console_messages`, `cookies`, `storage`, `memory`, `profiler`, `devtools_open` |
| Browser | `prefs`, `addons`, `permissions`, `history`, `bookmarks`, `downloads`, `clear_data`, `containers`, `browser_command` |
| General internal access | `page_eval`, `chrome_eval` |

### Letting Jev read and click (`page_ask`, `ask`, `browser_goal`)

A page costs an agent thousands of tokens, again on every later turn. Jev, a decision model that only judges and never writes, reads it instead. The agent gets the few lines that matter, or just the outcome.

**`page_ask`** cuts the whole page, frames and shadow DOM included, into units: a table row, a paragraph, a field with its label. Jev says for each how likely it answers the question; those above one half come back **word for word**, in reading order, with their headings, table header and refs. Nothing is summarised, so nothing can be made up. If no unit qualifies it says so. Several questions go one per line. `wait` (seconds) keeps looking until something answers.

**`ask`** does the same to the result of a tool that returns a lot, such as an API response fetched with `page_eval`. If Jev is not available the result comes back unfiltered.

**`browser_goal`** gives every control on the page a number and lets Jev choose one step at a time, about a second each, until the goal is reached:

```json
{
  "url": "https://shop.example/login",
  "goal": "Sign in and show only the late orders",
  "values": { "user name": "ada" },
  "secrets": { "password": "SHOP_PASSWORD" },
  "report": "How many are there?"
}
```

- It types nothing but `values`, keyed by what the field is for, and `secrets`, names of **environment variables** whose text Jev never sees.
- **It stops before harm.** For every button Jev judges, in a separate request that contains the goal and the labels but no other text of the page, whether pressing it is hard to take back and whether the goal asks for that very act. If only the first is true the flow ends with `needs_approval` and the ref of the button.
- `verify` checks run in code before the goal counts as done (`url_contains`, `title_contains`, `text_contains`, `text_gone`, `selector_exists`).
- Statuses: `done`, `needs_from_person`, `needs_approval`, `site_cannot`, `blocked`, `looping`, `limit`, `verification_failed`.

**What leaves the machine:** the text of the page and the question, to OpenRouter, restricted to providers that neither store nor train on it (`zdr`, `data_collection: deny`). Tokens, cookies, passwords in key/value form, long codes and card numbers are blanked out in Jev's copy. This applies to `attach` too, so a question about your mail sends the text of the open mailbox page. `DEEPFOX_JEV=off` in the environment of the server turns all of it off.

Uses `~typesafe/jev-latest` with `OPENROUTER_API_KEY` or the key saved in Pi. `DEEPFOX_SYSTEM1_URL`, `DEEPFOX_SYSTEM1_MODEL` and `DEEPFOX_SYSTEM1_API_KEY` select another System One endpoint. At $0.042 per million tokens a question costs about $0.0002 on a normal page and under a cent on the longest.

`page_eval` accepts an expression or an async function body and runs with page privileges. It can use the page's own JS state; `world: "isolated"` uses separate Xray-protected globals while still sharing its DOM.

`chrome_eval` runs with **full browser privileges**, exposing `window`, `document` (browser UI), `gBrowser`, `Services`, `Cc`, `Ci`, `Cu`, `ChromeUtils`, `IOUtils`, `PathUtils`, and the current `tab` / `browser`. It is the escape hatch for internal features without a dedicated tool, not a claim that every internal API is stable or safe:

```json
{
  "code": "const { AddonManager } = ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs'); return (await AddonManager.getAllAddons()).map(a => ({id:a.id, name:a.name}));"
}
```

Input uses Firefox's bundled EventUtils helpers over `Window.synthesizeMouseEvent` and `nsITextInputProcessor`; no remote automation driver is started. Browser operations use `gBrowser`, `AddonManager`, Places, Downloads and other actual Firefox services. Signed extension installs follow release Firefox's signature rules; unsigned development add-ons can be loaded temporarily. Existing profile extensions run normally.

## Downloads

`downloads` fetches files in the background with the browser's cookies, four at a time:

```json
{ "op": "start", "files": [{ "url": "https://example.com/1.mp3", "path": "D:\\audio\\1.mp3" }, { "url": "https://example.com/2.mp3", "path": "D:\\audio\\2.mp3" }] }
```

This returns at once. `{"op":"wait"}` returns when they are finished and says which failed; an error page (HTTP 400 and up) is a failure, not a file. `cancel` stops them. One `url` and `path` waits by itself.

Nothing of an agent's download shows: no panel, no toolbar button, no "save as" and no program that opens the file. The same goes for a file that a page downloads after an agent's click: it lands in the usual download folder and the agent is told its path. They are left out of the list behind the toolbar button, but Firefox's download history (Ctrl+J) has them. Your own downloads behave as always.

## Burp / proxies

Start Burp's proxy listener, then call:

```json
{
  "url": "http://127.0.0.1:8080",
  "trust_ca": "burp"
}
```

with `network_proxy`. `trust_ca: "burp"` downloads the CA from the proxy's `/cert` endpoint and imports it into **this session's Firefox profile**. Alternatively supply the path to an exported PEM/DER CA file. CA trust is persistent in `direct` mode, disposable in `clone`/`temp` mode. **TLS validation remains on**; there is no global ignore-certificate-errors switch.

HTTP, HTTPS and SOCKS4/5 upstream proxy settings are supported. Proxy rules apply immediately through `nsIProtocolProxyService` channel filters, without saving proxy preferences into your real profile:

- `scope: "tabs"` (default): traffic attributed to pages, plus crafted `network_request` requests.
- `scope: "all"`: also browser background requests.
- `scope: <tab id>`: one tab.
- `bypass: ["example.com"]`: hosts/subdomains that stay direct.
- `clear: true`: remove the override and return to the profile's original proxy configuration.

Loopback page traffic can be proxied too. The override is **not a VPN or complete traffic-containment boundary**: WebRTC, DNS and traffic generated by native components/outside the observed channels are not guaranteed to traverse it. Burp's Intercept mode can deliberately hold requests; switch it off if page loads appear to stall.

## Store requests/responses in a folder

Call `network_capture`:

```json
{ "dir": "C:\\captures\\agent-run", "bodies": true }
```

Output:

```text
index.jsonl
000001.request
000001.response
000002.request
000002.response
...
```

`network_capture({"stop":true})` drains pending writes and stops recording. `include_existing: true` also exports completed exchanges already retained in memory. `tab` / `url_filter` narrow the capture. `network_export_har` writes HAR 1.2; `network_request` is a browser-stack HTTP repeater using its cookie jar/proxy, without page CORS restrictions.

These are **HTTP-style diagnostic exchanges**, not packet captures: Firefox-observed headers plus retained bodies, with gzip/br/etc. decoding on a copy of the response stream. The original channel/consumer is not forced into a different conversion mode. Original `Content-Length` / `Content-Encoding` headers may therefore describe the encoded transfer rather than the stored decoded body. HTTP/2/3 framing/HPACK/QPACK and WebSocket frame payloads are not recorded. Request upload streams that cannot be safely reread are not consumed just for logging.

Default retention: latest 3,000 requests, 5 MB per body, approximately 192 MB total retained bodies. `network_control` adjusts limits or includes browser background requests. Long streams and oversized bodies can be incomplete/truncated; capture metadata and `network_get` report limitations. Capture writes completed exchanges, not streaming full-packet archival of unbounded transfers. Treat capture folders/HARs as sensitive: they may contain cookies, credentials, tokens and personal data.

## Security

The MCP server can read/change your browser profile and execute privileged code. Connect **trusted agents only**. HTTP binds exclusively to loopback, requires a bearer token by default in the CLI, rejects foreign Host/Origin values and requires JSON requests. Stdio relies on the launching client's local trust. Neither transport asks for confirmation for every action; your MCP client's approval settings must enforce that policy if wanted. Do not expose/forward this endpoint to a network, give an untrusted website the token, or let arbitrary page instructions become privileged tool calls.

There is no machine-wide hook, DLL injection into unrelated processes, persistent background service or modification of the installed Firefox. The guard's executable memory exists only inside the Deepfox browser it started.

## Verification / development

```powershell
node bin/deepfox.mjs doctor
npm test                        # end-to-end browser + HTTP/stdio MCP checks
node test/attach.mjs             # agents inside a Firefox of somebody else (a synthetic one)
node test/bench.mjs [attach]     # how long every tool takes, called over MCP
node test/jev.mjs                # flows and hostile pages with the real Jev; costs about a cent
node test/profiles.mjs           # live synthetic-profile snapshot and direct persistence
node test/tls.mjs                # reject untrusted TLS, then trust a test CA through CONNECT
python test/focusguard_test.py   # native x64 thunk unit tests; no windows touched
python test/foreground.py        # visible browser + OS foreground observation
```

The foreground test does not restore/force focus or inject OS input. Continue using other applications, but do not intentionally select the test Firefox window while it runs. Tests use disposable/synthetic profiles; the main suite's HTTPS CONNECT check requests `https://example.com/`, otherwise tests use local servers. Test TLS certificates/private key are public fixtures, never suitable for production.

The native guard blob is already generated. To rebuild after changing it (NASM needed only for development):

```powershell
npm run build:guard
```

Code layout:

```text
bin/deepfox.mjs            CLI, server startup/shutdown
src/                      MCP transports/tools, runtime/profile/session lifecycle
src/jev.mjs, browserGoal.mjs, system1.mjs   reading and clicking by a decision model
agent/                    privileged Firefox agent and Gecko window actors
native/focusguard.asm      auditable x64 focus-guard thunks
native/embed.mjs           generated-blob builder
test/                     browser, profile, TLS and native/foreground checks
```

Stop all Deepfox sessions before `deepfox clean`; it removes disposable profiles, session logs and runtime copies, **not your original Firefox profiles**. They are rebuilt as needed.
