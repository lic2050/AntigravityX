# AntigravityX

English | [简体中文](README_zh-CN.md)

A lightweight, zero-dependency **Antigravity 2.0** plugin that displays **Gemini** and **Claude / GPT** weekly & 5-hour remaining quotas above the bottom-left settings button, paired with an **AI working composer glow**, **context-aware prompt enhancement**, **composer skill switches**, and a native Bento-style settings panel.

## Features

- **Real-time Quota Card**: Displays weekly (top) and 5-hour (bottom) remaining percentages, color-coded progress bars, and reset countdowns above the bottom-left Settings button. Click the card anytime to refresh.
- **Two Panel Styles** (switch in Settings, applies instantly):
  - **Tab Switch** (default): `Gemini` / `Claude` segmented tabs at the top — sliding indicator, cross-fading content, and regrowing progress bars.
  - **Show All** (classic): Gemini and Claude / GPT shown together; choose `Show All` or `Gemini Only`, the latter with an optional **"Show Claude & GPT on hover"** toggle.
- **6 Card Backgrounds**: Pick the quota card surface in Settings; changes apply instantly. `Soft Glow`, `Aurora`, `Neon Night`, `Aurora Glass`, `Warm Coral`, and `Tech Grid`. Each adapts to Antigravity's light/dark mode automatically.
- **AI Working Composer Glow**: Smoothly animates a full-gradient glowing arc around the chat input box while the AI is working, fading out cleanly with zero idle CPU usage. Supports adjustable speed (`0.3x`–`2.5x`) and 4 palettes: `Stellar`, `Glacier`, `Sunset`, and `Cyber`.
- **Context-Aware Enhanced Prompt (✨)**:
  - One-click `✨` button in the composer toolbar calls an Antigravity built-in model (`Auto` or any model chosen in Settings) to turn colloquial drafts into clear, structured prompts in the same language.
  - Automatically incorporates relevant **project context** (tech stack, directory structure, `AGENTS.md` / guidelines, recent Git changes) and **conversation history** (recent turns, referenced files & symbols) while avoiding unrelated noise.
  - **Smart UX state machine**: displays a spinner while loading (click again to cancel), prevents overwriting if you edit the composer mid-flight, switches to `↺` for one-click restore when untouched, and surfaces a separate `↺` undo button alongside `✨` if you edit the enhanced result.
- **Composer Skill Switches**: A row of toggles under the chat composer to switch rule-based skills like **PonyTail** on or off anytime. Sources sharing a name move together; on Windows, automatically falls back to file-level migration if the host holds directory watch handles (`EPERM`).
- **Native Bento Settings Panel**: Injects **✦ AntigravityX** into Antigravity's Settings dialog (`Settings` -> `AntigravityX`, or click `⚙` on the card). Features a top Aurora hero master switch (hides all tabs when off) and 3 tabs: **Quota**, **Composer**, and **General**.
- **Bilingual UI (EN / ZH) & Proxy-Aware Updates**: Supports System auto-detection, English, and Simplified Chinese (`简体中文`); online update checks respect `HTTP_PROXY`/`HTTPS_PROXY` and system proxies (Windows WinINET / macOS `scutil`), with a direct GitHub link and latest release notes right inside Settings.
- **Zero Dependencies**: Powered purely by Node.js 22+ built-in APIs (`fetch`, `WebSocket`, `http`/`https`/`tls`) over Antigravity's local Language Server RPC and CDP.

## Screenshots

### Bottom-Left Quota Card
![Quota Card](assets/screenshots/quota-card.png)

### Composer Glow, Enhanced Prompt (✨) & Skill Switches
![Composer Glow & Tools](assets/screenshots/composer-glow.png)

### Native Settings Panel — Quota Tab
![Settings Panel - Quota](assets/screenshots/settings-panel.png)

### Native Settings Panel — Composer Tab
![Settings Panel - Composer](assets/screenshots/settings-composer.png)

### Native Settings Panel — General & Updates Tab
![Settings Panel - General](assets/screenshots/settings-general.png)

## Requirements

