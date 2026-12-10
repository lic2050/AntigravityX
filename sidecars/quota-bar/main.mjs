import { execFileSync, spawn } from 'node:child_process';
import {
  closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, readlinkSync, readSync, renameSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';

const POLL_QUOTA_MS = 20_000;
const POLL_TARGETS_MS = 5_000;
const COLD_START_GRACE_MS = 2_500;
const RELAUNCH_MAX_ATTEMPTS = 2;
const RELAUNCH_VERIFY_MS = 45_000;
const RELAUNCH_RETRY_GAP_MS = 20_000;
const LOG_MAX_BYTES = 256 * 1024;
const HAS_DEBUG_PORT_RE = /(?:^|\s)--remote-debugging-port(?:=\S+|\s+\d+|\b)/;
const REPO_URL = 'https://github.com/lic2050/AntigravityX';
const REPO_RAW_BASE = 'https://raw.githubusercontent.com/lic2050/AntigravityX/main/';

const SIDECAR_DIR = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = join(SIDECAR_DIR, '..', '..');

function extractReleaseNote(parsed, preferVersion = '') {
  const list = Array.isArray(parsed?.releases) ? parsed.releases : [];
  if (!list.length) return null;
  const picked = (preferVersion && list.find(r => String(r?.version || '').trim() === preferVersion)) || list[0];
  const version = String(picked?.version || '').trim();
  const zh = Array.isArray(picked?.notes?.zh) ? picked.notes.zh.filter(s => typeof s === 'string' && s.trim()) : [];
  const en = Array.isArray(picked?.notes?.en) ? picked.notes.en.filter(s => typeof s === 'string' && s.trim()) : [];
  if (!version || (!zh.length && !en.length)) return null;
  return { version, date: String(picked?.date || '').trim(), notes: { zh, en } };
}

function readLocalReleaseNote() {
  try {
    const parsed = JSON.parse(readFileSync(join(PLUGIN_DIR, 'changelog.json'), 'utf8'));
    return extractReleaseNote(parsed, WIDGET_VERSION);
  } catch {
    return null;
  }
}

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
const LOCAL_RELEASE_NOTE = readLocalReleaseNote();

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
const HOST_SETTING_SEEDS = {
  enhancePrompt: true,
  cardTheme: 'plain',
  panelStyle: 'tab',
  skillBarEnabled: true,
  composerSkills: ['ponytail']
};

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

// --- Skill 开关（宿主侧） ---
// Antigravity 没有公开的 skill 启停接口，而且运行时会用内存态整份重写 config.json，
// 外部写进去的 enabled 标记会被抹掉。所以启停只做一件事：把目录在 live / stash 之间搬移，
// 任何加载器（扫 config/skills 与 config/plugins）看到的都是"这个 skill 不存在"。
// 符号链接用 rename 搬的是链接本身，不会动 ~/.cc-switch 里的源仓库。
const SKILL_HOME = join(homedir(), '.gemini', 'config');
const SKILL_DIRS = {
  skill: { live: join(SKILL_HOME, 'skills'), stash: join(SKILL_HOME, 'skills.disabled') },
  plugin: { live: join(SKILL_HOME, 'plugins'), stash: join(SKILL_HOME, 'plugins.disabled') }
};
// 关掉自己等于自断手脚；纯 sidecar 插件不影响模型行为，也不进列表
const SKILL_EXCLUDE = new Set(['antigravity-x', 'gemini-quota', 'swarm']);

function safeReaddir(dir) {
  try { return readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

function hasAnyFile(dir) {
  if (!existsSync(dir)) return false;
  for (const ent of safeReaddir(dir)) {
    if (ent.isDirectory()) {
      if (hasAnyFile(join(dir, ent.name))) return true;
    } else {
      return true;
    }
  }
  return false;
}

// Windows 下宿主正通过 ReadDirectoryChangesW 监听插件目录时，renameSync(dir) 会报 EPERM，
// 但目录内文件可自由搬移；退化为递归迁移文件并尽量清理空目录（残留空壳不影响加载与识别）。
function moveTree(from, to) {
  mkdirSync(dirname(to), { recursive: true });
  if (!existsSync(to)) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      if (!['EPERM', 'EBUSY', 'EACCES', 'EXDEV'].includes(err?.code)) throw err;
    }
  }
  mkdirSync(to, { recursive: true });
  for (const ent of safeReaddir(from)) {
    const srcPath = join(from, ent.name);
    const dstPath = join(to, ent.name);
    const st = lstatSync(srcPath);
    if (st.isSymbolicLink()) {
      try {
        renameSync(srcPath, dstPath);
      } catch {
        const target = readlinkSync(srcPath);
        try { unlinkSync(dstPath); } catch {}
        symlinkSync(target, dstPath);
        unlinkSync(srcPath);
      }
    } else if (st.isDirectory()) {
      moveTree(srcPath, dstPath);
    } else {
      try {
        renameSync(srcPath, dstPath);
      } catch {
        copyFileSync(srcPath, dstPath);
        unlinkSync(srcPath);
      }
    }
  }
  try { rmdirSync(from); } catch {}
}

function readFrontmatter(file) {
  try {
    const raw = readFileSync(file, 'utf8').slice(0, 4000);
    const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    return fm ? fm[1] : '';
  } catch {
    return '';
  }
}

function readSkillDescription(dir) {
  const fm = readFrontmatter(join(dir, 'SKILL.md'));
  if (!fm) return '';
  const lines = fm.split(/\r?\n/);
  const idx = lines.findIndex(line => /^description:/.test(line));
  if (idx < 0) return '';
  const inline = lines[idx].replace(/^description:\s*/, '').trim();
  // description 常写成 YAML 块标量（description: >），此时取下面缩进的正文
  if (inline && !/^[>|][+-]?$/.test(inline)) {
    return inline.replace(/^['"]|['"]$/g, '').slice(0, 140);
  }
  const block = [];
  for (let i = idx + 1; i < lines.length; i += 1) {
    if (/^\S/.test(lines[i])) break;
    if (lines[i].trim()) block.push(lines[i].trim());
  }
  return block.join(' ').replace(/^['"]|['"]$/g, '').slice(0, 140);
}

function readPluginDescription(dir) {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8'));
    return String(manifest.displayName || manifest.description || '').slice(0, 140);
  } catch {
    return '';
  }
}

// 宿主自己的插件开关状态只在 config.json 里（本插件不碰它，只读来做过滤）
function readDisabledPlugins() {
  try {
    const cfg = JSON.parse(readFileSync(join(SKILL_HOME, 'config.json'), 'utf8'));
    const plugins = cfg?.plugins && typeof cfg.plugins === 'object' ? cfg.plugins : {};
    return new Set(Object.entries(plugins)
      .filter(([, value]) => value && value.enabled === false)
      .map(([name]) => name));
  } catch {
    return new Set();
  }
}

function collectSkillSources() {
  const out = [];
  const disabledPlugins = readDisabledPlugins();
  for (const kind of ['skill', 'plugin']) {
    for (const enabled of [true, false]) {
      const root = enabled ? SKILL_DIRS[kind].live : SKILL_DIRS[kind].stash;
      for (const ent of safeReaddir(root)) {
        const name = ent.name;
        if (!name || name.startsWith('.') || SKILL_EXCLUDE.has(name)) continue;
        const abs = join(root, name);
        if (kind === 'skill') {
          if (!existsSync(join(abs, 'SKILL.md'))) continue;
          out.push({ kind, name, enabled, description: readSkillDescription(abs) });
          continue;
        }
        // 插件只有带实际 rules/ 或 skills/ 文件才会影响模型行为（空壳目录是 Windows 锁定残留）
        const hasRules = hasAnyFile(join(abs, 'rules'));
        const hasSkills = hasAnyFile(join(abs, 'skills'));
        if (!hasRules && !hasSkills) continue;
        // 带 sidecar 的插件搬目录会把正在跑的进程变成孤儿，直接不提供开关
        if (existsSync(join(abs, 'sidecars'))) continue;
        // 宿主里已经显式关掉的插件不在列表里重复出现
        if (disabledPlugins.has(name)) continue;
        out.push({ kind, name, enabled, description: readPluginDescription(abs) });
      }
    }
  }
  return out;
}

// 同名来源合并成一个开关：ponytail 既有插件（rules + 6 个 skill）又有 config/skills 里的链接，
// 用户要的"关掉 PonyTail"必须一次把两处都关掉，否则 rules 还在继续注入。
function listSkillUnits() {
  const byName = new Map();
  for (const src of collectSkillSources()) {
    const unit = byName.get(src.name) || {
      id: src.name,
      name: src.name,
      enabled: false,
      kinds: [],
      description: '',
      sources: []
    };
    unit.sources.push(src);
    if (!unit.kinds.includes(src.kind)) unit.kinds.push(src.kind);
    if (src.enabled) unit.enabled = true;
    if (!unit.description && src.description) unit.description = src.description;
    byName.set(src.name, unit);
  }
  return [...byName.values()].sort((a, b) => (a.enabled === b.enabled
    ? a.name.localeCompare(b.name)
    : a.enabled ? -1 : 1));
}

function setSkillUnitEnabled(id, enabled) {
  const name = String(id || '').trim();
  if (!name || name.includes('/') || name.includes('..')) return { ok: false, error: 'invalid id' };
  const unit = listSkillUnits().find(u => u.id === name);
  if (!unit) return { ok: false, error: 'not found' };
  const moved = [];
  const failed = [];
  for (const src of unit.sources) {
    if (src.enabled === enabled) continue;
    const from = join(enabled ? SKILL_DIRS[src.kind].stash : SKILL_DIRS[src.kind].live, name);
    const to = join(enabled ? SKILL_DIRS[src.kind].live : SKILL_DIRS[src.kind].stash, name);
    if (!hasAnyFile(from)) { failed.push(`${src.kind}:missing`); continue; }
    // 两边同时存在实质文件时绝不覆盖；若目标只是上次卸载留下的空壳目录则允许合并还原
    if (hasAnyFile(to)) { failed.push(`${src.kind}:exists`); continue; }
    try {
      moveTree(from, to);
      moved.push(src.kind);
    } catch (err) {
      failed.push(`${src.kind}:${err?.code || 'error'}`);
    }
  }
  logLine(`skill: ${name} -> ${enabled ? 'on' : 'off'} (moved ${moved.join(',') || 'none'}; failed ${failed.join(',') || 'none'})`);
  return { ok: failed.length === 0, moved, failed, units: listSkillUnits() };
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

function resolveHttpProxyUrl() {
  const envProxy = process.env.HTTPS_PROXY || process.env.https_proxy
    || process.env.HTTP_PROXY || process.env.http_proxy
    || process.env.ALL_PROXY || process.env.all_proxy || '';
  if (envProxy.trim()) return envProxy.trim();
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], {
        encoding: 'utf8', timeout: 2000, windowsHide: true
      });
      if (!/ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(out)) return '';
      const m = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
      if (!m) return '';
      const raw = m[1].trim();
      if (!raw.includes('=')) return raw;
      const parts = Object.fromEntries(raw.split(';').map(s => s.split('=')).filter(kv => kv.length === 2));
      return (parts.https || parts.http || '').trim();
    } catch { return ''; }
  }
  if (process.platform === 'darwin') {
    try {
      const out = execFileSync('scutil', ['--proxy'], { encoding: 'utf8', timeout: 2000 });
      const get = (k) => out.match(new RegExp(`\\b${k}\\s*:\\s*([^\\r\\n]+)`))?.[1]?.trim() || '';
      if (get('HTTPSEnable') === '1' && get('HTTPSProxy') && get('HTTPSPort')) {
        return `http://${get('HTTPSProxy')}:${get('HTTPSPort')}`;
      }
      if (get('HTTPEnable') === '1' && get('HTTPProxy') && get('HTTPPort')) {
        return `http://${get('HTTPProxy')}:${get('HTTPPort')}`;
      }
    } catch { return ''; }
  }
  return '';
}

function fetchHttpsViaProxy(targetUrl, proxyRaw, timeoutMs = 8000, redirects = 0) {
  const proxyUrl = new URL(/^[a-z]+:\/\//i.test(proxyRaw) ? proxyRaw : `http://${proxyRaw}`);
  if (proxyUrl.protocol !== 'http:' && proxyUrl.protocol !== 'https:') return null;
  const target = new URL(targetUrl);
  const targetPort = Number(target.port) || 443;
  const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80);
  const proxyTransport = proxyUrl.protocol === 'https:' ? https : http;
  const auth = proxyUrl.username || proxyUrl.password
    ? 'Basic ' + Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64')
    : '';

  return new Promise((resolve, reject) => {
    let settled = false;
    let activeSocket = null;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(val);
    };
    const timer = setTimeout(() => {
      try { activeSocket?.destroy(); } catch {}
      done(reject, new Error('Request timeout'));
    }, timeoutMs);

    const connectReq = proxyTransport.request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${target.hostname}:${targetPort}`,
      headers: {
        Host: `${target.hostname}:${targetPort}`,
        ...(auth ? { 'Proxy-Authorization': auth } : {})
      }
    });
    connectReq.on('connect', (res, socket) => {
      activeSocket = socket;
      if (res.statusCode !== 200) {
        try { socket.destroy(); } catch {}
        return done(reject, new Error(`Proxy CONNECT HTTP ${res.statusCode}`));
      }
      const tlsSock = tls.connect({ socket, servername: target.hostname }, () => {
        const req = https.request({
          host: target.hostname,
          port: targetPort,
          path: target.pathname + target.search,
          method: 'GET',
          createConnection: () => tlsSock,
          headers: { 'cache-control': 'no-cache', 'user-agent': 'AntigravityX' }
        }, (resp) => {
          if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location && redirects < 3) {
            resp.resume();
            const nextUrl = new URL(resp.headers.location, target).toString();
            return done(resolve, fetchHttpsViaProxy(nextUrl, proxyRaw, timeoutMs, redirects + 1));
          }
          const chunks = [];
          resp.on('data', (c) => chunks.push(c));
          resp.on('end', () => {
            if (resp.statusCode < 200 || resp.statusCode >= 300) {
              return done(reject, new Error('HTTP ' + resp.statusCode));
            }
            done(resolve, Buffer.concat(chunks).toString('utf8'));
          });
        });
        req.on('error', (err) => done(reject, err));
        req.end();
      });
      tlsSock.on('error', (err) => done(reject, err));
    });
    connectReq.on('error', (err) => {
      err.isProxyConnectError = true;
      done(reject, err);
    });
    connectReq.end();
  });
}

async function fetchRaw(path) {
  const url = REPO_RAW_BASE + path;
  const proxyUrl = resolveHttpProxyUrl();
  if (proxyUrl) {
    try {
      const proxied = fetchHttpsViaProxy(url, proxyUrl, 8000);
      if (proxied) return await proxied;
    } catch (err) {
      // 仅在代理服务未启动（ECONNREFUSED）时回退直连，避免死代理阻断可直连环境
      if (err?.code !== 'ECONNREFUSED') throw err;
    }
  }
  const res = await fetch(url, {
    signal: AbortSignal.timeout(8000),
    headers: { 'cache-control': 'no-cache' }
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.text();
}

async function checkForUpdate() {
  const [manifestRaw, changelogRaw] = await Promise.all([
    fetchRaw('plugin.json'),
    fetchRaw('changelog.json').catch(() => null)
  ]);
  const manifest = JSON.parse(manifestRaw);
  const latest = typeof manifest.version === 'string' ? manifest.version.trim() : '';
  if (!/^\d+\.\d+\.\d+$/.test(latest)) throw new Error('Invalid version in plugin.json');
  let releaseNote = null;
  if (changelogRaw) {
    try { releaseNote = extractReleaseNote(JSON.parse(changelogRaw), latest); } catch {}
  }
  return {
    current: WIDGET_VERSION,
    latest,
    hasUpdate: compareVersions(WIDGET_VERSION, latest) < 0,
    releaseNote
  };
}

// 以本文件所在目录为安装目录（不依赖 cwd）；先全部下载校验再逐个原子替换，避免半成品
async function installUpdate(latest) {
  const [mainSrc, sidecarCfg, pluginCfg, changelogRaw] = await Promise.all([
    fetchRaw('sidecars/quota-bar/main.mjs'),
    fetchRaw('sidecars/quota-bar/sidecar.json'),
    fetchRaw('plugin.json'),
    fetchRaw('changelog.json').catch(() => null)
  ]);
  if (JSON.parse(pluginCfg).version !== latest) throw new Error('Manifest version mismatch');
  if (!mainSrc.includes('INJECTED_CLIENT_SCRIPT')) throw new Error('Unexpected main.mjs');
  const sidecarDir = SIDECAR_DIR;
  if (!existsSync(join(sidecarDir, 'main.mjs'))) throw new Error('Sidecar directory not found');
  const writes = [
    [join(sidecarDir, 'main.mjs'), mainSrc],
    [join(sidecarDir, 'sidecar.json'), sidecarCfg],
    ...(changelogRaw ? [[join(PLUGIN_DIR, 'changelog.json'), changelogRaw]] : []),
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
  'You are an expert software engineering prompt engineer.',
  'Rewrite the text inside <user_draft> into a clear, specific, well-structured, actionable prompt in the EXACT same language as <user_draft>.',
  'Context rules:',
  '- <project_context> and <conversation_context> may be provided as optional background.',
  '- ONLY incorporate details from those contexts when they are directly relevant to <user_draft> (for example, resolving ambiguous pronouns like "here", "this bug", "that button", or supplying exact file paths, symbol names, tech stack, or project rules mentioned/implied by the draft).',
  '- NEVER force unrelated project files, rules, or past topics into the prompt. If <user_draft> is a standalone question unrelated to the project or conversation, ignore the contexts.',
  'Rewrite rules:',
  '- Strictly preserve the user original intent, scope, technical terms, paths, code snippets, and constraints; do NOT expand scope or invent files/APIs not present in the context.',
  '- Turn vague or colloquial wording into concise, concrete, structured instructions proportional to task complexity.',
  '- Do NOT answer, execute, or explain the task. Do NOT add greetings, XML tags, or meta commentary.',
  '- Output ONLY the enhanced prompt text itself, without wrapping the entire output in a markdown code fence.'
].join('\n');

const ENHANCE_IGNORE_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', '.next', '.nuxt', 'target',
  'vendor', '__pycache__', '.venv', 'venv', '.idea', '.vscode', '.gradle',
  'coverage', 'bin', 'obj', '.cache', '.turbo'
]);

function truncateText(str, maxLen) {
  const s = String(str || '').trim();
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(0, maxLen - 1)).trimEnd() + '…';
}

function safeFileUrlToPath(uri) {
  try {
    if (!uri || typeof uri !== 'string') return '';
    if (uri.startsWith('file://')) return fileURLToPath(uri);
    return uri;
  } catch {
    return '';
  }
}

async function resolveSessionWorkspace(conversationId, projectId) {
  try {
    const data = await callLanguageServer('GetAllCascadeTrajectories', {}, 4000);
    const summaries = data?.trajectorySummaries;
    if (!summaries || typeof summaries !== 'object') return { workspaceDir: '', title: '' };

    const extractWorkspace = (entry) => {
      const candidates = [
        ...(Array.isArray(entry?.workspaces) ? entry.workspaces.map(w => w?.workspaceFolderAbsoluteUri) : []),
        ...(Array.isArray(entry?.trajectoryMetadata?.workspaces) ? entry.trajectoryMetadata.workspaces.map(w => w?.workspaceFolderAbsoluteUri) : []),
        ...(Array.isArray(entry?.trajectoryMetadata?.workspaceUris) ? entry.trajectoryMetadata.workspaceUris : [])
      ];
      for (const uri of candidates) {
        const p = safeFileUrlToPath(uri);
        if (p && existsSync(p)) return p;
      }
      return '';
    };

    if (conversationId && summaries[conversationId]) {
      const cur = summaries[conversationId];
      const title = String(cur?.annotations?.title || cur?.summary || '').trim();
      const workspaceDir = extractWorkspace(cur);
      if (workspaceDir || title) return { workspaceDir, title };
    }
    if (projectId) {
      const matched = Object.values(summaries)
        .filter(s => s?.trajectoryMetadata?.projectId === projectId)
        .sort((a, b) => String(b?.lastModifiedTime || '').localeCompare(String(a?.lastModifiedTime || '')));
      for (const entry of matched) {
        const workspaceDir = extractWorkspace(entry);
        if (workspaceDir) return { workspaceDir, title: '' };
      }
    }
  } catch {}
  return { workspaceDir: '', title: '' };
}

function extractDraftTokens(draft) {
  const tokens = new Set();
  for (const m of String(draft || '').matchAll(/[a-zA-Z0-9_.-]{3,}/g)) {
    tokens.add(m[0].toLowerCase());
  }
  return [...tokens].slice(0, 12);
}

function summarizeTechStack(workspaceDir) {
  const parts = [];
  const tryJson = (name) => {
    try { return JSON.parse(readFileSync(join(workspaceDir, name), 'utf8')); } catch { return null; }
  };
  const pkg = tryJson('package.json');
  if (pkg) {
    const deps = Object.keys({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }).slice(0, 18);
    const scripts = Object.keys(pkg.scripts || {}).slice(0, 10);
    parts.push(`Node/JS package "${pkg.name || basename(workspaceDir)}"` +
      (pkg.description ? ` (${truncateText(pkg.description, 100)})` : '') +
      (deps.length ? `; deps: ${deps.join(', ')}` : '') +
      (scripts.length ? `; scripts: ${scripts.join(', ')}` : ''));
  }
  const plugin = tryJson('plugin.json');
  if (plugin) {
    parts.push(`Antigravity plugin "${plugin.displayName || plugin.name || ''}" v${plugin.version || ''}` +
      (plugin.description ? ` (${truncateText(plugin.description, 120)})` : ''));
  }
  const textManifests = [
    ['pyproject.toml', 'Python (pyproject.toml)'],
    ['Cargo.toml', 'Rust (Cargo.toml)'],
    ['go.mod', 'Go (go.mod)'],
    ['pubspec.yaml', 'Flutter/Dart (pubspec.yaml)'],
    ['build.gradle.kts', 'Gradle Kotlin'],
    ['build.gradle', 'Gradle'],
    ['pom.xml', 'Maven/Java'],
    ['composer.json', 'PHP (composer.json)']
  ];
  for (const [file, label] of textManifests) {
    const abs = join(workspaceDir, file);
    if (!existsSync(abs)) continue;
    try {
      const head = readFileSync(abs, 'utf8').split(/\r?\n/).slice(0, 18).map(l => l.trim()).filter(Boolean).join(' | ');
      parts.push(`${label}: ${truncateText(head, 220)}`);
    } catch {
      parts.push(label);
    }
  }
  if (existsSync(join(workspaceDir, 'tsconfig.json'))) parts.push('TypeScript (tsconfig.json)');
  return parts.join('\n');
}

function collectProjectPaths(workspaceDir, draftTokens) {
  const files = [];
  const walk = (dir, depth) => {
    if (files.length >= 120) return;
    for (const ent of safeReaddir(dir)) {
      if (files.length >= 120) break;
      const name = ent.name;
      if (!name || ENHANCE_IGNORE_DIRS.has(name)) continue;
      if (name.startsWith('.') && !['.gitignore', '.env.example', '.cursorrules'].includes(name)) continue;
      const abs = join(dir, name);
      const rel = relative(workspaceDir, abs).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        files.push(rel + '/');
        if (depth < 2) walk(abs, depth + 1);
      } else {
        files.push(rel);
      }
    }
  };
  walk(workspaceDir, 0);
  if (draftTokens.length) {
    files.sort((a, b) => {
      const la = a.toLowerCase();
      const lb = b.toLowerCase();
      const sa = draftTokens.some(tk => la.includes(tk)) ? 0 : 1;
      const sb = draftTokens.some(tk => lb.includes(tk)) ? 0 : 1;
      return sa - sb;
    });
  }
  return files.slice(0, 45);
}

function buildProjectContext(workspaceDir, draft) {
  if (!workspaceDir || !existsSync(workspaceDir)) return '';
  const sections = [`Project: ${basename(workspaceDir)} (${workspaceDir.replace(/\\/g, '/')})`];
  const stack = summarizeTechStack(workspaceDir);
  if (stack) sections.push(`Tech Stack:\n${stack}`);

  const paths = collectProjectPaths(workspaceDir, extractDraftTokens(draft));
  if (paths.length) sections.push(`Key Paths:\n${paths.join(', ')}`);

  if (existsSync(join(workspaceDir, '.git'))) {
    try {
      const status = execFileSync('git', ['status', '--short'], {
        cwd: workspaceDir, encoding: 'utf8', timeout: 800, windowsHide: true
      }).split(/\r?\n/).map(s => s.trimEnd()).filter(Boolean).slice(0, 10);
      if (status.length) sections.push(`Modified in Git:\n${status.join('\n')}`);
    } catch {}
  }

  let rulesAdded = false;
  for (const doc of ['AGENTS.md', 'CLAUDE.md', '.cursorrules', '.github/copilot-instructions.md']) {
    const abs = join(workspaceDir, doc);
    if (!existsSync(abs)) continue;
    try {
      const text = readFileSync(abs, 'utf8').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
      if (text) {
        sections.push(`Project Guidelines (${doc}):\n${truncateText(text, 850)}`);
        rulesAdded = true;
        break;
      }
    } catch {}
  }
  if (!rulesAdded) {
    for (const readme of ['README_zh-CN.md', 'README.md']) {
      const abs = join(workspaceDir, readme);
      if (!existsSync(abs)) continue;
      try {
        const text = readFileSync(abs, 'utf8').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
        if (text) {
          sections.push(`Overview (${readme}):\n${truncateText(text, 450)}`);
          break;
        }
      } catch {}
    }
  }
  return truncateText(sections.join('\n\n'), 2300);
}

function readTailText(filePath, maxBytes = 512 * 1024) {
  const size = statSync(filePath).size;
  if (size <= maxBytes) return readFileSync(filePath, 'utf8');
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    readSync(fd, buf, 0, maxBytes, size - maxBytes);
    const text = buf.toString('utf8');
    const nl = text.indexOf('\n');
    return nl >= 0 ? text.slice(nl + 1) : text;
  } finally {
    closeSync(fd);
  }
}

function normalizePathForContext(rawPath, workspaceDir) {
  const clean = String(rawPath || '').trim().replace(/^file:\/\/\/?/i, '');
  if (!clean) return '';
  if (workspaceDir) {
    const normWs = workspaceDir.replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
    const normP = clean.replace(/\\/g, '/');
    if (normP.toLowerCase().startsWith(normWs + '/')) {
      return normP.slice(normWs.length + 1);
    }
  }
  return clean.replace(/\\/g, '/');
}

function buildConversationContext(conversationId, workspaceDir, sessionTitle) {
  const sections = [];
  if (sessionTitle) sections.push(`Session Title: ${truncateText(sessionTitle, 120)}`);
  if (!conversationId || !/^[a-zA-Z0-9_-]+$/.test(conversationId)) {
    return sections.join('\n');
  }
  const transcriptFile = join(homedir(), '.gemini', 'antigravity', 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(transcriptFile)) return sections.join('\n');

  let lines = [];
  try {
    lines = readTailText(transcriptFile, 512 * 1024).split(/\r?\n/).filter(Boolean);
  } catch {
    return sections.join('\n');
  }

  const turns = [];
  let currentTurn = null;
  const recentFiles = [];
  const seenFiles = new Set();
  const pushFile = (p) => {
    const norm = normalizePathForContext(p, workspaceDir);
    if (!norm || seenFiles.has(norm)) return;
    seenFiles.add(norm);
    recentFiles.push(norm);
  };

  for (const line of lines) {
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (obj.type === 'USER_INPUT' && typeof obj.content === 'string') {
      const m = obj.content.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
      const userText = (m ? m[1] : obj.content.split('<ADDITIONAL_METADATA>')[0]).trim();
      if (userText) {
        currentTurn = { user: truncateText(userText, 320), assistant: '', fallbackAssistant: '' };
        turns.push(currentTurn);
      }
    } else if (obj.type === 'PLANNER_RESPONSE') {
      const hasTools = Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0;
      if (hasTools) {
        for (const tc of obj.tool_calls) {
          const a = tc?.args;
          if (a?.Path) pushFile(a.Path);
          if (a?.TargetFile) pushFile(a.TargetFile);
          if (a?.AbsolutePath) pushFile(a.AbsolutePath);
        }
      }
      if (currentTurn && typeof obj.content === 'string' && obj.content.trim()) {
        // 清理长 file:/// 链接，保留简洁路径与结论文本
        const compact = obj.content.replace(/\[([^\]]+)\]\(file:\/\/\/[^)]+\)/g, '$1').trim();
        if (!hasTools) currentTurn.assistant = truncateText(compact, 420);
        else currentTurn.fallbackAssistant = truncateText(compact, 240);
      }
    }
  }

  const recentTurns = turns.slice(-4);
  if (recentFiles.length) {
    sections.push(`Recently Referenced Files: ${recentFiles.slice(-10).join(', ')}`);
  }
  const symbols = new Set();
  for (const turn of recentTurns) {
    const combined = `${turn.user}\n${turn.assistant || turn.fallbackAssistant}`;
    for (const m of combined.matchAll(/`([a-zA-Z_$][a-zA-Z0-9_$.-]{2,40})`/g)) {
      symbols.add(m[1]);
      if (symbols.size >= 16) break;
    }
  }
  if (symbols.size) {
    sections.push(`Recent Symbols/Identifiers: ${[...symbols].join(', ')}`);
  }
  if (recentTurns.length) {
    const formatted = recentTurns.map((t, idx) => {
      const reply = t.assistant || t.fallbackAssistant;
      return `Turn ${idx + 1}:\nUser: ${t.user}` + (reply ? `\nAssistant: ${reply}` : '');
    }).join('\n\n');
    sections.push(`Recent Conversation:\n${formatted}`);
  }
  return truncateText(sections.join('\n\n'), 2400);
}

function buildEnhanceUserPrompt(draft, projectCtx, convCtx) {
  const blocks = [];
  if (projectCtx) blocks.push(`<project_context>\n${projectCtx}\n</project_context>`);
  if (convCtx) blocks.push(`<conversation_context>\n${convCtx}\n</conversation_context>`);
  blocks.push(`<user_draft>\n${draft}\n</user_draft>`);
  return blocks.join('\n\n');
}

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
  const REPO_HOME_URL = ${JSON.stringify(REPO_URL)};
  const INITIAL_RELEASE_NOTE = ${JSON.stringify(LOCAL_RELEASE_NOTE)};
  const cmpVersion = (a, b) => {
    const pa = String(a || '').split('.').map((n) => parseInt(n, 10) || 0);
    const pb = String(b || '').split('.').map((n) => parseInt(n, 10) || 0);
    for (let i = 0; i < 3; i += 1) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d) return d;
    }
    return 0;
  };
  const previous = window.__antigravityXState;
  // 页面里记录的最新版本比本脚本新：说明这是历史版本残留的常驻脚本，直接退出，
  // 否则每更新一次版本就会多一份旧脚本在新文档里抢着挂载旧界面。
  try {
    const newest = localStorage.getItem('antigravity-x-boot-version') || '';
    if (newest && cmpVersion(VERSION, newest) < 0) return true;
  } catch {}
  // 同版本或页面里已经是更新的版本：直接退出，避免旧脚本把新界面"降级"回去
  if (previous && typeof previous.version === 'string' && cmpVersion(previous.version, VERSION) >= 0) {
    return true;
  }
  if (typeof window.__antigravityXCleanup === 'function') {
    try { window.__antigravityXCleanup(); } catch {}
  }
  if (typeof window.__geminiQuotaCleanup === 'function') {
    try { window.__geminiQuotaCleanup(); } catch {}
    delete window.__geminiQuotaCleanup;
  }
  // 旧版本留下的卡片节点要整块销毁：它的监听器属于旧逻辑，留着会和新逻辑打架
  if (previous && previous.version !== VERSION) {
    document.getElementById('antigravity-x-card')?.remove();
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
  const ENHANCE_UNDO_ID = 'antigravity-x-enhance-undo';
  const SKILL_BAR_ID = 'antigravity-x-skill-bar';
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
      masterDesc: '所有增强模块已就绪，选择下方分类快速定制。',
      masterDescOff: '总开关已关闭，所有功能与标签页已隐藏。',
      tabQuota: '额度卡片',
      tabComposer: '输入框',
      tabGeneral: '通用',
      langLabel: '界面语言',
      langDesc: '切换额度卡片与设置面板的显示语言。',
      langAuto: '跟随系统',
      langZh: '简体中文',
      langEn: 'English',
      quotaLabel: '显示模型额度',
      quotaDesc: '在左下角设置按钮上方显示模型 5 小时与本周剩余额度。',
      quotaScopeLabel: '额度显示范围',
      quotaScopeDesc: '选择仅显示 Gemini 或同时显示 Claude / GPT 额度。',
      claudeScopeLabel: 'Claude 显示方式',
      claudeScopeDesc: '选择同时显示 Claude / GPT，或仅显示 Gemini（可悬停查看）。',
      modeGemini: '只显示 Gemini',
      modeAll: '显示全部',
      hoverThirdParty: '鼠标悬停时显示 Claude 和 GPT 额度',
      panelStyleLabel: '面板样式',
      panelStyleDesc: 'Tab 切换用标签分别查看 Gemini 与 Claude；同时显示沿用旧版布局。',
      panelStyleTab: 'Tab 切换',
      panelStyleClassic: '同时显示',
      cardThemeLabel: '卡片背景',
      cardThemeDesc: '选择额度卡片的背景风格，切换即时生效。',
      cardThemePlain: '素光',
      cardThemeAurora: '极光',
      cardThemeNeon: '霓虹夜色',
      cardThemeGlass: '极光玻璃',
      cardThemeCoral: '暖阳珊瑚',
      cardThemeGrid: '科技点阵',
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
      openGithub: 'GitHub',
      releaseNotesTitle: '最新版本更新说明',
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
      enhanceReAction: '重新增强当前内容',
      enhanceLoading: '模型优化中…（点击取消）',
      enhanceCancelled: '已取消优化',
      enhanceStale: '输入框已改动，未覆盖内容',
      enhanceUndo: '还原原文',
      enhanceRestored: '已还原原文',
      enhanceEmpty: '先在输入框写点内容',
      enhanceDone: '已结合上下文增强，点击 ↺ 还原',
      enhanceFailed: '写入输入框失败，请重试',
      enhanceModelFailed: '模型优化失败，请重试',
      skillBarLabel: '输入框 Skill 开关',
      skillBarDesc: '在聊天输入框下方显示 skill 开关，随时启停 PonyTail 这类会改变写码风格的规则。',
      skillListLabel: '已添加的开关',
      skillListDesc: '这些会显示在输入框下方；点「添加」扫描并选择要加入的 skill。',
      skillAdd: '+ 添加',
      skillClosePicker: '收起',
      skillRemove: '移除',
      skillScanning: '扫描中…',
      skillPickerEmpty: '没有可添加的 skill',
      skillKindPlugin: '插件',
      skillKindSkill: '技能',
      skillOn: '已启用',
      skillOff: '已关闭',
      skillEmpty: '还没有添加任何 skill',
      skillHint: '启停通过搬移 skill 目录实现，立即对新会话生效；已经开始的对话可能仍带着旧规则。',
      skillPending: '切换中…',
      skillFailed: '切换失败，请重试'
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
      masterDesc: 'All enhancement modules are active. Pick a category below to customize.',
      masterDescOff: 'Master switch is off. All features and tabs are hidden.',
      tabQuota: 'Quota',
      tabComposer: 'Composer',
      tabGeneral: 'General',
      langLabel: 'Language',
      langDesc: 'Choose display language for the quota card and settings panel.',
      langAuto: 'System',
      langZh: '简体中文',
      langEn: 'English',
      quotaLabel: 'Show Model Quota',
      quotaDesc: 'Display 5-hour and weekly remaining quota above the bottom-left settings button.',
      quotaScopeLabel: 'Quota Scope',
      quotaScopeDesc: 'Show Gemini only, or include Claude / GPT quotas.',
      claudeScopeLabel: 'Claude Display',
      claudeScopeDesc: 'Show Claude / GPT alongside Gemini, or Gemini only (with optional hover).',
      modeGemini: 'Gemini Only',
      modeAll: 'Show All',
      hoverThirdParty: 'Show Claude & GPT on hover',
      panelStyleLabel: 'Panel Style',
      panelStyleDesc: 'Tab Switch shows Gemini and Claude on separate tabs; Show All keeps the classic layout.',
      panelStyleTab: 'Tab Switch',
      panelStyleClassic: 'Show All',
      cardThemeLabel: 'Card Background',
      cardThemeDesc: 'Choose the quota card surface style. Changes apply instantly.',
      cardThemePlain: 'Soft Glow',
      cardThemeAurora: 'Aurora',
      cardThemeNeon: 'Neon Night',
      cardThemeGlass: 'Aurora Glass',
      cardThemeCoral: 'Warm Coral',
      cardThemeGrid: 'Tech Grid',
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
      openGithub: 'GitHub',
      releaseNotesTitle: 'Latest Release Notes',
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
      enhanceReAction: 'Re-enhance edited prompt',
      enhanceLoading: 'Enhancing… (click to cancel)',
      enhanceCancelled: 'Enhancement cancelled',
      enhanceStale: 'Composer edited; skipped overwrite',
      enhanceUndo: 'Restore original',
      enhanceRestored: 'Restored original prompt',
      enhanceEmpty: 'Type something in the composer first',
      enhanceDone: 'Enhanced with context. Click ↺ to restore',
      enhanceFailed: 'Could not update the composer, please retry',
      enhanceModelFailed: 'Model enhancement failed, please retry',
      skillBarLabel: 'Composer skill switches',
      skillBarDesc: 'Show skill toggles under the chat composer to switch rules like PonyTail on or off anytime.',
      skillListLabel: 'Added switches',
      skillListDesc: 'These appear under the composer. Hit Add to scan and pick a skill.',
      skillAdd: '+ Add',
      skillClosePicker: 'Hide',
      skillRemove: 'Remove',
      skillScanning: 'Scanning…',
      skillPickerEmpty: 'Nothing left to add',
      skillKindPlugin: 'Plugin',
      skillKindSkill: 'Skill',
      skillOn: 'On',
      skillOff: 'Off',
      skillEmpty: 'No skill added yet',
      skillHint: 'Toggling moves the skill folder, effective for new sessions; a running conversation may keep the old rules.',
      skillPending: 'Switching…',
      skillFailed: 'Switch failed, please retry'
    }
  };

  const PALETTES = [
    { id: 'stellar', labelKey: 'paletteStellar', colors: ['#3b82f6', '#06b6d4', '#10b981', '#f59e0b', '#ec4899'] },
    { id: 'glacier', labelKey: 'paletteGlacier', colors: ['#38bdf8', '#0ea5e9', '#67e8f9', '#818cf8'] },
    { id: 'sunset', labelKey: 'paletteSunset', colors: ['#fb923c', '#f43f5e', '#d946ef', '#8b5cf6'] },
    { id: 'cyber', labelKey: 'paletteCyber', colors: ['#00f5d4', '#00bbf9', '#9b5de5', '#f15bb5'] }
  ];

  // 卡片背景主题：与 design/quota-panel-bg-concepts.html 的 1~6 号方案一一对应。
  // 每个主题只是一组 CSS 变量（见样式表里的 [data-theme="..."] 规则），切换时无需重建 DOM。
  const CARD_THEMES = [
    { id: 'plain', labelKey: 'cardThemePlain', preview: 'linear-gradient(150deg,#f3f5fa,#e5e9f1)' },
    { id: 'aurora', labelKey: 'cardThemeAurora', preview: 'linear-gradient(135deg,#dfe2ff,#dff3ef)' },
    { id: 'neon', labelKey: 'cardThemeNeon', preview: 'linear-gradient(150deg,#232744,#15182c)' },
    { id: 'glass', labelKey: 'cardThemeGlass', preview: 'linear-gradient(135deg,rgba(150,150,255,.9),rgba(150,225,205,.9))' },
    { id: 'coral', labelKey: 'cardThemeCoral', preview: 'linear-gradient(146deg,#fff0e6,#ffd9cc)' },
    { id: 'grid', labelKey: 'cardThemeGrid', preview: 'radial-gradient(circle,#8fa2c4 1px,transparent 1.2px) 0 0/6px 6px,linear-gradient(135deg,#f7f9fd,#e7edf7)' }
  ];

  const DEFAULT_SETTINGS = {
    masterEnabled: true,
    language: 'auto', // 'auto' | 'zh' | 'en'
    showQuota: true,
    quotaMode: 'all', // 'gemini' | 'all'
    hoverShowThirdParty: true,
    cardTheme: 'plain', // 见 CARD_THEMES
    panelStyle: 'tab', // 'tab'（新：Gemini/Claude 分段切换）| 'classic'（旧：同时显示）
    beamEnabled: true,
    beamSpeed: 1.0,
    beamPalette: 'stellar',
    autoCheckUpdate: true,
    enhancePrompt: true,
    enhanceModel: 'auto',
    skillBarEnabled: true,
    composerSkills: ['ponytail']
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
      cardTheme: CARD_THEMES.some(th => th.id === source.cardTheme) ? source.cardTheme : 'plain',
      panelStyle: source.panelStyle === 'classic' ? 'classic' : 'tab',
      beamEnabled: source.beamEnabled !== false,
      beamSpeed: typeof source.beamSpeed === 'number' && Number.isFinite(source.beamSpeed)
        ? Math.max(0.3, Math.min(2.5, Math.round(source.beamSpeed * 10) / 10))
        : 1.0,
      beamPalette: PALETTES.some(p => p.id === source.beamPalette) ? source.beamPalette : 'stellar',
      autoCheckUpdate: source.autoCheckUpdate !== false,
      // 缺省即开启：老配置文件里没有这个键时也应显示按钮
      enhancePrompt: source.enhancePrompt !== false,
      enhanceModel: typeof source.enhanceModel === 'string' && source.enhanceModel.trim() ? source.enhanceModel.trim() : 'auto',
      skillBarEnabled: source.skillBarEnabled !== false,
      // 空数组是合法值（用户把显示项全删了），只有"压根没这个键"才回落到默认
      composerSkills: Array.isArray(source.composerSkills)
        ? [...new Set(source.composerSkills
          .filter(n => typeof n === 'string' && n.trim())
          .map(n => n.trim()))]
        : [...DEFAULT_SETTINGS.composerSkills]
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
      /* 主题变量：默认值沿用宿主变量，[data-theme] 规则会整体覆盖 */
      --agx-surface: var(--card, rgba(128, 128, 128, 0.06));
      --agx-edge: var(--border, rgba(128, 128, 128, 0.22));
      --agx-shadow: 0 1px 2px rgba(0, 0, 0, 0.05);
      --agx-ink: var(--foreground, inherit);
      --agx-ink-2: var(--muted-foreground, rgba(140, 140, 140, 0.9));
      --agx-divider: var(--border, rgba(128, 128, 128, 0.2));
      --agx-track-bg: color-mix(in srgb, var(--foreground, #000) 9%, transparent);
      --agx-track-shadow: none;
      --agx-fill-shadow: none;
      --agx-radius: 9px;
      --agx-pct-ok: #16a34a; --agx-pct-warn: #d97706; --agx-pct-bad: #dc2626;
      --agx-pct-muted: var(--muted-foreground, #8a8a8a);
      --agx-fill-ok: linear-gradient(90deg, #4ade80, #22c55e 55%, #16a34a);
      --agx-fill-warn: linear-gradient(90deg, #fcd34d, #f59e0b 55%, #d97706);
      --agx-fill-bad: linear-gradient(90deg, #fb7185, #ef4444 55%, #dc2626);
      --agx-fill-muted: linear-gradient(90deg, rgba(140,140,140,.6), rgba(140,140,140,.35));
      /* Tab 分段控件：轨道/指示器阴影直接复用主题已有的凹槽/凸起变量，自动适配每套主题 */
      --agx-ink-3: var(--muted-foreground, rgba(140,140,140,.7));
      --agx-tabs-bg: var(--agx-track-bg);
      --agx-tabs-shadow: var(--agx-track-shadow);
      --agx-ind-bg: linear-gradient(145deg, #fcfdff, #e8ecf4);
      --agx-ind-shadow: var(--agx-fill-shadow);

      box-sizing: border-box;
      flex-shrink: 0;
      width: 100%;
      padding: 8px 10px;
      margin: 0 0 6px 0;
      border-radius: var(--agx-radius);
      border: 1px solid var(--agx-edge);
      background: var(--agx-surface);
      color: var(--agx-ink);
      font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
      font-size: 11px;
      line-height: 1.35;
      box-shadow: var(--agx-shadow);
      transition: color 260ms ease, box-shadow 260ms ease, border-color 260ms ease;
      cursor: pointer;
      user-select: none;
    }
    /* ---- 六套背景主题（与设置页选项卡一一对应） ---- */
    #\${WIDGET_ID}[data-theme] { --agx-radius: 16px; padding: 10px 11px; }
    #\${WIDGET_ID}[data-theme="plain"] {
      --agx-surface: linear-gradient(150deg, #f3f5fa, #e5e9f1);
      --agx-edge: rgba(24,30,48,.07);
      --agx-shadow: 10px 10px 22px rgba(24,30,48,.18), -10px -10px 22px rgba(255,255,255,.95), inset 0 1px 0 rgba(255,255,255,.9);
      --agx-ink: #3d4453; --agx-ink-2: #5b6270;
      --agx-divider: rgba(120,130,150,.28);
      --agx-track-bg: #e2e7ef;
      --agx-track-shadow: inset 2.5px 2.5px 5px rgba(24,30,48,.2), inset -1.5px -1.5px 3px rgba(255,255,255,.95);
      --agx-fill-shadow: inset 0 1px 0 rgba(255,255,255,.5), 1.5px 1.5px 5px rgba(24,30,48,.22);
    }
    #\${WIDGET_ID}[data-theme="aurora"] {
      --agx-surface:
        radial-gradient(130% 92% at 6% -6%, rgba(139,146,255,.22), rgba(139,146,255,0) 56%),
        radial-gradient(120% 84% at 104% 106%, rgba(45,212,191,.19), rgba(45,212,191,0) 60%),
        linear-gradient(150deg, #f5f7fc, #e4e8f1);
      --agx-edge: rgba(24,30,48,.06);
      --agx-shadow: 10px 10px 24px rgba(28,34,54,.19), -10px -10px 24px rgba(255,255,255,.97), inset 0 1px 0 rgba(255,255,255,.9);
      --agx-ink: #3d4453; --agx-ink-2: #5b6270;
      --agx-divider: rgba(120,130,160,.26);
      --agx-track-bg: #e0e6f0;
      --agx-track-shadow: inset 2.5px 2.5px 5px rgba(34,42,72,.2), inset -1.5px -1.5px 3px rgba(255,255,255,.92);
      --agx-fill-shadow: inset 0 1px 0 rgba(255,255,255,.5), 1.5px 1.5px 5px rgba(24,30,48,.2);
    }
    #\${WIDGET_ID}[data-theme="neon"] {
      --agx-surface:
        radial-gradient(115% 85% at 2% -4%, rgba(124,92,255,.5), rgba(124,92,255,0) 58%),
        radial-gradient(110% 80% at 104% 104%, rgba(34,211,238,.32), rgba(34,211,238,0) 62%),
        linear-gradient(150deg, #232744, #15182c);
      --agx-edge: rgba(158,168,255,.2);
      --agx-shadow: 0 0 0 1px rgba(158,168,255,.2), 10px 10px 26px rgba(6,8,22,.62), -5px -5px 18px rgba(255,255,255,.05), inset 0 1px 0 rgba(255,255,255,.16);
      --agx-ink: #f0f3ff; --agx-ink-2: #a8b2d2;
      --agx-divider: rgba(180,190,220,.2);
      --agx-track-bg: rgba(255,255,255,.08);
      --agx-track-shadow: inset 2px 2px 4px rgba(0,0,0,.5), inset -1px -1px 2px rgba(255,255,255,.1);
      --agx-fill-shadow: 0 0 10px rgba(74,222,128,.35), inset 0 1px 0 rgba(255,255,255,.45);
      --agx-pct-ok: #4ade80; --agx-pct-warn: #fbbf24; --agx-pct-bad: #fb7185;
      --agx-pct-muted: #a8b2d2;
    }
    #\${WIDGET_ID}[data-theme="glass"] {
      --agx-surface:
        radial-gradient(82% 118% at 14% 20%, rgba(99,102,241,.34), rgba(99,102,241,0) 74%),
        radial-gradient(88% 124% at 86% 78%, rgba(16,185,129,.28), rgba(16,185,129,0) 74%),
        linear-gradient(158deg, rgba(255,255,255,.9), rgba(255,255,255,.58));
      --agx-edge: rgba(255,255,255,.94);
      --agx-shadow: 0 16px 32px -18px rgba(38,55,110,.5), 0 2px 6px rgba(38,55,110,.06), inset 0 1px 0 rgba(255,255,255,.95);
      --agx-ink: #2a3350; --agx-ink-2: #5b6478;
      --agx-divider: rgba(90,110,160,.25);
      --agx-track-bg: rgba(255,255,255,.62);
      --agx-track-shadow: inset 0 1px 3px rgba(38,55,110,.16), inset 0 -1px 0 rgba(255,255,255,.9);
      --agx-fill-shadow: 0 3px 10px -2px rgba(16,163,74,.5), inset 0 1px 0 rgba(255,255,255,.5);
      backdrop-filter: blur(14px) saturate(1.4);
    }
    #\${WIDGET_ID}[data-theme="coral"] {
      --agx-surface: linear-gradient(146deg, #fffaf7 0%, #ffeade 36%, #ffd9cc 68%, #fff3ea 100%);
      --agx-edge: rgba(190,130,110,.18);
      --agx-shadow: 10px 10px 22px rgba(112,60,40,.17), -10px -10px 22px rgba(255,255,255,.97), inset 0 1px 0 #fff;
      --agx-ink: #6a4439; --agx-ink-2: #8b6559;
      --agx-divider: rgba(150,95,75,.22);
      --agx-track-bg: #f4ded5;
      --agx-track-shadow: inset 2.5px 2.5px 5px rgba(130,72,50,.18), inset -1.5px -1.5px 3px rgba(255,255,255,.95);
      --agx-pct-ok: #12885c; --agx-pct-warn: #b45f0a; --agx-pct-bad: #cf4040;
      --agx-fill-shadow: inset 0 1px 0 rgba(255,255,255,.5), 1.5px 1.5px 5px rgba(112,60,40,.18);
    }
    #\${WIDGET_ID}[data-theme="grid"] {
      --agx-surface:
        radial-gradient(120% 82% at 100% 0%, rgba(34,211,238,.17), rgba(34,211,238,0) 54%),
        radial-gradient(circle at center, rgba(80,104,152,.18) 1px, rgba(80,104,152,0) 1.25px) 0 0 / 9px 9px,
        linear-gradient(150deg, #f7f9fd, #e7edf7);
      --agx-edge: rgba(120,140,190,.22);
      --agx-shadow: 9px 9px 20px rgba(24,38,60,.16), -9px -9px 20px rgba(255,255,255,.98), inset 0 1px 0 #fff;
      --agx-ink: #3d4453; --agx-ink-2: #5b6270;
      --agx-divider: rgba(110,130,170,.24);
      --agx-track-bg: #e0e9f3;
      --agx-track-shadow: inset 2px 2px 4px rgba(24,46,72,.19), inset -1px -1px 2px rgba(255,255,255,.95);
      --agx-fill-shadow: inset 0 1px 0 rgba(255,255,255,.5), 1.5px 1.5px 5px rgba(24,38,60,.18);
    }

    /* ---- 深色模式：每套主题保留材质特征，底色转深、文字转亮 ---- */
    /* 素光 → 深灰磨砂，双向投影改为深色明暗 */
    #\${WIDGET_ID}[data-scheme="dark"][data-theme="plain"] {
      --agx-surface: linear-gradient(150deg, #292e3b, #20242f);
      --agx-edge: rgba(255,255,255,.07);
      --agx-shadow: 8px 8px 20px rgba(0,0,0,.5), -8px -8px 20px rgba(255,255,255,.045), inset 0 1px 0 rgba(255,255,255,.08);
      --agx-ink: #e8ebf2; --agx-ink-2: #a7b0c2;
      --agx-divider: rgba(255,255,255,.14);
      --agx-track-bg: #353b4a;
      --agx-track-shadow: inset 2px 2px 5px rgba(0,0,0,.45), inset -1px -1px 3px rgba(255,255,255,.06);
      --agx-fill-shadow: inset 0 1px 0 rgba(255,255,255,.25), 1px 1px 4px rgba(0,0,0,.4);
      --agx-pct-ok: #4ade80; --agx-pct-warn: #fbbf24; --agx-pct-bad: #fb7185;
      --agx-pct-muted: #a7b0c2;
    }
    /* 极光 → 深色底上的紫/青光晕更明显 */
    #\${WIDGET_ID}[data-scheme="dark"][data-theme="aurora"] {
      --agx-surface:
        radial-gradient(130% 92% at 6% -6%, rgba(129,140,248,.3), rgba(129,140,248,0) 58%),
        radial-gradient(120% 84% at 104% 106%, rgba(45,212,191,.24), rgba(45,212,191,0) 62%),
        linear-gradient(150deg, #22263a, #1a1e2c);
      --agx-edge: rgba(255,255,255,.07);
      --agx-shadow: 8px 8px 22px rgba(0,0,0,.5), -8px -8px 22px rgba(255,255,255,.045), inset 0 1px 0 rgba(255,255,255,.08);
      --agx-ink: #e8ebf4; --agx-ink-2: #a7b0c4;
      --agx-divider: rgba(160,170,220,.2);
      --agx-track-bg: #343a4d;
      --agx-track-shadow: inset 2px 2px 5px rgba(0,0,0,.45), inset -1px -1px 3px rgba(255,255,255,.06);
      --agx-fill-shadow: inset 0 1px 0 rgba(255,255,255,.25), 1px 1px 4px rgba(0,0,0,.35);
      --agx-pct-ok: #4ade80; --agx-pct-warn: #fbbf24; --agx-pct-bad: #fb7185;
      --agx-pct-muted: #a7b0c4;
    }
    /* 霓虹夜色 → 本就是深色，深色侧栏下收掉亮白阴影，光晕更融 */
    #\${WIDGET_ID}[data-scheme="dark"][data-theme="neon"] {
      --agx-surface:
        radial-gradient(115% 85% at 2% -4%, rgba(124,92,255,.42), rgba(124,92,255,0) 58%),
        radial-gradient(110% 80% at 104% 104%, rgba(34,211,238,.28), rgba(34,211,238,0) 62%),
        linear-gradient(150deg, #20243e, #141727);
      --agx-edge: rgba(158,168,255,.18);
      --agx-shadow: 0 0 0 1px rgba(158,168,255,.16), 8px 8px 24px rgba(0,0,0,.6), inset 0 1px 0 rgba(255,255,255,.12);
      --agx-track-bg: rgba(255,255,255,.07);
      --agx-track-shadow: inset 2px 2px 4px rgba(0,0,0,.55), inset -1px -1px 2px rgba(255,255,255,.07);
    }
    /* 极光玻璃 → 半透明深色玻璃 */
    #\${WIDGET_ID}[data-scheme="dark"][data-theme="glass"] {
      --agx-surface:
        radial-gradient(82% 118% at 14% 20%, rgba(99,102,241,.32), rgba(99,102,241,0) 74%),
        radial-gradient(88% 124% at 86% 78%, rgba(16,185,129,.26), rgba(16,185,129,0) 74%),
        linear-gradient(158deg, rgba(48,53,72,.82), rgba(30,34,48,.68));
      --agx-edge: rgba(255,255,255,.12);
      --agx-shadow: 0 16px 32px -18px rgba(0,0,0,.7), 0 2px 6px rgba(0,0,0,.3), inset 0 1px 0 rgba(255,255,255,.12);
      --agx-ink: #eef1f8; --agx-ink-2: #aeb6cc;
      --agx-divider: rgba(160,175,220,.2);
      --agx-track-bg: rgba(255,255,255,.1);
      --agx-track-shadow: inset 0 1px 3px rgba(0,0,0,.4), inset 0 -1px 0 rgba(255,255,255,.08);
      --agx-fill-shadow: 0 3px 10px -2px rgba(0,0,0,.5), inset 0 1px 0 rgba(255,255,255,.25);
      --agx-pct-ok: #4ade80; --agx-pct-warn: #fbbf24; --agx-pct-bad: #fb7185;
      --agx-pct-muted: #aeb6cc;
    }
    /* 暖阳珊瑚 → 深暖棕底，保留温度感 */
    #\${WIDGET_ID}[data-scheme="dark"][data-theme="coral"] {
      --agx-surface: linear-gradient(146deg, #352924 0%, #3d2d28 36%, #332622 68%, #2c221f 100%);
      --agx-edge: rgba(230,180,160,.12);
      --agx-shadow: 8px 8px 20px rgba(0,0,0,.48), -8px -8px 20px rgba(255,235,220,.035), inset 0 1px 0 rgba(255,235,220,.1);
      --agx-ink: #f4e6dc; --agx-ink-2: #c9a99a;
      --agx-divider: rgba(230,180,160,.18);
      --agx-track-bg: #4a3730;
      --agx-track-shadow: inset 2px 2px 5px rgba(0,0,0,.4), inset -1px -1px 3px rgba(255,220,200,.06);
      --agx-fill-shadow: inset 0 1px 0 rgba(255,235,220,.22), 1px 1px 4px rgba(0,0,0,.35);
      --agx-pct-ok: #4ade80; --agx-pct-warn: #fbbf24; --agx-pct-bad: #fb7185;
      --agx-pct-muted: #c9a99a;
    }
    /* 科技点阵 → 深色仪表盘 */
    #\${WIDGET_ID}[data-scheme="dark"][data-theme="grid"] {
      --agx-surface:
        radial-gradient(120% 82% at 100% 0%, rgba(34,211,238,.16), rgba(34,211,238,0) 54%),
        radial-gradient(circle at center, rgba(140,165,215,.18) 1px, rgba(140,165,215,0) 1.25px) 0 0 / 9px 9px,
        linear-gradient(150deg, #242a38, #1b202c);
      --agx-edge: rgba(140,165,215,.16);
      --agx-shadow: 8px 8px 18px rgba(0,0,0,.45), -8px -8px 18px rgba(255,255,255,.035), inset 0 1px 0 rgba(255,255,255,.08);
      --agx-ink: #e6ecf5; --agx-ink-2: #a3aec4;
      --agx-divider: rgba(130,155,200,.2);
      --agx-track-bg: #343b4b;
      --agx-track-shadow: inset 2px 2px 4px rgba(0,0,0,.4), inset -1px -1px 2px rgba(255,255,255,.06);
      --agx-fill-shadow: inset 0 1px 0 rgba(255,255,255,.22), 1px 1px 4px rgba(0,0,0,.35);
      --agx-pct-ok: #4ade80; --agx-pct-warn: #fbbf24; --agx-pct-bad: #fb7185;
      --agx-pct-muted: #a3aec4;
    }
    /* 悬停不改底色：卡片常驻左下角，鼠标划过时保持稳定外观 */
    #\${WIDGET_ID}[data-compact="true"] { padding: 6px 4px; text-align: center; }
    #\${WIDGET_ID} .gq-header {
      display: flex; align-items: center; justify-content: space-between; gap: 4px;
      margin-bottom: 6px; font-size: 10px; font-weight: 600; letter-spacing: 0.03em;
      color: var(--agx-ink, var(--foreground, inherit)); opacity: 0.72;
    }
    #\${WIDGET_ID} .gq-brand,
    #\${WIDGET_ID} .gq-header > span:first-child {
      white-space: nowrap; min-width: 0; overflow: hidden; text-overflow: ellipsis;
    }
    #\${WIDGET_ID} .gq-header-right { display: flex; align-items: center; gap: 5px; flex-shrink: 0; }
    #\${WIDGET_ID} .gq-tabs + .gq-icon-btn { margin-left: 5px; }
    #\${WIDGET_ID} .gq-icon-btn {
      display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
      width: 22px; height: 22px; padding: 0; border: none; border-radius: 4px;
      background: transparent; color: inherit; cursor: pointer; opacity: 0.75; font-size: 18px; line-height: 1;
    }
    #\${WIDGET_ID} .gq-icon-btn:hover { opacity: 1; }
    /* 设置弹窗关闭后焦点会还原到齿轮按钮，宿主的全局 :focus-visible 会给它一圈浅蓝描边；
       这里去掉描边，只保留"不透明度拉满"作为键盘聚焦提示。 */
    #\${WIDGET_ID} .gq-icon-btn:focus,
    #\${WIDGET_ID} .gq-icon-btn:focus-visible { outline: none; opacity: 1; }
    #\${WIDGET_ID}[data-compact="true"] .gq-header,
    #\${WIDGET_ID}[data-compact="true"] .gq-group-title,
    #\${WIDGET_ID}[data-compact="true"] .gq-reset { display: none; }
    #\${WIDGET_ID} .gq-group + .gq-group {
      margin-top: 7px; padding-top: 6px;
      border-top: 1px dashed var(--agx-divider, var(--border, rgba(128, 128, 128, 0.2)));
    }
    /* 悬停展开的第三方额度：用 grid 行高 0fr → 1fr 过渡（可精确过渡到内容高度）。
       收起时内容随行高一起收缩并渐隐，动画结束才彻底不可见，
       不再是鼠标一挪开就整块消失。 */
    #\${WIDGET_ID} .gq-group.gq-hover-group {
      display: grid;
      grid-template-rows: 0fr;
      opacity: 0;
      margin-top: 0;
      padding-top: 0;
      border-top-width: 0;
      transition:
        grid-template-rows 260ms cubic-bezier(0.4, 0, 0.2, 1),
        opacity 180ms ease 80ms,
        margin-top 260ms cubic-bezier(0.4, 0, 0.2, 1),
        padding-top 260ms cubic-bezier(0.4, 0, 0.2, 1),
        border-top-width 260ms cubic-bezier(0.4, 0, 0.2, 1);
    }
    #\${WIDGET_ID} .gq-group.gq-hover-group > .gq-hover-inner { overflow: hidden; min-height: 0; }
    #\${WIDGET_ID}[data-hover="true"] .gq-group.gq-hover-group {
      grid-template-rows: 1fr;
      opacity: 1;
      margin-top: 7px;
      padding-top: 6px;
      border-top-width: 1px;
      transition:
        grid-template-rows 200ms cubic-bezier(0.4, 0, 0.2, 1),
        opacity 160ms ease,
        margin-top 200ms cubic-bezier(0.4, 0, 0.2, 1),
        padding-top 200ms cubic-bezier(0.4, 0, 0.2, 1),
        border-top-width 200ms cubic-bezier(0.4, 0, 0.2, 1);
    }
    #\${WIDGET_ID} .gq-group-title {
      font-size: 10px; font-weight: 600; color: var(--agx-ink, var(--foreground, inherit)); opacity: 1; margin-bottom: 3px;
    }
    #\${WIDGET_ID} .gq-row { display: flex; flex-direction: column; gap: 2px; }
    #\${WIDGET_ID} .gq-row + .gq-row { margin-top: 4px; }
    #\${WIDGET_ID} .gq-meta { display: flex; align-items: baseline; justify-content: space-between; gap: 6px; white-space: nowrap; }
    #\${WIDGET_ID}[data-compact="true"] .gq-meta { flex-direction: column; align-items: center; gap: 1px; }
    #\${WIDGET_ID} .gq-label { font-weight: 500; color: var(--agx-ink-2, var(--foreground, inherit)); opacity: 0.92; }
    #\${WIDGET_ID} .gq-right { display: flex; align-items: baseline; gap: 5px; font-variant-numeric: tabular-nums; }
    #\${WIDGET_ID} .gq-reset { font-size: 10px; color: var(--agx-ink-2, var(--foreground, inherit)); opacity: 0.7; }
    #\${WIDGET_ID} .gq-pct { font-weight: 700; letter-spacing: -0.01em; }
    #\${WIDGET_ID} .gq-track {
      width: 100%; height: 5px; border-radius: 999px;
      background: var(--agx-track-bg, color-mix(in srgb, var(--foreground, #000) 9%, transparent));
      box-shadow: var(--agx-track-shadow, none);
      overflow: hidden;
    }
    #\${WIDGET_ID}[data-compact="true"] .gq-track { height: 3px; }
    #\${WIDGET_ID} .gq-fill {
      height: 100%; border-radius: 999px;
      box-shadow: var(--agx-fill-shadow, none);
      transition: width 300ms ease;
    }
    #\${WIDGET_ID} .gq-status { font-size: 10px; color: var(--agx-ink-2, var(--foreground, inherit)); opacity: 0.85; }

    /* ---- Tab 面板样式（新）：分段切换 + 交叉淡入 ---- */
    #\${WIDGET_ID} .gq-tabs {
      position: relative; margin-left: auto; display: inline-flex; flex-shrink: 0; padding: 2px; gap: 0;
      border-radius: 9px; background: var(--agx-tabs-bg); box-shadow: var(--agx-tabs-shadow);
    }
    #\${WIDGET_ID} .gq-tabs-ind {
      position: absolute; top: 2px; left: 0; height: calc(100% - 4px); width: 0;
      border-radius: 7px; background: var(--agx-ind-bg); box-shadow: var(--agx-ind-shadow);
      transform: translateX(0);
      transition: transform .28s cubic-bezier(.34,.9,.34,1), width .28s cubic-bezier(.34,.9,.34,1);
      will-change: transform, width; pointer-events: none;
    }
    #\${WIDGET_ID} .gq-tab {
      position: relative; z-index: 1; appearance: none; border: 0; cursor: pointer; font: inherit;
      font-size: 10px; font-weight: 600; padding: 3px 8px; border-radius: 7px; white-space: nowrap;
      background: transparent; color: var(--agx-ink-3); transition: color .2s ease;
    }
    #\${WIDGET_ID} .gq-tab.on { color: var(--agx-ink); }
    #\${WIDGET_ID} .gq-tab:focus { outline: none; }
    #\${WIDGET_ID} .gq-tabbody { display: grid; margin-top: 10px; }
    #\${WIDGET_ID} .gq-panel {
      grid-area: 1 / 1; display: flex; flex-direction: column; gap: 9px;
      opacity: 0; transform: translateY(7px) scale(.995);
      transition: opacity .19s ease, transform .26s cubic-bezier(.4,0,.2,1);
      pointer-events: none;
    }
    #\${WIDGET_ID} .gq-panel.is-active {
      opacity: 1; transform: translateY(0) scale(1);
      transition: opacity .22s ease .04s, transform .3s cubic-bezier(.22,1,.3,1) .02s;
      pointer-events: auto;
    }
    /* Tab 本身即是分组标题，隐藏原分组标题与分隔线 */
    #\${WIDGET_ID} .gq-tabbody .gq-group-title { display: none; }
    #\${WIDGET_ID} .gq-tabbody .gq-group + .gq-group { margin-top: 0; padding-top: 0; border-top: 0; }
    #\${WIDGET_ID} .gq-tabbody .gq-row { gap: 5px; }
    #\${WIDGET_ID} .gq-tabbody .gq-label { font-size: 11px; font-weight: 550; opacity: 1; }
    #\${WIDGET_ID} .gq-tabbody .gq-pct { font-size: 12px; font-weight: 750; }
    #\${WIDGET_ID} .gq-tabbody .gq-track { height: 7px; }
    #\${WIDGET_ID} .gq-tabbody .gq-fill { transition: width .46s cubic-bezier(.4,0,.2,1); }
    /* compact 侧栏放不下两个标签，隐藏分段控件，退回单行展示当前 Tab */
    #\${WIDGET_ID}[data-compact="true"] .gq-tabs { display: none; }
    /* 深色卡（霓虹 / 宿主深色模式）的指示器改暗色，浅色 pill 会在深底上发白 */
    #\${WIDGET_ID}[data-theme="neon"],
    #\${WIDGET_ID}[data-scheme="dark"] {
      --agx-ind-bg: linear-gradient(145deg, #3b4058, #2b3044);
      --agx-ind-shadow: 1.5px 1.5px 4px rgba(0,0,0,.5), -1px -1px 3px rgba(255,255,255,.08);
      --agx-ink-3: var(--agx-ink-2);
    }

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
      padding: 22px 26px; max-width: 680px; width: 100%; max-height: 100%; overflow-y: auto; box-sizing: border-box;
      color: var(--foreground, inherit); font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
    }
    /* 顶部 Hero 总开关横幅：启用时带柔和极光微光，停用时图标灰化收拢 */
    #\${SETTINGS_PANEL_ID} .gqs-hero {
      display: flex; align-items: center; justify-content: space-between; gap: 16px;
      padding: 15px 18px; margin-bottom: 14px; border-radius: 14px;
      border: 1px solid var(--border, rgba(128, 128, 128, 0.22));
      background: var(--card, rgba(128, 128, 128, 0.04));
      transition: background 180ms ease, border-color 180ms ease;
    }
    #\${SETTINGS_PANEL_ID} .gqs-hero[data-enabled="true"] {
      background:
        radial-gradient(90% 150% at 0% 0%, rgba(37, 99, 235, 0.12), transparent 60%),
        radial-gradient(80% 150% at 100% 100%, rgba(16, 185, 129, 0.1), transparent 60%),
        var(--card, rgba(128, 128, 128, 0.04));
    }
    #\${SETTINGS_PANEL_ID} .gqs-hero-left { display: flex; align-items: center; gap: 13px; min-width: 0; }
    #\${SETTINGS_PANEL_ID} .gqs-hero-mark {
      width: 38px; height: 38px; border-radius: 11px; flex: 0 0 auto;
      display: inline-flex; align-items: center; justify-content: center;
      background: linear-gradient(135deg, #3b82f6, #6366f1, #14b8a6);
      color: #ffffff; font-size: 16px; font-weight: 700;
      box-shadow: 0 2px 8px rgba(37, 99, 235, 0.25);
      transition: filter 180ms ease, opacity 180ms ease;
    }
    #\${SETTINGS_PANEL_ID} .gqs-hero[data-enabled="false"] .gqs-hero-mark {
      filter: grayscale(1); opacity: 0.45; box-shadow: none;
    }
    #\${SETTINGS_PANEL_ID} .gqs-hero-title-row { display: flex; align-items: center; gap: 8px; }
    #\${SETTINGS_PANEL_ID} .gqs-hero-title { font-size: 16px; font-weight: 600; letter-spacing: -0.01em; margin: 0; }
    #\${SETTINGS_PANEL_ID} .gqs-ver-badge {
      display: inline-flex; align-items: center; padding: 1px 7px; border-radius: 999px;
      font-size: 11px; font-weight: 500; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      background: rgba(37, 99, 235, 0.12); color: #2563eb;
    }
    #\${SETTINGS_PANEL_ID} .gqs-hero-sub { font-size: 12px; color: var(--muted-foreground, #888); margin: 2px 0 0; line-height: 1.4; }
    #\${SETTINGS_PANEL_ID} .gqs-tabs {
      display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 4px;
      padding: 4px; margin-bottom: 14px; border-radius: 12px;
      background: color-mix(in srgb, var(--foreground, #000) 6%, transparent);
      border: 1px solid var(--border, rgba(128, 128, 128, 0.18));
    }
    #\${SETTINGS_PANEL_ID} .gqs-tab {
      appearance: none; border: 1px solid transparent; border-radius: 8px;
      padding: 8px 12px; background: transparent; color: var(--muted-foreground, #888);
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      font-family: inherit; font-size: 12.5px; font-weight: 500; cursor: pointer;
      transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease, box-shadow 140ms ease;
    }
    #\${SETTINGS_PANEL_ID} .gqs-tab:hover { color: var(--foreground, inherit); }
    #\${SETTINGS_PANEL_ID} .gqs-tab[data-active="true"] {
      background: var(--background, var(--card, #fff));
      color: var(--foreground, inherit); font-weight: 600;
      border-color: var(--border, rgba(128, 128, 128, 0.22));
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
    }
    #\${SETTINGS_PANEL_ID} .gqs-tab:focus-visible { outline: 2px solid rgba(37, 99, 235, 0.5); outline-offset: -1px; }
    #\${SETTINGS_PANEL_ID} .gqs-section {
      border: 1px solid var(--border, rgba(128, 128, 128, 0.22));
      border-radius: 14px; overflow: hidden; margin-bottom: 14px;
      background: var(--card, rgba(128, 128, 128, 0.04));
      transition: opacity 150ms ease;
    }
    #\${SETTINGS_PANEL_ID} .gqs-section[data-disabled="true"] { opacity: 0.45; pointer-events: none; }
    #\${SETTINGS_PANEL_ID} .gqs-section.gqs-section-pad { padding: 16px; }
    #\${SETTINGS_PANEL_ID} .gqs-row {
      display: flex; align-items: center; justify-content: space-between; gap: 16px;
      padding: 15px 16px;
    }
    #\${SETTINGS_PANEL_ID} .gqs-row > :first-child { flex: 1; min-width: 0; }
    #\${SETTINGS_PANEL_ID} .gqs-row + .gqs-row {
      border-top: 1px solid var(--border, rgba(128, 128, 128, 0.15));
    }
    #\${SETTINGS_PANEL_ID} .gqs-row-sub {
      padding: 13px 16px;
      background: color-mix(in srgb, var(--foreground, #000) 2.5%, transparent);
    }
    #\${SETTINGS_PANEL_ID} .gqs-row-sub[data-disabled="true"] { opacity: 0.45; pointer-events: none; }
    #\${SETTINGS_PANEL_ID} .gqs-row-sub2 { padding-left: 28px; background: color-mix(in srgb, var(--foreground, #000) 4.5%, transparent); }
    #\${SETTINGS_PANEL_ID} .gqs-grid-2 {
      display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px;
      padding: 14px 16px; border-top: 1px solid var(--border, rgba(128, 128, 128, 0.15));
      background: color-mix(in srgb, var(--foreground, #000) 2.5%, transparent);
    }
    #\${SETTINGS_PANEL_ID} .gqs-grid-2[data-disabled="true"] { opacity: 0.45; pointer-events: none; }
    #\${SETTINGS_PANEL_ID} .gqs-field { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
    #\${SETTINGS_PANEL_ID} .gqs-field-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; font-weight: 500; }
    #\${SETTINGS_PANEL_ID} .gqs-label { font-size: 13.5px; font-weight: 600; margin-bottom: 2px; }
    #\${SETTINGS_PANEL_ID} .gqs-desc { font-size: 12px; color: var(--muted-foreground, #888); line-height: 1.45; }
    #\${SETTINGS_PANEL_ID} .gqs-switch {
      position: relative; width: 38px; height: 22px; flex-shrink: 0;
      border-radius: 999px; border: none; padding: 0; cursor: pointer;
      background: color-mix(in srgb, var(--foreground, #888) 22%, transparent);
      transition: background-color 150ms ease;
    }
    #\${SETTINGS_PANEL_ID} .gqs-switch[data-checked="true"] { background: #2563eb; }
    #\${SETTINGS_PANEL_ID} .gqs-switch-thumb {
      position: absolute; top: 2px; left: 2px; width: 18px; height: 18px;
      border-radius: 50%; background: #ffffff;
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
      transition: transform 160ms cubic-bezier(0.34, 1.2, 0.64, 1);
    }
    #\${SETTINGS_PANEL_ID} .gqs-switch[data-checked="true"] .gqs-switch-thumb { transform: translateX(16px); }
    #\${SETTINGS_PANEL_ID} .gqs-seg { display: flex; flex-wrap: wrap; align-items: center; flex-shrink: 0; gap: 6px; }
    #\${SETTINGS_PANEL_ID} .gqs-pill {
      display: inline-flex; align-items: center; gap: 6px; white-space: nowrap;
      padding: 5px 11px; border-radius: 999px; font-size: 12px; font-family: inherit;
      border: 1px solid var(--border, rgba(128, 128, 128, 0.3));
      background: transparent; color: inherit; cursor: pointer;
      transition: border-color 120ms ease, background-color 120ms ease, opacity 120ms ease;
    }
    #\${SETTINGS_PANEL_ID} .gqs-pill:hover { background: var(--accent, rgba(128, 128, 128, 0.12)); }
    #\${SETTINGS_PANEL_ID} .gqs-pill[data-active="true"] {
      border-color: #2563eb; background: rgba(37, 99, 235, 0.14); font-weight: 500;
    }
    #\${SETTINGS_PANEL_ID} .gqs-btn-primary {
      border-color: #2563eb; background: #2563eb; color: #ffffff; font-weight: 500; border-radius: 10px; padding: 6px 13px;
    }
    #\${SETTINGS_PANEL_ID} .gqs-btn-primary:hover { background: #1d4ed8; border-color: #1d4ed8; }
    #\${SETTINGS_PANEL_ID} .gqs-btn-ghost { border-radius: 10px; padding: 6px 12px; }
    #\${SETTINGS_PANEL_ID} .gqs-dot { width: 10px; height: 10px; border-radius: 50%; flex-shrink: 0; }
    #\${SETTINGS_PANEL_ID} .gqs-themes {
      display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px;
      margin-top: 12px; width: 100%;
    }
    #\${SETTINGS_PANEL_ID} .gqs-theme {
      display: flex; flex-direction: row; align-items: center; gap: 10px;
      padding: 8px 10px; border: 1px solid var(--border, rgba(128,128,128,.22)); border-radius: 11px;
      background: color-mix(in srgb, var(--foreground, #000) 2%, transparent);
      color: var(--foreground, inherit); cursor: pointer;
      font-family: inherit; font-size: 12px; text-align: left;
      transition: border-color 120ms ease, background-color 120ms ease;
    }
    #\${SETTINGS_PANEL_ID} .gqs-theme:hover { border-color: rgba(37, 99, 235, 0.55); background: var(--accent, rgba(128,128,128,.08)); }
    #\${SETTINGS_PANEL_ID} .gqs-theme[data-active="true"] {
      border-color: #2563eb; background: rgba(37, 99, 235, 0.11); font-weight: 600;
      box-shadow: inset 0 0 0 1px rgba(37, 99, 235, 0.25);
    }
    #\${SETTINGS_PANEL_ID} .gqs-theme:focus { outline: none; }
    #\${SETTINGS_PANEL_ID} .gqs-theme:focus-visible { outline: 2px solid rgba(37, 99, 235, 0.55); outline-offset: 2px; }
    #\${SETTINGS_PANEL_ID} .gqs-theme-swatch {
      width: 30px; height: 30px; border-radius: 8px; flex: 0 0 auto;
      border: 1px solid rgba(128,128,128,.24);
      box-shadow: inset 0 1px 0 rgba(255,255,255,.55);
    }
    #\${SETTINGS_PANEL_ID} .gqs-check {
      display: inline-flex; align-items: center; gap: 8px; font-size: 12.5px; cursor: pointer;
    }
    #\${SETTINGS_PANEL_ID} .gqs-check input { width: 14px; height: 14px; accent-color: #2563eb; cursor: pointer; }
    #\${SETTINGS_PANEL_ID} .gqs-range { width: 100%; accent-color: #2563eb; cursor: pointer; height: 4px; margin: 4px 0; }
    #\${SETTINGS_PANEL_ID} .gqs-range-val {
      font-size: 12px; font-weight: 500; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-variant-numeric: tabular-nums; color: var(--muted-foreground, #888);
    }
    #\${SETTINGS_PANEL_ID} .gqs-select {
      min-width: 210px; max-width: 260px; padding: 6px 10px; border-radius: 9px;
      font-size: 12px; font-family: inherit; color: var(--foreground, inherit);
      background: var(--background, var(--card, rgba(128, 128, 128, 0.12)));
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
    #\${ENHANCE_BTN_ID},
    #\${ENHANCE_UNDO_ID} {
      position: relative; display: inline-flex; align-items: center; justify-content: center;
      width: 26px; height: 26px; padding: 0; margin-right: 2px; flex: 0 0 auto;
      border: 1px solid transparent; border-radius: 999px;
      background: transparent; color: var(--foreground, inherit);
      font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
      font-size: 14px; line-height: 1; cursor: pointer; opacity: 0.72;
      transition: opacity 120ms ease, background-color 120ms ease, border-color 120ms ease, transform 120ms ease;
    }
    #\${ENHANCE_BTN_ID}:hover,
    #\${ENHANCE_UNDO_ID}:hover { opacity: 1; background: var(--accent, rgba(128, 128, 128, 0.16)); }
    #\${ENHANCE_BTN_ID}[data-empty="true"] { opacity: 0.5; }
    #\${ENHANCE_BTN_ID}[data-state="done"] { opacity: 1; color: #2563eb; background: rgba(37, 99, 235, 0.14); border-color: rgba(37, 99, 235, 0.42); }
    #\${ENHANCE_BTN_ID}[data-state="modified"] { opacity: 0.92; border-color: rgba(37, 99, 235, 0.25); }
    #\${ENHANCE_UNDO_ID} { font-size: 13px; color: var(--foreground, inherit); border-color: var(--border, rgba(128, 128, 128, 0.28)); background: color-mix(in srgb, var(--foreground, #000) 6%, transparent); }
    #\${ENHANCE_UNDO_ID}[data-hidden="true"] { display: none; }
    #\${ENHANCE_BTN_ID}[data-loading="true"] { opacity: 1; background: rgba(37, 99, 235, 0.14); border-color: rgba(37, 99, 235, 0.45); }
    #\${ENHANCE_BTN_ID}[data-loading="true"]:hover { background: rgba(220, 38, 38, 0.12); border-color: rgba(220, 38, 38, 0.45); }
    #\${ENHANCE_BTN_ID} .agx-enh-spinner {
      display: none; width: 13px; height: 13px; border-radius: 50%; box-sizing: border-box;
      border: 2px solid color-mix(in srgb, #2563eb 28%, transparent);
      border-top-color: #2563eb;
      animation: agx-enh-spin 720ms linear infinite;
    }
    #\${ENHANCE_BTN_ID}[data-loading="true"] .agx-enh-icon { display: none; }
    #\${ENHANCE_BTN_ID}[data-loading="true"] .agx-enh-spinner { display: block; }
    /* 输入框下方的 skill 开关条：沿用宿主变量，深浅色自动跟随 */
    #\${SKILL_BAR_ID} {
      display: flex; align-items: center; flex-wrap: wrap; gap: 6px;
      width: 100%; padding: 6px 2px 0;
      font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
    }
    #\${SKILL_BAR_ID}[data-hidden="true"] { display: none; }
    #\${SKILL_BAR_ID} .agx-skill-chip {
      display: inline-flex; align-items: center; gap: 6px; flex: 0 0 auto;
      height: 24px; padding: 0 9px;
      /* 底色/描边用前景色混合，浅色主题得到浅灰、深色主题得到亮灰，不会和宿主背景糊在一起 */
      border-radius: 999px;
      border: 1px solid color-mix(in srgb, var(--foreground, #000) 16%, transparent);
      background: color-mix(in srgb, var(--foreground, #000) 7%, transparent);
      color: var(--foreground, inherit);
      font: inherit; font-size: 11.5px; line-height: 1; cursor: pointer; opacity: 0.9;
      transition: opacity 120ms ease, border-color 120ms ease, background-color 120ms ease;
    }
    #\${SKILL_BAR_ID} .agx-skill-chip:hover {
      opacity: 1; background: color-mix(in srgb, var(--foreground, #000) 13%, transparent);
    }
    #\${SKILL_BAR_ID} .agx-skill-chip[data-on="true"] {
      opacity: 1; border-color: rgba(37, 99, 235, 0.5); background: rgba(37, 99, 235, 0.12);
    }
    #\${SKILL_BAR_ID} .agx-skill-dot {
      width: 6px; height: 6px; border-radius: 50%; flex: 0 0 auto;
      background: rgba(140, 140, 140, 0.65);
    }
    #\${SKILL_BAR_ID} .agx-skill-chip[data-on="true"] .agx-skill-dot {
      background: #2563eb; box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.16);
    }
    #\${SKILL_BAR_ID} .agx-skill-chip[data-pending="true"] { pointer-events: none; }
    #\${SKILL_BAR_ID} .agx-skill-note { font-size: 11px; opacity: 0.6; }
    #\${SKILL_BAR_ID} .agx-skill-note[data-error="true"] { color: #dc2626; opacity: 0.9; }
    #\${SKILL_BAR_ID} .agx-skill-gear {
      margin-left: auto; display: inline-flex; align-items: center; justify-content: center;
      width: 22px; height: 22px; padding: 0; flex: 0 0 auto;
      border: 1px solid transparent; border-radius: 999px; background: transparent;
      color: inherit; font-size: 12px; line-height: 1; cursor: pointer; opacity: 0.5;
    }
    #\${SKILL_BAR_ID} .agx-skill-gear:hover { opacity: 1; background: var(--accent, rgba(128, 128, 128, 0.16)); }

    /* 设置面板里的 skill 清单：Bento 独立子卡片 + 原地滑动开关 */
    #\${SETTINGS_PANEL_ID} .gqs-skills {
      display: flex; flex-direction: column; gap: 8px;
      padding: 12px 16px; border-top: 1px solid var(--border, rgba(128, 128, 128, 0.15));
      background: color-mix(in srgb, var(--foreground, #000) 2%, transparent);
    }
    #\${SETTINGS_PANEL_ID} .gqs-skills[data-disabled="true"] { opacity: 0.45; pointer-events: none; }
    #\${SETTINGS_PANEL_ID} .gqs-skill-item {
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
      padding: 10px 13px; border-radius: 11px;
      border: 1px solid var(--border, rgba(128, 128, 128, 0.18));
      background: var(--background, var(--card, transparent));
      transition: border-color 120ms ease, background-color 120ms ease;
    }
    #\${SETTINGS_PANEL_ID} .gqs-skill-item:hover { border-color: color-mix(in srgb, var(--foreground, #000) 22%, transparent); }
    #\${SETTINGS_PANEL_ID} .gqs-skill-info { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
    #\${SETTINGS_PANEL_ID} .gqs-skill-head { display: flex; align-items: center; gap: 7px; min-width: 0; }
    #\${SETTINGS_PANEL_ID} .gqs-skill-dot {
      width: 6px; height: 6px; border-radius: 50%; flex: 0 0 auto;
      background: rgba(140, 140, 140, 0.45); transition: background-color 150ms ease;
    }
    #\${SETTINGS_PANEL_ID} .gqs-skill-dot[data-on="true"] { background: #2563eb; }
    #\${SETTINGS_PANEL_ID} .gqs-skill-name {
      min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      font-size: 12.5px; font-weight: 600;
    }
    #\${SETTINGS_PANEL_ID} .gqs-skill-kind {
      flex: 0 0 auto; font-size: 10.5px; line-height: 1.4; padding: 1px 6px; border-radius: 5px;
      background: color-mix(in srgb, var(--foreground, #000) 7%, transparent);
      color: var(--muted-foreground, #888);
    }
    #\${SETTINGS_PANEL_ID} .gqs-skill-desc {
      font-size: 11.5px; color: var(--muted-foreground, #888); line-height: 1.35; padding-left: 13px;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    #\${SETTINGS_PANEL_ID} .gqs-skill-actions { flex: 0 0 auto; display: inline-flex; align-items: center; gap: 8px; }
    #\${SETTINGS_PANEL_ID} .gqs-switch.gqs-switch-sm { width: 34px; height: 20px; }
    #\${SETTINGS_PANEL_ID} .gqs-switch.gqs-switch-sm .gqs-switch-thumb { width: 16px; height: 16px; }
    #\${SETTINGS_PANEL_ID} .gqs-switch.gqs-switch-sm[data-checked="true"] .gqs-switch-thumb { transform: translateX(14px); }
    #\${SETTINGS_PANEL_ID} .gqs-switch[data-pending="true"] { pointer-events: none; }
    #\${SETTINGS_PANEL_ID} .gqs-skill-scanning { font-size: 11.5px; color: var(--muted-foreground, #888); }
    /* 移除按钮：默认很淡，悬停才变红，避免一列红色叉号 */
    #\${SETTINGS_PANEL_ID} .gqs-skill-remove {
      flex: 0 0 auto; display: inline-flex; align-items: center; justify-content: center;
      width: 22px; height: 22px; padding: 0; border-radius: 999px;
      border: 1px solid transparent; background: transparent; color: inherit;
      font-size: 14px; line-height: 1; cursor: pointer; opacity: 0.4;
      transition: opacity 120ms ease, color 120ms ease, background-color 120ms ease;
    }
    #\${SETTINGS_PANEL_ID} .gqs-skill-remove:hover {
      opacity: 1; color: #ef4444; background: rgba(220, 38, 38, 0.14);
    }
    #\${SETTINGS_PANEL_ID} .gqs-skill-error[hidden] { display: none; }
    #\${SETTINGS_PANEL_ID} .gqs-notes { width: 100%; }
    #\${SETTINGS_PANEL_ID} .gqs-notes-head {
      display: flex; align-items: baseline; justify-content: space-between; gap: 8px;
      font-size: 12px; font-weight: 600; margin-bottom: 8px;
    }
    #\${SETTINGS_PANEL_ID} .gqs-notes-date { font-size: 11px; font-weight: 400; color: var(--muted-foreground, #888); }
    #\${SETTINGS_PANEL_ID} .gqs-notes-list {
      margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 6px;
      font-size: 12px; line-height: 1.45; color: var(--muted-foreground, #888);
    }
    #\${SETTINGS_PANEL_ID} .gqs-notes-list li {
      position: relative; padding-left: 14px;
    }
    #\${SETTINGS_PANEL_ID} .gqs-notes-list li::before {
      content: ''; position: absolute; left: 0; top: 7px; width: 5px; height: 5px;
      border-radius: 50%; background: #2563eb;
    }
    /* 添加候选面板：点「添加」才出现，避免把机器上所有 skill 直接铺在设置里 */
    #\${SETTINGS_PANEL_ID} .gqs-skill-picker {
      display: flex; flex-direction: column; gap: 3px;
      margin: 0 16px 12px; padding: 6px; max-height: 208px; overflow-y: auto;
      border-radius: 10px;
      border: 1px solid color-mix(in srgb, var(--foreground, #000) 14%, transparent);
      background: var(--background, color-mix(in srgb, var(--foreground, #000) 4%, transparent));
    }
    #\${SETTINGS_PANEL_ID} .gqs-skill-picker[data-disabled="true"] { opacity: 0.45; pointer-events: none; }
    #\${SETTINGS_PANEL_ID} .gqs-skill-picker .gqs-desc { padding: 4px 6px; }
    #\${SETTINGS_PANEL_ID} .gqs-skill-pick {
      display: flex; align-items: center; gap: 8px; width: 100%;
      padding: 6px 8px; border: 0; border-radius: 7px; background: transparent;
      color: inherit; font: inherit; font-size: 12px; text-align: left; cursor: pointer;
    }
    #\${SETTINGS_PANEL_ID} .gqs-skill-pick:hover {
      background: color-mix(in srgb, var(--foreground, #000) 10%, transparent);
    }
    #\${SETTINGS_PANEL_ID} .gqs-skill-pick .gqs-skill-kind { margin-left: auto; }
    @keyframes agx-enh-spin {
      from { transform: rotate(0deg); }
      to { transform: rotate(360deg); }
    }
    #\${ENHANCE_BTN_ID}[data-hidden="true"] { display: none; }
    #\${ENHANCE_BTN_ID}[data-mode="floating"],
    #\${ENHANCE_UNDO_ID}[data-mode="floating"] {
      position: fixed; left: 0; top: 0; z-index: 2147483000;
      background: var(--card, rgba(128, 128, 128, 0.10)); border-color: var(--border, rgba(128, 128, 128, 0.28));
    }
    #\${ENHANCE_BTN_ID} .agx-enh-icon,
    #\${ENHANCE_UNDO_ID} .agx-enh-icon { display: block; font-size: 14px; line-height: 1; }
    #\${ENHANCE_BTN_ID} .agx-enh-tip,
    #\${ENHANCE_UNDO_ID} .agx-enh-tip {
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
    #\${ENHANCE_BTN_ID}[data-tip="true"] .agx-enh-tip,
    #\${ENHANCE_UNDO_ID}:hover .agx-enh-tip { opacity: 1; transform: translateY(-50%) translateX(0); }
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

  // 百分比文字与进度条走主题变量：浅色主题用深实色、深色主题（霓虹）自动换成亮色
  function barColor(bucket) {
    if (!bucket || bucket.disabled || typeof bucket.fraction !== 'number') {
      return 'var(--agx-pct-muted, var(--muted-foreground, #8a8a8a))';
    }
    if (bucket.fraction <= 0.05) return 'var(--agx-pct-bad, #dc2626)';
    if (bucket.fraction <= 0.25) return 'var(--agx-pct-warn, #d97706)';
    return 'var(--agx-pct-ok, #16a34a)';
  }

  function barFill(bucket) {
    if (!bucket || bucket.disabled || typeof bucket.fraction !== 'number') {
      return 'var(--agx-fill-muted, linear-gradient(90deg, rgba(140,140,140,.6), rgba(140,140,140,.35)))';
    }
    if (bucket.fraction <= 0.05) return 'var(--agx-fill-bad, linear-gradient(90deg, #fb7185, #ef4444 55%, #dc2626))';
    if (bucket.fraction <= 0.25) return 'var(--agx-fill-warn, linear-gradient(90deg, #fcd34d, #f59e0b 55%, #d97706))';
    return 'var(--agx-fill-ok, linear-gradient(90deg, #4ade80, #22c55e 55%, #16a34a))';
  }

  const state = {
    version: VERSION,
    data: window.__antigravityXState?.data || window.__geminiQuotaState?.data || null,
    models: Array.isArray(window.__antigravityXState?.models) ? window.__antigravityXState.models : [],
    settings: loadSettings(),
    activeTab: 'gemini', // Tab 样式下当前选中的标签，内存态，不持久化
    settingsTab: 'quota', // 设置面板当前子页：'quota' | 'composer' | 'general'
    lastRenderKey: '',
    update: null,
    updateStatus: null,
    releaseNote: INITIAL_RELEASE_NOTE,
    // skill 开关：units 由宿主扫描后推回来，客户端只缓存展示与乐观状态
    skills: { units: [], loading: false, error: '', pickerOpen: false }
  };
  window.__antigravityXState = state;

  window.__antigravityXModels = (models) => {
    if (!Array.isArray(models)) return;
    state.models = models;
    if (settingsActive && state.settings.masterEnabled && state.settingsTab === 'composer') {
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
    if (info.releaseNote && (!state.releaseNote || cmpVersion(info.releaseNote.version, state.releaseNote.version) >= 0)) {
      state.releaseNote = info.releaseNote;
    }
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

  // 卡片高度变化（悬停展开、数据加载完、窄栏切换）统一走这里：
  // 量旧高 → 改内容 → 量新高 → 用显式 height 做过渡，结束后还原 auto。
  const HEIGHT_ANIM_MS = 180;
  const heightAnimations = new WeakMap();

  // 复位内联的高度/溢出/过渡；任何"动画被中断"的路径都必须走到这里，
  // 否则卡片会一直卡在某个固定高度上。
  function resetHeightPin(el) {
    el.style.transition = '';
    el.style.height = '';
    el.style.overflow = '';
  }

  function animateCardHeight(el, mutate) {
    if (!el || !el.isConnected) {
      mutate();
      return;
    }
    // 尊重系统"减少动态效果"偏好：直接改，不做过渡
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) {
      mutate();
      return;
    }
    const running = heightAnimations.get(el);
    if (running) {
      running.cancel();
      heightAnimations.delete(el);
      resetHeightPin(el);
    }
    const from = el.getBoundingClientRect().height;
    let to = from;
    try {
      mutate();
      to = el.getBoundingClientRect().height;
    } catch (err) {
      resetHeightPin(el);
      throw err;
    }
    if (from < 1 || Math.abs(to - from) < 0.5) return;
    el.style.overflow = 'hidden';
    el.style.height = from + 'px';
    void el.offsetHeight;
    el.style.transition = 'height ' + HEIGHT_ANIM_MS + 'ms cubic-bezier(0.4, 0, 0.2, 1)';
    el.style.height = to + 'px';
    let timer = 0;
    const finish = () => {
      clearTimeout(timer);
      el.removeEventListener('transitionend', onEnd);
      if (heightAnimations.get(el) === handle) heightAnimations.delete(el);
      resetHeightPin(el);
    };
    const onEnd = (e) => {
      if (e.propertyName === 'height') finish();
    };
    el.addEventListener('transitionend', onEnd);
    timer = setTimeout(finish, HEIGHT_ANIM_MS + 160);
    const handle = {
      cancel: () => {
        clearTimeout(timer);
        el.removeEventListener('transitionend', onEnd);
      }
    };
    heightAnimations.set(el, handle);
  }

  // Tab 分段切换：定位指示器、绑定点击、切换时重跑进度条生长动画。
  // reduce-motion 下退化为瞬时切换，保留选中态。
  function setupTabs(el, active) {
    const tabsBox = el.querySelector('.gq-tabs');
    const ind = el.querySelector('.gq-tabs-ind');
    const buttons = [...el.querySelectorAll('.gq-tab')];
    const panels = [...el.querySelectorAll('.gq-panel')];
    if (!tabsBox || !ind || !buttons.length) return;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;

    const placeInd = (btn, animate) => {
      const host = tabsBox.getBoundingClientRect();
      const r = btn.getBoundingClientRect();
      if (!animate) ind.style.transition = 'none';
      ind.style.width = r.width + 'px';
      ind.style.transform = 'translateX(' + (r.left - host.left) + 'px)';
      if (!animate) { void ind.offsetWidth; ind.style.transition = ''; }
    };

    const growBars = (panel) => {
      if (!panel) return;
      panel.querySelectorAll('.gq-fill').forEach((bar, i) => {
        if (reduce) return;
        const target = bar.style.width;
        bar.style.transition = 'none';
        bar.style.width = '0%';
        void bar.offsetWidth;
        bar.style.transition = '';
        setTimeout(() => { bar.style.width = target; }, 90 + i * 70);
      });
    };

    const activate = (key, animate) => {
      const btn = buttons.find(b => b.getAttribute('data-tab') === key);
      if (!btn) return;
      buttons.forEach(b => {
        const on = b === btn;
        b.classList.toggle('on', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      placeInd(btn, animate);
      panels.forEach(p => p.classList.toggle('is-active', p.getAttribute('data-panel') === key));
      state.activeTab = key;
      if (animate) growBars(panels.find(p => p.getAttribute('data-panel') === key));
    };

    buttons.forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation(); // 不要触发卡片的"点击刷新"
        btn.blur();
        activate(btn.getAttribute('data-tab'), !reduce);
      });
    });
    activate(active, false);
    // 字体加载完成后按钮宽度会变，重新定位一次指示器（无动画）
    document.fonts?.ready.then(() => {
      if (ind.isConnected) {
        const btn = buttons.find(b => b.classList.contains('on'));
        if (btn) placeInd(btn, false);
      }
    });
  }

  // 判断宿主明暗模式：优先读宿主暴露的 --background，颜色深浅最可靠；
  // 退而求其次看 body 的 theme-light / theme-dark class，最后才用系统偏好。
  function resolveScheme() {
    try {
      const bg = getComputedStyle(document.documentElement).getPropertyValue('--background').trim();
      // 注意：这段脚本在 Node 侧的模板字符串里，反斜杠需写成双份，注入到页面后才是单份
      let r = 0, g = 0, b = 0, parsed = false;
      if (bg.charAt(0) === '#') {
        const hex = bg.slice(1).replace(/[^0-9a-f]/gi, '');
        if (hex.length === 3 || hex.length === 6) {
          const full = hex.length === 3 ? hex.split('').map(c => c + c).join('') : hex;
          r = parseInt(full.slice(0, 2), 16); g = parseInt(full.slice(2, 4), 16); b = parseInt(full.slice(4, 6), 16);
          parsed = true;
        }
      } else if (bg.indexOf('rgb') === 0) {
        const parts = bg.replace(/[^0-9,]/g, '').split(',');
        if (parts.length >= 3) { r = Number(parts[0]); g = Number(parts[1]); b = Number(parts[2]); parsed = true; }
      }
      if (parsed) return (0.2126 * r + 0.7152 * g + 0.0722 * b) < 128 ? 'dark' : 'light';
    } catch {}
    const bodyCls = ' ' + (document.body?.className || '') + ' ';
    if (bodyCls.indexOf(' theme-dark ') >= 0 || bodyCls.indexOf(' vs-dark ') >= 0) return 'dark';
    if (bodyCls.indexOf(' theme-light ') >= 0 || bodyCls.indexOf(' vs-light ') >= 0) return 'light';
    return window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ? 'dark' : 'light';
  }

  function renderWidget(el, force = false) {
    const data = state.data;
    const cfg = state.settings;
    const width = el.parentElement?.getBoundingClientRect().width || 200;
    const compact = width > 0 && width < 130;
    el.dataset.compact = compact ? 'true' : 'false';
    // 背景主题与宿主明暗模式都作为 data 属性挂在卡片上，CSS 变量即时生效
    if (el.dataset.theme !== cfg.cardTheme) el.dataset.theme = cfg.cardTheme;
    const scheme = resolveScheme();
    if (el.dataset.scheme !== scheme) el.dataset.scheme = scheme;
    el.title = t('clickRefresh');

    const renderKey = JSON.stringify([
      compact,
      scheme,
      cfg.masterEnabled,
      cfg.language,
      cfg.showQuota,
      cfg.quotaMode,
      cfg.hoverShowThirdParty,
      cfg.cardTheme,
      cfg.panelStyle,
      data?.ok ?? null,
      data?.error ?? '',
      data?.updatedAt ?? 0
    ]);
    if (!force && state.lastRenderKey === renderKey && el.childElementCount > 0) {
      return;
    }
    state.lastRenderKey = renderKey;

    if (!data) {
      animateCardHeight(el, () => {
        el.innerHTML = \`<div class="gq-header"><span>\${t('cardTitle')}</span></div><div class="gq-status">\${t('loading')}</div>\`;
      });
      return;
    }
    if (!data.ok) {
      const errMsg = data.error === 'NO_QUOTA_GROUPS' ? t('noGroups') : (data.error || t('fetchFailed'));
      animateCardHeight(el, () => {
        el.innerHTML = \`<div class="gq-header"><span>\${t('cardTitle')}</span></div><div class="gq-status">\${errMsg}</div>\`;
      });
      return;
    }

    const renderRow = (label, bucket) => {
      const pctStr = formatPct(bucket);
      const frac = bucket && !bucket.disabled ? bucket.fraction : null;
      const rawPct = typeof frac === 'number' ? Math.max(0, Math.min(100, frac * 100)) : 0;
      // 极低额度（如 0.1%）也给一小段可见的进度，避免看起来像空轨道
      const widthPct = rawPct > 0 ? Math.max(rawPct, 2) : 0;
      const showReset = bucket && (bucket.disabled || (typeof frac === 'number' && frac < 0.999))
        ? formatCountdown(bucket.resetMs)
        : '';
      const color = barColor(bucket);
      const fill = barFill(bucket);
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
            <div class="gq-fill" style="width:\${widthPct}%;background:\${fill}"></div>
          </div>
        </div>
      \`;
    };

    const renderGroup = (title, shortTitle, groupData, extraClass = '') => {
      if (!groupData) return '';
      const body = \`
          <div class="gq-group-title">\${title}</div>
          \${renderRow(compact ? shortTitle + ' 5h' : t('fiveHour'), groupData.fiveHour)}
          \${renderRow(compact ? shortTitle + ' 7d' : t('weekly'), groupData.weekly)}
      \`;
      // 悬停分组多包一层，供 grid 行高过渡做裁剪（0fr → 1fr）
      if (extraClass === 'gq-hover-group') {
        return \`<div class="gq-group gq-hover-group"><div class="gq-hover-inner">\${body}</div></div>\`;
      }
      return \`<div class="gq-group \${extraClass}">\${body}</div>\`;
    };

    const showThirdPartyAll = cfg.quotaMode === 'all';
    const showThirdPartyHover = cfg.quotaMode === 'gemini' && cfg.hoverShowThirdParty;
    const thirdPartyHtml = showThirdPartyAll
      ? renderGroup('Claude / GPT', 'C', data.thirdParty)
      : (showThirdPartyHover ? renderGroup('Claude / GPT', 'C', data.thirdParty, 'gq-hover-group') : '');

    const updatedTime = data.updatedAt
      ? new Date(data.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : '';

    const tabMode = cfg.panelStyle === 'tab';
    animateCardHeight(el, () => {
      const header = \`
      <div class="gq-header">
        <span>\${t('cardTitle')}</span>
        <span class="gq-header-right">
          <span>\${updatedTime}</span>
          <button type="button" class="gq-icon-btn gq-settings-trigger" title="\${t('openSettings')}">⚙</button>
        </span>
      </div>\`;

      if (tabMode) {
        // 新样式：分段切换。Gemini / Claude 两层 panel 叠放，点击 Tab 交叉淡入。
        // 上次选中的 Tab 记在 state.activeTab，数据刷新重渲染时保持。
        const active = state.activeTab === 'claude' ? 'claude' : 'gemini';
        el.dataset.panel = 'tab';
        el.innerHTML = \`
          <div class="gq-header">
            <span class="gq-brand"><span>\${t('cardTitle')}</span></span>
            <div class="gq-tabs" role="tablist">
              <span class="gq-tabs-ind" aria-hidden="true"></span>
              <button type="button" class="gq-tab\${active === 'gemini' ? ' on' : ''}" data-tab="gemini" role="tab" aria-selected="\${active === 'gemini'}">Gemini</button>
              <button type="button" class="gq-tab\${active === 'claude' ? ' on' : ''}" data-tab="claude" role="tab" aria-selected="\${active === 'claude'}">Claude</button>
            </div>
            <button type="button" class="gq-icon-btn gq-settings-trigger" title="\${t('openSettings')}">⚙</button>
          </div>
          <div class="gq-tabbody">
            <div class="gq-panel\${active === 'gemini' ? ' is-active' : ''}" data-panel="gemini" role="tabpanel">
              \${renderGroup('Gemini', 'G', data.gemini)}
            </div>
            <div class="gq-panel\${active === 'claude' ? ' is-active' : ''}" data-panel="claude" role="tabpanel">
              \${data.thirdParty ? renderGroup('Claude / GPT', 'C', data.thirdParty) : '<div class="gq-status">' + t('noGroups') + '</div>'}
            </div>
          </div>
        \`;
        // 指示器初始定位（不带动画），并绑定点击
        setupTabs(el, active);
      } else {
        el.dataset.panel = 'classic';
        el.innerHTML = \`\${header}
      \${renderGroup('Gemini', 'G', data.gemini)}
      \${thirdPartyHtml}
    \`;
      }
    });

    const gearBtn = el.querySelector('.gq-settings-trigger');
    if (gearBtn) {
      // 鼠标点击不抢焦点：否则设置弹窗关闭（ESC）后焦点会还原到齿轮上，画出一圈焦点描边
      gearBtn.addEventListener('mousedown', (e) => {
        if (e.button === 0) e.preventDefault();
      });
      gearBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        gearBtn.blur();
        openPluginSettings();
      });
    }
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

  // 设置面板只列"已添加"的项：没扫描到的先占位（enabled=null），宿主回包后补上真实状态。
  // 这样面板永远不会把机器上所有 skill 摊开，只有用户主动添加的才出现。
  function addedSkillUnits() {
    return state.settings.composerSkills.map(id => state.skills.units.find(u => u.id === id) || {
      id,
      enabled: null,
      kinds: [],
      pending: false,
      unscanned: true
    });
  }

  function skillPickerItems() {
    const added = new Set(state.settings.composerSkills);
    return state.skills.units.filter(u => !added.has(u.id));
  }

  function kindLabel(unit) {
    if (!unit.kinds || !unit.kinds.length) return '';
    return unit.kinds.map(k => t(k === 'plugin' ? 'skillKindPlugin' : 'skillKindSkill')).join(' + ');
  }

  function renderSettingsPanel(resetScroll = false) {
    const panel = document.getElementById(SETTINGS_PANEL_ID);
    if (!panel) return;
    const prevScroll = resetScroll ? 0 : panel.scrollTop;
    // 面板一打开就补一次扫描：宿主刚启动时客户端可能还没拿到 skill 清单
    if (!state.skills.units.length) requestSkills(false);
    const cfg = state.settings;
    const quotaSubDisabled = !cfg.showQuota;
    const beamSubDisabled = !cfg.beamEnabled;
    const activeTab = ['quota', 'composer', 'general'].includes(state.settingsTab) ? state.settingsTab : 'quota';

    const quotaTabHtml = \`
      <div class="gqs-section">
        <div class="gqs-row">
          <div>
            <div class="gqs-label">\${t('quotaLabel')}</div>
            <div class="gqs-desc">\${t('quotaDesc')}</div>
          </div>
          \${renderSwitch('showQuota', cfg.showQuota)}
        </div>
        \${cfg.showQuota ? \`
          <div class="gqs-row gqs-row-sub" data-disabled="\${quotaSubDisabled}">
            <div>
              <div class="gqs-label">\${t('panelStyleLabel')}</div>
              <div class="gqs-desc">\${t('panelStyleDesc')}</div>
            </div>
            <div class="gqs-seg">
              <button type="button" class="gqs-pill" data-panel-style="tab" data-active="\${cfg.panelStyle === 'tab'}">\${t('panelStyleTab')}</button>
              <button type="button" class="gqs-pill" data-panel-style="classic" data-active="\${cfg.panelStyle === 'classic'}">\${t('panelStyleClassic')}</button>
            </div>
          </div>
          \${cfg.panelStyle === 'classic' ? \`
            <div class="gqs-row gqs-row-sub gqs-row-sub2" data-disabled="\${quotaSubDisabled}">
              <div>
                <div class="gqs-label">\${t('claudeScopeLabel')}</div>
                <div class="gqs-desc">\${t('claudeScopeDesc')}</div>
              </div>
              <div class="gqs-seg">
                <button type="button" class="gqs-pill" data-quota-mode="gemini" data-active="\${cfg.quotaMode === 'gemini'}">\${t('modeGemini')}</button>
                <button type="button" class="gqs-pill" data-quota-mode="all" data-active="\${cfg.quotaMode === 'all'}">\${t('modeAll')}</button>
              </div>
            </div>
            \${cfg.quotaMode === 'gemini' ? \`
              <div class="gqs-row gqs-row-sub gqs-row-sub2" data-disabled="\${quotaSubDisabled}">
                <label class="gqs-check">
                  <input type="checkbox" data-setting-check="hoverShowThirdParty" \${cfg.hoverShowThirdParty ? 'checked' : ''} />
                  <span>\${t('hoverThirdParty')}</span>
                </label>
              </div>
            \` : ''}
          \` : ''}
        \` : ''}
      </div>

      <div class="gqs-section gqs-section-pad" data-disabled="\${quotaSubDisabled}">
        <div class="gqs-label">\${t('cardThemeLabel')}</div>
        <div class="gqs-desc">\${t('cardThemeDesc')}</div>
        <div class="gqs-themes">
          \${CARD_THEMES.map(th => \`
            <button type="button" class="gqs-theme" data-card-theme="\${th.id}" data-active="\${cfg.cardTheme === th.id}" aria-pressed="\${cfg.cardTheme === th.id}">
              <span class="gqs-theme-swatch" style="background:\${th.preview}"></span>
              <span>\${t(th.labelKey)}</span>
            </button>
          \`).join('')}
        </div>
      </div>
    \`;

    const composerTabHtml = \`
      <div class="gqs-section">
        <div class="gqs-row">
          <div>
            <div class="gqs-label">\${t('beamLabel')}</div>
            <div class="gqs-desc">\${t('beamDesc')}</div>
          </div>
          \${renderSwitch('beamEnabled', cfg.beamEnabled)}
        </div>
        <div class="gqs-grid-2" data-disabled="\${beamSubDisabled}">
          <div class="gqs-field">
            <div class="gqs-field-head"><span>\${t('paletteLabel')}</span></div>
            <div class="gqs-seg">
              \${PALETTES.map(p => \`
                <button type="button" class="gqs-pill" data-palette="\${p.id}" data-active="\${cfg.beamPalette === p.id}">
                  <span class="gqs-dot" style="background:conic-gradient(\${p.colors.join(',')})"></span>
                  <span>\${t(p.labelKey)}</span>
                </button>
              \`).join('')}
            </div>
          </div>
          <div class="gqs-field">
            <div class="gqs-field-head">
              <span>\${t('beamSpeedLabel')}</span>
              <span class="gqs-range-val">\${cfg.beamSpeed.toFixed(1)}x</span>
            </div>
            <input type="range" class="gqs-range" data-setting-range="beamSpeed" min="0.3" max="2.5" step="0.1" value="\${cfg.beamSpeed}" />
          </div>
        </div>
      </div>

      <div class="gqs-section">
        <div class="gqs-row">
          <div>
            <div class="gqs-label">\${t('enhanceLabel')}</div>
            <div class="gqs-desc">\${t('enhanceDesc')}</div>
          </div>
          \${renderSwitch('enhancePrompt', cfg.enhancePrompt)}
        </div>
        <div class="gqs-row gqs-row-sub" data-disabled="\${!cfg.enhancePrompt}">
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

      <div class="gqs-section">
        <div class="gqs-row">
          <div>
            <div class="gqs-label">\${t('skillBarLabel')}</div>
            <div class="gqs-desc">\${t('skillBarDesc')}</div>
          </div>
          <div class="gqs-seg">
            \${cfg.skillBarEnabled ? \`<button type="button" class="gqs-pill" data-skill-add>\${state.skills.loading && state.skills.pickerOpen ? t('skillScanning') : (state.skills.pickerOpen ? t('skillClosePicker') : t('skillAdd'))}</button>\` : ''}
            \${renderSwitch('skillBarEnabled', cfg.skillBarEnabled)}
          </div>
        </div>
        \${state.skills.pickerOpen && cfg.skillBarEnabled ? \`
          <div class="gqs-skill-picker">
            \${skillPickerItems().length ? skillPickerItems().map(u => \`
              <button type="button" class="gqs-skill-pick" data-skill-pick="\${escapeHtml(u.id)}">
                <span>\${escapeHtml(u.id)}</span>
                <span class="gqs-skill-kind">\${kindLabel(u)}</span>
              </button>
            \`).join('') : \`<div class="gqs-desc">\${state.skills.loading ? t('skillScanning') : t('skillPickerEmpty')}</div>\`}
          </div>
        \` : ''}
        <div class="gqs-skills" data-disabled="\${!cfg.skillBarEnabled}">
          \${addedSkillUnits().length ? addedSkillUnits().map(u => \`
            <div class="gqs-skill-item" data-skill-row="\${escapeHtml(u.id)}">
              <div class="gqs-skill-info">
                <div class="gqs-skill-head">
                  <span class="gqs-skill-dot" data-on="\${u.enabled ? 'true' : 'false'}"></span>
                  <span class="gqs-skill-name">\${escapeHtml(u.id)}</span>
                  \${kindLabel(u) ? \`<span class="gqs-skill-kind">\${escapeHtml(kindLabel(u))}</span>\` : ''}
                </div>
                \${u.description ? \`<div class="gqs-skill-desc" title="\${escapeHtml(u.description)}">\${escapeHtml(u.description)}</div>\` : ''}
              </div>
              <div class="gqs-skill-actions">
                \${u.enabled === null
                  ? \`<span class="gqs-skill-scanning">\${t('skillScanning')}</span>\`
                  : \`<button type="button" class="gqs-switch gqs-switch-sm" data-skill-toggle="\${escapeHtml(u.id)}" data-checked="\${u.enabled ? 'true' : 'false'}" data-pending="\${u.pending ? 'true' : 'false'}" aria-checked="\${u.enabled ? 'true' : 'false'}" aria-label="\${escapeHtml(u.id)}"><span class="gqs-switch-thumb"></span></button>\`}
                <button type="button" class="gqs-skill-remove" data-skill-remove="\${escapeHtml(u.id)}" title="\${escapeHtml(t('skillRemove'))}" aria-label="\${escapeHtml(t('skillRemove'))}">×</button>
              </div>
            </div>
          \`).join('') : \`<div class="gqs-desc">\${t('skillEmpty')}</div>\`}
        </div>
        <div class="gqs-row gqs-row-sub"><div class="gqs-desc">\${t('skillHint')}</div></div>
        <div class="gqs-row gqs-row-sub gqs-skill-error" data-skill-error\${state.skills.error ? '' : ' hidden'}><div class="gqs-desc" style="color:#dc2626">\${escapeHtml(state.skills.error || '')}</div></div>
      </div>
    \`;

    const noteObj = state.releaseNote;
    const noteLang = resolveLang(cfg.language);
    const noteItems = noteObj
      ? (noteObj.notes?.[noteLang]?.length ? noteObj.notes[noteLang] : (noteObj.notes?.zh || noteObj.notes?.en || []))
      : [];

    const generalTabHtml = \`
      <div class="gqs-section">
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

      <div class="gqs-section">
        <div class="gqs-row">
          <div>
            <div class="gqs-hero-title-row">
              <div class="gqs-label" style="margin:0">\${t('updateLabel')}</div>
              <span class="gqs-ver-badge">v\${VERSION}</span>
            </div>
            <div class="gqs-desc" style="margin-top:4px" data-update-status>\${updateStatusText() || (t('updateDesc') + ' v' + VERSION)}</div>
          </div>
          <div class="gqs-seg">
            <button type="button" class="gqs-pill gqs-btn-ghost" data-open-repo title="\${REPO_HOME_URL}">\${t('openGithub')} ↗</button>
            <button type="button" class="gqs-pill gqs-btn-primary" data-update-check>\${t('checkUpdate')}</button>
          </div>
        </div>
        <div class="gqs-row gqs-row-sub">
          <div>
            <div class="gqs-label" style="font-size:12.5px;font-weight:500">\${t('autoUpdateLabel')}</div>
            <div class="gqs-desc">\${t('autoUpdateDesc')}</div>
          </div>
          \${renderSwitch('autoCheckUpdate', cfg.autoCheckUpdate)}
        </div>
        \${noteItems.length ? \`
          <div class="gqs-row gqs-row-sub">
            <div class="gqs-notes">
              <div class="gqs-notes-head">
                <span>\${t('releaseNotesTitle')} · v\${escapeHtml(noteObj.version)}</span>
                \${noteObj.date ? \`<span class="gqs-notes-date">\${escapeHtml(noteObj.date)}</span>\` : ''}
              </div>
              <ul class="gqs-notes-list">
                \${noteItems.map(line => \`<li>\${escapeHtml(line)}</li>\`).join('')}
              </ul>
            </div>
          </div>
        \` : ''}
      </div>
    \`;

    const activeBodyHtml = activeTab === 'composer'
      ? composerTabHtml
      : (activeTab === 'general' ? generalTabHtml : quotaTabHtml);

    panel.innerHTML = \`
      <div class="gqs-hero" data-enabled="\${cfg.masterEnabled ? 'true' : 'false'}">
        <div class="gqs-hero-left">
          <div class="gqs-hero-mark" aria-hidden="true">✦</div>
          <div style="min-width:0">
            <div class="gqs-hero-title-row">
              <h2 class="gqs-hero-title">AntigravityX</h2>
              <span class="gqs-ver-badge">v\${VERSION}</span>
            </div>
            <p class="gqs-hero-sub">\${cfg.masterEnabled ? t('masterDesc') : t('masterDescOff')}</p>
          </div>
        </div>
        \${renderSwitch('masterEnabled', cfg.masterEnabled)}
      </div>

      \${cfg.masterEnabled ? \`
        <div class="gqs-tabs" role="tablist">
          <button type="button" class="gqs-tab" role="tab" data-settings-tab="quota" data-active="\${activeTab === 'quota'}" aria-selected="\${activeTab === 'quota'}"><span>◫</span><span>\${t('tabQuota')}</span></button>
          <button type="button" class="gqs-tab" role="tab" data-settings-tab="composer" data-active="\${activeTab === 'composer'}" aria-selected="\${activeTab === 'composer'}"><span>✨</span><span>\${t('tabComposer')}</span></button>
          <button type="button" class="gqs-tab" role="tab" data-settings-tab="general" data-active="\${activeTab === 'general'}" aria-selected="\${activeTab === 'general'}"><span>⚙</span><span>\${t('tabGeneral')}</span></button>
        </div>
        <div class="gqs-tab-panel" role="tabpanel">\${activeBodyHtml}</div>
      \` : ''}
    \`;
    panel.scrollTop = prevScroll;

    panel.querySelectorAll('[data-settings-tab]').forEach(btn => {
      btn.addEventListener('click', () => {
        const nextTab = btn.getAttribute('data-settings-tab');
        if (!nextTab || nextTab === state.settingsTab) return;
        state.settingsTab = nextTab;
        state.skills.pickerOpen = false;
        renderSettingsPanel(true);
      });
    });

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
    panel.querySelectorAll('[data-panel-style]').forEach(btn => {
      btn.addEventListener('click', () => {
        saveSettings({ ...state.settings, panelStyle: btn.getAttribute('data-panel-style') });
      });
    });
    panel.querySelectorAll('[data-card-theme]').forEach(btn => {
      btn.addEventListener('click', () => {
        saveSettings({ ...state.settings, cardTheme: btn.getAttribute('data-card-theme') });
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
    panel.querySelectorAll('[data-open-repo]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (typeof window.__antigravityXOpenUrl === 'function') {
          try { window.__antigravityXOpenUrl(REPO_HOME_URL); return; } catch {}
        }
        window.open(REPO_HOME_URL, '_blank', 'noopener,noreferrer');
      });
    });
    panel.querySelectorAll('[data-setting-range]').forEach(input => {
      input.addEventListener('input', () => {
        const val = Math.max(0.3, Math.min(2.5, Math.round(Number(input.value) * 10) / 10));
        state.settings = { ...state.settings, beamSpeed: val };
        persistSettings();
        const label = input.closest('.gqs-field')?.querySelector('.gqs-range-val') || input.parentElement?.querySelector('.gqs-range-val');
        if (label) label.textContent = val.toFixed(1) + 'x';
      });
    });
    panel.querySelectorAll('[data-setting-select]').forEach(select => {
      select.addEventListener('change', () => {
        const key = select.getAttribute('data-setting-select');
        saveSettings({ ...state.settings, [key]: select.value });
      });
    });
    panel.querySelectorAll('[data-skill-add]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.skills.pickerOpen = !state.skills.pickerOpen;
        // 只有点开添加时才重新扫描：默认不枚举机器上的全部 skill
        if (state.skills.pickerOpen) requestSkills(true);
        renderSettingsPanel();
      });
    });
    panel.querySelectorAll('[data-skill-pick]').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-skill-pick');
        if (!id || state.settings.composerSkills.includes(id)) return;
        state.skills.pickerOpen = false;
        saveSettings({ ...state.settings, composerSkills: [...state.settings.composerSkills, id] });
      });
    });
    panel.querySelectorAll('[data-skill-remove]').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-skill-remove');
        saveSettings({
          ...state.settings,
          composerSkills: state.settings.composerSkills.filter(n => n !== id)
        });
      });
    });
    panel.querySelectorAll('[data-skill-toggle]').forEach(btn => {
      btn.addEventListener('click', () => toggleSkill(btn.getAttribute('data-skill-toggle')));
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
    // 每次进面板都从"收起的添加候选"开始，不留上一次展开的残留
    state.skills.pickerOpen = false;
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

  // --- 提示词增强：结合项目与会话上下文改写，支持优化中取消、修改后独立还原原文 ---
  const ENHANCE_MEMORY = { original: '', enhanced: '', path: '' };
  let enhanceFlashTimer = null;
  let pendingModelEnhance = null;
  let enhanceSeq = 0;
  let lastEnhancePath = '';

  function normalizeForCompare(str) {
    return String(str || '').replace(/\\s+/g, '');
  }

  function clearEnhanceMemory() {
    ENHANCE_MEMORY.original = '';
    ENHANCE_MEMORY.enhanced = '';
    ENHANCE_MEMORY.path = '';
  }

  function getSessionContextIds() {
    try {
      const u = new URL(location.href);
      const m = u.pathname.match(/^\\/c\\/([a-zA-Z0-9_-]+)/);
      return { conversationId: m ? m[1] : '', projectId: u.searchParams.get('project') || '' };
    } catch {
      return { conversationId: '', projectId: '' };
    }
  }

  // 供 sidecar 在写入输入框前二次确认本次优化未被用户取消
  window.__antigravityXIsEnhanceActive = (requestId) => Boolean(pendingModelEnhance && pendingModelEnhance.requestId === requestId);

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
    if (btn?.dataset.state === 'done') return t('enhanceUndo');
    if (btn?.dataset.state === 'modified') return t('enhanceReAction');
    return t('enhanceAction');
  }

  function computeEnhanceState(currentText) {
    const normCur = normalizeForCompare(currentText);
    if (!normCur) return 'idle';
    if (!ENHANCE_MEMORY.enhanced || !ENHANCE_MEMORY.original) return 'idle';
    if (normCur === normalizeForCompare(ENHANCE_MEMORY.enhanced)) return 'done';
    if (normCur === normalizeForCompare(ENHANCE_MEMORY.original)) return 'idle';
    return 'modified';
  }

  function refreshEnhanceState(btn) {
    if (!btn) return;
    const curPath = location.pathname;
    if (lastEnhancePath && lastEnhancePath !== curPath) {
      if (pendingModelEnhance) {
        clearTimeout(pendingModelEnhance.timer);
        pendingModelEnhance = null;
        btn.dataset.loading = 'false';
      }
      clearEnhanceMemory();
    }
    lastEnhancePath = curPath;

    const current = getComposerText(findComposerEditor());
    const trimmed = current.trim();
    btn.dataset.empty = trimmed ? 'false' : 'true';

    // 输入框清空（含发送后）或用户手动改回原文时，自动清理历史还原记忆
    if (!trimmed && ENHANCE_MEMORY.enhanced && !pendingEnhance) {
      clearEnhanceMemory();
    }
    const nextState = computeEnhanceState(current);
    if (nextState === 'idle' && trimmed && ENHANCE_MEMORY.original && normalizeForCompare(current) === normalizeForCompare(ENHANCE_MEMORY.original) && !pendingEnhance) {
      clearEnhanceMemory();
    }
    btn.dataset.state = nextState;

    const icon = btn.querySelector('.agx-enh-icon');
    if (icon) icon.textContent = nextState === 'done' ? '↺' : '✨';

    const undoBtn = document.getElementById(ENHANCE_UNDO_ID);
    if (undoBtn) {
      const showUndo = nextState === 'modified' && btn.dataset.loading !== 'true' && btn.dataset.hidden !== 'true';
      undoBtn.dataset.hidden = showUndo ? 'false' : 'true';
      setEnhanceTip(undoBtn, t('enhanceUndo'));
    }
    if (!enhanceFlashTimer && btn.dataset.loading !== 'true') {
      setEnhanceTip(btn, enhanceDefaultLabel(btn));
    }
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
    const undoBtn = document.getElementById(ENHANCE_UNDO_ID);
    if (undoBtn && loading) undoBtn.dataset.hidden = 'true';
    if (loading) {
      if (enhanceFlashTimer) {
        clearTimeout(enhanceFlashTimer);
        enhanceFlashTimer = null;
      }
      setEnhanceTip(btn, t('enhanceLoading'));
      btn.dataset.tip = 'true';
    } else {
      refreshEnhanceState(btn);
      if (!enhanceFlashTimer) {
        btn.dataset.tip = 'false';
        setEnhanceTip(btn, enhanceDefaultLabel(btn));
      }
    }
  }

  function cancelPendingEnhance(btn) {
    if (!pendingModelEnhance) return;
    clearTimeout(pendingModelEnhance.timer);
    pendingModelEnhance = null;
    setEnhanceLoading(btn, false);
    flashEnhance(btn, t('enhanceCancelled'));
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
      clearEnhanceMemory();
      refreshEnhanceState(pending.btn);
      flashEnhance(pending.btn, t('enhanceRestored'));
      return;
    }
    ENHANCE_MEMORY.original = pending.original;
    ENHANCE_MEMORY.enhanced = pending.text;
    ENHANCE_MEMORY.path = location.pathname;
    refreshEnhanceState(pending.btn);
    flashEnhance(pending.btn, t('enhanceDone'));
  };

  window.__antigravityXEnhanceResult = (res) => {
    const pending = pendingModelEnhance;
    if (!pending || !res || (res.requestId && res.requestId !== pending.requestId)) return;
    clearTimeout(pending.timer);
    pendingModelEnhance = null;
    if (!res.ok) {
      setEnhanceLoading(pending.btn, false);
      const msgKey = res.reason === 'stale'
        ? 'enhanceStale'
        : (res.reason === 'composer' ? 'enhanceFailed' : 'enhanceModelFailed');
      flashEnhance(pending.btn, t(msgKey));
      return;
    }
    ENHANCE_MEMORY.original = res.original || pending.original;
    ENHANCE_MEMORY.enhanced = res.enhanced || '';
    ENHANCE_MEMORY.path = location.pathname;
    setEnhanceLoading(pending.btn, false);
    flashEnhance(pending.btn, t('enhanceDone'));
  };

  function requestComposerText(text, meta) {
    if (pendingEnhance) return;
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

  function restoreOriginalPrompt(btn) {
    if (pendingModelEnhance || pendingEnhance) return;
    if (!ENHANCE_MEMORY.original) return;
    requestComposerText(ENHANCE_MEMORY.original, { btn, restore: true });
  }

  function enhanceComposer(btn) {
    // 优化中再次点击：取消本次请求，避免干等或误覆写
    if (pendingModelEnhance || btn?.dataset.loading === 'true') {
      cancelPendingEnhance(btn);
      return;
    }
    if (pendingEnhance) return;
    const editor = findComposerEditor();
    if (!editor) return;
    const current = getComposerText(editor).trim();
    if (!current) {
      clearEnhanceMemory();
      refreshEnhanceState(btn);
      flashEnhance(btn, t('enhanceEmpty'));
      return;
    }
    // 仅当输入框与增强结果完全一致（done 态）时主按钮执行还原；修改后（modified 态）主按钮执行重新增强，还原走独立 ↺ 按钮
    if (computeEnhanceState(current) === 'done') {
      restoreOriginalPrompt(btn);
      return;
    }
    const host = window.__antigravityXEnhancePrompt;
    if (typeof host !== 'function') {
      flashEnhance(btn, t('enhanceModelFailed'));
      return;
    }
    const { conversationId, projectId } = getSessionContextIds();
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
      host(JSON.stringify({
        requestId,
        text: current,
        modelId: state.settings.enhanceModel || 'auto',
        conversationId,
        projectId
      }));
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
    const undoBtn = document.getElementById(ENHANCE_UNDO_ID);
    if (!visible) {
      if (undoBtn) undoBtn.dataset.hidden = 'true';
      return;
    }
    const left = Math.round(Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width - 6)));
    const top = Math.round(rect.top - height - 6);
    btn.style.left = left + 'px';
    btn.style.top = top + 'px';
    if (undoBtn && undoBtn.dataset.hidden !== 'true') {
      undoBtn.style.left = Math.max(8, left - width - 4) + 'px';
      undoBtn.style.top = top + 'px';
    }
  }

  function mountEnhanceButton(btn, undoBtn, container) {
    const actions = findComposerActions(container);
    if (actions) {
      btn.dataset.mode = 'inline';
      btn.dataset.hidden = 'false';
      btn.style.left = '';
      btn.style.top = '';
      if (undoBtn) {
        undoBtn.dataset.mode = 'inline';
        undoBtn.style.left = '';
        undoBtn.style.top = '';
        if (undoBtn.parentElement !== actions || undoBtn.nextElementSibling !== btn) {
          actions.insertBefore(undoBtn, actions.firstElementChild);
        }
        if (btn.parentElement !== actions || btn.previousElementSibling !== undoBtn) {
          actions.insertBefore(btn, undoBtn.nextElementSibling);
        }
      } else if (btn.parentElement !== actions || actions.firstElementChild !== btn) {
        actions.insertBefore(btn, actions.firstElementChild);
      }
      return;
    }
    btn.dataset.mode = 'floating';
    if (btn.parentElement !== document.body) document.body.appendChild(btn);
    if (undoBtn) {
      undoBtn.dataset.mode = 'floating';
      if (undoBtn.parentElement !== document.body) document.body.appendChild(undoBtn);
    }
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
    const existingUndo = document.getElementById(ENHANCE_UNDO_ID);
    if (!cfg.masterEnabled || !cfg.enhancePrompt || !container) {
      existing?.remove();
      existingUndo?.remove();
      return;
    }
    let btn = existing;
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.id = ENHANCE_BTN_ID;
      btn.dataset.state = 'idle';
      btn.innerHTML = '<span class="agx-enh-icon" aria-hidden="true">✨</span><span class="agx-enh-spinner" aria-hidden="true"></span><span class="agx-enh-tip" role="tooltip"></span>';
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        enhanceComposer(btn);
      });
      setEnhanceTip(btn, t('enhanceAction'));
      document.body.appendChild(btn);
    }
    let undoBtn = existingUndo;
    if (!undoBtn) {
      undoBtn = document.createElement('button');
      undoBtn.type = 'button';
      undoBtn.id = ENHANCE_UNDO_ID;
      undoBtn.dataset.hidden = 'true';
      undoBtn.innerHTML = '<span class="agx-enh-icon" aria-hidden="true">↺</span><span class="agx-enh-tip" role="tooltip"></span>';
      undoBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        restoreOriginalPrompt(btn);
      });
      setEnhanceTip(undoBtn, t('enhanceUndo'));
      document.body.appendChild(undoBtn);
    }
    mountEnhanceButton(btn, undoBtn, container);
    refreshEnhanceState(btn);
    if (btn.dataset.mode === 'floating') placeFloatingEnhance(btn, container);
  }

  // --- 输入框下方的 skill 开关 ---
  // 开关本身不做业务判断：点击就把 id + 目标状态丢给宿主，宿主负责搬目录，
  // 回包后按宿主扫描到的真实状态重绘，所以多开窗口也不会各自显示一套假状态。
  let skillRequestSeq = 0;
  let skillNoteTimer = null;

  function skillUnitsToShow() {
    const cfg = state.settings;
    if (!cfg.masterEnabled || !cfg.skillBarEnabled) return [];
    const byId = new Map(state.skills.units.map(u => [u.id, u]));
    // 按用户添加的顺序排，而不是按扫描结果的字母序
    return cfg.composerSkills.map(id => byId.get(id)).filter(Boolean);
  }

  function requestSkills(force) {
    if (state.skills.loading) return;
    // 没有可显示项时 ensureMounted 会反复走到这里，用 5s 窗口压住重复扫描
    if (!force && Date.now() - (state.skills.scannedAt || 0) < 5000) return;
    const host = window.__antigravityXSkills;
    if (typeof host !== 'function') return;
    state.skills.loading = true;
    state.skills.scannedAt = Date.now();
    try {
      host(JSON.stringify({ action: 'list', requestId: 'skill-' + Date.now() + '-' + (++skillRequestSeq) }));
    } catch {
      state.skills.loading = false;
    }
  }

  function flashSkillNote(bar, text, isError) {
    if (!bar) return;
    let note = bar.querySelector('.agx-skill-note');
    if (!note) {
      note = document.createElement('span');
      note.className = 'agx-skill-note';
      bar.appendChild(note);
    }
    note.textContent = text;
    note.dataset.error = isError ? 'true' : 'false';
    if (skillNoteTimer) clearTimeout(skillNoteTimer);
    skillNoteTimer = setTimeout(() => {
      skillNoteTimer = null;
      note?.remove();
    }, isError ? 3600 : 1600);
  }

  // 原地同步设置面板里各 skill 开关状态，避免重写整页 innerHTML 导致闪烁和动画中断
  function syncSkillSettingsUI(forceFull = false) {
    if (!settingsActive || !state.settings.masterEnabled || state.settingsTab !== 'composer') return;
    const panel = document.getElementById(SETTINGS_PANEL_ID);
    if (!panel) return;
    if (forceFull) {
      renderSettingsPanel();
      return;
    }
    const items = addedSkillUnits();
    for (const u of items) {
      const btn = panel.querySelector('[data-skill-toggle="' + CSS.escape(u.id) + '"]');
      // 首次扫描完成（占位变真实开关）或条目缺失时才全量重绘一次
      if (!btn || u.enabled === null) {
        renderSettingsPanel();
        return;
      }
      const checked = u.enabled ? 'true' : 'false';
      if (btn.dataset.checked !== checked) btn.dataset.checked = checked;
      if (btn.getAttribute('aria-checked') !== checked) btn.setAttribute('aria-checked', checked);
      btn.dataset.pending = u.pending ? 'true' : 'false';
      const dot = btn.closest('.gqs-skill-item')?.querySelector('.gqs-skill-dot');
      if (dot && dot.dataset.on !== checked) dot.dataset.on = checked;
    }
    const errRow = panel.querySelector('[data-skill-error]');
    if (errRow) {
      const msg = state.skills.error || '';
      errRow.hidden = !msg;
      const desc = errRow.querySelector('.gqs-desc');
      if (desc && desc.textContent !== msg) desc.textContent = msg;
    }
  }

  function toggleSkill(id) {
    const unit = state.skills.units.find(u => u.id === id);
    if (!unit || unit.pending) return;
    // 同一次点击可能被重复派发（重渲染后的事件重入 / 双击），
    // 目录搬移是幂等反向操作，重复执行会把开关又翻回去，所以这里做一次硬去抖。
    const now = Date.now();
    if (now - (unit.lastToggleAt || 0) < 400) return;
    unit.lastToggleAt = now;
    const host = window.__antigravityXSkills;
    if (typeof host !== 'function') {
      flashSkillNote(document.getElementById(SKILL_BAR_ID), t('skillFailed'), true);
      return;
    }
    // 乐观更新：搬目录是毫秒级操作，原地更新开关状态让滑块平滑过渡
    const prevEnabled = unit.enabled;
    const reqId = 'skill-' + Date.now() + '-' + (++skillRequestSeq);
    unit.enabled = !prevEnabled;
    unit.pending = true;
    unit.pendingReqId = reqId;
    state.skills.error = '';
    renderSkillBar(document.getElementById(SKILL_BAR_ID), skillUnitsToShow());
    syncSkillSettingsUI();
    setTimeout(() => {
      const cur = state.skills.units.find(u => u.id === id);
      if (!cur || !cur.pending || cur.pendingReqId !== reqId) return;
      cur.pending = false;
      cur.enabled = prevEnabled;
      state.skills.error = t('skillFailed');
      flashSkillNote(document.getElementById(SKILL_BAR_ID), t('skillFailed'), true);
      renderSkillBar(document.getElementById(SKILL_BAR_ID), skillUnitsToShow());
      syncSkillSettingsUI();
    }, 8000);
    try {
      host(JSON.stringify({
        action: 'toggle',
        id,
        enabled: unit.enabled,
        requestId: reqId
      }));
    } catch {
      unit.enabled = prevEnabled;
      unit.pending = false;
      state.skills.error = t('skillFailed');
      renderSkillBar(document.getElementById(SKILL_BAR_ID), skillUnitsToShow());
      syncSkillSettingsUI();
    }
  }

  function renderSkillBar(bar, units) {
    if (!bar) return;
    if (!units.length) {
      bar.dataset.hidden = 'true';
      bar.innerHTML = '';
      return;
    }
    delete bar.dataset.hidden;
    bar.innerHTML = units.map(u => \`
      <button type="button" class="agx-skill-chip" data-skill="\${escapeHtml(u.id)}" data-on="\${u.enabled ? 'true' : 'false'}" data-pending="\${u.pending ? 'true' : 'false'}" title="\${escapeHtml(u.description || u.id)}">
        <span class="agx-skill-dot"></span><span>\${escapeHtml(u.id)}</span>
      </button>
    \`).join('') + \`
      <button type="button" class="agx-skill-gear" data-skill-settings title="\${escapeHtml(t('openSettings'))}">⚙</button>
    \`;
  }

  function syncSkillBar() {
    const container = findComposerContainer();
    const units = skillUnitsToShow();
    const existing = document.getElementById(SKILL_BAR_ID);
    if (!container || !units.length) {
      existing?.remove();
      if (container) requestSkills(false);
      return;
    }
    let bar = existing;
    if (!bar) {
      bar = document.createElement('div');
      bar.id = SKILL_BAR_ID;
      bar.addEventListener('click', (e) => {
        e.stopPropagation();
        const chip = e.target.closest?.('.agx-skill-chip');
        if (chip) {
          e.preventDefault();
          toggleSkill(chip.dataset.skill);
          return;
        }
        if (e.target.closest?.('.agx-skill-gear')) {
          e.preventDefault();
          state.settingsTab = 'composer';
          openPluginSettings();
        }
      });
    }
    renderSkillBar(bar, units);
    const host = container.parentElement || container;
    // 输入框父级如果是横向 flex，开关条要独占一行，否则会被挤成一根细条
    const parentStyle = getComputedStyle(host);
    bar.style.flexBasis = parentStyle.display.includes('flex') && !parentStyle.flexDirection.startsWith('column')
      ? '100%'
      : '';
    if (bar.parentElement !== host || bar.previousElementSibling !== container) {
      host.insertBefore(bar, container.nextElementSibling);
    }
  }

  window.__antigravityXSkillsResult = (payload) => {
    if (!payload || typeof payload !== 'object') return;
    state.skills.loading = false;
    state.skills.scannedAt = Date.now();
    if (Array.isArray(payload.units)) {
      state.skills.units = payload.units.map(u => ({ ...u, pending: false }));
    }
    state.skills.error = payload.ok === false ? t('skillFailed') : '';
    const bar = document.getElementById(SKILL_BAR_ID);
    if (bar && payload.ok === false) flashSkillNote(bar, t('skillFailed'), true);
    syncSkillBar();
    syncSkillSettingsUI(state.skills.pickerOpen);
  };

  const onComposerInput = () => {
    const btn = document.getElementById(ENHANCE_BTN_ID);
    if (!btn) return;
    refreshEnhanceState(btn);
  };

  // 悬停态自己算，不依赖浏览器内部的 :hover：
  // 设置弹窗等浮层关闭后，Chromium 的 hover 状态可能不刷新，只看 :hover 会一直卡在展开态。
  let hoverPointer = null;
  const applyHoverFromPointer = () => {
    const el = document.getElementById(WIDGET_ID);
    if (!el || !hoverPointer) return;
    const r = el.getBoundingClientRect();
    const inside = r.width > 0 && r.height > 0
      && hoverPointer.x >= r.left && hoverPointer.x <= r.right
      && hoverPointer.y >= r.top && hoverPointer.y <= r.bottom;
    if (inside) {
      if (el.dataset.hover !== 'true') el.dataset.hover = 'true';
    } else if (el.dataset.hover) {
      delete el.dataset.hover;
    }
  };
  // 直接在 mousemove 里算：窗口在后台时 requestAnimationFrame 会被节流甚至不触发，
  // 用 rAF 节流会导致悬停态更新滞后（曾表现为收起动画不生效）。
  const trackHover = (e) => {
    hoverPointer = { x: e.clientX, y: e.clientY };
    applyHoverFromPointer();
  };

  function findCardMountTarget(settingsBtn) {
    let child = settingsBtn;
    let parent = settingsBtn?.parentElement;
    // 宿主新版在 settings-button 外包了一层横向 flex 容器（flex items-center），
    // 直接插入会与设置按钮并排并挤压宽度；向上跳过横向 flex 层，挂载到外层竖向容器的对应行之前。
    for (let i = 0; i < 4 && parent && parent !== document.body; i++) {
      const cs = getComputedStyle(parent);
      const isRowOrContents = cs.display === 'contents'
        || ((cs.display === 'flex' || cs.display === 'inline-flex')
          && (cs.flexDirection === 'row' || cs.flexDirection === 'row-reverse'));
      if (!isRowOrContents) return { parent, before: child };
      child = parent;
      parent = parent.parentElement;
    }
    return settingsBtn?.parentElement ? { parent: settingsBtn.parentElement, before: settingsBtn } : null;
  }

  function ensureMounted() {
    const cfg = state.settings;
    const settingsBtn = document.querySelector('[data-testid="settings-button"]');
    const mountTarget = findCardMountTarget(settingsBtn);
    if (mountTarget) {
      const { parent, before } = mountTarget;
      let el = document.getElementById(WIDGET_ID);
      if (!cfg.masterEnabled || !cfg.showQuota) {
        el?.remove();
      } else {
        if (!el) {
          el = document.createElement('div');
          el.id = WIDGET_ID;
        }
        // 卡片节点会跨版本重注入复用，监听器必须"只绑一次且按标记判断"，
        // 否则旧版本留下的节点永远拿不到新的悬停/点击处理。
        if (!el.__agxBound) {
          el.__agxBound = true;
          el.addEventListener('click', (e) => {
            e.stopPropagation();
            if (typeof window.__antigravityXRefresh === 'function') {
              window.__antigravityXRefresh('refresh');
            }
          });
        }
        const moved = el.parentElement !== parent || el.nextElementSibling !== before;
        if (moved) {
          parent.insertBefore(el, before);
        }
        renderWidget(el, moved);
        // 重新插入后按最后一次指针位置校正悬停态，避免展开态丢失或卡住
        if (hoverPointer) applyHoverFromPointer();
      }
    }
    syncBeam();
    syncEnhancer();
    syncSkillBar();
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
      m.target?.id === ENHANCE_BTN_ID || m.target?.closest?.('#' + ENHANCE_BTN_ID) ||
      m.target?.id === ENHANCE_UNDO_ID || m.target?.closest?.('#' + ENHANCE_UNDO_ID) ||
      m.target?.id === SKILL_BAR_ID || m.target?.closest?.('#' + SKILL_BAR_ID)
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
  // 宿主切换浅色/深色时会改 body 的 class（theme-light ↔ theme-dark），
  // 这里单独监听属性变化，用 rAF 合并抖动，避免每次都走完整挂载。
  let schemeRaf = 0;
  const onSchemeChange = () => {
    if (schemeRaf) return;
    schemeRaf = requestAnimationFrame(() => {
      schemeRaf = 0;
      const el = document.getElementById(WIDGET_ID);
      const scheme = resolveScheme();
      if (el && el.dataset.scheme !== scheme) {
        el.dataset.scheme = scheme;
        renderWidget(el, true);
      }
    });
  };
  const schemeObserver = new MutationObserver(onSchemeChange);
  schemeObserver.observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] });
  const schemeMedia = window.matchMedia?.('(prefers-color-scheme: dark)');
  schemeMedia?.addEventListener?.('change', onSchemeChange);
  window.addEventListener('resize', scheduleMount);
  document.addEventListener('input', onComposerInput, true);
  document.addEventListener('scroll', scheduleEnhancePlace, true);
  document.addEventListener('mousemove', trackHover, true);
  const onPointerGone = () => {
    hoverPointer = null;
    const el = document.getElementById(WIDGET_ID);
    if (el?.dataset.hover) delete el.dataset.hover;
  };
  // 注意不能加 capture：mouseleave 不冒泡但会在捕获阶段把"离开任意子元素"的事件都送到 document，
  // 那样每次划过内部节点都会误清悬停态（表现为展开动画反复被打断）。
  document.addEventListener('mouseleave', onPointerGone);
  window.addEventListener('blur', onPointerGone);

  window.__antigravityXCleanup = () => {
    observer.disconnect();
    schemeObserver.disconnect();
    schemeMedia?.removeEventListener?.('change', onSchemeChange);
    if (schemeRaf) cancelAnimationFrame(schemeRaf);
    schemeRaf = 0;
    window.removeEventListener('resize', scheduleMount);
    document.removeEventListener('input', onComposerInput, true);
    document.removeEventListener('scroll', scheduleEnhancePlace, true);
    document.removeEventListener('mousemove', trackHover, true);
    document.removeEventListener('mouseleave', onPointerGone);
    window.removeEventListener('blur', onPointerGone);
    hoverPointer = null;
    if (enhancePlaceRaf) cancelAnimationFrame(enhancePlaceRaf);
    enhancePlaceRaf = null;
    if (enhanceFlashTimer) clearTimeout(enhanceFlashTimer);
    enhanceFlashTimer = null;
    if (beamRaf) cancelAnimationFrame(beamRaf);
    beamRaf = null;
    if (pendingModelEnhance) {
      clearTimeout(pendingModelEnhance.timer);
      pendingModelEnhance = null;
    }
    document.getElementById(BEAM_CANVAS_ID)?.remove();
    document.getElementById(ENHANCE_BTN_ID)?.remove();
    document.getElementById(ENHANCE_UNDO_ID)?.remove();
    document.getElementById(SKILL_BAR_ID)?.remove();
    if (skillNoteTimer) clearTimeout(skillNoteTimer);
    skillNoteTimer = null;
    document.getElementById(SETTINGS_NAV_ID)?.remove();
    document.getElementById(SETTINGS_PANEL_ID)?.remove();
    document.getElementById(UPDATE_TOAST_ID)?.remove();
    // 卡片整块移除，连同它身上的监听器一起销毁，避免旧版本的 hover/click 逻辑残留
    document.getElementById(WIDGET_ID)?.remove();
  };

  ensureMounted();
  return true;
})()`;

// 轻量健康探测：只读状态，不碰 DOM，用于判断"当前文档里挂载是否还在"。
const MOUNT_PROBE_EXPR = `(() => {
  const state = globalThis.__antigravityXState;
  return {
    version: state && typeof state.version === 'string' ? state.version : null,
    ready: document.readyState,
    href: String(location.href || '').slice(0, 200),
    card: Boolean(document.getElementById('antigravity-x-card')),
    hasData: Boolean(state && state.data)
  };
})()`;

// 常驻挂载脚本：交给 Chromium 在"每个新文档"的 document-start 自动执行，
// 页面重载、路由重建、渲染进程重建都由浏览器自己补挂，不再依赖 sidecar 的轮询时序。
// 用数组拼接而不是模板字符串，避免把前端脚本里的 ${...} 提前展开。
const MOUNT_BOOT_SOURCE = [
  '(() => {',
  '  if (globalThis.__antigravityXMountPending) return;',
  '  globalThis.__antigravityXMountPending = true;',
  '  const boot = () => {',
  '    globalThis.__antigravityXMountPending = false;',
  '    try {',
  INJECTED_CLIENT_SCRIPT,
  '    } catch (err) {',
  "      try { console.error('[AntigravityX] mount failed', err); } catch {}",
  '    }',
  '  };',
  "  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });",
  '  else boot();',
  '})();'
].join('\n');

// 注册前先在 Node 侧做一次语法校验：脚本拼错时宁可退回"只在附加时注入"，
// 也不要让宿主拿到一段非法脚本导致整页新文档都抛错。
const MOUNT_BOOT_VALID = (() => {
  try {
    new Function(MOUNT_BOOT_SOURCE);
    return true;
  } catch (err) {
    logLine(`mount: boot source syntax error, fallback to attach-only injection: ${err?.message || err}`);
    return false;
  }
})();

class CdpSession {
  constructor(wsUrl, onRefreshRequest) {
    this.wsUrl = wsUrl;
    this.onRefreshRequest = onRefreshRequest;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.ready = false;
    this.closed = false;
    this.scriptId = null;
    this.mounting = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener('open', async () => {
        try {
          await this.send('Runtime.enable');
          // Page 域用来注册常驻挂载脚本；个别目标不支持时降级为纯 Runtime 注入。
          await this.send('Page.enable').catch(() => {});
          await this.send('Runtime.addBinding', { name: '__antigravityXRefresh' });
          await this.send('Runtime.addBinding', { name: '__antigravityXCheckUpdate' });
          await this.send('Runtime.addBinding', { name: '__antigravityXSaveSettings' });
          await this.send('Runtime.addBinding', { name: '__antigravityXSetComposerText' });
          await this.send('Runtime.addBinding', { name: '__antigravityXEnhancePrompt' });
          await this.send('Runtime.addBinding', { name: '__antigravityXSkills' });
          await this.send('Runtime.addBinding', { name: '__antigravityXOpenUrl' });
          if (MOUNT_BOOT_VALID) {
            const registered = await this.send('Page.addScriptToEvaluateOnNewDocument', { source: MOUNT_BOOT_SOURCE })
              .catch((err) => {
                logLine(`mount: persistent registration failed: ${err?.message || err}`);
                return null;
              });
            this.scriptId = registered?.identifier || null;
            // 打上"最新版本"标记，让历史上残留的旧常驻脚本在新文档里自动退出
            await this.markBootVersion();
          }
          this.ready = true;
          await this.mount('attach');
          if (this.scriptId) logLine(`mount: persistent script registered (${this.scriptId})`);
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
        } else if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__antigravityXSkills') {
          void handleSkillsRequest(this, msg.params?.payload);
        } else if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__antigravityXOpenUrl') {
          openExternalUrl(msg.params?.payload);
        } else if (msg.method === 'Runtime.executionContextsCleared') {
          // 页面重载/导航后上下文被清空：常驻脚本会在新文档上自动挂载，
          // 这里只做一次延迟探测补齐（覆盖宿主没走到 document-start 的极端情况）。
          setTimeout(() => {
            if (this.closed) return;
            void this.ensureMounted().catch(() => {});
          }, 800);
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

  async pushSkills(payload) {
    if (!this.ready || !payload) return;
    await this.send('Runtime.evaluate', {
      expression: `window.__antigravityXSkillsResult?.(${JSON.stringify(payload)})`,
      returnByValue: true
    }).catch(() => {});
  }

  // 幂等挂载：前端脚本自带版本守卫，重复调用只有第一次真正挂载，
  // 挂载后立刻补推一次设置/模型/额度，避免重载后卡片空窗到下一个 20s 刷新。
  mount(reason = 'manual') {
    if (this.closed) return Promise.resolve(false);
    if (this.mounting) return this.mounting;
    this.mounting = (async () => {
      try {
        const res = await this.send('Runtime.evaluate', { expression: INJECTED_CLIENT_SCRIPT, returnByValue: true });
        if (res?.exceptionDetails) {
          throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'mount exception');
        }
        if (reason !== 'attach') logLine(`mount: re-mounted (${reason})`);
        await this.pushPayload();
        return true;
      } catch (err) {
        if (reason !== 'attach') logLine(`mount: failed (${reason}): ${err?.message || err}`);
        throw err;
      } finally {
        this.mounting = null;
      }
    })();
    return this.mounting;
  }

  async probe() {
    if (!this.ready) return null;
    const res = await this.send('Runtime.evaluate', { expression: MOUNT_PROBE_EXPR, returnByValue: true });
    return res?.result?.value || null;
  }

  // 健康探测：只在脚本版本不符（重载丢了挂载 / 插件升级）时补挂，
  // 避免每次轮询都把整段前端脚本重新执行一遍。
  async ensureMounted() {
    if (this.closed || !this.ready) return false;
    let probe = null;
    try {
      probe = await this.probe();
    } catch {
      return false;
    }
    if (!probe) return false;
    // 新文档还在加载：常驻脚本会在 DOMContentLoaded 自己挂，不必插手
    if (probe.ready === 'loading') return false;
    if (probe.version === WIDGET_VERSION) {
      // 版本对但页面刚重建（没有宿主数据）时补推一次，避免卡片停在"加载中"等下个刷新周期
      if (!probe.hasData) await this.pushPayload();
      return true;
    }
    return this.mount(`version ${probe.version || 'missing'} -> ${WIDGET_VERSION}`);
  }

  async pushPayload() {
    await this.pushSettings();
    if (latestModels.length) await this.pushModels(latestModels);
    if (latestQuota) await this.pushQuota(latestQuota);
  }

  // 页面里记下"当前最新版本"。每次版本更新都会多留一份常驻脚本（CDP 的注册 id 是会话级的，
  // 跨会话删不掉），旧脚本靠这个标记在新文档里直接退出，不再抢着挂载旧界面。
  async markBootVersion() {
    await this.send('Runtime.evaluate', {
      expression: `(() => { try { localStorage.setItem('antigravity-x-boot-version', ${JSON.stringify(WIDGET_VERSION)}); } catch {} })()`
    }).catch(() => {});
  }

  close() {
    this.closed = true;
    // 常驻脚本故意保留在页面里：侧车重启/断开期间界面仍能自己挂载，
    // 下次附加时由 pruneMountScripts 摘掉旧注册，不会累积。
    this.scriptId = null;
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
  const conversationId = String(req?.conversationId || '').trim();
  const projectId = String(req?.projectId || '').trim();
  if (!requestId || !text) {
    await session.pushEnhanceResult({ ok: false, requestId, reason: 'model' });
    return;
  }
  if (!claimScopedRequest('enhance-request.json', requestId, 15000)) {
    return;
  }
  try {
    const [modelsReady, wsInfo] = await Promise.all([
      latestModels.length ? Promise.resolve(latestModels) : fetchAvailableModels().catch(() => []),
      resolveSessionWorkspace(conversationId, projectId)
    ]);
    if (!latestModels.length && modelsReady.length) {
      latestModels = modelsReady;
      for (const s of sessions.values()) void s.pushModels(latestModels);
    }
    const chosen = resolveEnhanceModel(modelId, latestModels);
    const projectCtx = buildProjectContext(wsInfo.workspaceDir, text);
    const convCtx = buildConversationContext(conversationId, wsInfo.workspaceDir, wsInfo.title);
    const fullPrompt = buildEnhanceUserPrompt(text, projectCtx, convCtx);
    logLine(`enhance: model=${chosen.id}, proj=${projectCtx.length}c, conv=${convCtx.length}c`);

    const data = await callLanguageServer('GetModelResponse', {
      prompt: fullPrompt,
      model: chosen.model,
      systemPrompt: ENHANCE_SYSTEM_PROMPT
    }, 35000);
    const enhanced = cleanEnhancedOutput(data?.response);
    if (!enhanced) {
      logLine(`enhance: empty model response from ${chosen.id}`);
      await session.pushEnhanceResult({ ok: false, requestId, reason: 'model' });
      return;
    }

    // 写入前检查前端是否已被用户取消，或等待期间输入框被手动改动，避免覆盖用户新输入
    const active = (await session.send('Runtime.evaluate', {
      expression: `window.__antigravityXIsEnhanceActive?.(${JSON.stringify(requestId)}) ?? true`,
      returnByValue: true
    }).catch(() => null))?.result?.value;
    if (active === false) {
      logLine(`enhance: cancelled by user (${requestId}), skip write`);
      return;
    }
    const liveComposer = (await session.send('Runtime.evaluate', {
      expression: COMPOSER_READ_EXPR,
      returnByValue: true
    }).catch(() => null))?.result?.value;
    if (typeof liveComposer === 'string' && normalizeComposerText(liveComposer) !== normalizeComposerText(text)) {
      logLine(`enhance: composer edited while loading (${requestId}), skip overwrite`);
      await session.pushEnhanceResult({ ok: false, requestId, reason: 'stale' });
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

async function handleSkillsRequest(session, payload) {
  let req = {};
  try {
    req = JSON.parse(String(payload || '')) || {};
  } catch {
    req = {};
  }
  if (req.action === 'toggle') {
    // 宿主可能同时跑多个 sidecar 实例，用本次点击唯一的 requestId 去重，避免快速连续点击被吞
    const dedupKey = req.requestId ? `req:${req.requestId}` : `${req.id}:${req.enabled === true}`;
    if (!claimScopedRequest('skill-toggle.json', dedupKey, 2000)) return;
    const result = setSkillUnitEnabled(req.id, req.enabled === true);
    await session.pushSkills({ ...result, units: result.units || listSkillUnits(), requestId: req.requestId });
    return;
  }
  await session.pushSkills({ ok: true, units: listSkillUnits(), requestId: req.requestId });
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

function openExternalUrl(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!url.startsWith(REPO_URL)) return;
  if (!claimScopedRequest('open-url.json', url, 1500)) return;
  try {
    const child = process.platform === 'win32'
      ? spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true })
      : spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' });
    child.unref?.();
  } catch (err) {
    logLine(`open url failed: ${err?.message || err}`);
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
    logLine(`update ${kind} failed: ${err?.message || err}`);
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

const LOOPBACK_PAGE_RE = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//;

// 主窗口判定：应用 shell 走 / 或 /c/<会话>；插件 iframe、data: 占位页都不是挂载目标。
function isHubPage(target) {
  if (target?.type !== 'page') return false;
  if (!LOOPBACK_PAGE_RE.test(String(target?.url || ''))) return false;
  try {
    const { pathname } = new URL(target.url);
    return pathname === '/' || pathname.startsWith('/c/');
  } catch {
    return false;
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

  const candidates = (Array.isArray(targets) ? targets : []).filter(t =>
    t?.type === 'page' &&
    t?.webSocketDebuggerUrl &&
    LOOPBACK_PAGE_RE.test(t.url || '')
  );
  // 优先只挂主窗口；匹配不到时退回全部本地页面，保持旧行为不退化
  const hubs = candidates.filter(isHubPage);
  const validTargets = hubs.length ? hubs : candidates;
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
    const existing = sessions.get(t.id);
    if (existing) {
      if (existing.wsUrl !== t.webSocketDebuggerUrl) {
        existing.close();
        sessions.delete(t.id);
      } else {
        // 常驻脚本负责新文档；这里只做轻量健康探测，必要时补挂
        void existing.ensureMounted().catch(() => {});
        continue;
      }
    }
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
