# AntigravityX

English | [简体中文](README_zh-CN.md)

A lightweight, zero-dependency **Antigravity 2.0** plugin that displays **Gemini** and **Claude / GPT** 5-hour & weekly remaining quotas above the bottom-left settings button, paired with a smooth **AI working composer glow** effect and a native settings panel.

## Features

- **Real-time Quota Card**: Displays 5-hour and weekly remaining percentages, color-coded progress bars, and reset countdowns above the bottom-left Settings button. Click the card anytime to refresh.
- **Flexible Display Modes**:
  - **Show All**: Always display both Gemini and Claude / GPT quotas.
  - **Gemini Only**: Show Gemini by default, with an optional **"Show Claude & GPT on hover"** toggle.
- **AI Working Composer Glow**: Smoothly animates a full-gradient glowing arc around the chat input box while the AI is working, and fades out cleanly with zero idle CPU usage. Supports 4 palettes: `Stellar`, `Glacier`, `Sunset`, and `Cyber`.
- **Native Settings Entrypoint**: Injects an **AntigravityX** tab directly into Antigravity's Settings dialog (`Settings` -> `AntigravityX`, or click the `⚙` icon on the card).
- **Bilingual UI (EN / ZH)**: Supports System auto-detection, English, and Simplified Chinese (`简体中文`).
- **Enhanced Prompt (✨)**: A one-click icon button in the composer toolbar that calls an Antigravity built-in model to refine your draft into a clear, structured prompt (selectable in Settings). Click again to restore the original.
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

## Configuration

Open Antigravity **Settings** -> **AntigravityX** (or click `⚙` on the bottom-left card):

1. **Enable AntigravityX** (Master Switch): Enables or disables the entire plugin. Sub-options are editable only when enabled.
2. **Language**: `System` / `简体中文` / `English`.
3. **Show Model Quota**:
   - `Gemini Only` (with optional `Show Claude & GPT on hover`)
   - `Show All`
4. **Working Composer Glow**:
   - Toggle on/off
   - Palette selection: `Stellar`, `Glacier`, `Sunset`, `Cyber`
5. **Enhanced Prompt** (on by default): an icon-only `✨` button in the composer toolbar (hover for its label) calls the selected Antigravity built-in model (`Auto` or any available model in Settings) to optimize your draft; click again to restore.
6. **Updates**:
   - `Check for updates` button, plus auto-check every 6 hours
   - A new version is announced once; `Update now` rewrites the installed plugin, and Antigravity picks it up after restart

## Troubleshooting after restart

The plugin needs CDP injection: **Antigravity must be started with `--remote-debugging-port`**, otherwise `DevToolsActivePort` is missing and the sidecar can read quotas but never inject the card.

```bash
./verify.sh
```

It checks installed files/version, `plugins[antigravity-x]`, `DevToolsActivePort` + `/json/list`, `settings.json` / `relaunch-state.json`, and prints the tail of `run.log`.

- Log: `~/.gemini/antigravity/plugin_data/antigravity-x/run.log`
- Settings: `~/.gemini/antigravity/plugin_data/antigravity-x/settings.json` (the renderer origin changes on every launch, so `localStorage` is not durable — the sidecar owns the copy)
- Relaunch guard: `~/.gemini/antigravity/plugin_data/antigravity-x/relaunch-state.json` (delete it to allow one more auto relaunch)
- Disable auto relaunch: `ANTIGRAVITY_X_NO_AUTO_RELAUNCH=1`, then start manually with `open -a Antigravity --args --remote-debugging-port=0`

## Uninstall

Remove the installed plugin directory (or disable it in Antigravity Customizations):

```bash
rm -rf ~/.gemini/config/plugins/antigravity-x
```

## Acknowledgements

- The AI working composer glow effect is inspired by and pays tribute to [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools).

## License

[MIT](LICENSE)
