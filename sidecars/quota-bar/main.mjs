import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const POLL_QUOTA_MS = 20_000;
const POLL_TARGETS_MS = 5_000;
const COLD_START_GRACE_MS = 2_500;
const RELAUNCH_MAX_ATTEMPTS = 2;
const RELAUNCH_VERIFY_MS = 45_000;
const RELAUNCH_RETRY_GAP_MS = 20_000;
const LOG_MAX_BYTES = 256 * 1024;
const HAS_DEBUG_PORT_RE = /(?:^|\s)--remote-debugging-port(?:=\S+|\s+\d+|\b)/;
const REPO_RAW_BASE = 'https://raw.githubusercontent.com/lic2050/AntigravityX/main/';

const SIDECAR_DIR = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = join(SIDECAR_DIR, '..', '..');

function readPluginManifest() {
  try {
    const parsed = JSON.parse(readFileSync(join(PLUGIN_DIR, 'plugin.json'), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// 版本号唯一来源是 plugin.json，避免 sidecar 与清单版本漂移导致更新检测永远提示"有新版"
function resolveWidgetVersion() {
  const raw = String(readPluginManifest()?.version || '').trim();
  return /^\d+\.\d+\.\d+$/.test(raw) ? raw : '0.0.0';
}

const WIDGET_VERSION = resolveWidgetVersion();

function getPluginDataDir() {
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'antigravity-x');
}

function getLogFile() {
  return join(getPluginDataDir(), 'run.log');
}

// 宿主只把启动横幅写进 sidecar.log，插件自身必须自建日志，否则注入失败时完全无迹可循
function logLine(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  try {
    console.log(line);
  } catch {}
  try {
    const file = getLogFile();
    mkdirSync(dirname(file), { recursive: true });
    let previous = '';
    try {
      const current = readFileSync(file);
      if (current.length <= LOG_MAX_BYTES) previous = current.toString('utf8');
    } catch {}
    writeFileSync(file, previous + line + '\n', { encoding: 'utf8' });
  } catch {}
}

let lastLoggedPortState = null;
function logPortState(message) {
  if (lastLoggedPortState === message) return;
  lastLoggedPortState = message;
  logLine(message);
}

function getActivePortFile() {
  if (process.env.AGY_BROWSER_ACTIVE_PORT_FILE) {
    return process.env.AGY_BROWSER_ACTIVE_PORT_FILE;
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
  }
  if (process.platform === 'win32') {
    return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Antigravity', 'DevToolsActivePort');
  }
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'Antigravity', 'DevToolsActivePort');
}

function readDebugPort() {
  try {
    const raw = readFileSync(getActivePortFile(), 'utf8').trim();
    const port = Number(raw.split(/\r?\n/)[0]?.trim());
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
  } catch {
    return null;
  }
}

function getRelaunchStateFile() {
  return join(getPluginDataDir(), 'relaunch-state.json');
}

const RELAUNCH_STATE_SCHEMA = 2;

function emptyRelaunchState() {
  return {
    schemaVersion: RELAUNCH_STATE_SCHEMA,
    widgetVersion: WIDGET_VERSION,
    attempts: 0,
    lastAttemptAt: 0,
    pendingSince: 0,
    lastLsAddress: '',
    gaveUp: false,
    lastSuccessAt: 0
  };
}

function readRelaunchState() {
  const base = emptyRelaunchState();
  let raw = null;
  try {
    raw = JSON.parse(readFileSync(getRelaunchStateFile(), 'utf8'));
  } catch {
    return base;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  // 旧版状态文件只有 consecutiveAttempts，缺少 schemaVersion，这里统一迁移并重置计数
  if (raw.schemaVersion !== RELAUNCH_STATE_SCHEMA) return base;
  return {
    ...base,
    widgetVersion: typeof raw.widgetVersion === 'string' ? raw.widgetVersion : base.widgetVersion,
    attempts: Number.isFinite(raw.attempts) ? raw.attempts : 0,
    lastAttemptAt: Number.isFinite(raw.lastAttemptAt) ? raw.lastAttemptAt : 0,
    pendingSince: Number.isFinite(raw.pendingSince) ? raw.pendingSince : 0,
    lastLsAddress: typeof raw.lastLsAddress === 'string' ? raw.lastLsAddress : '',
    gaveUp: Boolean(raw.gaveUp),
    lastSuccessAt: Number.isFinite(raw.lastSuccessAt) ? raw.lastSuccessAt : 0
  };
}

function writeRelaunchState(state) {
  try {
    const file = getRelaunchStateFile();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file + '.tmp', JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    renameSync(file + '.tmp', file);
  } catch (err) {
    logLine('relaunch state write failed: ' + (err?.message || err));
  }
}

// 只有 CDP 真正可用时才清零尝试次数：失败的重启绝不能重置计数，否则会退化成无限重启循环
function markRelaunchSuccess() {
  const state = readRelaunchState();
  if (state.attempts === 0 && !state.gaveUp && state.pendingSince === 0 && state.widgetVersion === WIDGET_VERSION) return;
  writeRelaunchState({
    ...state,
    widgetVersion: WIDGET_VERSION,
    attempts: 0,
    pendingSince: 0,
    gaveUp: false,
    lastSuccessAt: Date.now()
  });
  logLine('CDP available again, relaunch guard reset');
}

function getSettingsFile() {
  return join(getPluginDataDir(), 'settings.json');
}

function readHostSettings() {
  try {
    const parsed = JSON.parse(readFileSync(getSettingsFile(), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// 渲染进程的 origin 每次启动都会换端口（https://127.0.0.1:<random>），localStorage 因此丢失，
// 设置必须由 sidecar 落盘到插件数据目录，重启后再推回页面。
function writeHostSettings(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return null;
  const next = { ...(readHostSettings() || {}), ...patch };
  try {
    const file = getSettingsFile();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file + '.tmp', JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    renameSync(file + '.tmp', file);
  } catch (err) {
    logLine('settings write failed: ' + (err?.message || err));
    return null;
  }
  return next;
}

// 渲染进程默认值变更（例如 enhancePrompt 由关改开）覆盖不了 localStorage 里的旧缓存，
// 因此缺失键由 sidecar 落盘一次，页面每次注入都能拿到权威值。
const HOST_SETTING_SEEDS = { enhancePrompt: true };

function seedSettingsDefaults() {
  const current = readHostSettings() || {};
  const missing = {};
  for (const [key, value] of Object.entries(HOST_SETTING_SEEDS)) {
    if (!(key in current)) missing[key] = value;
  }
  if (Object.keys(missing).length === 0) return;
  writeHostSettings(missing);
  logLine('seeded default settings: ' + Object.keys(missing).join(', '));
}

function buildCleanChildEnv() {
  const env = { ...process.env };
  for (const key of [
    'ELECTRON_RUN_AS_NODE',
    'NODE_OPTIONS',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_AGENTAPI_EXE',
    'AGY_BROWSER_ACTIVE_PORT_FILE',
    'AGY_BROWSER_WS_URL'
  ]) {
    delete env[key];
  }
  return env;
}

function inspectRunningAntigravity() {
  if (process.platform === 'darwin') {
    let lines = [];
    try {
      lines = execFileSync('/bin/ps', ['-axo', 'pid=,args='], { encoding: 'utf8', timeout: 3000 })
        .split(/\r?\n/)
        .map(s => s.trim())
        .filter(Boolean);
    } catch {
      return null;
    }
    let appPath = '';
    for (const line of lines) {
      const args = line.replace(/^\d+\s+/, '');
      const match = args.match(/^(\/.*\.app)\/Contents\/MacOS\/Antigravity(?:\s|$)/);
      if (match && existsSync(match[1])) {
        appPath = match[1];
        break;
      }
    }
    if (!appPath) {
      for (const candidate of ['/Applications/Antigravity.app', join(homedir(), 'Applications', 'Antigravity.app')]) {
        if (existsSync(candidate)) {
          appPath = candidate;
          break;
        }
      }
    }
    if (!appPath) return null;
    const prefix = `${appPath}/Contents/`;
    const hasDebugFlag = lines.some(line => {
      const args = line.replace(/^\d+\s+/, '');
      return args.startsWith(prefix) && HAS_DEBUG_PORT_RE.test(args);
    });
    return { target: appPath, hasDebugFlag };
  }

  if (process.platform === 'linux') {
    let lines = [];
    try {
      lines = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', timeout: 3000 })
        .split(/\r?\n/)
        .map(s => s.trim())
        .filter(Boolean);
    } catch {
      return null;
    }
    let exePath = '';
    let hasDebugFlag = false;
    for (const line of lines) {
      const m = line.match(/^(\d+)\s+(.*)$/);
      if (!m) continue;
      const [, pid, args] = m;
      if (/(?:^|\s)--(?:type|import)=/.test(args)) continue;
      if (!/(?:^|\/)antigravity(?:\s|$)/i.test(args.split(/\s+/)[0] || '')) continue;
      if (HAS_DEBUG_PORT_RE.test(args)) hasDebugFlag = true;
      if (!exePath) {
        try {
          exePath = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0] || '';
        } catch {}
        if (!exePath) exePath = args.split(/\s+/)[0] || '';
      }
    }
    return exePath && existsSync(exePath) ? { target: exePath, hasDebugFlag } : null;
  }

  if (process.platform === 'win32') {
    try {
      const raw = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "Get-CimInstance Win32_Process -Filter \"Name='Antigravity.exe'\" | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress"
        ],
        { encoding: 'utf8', timeout: 4000, windowsHide: true }
      ).trim();
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const hasDebugFlag = list.some(p => HAS_DEBUG_PORT_RE.test(p?.CommandLine || ''));
      const mainProc = list.find(p => p?.ExecutablePath && !/--type=/i.test(p?.CommandLine || '')) || list.find(p => p?.ExecutablePath);
      return mainProc?.ExecutablePath && existsSync(mainProc.ExecutablePath)
        ? { target: mainProc.ExecutablePath, hasDebugFlag }
        : null;
    } catch {
      return null;
    }
  }

  return null;
}

function scheduleRelaunchWithDebugPort(target) {
  const childEnv = buildCleanChildEnv();

  if (process.platform === 'darwin') {
    // 直接向主进程发 SIGTERM 避免 osascript 权限弹窗，超时后再 SIGKILL 防止 Electron 单实例锁冲突
    const script = [
      "trap '' HUP TERM",
      'pids=$(/bin/ps -axo pid=,args= | /usr/bin/awk -v p="$AGY_RELAUNCH_TARGET/Contents/MacOS/" \'{ pid=$1; sub(/^ *[0-9]+ +/, ""); if (index($0, p) == 1) print pid }\')',
      'if [ -n "$pids" ]; then kill -TERM $pids >/dev/null 2>&1 || true; fi',
      'i=0; while [ $i -lt 25 ] && /bin/ps -axo args= | /usr/bin/awk -v p="$AGY_RELAUNCH_TARGET/Contents/MacOS/" \'{ sub(/^ +/, ""); if (index($0, p) == 1) found=1 } END { exit !found }\'; do sleep 0.3; i=$((i+1)); done',
      'pids=$(/bin/ps -axo pid=,args= | /usr/bin/awk -v p="$AGY_RELAUNCH_TARGET/Contents/MacOS/" \'{ pid=$1; sub(/^ *[0-9]+ +/, ""); if (index($0, p) == 1) print pid }\')',
      'if [ -n "$pids" ]; then kill -KILL $pids >/dev/null 2>&1 || true; i=0; while [ $i -lt 15 ] && /bin/ps -axo args= | /usr/bin/awk -v p="$AGY_RELAUNCH_TARGET/Contents/MacOS/" \'{ sub(/^ +/, ""); if (index($0, p) == 1) found=1 } END { exit !found }\'; do sleep 0.2; i=$((i+1)); done; fi',
      'sleep 0.5',
      'target="$AGY_RELAUNCH_TARGET"; unset AGY_RELAUNCH_TARGET',
      // 这里不能用 open -n：残留实例未退干净时 -n 会拉起第二个实例，被 Electron 单实例锁挡住后直接退出，
      // 结果仍是"没有调试端口"，还会让 Dock 里出现异常图标。宁可放弃本次重启，也不要重复实例。
      '/usr/bin/open -a "$target" --args --remote-debugging-port=0 >/dev/null 2>&1'
    ].join('\n');
    const child = spawn('sh', ['-c', script], {
      detached: true,
      stdio: 'ignore',
      env: { ...childEnv, AGY_RELAUNCH_TARGET: target }
    });
    child.unref?.();
    return true;
  }

  if (process.platform === 'linux') {
    const script = [
      "trap '' HUP TERM",
      'pids=$(ps -eo pid=,args= | awk -v p="$AGY_RELAUNCH_TARGET" \'{ pid=$1; sub(/^ *[0-9]+ +/, ""); if (($0 == p || index($0, p " ") == 1) && index($0, " --type=") == 0 && index($0, " --import=") == 0) print pid }\')',
      'if [ -n "$pids" ]; then kill -TERM $pids >/dev/null 2>&1 || true; fi',
      'i=0; while [ $i -lt 25 ] && ps -eo args= | awk -v p="$AGY_RELAUNCH_TARGET" \'{ sub(/^ +/, ""); if (($0 == p || index($0, p " ") == 1) && index($0, " --type=") == 0 && index($0, " --import=") == 0) found=1 } END { exit !found }\'; do sleep 0.3; i=$((i+1)); done',
      'pids=$(ps -eo pid=,args= | awk -v p="$AGY_RELAUNCH_TARGET" \'{ pid=$1; sub(/^ *[0-9]+ +/, ""); if ($0 == p || index($0, p " ") == 1) print pid }\')',
      'if [ -n "$pids" ]; then kill -KILL $pids >/dev/null 2>&1 || true; sleep 0.5; fi',
      'sleep 0.5',
      'target="$AGY_RELAUNCH_TARGET"; unset AGY_RELAUNCH_TARGET',
      'nohup "$target" --remote-debugging-port=0 >/dev/null 2>&1 &'
    ].join('\n');
    const child = spawn('sh', ['-c', script], {
      detached: true,
      stdio: 'ignore',
      env: { ...childEnv, AGY_RELAUNCH_TARGET: target }
    });
    child.unref?.();
    return true;
  }

  if (process.platform === 'win32') {
    const psScript = [
      '$target = $env:AGY_RELAUNCH_TARGET',
      'Remove-Item Env:AGY_RELAUNCH_TARGET -ErrorAction SilentlyContinue',
      '$procs = Get-CimInstance Win32_Process -Filter "Name=\'Antigravity.exe\'" -ErrorAction SilentlyContinue',
      'foreach ($p in $procs) { try { Stop-Process -Id $p.ProcessId -ErrorAction SilentlyContinue } catch {} }',
      'for ($i = 0; $i -lt 25; $i++) { if (-not (Get-Process -Name "Antigravity" -ErrorAction SilentlyContinue)) { break }; Start-Sleep -Milliseconds 300 }',
      'Get-Process -Name "Antigravity" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue',
      'Start-Sleep -Milliseconds 500',
      'if ($target -and (Test-Path -LiteralPath $target)) { Start-Process -FilePath $target -ArgumentList "--remote-debugging-port=0" }'
    ].join('; ');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...childEnv, AGY_RELAUNCH_TARGET: target }
    });
    child.unref?.();
    return true;
  }

  return false;
}

// 冷启动的应用没有 --remote-debugging-port，宿主还会主动删除 DevToolsActivePort，
// 此时 CDP 通道不存在，注入必然失败。这里带严格上限地补一次带调试端口的重启。
function maybeAutoRelaunchWithDebugPort() {
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
  if (!lsAddress) {
    logLine('CDP unavailable (ANTIGRAVITY_LS_ADDRESS missing), skip auto relaunch');
    return false;
  }
  if (process.env.ANTIGRAVITY_X_NO_AUTO_RELAUNCH === '1') {
    logLine('CDP unavailable, auto relaunch disabled by ANTIGRAVITY_X_NO_AUTO_RELAUNCH=1');
    return false;
  }
  if (process.env.ELECTRON_OZONE_PLATFORM_HINT === 'headless') {
    logLine('CDP unavailable, headless session, skip auto relaunch');
    return false;
  }

  const now = Date.now();
  let state = readRelaunchState();
  if (state.widgetVersion !== WIDGET_VERSION) {
    logLine(`plugin version changed ${state.widgetVersion} -> ${WIDGET_VERSION}, reset relaunch guard`);
    state = emptyRelaunchState();
    writeRelaunchState(state);
  }

  // 上一次重启还在验证窗口内：等结果，绝不连环杀进程
  if (state.pendingSince) {
    const elapsed = now - state.pendingSince;
    if (elapsed < RELAUNCH_VERIFY_MS) {
      logLine(`relaunch pending ${Math.round(elapsed / 1000)}s, waiting for DevToolsActivePort`);
      return false;
    }
    logLine(`relaunch produced no DevToolsActivePort within ${Math.round(RELAUNCH_VERIFY_MS / 1000)}s, attempt failed`);
    state = { ...state, pendingSince: 0 };
    writeRelaunchState(state);
  }

  if (state.gaveUp) {
    logLine(`auto relaunch disabled (gave up at ${state.attempts} attempts). Launch Antigravity manually with --remote-debugging-port=0, or delete ${getRelaunchStateFile()} to retry`);
    return false;
  }
  if (state.lastAttemptAt && now - state.lastAttemptAt < RELAUNCH_RETRY_GAP_MS) return false;
  if (state.attempts >= RELAUNCH_MAX_ATTEMPTS) {
    writeRelaunchState({ ...state, attempts: state.attempts, gaveUp: true, pendingSince: 0 });
    logLine(`auto relaunch hit the ${RELAUNCH_MAX_ATTEMPTS}-attempt cap, giving up to avoid a restart loop`);
    return false;
  }

  const procInfo = inspectRunningAntigravity();
  if (!procInfo) {
    logLine('CDP unavailable and Antigravity process not found, skip auto relaunch');
    return false;
  }
  if (procInfo.hasDebugFlag) {
    logLine('Antigravity already runs with --remote-debugging-port but DevToolsActivePort is absent, waiting for the app to finish booting');
    return false;
  }

  const attempts = state.attempts + 1;
  writeRelaunchState({
    ...state,
    widgetVersion: WIDGET_VERSION,
    attempts,
    lastAttemptAt: now,
    pendingSince: now,
    lastLsAddress: lsAddress
  });
  const started = scheduleRelaunchWithDebugPort(procInfo.target);
  if (!started) logLine('relaunch spawn failed, auto relaunch unsupported on this platform');
  else logLine(`relaunch #${attempts}/${RELAUNCH_MAX_ATTEMPTS} requested for ${procInfo.target} (ls=${lsAddress})`);
  return started;
}

function compareVersions(a, b) {
  const pa = String(a).split('.').map(n => Number(n) || 0);
  const pb = String(b).split('.').map(n => Number(n) || 0);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff) return diff > 0 ? 1 : -1;
  }
  return 0;
}

