# Tools

[Back to the README](../README.md)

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

## Letting Jev read and click (`page_ask`, `ask`, `browser_goal`)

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
