#!/bin/sh
set -eu

SRC_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
CONFIG_DIR="${HOME}/.gemini/config"
LEGACY_DIR="${CONFIG_DIR}/plugins/gemini-quota"
DEST_DIR="${CONFIG_DIR}/plugins/antigravity-x"
DATA_DIR="${HOME}/.gemini/antigravity/plugin_data/antigravity-x"

version_of() {
  sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$1" | head -n 1
}

VERSION=$(version_of "${SRC_DIR}/plugin.json")
if [ -z "${VERSION}" ]; then
  echo "错误: 无法从 plugin.json 读取版本号" >&2
  exit 1
fi

# 清理旧版插件目录，避免双份 sidecar 同时运行
if [ -d "${LEGACY_DIR}" ]; then
  rm -rf "${LEGACY_DIR}"
  echo "已移除旧版插件目录: ${LEGACY_DIR}"
fi

mkdir -p "${DEST_DIR}/sidecars/quota-bar" "${DATA_DIR}"

# 先拷代码、最后拷 plugin.json：宿主会监听插件目录并重启 sidecar，
# 若先写新版本号而后写代码，重启瞬间会读到"新清单 + 旧代码"的组合。
for rel in sidecars/quota-bar/main.mjs sidecars/quota-bar/sidecar.json plugin.json; do
  cp "${SRC_DIR}/${rel}" "${DEST_DIR}/${rel}"
  if ! cmp -s "${SRC_DIR}/${rel}" "${DEST_DIR}/${rel}"; then
    echo "错误: 拷贝校验失败 ${rel}" >&2
    exit 1
  fi
done

# 安装后必须清掉旧的自动重启状态，否则上一次的 gaveUp / 尝试次数会继续压制新版本
rm -f "${DATA_DIR}/relaunch-state.json"

node --check "${DEST_DIR}/sidecars/quota-bar/main.mjs"

# 在宿主配置里显式启用插件（只补 plugins.antigravity-x.enabled，不动其它字段）。
# 宿主运行时会用内存态整份重写 config.json，把外部写入的未知键抹掉，所以必须在应用退出后写。
app_running() {
  command -v pgrep >/dev/null 2>&1 || return 1
  pgrep -x Antigravity >/dev/null 2>&1
}

if app_running; then
  echo "提示: Antigravity 正在运行，跳过 config.json 写入（退出时会被覆盖）。"
  echo "      如需写入启用标记，请 Cmd+Q 退出应用后重新执行本脚本。"
elif command -v node >/dev/null 2>&1; then
  node -e '
const fs = require("fs");
const path = require("path");
const configDir = process.argv[1];
const file = path.join(configDir, "config.json");
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(file, "utf8")); } catch { cfg = {}; }
if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) cfg = {};
cfg.plugins = (cfg.plugins && typeof cfg.plugins === "object" && !Array.isArray(cfg.plugins)) ? cfg.plugins : {};
const prev = cfg.plugins["antigravity-x"] || {};
const next = Object.assign({}, prev, { enabled: true });
if (JSON.stringify(prev) === JSON.stringify(next)) {
  console.log("插件已是启用状态: plugins[antigravity-x].enabled = true");
} else {
  try { fs.copyFileSync(file, file + ".bak"); } catch {}
  fs.writeFileSync(file + ".tmp", JSON.stringify(cfg, null, 2) + "\n", { encoding: "utf8" });
  fs.renameSync(file + ".tmp", file);
  console.log("已写入启用标记: plugins[antigravity-x].enabled = true（原文件备份为 config.json.bak）");
}
' "${CONFIG_DIR}"
else
  echo "警告: 未找到 node，跳过自动启用，请手动在 config.json 的 plugins.antigravity-x 写入 {\"enabled\": true}" >&2
fi

echo ""
echo "已安装 AntigravityX v${VERSION} 到: ${DEST_DIR}"
echo "插件数据目录: ${DATA_DIR}（settings.json / relaunch-state.json / run.log）"
echo ""
echo "接下来:"
echo "  1. 完全退出 Antigravity（Cmd+Q），再重新打开"
echo "  2. 首次启动若未带调试端口，插件会自动带 --remote-debugging-port=0 重启一次应用"
echo "  3. 运行 ./verify.sh 查看注入状态与日志"