async function fetchRaw(path) {
  const res = await fetch(REPO_RAW_BASE + path, {
    signal: AbortSignal.timeout(8000),
    headers: { 'cache-control': 'no-cache' }
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.text();
}

async function checkForUpdate() {
  const manifest = JSON.parse(await fetchRaw('plugin.json'));
  const latest = typeof manifest.version === 'string' ? manifest.version.trim() : '';
  if (!/^\d+\.\d+\.\d+$/.test(latest)) throw new Error('Invalid version in plugin.json');
  return { current: WIDGET_VERSION, latest, hasUpdate: compareVersions(WIDGET_VERSION, latest) < 0 };
}

// 以本文件所在目录为安装目录（不依赖 cwd）；先全部下载校验再逐个原子替换，避免半成品
async function installUpdate(latest) {
  const [mainSrc, sidecarCfg, pluginCfg] = await Promise.all([
    fetchRaw('sidecars/quota-bar/main.mjs'),
    fetchRaw('sidecars/quota-bar/sidecar.json'),
    fetchRaw('plugin.json')
  ]);
  if (JSON.parse(pluginCfg).version !== latest) throw new Error('Manifest version mismatch');
  if (!mainSrc.includes('INJECTED_CLIENT_SCRIPT')) throw new Error('Unexpected main.mjs');
  const sidecarDir = SIDECAR_DIR;
  if (!existsSync(join(sidecarDir, 'main.mjs'))) throw new Error('Sidecar directory not found');
  const writes = [
    [join(sidecarDir, 'main.mjs'), mainSrc],
    [join(sidecarDir, 'sidecar.json'), sidecarCfg],
    [join(PLUGIN_DIR, 'plugin.json'), pluginCfg]
  ];
  for (const [file, content] of writes) {
    if (!existsSync(dirname(file))) throw new Error('Missing ' + dirname(file));
    writeFileSync(file + '.tmp', content);
    renameSync(file + '.tmp', file);
  }
}

function parseBucket(bucket) {
  if (!bucket) return null;
  const rawFrac = typeof bucket.remainingFraction === 'number'
    ? bucket.remainingFraction
    : (bucket.remaining?.case === 'remainingFraction' ? bucket.remaining.value : null);
  const fraction = typeof rawFrac === 'number' && Number.isFinite(rawFrac)
    ? Math.max(0, Math.min(1, rawFrac))
    : null;
  const resetMs = bucket.resetTime ? Date.parse(bucket.resetTime) : null;
  return {
    fraction,
    resetMs: Number.isFinite(resetMs) ? resetMs : null,
    disabled: Boolean(bucket.disabled)
  };
}

function extractGroupBuckets(group) {
  if (!group || !Array.isArray(group.buckets)) return null;
  return {
    fiveHour: parseBucket(group.buckets.find(b => b?.window === '5h' || /5h/i.test(b?.bucketId || ''))),
    weekly: parseBucket(group.buckets.find(b => b?.window === 'weekly' || /weekly/i.test(b?.bucketId || '')))
  };
}

const AUTO_MODEL_PRIORITY = [
  'gemini-4-hydrogen-low',
  'gemini-3-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite'
];

const ENHANCE_SYSTEM_PROMPT = [
  'You are an expert prompt engineer.',
  'Rewrite the user draft into a clear, specific, well-structured prompt in the SAME language as the draft.',
  'Preserve all original intent, technical terms, file paths, symbols, constraints, and examples.',
  'Do NOT answer, execute, or explain the task. Do NOT add greetings or meta commentary.',
  'Output ONLY the enhanced prompt text itself, without wrapping the entire output in a markdown code fence.'
].join(' ');

async function callLanguageServer(method, body = {}, timeoutMs = 8000) {
  const address = process.env.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387';
  const token = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
  const url = `http://${address}/exa.language_server_pb.LanguageServerService/${method}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { 'x-codeium-csrf-token': token } : {})
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return res.json();
}

function modelCandidateScore(id) {
  let score = 0;
  if (!id.includes('-tiered-')) score += 4;
  if (!/^gemini-2\.5-/.test(id)) score += 2;
  return score;
}

async function fetchAvailableModels() {
  const data = await callLanguageServer('GetAvailableModels', {}, 8000);
  const rawModels = data?.response?.models;
  if (!rawModels || typeof rawModels !== 'object') return [];
  const byDisplay = new Map();
  for (const [id, info] of Object.entries(rawModels)) {
    if (!info || info.recommended !== true) continue;
    const displayName = typeof info.displayName === 'string' ? info.displayName.trim() : '';
    const model = typeof info.model === 'string' ? info.model.trim() : '';
    if (!displayName || !model) continue;
    if (/(?:^|-)image(?:$|-)|tts|audio/i.test(id)) continue;
    const existing = byDisplay.get(displayName);
    if (!existing || modelCandidateScore(id) > modelCandidateScore(existing.id)) {
      byDisplay.set(displayName, {
        id,
        model,
        displayName,
        provider: typeof info.modelProvider === 'string' ? info.modelProvider : ''
      });
    }
  }
  return Array.from(byDisplay.values()).sort((a, b) => {
    const aGoogle = a.provider === 'MODEL_PROVIDER_GOOGLE' ? 0 : 1;
    const bGoogle = b.provider === 'MODEL_PROVIDER_GOOGLE' ? 0 : 1;
    if (aGoogle !== bGoogle) return aGoogle - bGoogle;
    return a.displayName.localeCompare(b.displayName);
  });
}

function resolveEnhanceModel(modelId, models) {
  const list = Array.isArray(models) ? models : [];
  if (modelId && modelId !== 'auto') {
    const matched = list.find(m => m.id === modelId || m.model === modelId);
    if (matched) return matched;
  }
  for (const preferredId of AUTO_MODEL_PRIORITY) {
    const matched = list.find(m => m.id === preferredId);
    if (matched) return matched;
  }
  return list[0] || { id: 'gemini-4-hydrogen-low', model: 'MODEL_PLACEHOLDER_M527', displayName: 'Gemini 4 Hydrogen (Low)' };
}

function cleanEnhancedOutput(raw) {
  let text = String(raw || '').trim();
  const fence = text.match(/^```(?:markdown|md|text|prompt)?\r?\n([\s\S]*?)\r?\n```$/i);
  if (fence) text = fence[1].trim();
  return text;
}

async function fetchAllQuotas() {
  const data = await callLanguageServer('RetrieveUserQuotaSummary', {}, 8000);
  const groups = Array.isArray(data?.response?.groups) ? data.response.groups : [];

  const geminiGroup = groups.find(g =>
    /gemini/i.test(g?.displayName || '') ||
    (Array.isArray(g?.buckets) && g.buckets.some(b => /^gemini-/i.test(b?.bucketId || '')))
  );
  const thirdPartyGroup = groups.find(g =>
    /claude|gpt/i.test(g?.displayName || '') ||
    (Array.isArray(g?.buckets) && g.buckets.some(b => /^3p-/i.test(b?.bucketId || '')))
  );

  if (!geminiGroup && !thirdPartyGroup) {
    return { ok: false, error: 'NO_QUOTA_GROUPS', updatedAt: Date.now() };
  }

  return {
    ok: true,
    gemini: extractGroupBuckets(geminiGroup),
    thirdParty: extractGroupBuckets(thirdPartyGroup),
    updatedAt: Date.now()
  };
}

// 注入到 Antigravity Electron 渲染进程的前端脚本（幂等、防重复挂载、支持中英双语、设置页入口与流光动画）
const INJECTED_CLIENT_SCRIPT = `(() => {
  const VERSION = ${JSON.stringify(WIDGET_VERSION)};
  if (window.__antigravityXState && window.__antigravityXState.version === VERSION) {
    return true;
  }
  if (typeof window.__antigravityXCleanup === 'function') {
    try { window.__antigravityXCleanup(); } catch {}
  }
  if (typeof window.__geminiQuotaCleanup === 'function') {
    try { window.__geminiQuotaCleanup(); } catch {}
    delete window.__geminiQuotaCleanup;
  }
  // 旧版残留节点无条件清理：旧脚本可能未导出 cleanup 或已提前退出
  ['gemini-quota-widget-style', 'gemini-quota-card', 'gemini-quota-working-beam', 'gemini-quota-settings-nav', 'gemini-quota-settings-panel']
    .forEach((id) => document.getElementById(id)?.remove());

  const STYLE_ID = 'antigravity-x-widget-style';
  const WIDGET_ID = 'antigravity-x-card';
  const BEAM_CANVAS_ID = 'antigravity-x-working-beam';
  const SETTINGS_NAV_ID = 'antigravity-x-settings-nav';
  const SETTINGS_PANEL_ID = 'antigravity-x-settings-panel';
  const SETTINGS_STORAGE_KEY = 'antigravity-x-settings-v1';
  const LEGACY_SETTINGS_STORAGE_KEY = 'gemini-quota-settings-v1';
  const UPDATE_TOAST_ID = 'antigravity-x-update-toast';
  const ENHANCE_BTN_ID = 'antigravity-x-enhance-btn';
  const UPDATE_NOTIFIED_KEY = 'antigravity-x-update-notified-version';
  const UPDATE_CHECKED_KEY = 'antigravity-x-update-checked-at';
  const UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;

  const I18N = {
    zh: {
      cardTitle: '模型额度',
      loading: '加载中...',
      fetchFailed: '获取失败',
      noGroups: '未找到额度分组',
      limited: '限流',
      fiveHour: '5 小时',
      weekly: '本周',
      clickRefresh: '点击刷新额度',
      openSettings: '打开 AntigravityX 设置',
      settingsTitle: 'AntigravityX 设置',
      settingsSubtitle: '管理左下角模型额度展示规则、语言与 AI 工作时输入框流光效果。',
      masterLabel: '启用 AntigravityX',
      masterDesc: '总开关。开启后才能修改下方配置；关闭后将隐藏额度卡片并停用流光。',
      langLabel: '界面语言',
      langDesc: '切换额度卡片与设置面板的显示语言。',
      langAuto: '跟随系统',
      langZh: '简体中文',
      langEn: 'English',
      quotaLabel: '显示模型额度',
      quotaDesc: '在左下角设置按钮上方显示模型 5 小时与本周剩余额度。',
      quotaScopeLabel: '额度显示范围',
      quotaScopeDesc: '选择仅显示 Gemini 或同时显示 Claude / GPT 额度。',
      modeGemini: '只显示 Gemini',
      modeAll: '显示全部',
      hoverThirdParty: '鼠标悬停时显示 Claude 和 GPT 额度',
      beamLabel: '工作时输入框流光',
      beamDesc: 'AI 运行时沿输入框外框平滑旋转流光光环，空闲时淡出零占用。',
      beamSpeedLabel: '流光速度',
      beamSpeedDesc: '调整输入框流光光环匀速绕行一周的速度倍率。',
      paletteLabel: '流光配色',
      paletteDesc: '选择工作时输入框流光光环的色板。',
      paletteStellar: '星途',
      paletteGlacier: '冰川',
      paletteSunset: '暮霞',
      paletteCyber: '赛博',
      updateLabel: '检查更新',
      updateDesc: '检查 GitHub 上的新版本，当前版本',
      checkUpdate: '检查更新',
      autoUpdateLabel: '自动检查更新',
      autoUpdateDesc: '每 6 小时自动检查一次，有新版时提示一次。',
      updateChecking: '检查中…',
      updateLatest: '已是最新版本',
      updateAvailable: '发现新版本',
      updateFailed: '检查更新失败',
      updateInstalling: '正在更新…',
      updateInstalled: '已更新到',
      updateRestart: '重启 Antigravity 后生效。',
      updateNow: '立即更新',
      updateLater: '稍后',
      enhanceLabel: '增强提示词',
      enhanceDesc: '在输入框操作区显示 ✨ 按钮，调用 Antigravity 内置模型优化提示词。',
      enhanceModelLabel: '优化模型',
      enhanceModelDesc: '选择用于优化提示词的 Antigravity 内置模型。',
      enhanceModelAuto: '自动（推荐快速模型）',
      enhanceAction: '增强提示词',
      enhanceLoading: '模型优化中…',
      enhanceUndo: '还原原文',
      enhanceEmpty: '先在输入框写点内容',
      enhanceDone: '已增强，再次点击还原',
      enhanceFailed: '写入输入框失败，请重试',
      enhanceModelFailed: '模型优化失败，请重试'
    },
    en: {
      cardTitle: 'Model Quota',
      loading: 'Loading...',
      fetchFailed: 'Fetch failed',
      noGroups: 'No quota groups found',
      limited: 'Limited',
      fiveHour: '5h Limit',
      weekly: 'Weekly',
      clickRefresh: 'Click to refresh quota',
      openSettings: 'Open AntigravityX Settings',
      settingsTitle: 'AntigravityX Settings',
      settingsSubtitle: 'Configure sidebar quota display, language, and AI working composer glow.',
      masterLabel: 'Enable AntigravityX',
      masterDesc: 'Master switch. Enable to configure options below; disabling hides the card and stops the glow.',
      langLabel: 'Language',
      langDesc: 'Choose display language for the quota card and settings panel.',
      langAuto: 'System',
      langZh: '简体中文',
      langEn: 'English',
      quotaLabel: 'Show Model Quota',
      quotaDesc: 'Display 5-hour and weekly remaining quota above the bottom-left settings button.',
      quotaScopeLabel: 'Quota Scope',
      quotaScopeDesc: 'Show Gemini only, or include Claude / GPT quotas.',
      modeGemini: 'Gemini Only',
      modeAll: 'Show All',
      hoverThirdParty: 'Show Claude & GPT on hover',
      beamLabel: 'Working Composer Glow',
      beamDesc: 'Smoothly animate a glowing border around the input box while AI is working.',
      beamSpeedLabel: 'Glow Speed',
      beamSpeedDesc: 'Adjust the constant speed multiplier of the composer glow.',
      paletteLabel: 'Glow Palette',
      paletteDesc: 'Choose the color palette for the working composer glow.',
      paletteStellar: 'Stellar',
      paletteGlacier: 'Glacier',
      paletteSunset: 'Sunset',
      paletteCyber: 'Cyber',
      updateLabel: 'Updates',
      updateDesc: 'Check GitHub for a newer version. Current version',
      checkUpdate: 'Check for updates',
      autoUpdateLabel: 'Auto check for updates',
      autoUpdateDesc: 'Checks every 6 hours and notifies once per version.',
      updateChecking: 'Checking…',
      updateLatest: 'Up to date',
      updateAvailable: 'New version',
      updateFailed: 'Update check failed',
      updateInstalling: 'Updating…',
      updateInstalled: 'Updated to',
      updateRestart: 'Restart Antigravity to apply.',
      updateNow: 'Update now',
      updateLater: 'Later',
      enhanceLabel: 'Enhanced Prompt',
      enhanceDesc: 'Shows a ✨ button in the composer that enhances your prompt using an Antigravity built-in model.',
      enhanceModelLabel: 'Enhancement Model',
      enhanceModelDesc: 'Choose the Antigravity built-in model used to enhance prompts.',
      enhanceModelAuto: 'Auto (Recommended fast model)',
      enhanceAction: 'Enhance prompt',
      enhanceLoading: 'Enhancing with model…',
      enhanceUndo: 'Restore original',
      enhanceEmpty: 'Type something in the composer first',
      enhanceDone: 'Enhanced. Click again to restore',
      enhanceFailed: 'Could not update the composer, please retry',
      enhanceModelFailed: 'Model enhancement failed, please retry'
    }
  };

  const PALETTES = [
    { id: 'stellar', labelKey: 'paletteStellar', colors: ['#3b82f6', '#06b6d4', '#10b981', '#f59e0b', '#ec4899'] },
    { id: 'glacier', labelKey: 'paletteGlacier', colors: ['#38bdf8', '#0ea5e9', '#67e8f9', '#818cf8'] },
    { id: 'sunset', labelKey: 'paletteSunset', colors: ['#fb923c', '#f43f5e', '#d946ef', '#8b5cf6'] },
    { id: 'cyber', labelKey: 'paletteCyber', colors: ['#00f5d4', '#00bbf9', '#9b5de5', '#f15bb5'] }
  ];

  const DEFAULT_SETTINGS = {
    masterEnabled: true,
    language: 'auto', // 'auto' | 'zh' | 'en'
    showQuota: true,
    quotaMode: 'all', // 'gemini' | 'all'
    hoverShowThirdParty: true,
    beamEnabled: true,
    beamSpeed: 1.0,
    beamPalette: 'stellar',
    autoCheckUpdate: true,
    enhancePrompt: true,
    enhanceModel: 'auto'
  };

  function resolveLang(langSetting) {
    if (langSetting === 'zh' || langSetting === 'en') return langSetting;
    const navLang = (navigator.language || document.documentElement.lang || 'en').toLowerCase();
    return navLang.startsWith('zh') ? 'zh' : 'en';
  }

  function t(key) {
    const lang = resolveLang(state.settings.language);
    return I18N[lang]?.[key] || I18N.en[key] || key;
  }

  function normalizeSettings(parsed) {
    const source = parsed && typeof parsed === 'object' ? parsed : {};
    return {
      masterEnabled: source.masterEnabled !== false,
      language: ['auto', 'zh', 'en'].includes(source.language) ? source.language : 'auto',
      showQuota: source.showQuota !== false,
      quotaMode: source.quotaMode === 'gemini' ? 'gemini' : 'all',
      hoverShowThirdParty: source.hoverShowThirdParty !== false,
      beamEnabled: source.beamEnabled !== false,
      beamSpeed: typeof source.beamSpeed === 'number' && Number.isFinite(source.beamSpeed)
        ? Math.max(0.3, Math.min(2.5, Math.round(source.beamSpeed * 10) / 10))
        : 1.0,
      beamPalette: PALETTES.some(p => p.id === source.beamPalette) ? source.beamPalette : 'stellar',
      autoCheckUpdate: source.autoCheckUpdate !== false,
      // 缺省即开启：老配置文件里没有这个键时也应显示按钮
      enhancePrompt: source.enhancePrompt !== false,
      enhanceModel: typeof source.enhanceModel === 'string' && source.enhanceModel.trim() ? source.enhanceModel.trim() : 'auto'
    };
  }

  function loadSettings() {
    try {
      let raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
      if (!raw) {
        const legacyRaw = localStorage.getItem(LEGACY_SETTINGS_STORAGE_KEY);
        if (legacyRaw) {
          localStorage.setItem(SETTINGS_STORAGE_KEY, legacyRaw);
          localStorage.removeItem(LEGACY_SETTINGS_STORAGE_KEY);
          raw = legacyRaw;
        }
      }
      if (raw) {
        return normalizeSettings(JSON.parse(raw));
      }
    } catch {}
    return { ...DEFAULT_SETTINGS };
  }

  let settingsPushTimer = null;
  function persistSettings() {
    try { localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(state.settings)); } catch {}
    // localStorage 只做本次会话的缓存：宿主每次启动换端口导致 origin 变化，真正可靠的副本在 sidecar 侧
    if (settingsPushTimer) return;
    settingsPushTimer = setTimeout(() => {
      settingsPushTimer = null;
      try { window.__antigravityXSaveSettings?.(JSON.stringify(state.settings)); } catch {}
    }, 300);
  }

  function saveSettings(next) {
    state.settings = normalizeSettings({ ...state.settings, ...next });
    persistSettings();
    ensureMounted();
    if (settingsActive) renderSettingsPanel();
  }

  // sidecar 在每次注入后把落盘的设置推回来，保证重启后仍是用户上次的配置
  window.__antigravityXApplySettings = (incoming) => {
    if (!incoming || typeof incoming !== 'object') return false;
    state.settings = normalizeSettings({ ...state.settings, ...incoming });
    try { localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(state.settings)); } catch {}
    ensureMounted();
    if (settingsActive) renderSettingsPanel();
    return true;
  };

  const oldStyle = document.getElementById(STYLE_ID);
  if (oldStyle) oldStyle.remove();
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = \`
    #gemini-quota-widget { display: none !important; }
    #\${WIDGET_ID} {
      box-sizing: border-box;
      width: 100%;
      padding: 7px 10px;
      margin: 0 0 6px 0;
      border-radius: 8px;
      border: 1px solid var(--border, rgba(128, 128, 128, 0.22));
      background: var(--card, rgba(128, 128, 128, 0.06));
      color: var(--foreground, inherit);
      font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
      font-size: 11px;
      line-height: 1.35;
      cursor: pointer;
      user-select: none;
      transition: background-color 150ms ease, border-color 150ms ease;
    }
    #\${WIDGET_ID}:hover { background: var(--accent, rgba(128, 128, 128, 0.12)); }
    #\${WIDGET_ID}[data-compact="true"] { padding: 5px 4px; text-align: center; }
    #\${WIDGET_ID} .gq-header {
      display: flex; align-items: center; justify-content: space-between;
      margin-bottom: 5px; font-size: 10px; font-weight: 600; letter-spacing: 0.02em;
      color: var(--muted-foreground, rgba(140, 140, 140, 0.9));
    }
    #\${WIDGET_ID} .gq-header-right { display: flex; align-items: center; gap: 5px; }
    #\${WIDGET_ID} .gq-icon-btn {
      display: inline-flex; align-items: center; justify-content: center;
      width: 22px; height: 22px; padding: 0; border: none; border-radius: 4px;
      background: transparent; color: inherit; cursor: pointer; opacity: 0.75; font-size: 18px; line-height: 1;
    }
    #\${WIDGET_ID} .gq-icon-btn:hover { opacity: 1; background: var(--secondary, rgba(128, 128, 128, 0.2)); }
    #\${WIDGET_ID}[data-compact="true"] .gq-header,
    #\${WIDGET_ID}[data-compact="true"] .gq-group-title,
    #\${WIDGET_ID}[data-compact="true"] .gq-reset { display: none; }
    #\${WIDGET_ID} .gq-group + .gq-group {
      margin-top: 7px; padding-top: 6px;
      border-top: 1px dashed var(--border, rgba(128, 128, 128, 0.2));
    }
    #\${WIDGET_ID} .gq-hover-group { display: none; }
    #\${WIDGET_ID}:hover .gq-hover-group { display: block; }
    #\${WIDGET_ID} .gq-group-title {
      font-size: 10px; font-weight: 600; color: var(--foreground, inherit); opacity: 0.85; margin-bottom: 3px;
    }
    #\${WIDGET_ID} .gq-row { display: flex; flex-direction: column; gap: 2px; }
    #\${WIDGET_ID} .gq-row + .gq-row { margin-top: 4px; }
    #\${WIDGET_ID} .gq-meta { display: flex; align-items: baseline; justify-content: space-between; gap: 6px; white-space: nowrap; }
    #\${WIDGET_ID}[data-compact="true"] .gq-meta { flex-direction: column; align-items: center; gap: 1px; }
    #\${WIDGET_ID} .gq-label { font-weight: 500; color: var(--muted-foreground, rgba(140, 140, 140, 0.9)); }
    #\${WIDGET_ID} .gq-right { display: flex; align-items: baseline; gap: 5px; font-variant-numeric: tabular-nums; }
    #\${WIDGET_ID} .gq-reset { font-size: 10px; color: var(--muted-foreground, rgba(140, 140, 140, 0.8)); }
    #\${WIDGET_ID} .gq-pct { font-weight: 600; }
    #\${WIDGET_ID} .gq-track {
      width: 100%; height: 3.5px; border-radius: 999px;
      background: var(--secondary, rgba(128, 128, 128, 0.18)); overflow: hidden;
    }
    #\${WIDGET_ID}[data-compact="true"] .gq-track { height: 3px; }
    #\${WIDGET_ID} .gq-fill { height: 100%; border-radius: 999px; transition: width 300ms ease, background-color 300ms ease; }
    #\${WIDGET_ID} .gq-status { font-size: 10px; color: var(--muted-foreground, rgba(140, 140, 140, 0.85)); }

    #\${BEAM_CANVAS_ID} {
      position: absolute; inset: -6px; width: calc(100% + 12px); height: calc(100% + 12px);
      pointer-events: none; display: block; z-index: 4;
    }

    #\${SETTINGS_NAV_ID} {
      display: flex; align-items: center; gap: 8px; width: 100%;
      padding: 6px 10px; border: none; border-radius: 6px;
      background: transparent; color: var(--foreground, inherit);
      font-family: inherit; font-size: 13px; text-align: left; cursor: pointer;
      opacity: 0.78; transition: background-color 120ms ease, opacity 120ms ease;
    }
    #\${SETTINGS_NAV_ID}:hover { background: var(--accent, rgba(128, 128, 128, 0.12)); opacity: 1; }
    #\${SETTINGS_NAV_ID}[data-active="true"] {
      background: var(--accent, rgba(128, 128, 128, 0.18)); opacity: 1; font-weight: 500;
    }

    #\${SETTINGS_PANEL_ID} {
      padding: 24px 28px; max-width: 680px; width: 100%; max-height: 100%; overflow-y: auto; box-sizing: border-box;
      color: var(--foreground, inherit); font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
    }
    #\${SETTINGS_PANEL_ID} .gqs-title { font-size: 18px; font-weight: 600; margin: 0 0 4px 0; }
    #\${SETTINGS_PANEL_ID} .gqs-sub { font-size: 12.5px; color: var(--muted-foreground, #888); margin: 0 0 18px 0; }
    #\${SETTINGS_PANEL_ID} .gqs-section {
      border: 1px solid var(--border, rgba(128, 128, 128, 0.22));
      border-radius: 10px; overflow: hidden; margin-bottom: 14px;
      background: var(--card, rgba(128, 128, 128, 0.04));
      transition: opacity 150ms ease;
    }
    #\${SETTINGS_PANEL_ID} .gqs-section[data-disabled="true"] { opacity: 0.45; pointer-events: none; }
    #\${SETTINGS_PANEL_ID} .gqs-row {
      display: flex; align-items: center; justify-content: space-between; gap: 16px;
      padding: 14px 16px;
    }
    #\${SETTINGS_PANEL_ID} .gqs-row > :first-child { flex: 1; min-width: 0; }
    #\${SETTINGS_PANEL_ID} .gqs-row + .gqs-row {
      border-top: 1px solid var(--border, rgba(128, 128, 128, 0.15));
    }
    #\${SETTINGS_PANEL_ID} .gqs-row-sub {
      padding-left: 28px;
      background: var(--secondary, rgba(128, 128, 128, 0.04));
    }
    #\${SETTINGS_PANEL_ID} .gqs-row-sub[data-disabled="true"] { opacity: 0.45; pointer-events: none; }
    #\${SETTINGS_PANEL_ID} .gqs-label { font-size: 13.5px; font-weight: 500; margin-bottom: 2px; }
    #\${SETTINGS_PANEL_ID} .gqs-desc { font-size: 12px; color: var(--muted-foreground, #888); line-height: 1.4; }
    #\${SETTINGS_PANEL_ID} .gqs-switch {
      position: relative; width: 38px; height: 22px; flex-shrink: 0;
      border-radius: 999px; border: none; padding: 0; cursor: pointer;
      background: var(--secondary, rgba(128, 128, 128, 0.35));
      transition: background-color 150ms ease;
    }
    #\${SETTINGS_PANEL_ID} .gqs-switch[data-checked="true"] { background: #2563eb; }
    #\${SETTINGS_PANEL_ID} .gqs-switch-thumb {
      position: absolute; top: 2px; left: 2px; width: 18px; height: 18px;
      border-radius: 50%; background: #ffffff;
      transition: transform 150ms ease;
    }
    #\${SETTINGS_PANEL_ID} .gqs-switch[data-checked="true"] .gqs-switch-thumb { transform: translateX(16px); }
    #\${SETTINGS_PANEL_ID} .gqs-seg { display: flex; flex-wrap: nowrap; flex-shrink: 0; gap: 6px; }
    #\${SETTINGS_PANEL_ID} .gqs-pill {
      display: inline-flex; align-items: center; gap: 6px; white-space: nowrap;
      padding: 5px 11px; border-radius: 999px; font-size: 12px; font-family: inherit;
      border: 1px solid var(--border, rgba(128, 128, 128, 0.3));
      background: transparent; color: inherit; cursor: pointer;
      transition: border-color 120ms ease, background-color 120ms ease;
    }
    #\${SETTINGS_PANEL_ID} .gqs-pill:hover { background: var(--accent, rgba(128, 128, 128, 0.12)); }
    #\${SETTINGS_PANEL_ID} .gqs-pill[data-active="true"] {
      border-color: #2563eb; background: rgba(37, 99, 235, 0.14); font-weight: 500;
    }
    #\${SETTINGS_PANEL_ID} .gqs-dot { width: 10px; height: 10px; border-radius: 50%; flex-shrink: 0; }
    #\${SETTINGS_PANEL_ID} .gqs-check {
      display: inline-flex; align-items: center; gap: 8px; font-size: 12.5px; cursor: pointer;
    }
    #\${SETTINGS_PANEL_ID} .gqs-check input { width: 14px; height: 14px; accent-color: #2563eb; cursor: pointer; }
    #\${SETTINGS_PANEL_ID} .gqs-range-wrap { display: flex; align-items: center; gap: 10px; min-width: 190px; }
    #\${SETTINGS_PANEL_ID} .gqs-range { flex: 1; accent-color: #2563eb; cursor: pointer; height: 4px; }
    #\${SETTINGS_PANEL_ID} .gqs-range-val {
      min-width: 36px; text-align: right; font-size: 12px; font-weight: 500;
      font-variant-numeric: tabular-nums; color: var(--foreground, inherit);
    }
    #\${SETTINGS_PANEL_ID} .gqs-select {
      min-width: 210px; max-width: 260px; padding: 6px 10px; border-radius: 8px;
      font-size: 12px; font-family: inherit; color: var(--foreground, inherit);
      background: var(--card, rgba(128, 128, 128, 0.12));
      border: 1px solid var(--border, rgba(128, 128, 128, 0.3));
      cursor: pointer; outline: none;
    }
    #\${SETTINGS_PANEL_ID} .gqs-select:focus { border-color: #2563eb; }
    #\${UPDATE_TOAST_ID} {
      position: fixed; right: 18px; bottom: 18px; z-index: 2147483000;
      box-sizing: border-box; width: 272px; padding: 12px 14px;
      border-radius: 10px; border: 1px solid var(--border, rgba(128, 128, 128, 0.28));
      background: var(--card, #1e1e1e); color: var(--foreground, inherit);
      font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.35);
    }
    #\${UPDATE_TOAST_ID} .gqt-title { font-size: 13px; font-weight: 600; }
    #\${UPDATE_TOAST_ID} .gqt-body { margin-top: 4px; font-size: 12px; opacity: 0.72; line-height: 1.45; }
    #\${UPDATE_TOAST_ID} .gqt-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 10px; }
    #\${UPDATE_TOAST_ID} .gqt-btn {
      padding: 5px 11px; border-radius: 999px; font-size: 12px; font-family: inherit;
      border: 1px solid var(--border, rgba(128, 128, 128, 0.3));
      background: transparent; color: inherit; cursor: pointer;
    }
    #\${UPDATE_TOAST_ID} .gqt-btn:hover { background: var(--accent, rgba(128, 128, 128, 0.12)); }
    #\${UPDATE_TOAST_ID} .gqt-primary { border-color: #2563eb; background: rgba(37, 99, 235, 0.14); }
    #\${ENHANCE_BTN_ID} {
      position: relative; display: inline-flex; align-items: center; justify-content: center;
      width: 26px; height: 26px; padding: 0; margin-right: 2px; flex: 0 0 auto;
      border: 1px solid transparent; border-radius: 999px;
      background: transparent; color: var(--foreground, inherit);
      font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
      font-size: 14px; line-height: 1; cursor: pointer; opacity: 0.7;
      transition: opacity 120ms ease, background-color 120ms ease, border-color 120ms ease;
    }
    #\${ENHANCE_BTN_ID}:hover { opacity: 1; background: var(--accent, rgba(128, 128, 128, 0.16)); }
    #\${ENHANCE_BTN_ID}[data-empty="true"] { opacity: 0.55; }
    #\${ENHANCE_BTN_ID}[data-state="done"] { opacity: 1; background: rgba(37, 99, 235, 0.16); border-color: rgba(37, 99, 235, 0.45); }
    #\${ENHANCE_BTN_ID}[data-loading="true"] { opacity: 1; pointer-events: none; background: rgba(37, 99, 235, 0.12); border-color: rgba(37, 99, 235, 0.4); }
    #\${ENHANCE_BTN_ID}[data-loading="true"] .agx-enh-icon { animation: agx-enh-pulse 900ms ease-in-out infinite; }
    @keyframes agx-enh-pulse {
      0%, 100% { opacity: 0.45; transform: scale(0.9); }
      50% { opacity: 1; transform: scale(1.12); }
    }
    #\${ENHANCE_BTN_ID}[data-hidden="true"] { display: none; }
    #\${ENHANCE_BTN_ID}[data-mode="floating"] {
      position: fixed; left: 0; top: 0; z-index: 2147483000;
      background: var(--card, rgba(128, 128, 128, 0.10)); border-color: var(--border, rgba(128, 128, 128, 0.28));
    }
    #\${ENHANCE_BTN_ID} .agx-enh-icon { display: block; font-size: 14px; line-height: 1; }
    #\${ENHANCE_BTN_ID} .agx-enh-tip {
      position: absolute; right: calc(100% + 8px); top: 50%; z-index: 2147483001;
      padding: 4px 8px; border-radius: 6px; white-space: nowrap; pointer-events: none;
      font-size: 11px; font-weight: 400; line-height: 1.3;
      background: var(--popover, var(--card, #1f1f1f)); color: var(--foreground, #fff);
      border: 1px solid var(--border, rgba(128, 128, 128, 0.3));
      box-shadow: 0 6px 18px rgba(0, 0, 0, 0.28);
      opacity: 0; transform: translateY(-50%) translateX(2px);
      transition: opacity 120ms ease, transform 120ms ease;
    }
    #\${ENHANCE_BTN_ID}:hover .agx-enh-tip,
    #\${ENHANCE_BTN_ID}[data-tip="true"] .agx-enh-tip { opacity: 1; transform: translateY(-50%) translateX(0); }
  \`;
  document.head.appendChild(style);

  function formatPct(bucket) {
    if (!bucket) return '--';
    if (bucket.disabled) return t('limited');
    const fraction = bucket.fraction;
    if (typeof fraction !== 'number') return '--';
    const pct = fraction * 100;
    if (pct >= 99.95) return '100%';
    if (pct <= 0) return '0%';
    return (pct < 10 ? pct.toFixed(1) : Math.round(pct)) + '%';
  }

  function formatCountdown(resetMs) {
    if (!Number.isFinite(resetMs)) return '';
    const diff = resetMs - Date.now();
    if (diff <= 0) return '';
    const totalMin = Math.floor(diff / 60000);
    const days = Math.floor(totalMin / 1440);
    const hours = Math.floor((totalMin % 1440) / 60);
    const mins = totalMin % 60;
    if (days > 0) return days + 'd ' + hours + 'h';
    if (hours > 0) return hours + 'h ' + mins + 'm';
    return Math.max(1, mins) + 'm';
  }

  function barColor(bucket) {
    if (!bucket || bucket.disabled || typeof bucket.fraction !== 'number') {
      return 'var(--muted-foreground, #888)';
    }
    if (bucket.fraction <= 0.05) return '#ef4444';
    if (bucket.fraction <= 0.25) return '#f59e0b';
    return '#10b981';
  }

  const state = {
    version: VERSION,
    data: window.__antigravityXState?.data || window.__geminiQuotaState?.data || null,
    models: Array.isArray(window.__antigravityXState?.models) ? window.__antigravityXState.models : [],
    settings: loadSettings(),
    lastRenderKey: '',
    update: null,
    updateStatus: null
  };
  window.__antigravityXState = state;

  window.__antigravityXModels = (models) => {
    if (!Array.isArray(models)) return;
    state.models = models;
    if (settingsActive) {
      const activeSelect = document.querySelector('#' + SETTINGS_PANEL_ID + ' [data-setting-select="enhanceModel"]');
      if (!activeSelect || document.activeElement !== activeSelect) renderSettingsPanel();
    }
  };

  function openPluginSettings() {
    if (document.getElementById(SETTINGS_NAV_ID)) {
      activatePluginSettingsTab();
      return;
    }
    const btn = document.querySelector('[data-testid="settings-button"]');
    if (!btn) return;
    btn.click();
    let tries = 0;
    const poll = setInterval(() => {
      tries++;
      ensureSettingsEntry();
      const sidebar = document.querySelector('[data-testid="settings-sidebar"]');
      const nav = document.getElementById(SETTINGS_NAV_ID);
      if (nav && findContentHost(sidebar)) {
        clearInterval(poll);
        activatePluginSettingsTab();
      } else if (tries > 20) {
        clearInterval(poll);
      }
    }, 50);
  }

  // --- 版本更新：自动/手动检查，每个版本只提示一次 ---
  function updateStatusText() {
    const status = state.updateStatus;
    if (!status) return '';
    const suffix = status.version ? ' v' + status.version : '';
    if (status.key === 'updateInstalled') return t('updateInstalled') + suffix + '：' + t('updateRestart');
    if (status.key === 'updateAvailable') return t('updateAvailable') + suffix;
    return t(status.key);
  }

  function notifiedVersion() {
    try { return localStorage.getItem(UPDATE_NOTIFIED_KEY) || ''; } catch { return ''; }
  }

  function markNotified(version) {
    try { localStorage.setItem(UPDATE_NOTIFIED_KEY, version); } catch {}
  }

  function dismissUpdateToast() {
    state.update = null;
    document.getElementById(UPDATE_TOAST_ID)?.remove();
  }

  function requestUpdateCheck(kind, manual = false) {
    const request = window.__antigravityXCheckUpdate;
    state.manualUpdateCheck = manual;
    state.updateStatus = { key: kind === 'update' ? 'updateInstalling' : 'updateChecking' };
    if (settingsActive) renderSettingsPanel();
    if (typeof request !== 'function') {
      state.updateStatus = { key: 'updateFailed' };
      if (settingsActive) renderSettingsPanel();
      return;
    }
    try { request(kind); } catch {}
    if (kind === 'update') return;
    setTimeout(() => {
      if (state.updateStatus?.key !== 'updateChecking') return;
      state.updateStatus = { key: 'updateFailed' };
      if (settingsActive) renderSettingsPanel();
    }, 12000);
  }

  function maybeAutoCheckUpdate() {
    if (!state.settings.masterEnabled || !state.settings.autoCheckUpdate) return;
    if (typeof window.__antigravityXCheckUpdate !== 'function') return;
    let last = 0;
    try { last = Number(localStorage.getItem(UPDATE_CHECKED_KEY)) || 0; } catch {}
    if (Date.now() - last < UPDATE_INTERVAL_MS) return;
    try { localStorage.setItem(UPDATE_CHECKED_KEY, String(Date.now())); } catch {}
    requestUpdateCheck('check');
  }

  function renderUpdateToast() {
    const info = state.update;
    if (!info) {
      dismissUpdateToast();
      return;
    }
    let el = document.getElementById(UPDATE_TOAST_ID);
    if (!el) {
      el = document.createElement('div');
      el.id = UPDATE_TOAST_ID;
      el.setAttribute('role', 'status');
      document.body.appendChild(el);
    }
    const title = info.latestOnly
      ? t('updateLatest') + (info.latest ? ' (v' + info.latest + ')' : '')
      : (info.installed ? t('updateInstalled') : t('updateAvailable')) + ' v' + info.latest;
    el.innerHTML =
      '<div class="gqt-title">' + title + '</div>'
      + (info.installed ? '<div class="gqt-body">' + t('updateRestart') + '</div>' : '')
      + (info.latestOnly ? '' : '<div class="gqt-actions">'
        + (info.installed ? '' : '<button type="button" class="gqt-btn gqt-primary" data-update-apply>' + t('updateNow') + '</button>')
        + '<button type="button" class="gqt-btn" data-update-dismiss>' + t('updateLater') + '</button>'
        + '</div>');
    el.querySelector('[data-update-dismiss]')?.addEventListener('click', dismissUpdateToast);
    el.querySelector('[data-update-apply]')?.addEventListener('click', () => {
      dismissUpdateToast();
      requestUpdateCheck('update');
    });
  }

  window.__antigravityXUpdateInfo = (info) => {
    if (!info || typeof info !== 'object') return;
    if (info.error) {
      state.manualUpdateCheck = false;
      state.updateStatus = { key: 'updateFailed' };
    } else if (info.installed) {
      state.manualUpdateCheck = false;
      state.updateStatus = { key: 'updateInstalled', version: info.latest };
      markNotified(info.latest);
      state.update = { latest: info.latest, installed: true };
      renderUpdateToast();
    } else if (info.hasUpdate) {
      state.manualUpdateCheck = false;
      state.updateStatus = { key: 'updateAvailable', version: info.latest };
      if (notifiedVersion() !== info.latest) {
        markNotified(info.latest);
        state.update = { latest: info.latest, installed: false };
        renderUpdateToast();
      }
    } else {
      state.updateStatus = { key: 'updateLatest' };
      if (state.manualUpdateCheck) {
        state.manualUpdateCheck = false;
        state.update = { latest: info.latest, latestOnly: true };
        renderUpdateToast();
        setTimeout(() => {
          if (state.update?.latestOnly) dismissUpdateToast();
        }, 3000);
      }
    }
    if (settingsActive) renderSettingsPanel();
  };

  function renderWidget(el, force = false) {
    const data = state.data;
    const cfg = state.settings;
    const width = el.parentElement?.getBoundingClientRect().width || 200;
    const compact = width > 0 && width < 130;
    el.dataset.compact = compact ? 'true' : 'false';
    el.title = t('clickRefresh');

    const renderKey = JSON.stringify([
      compact,
      cfg.masterEnabled,
      cfg.language,
      cfg.showQuota,
      cfg.quotaMode,
      cfg.hoverShowThirdParty,
      data?.ok ?? null,
      data?.error ?? '',
      data?.updatedAt ?? 0
    ]);
    if (!force && state.lastRenderKey === renderKey && el.childElementCount > 0) {
      return;
    }
    state.lastRenderKey = renderKey;

    if (!data) {
      el.innerHTML = \`<div class="gq-header"><span>\${t('cardTitle')}</span></div><div class="gq-status">\${t('loading')}</div>\`;
      return;
    }
    if (!data.ok) {
      const errMsg = data.error === 'NO_QUOTA_GROUPS' ? t('noGroups') : (data.error || t('fetchFailed'));
      el.innerHTML = \`<div class="gq-header"><span>\${t('cardTitle')}</span></div><div class="gq-status">\${errMsg}</div>\`;
      return;
    }

    const renderRow = (label, bucket) => {
      const pctStr = formatPct(bucket);
      const frac = bucket && !bucket.disabled ? bucket.fraction : null;
      const widthPct = typeof frac === 'number' ? Math.max(0, Math.min(100, frac * 100)) : 0;
      const showReset = bucket && (bucket.disabled || (typeof frac === 'number' && frac < 0.999))
        ? formatCountdown(bucket.resetMs)
        : '';
      const color = barColor(bucket);
      return \`
        <div class="gq-row">
          <div class="gq-meta">
            <span class="gq-label">\${label}</span>
            <span class="gq-right">
              \${showReset ? '<span class="gq-reset">' + showReset + '</span>' : ''}
              <span class="gq-pct" style="color:\${color}">\${pctStr}</span>
            </span>
          </div>
          <div class="gq-track">
            <div class="gq-fill" style="width:\${widthPct}%;background:\${color}"></div>
          </div>
        </div>
      \`;
    };

    const renderGroup = (title, shortTitle, groupData, extraClass = '') => {
      if (!groupData) return '';
      return \`
        <div class="gq-group \${extraClass}">
          <div class="gq-group-title">\${title}</div>
          \${renderRow(compact ? shortTitle + ' 5h' : t('fiveHour'), groupData.fiveHour)}
          \${renderRow(compact ? shortTitle + ' 7d' : t('weekly'), groupData.weekly)}
        </div>
      \`;
    };

    const showThirdPartyAll = cfg.quotaMode === 'all';
    const showThirdPartyHover = cfg.quotaMode === 'gemini' && cfg.hoverShowThirdParty;
    const thirdPartyHtml = showThirdPartyAll
      ? renderGroup('Claude / GPT', 'C', data.thirdParty)
      : (showThirdPartyHover ? renderGroup('Claude / GPT', 'C', data.thirdParty, 'gq-hover-group') : '');

    const updatedTime = data.updatedAt
      ? new Date(data.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : '';

    el.innerHTML = \`
      <div class="gq-header">
        <span>\${t('cardTitle')}</span>
        <span class="gq-header-right">
          <span>\${updatedTime}</span>
          <button type="button" class="gq-icon-btn gq-settings-trigger" title="\${t('openSettings')}">⚙</button>
        </span>
      </div>
      \${renderGroup('Gemini', 'G', data.gemini)}
      \${thirdPartyHtml}
    \`;

    el.querySelector('.gq-settings-trigger')?.addEventListener('click', (e) => {
      e.stopPropagation();
      openPluginSettings();
    });
  }

  // --- 原生设置页内核入口与配置面板 ---
  let settingsActive = false;

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function renderSwitch(id, checked) {
    return \`<button type="button" class="gqs-switch" data-setting="\${id}" data-checked="\${checked ? 'true' : 'false'}" aria-checked="\${checked}"><span class="gqs-switch-thumb"></span></button>\`;
  }

  function renderSettingsPanel() {
    const panel = document.getElementById(SETTINGS_PANEL_ID);
    if (!panel) return;
    const cfg = state.settings;
    const subDisabled = !cfg.masterEnabled;
    const quotaSubDisabled = subDisabled || !cfg.showQuota;
    const beamSubDisabled = subDisabled || !cfg.beamEnabled;

    panel.innerHTML = \`
      <h2 class="gqs-title">\${t('settingsTitle')}</h2>
      <p class="gqs-sub">\${t('settingsSubtitle')}</p>

      <div class="gqs-section">
        <div class="gqs-row">
          <div>
            <div class="gqs-label">\${t('masterLabel')}</div>
            <div class="gqs-desc">\${t('masterDesc')}</div>
          </div>
          \${renderSwitch('masterEnabled', cfg.masterEnabled)}
        </div>
      </div>

      <div class="gqs-section" data-disabled="\${subDisabled}">
        <div class="gqs-row">
          <div>
            <div class="gqs-label">\${t('langLabel')}</div>
            <div class="gqs-desc">\${t('langDesc')}</div>
          </div>
          <div class="gqs-seg">
            <button type="button" class="gqs-pill" data-lang="auto" data-active="\${cfg.language === 'auto'}">\${t('langAuto')}</button>
            <button type="button" class="gqs-pill" data-lang="zh" data-active="\${cfg.language === 'zh'}">\${t('langZh')}</button>
            <button type="button" class="gqs-pill" data-lang="en" data-active="\${cfg.language === 'en'}">\${t('langEn')}</button>
          </div>
        </div>
      </div>

      <div class="gqs-section" data-disabled="\${subDisabled}">
        <div class="gqs-row">
          <div>
            <div class="gqs-label">\${t('quotaLabel')}</div>
            <div class="gqs-desc">\${t('quotaDesc')}</div>
          </div>
          \${renderSwitch('showQuota', cfg.showQuota)}
        </div>
        <div class="gqs-row gqs-row-sub" data-disabled="\${quotaSubDisabled}">
          <div>
            <div class="gqs-label">\${t('quotaScopeLabel')}</div>
            <div class="gqs-desc">\${t('quotaScopeDesc')}</div>
          </div>
          <div class="gqs-seg">
            <button type="button" class="gqs-pill" data-quota-mode="gemini" data-active="\${cfg.quotaMode === 'gemini'}">\${t('modeGemini')}</button>
            <button type="button" class="gqs-pill" data-quota-mode="all" data-active="\${cfg.quotaMode === 'all'}">\${t('modeAll')}</button>
          </div>
        </div>
        \${cfg.quotaMode === 'gemini' ? \`
          <div class="gqs-row gqs-row-sub" data-disabled="\${quotaSubDisabled}">
            <label class="gqs-check">
              <input type="checkbox" data-setting-check="hoverShowThirdParty" \${cfg.hoverShowThirdParty ? 'checked' : ''} />
              <span>\${t('hoverThirdParty')}</span>
            </label>
          </div>
        \` : ''}
      </div>

      <div class="gqs-section" data-disabled="\${subDisabled}">
        <div class="gqs-row">
          <div>
            <div class="gqs-label">\${t('beamLabel')}</div>
            <div class="gqs-desc">\${t('beamDesc')}</div>
          </div>
          \${renderSwitch('beamEnabled', cfg.beamEnabled)}
        </div>
        <div class="gqs-row gqs-row-sub" data-disabled="\${beamSubDisabled}">
          <div>
            <div class="gqs-label">\${t('beamSpeedLabel')}</div>
            <div class="gqs-desc">\${t('beamSpeedDesc')}</div>
          </div>
          <div class="gqs-range-wrap">
            <input type="range" class="gqs-range" data-setting-range="beamSpeed" min="0.3" max="2.5" step="0.1" value="\${cfg.beamSpeed}" />
            <span class="gqs-range-val">\${cfg.beamSpeed.toFixed(1)}x</span>
          </div>
        </div>
        <div class="gqs-row gqs-row-sub" data-disabled="\${beamSubDisabled}">
          <div>
            <div class="gqs-label">\${t('paletteLabel')}</div>
            <div class="gqs-desc">\${t('paletteDesc')}</div>
          </div>
          <div class="gqs-seg">
            \${PALETTES.map(p => \`
              <button type="button" class="gqs-pill" data-palette="\${p.id}" data-active="\${cfg.beamPalette === p.id}">
                <span class="gqs-dot" style="background:conic-gradient(\${p.colors.join(',')})"></span>
                <span>\${t(p.labelKey)}</span>
              </button>
            \`).join('')}
          </div>
        </div>
      </div>

      <div class="gqs-section" data-disabled="\${subDisabled}">
        <div class="gqs-row">
          <div>
            <div class="gqs-label">\${t('enhanceLabel')}</div>
            <div class="gqs-desc">\${t('enhanceDesc')}</div>
          </div>
          \${renderSwitch('enhancePrompt', cfg.enhancePrompt)}
        </div>
        <div class="gqs-row gqs-row-sub" data-disabled="\${subDisabled || !cfg.enhancePrompt}">
          <div>
            <div class="gqs-label">\${t('enhanceModelLabel')}</div>
            <div class="gqs-desc">\${t('enhanceModelDesc')}</div>
          </div>
          <select class="gqs-select" data-setting-select="enhanceModel">
            <option value="auto"\${cfg.enhanceModel === 'auto' ? ' selected' : ''}>\${t('enhanceModelAuto')}</option>
            \${state.models.map(m => \`<option value="\${escapeHtml(m.id)}"\${cfg.enhanceModel === m.id ? ' selected' : ''}>\${escapeHtml(m.displayName)}</option>\`).join('')}
            \${cfg.enhanceModel !== 'auto' && !state.models.some(m => m.id === cfg.enhanceModel) ? \`<option value="\${escapeHtml(cfg.enhanceModel)}" selected>\${escapeHtml(cfg.enhanceModel)}</option>\` : ''}
          </select>
        </div>
      </div>

      <div class="gqs-section" data-disabled="\${subDisabled}">
        <div class="gqs-row">
          <div>
            <div class="gqs-label">\${t('updateLabel')}</div>
            <div class="gqs-desc">\${t('updateDesc')} v\${VERSION}</div>
          </div>
          <button type="button" class="gqs-pill" data-update-check>\${t('checkUpdate')}</button>
        </div>
        <div class="gqs-row gqs-row-sub">
          <div>
            <div class="gqs-label">\${t('autoUpdateLabel')}</div>
            <div class="gqs-desc">\${t('autoUpdateDesc')}</div>
          </div>
          \${renderSwitch('autoCheckUpdate', cfg.autoCheckUpdate)}
        </div>
        \${updateStatusText() ? '<div class="gqs-row gqs-row-sub"><div class="gqs-desc" data-update-status>' + updateStatusText() + '</div></div>' : ''}
      </div>
    \`;

    panel.querySelectorAll('[data-setting]').forEach(btn => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-setting');
        saveSettings({ ...state.settings, [key]: !state.settings[key] });
      });
    });
    panel.querySelectorAll('[data-lang]').forEach(btn => {
      btn.addEventListener('click', () => {
        saveSettings({ ...state.settings, language: btn.getAttribute('data-lang') });
      });
    });
    panel.querySelectorAll('[data-quota-mode]').forEach(btn => {
      btn.addEventListener('click', () => {
        saveSettings({ ...state.settings, quotaMode: btn.getAttribute('data-quota-mode') });
      });
    });
    panel.querySelectorAll('[data-setting-check]').forEach(input => {
      input.addEventListener('change', () => {
        const key = input.getAttribute('data-setting-check');
        saveSettings({ ...state.settings, [key]: Boolean(input.checked) });
      });
    });
    panel.querySelectorAll('[data-palette]').forEach(btn => {
      btn.addEventListener('click', () => {
        saveSettings({ ...state.settings, beamPalette: btn.getAttribute('data-palette') });
      });
    });
    panel.querySelectorAll('[data-update-check]').forEach(btn => {
      btn.addEventListener('click', () => requestUpdateCheck('check', true));
    });
    panel.querySelectorAll('[data-setting-range]').forEach(input => {
      input.addEventListener('input', () => {
        const val = Math.max(0.3, Math.min(2.5, Math.round(Number(input.value) * 10) / 10));
        state.settings = { ...state.settings, beamSpeed: val };
        persistSettings();
        const label = input.parentElement?.querySelector('.gqs-range-val');
        if (label) label.textContent = val.toFixed(1) + 'x';
      });
    });
    panel.querySelectorAll('[data-setting-select]').forEach(select => {
      select.addEventListener('change', () => {
        const key = select.getAttribute('data-setting-select');
        saveSettings({ ...state.settings, [key]: select.value });
      });
    });
  }

  function findContentHost(sidebar) {
    const dialog = sidebar?.closest?.('[role="dialog"]');
    if (!dialog) return null;
    let cur = sidebar;
    while (cur && cur !== dialog) {
      const parent = cur.parentElement;
      if (parent && parent.children.length >= 2) {
        for (const child of parent.children) {
          if (child !== cur && !child.contains(sidebar) && child.getBoundingClientRect().width > 240) {
            return child;
          }
        }
      }
      cur = parent;
    }
    return null;
  }

  function deactivatePluginSettingsTab() {
    if (!settingsActive) return;
    settingsActive = false;
    const nav = document.getElementById(SETTINGS_NAV_ID);
    if (nav) nav.dataset.active = 'false';
    const sidebar = document.querySelector('[data-testid="settings-sidebar"]');
    const contentHost = findContentHost(sidebar);
    if (contentHost) {
      for (const child of contentHost.children) {
        if (child.id === SETTINGS_PANEL_ID) child.style.display = 'none';
        else child.style.display = '';
      }
    }
  }

  function activatePluginSettingsTab() {
    const sidebar = document.querySelector('[data-testid="settings-sidebar"]');
    const contentHost = findContentHost(sidebar);
    if (!sidebar || !contentHost) return;
    settingsActive = true;
    const nav = document.getElementById(SETTINGS_NAV_ID);
    if (nav) nav.dataset.active = 'true';

    let panel = document.getElementById(SETTINGS_PANEL_ID);
    if (!panel) {
      panel = document.createElement('div');
      panel.id = SETTINGS_PANEL_ID;
      contentHost.appendChild(panel);
    }
    for (const child of contentHost.children) {
      if (child.id === SETTINGS_PANEL_ID) child.style.display = 'block';
      else child.style.display = 'none';
    }
    renderSettingsPanel();
  }

  function ensureSettingsEntry() {
    const sidebar = document.querySelector('[data-testid="settings-sidebar"]');
    if (!sidebar) {
      settingsActive = false;
      return;
    }
    if (!sidebar.dataset.gqBound) {
      sidebar.dataset.gqBound = '1';
      sidebar.addEventListener('click', (e) => {
        const btn = e.target?.closest?.('button');
        if (btn && btn.id !== SETTINGS_NAV_ID) {
          deactivatePluginSettingsTab();
        }
      });
    }
    let nav = document.getElementById(SETTINGS_NAV_ID);
    if (!nav) {
      nav = document.createElement('button');
      nav.type = 'button';
      nav.id = SETTINGS_NAV_ID;
      nav.dataset.active = settingsActive ? 'true' : 'false';
      nav.innerHTML = '<span style="display:inline-flex;width:16px;justify-content:center">✦</span><span>AntigravityX</span>';
      nav.addEventListener('click', (e) => {
        e.stopPropagation();
        activatePluginSettingsTab();
      });
      const anchor = sidebar.querySelector('[data-testid="settings-nav-item-Browser"]')
        || sidebar.querySelector('[data-testid="settings-nav-item-Appearance"]');
      if (anchor?.parentElement) {
        anchor.parentElement.insertBefore(nav, anchor.nextElementSibling);
      } else {
        sidebar.appendChild(nav);
      }
    }
  }

  // --- 输入框流光动画 ---
  let beamRaf = null;
  let beamAlpha = 0;
  let beamPhase = 0;
  let lastFrameTs = 0;

  function isAiWorking() {
    return Boolean(document.querySelector('[data-testid="input-cancel-button"]'));
  }

  function findComposerContainer() {
    const box = document.querySelector('[data-testid="agent-input-box"]');
    if (!box) return null;
    if (getComputedStyle(box).position === 'static') {
      box.style.position = 'relative';
    }
    return box;
  }

  function resolveRadius(container) {
    const candidates = [container, container.firstElementChild, container.firstElementChild?.firstElementChild];
    for (const el of candidates) {
      if (!el) continue;
      const r = parseFloat(getComputedStyle(el).borderRadius);
      if (Number.isFinite(r) && r > 2 && r < 40) return r;
    }
    return 16;
  }

  function pointOnRoundedRect(w, h, r, t) {
    const straightW = Math.max(0, w - 2 * r);
    const straightH = Math.max(0, h - 2 * r);
    const arcLen = (Math.PI * r) / 2;
    const total = 2 * straightW + 2 * straightH + 4 * arcLen;
    let d = ((t % 1) + 1) % 1 * total;

    if (d < straightW) return [r + d, 0];
    d -= straightW;
    if (d < arcLen) {
      const a = -Math.PI / 2 + (d / arcLen) * (Math.PI / 2);
      return [w - r + Math.cos(a) * r, r + Math.sin(a) * r];
    }
    d -= arcLen;
    if (d < straightH) return [w, r + d];
    d -= straightH;
    if (d < arcLen) {
      const a = (d / arcLen) * (Math.PI / 2);
      return [w - r + Math.cos(a) * r, h - r + Math.sin(a) * r];
    }
    d -= arcLen;
    if (d < straightW) return [w - r - d, h];
    d -= straightW;
    if (d < arcLen) {
      const a = Math.PI / 2 + (d / arcLen) * (Math.PI / 2);
      return [r + Math.cos(a) * r, h - r + Math.sin(a) * r];
    }
    d -= arcLen;
    if (d < straightH) return [0, h - r - d];
    d -= straightH;
    const a = Math.PI + (d / arcLen) * (Math.PI / 2);
    return [r + Math.cos(a) * r, r + Math.sin(a) * r];
  }

  function hexToRgba(hex, alpha) {
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    return \`rgba(\${r},\${g},\${b},\${alpha})\`;
  }

  function samplePaletteRgba(colors, u, alpha) {
    const scaled = Math.max(0, Math.min(1, u)) * (colors.length - 1);
    const i = Math.min(colors.length - 2, Math.floor(scaled));
    const f = scaled - i;
    const p = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
    const [r1, g1, b1] = p(colors[i]);
    const [r2, g2, b2] = p(colors[i + 1]);
    return \`rgba(\${Math.round(r1 + (r2 - r1) * f)},\${Math.round(g1 + (g2 - g1) * f)},\${Math.round(b1 + (b2 - b1) * f)},\${alpha})\`;
  }

  function buildUniformBeamGradient(ctx, rw, rh, radius, phase, colors, alphaScale) {
    // 将周长等弧长参数 t 映射到极角，使长边与短边保持相同的视觉线速度
    const cx = rw / 2;
    const cy = rh / 2;
    const arcFrac = 0.36;
    const [hx, hy] = pointOnRoundedRect(rw, rh, radius, phase);
    const startAngle = Math.atan2(hy - cy, hx - cx);
    const grad = ctx.createConicGradient(startAngle, cx, cy);
    const TWO_PI = Math.PI * 2;
    const samples = 18;
    let lastStop = -1;

    for (let i = 0; i <= samples; i++) {
      const u = i / samples;
      const [px, py] = pointOnRoundedRect(rw, rh, radius, phase + u * arcFrac);
      const theta = Math.atan2(py - cy, px - cx);
      let stop = (((theta - startAngle) % TWO_PI) + TWO_PI) % TWO_PI / TWO_PI;
      if (i === 0) stop = 0;
      else if (stop <= lastStop) stop = Math.min(0.98, lastStop + 0.001);
      lastStop = stop;
      const fade = Math.sin(u * Math.PI);
      grad.addColorStop(stop, samplePaletteRgba(colors, u, Math.min(1, alphaScale * fade)));
    }
    grad.addColorStop(Math.min(0.99, lastStop + 0.005), 'rgba(0,0,0,0)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    return grad;
  }

  function drawBeamFrame(ts) {
    beamRaf = null;
    const canvas = document.getElementById(BEAM_CANVAS_ID);
    const container = canvas?.parentElement;
    if (!canvas || !container) {
      beamAlpha = 0;
      return;
    }

    const dt = lastFrameTs ? Math.min(0.05, (ts - lastFrameTs) / 1000) : 0.016;
    lastFrameTs = ts;

    const cfg = state.settings;
    const palette = PALETTES.find(p => p.id === cfg.beamPalette) || PALETTES[0];
    const active = Boolean(cfg.masterEnabled && cfg.beamEnabled && palette.colors.length && isAiWorking());
    const targetAlpha = active ? 1 : 0;
    beamAlpha += (targetAlpha - beamAlpha) * Math.min(1, dt * (active ? 6 : 4));

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cw = canvas.clientWidth;
    const ch = canvas.clientHeight;
    if (cw <= 0 || ch <= 0) {
      if (active) beamRaf = requestAnimationFrame(drawBeamFrame);
      return;
    }
    if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
      canvas.width = Math.round(cw * dpr);
      canvas.height = Math.round(ch * dpr);
    }

    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);

    if (beamAlpha < 0.01 && !active) {
      beamAlpha = 0;
      lastFrameTs = 0;
      return;
    }

    const speed = Number.isFinite(cfg.beamSpeed) ? cfg.beamSpeed : 1.0;
    beamPhase = (beamPhase + dt * 0.25 * speed) % 1;

    const pad = 6;
    const rw = cw - pad * 2;
    const rh = ch - pad * 2;
    const radius = Math.min(resolveRadius(container), rw / 2, rh / 2);

    ctx.save();
    ctx.translate(pad, pad);
    ctx.beginPath();
    ctx.roundRect(0, 0, rw, rh, radius);

    // 外发光晕染层
    ctx.filter = 'blur(5px)';
    ctx.lineWidth = 6;
    ctx.strokeStyle = buildUniformBeamGradient(ctx, rw, rh, radius, beamPhase, palette.colors, beamAlpha * 0.55);
    ctx.stroke();

    // 核心平滑流光层
    ctx.filter = 'none';
    ctx.lineWidth = 2;
    ctx.strokeStyle = buildUniformBeamGradient(ctx, rw, rh, radius, beamPhase, palette.colors, beamAlpha * 0.95);
    ctx.stroke();

    ctx.restore();

    beamRaf = requestAnimationFrame(drawBeamFrame);
  }

  function syncBeam() {
    const cfg = state.settings;
    const container = findComposerContainer();
    if (!container) return;
    let canvas = document.getElementById(BEAM_CANVAS_ID);
    if (!cfg.masterEnabled || !cfg.beamEnabled) {
      if (beamRaf) { cancelAnimationFrame(beamRaf); beamRaf = null; }
      beamAlpha = 0;
      canvas?.remove();
      return;
    }
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.id = BEAM_CANVAS_ID;
      container.appendChild(canvas);
    } else if (canvas.parentElement !== container) {
      container.appendChild(canvas);
    }

    const shouldRun = Boolean(isAiWorking() || beamAlpha > 0.01);
    if (shouldRun && !beamRaf) {
      lastFrameTs = 0;
      beamRaf = requestAnimationFrame(drawBeamFrame);
    }
  }

  // --- 提示词增强：调用 Antigravity 内置模型进行改写，并支持一键还原原文 ---
  const ENHANCE_MEMORY = { original: '', enhanced: '' };
  let enhanceFlashTimer = null;
  let pendingModelEnhance = null;
  let enhanceSeq = 0;

  function findComposerEditor() {
    const box = document.querySelector('[data-testid="agent-input-box"]');
    if (!box) return null;
    if (box.matches('textarea, [contenteditable="true"], [role="textbox"]')) return box;
    return box.querySelector('textarea:not([readonly]), [contenteditable="true"], [role="textbox"]');
  }

  function getComposerText(el) {
    if (!el) return '';
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return el.value || '';
    return el.innerText ?? el.textContent ?? '';
  }

  // contenteditable 编辑器（React/Lexical 一类）必须走 execCommand，直接改 textContent 不会同步到框架状态
  function setComposerText(el, text) {
    if (!el) return false;
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
      if (descriptor?.set) descriptor.set.call(el, text);
      else el.value = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }
    el.focus();
    try {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      selection.removeAllRanges();
      selection.addRange(range);
      if (document.execCommand('insertText', false, text)) return true;
    } catch {}
    el.textContent = text;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: text }));
    return true;
  }

  function setEnhanceTip(btn, text) {
    if (!btn) return;
    const tip = btn.querySelector('.agx-enh-tip');
    if (tip) tip.textContent = text;
    btn.setAttribute('aria-label', text);
  }

  function enhanceDefaultLabel(btn) {
    if (btn?.dataset.loading === 'true') return t('enhanceLoading');
    return btn?.dataset.state === 'done' ? t('enhanceUndo') : t('enhanceAction');
  }

  function flashEnhance(btn, message) {
    if (!btn) return;
    if (enhanceFlashTimer) clearTimeout(enhanceFlashTimer);
    setEnhanceTip(btn, message);
    btn.dataset.tip = 'true';
    enhanceFlashTimer = setTimeout(() => {
      enhanceFlashTimer = null;
      btn.dataset.tip = 'false';
      setEnhanceTip(btn, enhanceDefaultLabel(btn));
    }, 1900);
  }

  function setEnhanceLoading(btn, loading) {
    if (!btn) return;
    btn.dataset.loading = loading ? 'true' : 'false';
    if (loading) {
      if (enhanceFlashTimer) {
        clearTimeout(enhanceFlashTimer);
        enhanceFlashTimer = null;
      }
      setEnhanceTip(btn, t('enhanceLoading'));
      btn.dataset.tip = 'true';
    } else if (!enhanceFlashTimer) {
      btn.dataset.tip = 'false';
      setEnhanceTip(btn, enhanceDefaultLabel(btn));
    }
  }

  let pendingEnhance = null;

  // 宿主（sidecar）用 CDP 原生输入把文本写进 Lexical 编辑器，结果通过这个回调传回页面
  window.__antigravityXComposerTextResult = (ok) => {
    const pending = pendingEnhance;
    pendingEnhance = null;
    if (!pending) return;
    if (!ok) {
      flashEnhance(pending.btn, t('enhanceFailed'));
      return;
    }
    if (pending.restore) {
      ENHANCE_MEMORY.original = '';
      ENHANCE_MEMORY.enhanced = '';
      if (pending.btn) pending.btn.dataset.state = 'idle';
      flashEnhance(pending.btn, t('enhanceUndo'));
      return;
    }
    ENHANCE_MEMORY.original = pending.original;
    ENHANCE_MEMORY.enhanced = pending.text;
    if (pending.btn) pending.btn.dataset.state = 'done';
    flashEnhance(pending.btn, t('enhanceDone'));
  };

  window.__antigravityXEnhanceResult = (res) => {
    const pending = pendingModelEnhance;
    if (!pending || !res || (res.requestId && res.requestId !== pending.requestId)) return;
    clearTimeout(pending.timer);
    pendingModelEnhance = null;
    setEnhanceLoading(pending.btn, false);
    if (!res.ok) {
      const msgKey = res.reason === 'composer' ? 'enhanceFailed' : 'enhanceModelFailed';
      flashEnhance(pending.btn, t(msgKey));
      return;
    }
    ENHANCE_MEMORY.original = res.original || pending.original;
    ENHANCE_MEMORY.enhanced = res.enhanced || '';
    if (pending.btn) pending.btn.dataset.state = 'done';
    flashEnhance(pending.btn, t('enhanceDone'));
  };

  function requestComposerText(text, meta) {
    const host = window.__antigravityXSetComposerText;
    if (typeof host === 'function') {
      const entry = { ...meta, text };
      pendingEnhance = entry;
      // 宿主异常/会话断开时不能一直挂着 pending，否则后续点击会被静默吞掉
      setTimeout(() => {
        if (pendingEnhance !== entry) return;
        pendingEnhance = null;
        flashEnhance(meta.btn, t('enhanceFailed'));
      }, 6000);
      try {
        host(JSON.stringify({ text }));
        return;
      } catch {}
      pendingEnhance = null;
    }
    // 宿主不可用时降级直接改 DOM（textarea 有效；Lexical 类编辑器可能被回滚）
    if (!setComposerText(findComposerEditor(), text)) {
      flashEnhance(meta.btn, t('enhanceFailed'));
      return;
    }
    window.__antigravityXComposerTextResult(true);
  }

  function enhanceComposer(btn) {
    if (pendingModelEnhance || btn?.dataset.loading === 'true') return;
    const editor = findComposerEditor();
    if (!editor) return;
    const current = getComposerText(editor).trim();
    if (!current) {
      flashEnhance(btn, t('enhanceEmpty'));
      return;
    }
    const restore = Boolean(ENHANCE_MEMORY.enhanced)
      && getComposerText(editor).replace(/\s+/g, '') === ENHANCE_MEMORY.enhanced.replace(/\s+/g, '');
    if (restore) {
      requestComposerText(ENHANCE_MEMORY.original, { btn, restore: true });
      return;
    }
    const host = window.__antigravityXEnhancePrompt;
    if (typeof host !== 'function') {
      flashEnhance(btn, t('enhanceModelFailed'));
      return;
    }
    const requestId = 'enh-' + Date.now() + '-' + (++enhanceSeq);
    const entry = {
      requestId,
      btn,
      original: current,
      timer: setTimeout(() => {
        if (pendingModelEnhance !== entry) return;
        pendingModelEnhance = null;
        setEnhanceLoading(btn, false);
        flashEnhance(btn, t('enhanceModelFailed'));
      }, 38000)
    };
    pendingModelEnhance = entry;
    setEnhanceLoading(btn, true);
    try {
      host(JSON.stringify({ requestId, text: current, modelId: state.settings.enhanceModel || 'auto' }));
    } catch {
      clearTimeout(entry.timer);
      pendingModelEnhance = null;
      setEnhanceLoading(btn, false);
      flashEnhance(btn, t('enhanceModelFailed'));
    }
  }

  // 优先插进输入框底部右侧动作区（与 Turbo / 麦克风 / 发送按钮同一行），
  // 这样对齐、间距、缩放都由宿主自己的 flex 布局负责；结构变化时回退成浮动定位。
  function findComposerActions(container) {
    const footer = container.querySelector('.agy-composer-footer');
    if (!footer) return null;
    const children = Array.from(footer.children);
    for (let i = children.length - 1; i >= 0; i -= 1) {
      if (children[i].querySelector('button')) return children[i];
    }
    return footer;
  }

  let enhancePlaceRaf = null;
  function placeFloatingEnhance(btn, container) {
    const rect = container.getBoundingClientRect();
    const width = btn.offsetWidth || 26;
    const height = btn.offsetHeight || 26;
    // 设置弹窗等遮罩打开时藏起来，避免按钮浮在弹窗上
    const overlayOpen = Boolean(document.querySelector('[role="dialog"]'));
    const visible = !overlayOpen && rect.width > 80 && rect.top > height + 8 && rect.top < window.innerHeight;
    btn.dataset.hidden = visible ? 'false' : 'true';
    if (!visible) return;
    btn.style.left = Math.round(Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width - 6))) + 'px';
    btn.style.top = Math.round(rect.top - height - 6) + 'px';
  }

  function mountEnhanceButton(btn, container) {
    const actions = findComposerActions(container);
    if (actions) {
      btn.dataset.mode = 'inline';
      btn.dataset.hidden = 'false';
      btn.style.left = '';
      btn.style.top = '';
      if (btn.parentElement !== actions || actions.firstElementChild !== btn) {
        actions.insertBefore(btn, actions.firstElementChild);
      }
      return;
    }
    btn.dataset.mode = 'floating';
    if (btn.parentElement !== document.body) document.body.appendChild(btn);
    placeFloatingEnhance(btn, container);
  }

  function scheduleEnhancePlace() {
    const btn = document.getElementById(ENHANCE_BTN_ID);
    if (!btn || btn.dataset.mode !== 'floating') return;
    const container = findComposerContainer();
    if (!container || enhancePlaceRaf) return;
    enhancePlaceRaf = requestAnimationFrame(() => {
      enhancePlaceRaf = null;
      placeFloatingEnhance(btn, container);
    });
  }

  function syncEnhancer() {
    const cfg = state.settings;
    const container = findComposerContainer();
    const existing = document.getElementById(ENHANCE_BTN_ID);
    if (!cfg.masterEnabled || !cfg.enhancePrompt || !container) {
      existing?.remove();
      return;
    }
    let btn = existing;
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.id = ENHANCE_BTN_ID;
      btn.dataset.state = 'idle';
      btn.innerHTML = '<span class="agx-enh-icon" aria-hidden="true">✨</span><span class="agx-enh-tip" role="tooltip"></span>';
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        enhanceComposer(btn);
      });
      setEnhanceTip(btn, t('enhanceAction'));
      document.body.appendChild(btn);
    }
    if (!enhanceFlashTimer && btn.dataset.loading !== 'true') setEnhanceTip(btn, enhanceDefaultLabel(btn));
    btn.dataset.empty = getComposerText(findComposerEditor()).trim() ? 'false' : 'true';
    mountEnhanceButton(btn, container);
  }

  const onComposerInput = () => {
    const btn = document.getElementById(ENHANCE_BTN_ID);
    if (!btn) return;
    btn.dataset.empty = getComposerText(findComposerEditor()).trim() ? 'false' : 'true';
  };

  function ensureMounted() {
    const cfg = state.settings;
    const settingsBtn = document.querySelector('[data-testid="settings-button"]');
    const parent = settingsBtn?.parentElement;
    if (parent) {
      let el = document.getElementById(WIDGET_ID);
      if (!cfg.masterEnabled || !cfg.showQuota) {
        el?.remove();
      } else {
        if (!el) {
          el = document.createElement('div');
          el.id = WIDGET_ID;
          el.addEventListener('click', (e) => {
            e.stopPropagation();
            if (typeof window.__antigravityXRefresh === 'function') {
              window.__antigravityXRefresh('refresh');
            }
          });
        }
        if (el.parentElement !== parent || (el.nextElementSibling !== settingsBtn && parent.firstElementChild !== el)) {
          parent.insertBefore(el, parent.firstElementChild);
        }
        renderWidget(el);
      }
    }
    syncBeam();
    syncEnhancer();
    ensureSettingsEntry();
    maybeAutoCheckUpdate();
  }

  window.__antigravityXUpdate = (data) => {
    state.data = data;
    const el = document.getElementById(WIDGET_ID);
    if (el) renderWidget(el, true);
    else ensureMounted();
  };

  let timer = null;
  const scheduleMount = (mutations) => {
    if (Array.isArray(mutations) && mutations.every(m =>
      m.target?.id === WIDGET_ID || m.target?.closest?.('#' + WIDGET_ID) ||
      m.target?.id === SETTINGS_PANEL_ID || m.target?.closest?.('#' + SETTINGS_PANEL_ID) ||
      m.target?.id === ENHANCE_BTN_ID || m.target?.closest?.('#' + ENHANCE_BTN_ID)
    )) {
      return;
    }
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      ensureMounted();
    }, 100);
  };

  const observer = new MutationObserver(scheduleMount);
  observer.observe(document.body, { childList: true, subtree: true });
  window.addEventListener('resize', scheduleMount);
  document.addEventListener('input', onComposerInput, true);
  document.addEventListener('scroll', scheduleEnhancePlace, true);

  window.__antigravityXCleanup = () => {
    observer.disconnect();
    window.removeEventListener('resize', scheduleMount);
    document.removeEventListener('input', onComposerInput, true);
    document.removeEventListener('scroll', scheduleEnhancePlace, true);
    if (enhancePlaceRaf) cancelAnimationFrame(enhancePlaceRaf);
    enhancePlaceRaf = null;
    if (enhanceFlashTimer) clearTimeout(enhanceFlashTimer);
    enhanceFlashTimer = null;
    if (beamRaf) cancelAnimationFrame(beamRaf);
    beamRaf = null;
    document.getElementById(BEAM_CANVAS_ID)?.remove();
    document.getElementById(ENHANCE_BTN_ID)?.remove();
    document.getElementById(SETTINGS_NAV_ID)?.remove();
    document.getElementById(SETTINGS_PANEL_ID)?.remove();
    document.getElementById(UPDATE_TOAST_ID)?.remove();
  };

  ensureMounted();
  return true;
})()`;

class CdpSession {
  constructor(wsUrl, onRefreshRequest) {
    this.wsUrl = wsUrl;
    this.onRefreshRequest = onRefreshRequest;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.ready = false;
    this.closed = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener('open', async () => {
        try {
          await this.send('Runtime.enable');
          await this.send('Runtime.addBinding', { name: '__antigravityXRefresh' });
          await this.send('Runtime.addBinding', { name: '__antigravityXCheckUpdate' });
          await this.send('Runtime.addBinding', { name: '__antigravityXSaveSettings' });
          await this.send('Runtime.addBinding', { name: '__antigravityXSetComposerText' });
          await this.send('Runtime.addBinding', { name: '__antigravityXEnhancePrompt' });
          await this.send('Runtime.evaluate', { expression: INJECTED_CLIENT_SCRIPT, returnByValue: true });
          this.ready = true;
          await this.pushSettings();
          if (latestModels.length) await this.pushModels(latestModels);
          resolve();
        } catch (err) {
          reject(err);
        }
      });
      ws.addEventListener('message', (event) => {
        let msg;
        try {
          msg = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message || 'CDP error'));
          else res(msg.result);
        } else if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__antigravityXRefresh') {
          this.onRefreshRequest();
        } else if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__antigravityXCheckUpdate') {
          void handleUpdateRequest(msg.params?.payload, this);
        } else if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__antigravityXSaveSettings') {
          applySettingsFromClient(msg.params?.payload, this);
        } else if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__antigravityXSetComposerText') {
          void applyComposerText(this, msg.params?.payload);
        } else if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__antigravityXEnhancePrompt') {
          void handleEnhancePromptRequest(this, msg.params?.payload);
        } else if (msg.method === 'Runtime.executionContextsCleared') {
          // 页面重载/导航后上下文被清空，必须重新注入并重新推一次设置（新 origin 的 localStorage 是空的）
          setTimeout(() => {
            if (this.closed) return;
            this.send('Runtime.evaluate', { expression: INJECTED_CLIENT_SCRIPT, returnByValue: true })
              .then(() => Promise.all([
                this.pushSettings(),
                latestModels.length ? this.pushModels(latestModels) : Promise.resolve()
              ]))
              .catch(() => {});
          }, 500);
        }
      });
      ws.addEventListener('close', () => {
        this.closed = true;
        this.ready = false;
        for (const { rej } of this.pending.values()) rej?.(new Error('WebSocket closed'));
        this.pending.clear();
      });
      ws.addEventListener('error', (err) => {
        if (!this.ready) reject(err);
      });
    });
  }

  send(method, params = {}) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('WebSocket not open'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async pushUpdateInfo(info) {
    if (!this.ready) return;
    await this.send('Runtime.evaluate', {
      expression: `window.__antigravityXUpdateInfo?.(${JSON.stringify(info)})`,
      returnByValue: true
    }).catch(() => {});
  }

  async pushQuota(quota) {
    if (!this.ready) return;
    await this.send('Runtime.evaluate', {
      expression: `window.__antigravityXUpdate?.(${JSON.stringify(quota)})`,
      returnByValue: true
    }).catch(() => {});
  }

  async pushSettings() {
    if (!this.ready) return;
    const settings = readHostSettings();
    if (!settings) return;
    await this.send('Runtime.evaluate', {
      expression: `window.__antigravityXApplySettings?.(${JSON.stringify(settings)})`,
      returnByValue: true
    }).catch(() => {});
  }

  async pushModels(models) {
    if (!this.ready || !Array.isArray(models)) return;
    await this.send('Runtime.evaluate', {
      expression: `window.__antigravityXModels?.(${JSON.stringify(models)})`,
      returnByValue: true
    }).catch(() => {});
  }

  async pushEnhanceResult(result) {
    if (!this.ready || !result) return;
    await this.send('Runtime.evaluate', {
      expression: `window.__antigravityXEnhanceResult?.(${JSON.stringify(result)})`,
      returnByValue: true
    }).catch(() => {});
  }

  close() {
    this.closed = true;
    try { this.ws?.close(); } catch {}
  }
}

