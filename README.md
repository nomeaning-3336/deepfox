# deepfox

**An MCP server that gives your AI agent a real Firefox on Windows.** The agent opens pages, clicks, types and reads in the background. You keep your mouse, your keyboard and the window you are working in.

[![An agent paints the Mona Lisa in a web version of MS Paint with 2,800 mouse strokes](docs/media/mona-lisa.webp)](https://cdn.jsdelivr.net/gh/nomeaning-3336/deepfox@main/docs/media/mona-lisa.mp4)

*"Paint the Mona Lisa for me." The agent reads the painting on Wikipedia, plans 2,800 brush strokes and paints them one by one with mouse input in [jspaint](https://jspaint.app), a web version of MS Paint. That took 9 minutes; the video is sped up. Left: the agent ([pi](https://pi.dev)). Right: my own Firefox. Click it for the full-size video, or see [more videos](#more-videos).*

## Give this to your agent/harness to install it as an MCP

Paste this into Claude Code, Codex, Cursor or any other agent that can run commands. It installs deepfox and connects itself. (Rather do it by hand? [Manual setup](docs/setup.md).)

```text
Install the deepfox MCP server on this Windows PC and connect it to yourself.
Do every step yourself. Do not give me steps to do.

1. Check for Git, Firefox and Node.js 22.16 or newer. Install what is missing with
   winget (Git.Git, Mozilla.Firefox, OpenJS.NodeJS.LTS), then use a new shell.
2. Clone https://github.com/nomeaning-3336/deepfox into my user folder with --depth 1.
   If it is already there, run "git pull" in it instead.
3. Run: node "<full path to deepfox>\bin\deepfox.mjs" doctor
   It must end with "all checks passed". If it does not, fix what it names and run it again.
4. Add deepfox to your own user-level MCP config as a stdio server. Keep the servers
   that are already there. Use the full path:
     command: node
     args:    "<full path to deepfox>\bin\deepfox.mjs" --stdio --profile-mode temp
5. deepfox needs a System One model (Jev) for page_ask and browser_goal. If the environment
   variable OPENROUTER_API_KEY is set, pass it to the server in the "env" of its config.
   Never print it. If it is not set, finish the setup and then tell me to add a key.
6. Reload your MCP servers, open https://example.com with deepfox and tell me the title
   of the page. If you cannot reload them yourself, tell me to restart you.
```

You may see a Windows administrator prompt if Firefox or Node.js is missing. Two of the tools also need a key: [Jev](#it-needs-a-system-one-model-jev).

## What your agent can do

- **Finish a task in one call** (needs an OpenRouter key). `browser_goal` takes a goal such as "sign in and put the cheapest product in the cart" and does the clicking.
- **Ask a page a question** (needs an OpenRouter key). `page_ask` returns the lines that answer it, word for word. On Wikipedia's page about Firefox that is 1,160 characters instead of 311,718.
- **Stop before it does harm.** `browser_goal` is built to stop before it pays, sends or deletes something you did not ask for. A model makes that call, so it is a safety net, not a guarantee.
- **Work while you work.** The browser runs with no window, or in one that opens behind yours and does not take the focus. (Exception: a new window that the agent opens in your own Firefox can come to the front.)
- **Look under the hood.** Read network traffic, console, cookies and storage, or route pages through a proxy.

There are 61 tools. [See them all](docs/tools.md).

## It needs a System One model (Jev)

deepfox needs a **System One model** in its config for `page_ask` and `browser_goal`, the two tools that make it fast and cheap. The other 59 tools work without one, but then your agent has to read whole pages and click by itself.

A System One model only makes decisions and never writes text. deepfox uses [Jev](https://openrouter.ai/~typesafe/jev-latest), and all you need for it is an [OpenRouter](https://openrouter.ai/) key in your agent's MCP config:

```json
{
  "mcpServers": {
    "deepfox": {
      "command": "node",
      "args": ["C:\\path\\to\\deepfox\\bin\\deepfox.mjs", "--stdio", "--profile-mode", "temp"],
      "env": { "OPENROUTER_API_KEY": "your key" }
    }
  }
}
```

- A question costs about $0.0002. The text of the page goes to OpenRouter, limited to providers that do not store it or train on it.
- You can also use another System One endpoint or switch Jev off: [Jev settings](docs/setup.md#jev-settings).

## Why sites treat it like a normal browser

Playwright, Selenium and other WebDriver tools start a browser in automation mode, and it says so: `navigator.webdriver` is `true`. Bot checks look for that.

deepfox starts nothing of the kind. It works from inside the normal, signed Firefox you already have, and in `attach` mode in the very window you use, with your logins and history. So many bot checks let it through on their own. Tested on 31 December 2026 with Firefox 162, without a single click:

| Check | `temp` | `attach` |
|---|---|---|
| `navigator.webdriver` | `false` | `false` |
| [Browser test by Sannysoft](https://bot.sannysoft.com/) | only "is it Chrome?" fails | only "is it Chrome?" fails |
| [Cloudflare challenge page](https://www.scrapingcourse.com/cloudflare-challenge) | let through | let through |
| [Turnstile checkbox](https://2captcha.com/demo/cloudflare-turnstile) | waits for a click | waits for a click |

deepfox does not solve captchas. When a site insists on one, `browser_goal` stops and says it needs you. In `attach` or a visible window you click it yourself and the agent goes on.

## More videos

Each video is one take of one agent, in the Firefox I use every day. Speed-ups are labelled, some waiting is cut and private details are blurred.

**GitHub.** Makes a private repository, adds a GitHub Actions workflow, waits for the green check, reads the log and deletes the repository again.

[![An agent creates a GitHub repository, runs a workflow and deletes the repository](docs/media/github.webp)](https://cdn.jsdelivr.net/gh/nomeaning-3336/deepfox@main/docs/media/github.mp4)

**HackerOne.** Fills in a report draft: title, weakness, severity, description and impact. The bug is made up, and the report was never submitted.

[![An agent fills in a HackerOne report draft](docs/media/hackerone.webp)](https://cdn.jsdelivr.net/gh/nomeaning-3336/deepfox@main/docs/media/hackerone.mp4)

## Which Firefox it uses

| Mode | What the agent gets |
|---|---|
| `temp` | An empty browser, deleted afterwards. The prompt above sets this one. |
| `persistent` | Its own profile that stays signed in. |
| `clone` | A throwaway copy of your profile, without your Google logins. |
| `attach` | Tabs inside the Firefox you have open, with all your logins. Needs `deepfox install` once. |

In `attach`, the agent's tabs are muted and have rainbow titles, so you always know which ones are not yours:

![Two normal tabs and two agent tabs with rainbow titles in one Firefox window](docs/media/own-firefox.png)

Tell your agent which mode you want. [More about profiles](docs/profiles.md).

## Before you use it

- Only connect agents you trust. deepfox gives them full control of the browser, and in `attach` they act as you on every site you are signed in to.
- It runs on Windows x64 only and needs about 400 MB of disk space. Tested with Firefox 162.0.2. It uses Firefox internals, so a new Firefox version can break it.

[Security details](docs/security.md) · [How it works and development](docs/development.md) · [MPL-2.0](LICENSE)