- **Antigravity 2.0** (on cold start without a debug port, the plugin automatically relaunches once with `--remote-debugging-port=0` and built-in loop protection)
- **Node.js 22+** (or Antigravity's bundled `agy-node`)
- Works on **macOS**, **Windows**, and **Linux**

## Installation

### macOS / Linux

```bash
git clone https://github.com/lic2050/AntigravityX.git
cd AntigravityX
chmod +x install.sh
./install.sh
```

The script copies `sidecars/quota-bar/main.mjs`, `sidecars/quota-bar/sidecar.json`, `changelog.json`, and `plugin.json` into `~/.gemini/config/plugins/antigravity-x/`. Antigravity discovers and starts the `quota-bar` sidecar automatically—no manual config edits required.

### Windows (PowerShell)

```powershell
git clone https://github.com/lic2050/AntigravityX.git
cd AntigravityX
$dest = Join-Path $env:USERPROFILE ".gemini\config\plugins\antigravity-x"
New-Item -ItemType Directory -Force -Path (Join-Path $dest "sidecars\quota-bar") | Out-Null
foreach ($f in @("sidecars\quota-bar\main.mjs", "sidecars\quota-bar\sidecar.json", "changelog.json", "plugin.json")) {
  Copy-Item $f (Join-Path $dest $f) -Force
}
```

> Copy `plugin.json` last so Antigravity's plugin watcher reloads the sidecar after the code and changelog are already in place.

## How It Mounts

The UI mounting model follows [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools):

1. **Persistent document-start script** — registers the UI script with `Page.addScriptToEvaluateOnNewDocument`, so reloads, route rebuilds, and renderer restarts re-mount automatically.
2. **Health probe instead of blind re-injection** — every 5s runs a lightweight `Runtime.evaluate` probe and re-injects only when the mounted version is missing or stale.
3. **Cross-platform sidebar placement** — walks up past horizontal flex wrappers around `[data-testid="settings-button"]` and inserts the card cleanly above the settings row.
4. **Main-window targeting** — prefers app shell pages (`/` or `/c/...`), ignoring plugin iframes and `data:` splash pages.

## Configuration

Open Antigravity **Settings** -> **AntigravityX** (or click `⚙` on the bottom-left card):

- **Top Master Switch**: Enables or disables the entire plugin. Turning it off hides all tabs below, removes the quota card, and stops the composer glow.
- **Quota Tab**:
  - **Show Model Quota**: Toggle the bottom-left card, switch between `Tab Switch` and `Show All` (with `Gemini Only` + hover option).
  - **Card Background**: 6 instant-apply themes (`Soft Glow`, `Aurora`, `Neon Night`, `Aurora Glass`, `Warm Coral`, `Tech Grid`).
- **Composer Tab**:
  - **Working Composer Glow**: Toggle on/off, adjust speed (`0.3x`–`2.5x`), and pick from 4 palettes (`Stellar`, `Glacier`, `Sunset`, `Cyber`).
  - **Enhanced Prompt**: Toggle the `✨` button and choose `Auto` or a specific built-in model.
  - **Composer Skill Switches**: Toggle the bar under the composer, click `+ Add` to scan & add local skills/plugins, toggle any item in place without UI flicker, or remove with `×` (effective for new sessions).
- **General Tab**:
  - **Language**: `System` / `简体中文` / `English`.
  - **Updates**: Direct `GitHub ↗` link, manual `Check for updates`, 6-hour auto-check toggle, and the latest release notes (`changelog.json`).

## Troubleshooting

The plugin relies on CDP injection: **Antigravity must be started with `--remote-debugging-port`**, otherwise `DevToolsActivePort` is missing and the sidecar cannot inject into the page.

```bash
./verify.sh
```

Useful paths:

- Log: `~/.gemini/antigravity/plugin_data/antigravity-x/run.log`
- Settings: `~/.gemini/antigravity/plugin_data/antigravity-x/settings.json` (durable across random renderer ports)
- Relaunch guard: `~/.gemini/antigravity/plugin_data/antigravity-x/relaunch-state.json` (delete to allow one more auto relaunch)
- Disable auto relaunch: set `ANTIGRAVITY_X_NO_AUTO_RELAUNCH=1`

## Uninstall

Disable in Antigravity Customizations, or run:

```bash
./install.sh --uninstall
```

Or remove `~/.gemini/config/plugins/antigravity-x` manually.

## Acknowledgements

- The AI working composer glow effect and document-start mounting model are inspired by [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools).

## License

[MIT](LICENSE)
