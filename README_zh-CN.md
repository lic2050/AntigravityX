# AntigravityX

[English](README.md) | 简体中文

一个轻量、零外部依赖的 **Antigravity 2.0** 插件：在左下角「设置」按钮上方实时显示 **Gemini** 与 **Claude / GPT** 的 5 小时及本周剩余额度，并提供 **AI 工作时输入框流光效果** 与原生设置页配置入口。

## 核心特性

- **左下角实时额度卡片**：在左下角设置按钮上方显示 5 小时与本周剩余百分比、状态色进度条及重置倒计时，点击卡片可立即刷新。
- **两种面板样式**（设置页可切换，即时生效）：
  - **Tab 切换**（默认，新设计）：卡片顶部用 `Gemini` / `Claude` 分段标签切换，指示器滑动 + 内容交叉淡入 + 进度条重新生长。
  - **同时显示**（旧样式）：Gemini 与 Claude / GPT 常驻同屏；可选「显示全部」或「只显示 Gemini」，后者可勾选 **「鼠标悬停时显示 Claude 和 GPT 额度」**。
- **6 套卡片背景**：在设置页选择额度卡片外观，切换即时生效——**素光**、**极光**、**霓虹夜色**、**极光玻璃**、**暖阳珊瑚**、**科技点阵**。每套都自动响应 Antigravity 的浅色/深色模式（跟随宿主 `--background` 亮度），切换主题时卡片底色、文字与进度条同步换档。
- **AI 工作时输入框流光**：AI 运行时沿聊天输入框外框平滑旋转全渐变流光光环，空闲时柔和淡出且零后台占用；内置 4 套配色：**星途**、**冰川**、**暮霞**、**赛博**。
- **原生设置页内核入口**：在 Antigravity 原生设置弹窗左侧导航栏注入 **✦ AntigravityX** 入口（也可点击卡片右上角 `⚙` 直达）。
- **中英双语支持**：支持跟随系统、简体中文与 English 实时切换。
- **增强提示词（✨）**：输入框右下角工具条一键调用 Antigravity 内置模型将草稿优化为清晰、结构化的提示词，支持在设置页自由选择内置模型；再次点击可还原原文。
- **输入框 Skill 开关**：在聊天输入框下方显示 skill 快捷开关，一键启停 **PonyTail** 这类会改变写码风格的规则型 skill；同名来源（插件的 `rules/` + `skills/`、`~/.gemini/config/skills` 里的链接）一次全部启停。设置页默认只列已添加的开关，点 `添加` 才扫描机器上的 skill 供选择。
- **零依赖实现**：仅使用 Node.js 22+ 原生 `fetch` 与 `WebSocket`，通过本地 Language Server RPC 与 CDP 注入完成。

## 界面截图

### 左下角模型额度卡片
![额度卡片](assets/screenshots/quota-card.png)

### AI 工作时输入框流光
![输入框流光](assets/screenshots/composer-glow.png)

### 原生设置页配置面板
![设置面板](assets/screenshots/settings-panel.png)

## 环境要求

- **Antigravity 2.0**（冷启动未检测到调试端口时，插件会自动带 `--remote-debugging-port=0` 重启一次启用调试端口，内置防循环保护）
- **Node.js 22+**（或使用 Antigravity 内置的 `agy-node`）

## 安装方式

```bash
git clone git@github.com:lic2050/AntigravityX.git
cd AntigravityX
chmod +x install.sh
./install.sh
```

脚本会将插件安装至 `~/.gemini/config/plugins/antigravity-x/`，Antigravity 会自动发现并拉起后台 sidecar，无需手动修改配置文件。

安装脚本的运行时解析与 Powertools 一致：优先系统 `node`（>= 22），否则回退到 Antigravity 自带的 `agy-node`，因此没装全局 Node.js 的机器也能正常挂载。

## 挂载方式

UI 挂载模型参考 [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools)：

1. **常驻 document-start 脚本**：sidecar 用 `Page.addScriptToEvaluateOnNewDocument` 注册前端脚本，页面重载、路由重建、渲染进程重建后由 Chromium 自动补挂，不再依赖重载后固定延迟的补注入。
2. **健康探测替代盲注入**：每 5 秒只做一次轻量 `Runtime.evaluate` 探测，仅当挂载版本缺失或过期时才重新执行整段脚本。
3. **主窗口优先**：只挂应用 shell（`/` 或 `/c/...`），插件 iframe 与 `data:` 启动占位页不参与；匹配不到时回退到全部本地页面。
4. **干净卸载挂载**：CDP 会话关闭时通过 `Page.removeScriptToEvaluateOnNewDocument` 移除注册。

