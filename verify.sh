#!/bin/sh
# AntigravityX 重启后自检脚本：确认插件是否已注册、已加载、已注入。
set -u

CONFIG_DIR="${HOME}/.gemini/config"
PLUGIN_DIR="${CONFIG_DIR}/plugins/antigravity-x"
DATA_DIR="${HOME}/.gemini/antigravity/plugin_data/antigravity-x"
PORT_FILE="${AGY_BROWSER_ACTIVE_PORT_FILE:-${HOME}/Library/Application Support/Antigravity/DevToolsActivePort}"

ok=0
fail=0
pass() { echo "  [OK]   $1"; ok=$((ok + 1)); }
bad() { echo "  [FAIL] $1"; fail=$((fail + 1)); }
warn() { echo "  [WARN] $1"; }

echo "== 1. 安装文件 =="
for f in plugin.json sidecars/quota-bar/sidecar.json sidecars/quota-bar/main.mjs; do
  if [ -f "${PLUGIN_DIR}/${f}" ]; then pass "${f}"; else bad "缺少 ${PLUGIN_DIR}/${f}"; fi
done

if [ -f "${PLUGIN_DIR}/plugin.json" ]; then
  ver=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "${PLUGIN_DIR}/plugin.json" | head -n 1)
  echo "  [INFO] 已安装版本: ${ver:-未知}"
  node --check "${PLUGIN_DIR}/sidecars/quota-bar/main.mjs" 2>/dev/null && pass "main.mjs 语法正确" || bad "main.mjs 语法错误"
fi

echo "== 2. 插件注册 =="
node -e '
const fs = require("fs"), path = require("path");
const file = path.join(process.argv[1], "config.json");
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
const entry = cfg?.plugins?.["antigravity-x"];
if (!entry) { console.log("  [WARN] config.json 中没有 plugins[antigravity-x]，本地插件通常可被发现，但建议执行 install.sh 写入 enabled:true"); process.exit(0); }
if (entry.enabled === false) { console.log("  [FAIL] plugins[antigravity-x].enabled = false，插件被禁用"); process.exit(1); }
console.log("  [OK]   plugins[antigravity-x].enabled = " + (entry.enabled === true));
' "${CONFIG_DIR}"
[ $? -eq 0 ] || fail=$((fail + 1))

echo "== 3. CDP 调试通道（注入前提）=="
if [ -f "${PORT_FILE}" ]; then
  port=$(head -n 1 "${PORT_FILE}" | tr -d '[:space:]')
  pass "DevToolsActivePort 存在: ${PORT_FILE} (port=${port})"
  if curl -fsS --max-time 3 "http://127.0.0.1:${port}/json/version" >/dev/null 2>&1; then
    pass "CDP /json/version 可访问"
  else
    bad "CDP 端口 ${port} 不可访问"
  fi
  pages=$(curl -fsS --max-time 3 "http://127.0.0.1:${port}/json/list" 2>/dev/null | node -e '
let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
  try {
    const list = JSON.parse(s).filter(t => t.type === "page" && /^https?:\/\/(127\.0\.0\.1|localhost)/.test(t.url || ""));
    console.log(list.length);
    for (const t of list) console.log("    - " + t.url);
  } catch { console.log("0"); }
});')
  count=$(printf '%s\n' "${pages}" | head -n 1)
  if [ "${count:-0}" -gt 0 ]; then
    pass "可注入页面 ${count} 个"
    printf '%s\n' "${pages}" | tail -n +2
  else
    bad "没有可注入的本地页面目标"
  fi
else
  bad "缺少 ${PORT_FILE}：应用不是用 --remote-debugging-port 启动的，插件无法注入"
  echo "         正常情况插件会自动带该参数重启一次应用；若反复失败请查看下方 run.log"
fi

echo "== 4. 前端挂载状态 =="
node -e '
const fs = require("fs");
const portFile = process.argv[1];
let port = null;
try { port = Number(fs.readFileSync(portFile, "utf8").split(/\r?\n/)[0].trim()); } catch {}
if (!Number.isInteger(port) || port < 1) { console.log("  [WARN] 读不到调试端口，跳过挂载探测"); process.exit(0); }
const probe = `(() => { const s = globalThis.__antigravityXState; return { version: s && typeof s.version === "string" ? s.version : null, ready: document.readyState, card: !!document.getElementById("antigravity-x-card"), pending: !!globalThis.__antigravityXMountPending, href: String(location.href || "").slice(0, 80) }; })()`;
(async () => {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) })).json();
  const pages = list.filter(t => t.type === "page" && /^https?:\/\/(127\.0\.0\.1|localhost)/.test(t.url || ""));
  const hub = pages.find(t => { try { const p = new URL(t.url).pathname; return p === "/" || p.startsWith("/c/"); } catch { return false; } }) || pages[0];
  if (!hub) { console.log("  [FAIL] 没有可探测的主窗口页面"); process.exit(1); }
  const ws = new WebSocket(hub.webSocketDebuggerUrl);
  const result = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 5000);
    ws.addEventListener("open", () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: probe, returnByValue: true } })));
    ws.addEventListener("message", (e) => { const m = JSON.parse(String(e.data)); if (m.id === 1) { clearTimeout(timer); resolve(m.result?.result?.value || null); } });
    ws.addEventListener("error", () => { clearTimeout(timer); resolve(null); });
  });
  try { ws.close(); } catch {}
  if (!result) { console.log("  [FAIL] 无法在主窗口执行探测表达式"); process.exit(1); }
  console.log("  [INFO] 页面: " + result.href);
  if (result.version) console.log("  [OK]   前端脚本已挂载，版本 " + result.version + (result.card ? "（额度卡片存在）" : "（卡片按设置隐藏）"));
  else { console.log("  [FAIL] 前端脚本未挂载：__antigravityXState 不存在"); process.exit(1); }
  if (result.pending) console.log("  [WARN] 常驻脚本仍在等待 DOMContentLoaded");
})();
' "${PORT_FILE}"
[ $? -eq 0 ] || fail=$((fail + 1))

echo "== 5. 插件状态文件 =="
if [ -f "${DATA_DIR}/relaunch-state.json" ]; then
  echo "  [INFO] relaunch-state.json:"
  sed 's/^/         /' "${DATA_DIR}/relaunch-state.json"
else
  warn "还没有 relaunch-state.json（说明 CDP 一直可用，插件从未需要自动重启）"
fi
if [ -f "${DATA_DIR}/settings.json" ]; then
  pass "settings.json 已落盘（设置可跨重启保持）"
else
  warn "还没有 settings.json（首次修改设置后生成）"
fi

echo "== 6. 运行日志（最近 15 行）=="
if [ -f "${DATA_DIR}/run.log" ]; then
  tail -n 15 "${DATA_DIR}/run.log" | sed 's/^/  /'
else
  warn "没有 run.log：sidecar 可能根本没被拉起"
fi

echo ""
echo "结果: ${ok} 项通过, ${fail} 项失败"
[ "${fail}" -eq 0 ] || exit 1
