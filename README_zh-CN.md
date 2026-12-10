# AntigravityX

[English](README.md) | 简体中文

一个轻量、零外部依赖的 **Antigravity 2.0** 插件：在左下角「设置」按钮上方实时显示 **Gemini** 与 **Claude / GPT** 的本周及 5 小时剩余额度，并提供 **AI 工作时输入框流光**、**结合上下文的增强提示词（✨）**、**输入框 Skill 快捷开关** 以及 Bento 风格的原生设置面板。

## 核心特性

- **左下角实时额度卡片**：在左下角设置按钮上方显示**本周（上）**与**5 小时（下）**剩余百分比、状态色进度条及重置倒计时，点击卡片可立即刷新。
- **两种面板样式**（设置页即时切换）：
  - **Tab 切换**（默认）：卡片顶部用 `Gemini` / `Claude` 分段标签切换，支持滑动指示器、内容交叉淡入与进度条重新生长。
  - **同时显示**（经典）：Gemini 与 Claude / GPT 常驻同屏；可选「显示全部」或「只显示 Gemini」（支持勾选 **「鼠标悬停时显示 Claude 和 GPT 额度」**）。
- **6 套卡片背景**：**素光**、**极光**、**霓虹夜色**、**极光玻璃**、**暖阳珊瑚**、**科技点阵**。每套主题自动响应 Antigravity 浅色/深色模式，底色、文字与进度条同步切换。
- **AI 工作时输入框流光**：AI 运行时沿聊天输入框外框平滑旋转全渐变流光光环，空闲淡出且零后台占用；支持速度调节（`0.3x`–`2.5x`）与 4 套配色：**星途**、**冰川**、**暮霞**、**赛博**。
- **上下文感知的增强提示词（✨）**：
  - 输入框操作区一键调用 Antigravity 内置模型（支持自动推荐或手动指定），将口语化草稿改写为同语言的清晰、结构化指令。
  - 自动融合与当前输入强相关的**项目上下文**（技术栈、目录结构、`AGENTS.md` / 规范文件与 Git 近期变更）和**会话历史**（近期轮次结论、涉及文件与符号），精准补全指代且避免引入无关冗余。
  - **完善的状态与交互**：优化中展示旋转加载环并**支持点击取消**；等待期间若手动改写输入框自动跳过覆写；优化后未改动时按钮切换为 `↺` 一键还原原文，若继续手动修改则主按钮自动切回 `✨` 重新增强，同时在左侧浮现独立 `↺` 按钮随时还原原文。
- **输入框 Skill 快捷开关**：在聊天输入框下方随时启停 **PonyTail** 等规则型 skill / plugin；同名多来源一次协同启停，在 Windows 宿主持有目录监听句柄（`EPERM`）时自动降级为文件级迁移，设置页原地滑动更新零闪烁。
- **Bento 风格原生设置面板**：在 Antigravity 原生设置弹窗左侧注入 **✦ AntigravityX** 入口（或点击卡片右上角 `⚙` 直达）。顶部保留极光微光总开关横幅（关闭后隐藏下方全部 Tab），下方按 **额度卡片 / 输入框 / 通用** 三个 Tab 清晰分区。
- **中英双语 & 代理友好的在线更新**：支持跟随系统 / 简体中文 / English；在线检查更新自动读取环境变量与系统代理（Windows WinINET / macOS `scutil`），内置 GitHub 仓库入口与最新版本更新说明展示。
- **零外部依赖**：纯 Node.js 22+ 原生能力（`fetch`、`WebSocket`、`http`/`https`/`tls`），通过本地 Language Server RPC 与 CDP 注入实现。

## 界面截图

### 左下角模型额度卡片
![额度卡片](assets/screenshots/quota-card.png)

### 输入框流光、增强提示词（✨）与 Skill 开关条
![输入框流光与工具条](assets/screenshots/composer-glow.png)

### 原生设置面板 · 额度卡片
![设置面板 - 额度卡片](assets/screenshots/settings-panel.png)

### 原生设置面板 · 输入框
![设置面板 - 输入框](assets/screenshots/settings-composer.png)

### 原生设置面板 · 通用与更新
![设置面板 - 通用](assets/screenshots/settings-general.png)

## 环境要求

- **Antigravity 2.0**（冷启动未检测到调试端口时，插件会自动带 `--remote-debugging-port=0` 重启一次启用调试端口，内置防循环保护）
- **Node.js 22+**（或使用 Antigravity 内置的 `agy-node`）
- 支持 **macOS**、**Windows** 与 **Linux**

## 安装方式

### macOS / Linux

