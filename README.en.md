# The DSH plugin closest to the native ego lite experience (Mac & Windows)

[简体中文](README.md) | **English**

## Use the official browser you are already signed into

- 🔐 **No need to import your logins again.** Keep using the profiles and website sessions in official ego lite. Switching to DSH does not mean moving your cookies to another browser.
- 🪟 **Your actual desktop app.** Personal spaces and DSH task spaces appear in the familiar ego lite window. No separate `ego-linux` browser instance is needed.
- ✅ **Browser operations without privilege escalation.** DSH connects over authenticated loopback HTTP, so each browser interaction does not require switching the shell to Full Access.
- ⚡ **Keep ego-browser's lightning-fast browsing and interaction.** Navigation, semantic snapshots, clicks, form filling, and screenshots run through official ego-browser. Describe your goal and get started, just as you would with its native Codex or Claude Code integration.

## Demo

![Personal and DSH-created task spaces side by side in official ego lite](docs/images/ego-lite-windows-spaces.png)

## How it compares

| Project | Browser backend | DSH integration | Advantages |
| --- | --- | --- | --- |
| **🚀 better-ego-browser** | The official ego lite app installed | Authenticated loopback HTTP → official CLI on the host | ✅ No login import; ✅ no privilege escalation for browser operations; ✅ the same official app, login environment, and task-space experience as native integration |
| [Fisfzy/dsh-ego-browser](https://github.com/Fisfzy/dsh-ego-browser/tree/feb87d60d8fc16349a0373de5209b6f35032b741) | Bundled `ego-linux` port connected to Chrome/Chromium | Node runtime and structured tools | ⚠️ Separate profile: logins must be prepared or imported for that environment; does not use the installed official ego lite app |
| [Da1dr1em/dsh-ego-browser](https://github.com/Da1dr1em/dsh-ego-browser/tree/25ab028307072e2745fbab3764b234aa893a71c5) | `ego-windows-host` bridge backed by Edge/Chrome | Host-side CLI with scripts passed over stdin/stdout pipes | ⚠️ Requires an additional bridge host and a separate profile; uses CDP port 9522 by default |
| [Official DSH Skill adapter](https://github.com/citrolabs/ego-lite/blob/bacaece43900e8ca68eea3b6f1663835ea38df9e/plugins/ego/dsh/src/index.js) | Official ego lite | A Skill instructs the model to run CLI commands | ⚠️ Connecting directly to the CLI bootstrap from a Deepseek Harness sandbox may require additional permissions |

**Keep using the official app, without an extra browser-environment migration.** Website session expiry and authorization requirements are still handled by the official app and the websites themselves.

## Installation

Install [official ego lite](https://lite.ego.app/), complete its initial setup, and sign into the websites you need in the appropriate profile. Supports DSH `0.2.0-rc.1` – `0.4.x` (and newer compatible releases) and Node.js 22 or later on macOS and Windows.

### Install from source

```bash
git clone https://github.com/cyrus-xc/better-ego-browser.git
cd better-ego-browser
dsh plugin --profile desktop add "file:$(node -p 'process.cwd()')"
```

After installing through the CLI, make sure the profile's `package.json` includes `@cyrusxc5/better-ego-browser` in `dsh.profile.bundles`, alongside your other plugins. Replace `desktop` with your profile name if needed.

Restart DSH and start a new conversation to use `/ego-browser`.

### Install from npm

📦 Add and enable **`@cyrusxc5/better-ego-browser`** in DSH's plugin manager, or run:

```bash
dsh plugin --profile desktop add @cyrusxc5/better-ego-browser
```

## Usage

**Open a page, read it, and take a screenshot:**

```text
/ego-browser Open https://github.com/cyrus-xc/better-ego-browser, read the repository description, and take a screenshot. Finish the task space when done.
```

**Search and fill forms:**

```text
/ego-browser Open the website I specify, find its search box, enter my keywords, and click Search. Summarize the results and finish the task.
```

**Inspect existing spaces:**

```text
/ego-browser Show the current browser spaces and recent tab titles without taking over my personal space.
```

No manual HTTP address, port, or authentication token configuration is needed. Screenshots are returned in the conversation and saved under `~/Desktop/ego-loopback-artifacts`; verified webpage raster images (PNG/JPEG/WebP/GIF/AVIF) saved via `save_image` are also written into `~/Desktop/ego-loopback-artifacts` (returning compact JSON metadata without base64 image payloads). Keep the ego lite window unminimized when taking screenshots.

## Available operations

| What you want to do | Operation |
| --- | --- |
| View browser spaces and recent tab titles | `spaces` |
| Open pages and read semantic snapshots (with optional `fullPage` and `viewport`/`scroll` metrics) | `navigate`, `snapshot` |
| Click (with optional `position`/`force`/`button`/`clickCount`/`delay`/`timeout`), hover, and fill forms | `click`, `hover`, `fill` |
| Canvas / map / game coordinate mouse clicks, moves, atomic drags, and wheel scrolling | `mouse_click`, `mouse_move`, `mouse_drag`, `mouse_wheel` |
| Keyboard shortcuts and focused text input | `press`, `type_text` |
| Capture page screenshots (compact 1:1 CSS-pixel JPEG by default; optional `format: "png"`, `quality`, `fullPage`) | `screenshot` |
| List loaded webpage images and canvases | `list_images` |
| Save verified raster webpage images or canvases (PNG/JPEG/WebP/GIF/AVIF only) | `save_image` |
| Create and finish isolated task spaces | `create`, `finish` |
| Check the browser connection | `health` |

Each browsing goal uses one isolated space, which is finished on success. Operations stop if the user takes control or an error occurs, leaving the space available for follow-up.

`spaces` returns space summaries and recent titles, not a complete list of tabs or URLs. Arbitrary host JavaScript, raw CDP, file uploads, and arbitrary file downloads are not exposed (only verified webpage raster images can be saved via `save_image`). The everyday browsing experience and the full CLI's API coverage are distinct.

## DSH preset modes & troubleshooting (0.2.x – 0.4.x)

- **Standard (Native) mode**: the model invokes `ego_loopback_browser` directly in the DSH plugin host over authenticated loopback HTTP — zero approval prompts and zero sandbox escalations under `workspace-write` + `ask`.
- **PTC (`run_code`) mode**: invoke `await tools.ego_loopback_browser(...)` inside `run_code`. The tool itself still executes in the unconfined plugin host over RPC; sequential actions can be batched in a single `run_code` call and screenshots returned via `inspect(...)`.
- **Chat mode (DSH `0.3.0-rc.2+`)**: intentionally allowlists only `web_search` and `web_fetch`, so third-party tools like `ego_loopback_browser` are hidden. Switch to **Standard** or **PTC** mode to use `/ego-browser`.
- **Windows PTC prompts for `danger-full-access` / `EPERM: operation not permitted, lstat 'C:\'`**: this occurs during DSH `run_code` worker startup when Windows Low-IL ACL confinement encounters a foreign AppContainer package SID (`S-1-15-2-*`) ACE — typically on the drive root (`C:\`, `D:\`, `E:\`) or `C:\Users` (for example left by another AppContainer-based sandbox) — it is not caused by `ego_loopback_browser`.
  - **Immediate workaround (no OS changes)**: switch the session preset to **Standard** for zero-approval browser execution.
  - **Self-check & restoring confined PTC**: run read-only `icacls C:\` and `icacls C:\Users` in your own terminal to identify which third-party AppContainer app added the `S-1-15-2-*` entry before deciding whether to remove it; do not blindly delete another app's ACE if you actively rely on that app's sandbox.

<details>
<summary>🔧 Connection architecture</summary>

```text
DSH /ego-browser
  → ego_loopback_browser
  → random 127.0.0.1 port + Bearer authentication
  → official ego-browser CLI on the plugin host
  → official ego lite (Mac & Window)
```

Loopback handles communication between DSH and the host broker. Native IPC between the official CLI and the browser remains part of the official implementation. Browser calls do not require broader DSH shell permissions; permission rules for other DSH tools stay unchanged.

</details>

This project is community maintained and [MIT licensed](LICENSE). The official browser and CLI are installed and updated separately. See [UPSTREAM.json](UPSTREAM.json) and [THIRD_PARTY_LICENSE.txt](THIRD_PARTY_LICENSE.txt) for upstream resource attribution and licensing.