// Antigravity 的输入框是 Lexical 编辑器：改 DOM/execCommand 会被它回滚，
// 只有走 CDP 的原生输入通道（selectAll 命令 + Input.insertText）才会被它接受。
const COMPOSER_LOOKUP = `(() => {
  const box = document.querySelector('[data-testid="agent-input-box"]');
  if (!box) return null;
  const editor = box.matches('textarea, [contenteditable="true"], [role="textbox"]')
    ? box
    : box.querySelector('textarea, [contenteditable="true"], [role="textbox"]');
  return editor || null;
})()`;

const COMPOSER_FOCUS_EXPR = `(() => {
  const editor = ${COMPOSER_LOOKUP};
  if (!editor) return null;
  editor.focus();
  return editor.tagName;
})()`;

const COMPOSER_READ_EXPR = `(() => {
  const editor = ${COMPOSER_LOOKUP};
  if (!editor) return '';
  return editor.tagName === 'TEXTAREA' ? (editor.value || '') : (editor.innerText || '');
})()`;

function normalizeComposerText(value) {
  return String(value || '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').trim();
}

function hashComposerText(text) {
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
  return `${text.length}:${hash}`;
}

// 宿主可能同时跑多个 sidecar 实例，它们都会收到同一个 binding 回调。
// 用插件数据目录里的短窗口标记做去重，避免多个进程并发改写或并发请求模型。
function claimScopedRequest(filename, key, ttlMs = 2000) {
  const file = join(getPluginDataDir(), filename);
  const hash = hashComposerText(key);
  const now = Date.now();
  try {
    const previous = JSON.parse(readFileSync(file, 'utf8'));
    if (previous?.hash === hash && now - (previous.at || 0) < ttlMs) return false;
  } catch {}
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ hash, at: now }), { encoding: 'utf8' });
  } catch {}
  return true;
}

