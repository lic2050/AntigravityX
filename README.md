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
- **Zero Dependencies**: Powered purely by Node.js 22+ built-in `fetch` and `WebSocket` over Antigravity's local Language Server RPC and CDP.

## Screenshots

### Bottom-Left Quota Card
![Quota Card](assets/screenshots/quota-card.png)

### AI Working Composer Glow
![Composer Glow](assets/screenshots/composer-glow.png)

### Native Settings Panel
![Settings Panel](assets/screenshots/settings-panel.png)

## Requirements

- **Antigravity 2.0** (running with `DevToolsActivePort` / `--remote-debugging-port`)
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

## Uninstall

Remove the installed plugin directory (or disable it in Antigravity Customizations):

```bash
rm -rf ~/.gemini/config/plugins/antigravity-x
```

## Acknowledgements

- The AI working composer glow effect is inspired by and pays tribute to [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools).

## License

[MIT](LICENSE)
