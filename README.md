# AntigravityX

English | [简体中文](README_zh-CN.md)

A lightweight, zero-dependency **Antigravity 2.0** plugin that displays **Gemini** and **Claude / GPT** 5-hour & weekly remaining quotas above the bottom-left settings button, paired with a smooth **AI working composer glow** effect and a native settings panel.

## Features

- **Real-time Quota Card**: Displays 5-hour and weekly remaining percentages, color-coded progress bars, and reset countdowns above the bottom-left Settings button. Click the card anytime to refresh.
- **Two Panel Styles** (switch in Settings, applies instantly):
  - **Tab Switch** (default, new design): `Gemini` / `Claude` segmented tabs at the top — sliding indicator, cross-fading content, and regrowing progress bars.
  - **Show All** (classic): Gemini and Claude / GPT shown together; choose `Show All` or `Gemini Only`, the latter with an optional **"Show Claude & GPT on hover"** toggle.
- **6 Card Backgrounds**: Pick the quota card surface in Settings; changes apply instantly. `Soft Glow`, `Aurora`, `Neon Night`, `Aurora Glass`, `Warm Coral`, and `Tech Grid`. Each adapts to Antigravity's light/dark mode (detected from the host's `--background` brightness), switching surface, text and bars together.
- **AI Working Composer Glow**: Smoothly animates a full-gradient glowing arc around the chat input box while the AI is working, and fades out cleanly with zero idle CPU usage. Supports 4 palettes: `Stellar`, `Glacier`, `Sunset`, and `Cyber`.
- **Native Settings Entrypoint**: Injects an **AntigravityX** tab directly into Antigravity's Settings dialog (`Settings` -> `AntigravityX`, or click the `⚙` icon on the card).
- **Bilingual UI (EN / ZH)**: Supports System auto-detection, English, and Simplified Chinese (`简体中文`).
- **Enhanced Prompt (✨)**: A one-click icon button in the composer toolbar that calls an Antigravity built-in model to refine your draft into a clear, structured prompt (selectable in Settings). Click again to restore the original.
- **Composer Skill Switches**: A row of skill toggles under the chat composer to switch **PonyTail**-style rule skills on or off anytime. Sources sharing a name (a plugin's `rules/` + `skills/` plus the link under `~/.gemini/config/skills`) move together. Settings lists only what you added; hit `Add` to scan the machine and pick more.
- **Zero Dependencies**: Powered purely by Node.js 22+ built-in `fetch` and `WebSocket` over Antigravity's local Language Server RPC and CDP.

## Screenshots

### Bottom-Left Quota Card
![Quota Card](assets/screenshots/quota-card.png)

### AI Working Composer Glow
![Composer Glow](assets/screenshots/composer-glow.png)

### Native Settings Panel
![Settings Panel](assets/screenshots/settings-panel.png)

## Requirements

- **Antigravity 2.0** (on cold start without a debug port, the plugin automatically relaunches once with `--remote-debugging-port=0` and built-in loop protection)
- **Node.js 22+** (or Antigravity's bundled `agy-node`)

## Installation

```bash
git clone git@github.com:lic2050/AntigravityX.git
cd AntigravityX
chmod +x install.sh
./install.sh
```

The script copies the plugin bundle into `~/.gemini/config/plugins/antigravity-x/`. Antigravity discovers and starts the `quota-bar` sidecar automatically—no manual config edits required.

The installer resolves a runtime the same way Powertools does: system `node` (>= 22) first, otherwise Antigravity's bundled `agy-node`, so machines without a global Node.js still work.

## How it mounts

The UI mounting model follows [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools):

1. **Persistent document-start script** — the sidecar registers the UI script with `Page.addScriptToEvaluateOnNewDocument`, so every new document (reload, route rebuild, renderer restart) re-mounts the card by itself instead of relying on a fixed post-reload delay.
2. **Health probe instead of blind re-injection** — each 5s tick runs a lightweight `Runtime.evaluate` probe; the full script is re-executed only when the mounted version is missing or stale.
3. **Main-window targeting** — only the app shell (`/` or `/c/...`) is a mount target; plugin iframes and `data:` splash pages are ignored (with a fallback to all local pages if nothing matches).
4. **Clean detach** — the registration is removed via `Page.removeScriptToEvaluateOnNewDocument` when the CDP session closes.

## Configuration

Open Antigravity **Settings** -> **AntigravityX** (or click `⚙` on the bottom-left card):

1. **Enable AntigravityX** (Master Switch): Enables or disables the entire plugin. Sub-options are editable only when enabled.
2. **Language**: `System` / `简体中文` / `English`.
3. **Show Model Quota**: top-level master toggle. When on, it reveals nested options:
   1. **Panel Style**: `Tab Switch` (new design, Gemini / Claude on separate tabs) or `Show All` (classic).
   2. **Claude Display** (only when `Show All` is chosen): `Gemini Only` (with optional `Show Claude & GPT on hover`) or `Show All`.
5. **Card Background**: choose from 6 thumbnail tabs — `Soft Glow`, `Aurora`, `Neon Night`, `Aurora Glass`, `Warm Coral`, `Tech Grid`. Applies instantly and is saved automatically.
6. **Working Composer Glow**:
   - Toggle on/off
   - Palette selection: `Stellar`, `Glacier`, `Sunset`, `Cyber`
7. **Enhanced Prompt** (on by default): an icon-only `✨` button in the composer toolbar (hover for its label) calls the selected Antigravity built-in model (`Auto` or any available model in Settings) to optimize your draft; click again to restore.
8. **Composer Skill Switches** (on by default):
   - The master switch shows or hides the row under the composer; the list only holds what you added. Hit `Add` to scan the machine and pick a skill (it is added to the list and appears under the composer); `×` removes it
   - Each item can be toggled in place; toggling moves the skill folder between `~/.gemini/config/skills` (or `plugins`) and a sibling `.disabled` folder, so the source repo is untouched and every move is reversible
   - Sources sharing a name collapse into one switch (e.g. PonyTail's plugin `rules/` + `skills/` plus the `skills` link move together)
   - Plugins that ship a sidecar, and plugins already disabled in the host config, are not listed, so a running process is never orphaned
   - Effective for **new sessions**; a conversation already in progress may keep the old rules
9. **Updates**:
   - `Check for updates` button, plus auto-check every 6 hours
   - A new version is announced once; `Update now` rewrites the installed plugin, and Antigravity picks it up after restart

## Troubleshooting after restart

The plugin needs CDP injection: **Antigravity must be started with `--remote-debugging-port`**, otherwise `DevToolsActivePort` is missing and the sidecar can read quotas but never inject the card.

```bash
./verify.sh
```

It checks installed files/version, `plugins[antigravity-x]`, `DevToolsActivePort` + `/json/list`, the live mount state (`__antigravityXState` version and card presence), `settings.json` / `relaunch-state.json`, and prints the tail of `run.log`.

- Log: `~/.gemini/antigravity/plugin_data/antigravity-x/run.log`
- Settings: `~/.gemini/antigravity/plugin_data/antigravity-x/settings.json` (the renderer origin changes on every launch, so `localStorage` is not durable — the sidecar owns the copy)
- Relaunch guard: `~/.gemini/antigravity/plugin_data/antigravity-x/relaunch-state.json` (delete it to allow one more auto relaunch)
- Disable auto relaunch: `ANTIGRAVITY_X_NO_AUTO_RELAUNCH=1`, then start manually with `open -a Antigravity --args --remote-debugging-port=0`

## Uninstall

Remove the installed plugin directory (or disable it in Antigravity Customizations):

```bash
./install.sh --uninstall
```

That deletes both the plugin bundle and its `plugin_data` directory. The manual equivalent:

```bash
rm -rf ~/.gemini/config/plugins/antigravity-x
```

## Acknowledgements

- The AI working composer glow effect is inspired by and pays tribute to [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools).

## License

[MIT](LICENSE)