function claimComposerRequest(text) {
  return claimScopedRequest('composer-request.json', text, 2000);
}

async function writeComposerText(session, text) {
  const tag = (await session.send('Runtime.evaluate', { expression: COMPOSER_FOCUS_EXPR, returnByValue: true }).catch(() => null))?.result?.value;
  if (!tag) return 'composer not found';

  if (tag === 'TEXTAREA' || tag === 'INPUT') {
    await session.send('Runtime.evaluate', {
      expression: `(() => {
        const editor = ${COMPOSER_LOOKUP};
        if (!editor) return false;
        const proto = editor.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(editor, ${JSON.stringify(text)});
        else editor.value = ${JSON.stringify(text)};
        editor.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`,
      returnByValue: true
    }).catch(() => {});
    return null;
  }

  // Lexical 只认真实输入事件，而且必须先让它在原生点击里重建焦点/选区，
  // 否则 commands:['selectAll'] 只会选中局部（实测会把中间一段替换掉）。
  const rect = (await session.send('Runtime.evaluate', {
    expression: `(() => { const editor = ${COMPOSER_LOOKUP}; if (!editor) return null; const r = editor.getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + Math.min(r.height / 2, 20) }); })()`,
    returnByValue: true
  }).catch(() => null))?.result?.value;
  if (rect) {
    const point = JSON.parse(rect);
    await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1, buttons: 1 }).catch(() => {});
    await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1, buttons: 0 }).catch(() => {});
    // 等 Lexical 自己处理完这次原生点击、重建选区后再发按键，否则 selectAll 只作用于旧选区
    await new Promise((resolve) => setTimeout(resolve, 180));
  }

  const modifier = process.platform === 'darwin' ? 4 : 2;
  await session.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: modifier, commands: ['selectAll'] }).catch(() => {});
  await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: modifier }).catch(() => {});
  await session.send('Input.insertText', { text }).catch(() => {});
  return null;
}

