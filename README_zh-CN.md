# AntigravityX

[English](README.md) | 简体中文

一个轻量、零外部依赖的 **Antigravity 2.0** 插件：在左下角「设置」按钮上方实时显示 **Gemini** 与 **Claude / GPT** 的 5 小时及本周剩余额度，并提供 **AI 工作时输入框流光效果** 与原生设置页配置入口。

## 核心特性

- **左下角实时额度卡片**：在左下角设置按钮上方显示 5 小时与本周剩余百分比、状态色进度条及重置倒计时，点击卡片可立即刷新。
- **灵活的显示规则**：
  - **显示全部**：常驻同时展示 Gemini 与 Claude / GPT 额度。
  - **只显示 Gemini**：默认仅显示 Gemini，并可勾选 **「鼠标悬停时显示 Claude 和 GPT 额度」**。
- **AI 工作时输入框流光**：AI 运行时沿聊天输入框外框平滑旋转全渐变流光光环，空闲时柔和淡出且零后台占用；内置 4 套配色：**Gemini**、**极光**、**炫彩**、**霓虹**。
- **原生设置页内核入口**：在 Antigravity 原生设置弹窗左侧导航栏注入 **✦ AntigravityX** 入口（也可点击卡片右上角 `⚙` 直达）。
- **中英双语支持**：支持跟随系统、简体中文与 English 实时切换。
- **零依赖实现**：仅使用 Node.js 22+ 原生 `fetch` 与 `WebSocket`，通过本地 Language Server RPC 与 CDP 注入完成。

## 界面截图

### 左下角模型额度卡片
![额度卡片](assets/screenshots/quota-card.png)

### AI 工作时输入框流光
![输入框流光](assets/screenshots/composer-glow.png)

### 原生设置页配置面板
![设置面板](assets/screenshots/settings-panel.png)

## 环境要求

- **Antigravity 2.0**（已开启调试端口 `DevToolsActivePort`）
- **Node.js 22+**（或使用 Antigravity 内置的 `agy-node`）

## 安装方式

```bash
git clone git@github.com:lic2050/AntigravityX.git
cd AntigravityX
chmod +x install.sh
./install.sh
```

脚本会将插件安装至 `~/.gemini/config/plugins/antigravity-x/`，Antigravity 会自动发现并拉起后台 sidecar，无需手动修改配置文件。

## 配置说明

打开 Antigravity **设置** -> **AntigravityX**（或点击左下角额度卡片右上角 `⚙`）：

1. **启用 AntigravityX（总开关）**：开启后才可修改下方子配置；关闭后将隐藏额度卡片并停用流光效果。
2. **界面语言**：支持 `跟随系统` / `简体中文` / `English`。
3. **显示模型额度**：
   - `只显示 Gemini`（可额外勾选 `鼠标悬停时显示 Claude 和 GPT 额度`）
   - `显示全部`
4. **工作时输入框流光**：
   - 独立开关控制
   - 流光配色：`Gemini`、`极光`、`炫彩`、`霓虹`

## 卸载方式

在 Antigravity 插件管理中停用，或直接删除插件目录：

```bash
rm -rf ~/.gemini/config/plugins/antigravity-x
```

## 致谢

- AI 工作时输入框流光效果参考并致敬了 [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools) 项目。

## 开源协议

[MIT](LICENSE)
