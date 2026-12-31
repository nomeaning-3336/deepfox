# Manual setup

[Back to the README](../README.md)

The README has a prompt that lets your agent do all of this. This page is for doing it by hand.

Requirements: installed Firefox, **Node.js 22.16+** (tested on 24.19), Windows x64. No npm dependencies or build step. About 400 MB of disk space for the runtime copy, plus space for any profile snapshots.

In PowerShell:

```powershell
git clone https://github.com/nomeaning-3336/deepfox
cd deepfox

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

## Connect an agent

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

## Jev settings

`page_ask` and `browser_goal` need a System One model. Set these in the `env` of the deepfox server in your MCP config:

| Variable | What it does |
|---|---|
| `OPENROUTER_API_KEY` | Uses Jev through OpenRouter. This is all most people need. |
| `DEEPFOX_SYSTEM1_URL` | Address of another System One endpoint. |
| `DEEPFOX_SYSTEM1_MODEL` | Model name at that endpoint. |
| `DEEPFOX_SYSTEM1_API_KEY` | Key for that endpoint. |
| `DEEPFOX_JEV=off` | Switches Jev off, so deepfox sends no page text to a System One model. |