async function applyComposerText(session, payload, options = {}) {
  const notifyResult = options.notifyComposerResult !== false;
  let text = '';
  try {
    text = String(JSON.parse(String(payload || '')).text ?? '');
  } catch {
    text = '';
  }
  const reply = async (ok) => {
    if (!notifyResult) return;
    await session.send('Runtime.evaluate', { expression: `window.__antigravityXComposerTextResult?.(${ok ? 'true' : 'false'})`, returnByValue: true }).catch(() => {});
  };
  if (!text) {
    logLine('enhance: empty text');
    await reply(false);
    return false;
  }
  if (!claimComposerRequest(text)) {
    logLine('enhance: duplicate request from another sidecar instance, skipped');
    return true;
  }

  const expected = normalizeComposerText(text);
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const error = await writeComposerText(session, text);
    if (error) {
      logLine(`enhance: ${error}`);
      break;
    }
    const actual = normalizeComposerText((await session.send('Runtime.evaluate', { expression: COMPOSER_READ_EXPR, returnByValue: true }).catch(() => null))?.result?.value || '');
    if (actual === expected) {
      await reply(true);
      return true;
    }
    logLine(`enhance: verify mismatch on attempt ${attempt} (wanted ${expected.length} chars, got ${actual.length})`);
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  await reply(false);
  return false;
}

