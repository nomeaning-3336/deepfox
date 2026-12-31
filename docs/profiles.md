# Profiles

[Back to the README](../README.md)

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

## Your own Firefox (`attach`)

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
