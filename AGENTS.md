# AntigravityX 开发、更新与发版规范

## 1. 日常改动记录规则

- 每次在本地完成功能新增、体验优化或问题修复后，需同步在根目录 `changelog.json` 的 `unreleased` 字段中追加简明、面向用户的改动说明：
  - `unreleased.zh`：简体中文条目
  - `unreleased.en`：英文条目
- 未正式发版前，只往 `unreleased` 累积，不要直接修改已发布的旧版本记录。

## 2. 发版流程（Release Checklist）

准备发版时按以下顺序执行：

1. **整理更新说明**：
   - 将 `changelog.json` 中 `unreleased.zh` / `unreleased.en` 的内容归类精简，作为最新一条插入 `releases` 数组首位（包含 `version`、`date`、`notes.zh`、`notes.en`）。
   - 清空 `unreleased.zh` 与 `unreleased.en`。
2. **递增版本号**：
   - 更新 `plugin.json` 的 `version`（语义化版本号 `x.y.z`）。`plugin.json` 是版本号的唯一来源，`main.mjs` 运行期与更新检测均直接读取此字段。
   - 保持 `changelog.json` 中 `releases[0].version` 与 `plugin.json` 的 `version` 一致。
3. **语法校验与本机安装验证**：
   - 执行 `node --check sidecars/quota-bar/main.mjs` 确认无语法错误。
   - 按「先代码与数据、最后 `plugin.json`」的顺序部署到 `~/.gemini/config/plugins/antigravity-x/`：
     1. `sidecars/quota-bar/main.mjs`
     2. `sidecars/quota-bar/sidecar.json`
     3. `changelog.json`
     4. `plugin.json`
   - 确认 `run.log` 中新版 sidecar 正常启动并注入，页面功能与更新说明展示无误。
4. **提交并推送**：
   - 将变更提交并推送到 GitHub `main` 分支（在线检查更新与一键更新均直接拉取 `raw.githubusercontent.com/lic2050/AntigravityX/main/`）。

## 3. 在线更新与安装机制约束

- **更新拉取文件**：`checkForUpdate()` 拉取远端 `plugin.json`（并尝试拉取 `changelog.json`，缺失时降级忽略）；`installUpdate()` 下载并原子替换 `sidecars/quota-bar/main.mjs`、`sidecars/quota-bar/sidecar.json`、`changelog.json`（可选）与 `plugin.json`。
- **同版本守卫**：前端注入脚本会比对 `window.__antigravityXState.version` 与 `plugin.json` 的版本号；同版本不会覆盖已运行的前端脚本，本机调试热替换时需递增补丁版本号。
- **跨平台兼容**：
  - 侧栏挂载需跳过 `[data-testid="settings-button"]` 外层横向 flex 容器，插到外层竖向容器对应行上方。
  - Windows 下宿主目录监听可能导致 `renameSync(dir)` 报 `EPERM`，搬移目录须保留文件级回退并按实际文件判定启停状态。
  - 外网更新请求须保留环境变量与系统代理（WinINET / macOS `scutil`）支持。