async function handleEnhancePromptRequest(session, payload) {
  let req;
  try {
    req = JSON.parse(String(payload || ''));
  } catch {
    return;
  }
  const requestId = String(req?.requestId || '').trim();
  const text = String(req?.text || '').trim();
  const modelId = String(req?.modelId || 'auto').trim();
  if (!requestId || !text) {
    await session.pushEnhanceResult({ ok: false, requestId, reason: 'model' });
    return;
  }
  if (!claimScopedRequest('enhance-request.json', requestId, 15000)) {
    return;
  }
  try {
    if (!latestModels.length) {
      latestModels = await fetchAvailableModels().catch(() => []);
      if (latestModels.length) {
        for (const s of sessions.values()) void s.pushModels(latestModels);
      }
    }
    const chosen = resolveEnhanceModel(modelId, latestModels);
    const data = await callLanguageServer('GetModelResponse', {
      prompt: text,
      model: chosen.model,
      systemPrompt: ENHANCE_SYSTEM_PROMPT
    }, 35000);
    const enhanced = cleanEnhancedOutput(data?.response);
    if (!enhanced) {
      logLine(`enhance: empty model response from ${chosen.id}`);
      await session.pushEnhanceResult({ ok: false, requestId, reason: 'model' });
      return;
    }
    const wrote = await applyComposerText(session, JSON.stringify({ text: enhanced }), { notifyComposerResult: false });
    if (!wrote) {
      await session.pushEnhanceResult({ ok: false, requestId, reason: 'composer' });
      return;
    }
    await session.pushEnhanceResult({ ok: true, requestId, original: text, enhanced, modelId: chosen.id });
  } catch (err) {
    logLine(`enhance model failed: ${err?.message || err}`);
    await session.pushEnhanceResult({ ok: false, requestId, reason: 'model' });
  }
}