## 配置说明

打开 Antigravity **设置** -> **AntigravityX**（或点击左下角额度卡片右上角 `⚙`）：

1. **启用 AntigravityX（总开关）**：开启后才可修改下方子配置；关闭后将隐藏额度卡片并停用流光效果。
2. **界面语言**：支持 `跟随系统` / `简体中文` / `English`。
3. **显示模型额度**：顶层总开关。打开后其下才逐层展开：
   1. **面板样式**：`Tab 切换`（新样式，Gemini / Claude 分标签切换）或 `同时显示`（旧样式）。
   2. **Claude 显示方式**（仅选「同时显示」时出现）：`只显示 Gemini`（可额外勾选 `鼠标悬停时显示 Claude 和 GPT 额度`）或 `显示全部`。
5. **卡片背景**：从 6 个缩略图选项卡中选择 `素光` / `极光` / `霓虹夜色` / `极光玻璃` / `暖阳珊瑚` / `科技点阵`，点击即时生效并自动保存。
6. **工作时输入框流光**：
   - 独立开关控制
   - 流光配色：`星途`、`冰川`、`暮霞`、`赛博`
7. **增强提示词**（默认开启）：输入框右下角工具条显示 `✨` 图标按钮（鼠标悬停显示文案），点击调用设置页选定的 Antigravity 内置模型优化当前草稿，再点一次还原；支持“自动（推荐快速模型）”或手动指定具体模型。
8. **输入框 Skill 开关**（默认开启）：
   - 总开关控制是否在输入框下方显示开关条；列表默认只有已添加的项，点 `添加` 才会扫描机器上的 skill 并弹出候选，选中即加入列表并出现在输入框下方，`×` 可移除
   - 每一项都可直接启停；启停是把 skill 目录在 `~/.gemini/config/skills`（或 `plugins`）与同名 `.disabled` 目录之间搬移，不动源仓库、可随时切回
   - 同名多来源会合并成一个开关（例如 PonyTail 的插件 `rules/` + `skills/` 与 `skills` 目录里的链接会一起启停）
   - 带 sidecar 的插件与宿主里已显式关闭的插件不会出现在列表里，避免搬移正在运行的进程
   - 对**新会话**立即生效；已开始的对话可能仍带着旧规则
9. **检查更新**：
   - 手动 `检查更新` 按钮，默认每 6 小时自动检查一次
   - 同一版本只弹一次提示；点 `立即更新` 会重写已安装插件，重启 Antigravity 后生效

## 重启后排查

插件依赖 CDP 注入：**Antigravity 必须带 `--remote-debugging-port` 启动**，否则 `DevToolsActivePort` 不存在，sidecar 只能取到额度却无法把卡片注入页面。

```bash
./verify.sh
```

会依次检查：安装文件与版本、`plugins[antigravity-x]` 是否启用、`DevToolsActivePort` 与 `/json/list` 是否可用、主窗口的前端挂载状态（`__antigravityXState` 版本与卡片是否存在）、`settings.json` / `relaunch-state.json`，并打印 `run.log` 末尾内容。

常见定位信息：

- 日志：`~/.gemini/antigravity/plugin_data/antigravity-x/run.log`
- 设置持久化：`~/.gemini/antigravity/plugin_data/antigravity-x/settings.json`（渲染进程 origin 每次启动都换端口，localStorage 会丢，所以配置存在这里）
- 自动重启状态：`~/.gemini/antigravity/plugin_data/antigravity-x/relaunch-state.json`（删除后重新允许自动重启一次）
- 关闭自动重启：设置环境变量 `ANTIGRAVITY_X_NO_AUTO_RELAUNCH=1`，改为手动 `open -a Antigravity --args --remote-debugging-port=0`

## 卸载方式

在 Antigravity 插件管理中停用，或直接执行卸载：

```bash
./install.sh --uninstall
```

会同时删除插件目录与 `plugin_data` 数据目录。手动卸载等价于：

```bash
rm -rf ~/.gemini/config/plugins/antigravity-x
```

## 致谢

- AI 工作时输入框流光效果参考并致敬了 [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools) 项目。

## 开源协议

[MIT](LICENSE)
