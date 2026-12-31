# How it works and development

[Back to the README](../README.md)

A **Windows x64 Firefox wrapper with a local MCP server**, driven from **inside the real Firefox process**.

Uses the installed Firefox's signed `firefox.exe` / `xul.dll`, existing profiles and extensions. No Playwright, Selenium, ChromeDriver, WebDriver/Marionette server, Windows accessibility API, screen scraping or OS input automation. A private copy of the installation loads a privileged in-process agent through Firefox AutoConfig. Page commands run through Gecko's IPC actors and input APIs; browser commands call its actual front-end/XPCOM APIs.

**Status:** working implementation, main test suite passing on Firefox **162.0.2 / build 20261218144139** on Windows. Internal Firefox APIs are version-sensitive; this is not a promise of compatibility with every Firefox build or of a dedicated tool for every possible feature.

## Tests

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

## Code layout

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