function applySettingsFromClient(payload, source) {
  let patch;
  try {
    patch = JSON.parse(String(payload || ''));
  } catch {
    logLine('settings payload ignored: invalid JSON');
    return;
  }
  const saved = writeHostSettings(patch);
  if (!saved) return;
  for (const session of sessions.values()) {
    if (session === source) continue;
    void session.pushSettings();
  }
}

async function handleUpdateRequest(kind, session) {
  try {
    const info = await checkForUpdate();
    if (kind === 'update' && info.hasUpdate) {
      await installUpdate(info.latest);
      await session.pushUpdateInfo({ ...info, installed: true });
      return;
    }
    await session.pushUpdateInfo(info);
  } catch (err) {
    await session.pushUpdateInfo({ error: err?.message || 'Update check failed', current: WIDGET_VERSION });
  }
}

const sessions = new Map();
let latestQuota = null;
let latestModels = [];
let refreshing = false;

async function refreshAndBroadcast() {
  if (refreshing) return;
  refreshing = true;
  try {
    const [quota, models] = await Promise.all([
      fetchAllQuotas(),
      fetchAvailableModels().catch(() => latestModels)
    ]);
    latestQuota = quota;
    if (Array.isArray(models) && models.length) latestModels = models;
  } catch (err) {
    latestQuota = { ok: false, error: err?.message || 'Fetch failed', updatedAt: Date.now() };
  } finally {
    refreshing = false;
  }
  for (const session of sessions.values()) {
    await session.pushQuota(latestQuota);
    if (latestModels.length) await session.pushModels(latestModels);
  }
}