```bash
git clone https://github.com/lic2050/AntigravityX.git
cd AntigravityX
chmod +x install.sh
./install.sh
```

脚本会按顺序将 `sidecars/quota-bar/main.mjs`、`sidecars/quota-bar/sidecar.json`、`changelog.json` 与 `plugin.json` 安装至 `~/.gemini/config/plugins/antigravity-x/`，Antigravity 会自动发现并拉起后台 sidecar，无需手动修改配置文件。

### Windows（PowerShell）

```powershell
git clone https://github.com/lic2050/AntigravityX.git
cd AntigravityX
$dest = Join-Path $env:USERPROFILE ".gemini\config\plugins\antigravity-x"
New-Item -ItemType Directory -Force -Path (Join-Path $dest "sidecars\quota-bar") | Out-Null
foreach ($f in @("sidecars\quota-bar\main.mjs", "sidecars\quota-bar\sidecar.json", "changelog.json", "plugin.json")) {
  Copy-Item $f (Join-Path $dest $f) -Force
}
```

> 请保持最后复制 `plugin.json`，确保宿主监听到清单更新并重启 sidecar 时新版代码与更新日志已就绪。

## 挂载方式

UI 挂载模型参考 [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools)：

1. **常驻 document-start 脚本**：通过 `Page.addScriptToEvaluateOnNewDocument` 注册前端脚本，页面重载、路由重建或渲染进程重启后自动补挂。
2. **轻量健康探测**：每 5 秒做一次轻量 `Runtime.evaluate` 探测，仅在挂载缺失或版本过期时补挂。
3. **跨平台侧栏挂载**：自动跳过 `[data-testid="settings-button"]` 外层横向 flex 容器，将卡片稳妥插入外层竖向容器的设置行正上方。
4. **主窗口优先**：优先挂载应用 shell（`/` 或 `/c/...`），忽略插件 iframe 与 `data:` 占位页。

## 配置说明

打开 Antigravity **设置** -> **AntigravityX**（或点击左下角额度卡片右上角 `⚙`）：

- **顶部总开关（AntigravityX）**：控制插件整体启停；关闭后下方全部 Tab 自动隐藏，并移除额度卡片与流光效果。
- **额度卡片 Tab**：
  - **显示模型额度**：控制卡片显隐，支持切换 `Tab 切换` 与 `同时显示`（经典模式支持 `只显示 Gemini` + 悬停展开 Claude / GPT）。
  - **卡片背景**：6 套材质卡片（`素光` / `极光` / `霓虹夜色` / `极光玻璃` / `暖阳珊瑚` / `科技点阵`），点击即时生效。
- **输入框 Tab**：
  - **工作时输入框流光**：独立开关、流光速度滑块（`0.3x`–`2.5x`）与 4 套配色（`星途` / `冰川` / `暮霞` / `赛博`）。
  - **增强提示词**：控制 `✨` 按钮显隐，可选择 `自动（推荐快速模型）` 或手动指定内置模型。
  - **输入框 Skill 开关**：控制开关条显隐，点 `+ 添加` 扫描并添加本机 skill / plugin；卡片内滑动开关原地启停零闪烁，`×` 可从列表移除（对**新会话**立即生效）。
- **通用 Tab**：
  - **界面语言**：`跟随系统` / `简体中文` / `English`。
  - **检查更新**：内置 `GitHub ↗` 仓库直达、手动 `检查更新`、每 6 小时自动检查开关，以及当前/最新版本的更新说明列表（数据源 `changelog.json`）。

## 重启后排查

插件依赖 CDP 注入：**Antigravity 必须带 `--remote-debugging-port` 启动**，否则 `DevToolsActivePort` 不存在，sidecar 无法向页面注入卡片。

```bash
./verify.sh
```

常见定位路径：

- 日志：`~/.gemini/antigravity/plugin_data/antigravity-x/run.log`
- 设置持久化：`~/.gemini/antigravity/plugin_data/antigravity-x/settings.json`（渲染进程端口每次启动变化，配置由 sidecar 持久化）
- 自动重启状态：`~/.gemini/antigravity/plugin_data/antigravity-x/relaunch-state.json`（删除后重新允许自动重启一次）
- 关闭自动重启：设置环境变量 `ANTIGRAVITY_X_NO_AUTO_RELAUNCH=1`

## 卸载方式

在 Antigravity 插件管理中停用，或执行：

```bash
./install.sh --uninstall
```

或手动删除 `~/.gemini/config/plugins/antigravity-x` 目录。

## 致谢

- AI 工作时输入框流光效果与常驻挂载模型参考并致敬了 [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools) 项目。

## 开源协议

[MIT](LICENSE)
