# Security and focus

[Back to the README](../README.md)

## Security

The MCP server can read/change your browser profile and execute privileged code. Connect **trusted agents only**. HTTP binds exclusively to loopback, requires a bearer token by default in the CLI, rejects foreign Host/Origin values and requires JSON requests. Stdio relies on the launching client's local trust. Neither transport asks for confirmation for every action; your MCP client's approval settings must enforce that policy if wanted. Do not expose/forward this endpoint to a network, give an untrusted website the token, or let arbitrary page instructions become privileged tool calls.

There is no machine-wide hook, DLL injection into unrelated processes, persistent background service or modification of the installed Firefox. The guard's executable memory exists only inside the Deepfox browser it started.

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

**Boundaries:** the guard covers the instrumented Firefox widget calls, not every Windows/COM dialog, external protocol handler, hardware/security prompt or native application an extension might launch. Those external flows are not supported for guaranteed unattended non-interruption. Native file-picker requests are cancelled while the agent operates in the background and reported as notices; use `upload_file` instead. Normal visible launch, typing, dialogs, additional windows, restore/minimise and docked DevTools are covered by the [foreground test](development.md#tests). These tests do not certify an absolute OS-wide guarantee for arbitrary privileged code.