async function syncTargets() {
  const portFile = getActivePortFile();
  const port = readDebugPort();
  if (!port) {
    logPortState(`CDP unavailable: ${portFile} missing or invalid (app not started with --remote-debugging-port)`);
    return false;
  }
  let targets;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) {
      logPortState(`CDP port ${port} responded HTTP ${res.status}`);
      return false;
    }
    targets = await res.json();
  } catch (err) {
    logPortState(`CDP port ${port} unreachable: ${err?.message || err}`);
    return false;
  }

  const validTargets = (Array.isArray(targets) ? targets : []).filter(t =>
    t?.type === 'page' &&
    t?.webSocketDebuggerUrl &&
    /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(t.url || '')
  );
  if (validTargets.length > 0) {
    lastLoggedPortState = `CDP ready on port ${port}`;
    markRelaunchSuccess();
  }
  const validIds = new Set(validTargets.map(t => t.id));

  for (const [id, session] of sessions.entries()) {
    if (!validIds.has(id) || session.closed) {
      session.close();
      sessions.delete(id);
    }
  }

  for (const t of validTargets) {
    if (sessions.has(t.id)) continue;
    const session = new CdpSession(t.webSocketDebuggerUrl, () => {
      void refreshAndBroadcast();
    });
    sessions.set(t.id, session);
    session.connect()
      .then(() => {
        logLine(`injected into ${t.url} (target ${t.id})`);
        if (latestQuota) return session.pushQuota(latestQuota);
      })
      .catch((err) => {
        logLine(`injection failed for ${t.url}: ${err?.message || err}`);
        session.close();
        sessions.delete(t.id);
      });
  }
  return true;
}

async function main() {
  logLine(`sidecar started: version ${WIDGET_VERSION}, pid ${process.pid}, node ${process.version}, cwd ${process.cwd()}`);
  seedSettingsDefaults();
  await refreshAndBroadcast();
  let cdpReady = await syncTargets();
  if (!cdpReady) {
    await new Promise(resolve => setTimeout(resolve, COLD_START_GRACE_MS));
    cdpReady = await syncTargets();
    if (!cdpReady) {
      maybeAutoRelaunchWithDebugPort();
    }
  }
  setInterval(() => { void syncTargets(); }, POLL_TARGETS_MS);
  setInterval(() => { void refreshAndBroadcast(); }, POLL_QUOTA_MS);
}

process.on('uncaughtException', (err) => {
  logLine(`uncaughtException: ${err?.stack || err?.message || err}`);
});
process.on('unhandledRejection', (err) => {
  logLine(`unhandledRejection: ${err?.stack || err?.message || err}`);
});
process.on('SIGTERM', () => {
  logLine('SIGTERM received, closing sessions');
  for (const s of sessions.values()) s.close();
  process.exit(0);
});

void main();
