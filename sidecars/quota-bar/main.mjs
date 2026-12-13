import { execFile, execFileSync, spawn } from 'node:child_process';
import {
  closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, readlinkSync, readSync, renameSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, normalize, relative } from 'node:path';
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
  composerBorderEnabled: true,
  composerBorderPalette: 'plasma',
  modelRailEnabled: true,
  skillBarEnabled: true,
  composerSkills: ['ponytail'],
  contextMenuEnhance: true,
  customOpenApps: [],
  sessionStatusEnhance: true,
  pendingAutoClearOnReply: true,
  pendingPresetNotes: ['待自测', '待确认', '等联调', '稍后跟进'],
  pendingTasks: {}
};

function inferCustomAppName(appPath) {
  const normalized = String(appPath || '').trim().replace(/[\\/]+$/, '');
  const base = normalized.split(/[\\/]/).pop() || normalized;
  return base.replace(/\.(app|exe|lnk|bat|cmd)$/i, '') || base;
}

function normalizeCustomOpenApps(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seenPaths = new Set();
  const seenIds = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    let appPath = String(item.path || '').trim();
    if (!appPath || appPath.includes('\0')) continue;
    if (appPath.startsWith('~/')) appPath = join(homedir(), appPath.slice(2));
    if (appPath.length > 1) appPath = appPath.replace(/[\\/]+$/, '');
    const dedupKey = process.platform === 'linux' ? appPath : appPath.toLowerCase();
    if (seenPaths.has(dedupKey)) continue;
    seenPaths.add(dedupKey);
    const name = String(item.name || '').trim() || inferCustomAppName(appPath);
    const target = ['file', 'url', 'all'].includes(item.target) ? item.target : 'file';
    let id = String(item.id || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (!id || seenIds.has(id)) {
      let h = 5381;
      for (let i = 0; i < dedupKey.length; i += 1) h = ((h * 33) ^ dedupKey.charCodeAt(i)) >>> 0;
      id = `capp-${h}`;
      while (seenIds.has(id)) id += 'x';
    }
    seenIds.add(id);
    out.push({ id, name, path: appPath, target });
  }
  return out;
}

function normalizePendingPresetNotes(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const clean = String(item || '').trim().slice(0, 48);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 24) break;
  }
  return out;
}

function normalizePendingTasks(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const now = Date.now();
  const entries = [];
  for (const [rawId, item] of Object.entries(raw)) {
    const cid = String(rawId || '').trim();
    if (!cid || cid.length > 128 || /[\0\r\n]/.test(cid)) continue;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const tag = typeof item.tag === 'string' ? item.tag.trim().slice(0, 40) : '';
    const note = typeof item.note === 'string' ? item.note.trim().slice(0, 200) : '';
    const createdAt = Number.isFinite(Number(item.createdAt)) && Number(item.createdAt) > 0 ? Number(item.createdAt) : now;
    const updatedAt = Number.isFinite(Number(item.updatedAt)) && Number(item.updatedAt) > 0 ? Number(item.updatedAt) : createdAt;
    const baselineUserInputMs = Number.isFinite(Number(item.baselineUserInputMs)) && Number(item.baselineUserInputMs) >= 0 ? Number(item.baselineUserInputMs) : 0;
    entries.push([cid, { tag, note, createdAt, updatedAt, baselineUserInputMs }]);
  }
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  const out = {};
  for (const [cid, val] of entries.slice(0, 200)) out[cid] = val;
  return out;
}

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

function extractWorkspaceFromSummary(entry) {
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
}

let latestWorkspaces = { byConversation: {}, byProject: {}, list: [] };
let lastWorkspacesSig = '';

async function fetchWorkspaceMap() {
  const data = await callLanguageServer('GetAllCascadeTrajectories', {}, 4000);
  const summaries = data?.trajectorySummaries;
  if (!summaries || typeof summaries !== 'object') return latestWorkspaces;

  const byConversation = {};
  const byProject = {};
  const projectEntries = [];
  const listSet = new Set();

  for (const [convId, entry] of Object.entries(summaries)) {
    const ws = extractWorkspaceFromSummary(entry);
    if (!ws) continue;
    byConversation[convId] = ws;
    listSet.add(ws);
    const pid = String(entry?.trajectoryMetadata?.projectId || '').trim();
    if (pid) {
      projectEntries.push({ pid, ws, mtime: String(entry?.lastModifiedTime || '') });
    }
  }

  projectEntries.sort((a, b) => b.mtime.localeCompare(a.mtime));
  for (const item of projectEntries) {
    if (!byProject[item.pid]) byProject[item.pid] = item.ws;
  }

  const list = [...listSet].sort((a, b) => b.length - a.length);
  const next = { byConversation, byProject, list };
  const sig = JSON.stringify(next);
  if (sig !== lastWorkspacesSig) {
    latestWorkspaces = next;
    lastWorkspacesSig = sig;
  }
  return latestWorkspaces;
}

async function resolveSessionWorkspace(conversationId, projectId) {
  try {
    const data = await callLanguageServer('GetAllCascadeTrajectories', {}, 4000);
    const summaries = data?.trajectorySummaries;
    if (!summaries || typeof summaries !== 'object') return { workspaceDir: '', title: '' };

    if (conversationId && summaries[conversationId]) {
      const cur = summaries[conversationId];
      const title = String(cur?.annotations?.title || cur?.summary || '').trim();
      const workspaceDir = extractWorkspaceFromSummary(cur);
      if (workspaceDir || title) return { workspaceDir, title };
    }
    if (projectId) {
      const matched = Object.values(summaries)
        .filter(s => s?.trajectoryMetadata?.projectId === projectId)
        .sort((a, b) => String(b?.lastModifiedTime || '').localeCompare(String(a?.lastModifiedTime || '')));
      for (const entry of matched) {
        const workspaceDir = extractWorkspaceFromSummary(entry);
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
  ['gemini-quota-widget-style', 'gemini-quota-card', 'gemini-quota-working-beam', 'gemini-quota-settings-nav', 'gemini-quota-settings-panel',
   'antigravity-x-working-beam', 'antigravity-x-composer-border', 'antigravity-x-model-rail-wrap',
   'antigravity-x-model-popover', 'antigravity-x-max-thinking-badge', 'antigravity-x-rail-shockwave',
   'antigravity-x-enhance-btn', 'antigravity-x-enhance-undo', 'antigravity-x-skill-bar',
   'antigravity-x-context-menu', 'antigravity-x-ctx-toast',
   'antigravity-x-pending-tooltip', 'antigravity-x-pending-popover', 'antigravity-x-pending-menu']
    .forEach((id) => document.getElementById(id)?.remove());
  document.querySelectorAll('[data-agx-owned="true"]').forEach((el) => el.remove());
  document.querySelectorAll('[data-agx-native-model="hidden"]').forEach((el) => el.removeAttribute('data-agx-native-model'));
  document.querySelectorAll('[data-agx-status], [data-agx-pending]').forEach((el) => {
    el.removeAttribute('data-agx-status');
    el.removeAttribute('data-agx-pending');
  });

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
  const COMPOSER_BORDER_ID = 'antigravity-x-composer-border';
  const MODEL_RAIL_WRAP_ID = 'antigravity-x-model-rail-wrap';
  const MODEL_POPOVER_ID = 'antigravity-x-model-popover';
  const EFFORT_POPOVER_ID = 'antigravity-x-effort-popover';
  const MAX_BADGE_ID = 'antigravity-x-max-thinking-badge';
  const RAIL_SHOCKWAVE_ID = 'antigravity-x-rail-shockwave';
  const CONTEXT_MENU_ID = 'antigravity-x-context-menu';
  const CONTEXT_TOAST_ID = 'antigravity-x-ctx-toast';
  const PENDING_TOOLTIP_ID = 'antigravity-x-pending-tooltip';
  const PENDING_POPOVER_ID = 'antigravity-x-pending-popover';
  const PENDING_MENU_ID = 'antigravity-x-pending-menu';
  const CTX_INDICATOR_SYNCED_KEY = 'antigravity-x-ctx-indicator-synced';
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
      cardThemePlasma: '紫金',
      cardThemeStellar: '星途',
      cardThemeGlacier: '冰川',
      cardThemeSunset: '暮霞',
      cardThemeCyber: '赛博',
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
      palettePlasma: '紫金',
      composerBorderLabel: '输入框边框',
      composerBorderDesc: '为输入框常驻显示柔和彩色呼吸边框，AI 工作中自动让位给流光动画。',
      composerBorderPaletteLabel: '边框配色',
      modelRailLabel: '模型与思考强度分离',
      modelRailDesc: '在输入框左下角分别通过独立弹窗选择模型与思考强度；开启时自动静默打开系统「上下文与配额指示器」。',
      modelPickerTitle: '选择模型',
      effortPickerTitle: '思考强度',
      modelRailFallback: '未自动匹配到原生选项，已展开原生列表',
      orchestratorPrimaryPrefix: '主模型',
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
      skillFailed: '切换失败，请重试',
      ctxMenuLabel: '右键扩展增强',
      ctxMenuDesc: '右键点击对话里的文件或网页链接时，弹出增强菜单选择用本机开发软件、浏览器或访达打开；按住 Shift 右键可打开原菜单。',
      ctxOpenDefault: '系统默认打开',
      ctxOpenDefaultBrowser: '默认浏览器打开',
      ctxRevealFinder: '在访达中显示',
      ctxRevealExplorer: '在文件资源管理器中显示',
      ctxRevealLinux: '在文件管理器中显示',
      ctxOpenDirFinder: '在访达中打开',
      ctxOpenDirExplorer: '在文件资源管理器中打开',
      ctxOpenDirLinux: '在文件管理器中打开',
      ctxOpenTerminal: '在终端中打开目录',
      ctxOpenTerminalIn: '在 {app} 中打开目录',
      ctxCopyPath: '复制路径',
      ctxCopyRelPath: '复制相对路径',
      ctxCopyName: '复制文件名',
      ctxCopyLink: '复制链接',
      ctxCopySelection: '复制选中内容',
      ctxShiftHint: 'Shift + 右键打开原菜单',
      ctxAddOpenWith: '增加打开方式',
      ctxCopiedPath: '已复制路径',
      ctxCopiedRelPath: '已复制相对路径',
      ctxCopiedName: '已复制文件名',
      ctxCopiedLink: '已复制链接',
      ctxCopiedText: '已复制选中内容',
      ctxNotFound: '本地未找到该文件',
      ctxOpenFailed: '打开失败，请重试',
      ctxDirLabel: '目录',
      ctxBadgeRec: '推荐',
      ctxCustomLabel: '自定义打开方式',
      ctxCustomDesc: '添加任意本机软件，将在右键菜单顶部置顶显示。',
      ctxCustomPick: '添加软件',
      ctxCustomPicking: '选择中…',
      ctxCustomPickFailed: '未打开系统选择框，请重试',
      ctxCustomSearchPlaceholder: '搜索本机已安装软件名称或路径…',
      ctxCustomManualTitle: '或填写任意程序路径',
      ctxCustomNamePlaceholder: '显示名称（选填）',
      ctxCustomPathPlaceholder: '/Applications/Typora.app',
      ctxCustomSubmit: '添加',
      ctxCustomEmpty: '暂未添加自定义软件；点击「添加软件」加入',
      ctxCustomPickerEmpty: '没有匹配的本机软件',
      ctxCustomPathRequired: '请先填写软件路径',
      ctxCustomPathNotFound: '未找到该路径对应的软件，请检查后重试',
      ctxCustomExists: '该软件已在自定义列表中',
      ctxCustomAdded: '已添加到自定义打开方式',
      ctxTargetFile: '文件',
      ctxTargetUrl: '网页',
      ctxTargetAll: '全部',
      sessionStatusLabel: '会话状态高亮与待处理标记',
      sessionStatusDesc: '为左侧会话列表显示运行中、待确认、已完成及待处理状态色彩与动效，并在主输入框右下角提供待处理标记按钮。',
      pendingAutoClearLabel: '回复后自动清理待处理标记',
      pendingAutoClearDescOn: '开启时：用户在当前对话发送新回复后，自动清理该会话的待处理标记。',
      pendingAutoClearDescOff: '关闭时：待处理标记永不自动清理，需通过按钮或右键菜单手动清理。',
      pendingPresetLabel: '预设标签备注',
      pendingPresetDesc: '标记会话为待处理时，弹窗内提供的一键快捷备注标签。',
      pendingPresetPlaceholder: '输入预设备注标签（如：待自测）…',
      pendingPresetEmpty: '暂无预设备注；在上方输入并添加',
      pendingMarkBtnTip: '标记为待处理并添加备注',
      pendingMarkedBtnTip: '已标记待处理（点击编辑或清理）',
      pendingPopoverTitle: '待处理备注',
      pendingPresetsTitle: '快速选择预设',
      pendingInputPlaceholder: '填写备注内容（选填）…',
      pendingSaveBtn: '保存',
      pendingClearBtn: '清理标记',
      pendingSettingsBtn: '设置',
      pendingBadgeTitle: '待处理',
      pendingNoNote: '已标记为待处理（暂无备注）',
      pendingMenuEdit: '编辑待处理备注',
      pendingMenuClear: '清理待处理标记',
      pendingClearAllHint: 'Shift + 右键打开原菜单'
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
      cardThemePlasma: 'Plasma',
      cardThemeStellar: 'Stellar',
      cardThemeGlacier: 'Glacier',
      cardThemeSunset: 'Sunset',
      cardThemeCyber: 'Cyber',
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
      palettePlasma: 'Plasma',
      composerBorderLabel: 'Composer Border',
      composerBorderDesc: 'Show a subtle colored breathing border around the input box; yields automatically to working glow.',
      composerBorderPaletteLabel: 'Border Palette',
      modelRailLabel: 'Split Model & Reasoning Picker',
      modelRailDesc: 'Pick model and reasoning effort from separate popovers in the composer; silently enables the native Context & Quota Indicator when turned on.',
      modelPickerTitle: 'Select Model',
      effortPickerTitle: 'Reasoning Effort',
      modelRailFallback: 'Opened native model menu',
      orchestratorPrimaryPrefix: 'Primary',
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
      skillFailed: 'Switch failed, please retry',
      ctxMenuLabel: 'Context Menu Enhancement',
      ctxMenuDesc: 'Right-click files or web links in conversations to open with local editors, browsers, or Finder; hold Shift + Right-Click for the native menu.',
      ctxOpenDefault: 'Open with Default App',
      ctxOpenDefaultBrowser: 'Open in Default Browser',
      ctxRevealFinder: 'Reveal in Finder',
      ctxRevealExplorer: 'Show in File Explorer',
      ctxRevealLinux: 'Show in File Manager',
      ctxOpenDirFinder: 'Open in Finder',
      ctxOpenDirExplorer: 'Open in File Explorer',
      ctxOpenDirLinux: 'Open in File Manager',
      ctxOpenTerminal: 'Open Folder in Terminal',
      ctxOpenTerminalIn: 'Open Folder in {app}',
      ctxCopyPath: 'Copy Path',
      ctxCopyRelPath: 'Copy Relative Path',
      ctxCopyName: 'Copy File Name',
      ctxCopyLink: 'Copy Link',
      ctxCopySelection: 'Copy Selection',
      ctxShiftHint: 'Shift + Right-Click for native menu',
      ctxAddOpenWith: 'Add Open With…',
      ctxCopiedPath: 'Path copied',
      ctxCopiedRelPath: 'Relative path copied',
      ctxCopiedName: 'File name copied',
      ctxCopiedLink: 'Link copied',
      ctxCopiedText: 'Selection copied',
      ctxNotFound: 'File not found on disk',
      ctxOpenFailed: 'Failed to open, please try again',
      ctxDirLabel: 'Folder',
      ctxBadgeRec: 'Best',
      ctxCustomLabel: 'Custom Open With',
      ctxCustomDesc: 'Add any local application to pin it at the top of the context menu.',
      ctxCustomPick: 'Add App',
      ctxCustomPicking: 'Picking…',
      ctxCustomPickFailed: 'Could not open picker, please try again',
      ctxCustomSearchPlaceholder: 'Search installed apps by name or path…',
      ctxCustomManualTitle: 'Or add by executable / .app path',
      ctxCustomNamePlaceholder: 'Display name (optional)',
      ctxCustomPathPlaceholder: '/Applications/Typora.app',
      ctxCustomSubmit: 'Add',
      ctxCustomEmpty: 'No custom apps added yet; click Add App to add one',
      ctxCustomPickerEmpty: 'No matching installed apps',
      ctxCustomPathRequired: 'Please enter an application path',
      ctxCustomPathNotFound: 'Application not found at that path',
      ctxCustomExists: 'This application is already in the list',
      ctxCustomAdded: 'Added to Custom Open With',
      ctxTargetFile: 'Files',
      ctxTargetUrl: 'Links',
      ctxTargetAll: 'All',
      sessionStatusLabel: 'Session Status & Pending Markers',
      sessionStatusDesc: 'Highlight sidebar conversations with distinct colors and animations for running, waiting, completed, and pending states, plus a composer pending-marker button.',
      pendingAutoClearLabel: 'Auto-clear pending on reply',
      pendingAutoClearDescOn: 'When enabled: automatically clears the pending marker after you send a reply in that conversation.',
      pendingAutoClearDescOff: 'When disabled: pending markers persist until you clear them manually.',
      pendingPresetLabel: 'Preset Tag Notes',
      pendingPresetDesc: 'Quick-pick note chips shown in the popover when marking a conversation as pending.',
      pendingPresetPlaceholder: 'Enter preset tag note (e.g. To Test)…',
      pendingPresetEmpty: 'No preset notes yet; add one above',
      pendingMarkBtnTip: 'Mark as pending with note',
      pendingMarkedBtnTip: 'Marked as pending (click to edit or clear)',
      pendingPopoverTitle: 'Pending Note',
      pendingPresetsTitle: 'Quick Presets',
      pendingInputPlaceholder: 'Add a note (optional)…',
      pendingSaveBtn: 'Save',
      pendingClearBtn: 'Clear Marker',
      pendingSettingsBtn: 'Settings',
      pendingBadgeTitle: 'Pending',
      pendingNoNote: 'Marked as pending (no note)',
      pendingMenuEdit: 'Edit Pending Note',
      pendingMenuClear: 'Clear Pending Marker',
      pendingClearAllHint: 'Shift + Right-Click for native menu'
    }
  };

  const PALETTES = [
    { id: 'stellar', labelKey: 'paletteStellar', colors: ['#3b82f6', '#06b6d4', '#10b981', '#f59e0b', '#ec4899'] },
    { id: 'glacier', labelKey: 'paletteGlacier', colors: ['#38bdf8', '#0ea5e9', '#67e8f9', '#818cf8'] },
    { id: 'sunset', labelKey: 'paletteSunset', colors: ['#fb923c', '#f43f5e', '#d946ef', '#8b5cf6'] },
    { id: 'cyber', labelKey: 'paletteCyber', colors: ['#00f5d4', '#00bbf9', '#9b5de5', '#f15bb5'] }
  ];

  const BORDER_PALETTES = [
    { id: 'plasma', labelKey: 'palettePlasma', colors: ['#6366f1', '#a855f7', '#f59e0b'] },
    ...PALETTES
  ];

  // 卡片背景主题：保留素光/极光两款经典风格，新增与输入框边框同源的 5 套配色风格。
  // 每个主题只是一组 CSS 变量（见样式表里的 [data-theme="..."] 规则），切换时无需重建 DOM。
  const CARD_THEMES = [
    { id: 'plain', labelKey: 'cardThemePlain', preview: 'linear-gradient(150deg,#f3f5fa,#e5e9f1)' },
    { id: 'aurora', labelKey: 'cardThemeAurora', preview: 'linear-gradient(135deg,#dfe2ff,#dff3ef)' },
    { id: 'plasma', labelKey: 'cardThemePlasma', preview: 'linear-gradient(135deg,#6366f1,#a855f7,#f59e0b)' },
    { id: 'stellar', labelKey: 'cardThemeStellar', preview: 'linear-gradient(135deg,#3b82f6,#06b6d4,#10b981,#f59e0b,#ec4899)' },
    { id: 'glacier', labelKey: 'cardThemeGlacier', preview: 'linear-gradient(135deg,#38bdf8,#0ea5e9,#67e8f9,#818cf8)' },
    { id: 'sunset', labelKey: 'cardThemeSunset', preview: 'linear-gradient(135deg,#fb923c,#f43f5e,#d946ef,#8b5cf6)' },
    { id: 'cyber', labelKey: 'cardThemeCyber', preview: 'linear-gradient(135deg,#101524 12%,#00f5d4 52%,#9b5de5 78%,#f15bb5)' }
  ];
  const LEGACY_CARD_THEME_MAP = { neon: 'cyber', glass: 'stellar', coral: 'sunset', grid: 'glacier' };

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
    composerBorderEnabled: true,
    composerBorderPalette: 'plasma',
    modelRailEnabled: true,
    autoCheckUpdate: true,
    enhancePrompt: true,
    enhanceModel: 'auto',
    skillBarEnabled: true,
    composerSkills: ['ponytail'],
    contextMenuEnhance: true,
    customOpenApps: [],
    sessionStatusEnhance: true,
    pendingAutoClearOnReply: true,
    pendingPresetNotes: ['待自测', '待确认', '等联调', '稍后跟进'],
    pendingTasks: {}
  };

  function normalizePendingPresetNotesClient(raw, langSetting) {
    if (!Array.isArray(raw)) {
      return resolveLang(langSetting) === 'en'
        ? ['To Test', 'Needs Confirm', 'Awaiting Sync', 'Follow Up']
        : ['待自测', '待确认', '等联调', '稍后跟进'];
    }
    const out = [];
    const seen = new Set();
    for (const item of raw) {
      const clean = String(item || '').trim().slice(0, 48);
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
      if (out.length >= 24) break;
    }
    return out;
  }

  function normalizePendingTasksClient(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const now = Date.now();
    const entries = [];
    for (const [rawId, item] of Object.entries(raw)) {
      const cid = String(rawId || '').trim();
      if (!cid || cid.length > 128) continue;
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const tag = typeof item.tag === 'string' ? item.tag.trim().slice(0, 40) : '';
      const note = typeof item.note === 'string' ? item.note.trim().slice(0, 200) : '';
      const createdAt = Number.isFinite(Number(item.createdAt)) && Number(item.createdAt) > 0 ? Number(item.createdAt) : now;
      const updatedAt = Number.isFinite(Number(item.updatedAt)) && Number(item.updatedAt) > 0 ? Number(item.updatedAt) : createdAt;
      const baselineUserInputMs = Number.isFinite(Number(item.baselineUserInputMs)) && Number(item.baselineUserInputMs) >= 0 ? Number(item.baselineUserInputMs) : 0;
      entries.push([cid, { tag, note, createdAt, updatedAt, baselineUserInputMs }]);
    }
    entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    const out = {};
    for (const [cid, val] of entries.slice(0, 200)) out[cid] = val;
    return out;
  }

  function normalizeCustomOpenAppsClient(raw) {
    if (!Array.isArray(raw)) return [];
    const bs = String.fromCharCode(92);
    const out = [];
    const seen = new Set();
    const seenIds = new Set();
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      let p = String(item.path || '').trim();
      if (!p || p.includes(String.fromCharCode(0))) continue;
      let normalized = p.split(bs).join('/');
      while (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1);
      if (p.length > 1) {
        while (p.length > 1 && (p.endsWith('/') || p.endsWith(bs))) p = p.slice(0, -1);
      }
      const key = normalized.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const base = normalized.split('/').pop() || normalized;
      const inferred = base.replace(/\.(app|exe|lnk|bat|cmd)$/i, '') || base;
      const name = String(item.name || '').trim() || inferred;
      const target = ['file', 'url', 'all'].includes(item.target) ? item.target : 'file';
      let id = String(item.id || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
      if (!id || seenIds.has(id)) {
        let h = 5381;
        for (let i = 0; i < key.length; i += 1) h = ((h * 33) ^ key.charCodeAt(i)) >>> 0;
        id = 'capp-' + h;
        while (seenIds.has(id)) id += 'x';
      }
      seenIds.add(id);
      out.push({ id, name, path: p, target });
    }
    return out;
  }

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
      cardTheme: (() => {
        const mapped = LEGACY_CARD_THEME_MAP[source.cardTheme] || source.cardTheme;
        return CARD_THEMES.some(th => th.id === mapped) ? mapped : 'plain';
      })(),
      panelStyle: source.panelStyle === 'classic' ? 'classic' : 'tab',
      beamEnabled: source.beamEnabled !== false,
      beamSpeed: typeof source.beamSpeed === 'number' && Number.isFinite(source.beamSpeed)
        ? Math.max(0.3, Math.min(2.5, Math.round(source.beamSpeed * 10) / 10))
        : 1.0,
      beamPalette: PALETTES.some(p => p.id === source.beamPalette) ? source.beamPalette : 'stellar',
      composerBorderEnabled: source.composerBorderEnabled !== false,
      composerBorderPalette: BORDER_PALETTES.some(p => p.id === source.composerBorderPalette) ? source.composerBorderPalette : 'plasma',
      modelRailEnabled: source.modelRailEnabled !== false,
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
        : [...DEFAULT_SETTINGS.composerSkills],
      contextMenuEnhance: source.contextMenuEnhance !== false,
      customOpenApps: normalizeCustomOpenAppsClient(source.customOpenApps),
      sessionStatusEnhance: source.sessionStatusEnhance !== false,
      pendingAutoClearOnReply: source.pendingAutoClearOnReply !== false,
      pendingPresetNotes: normalizePendingPresetNotesClient(source.pendingPresetNotes, source.language),
      pendingTasks: normalizePendingTasksClient(source.pendingTasks)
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
    /* ---- 七套背景主题（2 套保留经典 + 5 套输入框边框同源风格） ---- */
    #\${WIDGET_ID}[data-theme] { position: relative; isolation: isolate; --agx-radius: 16px; padding: 10px 11px; }
    #\${WIDGET_ID}[data-theme] > * { position: relative; z-index: 2; }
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
    #\${WIDGET_ID}[data-theme="plasma"] {
      --agx-surface:
        radial-gradient(115% 88% at 6% -6%, rgba(99,102,241,.16), transparent 58%),
        radial-gradient(110% 85% at 100% 106%, rgba(245,158,11,.14), transparent 58%),
        linear-gradient(155deg, #fbfaff 0%, #f1eefb 100%);
      --agx-edge: transparent;
      --agx-shadow: 0 14px 28px -18px rgba(99,102,241,.34), 0 3px 10px -4px rgba(245,158,11,.16), inset 0 1px 0 rgba(255,255,255,.95);
      --agx-ink: #2b2740; --agx-ink-2: #57506e; --agx-ink-3: #8d86a4;
      --agx-divider: rgba(99,102,241,.18);
      --agx-tabs-bg: rgba(99,102,241,.08);
      --agx-tabs-shadow: inset 0 1px 2px rgba(67,56,202,.12);
      --agx-ind-bg: linear-gradient(180deg, #ffffff, #f6f3ff);
      --agx-ind-shadow: 0 2px 6px -1px rgba(99,102,241,.24), inset 0 1px 0 #fff;
      --agx-track-bg: rgba(99,102,241,.1);
      --agx-track-shadow: inset 0 1.5px 3px rgba(67,56,202,.14);
      --agx-fill-shadow: inset 0 1px 0 rgba(255,255,255,.48), 0 1px 4px -1px rgba(67,56,202,.2);
    }
    #\${WIDGET_ID}[data-theme="plasma"]::after {
      content: ""; position: absolute; inset: 0; border-radius: inherit; padding: 1.5px; z-index: 1; pointer-events: none;
      background: linear-gradient(135deg, rgba(99,102,241,.72), rgba(168,85,247,.58), rgba(245,158,11,.68));
      -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
      -webkit-mask-composite: xor;
      mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
      mask-composite: exclude;
    }
    #\${WIDGET_ID}[data-theme="stellar"] {
      --agx-surface:
        radial-gradient(90% 105% at 10% 10%, rgba(59,130,246,.16), transparent 62%),
        radial-gradient(90% 105% at 92% 94%, rgba(16,185,129,.14), transparent 62%),
        linear-gradient(160deg, rgba(255,255,255,.86), rgba(248,251,255,.66));
      --agx-edge: transparent;
      --agx-shadow: 0 16px 32px -18px rgba(38,65,130,.36), 0 2px 6px rgba(38,65,130,.06), inset 0 1px 0 rgba(255,255,255,.96);
      --agx-ink: #1f2a44; --agx-ink-2: #4b5875; --agx-ink-3: #818da8;
      --agx-divider: rgba(59,130,246,.18);
      --agx-tabs-bg: rgba(255,255,255,.56);
      --agx-tabs-shadow: inset 0 1px 2px rgba(30,58,138,.1);
      --agx-ind-bg: #ffffff;
      --agx-ind-shadow: 0 2px 6px -1px rgba(30,58,138,.2);
      --agx-track-bg: rgba(255,255,255,.64);
      --agx-track-shadow: inset 0 1px 2.5px rgba(30,58,138,.14), inset 0 -1px 0 rgba(255,255,255,.9);
      --agx-fill-shadow: inset 0 1px 0 rgba(255,255,255,.5), 0 2px 8px -2px rgba(16,163,74,.4);
      backdrop-filter: blur(14px) saturate(1.45);
      overflow: hidden;
    }
    #\${WIDGET_ID}[data-theme="stellar"]::before {
      content: ""; position: absolute; top: 0; left: 14px; right: 14px; height: 2.5px;
      border-radius: 0 0 999px 999px; z-index: 3; pointer-events: none;
      background: linear-gradient(90deg, #3b82f6, #06b6d4, #10b981, #f59e0b, #ec4899);
      opacity: .9;
    }
    #\${WIDGET_ID}[data-theme="stellar"]::after {
      content: ""; position: absolute; inset: 0; border-radius: inherit; padding: 1.25px; z-index: 1; pointer-events: none;
      background: linear-gradient(135deg, rgba(59,130,246,.56), rgba(6,182,212,.45), rgba(16,185,129,.48), rgba(245,158,11,.45), rgba(236,72,153,.52));
      -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
      -webkit-mask-composite: xor;
      mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
      mask-composite: exclude;
    }
    #\${WIDGET_ID}[data-theme="glacier"] {
      --agx-surface:
        repeating-linear-gradient(135deg, rgba(56,189,248,.035) 0 1px, transparent 1px 11px),
        radial-gradient(110% 85% at 10% -10%, rgba(103,232,249,.34), transparent 58%),
        radial-gradient(100% 85% at 96% 106%, rgba(129,140,248,.2), transparent 60%),
        linear-gradient(164deg, #f9fdff 0%, #ebf6ff 56%, #e3efff 100%);
      --agx-edge: transparent;
      --agx-shadow: 0 14px 28px -18px rgba(14,165,233,.38), 0 2px 8px -2px rgba(56,189,248,.16), inset 0 1.5px 0 rgba(255,255,255,.98);
      --agx-ink: #163047; --agx-ink-2: #3d5b75; --agx-ink-3: #7590aa;
      --agx-divider: rgba(14,165,233,.2);
      --agx-tabs-bg: rgba(14,165,233,.09);
      --agx-tabs-shadow: inset 0 1px 2px rgba(3,105,161,.11);
      --agx-ind-bg: linear-gradient(180deg, #ffffff, #eef9ff);
      --agx-ind-shadow: 0 2px 6px -1px rgba(14,165,233,.24), inset 0 1px 0 #fff;
      --agx-track-bg: rgba(14,165,233,.11);
      --agx-track-shadow: inset 0 1.5px 3px rgba(3,105,161,.15);
      --agx-fill-shadow: inset 0 1px 0 rgba(255,255,255,.55), 0 1px 4px -1px rgba(3,105,161,.2);
    }
    #\${WIDGET_ID}[data-theme="glacier"]::after {
      content: ""; position: absolute; inset: 0; border-radius: inherit; padding: 1.5px; z-index: 1; pointer-events: none;
      background: linear-gradient(135deg, rgba(103,232,249,.78), rgba(14,165,233,.62), rgba(129,140,248,.68));
      -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
      -webkit-mask-composite: xor;
      mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
      mask-composite: exclude;
    }
    #\${WIDGET_ID}[data-theme="sunset"] {
      --agx-surface:
        radial-gradient(115% 88% at 6% -6%, rgba(251,146,60,.2), transparent 58%),
        radial-gradient(110% 85% at 100% 106%, rgba(139,92,246,.16), transparent 60%),
        linear-gradient(156deg, #fffaf6 0%, #fff1f2 55%, #f9effc 100%);
      --agx-edge: transparent;
      --agx-shadow: 0 14px 28px -18px rgba(244,63,94,.34), 0 3px 10px -4px rgba(139,92,246,.16), inset 0 1px 0 rgba(255,255,255,.96);
      --agx-ink: #4a2a35; --agx-ink-2: #724b58; --agx-ink-3: #a67d8a;
      --agx-divider: rgba(244,63,94,.18);
      --agx-pct-ok: #0d9468; --agx-pct-warn: #c76208; --agx-pct-bad: #d43248;
      --agx-tabs-bg: rgba(244,63,94,.08);
      --agx-tabs-shadow: inset 0 1px 2px rgba(136,19,55,.11);
      --agx-ind-bg: linear-gradient(180deg, #ffffff, #fff4f6);
      --agx-ind-shadow: 0 2px 6px -1px rgba(244,63,94,.22), inset 0 1px 0 #fff;
      --agx-track-bg: rgba(244,63,94,.1);
      --agx-track-shadow: inset 0 1.5px 3px rgba(136,19,55,.13);
      --agx-fill-shadow: inset 0 1px 0 rgba(255,255,255,.5), 0 1px 4px -1px rgba(136,19,55,.18);
    }
    #\${WIDGET_ID}[data-theme="sunset"]::after {
      content: ""; position: absolute; inset: 0; border-radius: inherit; padding: 1.5px; z-index: 1; pointer-events: none;
      background: linear-gradient(135deg, rgba(251,146,60,.72), rgba(244,63,94,.62), rgba(217,70,239,.56), rgba(139,92,246,.64));
      -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
      -webkit-mask-composite: xor;
      mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
      mask-composite: exclude;
    }
    #\${WIDGET_ID}[data-theme="cyber"] {
      --agx-surface:
        radial-gradient(circle, rgba(0,245,212,.11) .85px, transparent 1px) 0 0 / 10px 10px,
        radial-gradient(110% 85% at 4% -4%, rgba(0,245,212,.22), transparent 56%),
        radial-gradient(110% 85% at 102% 106%, rgba(241,91,181,.22), transparent 58%),
        linear-gradient(155deg, #101524 0%, #171d35 100%);
      --agx-edge: transparent;
      --agx-shadow: 0 16px 32px -16px rgba(0,187,249,.36), 0 4px 14px -4px rgba(155,93,229,.28), inset 0 1px 0 rgba(255,255,255,.12);
      --agx-ink: #eef6ff; --agx-ink-2: #bac8e2; --agx-ink-3: #8394b8;
      --agx-divider: rgba(0,245,212,.18);
      --agx-tabs-bg: rgba(255,255,255,.06);
      --agx-tabs-shadow: inset 0 1px 3px rgba(0,0,0,.52);
      --agx-track-bg: rgba(255,255,255,.08);
      --agx-track-shadow: inset 0 1.5px 3px rgba(0,0,0,.55);
      --agx-fill-shadow: 0 0 10px rgba(0,245,212,.38), inset 0 1px 0 rgba(255,255,255,.45);
      --agx-pct-ok: #00f5d4; --agx-pct-warn: #fbbf24; --agx-pct-bad: #ff5d8f;
      --agx-pct-muted: #8fa1c4;
      --agx-fill-ok: linear-gradient(90deg, #00f5d4, #0ea5e9);
      --agx-fill-warn: linear-gradient(90deg, #fde047, #f59e0b);
      --agx-fill-bad: linear-gradient(90deg, #ff6b9d, #e11d48);
    }
    #\${WIDGET_ID}[data-theme="cyber"]::after {
      content: ""; position: absolute; inset: 0; border-radius: inherit; padding: 1.5px; z-index: 1; pointer-events: none;
      background: linear-gradient(135deg, rgba(0,245,212,.82), rgba(0,187,249,.72), rgba(155,93,229,.72), rgba(241,91,181,.78));
      -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
      -webkit-mask-composite: xor;
      mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
      mask-composite: exclude;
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
    /* 紫金 → 深紫墨底，保留紫金角晕与细边 */
    #\${WIDGET_ID}[data-scheme="dark"][data-theme="plasma"] {
      --agx-surface:
        radial-gradient(115% 88% at 6% -6%, rgba(99,102,241,.28), transparent 58%),
        radial-gradient(110% 85% at 100% 106%, rgba(245,158,11,.22), transparent 58%),
        linear-gradient(155deg, #211c34 0%, #181629 100%);
      --agx-shadow: 0 14px 28px -18px rgba(0,0,0,.7), 0 3px 10px -4px rgba(139,92,246,.22), inset 0 1px 0 rgba(255,255,255,.09);
      --agx-ink: #f1efff; --agx-ink-2: #bab5d4; --agx-ink-3: #908ab0;
      --agx-divider: rgba(167,139,250,.22);
      --agx-tabs-bg: rgba(255,255,255,.07);
      --agx-tabs-shadow: inset 0 1px 2px rgba(0,0,0,.45);
      --agx-track-bg: rgba(255,255,255,.09);
      --agx-track-shadow: inset 0 1.5px 3px rgba(0,0,0,.45);
      --agx-fill-shadow: inset 0 1px 0 rgba(255,255,255,.25), 1px 1px 4px rgba(0,0,0,.35);
      --agx-pct-ok: #4ade80; --agx-pct-warn: #fbbf24; --agx-pct-bad: #fb7185;
      --agx-pct-muted: #bab5d4;
    }
    /* 星途 → 半透明深空玻璃，解决深侧栏透暗底时的亮字对比 */
    #\${WIDGET_ID}[data-scheme="dark"][data-theme="stellar"] {
      --agx-surface:
        radial-gradient(90% 105% at 10% 10%, rgba(59,130,246,.26), transparent 62%),
        radial-gradient(90% 105% at 92% 94%, rgba(16,185,129,.22), transparent 62%),
        linear-gradient(160deg, rgba(32,38,56,.84), rgba(20,24,38,.74));
      --agx-shadow: 0 16px 32px -18px rgba(0,0,0,.72), 0 2px 6px rgba(0,0,0,.3), inset 0 1px 0 rgba(255,255,255,.12);
      --agx-ink: #eef2ff; --agx-ink-2: #b3bdd6; --agx-ink-3: #8792b0;
      --agx-divider: rgba(147,197,253,.2);
      --agx-tabs-bg: rgba(255,255,255,.07);
      --agx-tabs-shadow: inset 0 1px 2px rgba(0,0,0,.45);
      --agx-track-bg: rgba(255,255,255,.1);
      --agx-track-shadow: inset 0 1px 3px rgba(0,0,0,.42), inset 0 -1px 0 rgba(255,255,255,.08);
      --agx-fill-shadow: inset 0 1px 0 rgba(255,255,255,.25), 0 3px 10px -2px rgba(0,0,0,.45);
      --agx-pct-ok: #4ade80; --agx-pct-warn: #fbbf24; --agx-pct-bad: #fb7185;
      --agx-pct-muted: #b3bdd6;
    }
    /* 冰川 → 深海冰蓝暗底，保留微冰晶斜纹与细边 */
    #\${WIDGET_ID}[data-scheme="dark"][data-theme="glacier"] {
      --agx-surface:
        repeating-linear-gradient(135deg, rgba(56,189,248,.05) 0 1px, transparent 1px 11px),
        radial-gradient(110% 85% at 10% -10%, rgba(56,189,248,.24), transparent 58%),
        radial-gradient(100% 85% at 96% 106%, rgba(129,140,248,.2), transparent 60%),
        linear-gradient(164deg, #172536 0%, #121c2a 100%);
      --agx-shadow: 0 14px 28px -18px rgba(0,0,0,.7), 0 2px 8px -2px rgba(14,165,233,.2), inset 0 1px 0 rgba(186,230,253,.14);
      --agx-ink: #e8f5ff; --agx-ink-2: #a3c2db; --agx-ink-3: #7ea0be;
      --agx-divider: rgba(125,211,252,.2);
      --agx-tabs-bg: rgba(255,255,255,.07);
      --agx-tabs-shadow: inset 0 1px 2px rgba(0,0,0,.45);
      --agx-track-bg: rgba(255,255,255,.09);
      --agx-track-shadow: inset 0 1.5px 3px rgba(0,0,0,.45);
      --agx-fill-shadow: inset 0 1px 0 rgba(255,255,255,.25), 1px 1px 4px rgba(0,0,0,.35);
      --agx-pct-ok: #4ade80; --agx-pct-warn: #fbbf24; --agx-pct-bad: #fb7185;
      --agx-pct-muted: #a3c2db;
    }
    /* 暮霞 → 深梅紫暖暮底 */
    #\${WIDGET_ID}[data-scheme="dark"][data-theme="sunset"] {
      --agx-surface:
        radial-gradient(115% 88% at 6% -6%, rgba(251,146,60,.22), transparent 58%),
        radial-gradient(110% 85% at 100% 106%, rgba(139,92,246,.24), transparent 60%),
        linear-gradient(156deg, #2c1d28 0%, #211723 100%);
      --agx-shadow: 0 14px 28px -18px rgba(0,0,0,.72), 0 3px 10px -4px rgba(244,63,94,.2), inset 0 1px 0 rgba(255,228,230,.1);
      --agx-ink: #fdf2f4; --agx-ink-2: #d8b4be; --agx-ink-3: #ad8592;
      --agx-divider: rgba(251,113,133,.22);
      --agx-tabs-bg: rgba(255,255,255,.07);
      --agx-tabs-shadow: inset 0 1px 2px rgba(0,0,0,.45);
      --agx-track-bg: rgba(255,255,255,.09);
      --agx-track-shadow: inset 0 1.5px 3px rgba(0,0,0,.45);
      --agx-fill-shadow: inset 0 1px 0 rgba(255,255,255,.25), 1px 1px 4px rgba(0,0,0,.35);
      --agx-pct-ok: #4ade80; --agx-pct-warn: #fbbf24; --agx-pct-bad: #fb7185;
      --agx-pct-muted: #d8b4be;
    }
    /* 赛博 → 本就是深空暗底，深色侧栏下收紧外影使之自然融入 */
    #\${WIDGET_ID}[data-scheme="dark"][data-theme="cyber"] {
      --agx-shadow: 0 12px 26px -14px rgba(0,0,0,.75), 0 2px 10px -4px rgba(0,187,249,.22), inset 0 1px 0 rgba(255,255,255,.1);
      --agx-track-bg: rgba(255,255,255,.07);
      --agx-track-shadow: inset 0 1.5px 3px rgba(0,0,0,.58);
    }
    /* 悬停不改底色：卡片常驻左下角，鼠标划过时保持稳定外观 */
    #\${WIDGET_ID}[data-compact="true"] { padding: 6px 4px; text-align: center; }
    #\${WIDGET_ID} .gq-header {
      display: flex; align-items: center; justify-content: space-between; gap: 4px;
      margin-bottom: 6px; font-size: 10px; font-weight: 600; letter-spacing: 0.03em;
      color: var(--agx-ink, var(--foreground, inherit)); opacity: 0.72;
    }
    #\${WIDGET_ID} .gq-header-left {
      display: inline-flex; align-items: center; gap: 2px; min-width: 0;
    }
    #\${WIDGET_ID} .gq-brand,
    #\${WIDGET_ID} .gq-header-left > span:first-child,
    #\${WIDGET_ID} .gq-header > span:first-child {
      white-space: nowrap; min-width: 0; overflow: hidden; text-overflow: ellipsis;
    }
    #\${WIDGET_ID} .gq-header-right { display: flex; align-items: center; gap: 5px; flex-shrink: 0; }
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
    /* 深色卡（赛博 / 宿主深色模式）的指示器改暗色，浅色 pill 会在深底上发白 */
    #\${WIDGET_ID}[data-theme="cyber"],
    #\${WIDGET_ID}[data-scheme="dark"] {
      --agx-ind-bg: linear-gradient(145deg, #3b4058, #2b3044);
      --agx-ind-shadow: 1.5px 1.5px 4px rgba(0,0,0,.5), -1px -1px 3px rgba(255,255,255,.08);
      --agx-ink-3: var(--agx-ink-2);
    }

    .agx-working-beam {
      position: absolute; inset: -6px; width: calc(100% + 12px); height: calc(100% + 12px);
      pointer-events: none; display: block; z-index: 4;
    }

    /* 独立常驻输入框边框（不与思考强度关联，AI 工作流光时自动淡出让位） */
    @keyframes agx-cb-breathe {
      0%, 100% { opacity: 0.78; filter: saturate(1); }
      50% { opacity: 1; filter: saturate(1.12); }
    }
    .agx-composer-border {
      position: absolute; inset: 0; pointer-events: none; z-index: 3;
      border-radius: var(--agx-cb-radius, 16px);
      box-shadow: 0 0 18px -8px var(--agx-cb-glow-a, rgba(139, 92, 246, 0.34)),
                  0 0 12px -6px var(--agx-cb-glow-b, rgba(245, 158, 11, 0.22));
      transition: opacity 280ms ease, box-shadow 280ms ease;
      animation: agx-cb-breathe 3.6s ease-in-out infinite;
    }
    .agx-composer-border::before {
      content: ""; position: absolute; inset: 0; border-radius: inherit; padding: 1.5px;
      background: var(--agx-cb-grad, linear-gradient(135deg, #6366f1, #a855f7, #f59e0b));
      -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
      -webkit-mask-composite: xor;
      mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
      mask-composite: exclude;
      opacity: 0.88;
    }
    .agx-composer-border[data-yield="true"] {
      opacity: 0 !important;
      animation: none !important;
    }

    /* 原生模型触发按钮无损隐藏（保留节点位置供 React 同步与程序化驱动） */
    [data-agx-native-model="hidden"] {
      position: absolute !important; opacity: 0 !important; pointer-events: none !important;
      width: 1px !important; height: 1px !important; overflow: hidden !important;
      margin: 0 !important; padding: 0 !important; border: 0 !important;
    }
    html[data-agx-silent-menu="true"] [role="menu"],
    html[data-agx-silent-menu="true"] [role="listbox"]:not(#\${MODEL_POPOVER_ID}):not(#\${EFFORT_POPOVER_ID}),
    html[data-agx-silent-menu="true"] [data-radix-popper-content-wrapper],
    html[data-agx-silent-menu="true"] [data-floating-ui-portal],
    html[data-agx-silent-menu="true"] [data-headlessui-portal] {
      opacity: 0.001 !important;
      pointer-events: none !important;
      transition: none !important;
    }
    html[data-agx-silent-settings="true"] [role="dialog"],
    html[data-agx-silent-settings="true"] [data-radix-dialog-overlay],
    html[data-agx-silent-settings="true"] [data-state="open"][aria-hidden="true"] {
      opacity: 0.001 !important;
      pointer-events: none !important;
      transition: none !important;
    }

    /* 方案二：模型单层胶囊 + 行内思考强度微滑轨 */
    .agx-model-rail-wrap {
      display: inline-flex; align-items: center; gap: 6px; min-width: 0; flex: 0 1 auto;
      font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
    }
    .agx-model-rail-wrap .agx-mr-model-btn {
      display: inline-flex; align-items: center; gap: 5px; height: 26px; padding: 0 8px;
      border-radius: 8px; border: 1px solid var(--border, rgba(128, 128, 128, 0.22));
      background: color-mix(in srgb, var(--foreground, #000) 4.5%, transparent);
      color: var(--foreground, inherit); font: inherit; font-size: 12px; font-weight: 560;
      cursor: pointer; white-space: nowrap; min-width: 0; max-width: 250px;
      transition: background-color 140ms ease, border-color 140ms ease;
    }
    .agx-model-rail-wrap .agx-mr-model-btn:hover,
    .agx-model-rail-wrap .agx-mr-model-btn[data-open="true"] {
      background: color-mix(in srgb, var(--foreground, #000) 9%, transparent);
      border-color: color-mix(in srgb, var(--foreground, #000) 24%, transparent);
    }
    .agx-model-rail-wrap .agx-mr-model-icon {
      width: 14px; height: 14px; display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto;
    }
    .agx-model-rail-wrap .agx-mr-model-icon svg { width: 14px; height: 14px; }
    .agx-model-rail-wrap .agx-mr-model-name {
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
    .agx-model-rail-wrap .agx-mr-chev {
      width: 11px; height: 11px; flex: 0 0 auto; opacity: 0.6; transition: transform 160ms ease;
    }
    .agx-model-rail-wrap .agx-mr-model-btn[data-open="true"] .agx-mr-chev,
    .agx-model-rail-wrap .agx-mr-effort-btn[data-open="true"] .agx-mr-chev {
      transform: rotate(180deg);
    }

    .agx-model-rail-wrap .agx-mr-effort-btn {
      position: relative; overflow: hidden;
      display: inline-flex; align-items: center; gap: 4px; height: 26px; padding: 0 8px;
      border-radius: 8px; border: 1px solid var(--border, rgba(128, 128, 128, 0.22));
      background: color-mix(in srgb, var(--foreground, #000) 4.5%, transparent);
      color: var(--foreground, inherit); font: inherit; font-size: 11.5px; font-weight: 580;
      cursor: pointer; white-space: nowrap; flex: 0 0 auto; user-select: none;
      transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease, box-shadow 220ms ease;
    }
    .agx-model-rail-wrap .agx-mr-effort-btn:hover,
    .agx-model-rail-wrap .agx-mr-effort-btn[data-open="true"] {
      background: color-mix(in srgb, var(--foreground, #000) 9%, transparent);
      border-color: color-mix(in srgb, var(--foreground, #000) 24%, transparent);
    }
    .agx-model-rail-wrap .agx-mr-effort-btn::after {
      content: ""; position: absolute; inset: -40%; opacity: 0; border-radius: inherit;
      pointer-events: none; z-index: 0;
      background:
        radial-gradient(circle at 28% 35%, rgba(255, 255, 255, 0.34), transparent 52%),
        radial-gradient(circle at 74% 68%, rgba(251, 191, 36, 0.34), transparent 56%);
      filter: blur(2px);
    }
    .agx-model-rail-wrap .agx-mr-effort-btn > * { position: relative; z-index: 1; }
    /* 经 CSS attr() 绘制思考深度英文文案，避免宿主汉化脚本把独立英文单词替换为中文 */
    .agx-model-rail-wrap .agx-mr-effort-label::after,
    #\${EFFORT_POPOVER_ID} .agx-mp-title[data-label]::after {
      content: attr(data-label);
    }

    /* 最高档思考特效（柔和极光流动 + 输入框粒子点阵涟漪扩散，不改输入框外框） */
    @keyframes agx-mr-flow {
      0%, 100% {
        background-position: 0% 50%;
        box-shadow: 0 0 10px -1px rgba(99, 102, 241, 0.54), 0 0 18px -4px rgba(168, 85, 247, 0.42), inset 0 1px 0 rgba(255, 255, 255, 0.46);
      }
      50% {
        background-position: 100% 50%;
        box-shadow: 0 0 12px -1px rgba(236, 72, 153, 0.5), 0 0 20px -3px rgba(245, 158, 11, 0.4), inset 0 1px 0 rgba(255, 255, 255, 0.54);
      }
    }
    @keyframes agx-mr-ambient {
      0%, 100% { transform: translate(-8%, -6%) scale(0.95) rotate(0deg); opacity: 0.7; }
      50% { transform: translate(8%, 6%) scale(1.12) rotate(16deg); opacity: 0.95; }
    }
    .agx-model-rail-wrap .agx-mr-effort-btn[data-max="true"] {
      border-color: rgba(255, 255, 255, 0.24);
      background: linear-gradient(125deg, #6366f1 0%, #a855f7 32%, #ec4899 64%, #f59e0b 86%, #6366f1 100%);
      background-size: 240% 240%;
      color: #ffffff; font-weight: 660; text-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
      animation: agx-mr-flow 6s ease-in-out infinite;
    }
    .agx-model-rail-wrap .agx-mr-effort-btn[data-max="true"]::after {
      opacity: 0.82; animation: agx-mr-ambient 4.8s ease-in-out infinite;
    }
    .agx-model-rail-wrap .agx-mr-effort-btn[data-max="true"] .agx-mr-chev {
      opacity: 0.9;
    }
    .agx-rail-shockwave {
      position: absolute; inset: 0; width: 100%; height: 100%;
      border-radius: inherit; pointer-events: none; z-index: 3; display: block;
    }

    /* 单层模型 / 思考强度弹出菜单（液态微弹：轻量弹簧过冲 + 列表项自下而上级联上浮） */
    #\${MODEL_POPOVER_ID},
    #\${EFFORT_POPOVER_ID} {
      position: fixed; z-index: 2147483100; min-width: 246px; max-width: 300px; max-height: 320px; overflow-y: auto;
      padding: 6px; border-radius: 13px;
      background: var(--popover, var(--card, #ffffff));
      color: var(--foreground, inherit);
      border: 1px solid var(--border, rgba(128, 128, 128, 0.24));
      box-shadow: 0 20px 44px -16px rgba(0, 0, 0, 0.36), 0 4px 12px rgba(0, 0, 0, 0.08);
      font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
      transform-origin: bottom left;
      opacity: 0;
      transform: translateY(8px) scale(0.93);
      pointer-events: none;
      will-change: transform, opacity;
      transition:
        opacity 135ms cubic-bezier(0.32, 0, 0.67, 0),
        transform 145ms cubic-bezier(0.32, 0, 0.67, 0);
    }
    #\${MODEL_POPOVER_ID}[data-state="open"],
    #\${EFFORT_POPOVER_ID}[data-state="open"] {
      opacity: 1;
      transform: translateY(0) scale(1);
      pointer-events: auto;
      transition:
        opacity 160ms cubic-bezier(0.22, 1, 0.36, 1),
        transform 260ms cubic-bezier(0.34, 1.48, 0.64, 1);
    }
    #\${EFFORT_POPOVER_ID} { min-width: 220px; max-width: 272px; }
    #\${MODEL_POPOVER_ID}[hidden],
    #\${EFFORT_POPOVER_ID}[hidden] { display: none; }
    #\${MODEL_POPOVER_ID} .agx-mp-head,
    #\${EFFORT_POPOVER_ID} .agx-mp-head {
      display: flex; align-items: center; justify-content: space-between;
      padding: 4px 8px 6px; font-size: 10.5px; font-weight: 700; letter-spacing: 0.03em;
      color: var(--muted-foreground, #888);
    }
    #\${MODEL_POPOVER_ID} .agx-mp-item,
    #\${EFFORT_POPOVER_ID} .agx-mp-item {
      width: 100%; display: flex; align-items: center; gap: 9px; padding: 7px 8px;
      border: 0; border-radius: 8px; background: transparent; color: inherit;
      font: inherit; text-align: left; cursor: pointer;
      opacity: 0;
      transform: translateY(5px);
      transition: background-color 110ms ease, opacity 120ms ease, transform 150ms ease;
    }
    #\${MODEL_POPOVER_ID}[data-state="open"] .agx-mp-item,
    #\${EFFORT_POPOVER_ID}[data-state="open"] .agx-mp-item {
      opacity: 1;
      transform: translateY(0);
      transition:
        background-color 110ms ease,
        opacity 180ms cubic-bezier(0.22, 1, 0.36, 1) calc(var(--agx-mp-i, 0) * 18ms),
        transform 220ms cubic-bezier(0.22, 1, 0.36, 1) calc(var(--agx-mp-i, 0) * 18ms);
    }
    #\${MODEL_POPOVER_ID} .agx-mp-item:hover,
    #\${EFFORT_POPOVER_ID} .agx-mp-item:hover {
      background: color-mix(in srgb, var(--foreground, #000) 7%, transparent);
    }
    #\${MODEL_POPOVER_ID} .agx-mp-item[data-selected="true"],
    #\${EFFORT_POPOVER_ID} .agx-mp-item[data-selected="true"] {
      background: rgba(37, 99, 235, 0.12);
    }
    #\${EFFORT_POPOVER_ID} .agx-mp-item[data-max="true"][data-selected="true"] {
      background: linear-gradient(90deg, rgba(99, 102, 241, 0.16), rgba(236, 72, 153, 0.15), rgba(245, 158, 11, 0.14));
    }
    #\${MODEL_POPOVER_ID} .agx-mp-icon,
    #\${EFFORT_POPOVER_ID} .agx-mp-icon {
      width: 15px; height: 15px; flex: 0 0 auto; display: inline-flex; align-items: center; justify-content: center;
    }
    #\${MODEL_POPOVER_ID} .agx-mp-icon svg,
    #\${EFFORT_POPOVER_ID} .agx-mp-icon svg { width: 15px; height: 15px; }
    #\${MODEL_POPOVER_ID} .agx-mp-main,
    #\${EFFORT_POPOVER_ID} .agx-mp-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
    #\${MODEL_POPOVER_ID} .agx-mp-title,
    #\${EFFORT_POPOVER_ID} .agx-mp-title { font-size: 12.5px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    #\${MODEL_POPOVER_ID} .agx-mp-sub,
    #\${EFFORT_POPOVER_ID} .agx-mp-sub { font-size: 10.5px; color: var(--muted-foreground, #888); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    #\${MODEL_POPOVER_ID} .agx-mp-check,
    #\${EFFORT_POPOVER_ID} .agx-mp-check { width: 14px; height: 14px; flex: 0 0 auto; color: #2563eb; opacity: 0; }
    #\${MODEL_POPOVER_ID} .agx-mp-item[data-selected="true"] .agx-mp-check,
    #\${EFFORT_POPOVER_ID} .agx-mp-item[data-selected="true"] .agx-mp-check { opacity: 1; }
    #\${EFFORT_POPOVER_ID} .agx-mp-item[data-max="true"][data-selected="true"] .agx-mp-check { color: #a855f7; }

    @media (prefers-reduced-motion: reduce) {
      .agx-composer-border,
      .agx-model-rail-wrap .agx-mr-effort-btn[data-max="true"],
      .agx-model-rail-wrap .agx-mr-effort-btn[data-max="true"]::after {
        animation: none !important;
      }
      #\${MODEL_POPOVER_ID},
      #\${EFFORT_POPOVER_ID},
      #\${MODEL_POPOVER_ID} .agx-mp-item,
      #\${EFFORT_POPOVER_ID} .agx-mp-item {
        transition: none !important;
        transform: none !important;
      }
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
    .agx-enhance-btn,
    .agx-enhance-undo {
      position: relative; display: inline-flex; align-items: center; justify-content: center;
      box-sizing: border-box; width: 28px; height: 28px; padding: 0; margin-right: 4px; flex: 0 0 auto;
      border: 1px solid rgba(124, 58, 237, 0.38); border-radius: 999px;
      background: linear-gradient(135deg, rgba(124, 58, 237, 0.16), rgba(236, 72, 153, 0.12));
      color: #7c3aed;
      box-shadow: none;
      font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
      font-size: 14px; line-height: 1; cursor: pointer; opacity: 1;
      transition: opacity 140ms ease, background 140ms ease, border-color 140ms ease, transform 140ms ease, color 140ms ease;
    }
    body.theme-dark .agx-enhance-btn,
    html.dark .agx-enhance-btn {
      color: #c4b5fd;
      background: linear-gradient(135deg, rgba(139, 92, 246, 0.22), rgba(236, 72, 153, 0.16));
      border-color: rgba(167, 139, 250, 0.44);
      box-shadow: none;
    }
    .agx-enhance-btn:hover {
      opacity: 1;
      background: linear-gradient(135deg, rgba(124, 58, 237, 0.28), rgba(236, 72, 153, 0.22));
      border-color: rgba(124, 58, 237, 0.68);
      transform: translateY(-0.5px);
    }
    .agx-enhance-undo:hover { opacity: 1; background: color-mix(in srgb, var(--foreground, #000) 14%, transparent); transform: translateY(-0.5px); }
    .agx-enhance-btn[data-empty="true"] { opacity: 0.8; }
    .agx-enhance-btn[data-empty="true"]:hover { opacity: 1; }
    .agx-enhance-btn[data-state="done"] { opacity: 1; color: #2563eb; background: rgba(37, 99, 235, 0.16); border-color: rgba(37, 99, 235, 0.52); box-shadow: none; }
    body.theme-dark .agx-enhance-btn[data-state="done"],
    html.dark .agx-enhance-btn[data-state="done"] { color: #60a5fa; border-color: rgba(96, 165, 250, 0.55); }
    .agx-enhance-btn[data-state="modified"] { opacity: 1; border-color: rgba(124, 58, 237, 0.58); }
    .agx-enhance-undo { width: 28px; height: 28px; font-size: 13px; color: var(--foreground, inherit); border-color: var(--border, rgba(128, 128, 128, 0.34)); background: color-mix(in srgb, var(--foreground, #000) 8%, transparent); box-shadow: none; }
    .agx-enhance-undo[data-hidden="true"] { display: none; }
    .agx-enhance-btn[data-loading="true"] { opacity: 1; background: rgba(124, 58, 237, 0.18); border-color: rgba(124, 58, 237, 0.58); }
    .agx-enhance-btn[data-loading="true"]:hover { background: rgba(220, 38, 38, 0.14); border-color: rgba(220, 38, 38, 0.52); }
    .agx-enhance-btn .agx-enh-spinner {
      display: none; width: 14px; height: 14px; border-radius: 50%; box-sizing: border-box;
      border: 2px solid color-mix(in srgb, currentColor 28%, transparent);
      border-top-color: currentColor;
      animation: agx-enh-spin 720ms linear infinite;
    }
    .agx-enhance-btn[data-loading="true"] .agx-enh-icon { display: none; }
    .agx-enhance-btn[data-loading="true"] .agx-enh-spinner { display: block; }
    /* 输入框下方的 skill 开关条：沿用宿主变量，深浅色自动跟随 */
    .agx-skill-bar {
      display: flex; align-items: center; flex-wrap: wrap; gap: 6px;
      width: 100%; padding: 6px 2px 0;
      font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
    }
    .agx-skill-bar[data-hidden="true"] { display: none; }
    .agx-skill-bar .agx-skill-chip {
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
    .agx-skill-bar .agx-skill-chip:hover {
      opacity: 1; background: color-mix(in srgb, var(--foreground, #000) 13%, transparent);
    }
    .agx-skill-bar .agx-skill-chip[data-on="true"] {
      opacity: 1; border-color: rgba(37, 99, 235, 0.5); background: rgba(37, 99, 235, 0.12);
    }
    .agx-skill-bar .agx-skill-dot {
      width: 6px; height: 6px; border-radius: 50%; flex: 0 0 auto;
      background: rgba(140, 140, 140, 0.65);
    }
    .agx-skill-bar .agx-skill-chip[data-on="true"] .agx-skill-dot {
      background: #2563eb; box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.16);
    }
    .agx-skill-bar .agx-skill-chip[data-pending="true"] { pointer-events: none; }
    .agx-skill-bar .agx-skill-note { font-size: 11px; opacity: 0.6; }
    .agx-skill-bar .agx-skill-note[data-error="true"] { color: #dc2626; opacity: 0.9; }
    .agx-skill-bar .agx-skill-gear {
      margin-left: auto; display: inline-flex; align-items: center; justify-content: center;
      width: 22px; height: 22px; padding: 0; flex: 0 0 auto;
      border: 1px solid transparent; border-radius: 999px; background: transparent;
      color: inherit; font-size: 12px; line-height: 1; cursor: pointer; opacity: 0.5;
    }
    .agx-skill-bar .agx-skill-gear:hover { opacity: 1; background: var(--accent, rgba(128, 128, 128, 0.16)); }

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
    .agx-enhance-btn[data-hidden="true"] { display: none; }
    .agx-enhance-btn[data-mode="floating"],
    .agx-enhance-undo[data-mode="floating"] {
      position: fixed; left: 0; top: 0; z-index: 2147483000;
      background: var(--card, rgba(128, 128, 128, 0.10)); border-color: var(--border, rgba(128, 128, 128, 0.28));
    }
    .agx-enhance-btn .agx-enh-icon,
    .agx-enhance-undo .agx-enh-icon { display: inline-flex; align-items: center; justify-content: center; line-height: 1; }
    .agx-enhance-btn .agx-enh-icon svg,
    .agx-enhance-undo .agx-enh-icon svg { display: block; }
    .agx-enhance-btn .agx-enh-tip,
    .agx-enhance-undo .agx-enh-tip {
      position: absolute; bottom: calc(100% + 6px); left: 50%; z-index: 2147483001;
      padding: 4px 10px; border-radius: 16px; white-space: nowrap; pointer-events: none;
      font-size: 12px; font-weight: 400; line-height: 1.4;
      background: var(--card, #131317); color: var(--secondary-foreground, var(--foreground, #bcbdc6));
      border: 1px solid var(--border, rgba(255, 255, 255, 0.086));
      box-shadow: inset 0 1px 0 0 var(--border, rgba(255, 255, 255, 0.086)), 0 4px 12px -4px rgba(0, 0, 0, 0.5), 0 1px 2px 0 rgba(0, 0, 0, 0.3);
      backdrop-filter: blur(20px) saturate(1.6); -webkit-backdrop-filter: blur(20px) saturate(1.6);
      opacity: 0; transform: translate(-50%, 3px);
      transition: opacity 120ms ease, transform 120ms ease;
    }
    .agx-enhance-btn:hover .agx-enh-tip,
    .agx-enhance-btn[data-tip="true"] .agx-enh-tip,
    .agx-enhance-undo:hover .agx-enh-tip { opacity: 1; transform: translate(-50%, 0); }

    /* 设置页自定义打开方式选择器 */
    #\${SETTINGS_PANEL_ID} .gqs-ctx-picker {
      display: flex; flex-direction: column; gap: 8px;
      margin: 0 16px 12px; padding: 10px;
      border-radius: 10px;
      border: 1px solid color-mix(in srgb, var(--foreground, #000) 14%, transparent);
      background: var(--background, color-mix(in srgb, var(--foreground, #000) 4%, transparent));
    }
    #\${SETTINGS_PANEL_ID} .gqs-ctx-picker[data-disabled="true"] { opacity: 0.45; pointer-events: none; }
    #\${SETTINGS_PANEL_ID} .gqs-ctx-picker-list {
      display: flex; flex-direction: column; gap: 2px; max-height: 172px; overflow-y: auto;
    }
    #\${SETTINGS_PANEL_ID} .gqs-ctx-pick {
      display: flex; align-items: center; justify-content: space-between; gap: 10px; width: 100%;
      padding: 6px 8px; border: 0; border-radius: 7px; background: transparent;
      color: inherit; font: inherit; font-size: 12px; text-align: left; cursor: pointer;
    }
    #\${SETTINGS_PANEL_ID} .gqs-ctx-pick:hover {
      background: color-mix(in srgb, var(--foreground, #000) 9%, transparent);
    }
    #\${SETTINGS_PANEL_ID} .gqs-ctx-pick-name { font-weight: 500; white-space: nowrap; flex-shrink: 0; }
    #\${SETTINGS_PANEL_ID} .gqs-ctx-pick-path {
      min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      font-size: 11px; color: var(--muted-foreground, #888);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    #\${SETTINGS_PANEL_ID} .gqs-ctx-input {
      width: 100%; box-sizing: border-box; padding: 6px 9px; border-radius: 8px;
      border: 1px solid var(--border, rgba(128, 128, 128, 0.28));
      background: var(--background, var(--card, transparent));
      color: var(--foreground, inherit); font: inherit; font-size: 12px; outline: none;
    }
    #\${SETTINGS_PANEL_ID} .gqs-ctx-input:focus { border-color: #2563eb; }
    #\${SETTINGS_PANEL_ID} .gqs-ctx-manual {
      display: flex; flex-direction: column; gap: 6px;
      padding-top: 8px; border-top: 1px solid color-mix(in srgb, var(--border, rgba(128, 128, 128, 0.2)) 75%, transparent);
    }
    #\${SETTINGS_PANEL_ID} .gqs-ctx-manual-row { display: flex; align-items: center; gap: 6px; }
    #\${SETTINGS_PANEL_ID} .gqs-ctx-manual-row .gqs-ctx-input-name { flex: 0 0 136px; width: 136px; }
    #\${SETTINGS_PANEL_ID} .gqs-ctx-manual-row .gqs-ctx-input-path { flex: 1 1 auto; min-width: 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    #\${SETTINGS_PANEL_ID} .gqs-ctx-target-seg {
      display: inline-flex; align-items: center; gap: 2px; padding: 2px; border-radius: 8px;
      background: color-mix(in srgb, var(--foreground, #000) 6%, transparent);
      border: 1px solid color-mix(in srgb, var(--foreground, #000) 10%, transparent);
    }
    #\${SETTINGS_PANEL_ID} .gqs-ctx-tbtn {
      appearance: none; border: 0; border-radius: 6px; padding: 3px 7px;
      background: transparent; color: var(--muted-foreground, #888);
      font: inherit; font-size: 11px; font-weight: 500; cursor: pointer;
      transition: background-color 110ms ease, color 110ms ease;
    }
    #\${SETTINGS_PANEL_ID} .gqs-ctx-tbtn:hover { color: var(--foreground, inherit); }
    #\${SETTINGS_PANEL_ID} .gqs-ctx-tbtn[data-active="true"] {
      background: var(--background, var(--card, #fff)); color: var(--foreground, inherit);
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.1); font-weight: 600;
    }
    #\${SETTINGS_PANEL_ID} .gqs-ctx-error {
      font-size: 11.5px; color: #dc2626; line-height: 1.4;
    }
    #\${SETTINGS_PANEL_ID} .gqs-ctx-error[hidden] { display: none; }
    #\${CONTEXT_MENU_ID} {
      position: fixed; z-index: 2147483200;
      box-sizing: border-box; min-width: 248px; max-width: 320px; max-height: min(76vh, 520px);
      overflow-y: auto; padding: 6px; border-radius: 12px; user-select: none;
      background: color-mix(in srgb, var(--popover, var(--card, #ffffff)) 94%, transparent);
      backdrop-filter: blur(18px) saturate(1.45); -webkit-backdrop-filter: blur(18px) saturate(1.45);
      color: var(--foreground, inherit);
      border: 1px solid var(--border, rgba(128, 128, 128, 0.24));
      box-shadow: 0 18px 42px -14px rgba(0, 0, 0, 0.34), 0 4px 14px rgba(0, 0, 0, 0.12), inset 0 1px 0 rgba(255, 255, 255, 0.08);
      font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
      opacity: 0; transform: scale(0.96) translateY(-3px);
      transform-origin: var(--agx-cm-origin, top left);
      transition: opacity 130ms cubic-bezier(0.22, 1, 0.36, 1), transform 150ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    #\${CONTEXT_MENU_ID}[data-open="true"] {
      opacity: 1; transform: scale(1) translateY(0);
    }
    #\${CONTEXT_MENU_ID}::-webkit-scrollbar { width: 5px; }
    #\${CONTEXT_MENU_ID}::-webkit-scrollbar-thumb {
      border-radius: 999px; background: color-mix(in srgb, var(--foreground, #888) 20%, transparent);
    }
    #\${CONTEXT_MENU_ID} .agx-cm-header {
      display: flex; align-items: center; gap: 9px; padding: 6px 8px 8px; margin-bottom: 4px;
      border-bottom: 1px solid color-mix(in srgb, var(--border, rgba(128, 128, 128, 0.22)) 75%, transparent);
    }
    #\${CONTEXT_MENU_ID} .agx-cm-head-ico {
      width: 26px; height: 26px; border-radius: 7px; flex: 0 0 auto;
      display: inline-flex; align-items: center; justify-content: center;
      background: rgba(37, 99, 235, 0.12); color: #2563eb;
    }
    #\${CONTEXT_MENU_ID} .agx-cm-head-ico[data-kind="url"] { background: rgba(14, 165, 233, 0.13); color: #0284c7; }
    #\${CONTEXT_MENU_ID} .agx-cm-head-ico[data-kind="dir"] { background: rgba(245, 158, 11, 0.14); color: #d97706; }
    #\${CONTEXT_MENU_ID} .agx-cm-head-ico[data-kind="web"] { background: rgba(16, 185, 129, 0.13); color: #059669; }
    #\${CONTEXT_MENU_ID} .agx-cm-head-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
    #\${CONTEXT_MENU_ID} .agx-cm-head-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; min-width: 0; }
    #\${CONTEXT_MENU_ID} .agx-cm-title { font-size: 12.5px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    #\${CONTEXT_MENU_ID} .agx-cm-ext {
      flex: 0 0 auto; font-size: 9.5px; font-weight: 700; letter-spacing: 0.04em;
      padding: 1px 5px; border-radius: 5px;
      background: color-mix(in srgb, var(--foreground, #000) 8%, transparent);
      color: var(--muted-foreground, #888);
    }
    #\${CONTEXT_MENU_ID} .agx-cm-sub {
      font-size: 10.5px; color: var(--muted-foreground, #888);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    #\${CONTEXT_MENU_ID} .agx-cm-item {
      width: 100%; display: flex; align-items: center; gap: 8px; padding: 6px 8px;
      border: 0; border-radius: 7px; background: transparent; color: inherit;
      font: inherit; font-size: 12.5px; text-align: left; cursor: pointer;
      transition: background-color 90ms ease;
    }
    #\${CONTEXT_MENU_ID} .agx-cm-item:hover,
    #\${CONTEXT_MENU_ID} .agx-cm-item[data-active="true"] {
      background: color-mix(in srgb, var(--foreground, #000) 8%, transparent);
      outline: none;
    }
    #\${CONTEXT_MENU_ID} .agx-cm-ico {
      width: 15px; height: 15px; flex: 0 0 auto; display: inline-flex; align-items: center; justify-content: center;
      opacity: 0.92;
    }
    #\${CONTEXT_MENU_ID} .agx-cm-ico svg { width: 15px; height: 15px; display: block; }
    #\${CONTEXT_MENU_ID} .agx-cm-label { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    #\${CONTEXT_MENU_ID} .agx-cm-tag {
      flex: 0 0 auto; font-size: 10px; font-weight: 600; padding: 1px 6px; border-radius: 999px;
      background: rgba(37, 99, 235, 0.14); color: #2563eb;
    }
    body.theme-dark #\${CONTEXT_MENU_ID} .agx-cm-tag,
    html.dark #\${CONTEXT_MENU_ID} .agx-cm-tag {
      color: #60a5fa; background: rgba(96, 165, 250, 0.16);
    }
    #\${CONTEXT_MENU_ID} .agx-cm-sep {
      height: 1px; margin: 4px 4px;
      background: color-mix(in srgb, var(--border, rgba(128, 128, 128, 0.2)) 75%, transparent);
    }
    #\${CONTEXT_MENU_ID} .agx-cm-footer {
      padding: 4px 8px 2px; font-size: 10px;
      color: var(--muted-foreground, #888); opacity: 0.65; text-align: right;
    }
    #\${CONTEXT_TOAST_ID} {
      position: fixed; left: 50%; bottom: 26px; z-index: 2147483210;
      transform: translate(-50%, 6px); opacity: 0; pointer-events: none;
      padding: 6px 14px; border-radius: 999px; font-size: 12px; font-weight: 500;
      background: color-mix(in srgb, var(--popover, var(--card, #1e1e1e)) 94%, transparent);
      color: var(--foreground, #fff);
      border: 1px solid var(--border, rgba(128, 128, 128, 0.28));
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
      backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px);
      font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
      transition: opacity 150ms ease, transform 150ms ease;
    }
    #\${CONTEXT_TOAST_ID}[data-show="true"] { opacity: 1; transform: translate(-50%, 0); }
    #\${CONTEXT_TOAST_ID}[data-error="true"] { border-color: rgba(239, 68, 68, 0.45); color: #ef4444; }
    @media (prefers-reduced-motion: reduce) {
      #\${CONTEXT_MENU_ID},
      #\${CONTEXT_TOAST_ID} {
        transition: none !important;
        transform: none !important;
      }
      [data-testid="conversation-row-sidebar"][data-agx-status]::before,
      [data-testid="conversation-row-sidebar"][data-agx-status]::after {
        animation: none !important;
      }
    }
    /* --- 左侧会话列表状态色彩与动效 --- */
    /* background-size 为 200% 时，200% -> 0% 的位移恰好为一个完整平铺周期，确保首尾无缝衔接不闪烁 */
    @keyframes agx-row-sweep {
      0% { background-position: 200% 0; }
      100% { background-position: 0% 0; }
    }
    @keyframes agx-bar-pulse {
      0%, 100% { opacity: 0.72; transform: scaleY(0.86); }
      50% { opacity: 1; transform: scaleY(1); }
    }
    @keyframes agx-row-alert {
      0%, 100% { opacity: 0.32; }
      50% { opacity: 0.92; }
    }
    @keyframes agx-bar-alert {
      0%, 100% { opacity: 0.65; box-shadow: 0 0 0 0 rgba(249, 115, 22, 0.35); }
      50% { opacity: 1; box-shadow: 0 0 8px 1px rgba(249, 115, 22, 0.55); }
    }
    [data-testid="conversation-row-sidebar"][data-agx-status],
    [data-testid="conversation-row-sidebar"][data-agx-pending="true"] {
      position: relative;
      overflow: hidden;
      transition: background-color 180ms ease, box-shadow 180ms ease;
    }
    [data-testid="conversation-row-sidebar"][data-agx-status]::before,
    [data-testid="conversation-row-sidebar"][data-agx-pending="true"]::before {
      content: '';
      position: absolute;
      left: 0; top: 4px; bottom: 4px;
      width: 3px;
      border-radius: 999px;
      pointer-events: none;
      z-index: 2;
      opacity: 0;
    }
    [data-testid="conversation-row-sidebar"][data-agx-status]::after {
      content: '';
      position: absolute;
      inset: 0;
      border-radius: inherit;
      pointer-events: none;
      z-index: 0;
    }
    [data-testid="conversation-row-sidebar"][data-agx-status="running"] {
      background: rgba(16, 185, 129, 0.12) !important;
      box-shadow: inset 0 0 0 1px rgba(16, 185, 129, 0.28);
    }
    html[data-agx-scheme="dark"] [data-testid="conversation-row-sidebar"][data-agx-status="running"] {
      background: rgba(16, 185, 129, 0.16) !important;
      box-shadow: inset 0 0 0 1px rgba(52, 211, 153, 0.34);
    }
    [data-testid="conversation-row-sidebar"][data-agx-status="running"]::before {
      opacity: 1;
      background: #10b981;
      animation: agx-bar-pulse 1.5s ease-in-out infinite;
    }
    [data-testid="conversation-row-sidebar"][data-agx-status="running"]::after {
      background: linear-gradient(90deg, transparent 0%, rgba(16, 185, 129, 0.18) 42%, rgba(52, 211, 153, 0.3) 50%, rgba(16, 185, 129, 0.18) 58%, transparent 100%);
      background-size: 200% 100%;
      background-repeat: repeat-x;
      animation: agx-row-sweep 2.1s linear infinite;
    }
    [data-testid="conversation-row-sidebar"][data-agx-status="attention"] {
      background: rgba(249, 115, 22, 0.15) !important;
      box-shadow: inset 0 0 0 1px rgba(249, 115, 22, 0.42);
    }
    html[data-agx-scheme="dark"] [data-testid="conversation-row-sidebar"][data-agx-status="attention"] {
      background: rgba(249, 115, 22, 0.2) !important;
      box-shadow: inset 0 0 0 1px rgba(251, 146, 60, 0.48);
    }
    [data-testid="conversation-row-sidebar"][data-agx-status="attention"]::before {
      opacity: 1;
      background: #f97316;
      animation: agx-bar-alert 1.15s ease-in-out infinite;
    }
    [data-testid="conversation-row-sidebar"][data-agx-status="attention"]::after {
      background: linear-gradient(90deg, rgba(249, 115, 22, 0.22), transparent 68%);
      animation: agx-row-alert 1.3s ease-in-out infinite;
    }
    [data-testid="conversation-row-sidebar"][data-agx-status="done"] {
      background: rgba(59, 130, 246, 0.12) !important;
      box-shadow: inset 0 0 0 1px rgba(59, 130, 246, 0.28);
    }
    html[data-agx-scheme="dark"] [data-testid="conversation-row-sidebar"][data-agx-status="done"] {
      background: rgba(59, 130, 246, 0.18) !important;
      box-shadow: inset 0 0 0 1px rgba(96, 165, 250, 0.36);
    }
    [data-testid="conversation-row-sidebar"][data-agx-status="done"]::before {
      opacity: 1;
      background: #3b82f6;
    }
    [data-testid="conversation-row-sidebar"][data-agx-status="idle"][data-agx-pending="true"] {
      background: rgba(139, 92, 246, 0.11) !important;
      box-shadow: inset 0 0 0 1px rgba(139, 92, 246, 0.28);
    }
    html[data-agx-scheme="dark"] [data-testid="conversation-row-sidebar"][data-agx-status="idle"][data-agx-pending="true"] {
      background: rgba(139, 92, 246, 0.17) !important;
      box-shadow: inset 0 0 0 1px rgba(167, 139, 250, 0.36);
    }
    [data-testid="conversation-row-sidebar"][data-agx-status="idle"][data-agx-pending="true"]::before {
      opacity: 1;
      background: #8b5cf6;
    }
    [data-testid="conversation-row-sidebar"][data-selected="true"][data-agx-status="running"],
    [data-testid="conversation-row-sidebar"][data-selected="true"][data-agx-status="attention"],
    [data-testid="conversation-row-sidebar"][data-selected="true"][data-agx-status="done"],
    [data-testid="conversation-row-sidebar"][data-selected="true"][data-agx-status="idle"][data-agx-pending="true"] {
      box-shadow: inset 0 0 0 1.5px color-mix(in srgb, var(--foreground, #000) 24%, transparent);
    }
    .agx-row-active-arrow {
      display: inline-flex; align-items: center; justify-content: center;
      width: 10px; height: 10px; margin-right: 4px; flex: 0 0 auto;
      pointer-events: none; position: relative; z-index: 1;
      color: var(--foreground, currentColor); opacity: 0.92;
    }
    .agx-row-pending-badge {
      display: inline-flex; align-items: center; justify-content: center;
      width: 18px; height: 18px; margin-left: 5px; flex: 0 0 auto;
      border-radius: 5px; pointer-events: none; position: relative; z-index: 1;
      color: #7c3aed; background: rgba(139, 92, 246, 0.14);
      border: 1px solid rgba(139, 92, 246, 0.32);
    }
    html[data-agx-scheme="dark"] .agx-row-pending-badge {
      color: #c4b5fd; background: rgba(139, 92, 246, 0.22);
      border-color: rgba(167, 139, 250, 0.4);
    }
    /* --- 输入框右下角待处理按钮与 Popup 弹窗 --- */
    .agx-pending-btn {
      position: relative; display: inline-flex; align-items: center; justify-content: center;
      box-sizing: border-box; width: 28px; height: 28px; padding: 0; margin-right: 4px; flex: 0 0 auto;
      border: 1px solid var(--border, rgba(128, 128, 128, 0.34)); border-radius: 999px;
      background: color-mix(in srgb, var(--foreground, #000) 6%, transparent);
      color: var(--foreground, inherit); opacity: 0.78; cursor: pointer;
      transition: opacity 140ms ease, background 140ms ease, border-color 140ms ease, transform 140ms ease, color 140ms ease;
    }
    .agx-pending-btn:hover {
      opacity: 1; background: rgba(139, 92, 246, 0.14); border-color: rgba(139, 92, 246, 0.45);
      color: #7c3aed; transform: translateY(-0.5px);
    }
    .agx-pending-btn[data-active="true"] {
      opacity: 1; color: #7c3aed;
      background: rgba(139, 92, 246, 0.18); border-color: rgba(139, 92, 246, 0.56);
    }
    html[data-agx-scheme="dark"] .agx-pending-btn:hover,
    html[data-agx-scheme="dark"] .agx-pending-btn[data-active="true"] {
      color: #c4b5fd; border-color: rgba(167, 139, 250, 0.58); background: rgba(139, 92, 246, 0.24);
    }
    #\${PENDING_POPOVER_ID} {
      position: fixed; z-index: 2147483195; width: 228px; box-sizing: border-box; padding: 6px;
      border-radius: 10px;
      background: color-mix(in srgb, var(--popover, var(--card, #ffffff)) 97%, transparent);
      backdrop-filter: blur(16px) saturate(1.2); -webkit-backdrop-filter: blur(16px) saturate(1.2);
      color: var(--foreground, inherit);
      border: 1px solid var(--border, rgba(128, 128, 128, 0.22));
      box-shadow: 0 12px 32px -10px rgba(0, 0, 0, 0.24), 0 2px 8px rgba(0, 0, 0, 0.08);
      font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
      display: flex; flex-direction: column; gap: 4px;
    }
    #\${PENDING_POPOVER_ID}[hidden] { display: none; }
    #\${PENDING_POPOVER_ID} .agx-pp-head {
      display: flex; align-items: center; justify-content: space-between; gap: 6px;
      padding: 4px 4px 6px 8px;
      font-size: 11.5px; font-weight: 600;
      color: var(--muted-foreground, #737373);
      border-bottom: 1px solid color-mix(in srgb, var(--border, rgba(128, 128, 128, 0.18)) 70%, transparent);
    }
    #\${PENDING_POPOVER_ID} .agx-pp-title { display: inline-flex; align-items: center; gap: 5px; color: inherit; }
    #\${PENDING_POPOVER_ID} .agx-pp-title svg { opacity: 0.72; }
    #\${PENDING_POPOVER_ID} .agx-pp-settings {
      appearance: none; padding: 2px 6px; border: 0; border-radius: 5px;
      background: transparent; color: var(--muted-foreground, #737373);
      font: inherit; font-size: 11px; font-weight: 500; line-height: 1.4; cursor: pointer;
      transition: background-color 100ms ease, color 100ms ease;
    }
    #\${PENDING_POPOVER_ID} .agx-pp-settings:hover {
      background: color-mix(in srgb, var(--foreground, #000) 7%, transparent);
      color: var(--foreground, inherit);
    }
    #\${PENDING_POPOVER_ID} .agx-pp-presets {
      display: flex; flex-direction: column; gap: 1px;
      max-height: 184px; overflow-y: auto;
    }
    #\${PENDING_POPOVER_ID} .agx-pp-preset {
      appearance: none; width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 6px 8px; border-radius: 6px; border: 0; cursor: pointer;
      background: transparent; color: var(--foreground, inherit);
      font: inherit; font-size: 12px; line-height: 1.3; text-align: left;
      transition: background-color 100ms ease;
    }
    #\${PENDING_POPOVER_ID} .agx-pp-preset-text {
      flex: 1 1 auto; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    #\${PENDING_POPOVER_ID} .agx-pp-preset-check {
      flex: 0 0 auto; font-size: 11px; opacity: 0; color: var(--foreground, inherit);
    }
    #\${PENDING_POPOVER_ID} .agx-pp-preset:hover {
      background: color-mix(in srgb, var(--foreground, #000) 6%, transparent);
    }
    #\${PENDING_POPOVER_ID} .agx-pp-preset[data-active="true"] {
      background: color-mix(in srgb, var(--foreground, #000) 8%, transparent);
      font-weight: 500;
    }
    #\${PENDING_POPOVER_ID} .agx-pp-preset[data-active="true"] .agx-pp-preset-check { opacity: 0.78; }
    #\${PENDING_POPOVER_ID} .agx-pp-sep {
      height: 1px; margin: 2px 4px;
      background: color-mix(in srgb, var(--border, rgba(128, 128, 128, 0.18)) 70%, transparent);
    }
    #\${PENDING_POPOVER_ID} .agx-pp-input-wrap {
      padding: 2px 2px;
    }
    #\${PENDING_POPOVER_ID} .agx-pp-input {
      width: 100%; box-sizing: border-box; padding: 6px 8px; border-radius: 6px;
      border: 1px solid color-mix(in srgb, var(--border, rgba(128, 128, 128, 0.25)) 85%, transparent);
      background: color-mix(in srgb, var(--foreground, #000) 3%, transparent);
      color: var(--foreground, inherit); font: inherit; font-size: 12px; line-height: 1.35;
      outline: none !important; box-shadow: none !important;
      transition: border-color 120ms ease, background-color 120ms ease;
    }
    #\${PENDING_POPOVER_ID} .agx-pp-input:focus {
      border-color: color-mix(in srgb, var(--foreground, #000) 34%, transparent);
      background: var(--background, var(--card, transparent));
    }
    #\${PENDING_POPOVER_ID} .agx-pp-clear {
      appearance: none; width: 100%; display: flex; align-items: center; gap: 6px;
      padding: 6px 8px; border: 0; border-radius: 6px;
      background: transparent; color: var(--muted-foreground, #737373);
      font: inherit; font-size: 12px; line-height: 1.3; text-align: left; cursor: pointer;
      transition: background-color 100ms ease, color 100ms ease;
    }
    #\${PENDING_POPOVER_ID} .agx-pp-clear:hover {
      background: rgba(239, 68, 68, 0.09); color: #dc2626;
    }
    html[data-agx-scheme="dark"] #\${PENDING_POPOVER_ID} .agx-pp-clear:hover { color: #f87171; }
    #\${PENDING_TOOLTIP_ID} {
      position: fixed; z-index: 2147483190; max-width: 280px; box-sizing: border-box; padding: 5px 9px;
      border-radius: 8px; pointer-events: none;
      display: flex; align-items: baseline; gap: 6px;
      background: color-mix(in srgb, var(--popover, var(--card, #ffffff)) 96%, transparent);
      backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px);
      color: var(--foreground, inherit);
      border: 1px solid var(--border, rgba(128, 128, 128, 0.24));
      box-shadow: 0 8px 24px -6px rgba(0, 0, 0, 0.2), 0 2px 6px rgba(0, 0, 0, 0.08);
      font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
      font-size: 12px; line-height: 1.4;
    }
    #\${PENDING_TOOLTIP_ID}[hidden] { display: none; }
    #\${PENDING_TOOLTIP_ID} .agx-pt-tag {
      flex: 0 0 auto; font-size: 11.5px; font-weight: 600; color: var(--foreground, inherit); white-space: nowrap;
    }
    #\${PENDING_TOOLTIP_ID} .agx-pt-note {
      flex: 1 1 auto; min-width: 0; font-size: 11.5px; color: var(--muted-foreground, #666);
      padding-left: 6px; border-left: 1px solid color-mix(in srgb, var(--border, rgba(128, 128, 128, 0.28)) 85%, transparent);
      word-break: break-word;
    }
    #\${PENDING_MENU_ID} {
      position: fixed; z-index: 2147483200; min-width: 196px; max-width: 260px; padding: 5px; box-sizing: border-box;
      border-radius: 11px; user-select: none;
      background: color-mix(in srgb, var(--popover, var(--card, #ffffff)) 95%, transparent);
      backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px);
      color: var(--foreground, inherit);
      border: 1px solid var(--border, rgba(128, 128, 128, 0.25));
      box-shadow: 0 16px 38px -10px rgba(0, 0, 0, 0.32);
      font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
    }
    #\${PENDING_MENU_ID}[hidden] { display: none; }
    #\${PENDING_MENU_ID} .agx-pm-note {
      padding: 5px 8px 6px; margin-bottom: 3px; font-size: 11px; color: var(--muted-foreground, #888);
      border-bottom: 1px solid color-mix(in srgb, var(--border, rgba(128, 128, 128, 0.2)) 75%, transparent);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    #\${PENDING_MENU_ID} .agx-pm-item {
      width: 100%; display: flex; align-items: center; gap: 8px; padding: 6px 8px;
      border: 0; border-radius: 7px; background: transparent; color: inherit;
      font: inherit; font-size: 12.5px; text-align: left; cursor: pointer;
    }
    #\${PENDING_MENU_ID} .agx-pm-item:hover { background: color-mix(in srgb, var(--foreground, #000) 8%, transparent); }
    #\${PENDING_MENU_ID} .agx-pm-item.agx-pm-danger { color: #ef4444; }
    #\${PENDING_MENU_ID} .agx-pm-foot {
      margin-top: 3px; padding: 4px 8px 1px; font-size: 10px; text-align: right;
      color: var(--muted-foreground, #888); opacity: 0.65;
      border-top: 1px solid color-mix(in srgb, var(--border, rgba(128, 128, 128, 0.2)) 75%, transparent);
    }
    /* 设置页预设备注管理 */
    #\${SETTINGS_PANEL_ID} .gqs-preset-add-row { display: flex; align-items: center; gap: 8px; }
    #\${SETTINGS_PANEL_ID} .gqs-preset-add-row .gqs-ctx-input { flex: 1 1 auto; min-width: 0; }
    #\${SETTINGS_PANEL_ID} .gqs-preset-tags { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
    #\${SETTINGS_PANEL_ID} .gqs-preset-chip {
      display: inline-flex; align-items: center; gap: 5px; padding: 4px 8px 4px 10px;
      border-radius: 999px; font-size: 12px;
      border: 1px solid rgba(139, 92, 246, 0.32); background: rgba(139, 92, 246, 0.1);
      color: var(--foreground, inherit);
    }
    #\${SETTINGS_PANEL_ID} .gqs-preset-del {
      appearance: none; border: 0; padding: 0; width: 16px; height: 16px; border-radius: 50%;
      background: transparent; color: inherit; opacity: 0.55; font-size: 13px; line-height: 1; cursor: pointer;
      display: inline-flex; align-items: center; justify-content: center;
    }
    #\${SETTINGS_PANEL_ID} .gqs-preset-del:hover { opacity: 1; color: #ef4444; background: rgba(239, 68, 68, 0.14); }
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
    skills: { units: [], loading: false, error: '', pickerOpen: false },
    pendingPresetDraft: '',
    localApps: window.__antigravityXState?.localApps || { platform: '', apps: [] },
    workspaces: window.__antigravityXState?.workspaces || { byConversation: {}, byProject: {}, list: [] },
    ctxPicker: {
      open: false,
      loading: false,
      picking: false,
      allApps: [],
      query: '',
      manualName: '',
      manualPath: '',
      manualTarget: 'file',
      error: '',
      pendingResolveId: ''
    }
  };
  window.__antigravityXState = state;

  window.__antigravityXModels = (models) => {
    if (!Array.isArray(models)) return;
    state.models = models;
    syncModelRail();
    if (settingsActive && state.settings.masterEnabled && state.settingsTab === 'composer') {
      const activeSelect = document.querySelector('#' + SETTINGS_PANEL_ID + ' [data-setting-select="enhanceModel"]');
      if (!activeSelect || document.activeElement !== activeSelect) renderSettingsPanel();
    }
  };

  function openPluginSettings(onReady) {
    if (document.getElementById(SETTINGS_NAV_ID)) {
      activatePluginSettingsTab();
      if (typeof onReady === 'function') onReady();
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
        if (typeof onReady === 'function') onReady();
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
          \${renderRow(compact ? shortTitle + ' 7d' : t('weekly'), groupData.weekly)}
          \${renderRow(compact ? shortTitle + ' 5h' : t('fiveHour'), groupData.fiveHour)}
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
        <span class="gq-header-left">
          <span>\${t('cardTitle')}</span>
          <button type="button" class="gq-icon-btn gq-settings-trigger" title="\${t('openSettings')}">⚙</button>
        </span>
        <span class="gq-header-right">
          <span>\${updatedTime}</span>
        </span>
      </div>\`;

      if (tabMode) {
        // 新样式：分段切换。Gemini / Claude 两层 panel 叠放，点击 Tab 交叉淡入。
        // 上次选中的 Tab 记在 state.activeTab，数据刷新重渲染时保持。
        const active = state.activeTab === 'claude' ? 'claude' : 'gemini';
        el.dataset.panel = 'tab';
        el.innerHTML = \`
          <div class="gq-header">
            <span class="gq-header-left">
              <span class="gq-brand"><span>\${t('cardTitle')}</span></span>
              <button type="button" class="gq-icon-btn gq-settings-trigger" title="\${t('openSettings')}">⚙</button>
            </span>
            <div class="gq-tabs" role="tablist">
              <span class="gq-tabs-ind" aria-hidden="true"></span>
              <button type="button" class="gq-tab\${active === 'gemini' ? ' on' : ''}" data-tab="gemini" role="tab" aria-selected="\${active === 'gemini'}">Gemini</button>
              <button type="button" class="gq-tab\${active === 'claude' ? ' on' : ''}" data-tab="claude" role="tab" aria-selected="\${active === 'claude'}">Claude</button>
            </div>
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
            <div class="gqs-label">\${t('composerBorderLabel')}</div>
            <div class="gqs-desc">\${t('composerBorderDesc')}</div>
          </div>
          \${renderSwitch('composerBorderEnabled', cfg.composerBorderEnabled)}
        </div>
        <div class="gqs-row gqs-row-sub" data-disabled="\${!cfg.composerBorderEnabled}">
          <div>
            <div class="gqs-label" style="font-size:12.5px;font-weight:500">\${t('composerBorderPaletteLabel')}</div>
          </div>
          <div class="gqs-seg">
            \${BORDER_PALETTES.map(p => \`
              <button type="button" class="gqs-pill" data-border-palette="\${p.id}" data-active="\${cfg.composerBorderPalette === p.id}">
                <span class="gqs-dot" style="background:conic-gradient(\${p.colors.join(',')})"></span>
                <span>\${t(p.labelKey)}</span>
              </button>
            \`).join('')}
          </div>
        </div>
      </div>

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
            <div class="gqs-label">\${t('modelRailLabel')}</div>
            <div class="gqs-desc">\${t('modelRailDesc')}</div>
          </div>
          \${renderSwitch('modelRailEnabled', cfg.modelRailEnabled)}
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

    const customApps = Array.isArray(cfg.customOpenApps) ? cfg.customOpenApps : [];
    const customSectionHtml = \`
      <div class="gqs-row gqs-row-sub" data-disabled="\${!cfg.contextMenuEnhance}">
        <div>
          <div class="gqs-label" style="font-size:12.5px;font-weight:500">\${t('ctxCustomLabel')}</div>
          <div class="gqs-desc">\${t('ctxCustomDesc')}</div>
        </div>
        <div class="gqs-seg">
          <button type="button" class="gqs-pill" data-ctx-custom-pick\${state.ctxPicker.picking ? ' disabled' : ''}>\${state.ctxPicker.picking ? t('ctxCustomPicking') : t('ctxCustomPick')}</button>
        </div>
      </div>
      \${state.ctxPicker.error ? \`<div class="gqs-row gqs-row-sub"><div class="gqs-ctx-error" data-ctx-error>\${escapeHtml(state.ctxPicker.error)}</div></div>\` : ''}
      <div class="gqs-skills gqs-ctx-custom-list" data-disabled="\${!cfg.contextMenuEnhance}">
        \${customApps.length ? customApps.map(app => \`
          <div class="gqs-skill-item" data-ctx-app-row="\${escapeHtml(app.id)}">
            <div class="gqs-skill-info">
              <div class="gqs-skill-head">
                <span class="gqs-skill-name">\${escapeHtml(app.name)}</span>
              </div>
              <div class="gqs-skill-desc" title="\${escapeHtml(app.path)}">\${escapeHtml(app.path)}</div>
            </div>
            <div class="gqs-skill-actions">
              <div class="gqs-ctx-target-seg">
                <button type="button" class="gqs-ctx-tbtn" data-ctx-target-app="\${escapeHtml(app.id)}" data-ctx-target="file" data-active="\${app.target === 'file'}">\${t('ctxTargetFile')}</button>
                <button type="button" class="gqs-ctx-tbtn" data-ctx-target-app="\${escapeHtml(app.id)}" data-ctx-target="url" data-active="\${app.target === 'url'}">\${t('ctxTargetUrl')}</button>
                <button type="button" class="gqs-ctx-tbtn" data-ctx-target-app="\${escapeHtml(app.id)}" data-ctx-target="all" data-active="\${app.target === 'all'}">\${t('ctxTargetAll')}</button>
              </div>
              <button type="button" class="gqs-skill-remove" data-ctx-custom-remove="\${escapeHtml(app.id)}" title="\${escapeHtml(t('skillRemove'))}" aria-label="\${escapeHtml(t('skillRemove'))}">×</button>
            </div>
          </div>
        \`).join('') : \`<div class="gqs-desc">\${t('ctxCustomEmpty')}</div>\`}
      </div>
    \`;

    const generalTabHtml = \`
      <div class="gqs-section" data-agx-section="session-status">
        <div class="gqs-row">
          <div>
            <div class="gqs-label">\${t('sessionStatusLabel')}</div>
            <div class="gqs-desc">\${t('sessionStatusDesc')}</div>
          </div>
          \${renderSwitch('sessionStatusEnhance', cfg.sessionStatusEnhance)}
        </div>
        <div class="gqs-row gqs-row-sub" data-disabled="\${!cfg.sessionStatusEnhance}">
          <div>
            <div class="gqs-label" style="font-size:12.5px;font-weight:500">\${t('pendingAutoClearLabel')}</div>
            <div class="gqs-desc">\${cfg.pendingAutoClearOnReply ? t('pendingAutoClearDescOn') : t('pendingAutoClearDescOff')}</div>
          </div>
          \${renderSwitch('pendingAutoClearOnReply', cfg.pendingAutoClearOnReply)}
        </div>
        <div class="gqs-row gqs-row-sub" data-disabled="\${!cfg.sessionStatusEnhance}">
          <div style="width:100%">
            <div class="gqs-label" style="font-size:12.5px;font-weight:500">\${t('pendingPresetLabel')}</div>
            <div class="gqs-desc" style="margin-bottom:8px">\${t('pendingPresetDesc')}</div>
            <div class="gqs-preset-add-row">
              <input type="text" class="gqs-ctx-input" data-pending-preset-input maxlength="48" placeholder="\${escapeHtml(t('pendingPresetPlaceholder'))}" value="\${escapeHtml(state.pendingPresetDraft || '')}" />
              <button type="button" class="gqs-pill gqs-btn-primary" data-pending-preset-add>\${t('ctxCustomSubmit')}</button>
            </div>
            <div class="gqs-preset-tags">
              \${(Array.isArray(cfg.pendingPresetNotes) && cfg.pendingPresetNotes.length)
                ? cfg.pendingPresetNotes.map((tag, idx) => \`
                  <span class="gqs-preset-chip">
                    <span>\${escapeHtml(tag)}</span>
                    <button type="button" class="gqs-preset-del" data-pending-preset-del="\${idx}" title="\${escapeHtml(t('skillRemove'))}" aria-label="\${escapeHtml(t('skillRemove'))}">×</button>
                  </span>
                \`).join('')
                : \`<div class="gqs-desc">\${t('pendingPresetEmpty')}</div>\`}
            </div>
          </div>
        </div>
      </div>

      <div class="gqs-section">
        <div class="gqs-row">
          <div>
            <div class="gqs-label">\${t('ctxMenuLabel')}</div>
            <div class="gqs-desc">\${t('ctxMenuDesc')}</div>
          </div>
          \${renderSwitch('contextMenuEnhance', cfg.contextMenuEnhance)}
        </div>
        \${customSectionHtml}
      </div>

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
        const nextVal = !state.settings[key];
        saveSettings({ ...state.settings, [key]: nextVal });
        if (key === 'modelRailEnabled' && nextVal) {
          void enableNativeContextQuotaIndicator();
        }
        if (key === 'contextMenuEnhance' && !nextVal) {
          closeContextMenu();
        }
        if (key === 'sessionStatusEnhance' && !nextVal) {
          closePendingPopover(false);
          closePendingMenu();
          hidePendingTooltip();
        }
      });
    });
    const addPendingPresetFromInput = () => {
      const val = String(state.pendingPresetDraft || '').trim().slice(0, 48);
      if (!val) return;
      const prevList = Array.isArray(state.settings.pendingPresetNotes) ? state.settings.pendingPresetNotes : [];
      state.pendingPresetDraft = '';
      if (prevList.includes(val)) {
        renderSettingsPanel();
        return;
      }
      saveSettings({ ...state.settings, pendingPresetNotes: [...prevList, val] });
    };
    panel.querySelectorAll('[data-pending-preset-input]').forEach(input => {
      input.addEventListener('input', () => {
        state.pendingPresetDraft = input.value;
      });
      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          addPendingPresetFromInput();
        }
      });
    });
    panel.querySelectorAll('[data-pending-preset-add]').forEach(btn => {
      btn.addEventListener('click', () => addPendingPresetFromInput());
    });
    panel.querySelectorAll('[data-pending-preset-del]').forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.getAttribute('data-pending-preset-del'));
        const prevList = Array.isArray(state.settings.pendingPresetNotes) ? state.settings.pendingPresetNotes : [];
        if (!Number.isInteger(idx) || idx < 0 || idx >= prevList.length) return;
        saveSettings({ ...state.settings, pendingPresetNotes: prevList.filter((_, i) => i !== idx) });
      });
    });
    const setCtxInlineError = (msg) => {
      state.ctxPicker.error = msg || '';
      const errEl = panel.querySelector('[data-ctx-error]');
      if (errEl) {
        errEl.textContent = state.ctxPicker.error;
        errEl.hidden = !state.ctxPicker.error;
      }
    };
    const bindCtxPickerListEvents = () => {
      panel.querySelectorAll('[data-ctx-pick-idx]').forEach(btn => {
        btn.addEventListener('click', () => {
          const idx = Number(btn.getAttribute('data-ctx-pick-idx'));
          const items = filteredCtxPickerApps();
          const chosen = items[idx];
          if (!chosen) return;
          addCustomOpenApp({ name: chosen.name, path: chosen.path, target: chosen.suggestedTarget || 'file' });
        });
      });
    };
    bindCtxPickerListEvents();
    panel.querySelectorAll('[data-ctx-custom-add]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.ctxPicker.open = !state.ctxPicker.open;
        state.ctxPicker.error = '';
        if (state.ctxPicker.open && !state.ctxPicker.allApps.length) {
          requestAllLocalApps();
        }
        renderSettingsPanel();
      });
    });
    panel.querySelectorAll('[data-ctx-custom-pick]').forEach(btn => {
      btn.addEventListener('click', () => {
        requestPickCustomApp();
      });
    });
    panel.querySelectorAll('[data-ctx-search]').forEach(input => {
      input.addEventListener('input', () => {
        state.ctxPicker.query = input.value;
        const listEl = panel.querySelector('.gqs-ctx-picker-list');
        if (listEl) {
          listEl.innerHTML = renderCtxPickerListHtml();
          bindCtxPickerListEvents();
        }
      });
    });
    panel.querySelectorAll('[data-ctx-manual-name]').forEach(input => {
      input.addEventListener('input', () => {
        state.ctxPicker.manualName = input.value;
        if (state.ctxPicker.error) setCtxInlineError('');
      });
    });
    panel.querySelectorAll('[data-ctx-manual-path]').forEach(input => {
      input.addEventListener('input', () => {
        state.ctxPicker.manualPath = input.value;
        if (state.ctxPicker.error) setCtxInlineError('');
      });
      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          submitManualCustomApp(setCtxInlineError);
        }
      });
    });
    panel.querySelectorAll('[data-ctx-manual-target]').forEach(btn => {
      btn.addEventListener('click', () => {
        const nextTarget = btn.getAttribute('data-ctx-manual-target');
        if (!['file', 'url', 'all'].includes(nextTarget)) return;
        state.ctxPicker.manualTarget = nextTarget;
        panel.querySelectorAll('[data-ctx-manual-target]').forEach(b => {
          b.dataset.active = b === btn ? 'true' : 'false';
        });
      });
    });
    panel.querySelectorAll('[data-ctx-manual-submit]').forEach(btn => {
      btn.addEventListener('click', () => submitManualCustomApp(setCtxInlineError));
    });
    panel.querySelectorAll('[data-ctx-target-app]').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-ctx-target-app');
        const nextTarget = btn.getAttribute('data-ctx-target');
        if (!id || !['file', 'url', 'all'].includes(nextTarget)) return;
        const nextList = (state.settings.customOpenApps || []).map(a => a.id === id ? { ...a, target: nextTarget } : a);
        saveSettings({ ...state.settings, customOpenApps: nextList });
      });
    });
    panel.querySelectorAll('[data-ctx-custom-remove]').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-ctx-custom-remove');
        saveSettings({
          ...state.settings,
          customOpenApps: (state.settings.customOpenApps || []).filter(a => a.id !== id)
        });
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
    panel.querySelectorAll('[data-border-palette]').forEach(btn => {
      btn.addEventListener('click', () => {
        saveSettings({ ...state.settings, composerBorderPalette: btn.getAttribute('data-border-palette') });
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

  let syncingNativeIndicator = false;
  let autoIndicatorSyncAttempted = false;
  function findIndicatorToggle(root) {
    if (!root) return null;
    const labelRe = /上下文与配额指示器|context\\s*(?:and|&)?\\s*quota\\s*indicator/i;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent || parent.closest('#' + SETTINGS_PANEL_ID)) continue;
      if (/^(SCRIPT|STYLE)$/i.test(parent.tagName)) continue;
      const txt = String(node.nodeValue || '').replace(/\\s+/g, ' ').trim();
      if (!txt || !labelRe.test(txt)) continue;
      let row = parent;
      for (let i = 0; i < 6 && row && row !== root; i += 1) {
        const toggles = Array.from(row.querySelectorAll('[role="switch"], input[type="checkbox"], button[aria-checked]'))
          .filter(el => {
            if (el.closest('#' + SETTINGS_PANEL_ID)) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 || el.tagName === 'INPUT';
          });
        if (toggles.length === 1) return toggles[0];
        if (toggles.length > 1) break;
        row = row.parentElement;
      }
    }
    return null;
  }

  function isNativeToggleOn(el) {
    if (!el) return false;
    return el.getAttribute('aria-checked') === 'true'
      || el.getAttribute('data-state') === 'checked'
      || el.checked === true;
  }

  async function enableNativeContextQuotaIndicator() {
    if (syncingNativeIndicator) return;
    let sidebar = document.querySelector('[data-testid="settings-sidebar"]');
    const openedByUs = !sidebar;
    let contentHost = sidebar ? findContentHost(sidebar) : null;
    let prevTab = state.settingsTab || 'composer';
    let wasPluginActive = settingsActive;
    let prevVisibility = '';

    syncingNativeIndicator = true;
    try {
      if (openedByUs) {
        const settingsBtn = document.querySelector('[data-testid="settings-button"]');
        if (!settingsBtn) return;
        document.documentElement.setAttribute('data-agx-silent-settings', 'true');
        try { settingsBtn.click(); } catch {}
        const ready = await waitForCondition(() => {
          const sb = document.querySelector('[data-testid="settings-sidebar"]');
          const host = sb ? findContentHost(sb) : null;
          return sb && host ? { sb, host } : null;
        }, 550, 30);
        if (!ready) return;
        sidebar = ready.sb;
        contentHost = ready.host;
      } else {
        if (!contentHost) return;
        prevVisibility = contentHost.style.visibility;
        contentHost.style.visibility = 'hidden';
        deactivatePluginSettingsTab();
      }

      const appearanceNav = sidebar.querySelector('[data-testid="settings-nav-item-Appearance"]')
        || Array.from(sidebar.querySelectorAll('button')).find(b =>
          b.id !== SETTINGS_NAV_ID && /^(外观|appearance)$/i.test((b.innerText || b.textContent || '').replace(/\\s+/g, ' ').trim())
        );
      if (!appearanceNav) return;

      try { appearanceNav.click(); } catch {}
      await waitForCondition(() => {
        const hasOther = Array.from(contentHost.children).some(ch => ch.id !== SETTINGS_PANEL_ID && ch.style.display !== 'none');
        return hasOther && Boolean(
          findIndicatorToggle(contentHost) ||
          Array.from(contentHost.querySelectorAll('button, [role="button"], summary, [aria-expanded]'))
            .some(el => !el.closest('#' + SETTINGS_PANEL_ID) && /高级设置|advanced/i.test(el.innerText || el.textContent || ''))
        );
      }, 500, 30);

      let toggle = findIndicatorToggle(contentHost);
      if (!toggle) {
        const advBtn = Array.from(contentHost.querySelectorAll('button, [role="button"], summary, [aria-expanded]'))
          .find(el => {
            if (el.closest('#' + SETTINGS_PANEL_ID)) return false;
            const txt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
            return txt.length > 0 && txt.length < 40 && /高级设置|advanced/i.test(txt);
          });
        if (advBtn) {
          try { advBtn.click(); } catch {}
          toggle = await waitForCondition(() => findIndicatorToggle(contentHost), 360, 28);
        }
      }

      if (!toggle) return;
      if (!isNativeToggleOn(toggle)) {
        try { toggle.click(); } catch {}
        await waitForCondition(() => isNativeToggleOn(toggle), 200, 25);
      }
      if (isNativeToggleOn(toggle)) {
        try { localStorage.setItem(CTX_INDICATOR_SYNCED_KEY, '1'); } catch {}
      }
    } finally {
      if (openedByUs) {
        const sb = document.querySelector('[data-testid="settings-sidebar"]');
        if (sb) {
          const dialog = sb.closest?.('[role="dialog"]');
          const closeBtn = dialog?.querySelector?.('button[aria-label*="Close" i], button[aria-label*="关闭"], [data-testid*="close" i]');
          if (closeBtn) {
            try { closeBtn.click(); } catch {}
          } else {
            try { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); } catch {}
          }
          await waitForCondition(() => !document.querySelector('[data-testid="settings-sidebar"]'), 260, 25);
        }
        document.documentElement.removeAttribute('data-agx-silent-settings');
      } else {
        if (contentHost) contentHost.style.visibility = prevVisibility;
        state.settingsTab = prevTab;
        if (wasPluginActive && document.querySelector('[data-testid="settings-sidebar"]')) {
          activatePluginSettingsTab();
        }
      }
      syncingNativeIndicator = false;
    }
  }

  function maybeSilentSyncContextQuotaIndicator() {
    const cfg = state.settings;
    if (!cfg.masterEnabled || !cfg.modelRailEnabled) return;
    if (autoIndicatorSyncAttempted || syncingNativeIndicator) return;
    try {
      if (localStorage.getItem(CTX_INDICATOR_SYNCED_KEY) === '1') return;
    } catch {}
    if (!document.querySelector('[data-testid="settings-button"]')) return;
    if (document.querySelector('[role="dialog"]')) return;
    const editor = findComposerEditor();
    if (editor && document.activeElement === editor) return;
    autoIndicatorSyncAttempted = true;
    void enableNativeContextQuotaIndicator();
  }

  // --- 多输入框发现与独立实例管理（兼容主对话框与 /btw 侧边对话） ---
  let composerIdSeq = 0;

  function ensureComposerId(container) {
    if (!container) return '';
    if (!container.dataset.agxComposerId) {
      container.dataset.agxComposerId = 'c' + (++composerIdSeq);
    }
    if (getComputedStyle(container).position === 'static') {
      container.style.position = 'relative';
    }
    return container.dataset.agxComposerId;
  }

  function findComposerContainers() {
    const found = [];
    const isSettingsOverlay = (el) => {
      const dlg = el.closest?.('[role="dialog"]');
      return Boolean(dlg && dlg.querySelector?.('[data-testid="settings-sidebar"], #' + SETTINGS_PANEL_ID));
    };
    const isVisibleBox = (el) => {
      if (!el || !el.isConnected || isSettingsOverlay(el)) return false;
      const r = el.getBoundingClientRect();
      return r.width > 40 && r.height > 24;
    };

    document.querySelectorAll('[data-testid="agent-input-box"]').forEach((box) => {
      if (isVisibleBox(box)) found.push(box);
    });

    document.querySelectorAll('.agy-composer-footer').forEach((footer) => {
      if (isSettingsOverlay(footer)) return;
      if (found.some(box => box.contains(footer))) return;
      let cur = footer.parentElement;
      for (let i = 0; i < 4 && cur && cur !== document.body; i += 1) {
        if (found.some(box => box === cur || cur.contains(box))) break;
        const hasEditor = cur.matches('textarea:not([readonly]), [contenteditable="true"], [role="textbox"]')
          || Boolean(cur.querySelector('textarea:not([readonly]), [contenteditable="true"], [role="textbox"]'));
        if (hasEditor && isVisibleBox(cur)) {
          found.push(cur);
          break;
        }
        cur = cur.parentElement;
      }
    });

    const deduped = found.filter(box => !found.some(other => other !== box && box.contains(other)));
    deduped.forEach(ensureComposerId);
    return deduped;
  }

  function findComposerContainer() {
    return findComposerContainers()[0] || null;
  }

  function findComposerById(composerId) {
    if (!composerId) return null;
    const boxes = findComposerContainers();
    return boxes.find(b => b.dataset.agxComposerId === composerId) || null;
  }

  let lastRouteKey = (location.pathname || '') + (location.search || '');
  let lastRouteChangedAt = 0;

  function touchRouteState() {
    const key = (location.pathname || '') + (location.search || '');
    if (key !== lastRouteKey) {
      lastRouteKey = key;
      lastRouteChangedAt = Date.now();
    }
    return key;
  }

  function isVisibleCancelBtn(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function hasRawCancelButtonIn(container) {
    if (!container || !container.isConnected) return false;
    const inside = container.querySelector('[data-testid="input-cancel-button"]');
    if (inside && isVisibleCancelBtn(inside)) return true;
    const p = container.parentElement;
    if (!p) return false;
    const siblingComposers = Array.from(p.querySelectorAll('[data-agx-composer-id]')).filter(el => el !== container);
    if (siblingComposers.length > 0) return false;
    const composerMarkers = p.querySelectorAll('[data-testid="agent-input-box"], .agy-composer-footer');
    if (composerMarkers.length > 2) return false;
    const parentBtn = p.querySelector('[data-testid="input-cancel-button"]');
    return Boolean(parentBtn && isVisibleCancelBtn(parentBtn));
  }

  function isAiWorkingIn(container) {
    if (!container || !container.isConnected) return false;
    const routeKey = touchRouteState();
    const st = getBeamState(container);
    // 切换对话时若 React 复用了同一个输入框节点，立刻清零旧对话残留的流光，避免 1 秒淡出遮挡新对话描边
    if (st.lastRouteKey && st.lastRouteKey !== routeKey) {
      st.alpha = 0;
      st.cancelSeenAt = 0;
      if (st.confirmTimer) { clearTimeout(st.confirmTimer); st.confirmTimer = null; }
      const canvas = Array.from(container.children).find(ch => ch.classList?.contains('agx-working-beam'));
      if (canvas && canvas.width > 0 && canvas.height > 0) {
        const ctx = canvas.getContext('2d');
        if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
    }
    st.lastRouteKey = routeKey;

    const rawWorking = hasRawCancelButtonIn(container);
    if (!rawWorking) {
      st.cancelSeenAt = 0;
      if (st.confirmTimer) { clearTimeout(st.confirmTimer); st.confirmTimer = null; }
      return false;
    }

    const now = Date.now();
    // 刚切换对话后的 450ms 内，要求取消按钮稳定存在 >=250ms 才视为真正在运行，过滤切对话加载瞬态闪现
    if (lastRouteChangedAt && (now - lastRouteChangedAt) < 450) {
      if (!st.cancelSeenAt) st.cancelSeenAt = now;
      if ((now - st.cancelSeenAt) < 250) {
        if (!st.confirmTimer) {
          st.confirmTimer = setTimeout(() => {
            st.confirmTimer = null;
            if (!container.isConnected) return;
            syncBeam();
            syncComposerBorderYield(container);
          }, 260);
        }
        return false;
      }
    }
    if (st.confirmTimer) { clearTimeout(st.confirmTimer); st.confirmTimer = null; }
    return true;
  }

  // --- 输入框流光动画（多输入框独立状态） ---
  let beamRaf = null;
  let lastFrameTs = 0;
  const beamStates = new WeakMap();

  function getBeamState(container) {
    let st = beamStates.get(container);
    if (!st) {
      st = { alpha: 0, phase: 0, lastRouteKey: touchRouteState(), cancelSeenAt: 0, confirmTimer: null };
      beamStates.set(container, st);
    }
    return st;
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
    const dt = lastFrameTs ? Math.min(0.05, (ts - lastFrameTs) / 1000) : 0.016;
    lastFrameTs = ts;

    const cfg = state.settings;
    const palette = PALETTES.find(p => p.id === cfg.beamPalette) || PALETTES[0];
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const speed = Number.isFinite(cfg.beamSpeed) ? cfg.beamSpeed : 1.0;
    let keepRunning = false;

    document.querySelectorAll('.agx-working-beam').forEach((canvas) => {
      const container = canvas.parentElement;
      if (!container || !container.isConnected) {
        canvas.remove();
        return;
      }
      const st = getBeamState(container);
      const active = Boolean(cfg.masterEnabled && cfg.beamEnabled && palette.colors.length && isAiWorkingIn(container));
      const targetAlpha = active ? 1 : 0;
      st.alpha += (targetAlpha - st.alpha) * Math.min(1, dt * (active ? 6 : 4));
      syncComposerBorderYield(container, st.alpha);

      const cw = canvas.clientWidth;
      const ch = canvas.clientHeight;
      if (cw <= 0 || ch <= 0) {
        if (active) keepRunning = true;
        return;
      }
      if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
        canvas.width = Math.round(cw * dpr);
        canvas.height = Math.round(ch * dpr);
      }

      const ctx = canvas.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cw, ch);

      if (st.alpha < 0.01 && !active) {
        st.alpha = 0;
        return;
      }

      keepRunning = true;
      st.phase = (st.phase + dt * 0.25 * speed) % 1;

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
      ctx.strokeStyle = buildUniformBeamGradient(ctx, rw, rh, radius, st.phase, palette.colors, st.alpha * 0.55);
      ctx.stroke();

      // 核心平滑流光层
      ctx.filter = 'none';
      ctx.lineWidth = 2;
      ctx.strokeStyle = buildUniformBeamGradient(ctx, rw, rh, radius, st.phase, palette.colors, st.alpha * 0.95);
      ctx.stroke();

      ctx.restore();
    });

    if (keepRunning) {
      beamRaf = requestAnimationFrame(drawBeamFrame);
    } else {
      lastFrameTs = 0;
    }
  }

  function syncBeam() {
    const cfg = state.settings;
    if (!cfg.masterEnabled || !cfg.beamEnabled) {
      if (beamRaf) { cancelAnimationFrame(beamRaf); beamRaf = null; }
      lastFrameTs = 0;
      document.querySelectorAll('.agx-working-beam').forEach(el => el.remove());
      syncComposerBorderYield();
      return;
    }
    const containers = findComposerContainers();
    const activeSet = new Set(containers);
    document.querySelectorAll('.agx-working-beam').forEach(el => {
      if (!activeSet.has(el.parentElement)) el.remove();
    });

    let shouldRun = false;
    for (const container of containers) {
      const cid = ensureComposerId(container);
      let canvas = Array.from(container.children).find(ch => ch.classList?.contains('agx-working-beam'));
      if (!canvas) {
        canvas = document.createElement('canvas');
        canvas.className = 'agx-working-beam';
        canvas.dataset.agxOwned = 'true';
        canvas.dataset.agxFor = cid;
        container.appendChild(canvas);
      } else {
        canvas.dataset.agxFor = cid;
      }
      const st = getBeamState(container);
      const workingNow = isAiWorkingIn(container);
      if (workingNow || st.alpha > 0.01) shouldRun = true;
      syncComposerBorderYield(container, st.alpha);
    }

    if (shouldRun && !beamRaf) {
      lastFrameTs = 0;
      beamRaf = requestAnimationFrame(drawBeamFrame);
    }
  }

  // --- 独立常驻输入框边框（与思考强度无关，AI 工作流光时自动淡出让位） ---
  function syncComposerBorderYield(targetContainer = null, alphaHint = null) {
    const cfg = state.settings;
    const applyOne = (borderEl) => {
      const container = borderEl.parentElement;
      if (!container) return;
      const working = isAiWorkingIn(container);
      const alpha = alphaHint !== null && container === targetContainer
        ? alphaHint
        : (beamStates.get(container)?.alpha || 0);
      const shouldYield = Boolean(cfg.beamEnabled && (working || alpha > 0.05));
      const nextVal = shouldYield ? 'true' : 'false';
      if (borderEl.dataset.yield !== nextVal) {
        borderEl.dataset.yield = nextVal;
      }
    };
    if (targetContainer) {
      const borderEl = Array.from(targetContainer.children).find(ch => ch.classList?.contains('agx-composer-border'));
      if (borderEl) applyOne(borderEl);
      return;
    }
    document.querySelectorAll('.agx-composer-border').forEach(applyOne);
  }

  function syncComposerBorder() {
    const cfg = state.settings;
    if (!cfg.masterEnabled || !cfg.composerBorderEnabled) {
      document.querySelectorAll('.agx-composer-border').forEach(el => el.remove());
      return;
    }
    const containers = findComposerContainers();
    const activeSet = new Set(containers);
    document.querySelectorAll('.agx-composer-border').forEach(el => {
      if (!activeSet.has(el.parentElement)) el.remove();
    });
    const palette = BORDER_PALETTES.find(p => p.id === cfg.composerBorderPalette) || BORDER_PALETTES[0];
    const grad = \`linear-gradient(135deg, \${palette.colors.join(', ')})\`;
    const glowA = hexToRgba(palette.colors[0], 0.34);
    const glowB = hexToRgba(palette.colors[palette.colors.length - 1], 0.24);

    for (const container of containers) {
      const cid = ensureComposerId(container);
      let borderEl = Array.from(container.children).find(ch => ch.classList?.contains('agx-composer-border'));
      if (!borderEl) {
        borderEl = document.createElement('div');
        borderEl.className = 'agx-composer-border';
        borderEl.dataset.agxOwned = 'true';
        borderEl.dataset.agxFor = cid;
        borderEl.setAttribute('aria-hidden', 'true');
        container.appendChild(borderEl);
      } else {
        borderEl.dataset.agxFor = cid;
      }
      const radius = resolveRadius(container);
      borderEl.style.setProperty('--agx-cb-radius', radius + 'px');
      borderEl.style.setProperty('--agx-cb-grad', grad);
      borderEl.style.setProperty('--agx-cb-glow-a', glowA);
      borderEl.style.setProperty('--agx-cb-glow-b', glowB);
      syncComposerBorderYield(container);
    }
  }

  // --- 方案二：模型单层下拉 + 行内思考强度微滑轨（最高档特效仅作用于滑轨、冲击波与微标） ---
  const EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'max'];
  const EFFORT_META = {
    off:     { en: 'Off',        zh: '关闭', descZh: '直接生成，无额外思考链路',     descEn: 'Direct response without reasoning' },
    minimal: { en: 'Minimal',    zh: '极简', descZh: '极低延迟，适合简单查询与补全', descEn: 'Lowest latency for quick queries' },
    low:     { en: 'Low',        zh: '低',   descZh: '轻量推理，适合常规局部修改',   descEn: 'Light reasoning for routine edits' },
    medium:  { en: 'Medium',     zh: '中',   descZh: '默认推荐，响应与质量均衡',     descEn: 'Balanced speed and reasoning depth' },
    high:    { en: 'High',       zh: '高',   descZh: '深度分析，适合复杂排障与重构', descEn: 'Deep analysis for debugging & refactors' },
    max:     { en: 'Extra High', zh: '极限', descZh: '全功率多步推演，攻克疑难问题', descEn: 'Maximum multi-step reasoning power' }
  };

  const modelRailStates = new WeakMap();
  const trackedRailContainers = new Set();
  let nativeSwitching = false;
  let modelPopoverOpen = false;
  let activePopoverTarget = null;
  let effortPopoverOpen = false;
  let activeEffortPopoverTarget = null;
  let nativeCatalog = { families: [], capturedAt: 0, promise: null };
  let nativeCatalogAutoTried = false;
  let nativeCatalogTimer = null;
  let pendingSwitchRequest = null;
  let activeSwitchTarget = null;

  const ORCH_PREF_STORAGE_KEY = 'antigravity-x-orch-pref';
  let hostReduxStore = null;
  let hostPrefStore = null;
  let orchPrefSub = null;
  let lastOrchPrefSig = '';
  let orchSyncTimer = null;

  function findHostStores() {
    if (hostReduxStore && hostPrefStore) return { store: hostReduxStore, prefStore: hostPrefStore };
    try {
      const roots = [document.getElementById('root'), document.getElementById('app'), ...Array.from(document.body?.children || [])].filter(Boolean);
      let startFiber = null;
      for (const el of roots) {
        const fk = Object.keys(el).find(k => k.startsWith('__reactContainer$') || k.startsWith('__reactFiber$'));
        if (fk && el[fk]) {
          startFiber = el[fk];
          break;
        }
      }
      if (startFiber) {
        const stack = [startFiber];
        let visited = 0;
        while (stack.length && visited < 400 && (!hostReduxStore || !hostPrefStore)) {
          const f = stack.pop();
          visited += 1;
          const val = f?.memoizedProps?.value;
          if (val && typeof val === 'object') {
            if (!hostReduxStore && val.store && typeof val.store.getState === 'function' && typeof val.store.dispatch === 'function') {
              hostReduxStore = val.store;
            }
            if (!hostPrefStore && typeof val.getState === 'function' && typeof val.onDidChange === 'function') {
              try {
                if (typeof val.getState()?.getPrefValue === 'function') hostPrefStore = val;
              } catch {}
            }
          }
          if (f?.sibling) stack.push(f.sibling);
          if (f?.child) stack.push(f.child);
        }
      }
    } catch {}
    return { store: hostReduxStore, prefStore: hostPrefStore };
  }

  function readGlobalOrchPrefs(prefStore) {
    try {
      const st = prefStore?.getState?.();
      const rawModel = st?.getPrefValue?.('orchestratorModel');
      const rawExecutor = st?.getPrefValue?.('orchestratorExecutorModel');
      return {
        model: Number.isFinite(Number(rawModel)) ? Number(rawModel) : 0,
        executor: Number.isFinite(Number(rawExecutor)) ? Number(rawExecutor) : 0
      };
    } catch {
      return { model: 0, executor: 0 };
    }
  }

  function resolveModelFamilyByEnum(modelEnum) {
    if (typeof modelEnum !== 'number' || modelEnum <= 0) return '';
    try {
      const { store } = findHostStores();
      const configs = store?.getState?.()?.userStatus?.cascadeModelConfigData?.clientModelConfigs;
      if (!Array.isArray(configs)) return '';
      const matched = configs.find(c => c?.modelOrAlias?.choice?.value === modelEnum);
      if (!matched?.label) return '';
      return parseModelDisplay(matched.label, matched.modelId || '').familyName || '';
    } catch {
      return '';
    }
  }

  function resolveGlobalOrchestratorPrimary() {
    const { prefStore } = findHostStores();
    const { model } = readGlobalOrchPrefs(prefStore);
    return model > 0 ? resolveModelFamilyByEnum(model) : '';
  }

  function clearConversationOrchestratorOverrides(onlyMismatchedFamily = '') {
    try {
      const { store } = findHostStores();
      const byConv = store?.getState?.()?.modelSelection?.orchestratorByConversation;
      if (!byConv || typeof byConv !== 'object') return false;
      const entries = Object.entries(byConv);
      if (!entries.length) return false;
      const targetNorm = onlyMismatchedFamily ? stripModelPrefix(onlyMismatchedFamily) : '';
      let cleared = false;
      for (const [cid, val] of entries) {
        if (targetNorm && val !== 'default') {
          const valFam = resolveModelFamilyByEnum(val);
          if (!valFam || stripModelPrefix(valFam) === targetNorm) continue;
        }
        // model=0 对应宿主 I.Model.UNSPECIFIED，会直接移除旧会话锁死的 orchestratorByConversation 覆盖
        store.dispatch({
          type: 'modelSelection/orchestratorModelPicked',
          payload: { conversationId: cid, model: 0 }
        });
        cleared = true;
      }
      return cleared;
    } catch {
      return false;
    }
  }

  function invalidateOrchestratorRailCache() {
    nativeCatalog = { families: [], capturedAt: 0, promise: null };
    nativeCatalogAutoTried = false;
    for (const c of trackedRailContainers) {
      const st = modelRailStates.get(c);
      if (st) {
        st.lastOrchestratorPrimary = '';
        st.renderKey = '';
      }
    }
    if (modelPopoverOpen) closeModelPopover();
    if (effortPopoverOpen) closeEffortPopover();
    requestAnimationFrame(() => syncModelRail());
    if (orchSyncTimer) clearTimeout(orchSyncTimer);
    orchSyncTimer = setTimeout(() => {
      orchSyncTimer = null;
      syncModelRail();
    }, 120);
  }

  function ensureOrchestratorPrefWatch() {
    if (orchPrefSub) return;
    const { store, prefStore } = findHostStores();
    if (!prefStore) return;
    const cur = readGlobalOrchPrefs(prefStore);
    const curSig = \`\${cur.model}:\${cur.executor}\`;
    let prevSig = '';
    try { prevSig = localStorage.getItem(ORCH_PREF_STORAGE_KEY) || ''; } catch {}

    let deferInitialPersist = false;
    if (state.settings.masterEnabled) {
      if (prevSig && prevSig !== curSig) {
        clearConversationOrchestratorOverrides('');
        invalidateOrchestratorRailCache();
      } else if (!prevSig && cur.model > 0) {
        const globalFam = resolveModelFamilyByEnum(cur.model);
        const byConv = store?.getState?.()?.modelSelection?.orchestratorByConversation;
        const hasOverrides = Boolean(byConv && typeof byConv === 'object' && Object.keys(byConv).length > 0);
        if (globalFam) {
          if (clearConversationOrchestratorOverrides(globalFam)) {
            invalidateOrchestratorRailCache();
          }
        } else if (hasOverrides) {
          // clientModelConfigs 尚未水合完成，暂缓写入标记，待后续 ensureMounted 重试首次自愈
          deferInitialPersist = true;
        }
      }
    }
    if (deferInitialPersist) return;

    lastOrchPrefSig = curSig;
    try { localStorage.setItem(ORCH_PREF_STORAGE_KEY, curSig); } catch {}

    try {
      orchPrefSub = prefStore.onDidChange(() => {
        const next = readGlobalOrchPrefs(prefStore);
        const nextSig = \`\${next.model}:\${next.executor}\`;
        if (nextSig === lastOrchPrefSig) return;
        lastOrchPrefSig = nextSig;
        try { localStorage.setItem(ORCH_PREF_STORAGE_KEY, nextSig); } catch {}
        if (!state.settings.masterEnabled) return;
        clearConversationOrchestratorOverrides('');
        invalidateOrchestratorRailCache();
      });
    } catch {}
  }

  function getModelRailState(container) {
    let st = modelRailStates.get(container);
    if (!st) {
      st = {
        observedNativeBtn: null,
        observer: null,
        renderKey: '',
        lastMaxState: null,
        lastOrchestratorPrimary: '',
        variants: []
      };
      modelRailStates.set(container, st);
    }
    trackedRailContainers.add(container);
    return st;
  }

  function getLastOrchestratorPrimary(container) {
    const own = container ? modelRailStates.get(container)?.lastOrchestratorPrimary : '';
    if (own) return own;
    for (const c of trackedRailContainers) {
      const val = modelRailStates.get(c)?.lastOrchestratorPrimary;
      if (val) return val;
    }
    return '';
  }

  function normalizeEffortToken(raw) {
    const token = String(raw || '').toLowerCase().replace(/\\s+/g, ' ').trim();
    if (!token) return null;
    if (/^(extra[\\s-]*high|x-?high|max(imum)?|highest|极限|极高|超高|最高)$/.test(token)) return 'max';
    if (/^(high|较高|高)$/.test(token)) return 'high';
    if (/^(med(ium)?|balanced|中等|适中|均衡|中)$/.test(token)) return 'medium';
    if (/^(min(imal)?|极简|极低|最低)$/.test(token)) return 'minimal';
    if (/^(low|较低|低)$/.test(token)) return 'low';
    if (/^(off|none|disabled|关闭)$/.test(token)) return 'off';
    return null;
  }

  function parseModelDisplay(rawText, fallbackId = '') {
    const clean = String(rawText || '').replace(/\\s+/g, ' ').trim();
    const effortWords = 'extra[\\\\s-]*high|x-?high|highest|maximum|max|high|medium|med|balanced|minimal|min|low|off|none|disabled|极限|极高|超高|最高|较高|高|中等|适中|均衡|中|极简|极低|最低|较低|低|关闭';
    const tailRe = new RegExp('(?:\\\\s*[\\\\(（](' + effortWords + ')[\\\\)）]|\\\\s+(' + effortWords + ')(?:\\\\s*[\\\\(（][^\\\\)）]{1,16}[\\\\)）])?)$', 'i');
    const match = clean.match(tailRe);
    if (match) {
      const rawEffort = match[1] || match[2] || '';
      const effortKey = normalizeEffortToken(rawEffort);
      const familyName = clean.slice(0, match.index).trim();
      if (familyName && effortKey) {
        return { familyName, effortKey, displayName: clean };
      }
    }
    const idMatch = String(fallbackId || '').match(/-(extra-high|x-high|high|medium|minimal|low|off)$/i);
    const idEffort = idMatch ? normalizeEffortToken(idMatch[1]) : null;
    return { familyName: clean, effortKey: idEffort, displayName: clean };
  }

  function modelFamilyIconSvg(familyName, provider) {
    const lower = String(familyName || '').toLowerCase();
    if (lower.includes('hydrogen') || lower.includes('flash')) {
      return '<svg viewBox="0 0 24 24" fill="none"><path d="M12 2.5C13.3 8.1 15.9 10.7 21.5 12C15.9 13.3 13.3 15.9 12 21.5C10.7 15.9 8.1 13.3 2.5 12C8.1 10.7 10.7 8.1 12 2.5Z" fill="#6366f1"/></svg>';
    }
    if (lower.includes('gemini') || provider === 'MODEL_PROVIDER_GOOGLE') {
      return '<svg viewBox="0 0 24 24" fill="none"><path d="M12 2.5C13.3 8.1 15.9 10.7 21.5 12C15.9 13.3 13.3 15.9 12 21.5C10.7 15.9 8.1 13.3 2.5 12C8.1 10.7 10.7 8.1 12 2.5Z" fill="#3b82f6"/></svg>';
    }
    if (lower.includes('claude') || lower.includes('opus') || lower.includes('sonnet')) {
      return '<svg viewBox="0 0 24 24" fill="none"><rect x="3.5" y="3.5" width="17" height="17" rx="5" fill="#d97706" fill-opacity="0.16" stroke="#d97706" stroke-width="1.9"/><path d="M9 16.5L12 7.5L15 16.5M10.1 13.6H13.9" stroke="#d97706" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    }
    if (lower.includes('gpt') || /^o[134]\\b/i.test(lower)) {
      return '<svg viewBox="0 0 24 24" fill="none" stroke="#10b981" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8"/><path d="M12 7.2v9.6M7.8 9.6l8.4 4.8M16.2 9.6l-8.4 4.8"/></svg>';
    }
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.5"/></svg>';
  }

  function stripModelPrefix(name) {
    return String(name || '').replace(/^orchestrator\\s+/i, '').replace(/\\s+/g, ' ').trim().toLowerCase();
  }

  function sortVariants(variants) {
    return variants.sort((a, b) => {
      const ia = a.effortKey ? EFFORT_ORDER.indexOf(a.effortKey) : 99;
      const ib = b.effortKey ? EFFORT_ORDER.indexOf(b.effortKey) : 99;
      return ia - ib;
    });
  }

  // 仅针对指定模型族，从 state.models 补充其可用的思考强度变体（绝不引入原生菜单外的新模型）
  function enrichVariantsFromStateModels(familyName, existingVariants = []) {
    const out = existingVariants.map(v => ({ ...v }));
    const normTarget = stripModelPrefix(familyName);
    if (!normTarget) return sortVariants(out);

    let matchedProvider = '';
    for (const item of (Array.isArray(state.models) ? state.models : [])) {
      const parsed = parseModelDisplay(item.displayName, item.id);
      if (!parsed.familyName) continue;
      const normItem = stripModelPrefix(parsed.familyName);
      if (normItem !== normTarget) continue;
      if (!matchedProvider && item.provider) matchedProvider = item.provider;
      if (parsed.effortKey && !out.some(v => v.effortKey === parsed.effortKey)) {
        out.push({
          effortKey: parsed.effortKey,
          displayName: item.displayName,
          id: item.id,
          model: item.model
        });
      }
    }
    return sortVariants(out);
  }

  function parseOrchestratorInfo(parsed) {
    const raw = String(parsed?.familyName || '').replace(/\\s+/g, ' ').trim();
    if (!raw) return { isOrchestrator: false, primaryModel: '' };
    if (/^orchestrator$/i.test(raw)) return { isOrchestrator: true, primaryModel: '' };
    const mParen = raw.match(/^orchestrator\\s*\\((.+)\\)$/i);
    if (mParen) return { isOrchestrator: true, primaryModel: mParen[1].trim() };
    const mSpace = raw.match(/^orchestrator\\s+(.+)$/i);
    if (mSpace) return { isOrchestrator: true, primaryModel: mSpace[1].trim() };
    return { isOrchestrator: false, primaryModel: '' };
  }

  function matchCurrentFamily(families, curParsed) {
    if (!Array.isArray(families) || !families.length || !curParsed?.familyName) return null;
    const orch = parseOrchestratorInfo(curParsed);
    if (orch.isOrchestrator) {
      const orchRow = families.find(f => /^orchestrator\\b/i.test(f.familyName));
      if (orchRow) return orchRow;
    }

    const candidates = families.filter(f => !/^orchestrator\\b/i.test(f.familyName));
    const curLower = curParsed.familyName.toLowerCase();
    const curStripped = stripModelPrefix(curParsed.familyName);

    const exact = candidates.find(f => f.key === curLower || stripModelPrefix(f.familyName) === curStripped);
    if (exact) return exact;

    let best = null;
    let bestLen = 0;
    for (const f of candidates) {
      const fStripped = stripModelPrefix(f.familyName);
      if (!fStripped) continue;
      if (curStripped.includes(fStripped) || fStripped.includes(curStripped)) {
        const len = Math.min(curStripped.length, fStripped.length);
        if (len > bestLen) {
          bestLen = len;
          best = f;
        }
      }
    }
    return best;
  }

  function resolveClosestVariant(family, preferEffortKey) {
    const list = family?.variants || [];
    if (!list.length) return { effortKey: preferEffortKey || null, displayName: family?.familyName || '' };
    if (preferEffortKey) {
      const exact = list.find(v => v.effortKey === preferEffortKey);
      if (exact) return exact;
      const targetIdx = EFFORT_ORDER.indexOf(preferEffortKey);
      if (targetIdx >= 0) {
        let best = list[0];
        let bestDist = Infinity;
        for (const v of list) {
          const idx = EFFORT_ORDER.indexOf(v.effortKey);
          const dist = idx >= 0 ? Math.abs(idx - targetIdx) : 99;
          if (dist < bestDist) {
            bestDist = dist;
            best = v;
          }
        }
        return best;
      }
    }
    return list.find(v => v.effortKey === 'medium') || list[0];
  }

  function findNativeModelButton(container) {
    const footer = container?.querySelector('.agy-composer-footer');
    if (!footer) return null;
    const buttons = Array.from(footer.querySelectorAll('button')).filter(btn =>
      !btn.closest('.agx-model-rail-wrap') &&
      !btn.classList.contains('agx-enhance-btn') &&
      !btn.classList.contains('agx-enhance-undo') &&
      !btn.classList.contains('agx-pending-btn')
    );
    const explicit = buttons.find(btn => {
      const tid = (btn.getAttribute('data-testid') || '').toLowerCase();
      const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
      return tid.includes('model') || aria.includes('model');
    });
    if (explicit) return explicit;
    const knownNames = state.models
      .map(m => parseModelDisplay(m.displayName, m.id).familyName.toLowerCase())
      .filter(Boolean);
    return buttons.find(btn => {
      const txt = (btn.innerText || btn.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
      if (!txt || txt.length > 64) return false;
      if (knownNames.some(name => txt.includes(name))) return true;
      return /\\b(gemini|claude|gpt|opus|sonnet|hydrogen|neon|o1|o3|o4)\\b/i.test(txt);
    }) || null;
  }

  function readNativeModelText(nativeBtn) {
    if (!nativeBtn) return '';
    return String(
      nativeBtn.getAttribute('data-model-label') ||
      nativeBtn.innerText ||
      nativeBtn.textContent ||
      ''
    ).replace(/\\s+/g, ' ').trim();
  }

  const popoverHideTimers = { model: null, effort: null };

  function openPopoverWithAnim(pop, anchorBtn, kind) {
    if (!pop || !anchorBtn) return;
    if (popoverHideTimers[kind]) {
      clearTimeout(popoverHideTimers[kind]);
      popoverHideTimers[kind] = null;
    }
    const wasHidden = pop.hidden;
    if (wasHidden) {
      pop.dataset.state = 'closed';
      pop.hidden = false;
    }
    const anchorRect = anchorBtn.getBoundingClientRect();
    const popW = pop.offsetWidth || 240;
    const popH = pop.offsetHeight || 180;
    const left = Math.max(8, Math.min(window.innerWidth - popW - 8, anchorRect.left));
    const top = Math.max(8, anchorRect.top - popH - 8);
    pop.style.left = Math.round(left) + 'px';
    pop.style.top = Math.round(top) + 'px';
    // 强制提交初始 closed 样式再切到 open，确保首帧完整触发弹出过渡
    void pop.offsetWidth;
    pop.dataset.state = 'open';
  }

  function hidePopoverWithAnim(pop, kind, isStillOpenFn, immediate = false) {
    if (popoverHideTimers[kind]) {
      clearTimeout(popoverHideTimers[kind]);
      popoverHideTimers[kind] = null;
    }
    if (!pop || pop.hidden) return;
    pop.dataset.state = 'closed';
    if (immediate || window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) {
      pop.hidden = true;
      return;
    }
    popoverHideTimers[kind] = setTimeout(() => {
      popoverHideTimers[kind] = null;
      if (!isStillOpenFn() && pop.dataset.state === 'closed') {
        pop.hidden = true;
      }
    }, 160);
  }

  function closeModelPopover(immediate = false) {
    modelPopoverOpen = false;
    activePopoverTarget = null;
    const pop = document.getElementById(MODEL_POPOVER_ID);
    hidePopoverWithAnim(pop, 'model', () => modelPopoverOpen, immediate);
    document.querySelectorAll('.agx-mr-model-btn[data-open="true"]').forEach(modelBtn => {
      modelBtn.dataset.open = 'false';
      modelBtn.setAttribute('aria-expanded', 'false');
    });
  }

  function closeEffortPopover(immediate = false) {
    effortPopoverOpen = false;
    activeEffortPopoverTarget = null;
    const pop = document.getElementById(EFFORT_POPOVER_ID);
    hidePopoverWithAnim(pop, 'effort', () => effortPopoverOpen, immediate);
    document.querySelectorAll('.agx-mr-effort-btn[data-open="true"]').forEach(effortBtn => {
      effortBtn.dataset.open = 'false';
      effortBtn.setAttribute('aria-expanded', 'false');
    });
  }

  function cleanupRailContainer(container) {
    if (!container) return;
    const st = modelRailStates.get(container);
    if (st) {
      if (st.observer) st.observer.disconnect();
      if (st.waveRaf) cancelAnimationFrame(st.waveRaf);
      if (st.waveTimer) clearTimeout(st.waveTimer);
      st.observer = null;
      st.waveRaf = 0;
      st.waveTimer = null;
      st.observedNativeBtn = null;
      st.lastMaxState = null;
      st.renderKey = '';
      st.variants = [];
    }
    trackedRailContainers.delete(container);
    const cid = container.dataset?.agxComposerId;
    if (activePopoverTarget?.container === container) closeModelPopover();
    if (activeEffortPopoverTarget?.container === container) closeEffortPopover();
    container.querySelectorAll('.agx-model-rail-wrap, .agx-max-thinking-badge, .agx-rail-shockwave').forEach(el => el.remove());
    if (cid) {
      document.querySelectorAll('.agx-model-rail-wrap[data-agx-for="' + cid + '"], .agx-max-thinking-badge[data-agx-for="' + cid + '"], .agx-rail-shockwave[data-agx-for="' + cid + '"]').forEach(el => el.remove());
    }
    container.querySelectorAll('[data-agx-native-model="hidden"]').forEach(el => el.removeAttribute('data-agx-native-model'));
  }

  function cleanupModelRail() {
    closeModelPopover(true);
    closeEffortPopover(true);
    if (nativeCatalogTimer) {
      clearTimeout(nativeCatalogTimer);
      nativeCatalogTimer = null;
    }
    nativeCatalog = { families: [], capturedAt: 0, promise: null };
    nativeCatalogAutoTried = false;
    pendingSwitchRequest = null;
    activeSwitchTarget = null;
    for (const c of Array.from(trackedRailContainers)) {
      cleanupRailContainer(c);
    }
    document.getElementById(MODEL_POPOVER_ID)?.remove();
    document.getElementById(EFFORT_POPOVER_ID)?.remove();
    document.querySelectorAll('.agx-model-rail-wrap, .agx-max-thinking-badge, .agx-rail-shockwave').forEach(el => el.remove());
    document.querySelectorAll('[data-agx-native-model="hidden"]').forEach(el => {
      el.removeAttribute('data-agx-native-model');
    });
  }

  function effortLevelIconSvg(effortKey, isMax) {
    const levelMap = { off: 0, minimal: 1, low: 1, medium: 2, high: 3, max: 4 };
    const lvl = levelMap[effortKey] ?? (isMax ? 4 : 2);
    const activeFill = isMax ? 'url(#agx-eff-max-g)' : '#2563eb';
    const dimFill = 'currentColor';
    const bars = [
      { x: 1.5, y: 10.5, h: 3.5, on: lvl >= 1 },
      { x: 5.0, y: 8.0,  h: 6.0, on: lvl >= 2 },
      { x: 8.5, y: 5.2,  h: 8.8, on: lvl >= 3 },
      { x: 12.0, y: 2.2, h: 11.8, on: lvl >= 4 }
    ];
    const defs = isMax
      ? '<defs><linearGradient id="agx-eff-max-g" x1="0" y1="1" x2="1" y2="0"><stop offset="0%" stop-color="#6366f1"/><stop offset="55%" stop-color="#ec4899"/><stop offset="100%" stop-color="#f59e0b"/></linearGradient></defs>'
      : '';
    return \`<svg viewBox="0 0 16 16" fill="none">\${defs}\${bars.map(b =>
      \`<rect x="\${b.x}" y="\${b.y}" width="2.4" height="\${b.h}" rx="1.1" fill="\${b.on ? activeFill : dimFill}" opacity="\${b.on ? '1' : '0.22'}"/>\`
    ).join('')}</svg>\`;
  }

  // 选中最高档（X-High）时，在输入框背景触发一次粒子点阵涟漪扩散，闪一下干净退场
  function triggerRailShockwave(container, sourceEl) {
    if (!container) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return;
    const wave = Array.from(container.children).find(ch => ch.classList?.contains('agx-rail-shockwave'));
    if (!wave || wave.tagName !== 'CANVAS') return;
    const rect = container.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    const st = getModelRailState(container);
    if (st.waveRaf) {
      cancelAnimationFrame(st.waveRaf);
      st.waveRaf = 0;
    }
    if (st.waveTimer) {
      clearTimeout(st.waveTimer);
      st.waveTimer = null;
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = rect.width;
    const h = rect.height;
    wave.width = Math.max(1, Math.round(w * dpr));
    wave.height = Math.max(1, Math.round(h * dpr));
    const ctx = wave.getContext('2d');
    if (!ctx) return;

    let ox = Math.min(w * 0.34, 220);
    let oy = Math.max(18, h - 20);
    const anchor = sourceEl || container.querySelector('.agx-mr-effort-btn');
    if (anchor?.getBoundingClientRect) {
      const ar = anchor.getBoundingClientRect();
      if (ar.width > 0 && ar.height > 0) {
        ox = Math.max(8, Math.min(w - 8, ar.left + ar.width / 2 - rect.left));
        oy = Math.max(8, Math.min(h - 8, ar.top + ar.height / 2 - rect.top));
      }
    }

    const maxR = Math.hypot(Math.max(ox, w - ox), Math.max(oy, h - oy)) + 32;
    const step = 9;
    const isDark = resolveScheme() === 'dark';
    const sparks = Array.from({ length: 32 }, (_, i) => ({
      angle: (Math.PI * 2 * i) / 32 + (Math.random() - 0.5) * 0.22,
      speed: 0.78 + Math.random() * 0.42,
      size: 0.7 + Math.random() * 0.95,
      tone: i % 3
    }));

    const duration = 820;
    const start = performance.now();
    wave.dataset.firing = 'true';

    const finishWave = () => {
      if (st.waveRaf) {
        cancelAnimationFrame(st.waveRaf);
        st.waveRaf = 0;
      }
      if (st.waveTimer) {
        clearTimeout(st.waveTimer);
        st.waveTimer = null;
      }
      if (wave.isConnected) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        wave.dataset.firing = 'false';
      }
    };

    st.waveTimer = setTimeout(finishWave, duration + 200);

    const draw = (now) => {
      if (!wave.isConnected) {
        finishWave();
        return;
      }
      // rAF 传入的 vsync 时间戳可能早于 performance.now()，需钳制在 [0, 1] 防止负半径抛错
      const t = Math.max(0, Math.min(1, (now - start) / duration));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      if (t >= 1) {
        finishWave();
        return;
      }

      const ease = 1 - Math.pow(1 - t, 3.2);
      const radius = Math.max(0, ease * maxR);
      const band = 46 + 28 * (1 - t);
      const fade = t < 0.65 ? 1 : Math.pow(1 - (t - 0.65) / 0.35, 1.55);
      ctx.globalCompositeOperation = isDark ? 'lighter' : 'source-over';

      // 起爆核心闪光晕（前 260ms 瞬间点亮）
      if (t < 0.32) {
        const coreAlpha = Math.sin((t / 0.32) * Math.PI) * (isDark ? 0.52 : 0.34);
        const coreR = 26 + ease * 110;
        const grad = ctx.createRadialGradient(ox, oy, 0, ox, oy, coreR);
        grad.addColorStop(0, isDark ? \`rgba(255, 255, 255, \${coreAlpha})\` : \`rgba(168, 85, 247, \${coreAlpha})\`);
        grad.addColorStop(0.45, \`rgba(168, 85, 247, \${coreAlpha * 0.68})\`);
        grad.addColorStop(1, 'rgba(99, 102, 241, 0)');
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, w, h);
      }

      // 粒子点阵涟漪主体
      const minX = Math.max(step * 0.5, Math.floor((ox - radius - band) / step) * step + step * 0.5);
      const maxX = Math.min(w - step * 0.5, ox + radius + band);
      const minY = Math.max(step * 0.5, Math.floor((oy - radius - band) / step) * step + step * 0.5);
      const maxY = Math.min(h - step * 0.5, oy + radius + band);

      for (let y = minY; y <= maxY; y += step) {
        const dy = y - oy;
        for (let x = minX; x <= maxX; x += step) {
          const dist = Math.hypot(x - ox, dy);
          const delta = dist - radius;
          if (Math.abs(delta) >= band) continue;
          const u = delta / band;
          const energy = Math.pow(Math.cos(u * Math.PI * 0.5), 1.75) * fade;
          if (energy < 0.04) continue;
          const dotR = 0.45 + energy * 1.25;
          let rgb;
          if (u > 0.22) rgb = isDark ? '129, 140, 248' : '99, 102, 241';
          else if (u > -0.25) rgb = isDark ? '232, 121, 249' : '168, 85, 247';
          else rgb = isDark ? '251, 191, 36' : '245, 158, 11';

          ctx.fillStyle = \`rgba(\${rgb}, \${Math.min(1, energy * (isDark ? 0.96 : 0.85))})\`;
          ctx.beginPath();
          ctx.arc(x, y, dotR, 0, Math.PI * 2);
          ctx.fill();

          // 波峰中心高亮点，增强冲击力
          if (energy > 0.62) {
            ctx.fillStyle = \`rgba(255, 255, 255, \${(energy - 0.55) * (isDark ? 1.5 : 0.9)})\`;
            ctx.beginPath();
            ctx.arc(x, y, dotR * 0.45, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }

      // 主涟漪光环
      const ringAlpha = fade * (isDark ? 0.72 : 0.52);
      ctx.strokeStyle = isDark ? \`rgba(232, 121, 249, \${ringAlpha})\` : \`rgba(139, 92, 246, \${ringAlpha})\`;
      ctx.lineWidth = 1.2 + 0.9 * (1 - t);
      ctx.beginPath();
      ctx.arc(ox, oy, radius, 0, Math.PI * 2);
      ctx.stroke();

      // 离散迸发微星粒子
      for (const sp of sparks) {
        const sr = radius * sp.speed + 8;
        const sx = ox + Math.cos(sp.angle) * sr;
        const sy = oy + Math.sin(sp.angle) * sr;
        if (sx < -4 || sx > w + 4 || sy < -4 || sy > h + 4) continue;
        const sa = fade * (1 - t * 0.35) * (isDark ? 0.95 : 0.78);
        const sc = sp.tone === 0 ? '192, 132, 252' : (sp.tone === 1 ? '244, 114, 182' : '251, 191, 36');
        ctx.fillStyle = \`rgba(\${sc}, \${sa})\`;
        ctx.beginPath();
        ctx.arc(sx, sy, sp.size * (0.65 + 0.55 * (1 - t)), 0, Math.PI * 2);
        ctx.fill();
      }

      st.waveRaf = requestAnimationFrame(draw);
    };

    st.waveRaf = requestAnimationFrame(draw);
  }

  function dispatchPointerSequence(el) {
    if (!el) return;
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const common = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0 };
    try { el.dispatchEvent(new PointerEvent('pointerdown', { ...common, pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1 })); } catch {}
    try { el.dispatchEvent(new MouseEvent('mousedown', { ...common, buttons: 1 })); } catch {}
    try { el.dispatchEvent(new PointerEvent('pointerup', { ...common, pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 0 })); } catch {}
    try { el.dispatchEvent(new MouseEvent('mouseup', { ...common, buttons: 0 })); } catch {}
  }

  function dispatchPointerHover(el) {
    if (!el) return;
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const common = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy };
    try { el.dispatchEvent(new PointerEvent('pointerover', { ...common, pointerId: 1, pointerType: 'mouse' })); } catch {}
    try { el.dispatchEvent(new PointerEvent('pointerenter', { ...common, bubbles: false, pointerId: 1, pointerType: 'mouse' })); } catch {}
    try { el.dispatchEvent(new MouseEvent('mouseover', common)); } catch {}
    try { el.dispatchEvent(new MouseEvent('mouseenter', { ...common, bubbles: false })); } catch {}
    try { el.dispatchEvent(new PointerEvent('pointermove', { ...common, pointerId: 1, pointerType: 'mouse' })); } catch {}
    try { el.dispatchEvent(new MouseEvent('mousemove', common)); } catch {}
    try { el.dispatchEvent(new PointerEvent('pointermove', { ...common, clientX: cx + 2, pointerId: 1, pointerType: 'mouse' })); } catch {}
    try { el.dispatchEvent(new MouseEvent('mousemove', { ...common, clientX: cx + 2 })); } catch {}
    try { el.focus?.({ preventScroll: true }); } catch {}
  }

  function dispatchRightArrow(el) {
    if (!el) return;
    const opts = { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, which: 39, bubbles: true, cancelable: true };
    try { el.dispatchEvent(new KeyboardEvent('keydown', opts)); } catch {}
    try { el.dispatchEvent(new KeyboardEvent('keyup', opts)); } catch {}
  }

  function isPluginDom(node) {
    if (!node || typeof node.closest !== 'function') return false;
    return Boolean(
      node.closest('[data-agx-owned="true"]') ||
      node.closest('#' + MODEL_POPOVER_ID) ||
      node.closest('#' + EFFORT_POPOVER_ID) ||
      node.closest('#' + CONTEXT_MENU_ID) ||
      node.closest('#' + CONTEXT_TOAST_ID) ||
      node.closest('#' + PENDING_TOOLTIP_ID) ||
      node.closest('#' + PENDING_POPOVER_ID) ||
      node.closest('#' + PENDING_MENU_ID) ||
      node.closest('#' + SETTINGS_PANEL_ID) ||
      node.closest('#' + WIDGET_ID)
    );
  }

  function getNewBodyRoots(beforeChildrenSet) {
    const roots = [];
    for (const child of Array.from(document.body.children || [])) {
      if (isPluginDom(child)) continue;
      if (!beforeChildrenSet.has(child)) roots.push(child);
    }
    return roots;
  }

  const MENU_CONTAINER_ROLES = new Set(['menu', 'listbox', 'menubar', 'radiogroup', 'group', 'dialog', 'tooltip']);
  const MENU_ITEM_SELECTOR = '[role="menuitem"], [role="option"], [role="menuitemradio"], [role="menuitemcheckbox"]';

  function collectMenuItems(excludeSet, extraRoots = []) {
    const rootSet = new Set();
    document.querySelectorAll('[role="menu"], [role="listbox"], [data-radix-popper-content-wrapper], [data-floating-ui-portal], [data-headlessui-portal]')
      .forEach(box => {
        if (!isPluginDom(box)) rootSet.add(box);
      });
    extraRoots.forEach(box => {
      if (box && !isPluginDom(box)) rootSet.add(box);
    });

    const roots = Array.from(rootSet);
    const candidates = [];
    let matchedSemantic = false;
    roots.forEach(box => {
      const semantic = Array.from(box.querySelectorAll(MENU_ITEM_SELECTOR));
      if (semantic.length) {
        matchedSemantic = true;
        candidates.push(...semantic);
      }
    });
    if (!matchedSemantic) {
      roots.forEach(box => {
        candidates.push(...Array.from(box.querySelectorAll('button')));
      });
    }

    const raw = [];
    const seen = new Set();
    for (const item of candidates) {
      if (seen.has(item) || isPluginDom(item)) continue;
      const role = (item.getAttribute('role') || '').toLowerCase();
      if (MENU_CONTAINER_ROLES.has(role)) continue;
      if (item.querySelector(MENU_ITEM_SELECTOR)) continue;
      if (excludeSet && excludeSet.has(item)) continue;
      const r = item.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const txt = (item.innerText || item.textContent || '').replace(/\\s+/g, ' ').trim();
      if (!txt) continue;
      seen.add(item);
      raw.push(item);
    }

    // 过滤嵌套重复的父容器，只保留最内层实际选项
    return raw.filter(el => !raw.some(other => other !== el && el.contains(other)));
  }

  async function waitForCondition(fn, timeoutMs = 420, stepMs = 28) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = fn();
      if (res) return res;
      await new Promise(r => setTimeout(r, stepMs));
    }
    return fn();
  }

  function hasOpenNativeMenu(nativeBtn) {
    if (collectMenuItems().length > 0) return true;
    if (nativeBtn?.getAttribute?.('aria-expanded') === 'true') return true;
    return Array.from(document.querySelectorAll('[role="menu"]')).some(m => {
      if (isPluginDom(m)) return false;
      const r = m.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
  }

  async function openNativeMenu(nativeBtn, beforeItems, beforeBodyChildren) {
    if (!nativeBtn) return [];
    // 先仅派发标准 click()，避免 pointerdown + click 双发导致同一触发器“刚开又关”
    try { nativeBtn.click(); } catch {}
    let items = await waitForCondition(() => {
      const list = collectMenuItems(beforeItems, getNewBodyRoots(beforeBodyChildren));
      return list.length ? list : null;
    }, 260, 25);

    if ((!items || !items.length) && nativeBtn.getAttribute('aria-expanded') !== 'true') {
      dispatchPointerSequence(nativeBtn);
      items = await waitForCondition(() => {
        const list = collectMenuItems(beforeItems, getNewBodyRoots(beforeBodyChildren));
        return list.length ? list : null;
      }, 330, 28);
    }
    return items || [];
  }

  function closeNativeMenu() {
    const down = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
    const active = document.activeElement;
    if (active && typeof active.dispatchEvent === 'function') {
      try { active.dispatchEvent(new KeyboardEvent('keydown', down)); } catch {}
      try { active.dispatchEvent(new KeyboardEvent('keyup', down)); } catch {}
    }
    try { document.dispatchEvent(new KeyboardEvent('keydown', down)); } catch {}
    try { document.dispatchEvent(new KeyboardEvent('keyup', down)); } catch {}
    try { window.dispatchEvent(new KeyboardEvent('keydown', down)); } catch {}
    try { window.dispatchEvent(new KeyboardEvent('keyup', down)); } catch {}
  }

  async function waitMenuClosed(timeoutMs = 240, nativeBtn = null) {
    return waitForCondition(() => !hasOpenNativeMenu(nativeBtn), timeoutMs, 24);
  }

  async function dismissNativeMenu(timeoutMs = 220, nativeBtn = null) {
    if (!hasOpenNativeMenu(nativeBtn)) return true;
    closeNativeMenu();
    if (await waitMenuClosed(Math.min(100, timeoutMs), nativeBtn)) return true;
    // 部分组件库（如监听外部 pointerdown 的弹层）不响应合成 Escape 时，派发安全外部点击收起
    const outsideOpts = { bubbles: true, cancelable: true, view: window, clientX: 2, clientY: 2, button: 0 };
    try { document.body.dispatchEvent(new PointerEvent('pointerdown', { ...outsideOpts, pointerId: 1, pointerType: 'mouse', buttons: 1 })); } catch {}
    try { document.body.dispatchEvent(new MouseEvent('mousedown', { ...outsideOpts, buttons: 1 })); } catch {}
    try { document.body.dispatchEvent(new PointerEvent('pointerup', { ...outsideOpts, pointerId: 1, pointerType: 'mouse', buttons: 0 })); } catch {}
    try { document.body.dispatchEvent(new MouseEvent('mouseup', { ...outsideOpts, buttons: 0 })); } catch {}
    return waitMenuClosed(timeoutMs, nativeBtn);
  }

  function extractMenuItemTitle(el) {
    const raw = String(el?.innerText || el?.textContent || '');
    const lines = raw.split(/\\r?\\n/).map(s => s.replace(/\\s+/g, ' ').trim()).filter(Boolean);
    const title = lines[0] || '';
    if (!title || title.length > 64) return '';
    if (/^(new|beta|preview|manage models|configure models|模型设置|管理模型|查看用量|用量|配额|view[\\s-]*usage|check[\\s-]*usage|usage|quota)$/i.test(title)) return '';
    return title;
  }

  function extractMenuItemSubtitle(el) {
    const raw = String(el?.innerText || el?.textContent || '');
    const lines = raw.split(/\\r?\\n/).map(s => s.replace(/\\s+/g, ' ').trim()).filter(Boolean);
    for (let i = 1; i < lines.length; i += 1) {
      if (/^(new|beta|preview)$/i.test(lines[i])) continue;
      if (lines[i].length <= 48) return lines[i];
    }
    return '';
  }

  async function captureNativeMenuCatalog(nativeBtn, force = false) {
    if (!nativeBtn) return [];
    if (!force && nativeCatalog.families.length && Date.now() - nativeCatalog.capturedAt < 300000) {
      return nativeCatalog.families;
    }
    if (nativeCatalog.promise) return nativeCatalog.promise;
    if (nativeSwitching) return nativeCatalog.families;

    nativeCatalog.promise = (async () => {
      nativeSwitching = true;
      const captured = [];
      try {
        document.documentElement.setAttribute('data-agx-silent-menu', 'true');
        if (hasOpenNativeMenu(nativeBtn)) {
          await dismissNativeMenu(240, nativeBtn);
        }
        const beforeItems = new Set(collectMenuItems());
        const beforeBodyChildren = new Set(Array.from(document.body.children || []));
        const items = await openNativeMenu(nativeBtn, beforeItems, beforeBodyChildren);

        const map = new Map();
        for (const el of items) {
          const testId = el.getAttribute('data-testid') || '';
          const role = (el.getAttribute('role') || '').toLowerCase();
          if (testId === 'model-selector-view-usage' || role === 'menuitemradio') continue;
          if (isPureEffortItem(el)) continue;
          const isOrchRow = testId === 'model-selector-orchestrator';
          const title = isOrchRow
            ? (el.getAttribute('data-model-label') || extractMenuItemTitle(el) || 'Orchestrator')
            : extractMenuItemTitle(el);
          if (!title) continue;
          let subtitle = extractMenuItemSubtitle(el);
          if (isOrchRow) {
            const rawSub = String(el.querySelector('[data-testid="model-selector-orchestrator-model"]')?.textContent || '').replace(/\\s+/g, ' ').trim();
            if (rawSub) subtitle = parseModelDisplay(rawSub).familyName || rawSub;
          }
          const parsed = parseModelDisplay(title);
          if (!parsed.familyName) continue;
          const key = parsed.familyName.toLowerCase();
          if (!map.has(key)) {
            map.set(key, {
              key,
              familyName: parsed.familyName,
              rawTitle: title,
              subtitle,
              provider: '',
              variants: []
            });
          }
          const group = map.get(key);
          if (subtitle) group.subtitle = subtitle;
          if (parsed.effortKey && !group.variants.some(v => v.effortKey === parsed.effortKey)) {
            group.variants.push({ effortKey: parsed.effortKey, displayName: title });
          }
        }
        for (const group of map.values()) {
          if (!/^orchestrator\\b/i.test(group.familyName)) {
            group.variants = enrichVariantsFromStateModels(group.familyName, group.variants);
          }
          captured.push(group);
        }
        await dismissNativeMenu(220, nativeBtn);
      } finally {
        document.documentElement.removeAttribute('data-agx-silent-menu');
        nativeSwitching = false;
      }

      if (captured.length > 0) {
        nativeCatalog = { families: captured, capturedAt: Date.now(), promise: null };
      } else {
        nativeCatalog.promise = null;
      }
      return nativeCatalog.families;
    })();

    return nativeCatalog.promise;
  }

  function matchEffortLine(str, effortKey) {
    const clean = String(str || '').replace(/\\s+/g, ' ').trim();
    if (!clean || !effortKey) return false;
    const maxRe = /\\b(extra[\\s-]*high|x-?high|max(imum)?|highest)\\b|极限|极高|超高|最高/i;
    if (effortKey === 'max') return maxRe.test(clean);
    if (effortKey === 'high') {
      if (maxRe.test(clean)) return false;
      return /\\bhigh\\b|(^|[\\s\\(（·:,，])(较高|高)($|[\\s\\(（\\)）·:,，])/i.test(clean);
    }
    if (effortKey === 'medium') return /\\b(medium|med|balanced)\\b|(^|[\\s\\(（·:,，])(中等|适中|均衡|中)($|[\\s\\(（\\)）·:,，])/i.test(clean);
    if (effortKey === 'minimal') return /\\b(minimal|min)\\b|极简|极低|最低/i.test(clean);
    if (effortKey === 'low') return /\\blow\\b|(^|[\\s\\(（·:,，])(较低|低)($|[\\s\\(（\\)）·:,，])/i.test(clean);
    if (effortKey === 'off') return /\\b(off|none|disabled)\\b|关闭/i.test(clean);
    return false;
  }

  function matchesEffortText(text, effortKey) {
    if (!effortKey) return false;
    const raw = String(text || '');
    const lines = raw.split(/\\r?\\n/).map(s => s.replace(/\\s+/g, ' ').trim()).filter(Boolean);
    const firstLine = lines[0] || '';
    if (firstLine) {
      if (matchEffortLine(firstLine, effortKey)) return true;
      // 第一行若已明确属于其他思考档位，则不再回退整段副标题，防止误判说明文本
      if (EFFORT_ORDER.some(k => k !== effortKey && matchEffortLine(firstLine, k))) return false;
    }
    const clean = raw.replace(/\\s+/g, ' ').trim();
    return matchEffortLine(clean, effortKey);
  }

  function isPureEffortItem(el) {
    const testId = el?.getAttribute?.('data-testid') || '';
    if (
      testId === 'model-selector-effort-group-row' ||
      testId === 'model-selector-orchestrator' ||
      testId === 'orchestrator-picker-row' ||
      testId === 'model-selector-view-usage'
    ) {
      return false;
    }
    const raw = String(el?.innerText || el?.textContent || '');
    const firstLine = raw.split(/\\r?\\n/).map(s => s.replace(/\\s+/g, ' ').trim()).filter(Boolean)[0] || '';
    if (!firstLine) return false;
    if (/\\b(gemini|claude|gpt|opus|sonnet|hydrogen|neon|carbon|argon|orchestrator|o[134])\\b/i.test(firstLine)) {
      return false;
    }
    const headToken = firstLine.split(/[\\(（·:\\-]/)[0].trim();
    if (normalizeEffortToken(headToken) !== null) return true;
    return EFFORT_ORDER.some(k => matchEffortLine(firstLine, k));
  }

  function matchesFamilyText(text, familyName) {
    const clean = stripModelPrefix(text);
    const target = stripModelPrefix(familyName);
    return Boolean(clean && target && (clean.includes(target) || target.includes(clean)));
  }

  function isSameModelTarget(curParsed, target) {
    if (!curParsed || !target?.familyName) return false;
    const curOrch = parseOrchestratorInfo(curParsed);
    if (curOrch.isOrchestrator !== Boolean(target.isOrchestrator)) return false;
    if (target.isOrchestrator) {
      if (target.primaryModel && curOrch.primaryModel && !matchesFamilyText(curOrch.primaryModel, target.primaryModel)) {
        return false;
      }
      return !target.effortKey || curParsed.effortKey === target.effortKey;
    }
    return matchesFamilyText(curParsed.familyName, target.familyName) &&
      (!target.effortKey || curParsed.effortKey === target.effortKey);
  }

  function flashModelFallbackToast(anchorEl) {
    const tip = document.createElement('div');
    tip.textContent = t('modelRailFallback');
    const r = anchorEl?.getBoundingClientRect?.() || { left: 24, top: window.innerHeight - 60 };
    tip.style.cssText = 'position:fixed;z-index:2147483150;padding:5px 10px;border-radius:8px;font-size:11.5px;pointer-events:none;background:var(--popover,#1f2430);color:var(--foreground,#fff);border:1px solid var(--border,rgba(128,128,128,.3));box-shadow:0 8px 20px rgba(0,0,0,.28);';
    tip.style.left = Math.max(12, Math.round(r.left)) + 'px';
    tip.style.top = Math.max(12, Math.round(r.top - 34)) + 'px';
    document.body.appendChild(tip);
    setTimeout(() => tip.remove(), 2200);
  }

  async function driveNativeModelSwitch(nativeBtn, target) {
    if (!nativeBtn || !target?.familyName) return;
    if (nativeSwitching) {
      pendingSwitchRequest = { nativeBtn, target };
      return;
    }
    const curParsed = parseModelDisplay(readNativeModelText(nativeBtn));
    if (isSameModelTarget(curParsed, target)) return;

    const isSwitchMatched = () => {
      const p = parseModelDisplay(readNativeModelText(nativeBtn));
      if (target.isOrchestrator && !target.effortKey) return parseOrchestratorInfo(p).isOrchestrator;
      const pOrch = parseOrchestratorInfo(p);
      if (pOrch.isOrchestrator !== Boolean(target.isOrchestrator)) return false;
      const nameOk = matchesFamilyText(p.familyName, target.familyName)
        || (target.primaryModel && matchesFamilyText(p.familyName, target.primaryModel));
      return nameOk && (!target.effortKey || p.effortKey === target.effortKey);
    };

    const attemptSwitch = async () => {
      let switched = false;
      // 清理上次切换遗留的退场动画/未卸载菜单，防止干扰本次元素快照
      if (hasOpenNativeMenu(nativeBtn)) {
        await dismissNativeMenu(240, nativeBtn);
      }
      const beforeItems = new Set(collectMenuItems());
      const beforeBodyChildren = new Set(Array.from(document.body.children || []));
      const firstLevel = await openNativeMenu(nativeBtn, beforeItems, beforeBodyChildren);
      const level1Set = new Set([...beforeItems, ...firstLevel]);

      const findEffortCandidate = (excludeSet) => {
        const radios = Array.from(document.querySelectorAll('[role="menuitemradio"]')).filter(el => {
          if (isPluginDom(el)) return false;
          if (excludeSet && excludeSet.has(el)) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        const radioHit = radios.find(el => matchesEffortText(el.innerText || el.textContent || '', target.effortKey));
        if (radioHit) return radioHit;

        const extraRoots = getNewBodyRoots(beforeBodyChildren);
        return collectMenuItems(excludeSet, extraRoots)
          .find(el => isPureEffortItem(el) && matchesEffortText(el.innerText || el.textContent || '', target.effortKey)) || null;
      };

      const triggerEffortItem = async (el) => {
        if (!el) return false;
        const prevTxt = readNativeModelText(nativeBtn);
        try { el.click(); } catch {}
        const changed = await waitForCondition(() => {
          const curTxt = readNativeModelText(nativeBtn);
          return curTxt !== prevTxt || !hasOpenNativeMenu(nativeBtn);
        }, 110, 22);
        if (!changed) {
          dispatchPointerSequence(el);
        }
        return true;
      };

      const pickEffortInSubmenu = async (rowEl, baseExcludeSet) => {
        if (!rowEl) return false;
        dispatchPointerHover(rowEl);
        let subEffortItem = await waitForCondition(() => findEffortCandidate(baseExcludeSet), 340, 22);

        if (!subEffortItem && rowEl.getAttribute('aria-expanded') !== 'true') {
          dispatchRightArrow(rowEl);
          subEffortItem = await waitForCondition(() => findEffortCandidate(baseExcludeSet), 160, 22);
        }

        if (!subEffortItem && rowEl.getAttribute('aria-expanded') !== 'true') {
          try { rowEl.click(); } catch {}
          subEffortItem = await waitForCondition(() => findEffortCandidate(baseExcludeSet), 240, 24);
        }

        if (subEffortItem) {
          return triggerEffortItem(subEffortItem);
        }
        return false;
      };

      const modelRows = firstLevel.filter(el =>
        !isPureEffortItem(el) &&
        el.getAttribute('data-testid') !== 'model-selector-view-usage'
      );

      if (firstLevel.length) {
        const rawNorm = String(target.rawTitle || '').replace(/\\s+/g, ' ').trim().toLowerCase();
        const findOrchRow = () =>
          modelRows.find(el => el.getAttribute('data-testid') === 'model-selector-orchestrator') ||
          (rawNorm && modelRows.find(el => extractMenuItemTitle(el).toLowerCase() === rawNorm)) ||
          modelRows.find(el => /^orchestrator\\b/i.test((extractMenuItemTitle(el) || el.innerText || '').trim()));

        if (target.isOrchestrator && !target.effortKey) {
          const orchRow = findOrchRow();
          if (orchRow) {
            try { orchRow.click(); } catch {}
            switched = true;
          }
        } else if (target.isOrchestrator && target.effortKey) {
          // Base UI 中 Orchestrator 切换思考档位为 3 级菜单：Orchestrator 行 -> 主模型行 -> radio 档位
          const orchRow = findOrchRow();
          if (orchRow) {
            const findOrchPickerRows = () => {
              const explicit = Array.from(document.querySelectorAll('[data-testid="orchestrator-picker-row"]')).filter(el => {
                if (isPluginDom(el) || level1Set.has(el)) return false;
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              if (explicit.length) return explicit;
              const extraRoots = getNewBodyRoots(beforeBodyChildren);
              return collectMenuItems(level1Set, extraRoots).filter(el =>
                !isPureEffortItem(el) &&
                el.getAttribute('role') !== 'menuitemradio' &&
                el.getAttribute('data-testid') !== 'model-selector-view-usage'
              );
            };

            dispatchPointerHover(orchRow);
            let pickerRows = await waitForCondition(() => {
              const list = findOrchPickerRows();
              return list.length ? list : null;
            }, 340, 22);

            if ((!pickerRows || !pickerRows.length) && orchRow.getAttribute('aria-expanded') !== 'true') {
              dispatchRightArrow(orchRow);
              pickerRows = await waitForCondition(() => {
                const list = findOrchPickerRows();
                return list.length ? list : null;
              }, 160, 22);
            }

            if (pickerRows && pickerRows.length) {
              const primaryName = target.primaryModel || resolveGlobalOrchestratorPrimary() || getLastOrchestratorPrimary(nativeBtn.closest?.('[data-agx-composer-id]')) || '';
              const pickerRow = (primaryName && pickerRows.find(el =>
                matchesFamilyText(extractMenuItemTitle(el) || el.innerText || el.textContent || '', primaryName)
              )) || pickerRows[0];
              const level2Set = new Set([...level1Set, ...pickerRows]);
              switched = await pickEffortInSubmenu(pickerRow, level2Set);
            }
          }
        } else {
          const normalRows = modelRows.filter(el =>
            el.getAttribute('data-testid') !== 'model-selector-orchestrator' &&
            !/^orchestrator\\b/i.test((extractMenuItemTitle(el) || el.innerText || '').trim())
          );
          const direct = normalRows.find(el => {
            if (el.getAttribute('aria-haspopup') === 'menu') return false;
            if (el.getAttribute('data-testid') === 'model-selector-effort-group-row') return false;
            const title = extractMenuItemTitle(el);
            const txt = title || (el.innerText || el.textContent || '');
            if (!matchesFamilyText(txt, target.familyName)) return false;
            if (!target.effortKey) return true;
            return matchesEffortText(txt, target.effortKey);
          });
          if (direct) {
            try { direct.click(); } catch {}
            switched = true;
          } else {
            const familyRow = (rawNorm && normalRows.find(el => extractMenuItemTitle(el).toLowerCase() === rawNorm))
              || normalRows.find(el => matchesFamilyText(extractMenuItemTitle(el) || el.innerText || el.textContent || '', target.familyName));
            if (familyRow) {
              switched = await pickEffortInSubmenu(familyRow, level1Set);
            }
          }
        }
      }

      if (switched) {
        await waitForCondition(isSwitchMatched, 360, 25);
        const closed = await waitMenuClosed(180, nativeBtn);
        if (!closed) {
          await dismissNativeMenu(220, nativeBtn);
        }
      } else {
        await dismissNativeMenu(220, nativeBtn);
      }
      return isSwitchMatched();
    };

    nativeSwitching = true;
    activeSwitchTarget = target;
    let ok = false;
    try {
      document.documentElement.setAttribute('data-agx-silent-menu', 'true');
      ok = await attemptSwitch();
      if (!ok && !pendingSwitchRequest) {
        await dismissNativeMenu(240, nativeBtn);
        ok = await attemptSwitch();
      }
    } finally {
      document.documentElement.removeAttribute('data-agx-silent-menu');
      nativeSwitching = false;
      activeSwitchTarget = null;
    }

    const nextQueued = pendingSwitchRequest;
    pendingSwitchRequest = null;
    if (!ok && !nextQueued) {
      const wrapAnchor = nativeBtn.parentElement?.querySelector('.agx-model-rail-wrap') || nativeBtn;
      flashModelFallbackToast(wrapAnchor);
      try { nativeBtn.click(); } catch {}
    }
    if (!nextQueued) {
      syncModelRail();
    } else {
      void driveNativeModelSwitch(nextQueued.nativeBtn, nextQueued.target);
    }
  }

  function renderModelPopover(anchorBtn, families, curFamilyKey, targetCtx) {
    activePopoverTarget = targetCtx || null;
    let pop = document.getElementById(MODEL_POPOVER_ID);
    if (!pop) {
      pop = document.createElement('div');
      pop.id = MODEL_POPOVER_ID;
      pop.setAttribute('role', 'listbox');
      document.body.appendChild(pop);
      pop.addEventListener('click', (e) => {
        const item = e.target.closest?.('[data-agx-pick-family]');
        if (!item) return;
        e.stopPropagation();
        const key = item.getAttribute('data-agx-pick-family');
        const targetCtxNow = activePopoverTarget;
        const container = targetCtxNow?.container || findComposerContainer();
        const nativeBtn = (targetCtxNow?.nativeBtn && targetCtxNow.nativeBtn.isConnected)
          ? targetCtxNow.nativeBtn
          : (container ? findNativeModelButton(container) : null);
        const curParsed = nativeBtn ? parseModelDisplay(readNativeModelText(nativeBtn)) : null;
        const picked = nativeCatalog.families.find(f => f.key === key);
        closeModelPopover();
        if (picked && nativeBtn) {
          const isOrch = /^orchestrator\\b/i.test(picked.familyName);
          if (isOrch && !picked.variants.length) {
            void driveNativeModelSwitch(nativeBtn, {
              familyName: picked.familyName,
              rawTitle: picked.rawTitle,
              effortKey: null,
              isOrchestrator: true
            });
          } else {
            const v = resolveClosestVariant(picked, curParsed?.effortKey || null);
            void driveNativeModelSwitch(nativeBtn, {
              familyName: picked.familyName,
              rawTitle: picked.rawTitle,
              effortKey: v.effortKey,
              displayName: v.displayName,
              isOrchestrator: isOrch
            });
          }
        }
      });
    }

    const checkSvg = '<svg class="agx-mp-check" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5l3 3 6-6.5"/></svg>';
    const orchPrimaryFallback = getLastOrchestratorPrimary(targetCtx?.container);
    const liveParsed = targetCtx?.nativeBtn?.isConnected
      ? parseModelDisplay(readNativeModelText(targetCtx.nativeBtn))
      : null;
    const liveOrchPrimary = liveParsed ? parseOrchestratorInfo(liveParsed).primaryModel : '';
    const globalOrchPrimary = resolveGlobalOrchestratorPrimary();
    pop.innerHTML = \`<div class="agx-mp-head"><span>\${escapeHtml(t('modelPickerTitle'))}</span></div>\` +
      families.map((f, idx) => {
        const selected = f.key === curFamilyKey;
        const isOrch = /^orchestrator\\b/i.test(f.familyName);
        const subEfforts = f.variants.map(v => v.effortKey ? (EFFORT_META[v.effortKey]?.en || v.effortKey) : '').filter(Boolean);
        const orchPrimary = isOrch ? (liveOrchPrimary || globalOrchPrimary || f.subtitle || orchPrimaryFallback) : '';
        const subText = orchPrimary
          ? \`\${t('orchestratorPrimaryPrefix')} · \${orchPrimary}\`
          : (subEfforts.length ? subEfforts.join(' · ') : (f.subtitle || ''));
        const staggerIdx = Math.min(6, families.length - 1 - idx);
        return \`<button type="button" class="agx-mp-item" style="--agx-mp-i:\${staggerIdx}" data-agx-pick-family="\${escapeHtml(f.key)}" data-selected="\${selected ? 'true' : 'false'}" role="option" aria-selected="\${selected ? 'true' : 'false'}">
          <span class="agx-mp-icon">\${modelFamilyIconSvg(isOrch && orchPrimary ? orchPrimary : f.familyName, f.provider)}</span>
          <span class="agx-mp-main">
            <span class="agx-mp-title">\${escapeHtml(f.familyName)}</span>
            \${subText ? \`<span class="agx-mp-sub">\${escapeHtml(subText)}</span>\` : ''}
          </span>
          \${checkSvg}
        </button>\`;
      }).join('');

    openPopoverWithAnim(pop, anchorBtn, 'model');
  }

  function renderEffortPopover(anchorBtn, variants, curEffortKey, targetCtx) {
    activeEffortPopoverTarget = targetCtx || null;
    let pop = document.getElementById(EFFORT_POPOVER_ID);
    if (!pop) {
      pop = document.createElement('div');
      pop.id = EFFORT_POPOVER_ID;
      pop.setAttribute('role', 'listbox');
      document.body.appendChild(pop);
      pop.addEventListener('click', (e) => {
        const item = e.target.closest?.('[data-agx-pick-effort]');
        if (!item) return;
        e.stopPropagation();
        const effortKey = item.getAttribute('data-agx-pick-effort');
        const targetCtxNow = activeEffortPopoverTarget;
        const container = targetCtxNow?.container || findComposerContainer();
        const nativeBtn = (targetCtxNow?.nativeBtn && targetCtxNow.nativeBtn.isConnected)
          ? targetCtxNow.nativeBtn
          : (container ? findNativeModelButton(container) : null);
        const anchor = (targetCtxNow?.anchorBtn && targetCtxNow.anchorBtn.isConnected)
          ? targetCtxNow.anchorBtn
          : container?.querySelector('.agx-mr-effort-btn');
        closeEffortPopover();
        if (!nativeBtn || !effortKey || !container) return;
        const cp = parseModelDisplay(readNativeModelText(nativeBtn));
        if (!cp) return;

        const ownedSt = getModelRailState(container);
        const list = ownedSt.variants || [];
        const isLast = list.length > 0 && list[list.length - 1]?.effortKey === effortKey;
        if (anchor) {
          const em = EFFORT_META[effortKey] || { en: effortKey };
          anchor.dataset.effort = effortKey;
          anchor.dataset.max = isLast ? 'true' : 'false';
          const labelEl = anchor.querySelector('.agx-mr-effort-label');
          if (labelEl) labelEl.dataset.label = em.en;
          if (isLast && ownedSt.lastMaxState !== true) triggerRailShockwave(container, anchor);
          ownedSt.lastMaxState = isLast;
        }

        const activeTarget = pendingSwitchRequest?.nativeBtn === nativeBtn
          ? pendingSwitchRequest.target
          : (nativeSwitching ? activeSwitchTarget : null);
        const matched = matchCurrentFamily(nativeCatalog.families, cp);
        const curOrch = parseOrchestratorInfo(cp);
        const pModel = curOrch.primaryModel || matched?.subtitle || resolveGlobalOrchestratorPrimary() || ownedSt.lastOrchestratorPrimary || '';
        void driveNativeModelSwitch(nativeBtn, activeTarget ? {
          ...activeTarget,
          effortKey
        } : {
          familyName: matched?.familyName || cp.familyName,
          rawTitle: matched?.rawTitle || '',
          effortKey,
          isOrchestrator: curOrch.isOrchestrator,
          primaryModel: pModel
        });
      });
    }

    const lang = resolveLang(state.settings.language);
    const checkSvg = '<svg class="agx-mp-check" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5l3 3 6-6.5"/></svg>';
    pop.innerHTML = \`<div class="agx-mp-head"><span>\${escapeHtml(t('effortPickerTitle'))}</span></div>\` +
      variants.map((v, idx) => {
        const em = EFFORT_META[v.effortKey] || { en: v.effortKey, zh: v.effortKey, descZh: '', descEn: '' };
        const selected = v.effortKey === curEffortKey;
        const isMaxItem = idx === variants.length - 1;
        const title = lang === 'zh' ? \`\${em.en} · \${em.zh}\` : em.en;
        const desc = lang === 'zh' ? em.descZh : em.descEn;
        const staggerIdx = Math.min(6, variants.length - 1 - idx);
        return \`<button type="button" class="agx-mp-item" style="--agx-mp-i:\${staggerIdx}" data-agx-pick-effort="\${escapeHtml(v.effortKey)}" data-selected="\${selected ? 'true' : 'false'}" data-max="\${isMaxItem ? 'true' : 'false'}" role="option" aria-selected="\${selected ? 'true' : 'false'}">
          <span class="agx-mp-icon">\${effortLevelIconSvg(v.effortKey, isMaxItem)}</span>
          <span class="agx-mp-main">
            <span class="agx-mp-title" data-label="\${escapeHtml(title)}"></span>
            \${desc ? \`<span class="agx-mp-sub">\${escapeHtml(desc)}</span>\` : ''}
          </span>
          \${checkSvg}
        </button>\`;
      }).join('');

    openPopoverWithAnim(pop, anchorBtn, 'effort');
  }

  function syncModelRailFor(container) {
    const cfg = state.settings;
    const nativeBtn = findNativeModelButton(container);
    if (!nativeBtn || !nativeBtn.parentElement) {
      cleanupRailContainer(container);
      return;
    }

    const cid = ensureComposerId(container);
    const existingWrap = Array.from(nativeBtn.parentElement.children).find(ch =>
      ch.classList?.contains('agx-model-rail-wrap') && ch.dataset.agxFor === cid
    ) || nativeBtn.parentElement.querySelector('.agx-model-rail-wrap');

    // 原生菜单切换/目录采集进行中时跳过已挂载容器的重同步，避免 body MutationObserver 触发 ensureMounted 把乐观滑块拉回后再滑一次
    if ((nativeSwitching || pendingSwitchRequest) && existingWrap) {
      return;
    }

    const st = getModelRailState(container);

    if (st.observedNativeBtn !== nativeBtn) {
      if (st.observer) st.observer.disconnect();
      st.observedNativeBtn = nativeBtn;
      st.observer = new MutationObserver(() => {
        if (!nativeSwitching) syncModelRailFor(container);
      });
      st.observer.observe(nativeBtn, {
        childList: true,
        characterData: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-model-label']
      });
    }
    if (nativeBtn.getAttribute('data-agx-native-model') !== 'hidden') {
      nativeBtn.setAttribute('data-agx-native-model', 'hidden');
    }

    if (!nativeCatalog.families.length && !nativeCatalogAutoTried && !nativeCatalogTimer) {
      nativeCatalogAutoTried = true;
      nativeCatalogTimer = setTimeout(() => {
        nativeCatalogTimer = null;
        const nb = findNativeModelButton(container) || findNativeModelButton(findComposerContainer());
        if (nb) {
          void captureNativeMenuCatalog(nb).then(() => {
            for (const c of trackedRailContainers) {
              const cst = modelRailStates.get(c);
              if (cst) cst.renderKey = '';
            }
            syncModelRail();
          });
        }
      }, 260);
    }

    const curParsed = parseModelDisplay(readNativeModelText(nativeBtn));
    if (!curParsed.familyName) return;
    const orchInfo = parseOrchestratorInfo(curParsed);
    const matchedNative = matchCurrentFamily(nativeCatalog.families, curParsed);
    if (orchInfo.isOrchestrator && orchInfo.primaryModel) {
      st.lastOrchestratorPrimary = orchInfo.primaryModel;
      if (matchedNative) matchedNative.subtitle = orchInfo.primaryModel;
    }
    const orchPrimary = orchInfo.isOrchestrator
      ? (orchInfo.primaryModel || matchedNative?.subtitle || resolveGlobalOrchestratorPrimary() || st.lastOrchestratorPrimary || '')
      : '';
    const displayFamilyName = orchInfo.isOrchestrator
      ? (orchPrimary ? ('Orchestrator · ' + orchPrimary) : 'Orchestrator')
      : (matchedNative?.familyName || curParsed.familyName);
    const effortLookupName = orchInfo.isOrchestrator ? orchPrimary : displayFamilyName;
    const variants = (!orchInfo.isOrchestrator && matchedNative?.variants?.length)
      ? matchedNative.variants
      : enrichVariantsFromStateModels(effortLookupName, curParsed.effortKey ? [{
        effortKey: curParsed.effortKey,
        displayName: curParsed.displayName
      }] : []);
    const showRail = variants.length >= 2;
    st.variants = variants;
    if (!showRail && activeEffortPopoverTarget?.container === container) {
      closeEffortPopover();
    }
    const curVariantIdx = showRail ? variants.findIndex(v => v.effortKey === curParsed.effortKey) : -1;
    const isMax = Boolean(showRail && curVariantIdx >= 0 && curVariantIdx === variants.length - 1);

    let wrap = existingWrap;
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = 'agx-model-rail-wrap';
      wrap.dataset.agxOwned = 'true';
      wrap.dataset.agxFor = cid;
      wrap.addEventListener('click', async (e) => {
        const ownedContainer = wrap.closest('[data-agx-composer-id]') || findComposerById(wrap.dataset.agxFor);
        if (!ownedContainer) return;
        const ownedSt = getModelRailState(ownedContainer);
        const nb = findNativeModelButton(ownedContainer);

        const modelBtn = e.target.closest?.('.agx-mr-model-btn');
        if (modelBtn) {
          e.stopPropagation();
          closeEffortPopover();
          if (modelPopoverOpen && activePopoverTarget?.container === ownedContainer) {
            closeModelPopover();
            return;
          }
          closeModelPopover();
          if (!nb) return;
          const families = await captureNativeMenuCatalog(nb);
          if (!families.length) {
            try { nb.click(); } catch {}
            return;
          }
          const cp = parseModelDisplay(readNativeModelText(nb));
          const matched = matchCurrentFamily(families, cp);
          modelPopoverOpen = true;
          modelBtn.dataset.open = 'true';
          modelBtn.setAttribute('aria-expanded', 'true');
          renderModelPopover(modelBtn, families, matched ? matched.key : cp.familyName.toLowerCase(), {
            container: ownedContainer,
            nativeBtn: nb,
            anchorBtn: modelBtn
          });
          return;
        }
        const effortBtn = e.target.closest?.('.agx-mr-effort-btn');
        if (effortBtn) {
          e.stopPropagation();
          closeModelPopover();
          if (effortPopoverOpen && activeEffortPopoverTarget?.container === ownedContainer) {
            closeEffortPopover();
            return;
          }
          closeEffortPopover();
          const list = ownedSt.variants || [];
          if (!nb || list.length < 2) return;
          const curEffort = effortBtn.dataset.effort || parseModelDisplay(readNativeModelText(nb))?.effortKey || '';
          effortPopoverOpen = true;
          effortBtn.dataset.open = 'true';
          effortBtn.setAttribute('aria-expanded', 'true');
          renderEffortPopover(effortBtn, list, curEffort, {
            container: ownedContainer,
            nativeBtn: nb,
            anchorBtn: effortBtn
          });
        }
      });
    } else {
      wrap.dataset.agxFor = cid;
    }

    if (wrap.parentElement !== nativeBtn.parentElement || wrap.previousElementSibling !== nativeBtn) {
      nativeBtn.parentElement.insertBefore(wrap, nativeBtn.nextSibling);
    }

    let wave = Array.from(container.children).find(ch => ch.classList?.contains('agx-rail-shockwave'));
    if (wave && wave.tagName !== 'CANVAS') {
      wave.remove();
      wave = null;
    }
    if (!wave) {
      wave = document.createElement('canvas');
      wave.className = 'agx-rail-shockwave';
      wave.dataset.agxOwned = 'true';
      wave.dataset.agxFor = cid;
      wave.setAttribute('aria-hidden', 'true');
      container.appendChild(wave);
    } else {
      wave.dataset.agxFor = cid;
    }

    const lang = resolveLang(cfg.language);
    const isThisPopoverOpen = Boolean(modelPopoverOpen && activePopoverTarget?.container === container);
    const isThisEffortOpen = Boolean(effortPopoverOpen && activeEffortPopoverTarget?.container === container);
    const curEffortMeta = curParsed.effortKey ? (EFFORT_META[curParsed.effortKey] || { en: curParsed.effortKey }) : { en: '' };
    // 仅在模型、档位集合或语言变化时重建 DOM；同模型切思考档位走原地更新
    const nextKey = [
      displayFamilyName,
      st.lastOrchestratorPrimary,
      variants.map(v => v.effortKey).join(','),
      lang
    ].join('|');

    if (st.renderKey !== nextKey || !wrap.firstElementChild) {
      st.renderKey = nextKey;
      const iconSvg = modelFamilyIconSvg(orchInfo.isOrchestrator && orchPrimary ? orchPrimary : displayFamilyName, matchedNative?.provider);
      const chevronSvg = '<svg class="agx-mr-chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4.5 6.2L8 9.7l3.5-3.5"/></svg>';
      const effortBtnHtml = showRail ? \`
        <button type="button" class="agx-mr-effort-btn" data-effort="\${escapeHtml(curParsed.effortKey || '')}" data-max="\${isMax ? 'true' : 'false'}" data-open="\${isThisEffortOpen ? 'true' : 'false'}" aria-haspopup="listbox" aria-expanded="\${isThisEffortOpen ? 'true' : 'false'}">
          <span class="agx-mr-effort-label" data-label="\${escapeHtml(curEffortMeta.en)}"></span>
          \${chevronSvg}
        </button>
      \` : '';
      wrap.innerHTML = \`
        <button type="button" class="agx-mr-model-btn" data-open="\${isThisPopoverOpen ? 'true' : 'false'}" aria-haspopup="listbox" aria-expanded="\${isThisPopoverOpen ? 'true' : 'false'}">
          <span class="agx-mr-model-icon">\${iconSvg}</span>
          <span class="agx-mr-model-name">\${escapeHtml(displayFamilyName)}</span>
          \${chevronSvg}
        </button>
        \${effortBtnHtml}
      \`;
      // 首次挂载或切换对话水合窗口内只静默记录最高档状态，不误播扩散动画
      touchRouteState();
      const canAutoShock = st.lastMaxState === false && (!lastRouteChangedAt || (Date.now() - lastRouteChangedAt) >= 800);
      if (isMax && canAutoShock) triggerRailShockwave(container, wrap.querySelector('.agx-mr-effort-btn'));
      st.lastMaxState = isMax;
    } else if (showRail) {
      const effortBtn = wrap.querySelector('.agx-mr-effort-btn');
      if (effortBtn) {
        effortBtn.dataset.effort = curParsed.effortKey || '';
        effortBtn.dataset.max = isMax ? 'true' : 'false';
        effortBtn.dataset.open = isThisEffortOpen ? 'true' : 'false';
        effortBtn.setAttribute('aria-expanded', isThisEffortOpen ? 'true' : 'false');
        const labelEl = effortBtn.querySelector('.agx-mr-effort-label');
        if (labelEl && labelEl.dataset.label !== curEffortMeta.en) {
          labelEl.dataset.label = curEffortMeta.en;
        }
      }
      touchRouteState();
      const canAutoShock = st.lastMaxState === false && (!lastRouteChangedAt || (Date.now() - lastRouteChangedAt) >= 800);
      if (isMax && canAutoShock) triggerRailShockwave(container, effortBtn);
      st.lastMaxState = isMax;
    }
  }

  function syncModelRail() {
    const cfg = state.settings;
    if (!cfg.masterEnabled || !cfg.modelRailEnabled) {
      cleanupModelRail();
      return;
    }
    const containers = findComposerContainers();
    if (!containers.length) {
      cleanupModelRail();
      return;
    }
    const activeSet = new Set(containers);
    for (const prevContainer of Array.from(trackedRailContainers)) {
      if (!activeSet.has(prevContainer) || !prevContainer.isConnected) {
        cleanupRailContainer(prevContainer);
      }
    }
    const activeIds = new Set(containers.map(ensureComposerId));
    document.querySelectorAll('.agx-model-rail-wrap, .agx-max-thinking-badge, .agx-rail-shockwave').forEach(el => {
      const cid = el.dataset?.agxFor;
      if (!cid || !activeIds.has(cid)) el.remove();
    });
    for (const container of containers) {
      syncModelRailFor(container);
    }
  }

  // --- 提示词增强：多输入框独立记忆与状态，支持优化中取消、修改后独立还原原文 ---
  const enhanceStates = new WeakMap();
  const trackedEnhanceContainers = new Set();
  const pendingEnhanceByRequestId = new Map();
  let enhanceSeq = 0;
  let enhancePlaceRaf = null;

  function getEnhanceState(container) {
    let st = enhanceStates.get(container);
    if (!st) {
      st = {
        btn: null,
        undoBtn: null,
        memory: { original: '', enhanced: '', path: '' },
        flashTimer: null,
        pendingEnhance: null,
        pendingModelEnhance: null,
        lastPath: ''
      };
      enhanceStates.set(container, st);
    }
    trackedEnhanceContainers.add(container);
    return st;
  }

  function normalizeForCompare(str) {
    return String(str || '').replace(/\\s+/g, '');
  }

  function clearEnhanceMemory(st) {
    if (!st) return;
    st.memory.original = '';
    st.memory.enhanced = '';
    st.memory.path = '';
  }

  function cleanupEnhancerContainer(container) {
    if (!container) return;
    const st = enhanceStates.get(container);
    if (st) {
      if (st.flashTimer) clearTimeout(st.flashTimer);
      st.flashTimer = null;
      if (st.pendingModelEnhance) {
        clearTimeout(st.pendingModelEnhance.timer);
        pendingEnhanceByRequestId.delete(st.pendingModelEnhance.requestId);
        st.pendingModelEnhance = null;
      }
      st.pendingEnhance = null;
      st.btn?.remove();
      st.undoBtn?.remove();
      st.btn = null;
      st.undoBtn = null;
    }
    trackedEnhanceContainers.delete(container);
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
  window.__antigravityXIsEnhanceActive = (requestId) => {
    const container = pendingEnhanceByRequestId.get(requestId);
    const st = container ? enhanceStates.get(container) : null;
    return Boolean(st?.pendingModelEnhance && st.pendingModelEnhance.requestId === requestId);
  };

  function findComposerEditor(container = null) {
    let box = container;
    if (!box) {
      const activeBox = document.activeElement?.closest?.('[data-agx-composer-id]');
      box = activeBox || findComposerContainer();
    }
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

  function computeEnhanceState(st, currentText) {
    const normCur = normalizeForCompare(currentText);
    if (!normCur) return 'idle';
    if (!st?.memory?.enhanced || !st?.memory?.original) return 'idle';
    if (normCur === normalizeForCompare(st.memory.enhanced)) return 'done';
    if (normCur === normalizeForCompare(st.memory.original)) return 'idle';
    return 'modified';
  }

  function refreshEnhanceState(container, st = null) {
    const stateObj = st || (container ? enhanceStates.get(container) : null);
    const btn = stateObj?.btn;
    if (!container || !stateObj || !btn) return;
    const curPath = location.pathname;
    if (stateObj.lastPath && stateObj.lastPath !== curPath) {
      if (stateObj.pendingModelEnhance) {
        clearTimeout(stateObj.pendingModelEnhance.timer);
        pendingEnhanceByRequestId.delete(stateObj.pendingModelEnhance.requestId);
        stateObj.pendingModelEnhance = null;
        btn.dataset.loading = 'false';
      }
      clearEnhanceMemory(stateObj);
    }
    stateObj.lastPath = curPath;

    const current = getComposerText(findComposerEditor(container));
    const trimmed = current.trim();
    btn.dataset.empty = trimmed ? 'false' : 'true';

    // 输入框清空（含发送后）或用户手动改回原文时，自动清理历史还原记忆
    if (!trimmed && stateObj.memory.enhanced && !stateObj.pendingEnhance) {
      clearEnhanceMemory(stateObj);
    }
    const nextState = computeEnhanceState(stateObj, current);
    if (nextState === 'idle' && trimmed && stateObj.memory.original && normalizeForCompare(current) === normalizeForCompare(stateObj.memory.original) && !stateObj.pendingEnhance) {
      clearEnhanceMemory(stateObj);
    }
    btn.dataset.state = nextState;

    const ENHANCE_SPARKLE_SVG = '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" aria-hidden="true"><path d="M9.2 2.2L10.9 7.1L15.8 8.8L10.9 10.5L9.2 15.4L7.5 10.5L2.6 8.8L7.5 7.1L9.2 2.2Z" fill="currentColor"/><path d="M15.4 11.4L16.2 13.7L18.5 14.5L16.2 15.3L15.4 17.6L14.6 15.3L12.3 14.5L14.6 13.7L15.4 11.4Z" fill="#f59e0b"/></svg>';
    const ENHANCE_UNDO_SVG = '<svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 8.5H11.5C14.2 8.5 16 10.3 16 12.7C16 15 14.2 16.5 11.5 16.5H8"/><path d="M7.5 5.5L4.5 8.5L7.5 11.5"/></svg>';
    const icon = btn.querySelector('.agx-enh-icon');
    const wantKind = nextState === 'done' ? 'undo' : 'sparkle';
    if (icon && icon.dataset.kind !== wantKind) {
      icon.dataset.kind = wantKind;
      icon.innerHTML = wantKind === 'undo' ? ENHANCE_UNDO_SVG : ENHANCE_SPARKLE_SVG;
    }

    const undoBtn = stateObj.undoBtn;
    if (undoBtn) {
      const showUndo = nextState === 'modified' && btn.dataset.loading !== 'true' && btn.dataset.hidden !== 'true';
      undoBtn.dataset.hidden = showUndo ? 'false' : 'true';
      setEnhanceTip(undoBtn, t('enhanceUndo'));
    }
    if (!stateObj.flashTimer && btn.dataset.loading !== 'true') {
      setEnhanceTip(btn, enhanceDefaultLabel(btn));
    }
  }

  function flashEnhance(st, message) {
    const btn = st?.btn;
    if (!st || !btn) return;
    if (st.flashTimer) clearTimeout(st.flashTimer);
    setEnhanceTip(btn, message);
    btn.dataset.tip = 'true';
    st.flashTimer = setTimeout(() => {
      st.flashTimer = null;
      btn.dataset.tip = 'false';
      setEnhanceTip(btn, enhanceDefaultLabel(btn));
    }, 1900);
  }

  function setEnhanceLoading(container, st, loading) {
    const btn = st?.btn;
    if (!st || !btn) return;
    btn.dataset.loading = loading ? 'true' : 'false';
    const undoBtn = st.undoBtn;
    if (undoBtn && loading) undoBtn.dataset.hidden = 'true';
    if (loading) {
      if (st.flashTimer) {
        clearTimeout(st.flashTimer);
        st.flashTimer = null;
      }
      setEnhanceTip(btn, t('enhanceLoading'));
      btn.dataset.tip = 'true';
    } else {
      refreshEnhanceState(container, st);
      if (!st.flashTimer) {
        btn.dataset.tip = 'false';
        setEnhanceTip(btn, enhanceDefaultLabel(btn));
      }
    }
  }

  function cancelPendingEnhance(container, st) {
    if (!st?.pendingModelEnhance) return;
    clearTimeout(st.pendingModelEnhance.timer);
    pendingEnhanceByRequestId.delete(st.pendingModelEnhance.requestId);
    st.pendingModelEnhance = null;
    setEnhanceLoading(container, st, false);
    flashEnhance(st, t('enhanceCancelled'));
  }

  function resolveComposerForTextResult(composerId) {
    if (composerId) {
      const c = findComposerById(composerId);
      if (c && enhanceStates.get(c)?.pendingEnhance) return c;
    }
    for (const c of trackedEnhanceContainers) {
      if (enhanceStates.get(c)?.pendingEnhance) return c;
    }
    return null;
  }

  // 宿主（sidecar）用 CDP 原生输入把文本写进 Lexical 编辑器，结果通过这个回调传回页面
  window.__antigravityXComposerTextResult = (ok, composerId = '') => {
    const container = resolveComposerForTextResult(composerId);
    const st = container ? enhanceStates.get(container) : null;
    const pending = st?.pendingEnhance;
    if (st) st.pendingEnhance = null;
    if (!container || !st || !pending) return;
    if (!ok) {
      flashEnhance(st, t('enhanceFailed'));
      return;
    }
    if (pending.restore) {
      clearEnhanceMemory(st);
      refreshEnhanceState(container, st);
      flashEnhance(st, t('enhanceRestored'));
      return;
    }
    st.memory.original = pending.original;
    st.memory.enhanced = pending.text;
    st.memory.path = location.pathname;
    refreshEnhanceState(container, st);
    flashEnhance(st, t('enhanceDone'));
  };

  window.__antigravityXEnhanceResult = (res) => {
    if (!res) return;
    let container = res.requestId ? pendingEnhanceByRequestId.get(res.requestId) : null;
    if (!container && res.composerId) container = findComposerById(res.composerId);
    if (!container) {
      for (const c of trackedEnhanceContainers) {
        const st = enhanceStates.get(c);
        if (st?.pendingModelEnhance && (!res.requestId || st.pendingModelEnhance.requestId === res.requestId)) {
          container = c;
          break;
        }
      }
    }
    const st = container ? enhanceStates.get(container) : null;
    const pending = st?.pendingModelEnhance;
    if (!pending || (res.requestId && res.requestId !== pending.requestId)) return;
    clearTimeout(pending.timer);
    pendingEnhanceByRequestId.delete(pending.requestId);
    st.pendingModelEnhance = null;
    if (!res.ok) {
      setEnhanceLoading(container, st, false);
      const msgKey = res.reason === 'stale'
        ? 'enhanceStale'
        : (res.reason === 'composer' ? 'enhanceFailed' : 'enhanceModelFailed');
      flashEnhance(st, t(msgKey));
      return;
    }
    st.memory.original = res.original || pending.original;
    st.memory.enhanced = res.enhanced || '';
    st.memory.path = location.pathname;
    setEnhanceLoading(container, st, false);
    flashEnhance(st, t('enhanceDone'));
  };

  function requestComposerText(container, st, text, meta) {
    if (!container || !st || st.pendingEnhance) return;
    const composerId = ensureComposerId(container);
    const host = window.__antigravityXSetComposerText;
    if (typeof host === 'function') {
      const entry = { ...meta, text };
      st.pendingEnhance = entry;
      // 宿主异常/会话断开时不能一直挂着 pending，否则后续点击会被静默吞掉
      setTimeout(() => {
        if (st.pendingEnhance !== entry) return;
        st.pendingEnhance = null;
        flashEnhance(st, t('enhanceFailed'));
      }, 6000);
      try {
        host(JSON.stringify({ text, composerId }));
        return;
      } catch {}
      st.pendingEnhance = null;
    }
    // 宿主不可用时降级直接改 DOM（textarea 有效；Lexical 类编辑器可能被回滚）
    if (!setComposerText(findComposerEditor(container), text)) {
      flashEnhance(st, t('enhanceFailed'));
      return;
    }
    window.__antigravityXComposerTextResult(true, composerId);
  }

  function restoreOriginalPrompt(container) {
    const st = container ? enhanceStates.get(container) : null;
    if (!st || st.pendingModelEnhance || st.pendingEnhance) return;
    if (!st.memory.original) return;
    requestComposerText(container, st, st.memory.original, { restore: true });
  }

  function enhanceComposer(container) {
    const st = container ? enhanceStates.get(container) : null;
    const btn = st?.btn;
    if (!container || !st || !btn) return;
    // 优化中再次点击：取消本次请求，避免干等或误覆写
    if (st.pendingModelEnhance || btn.dataset.loading === 'true') {
      cancelPendingEnhance(container, st);
      return;
    }
    if (st.pendingEnhance) return;
    const editor = findComposerEditor(container);
    if (!editor) return;
    const current = getComposerText(editor).trim();
    if (!current) {
      clearEnhanceMemory(st);
      refreshEnhanceState(container, st);
      flashEnhance(st, t('enhanceEmpty'));
      return;
    }
    // 仅当输入框与增强结果完全一致（done 态）时主按钮执行还原；修改后（modified 态）主按钮执行重新增强，还原走独立 ↺ 按钮
    if (computeEnhanceState(st, current) === 'done') {
      restoreOriginalPrompt(container);
      return;
    }
    const host = window.__antigravityXEnhancePrompt;
    if (typeof host !== 'function') {
      flashEnhance(st, t('enhanceModelFailed'));
      return;
    }
    const { conversationId, projectId } = getSessionContextIds();
    const composerId = ensureComposerId(container);
    const requestId = 'enh-' + Date.now() + '-' + (++enhanceSeq);
    const entry = {
      requestId,
      original: current,
      timer: setTimeout(() => {
        if (st.pendingModelEnhance !== entry) return;
        pendingEnhanceByRequestId.delete(requestId);
        st.pendingModelEnhance = null;
        setEnhanceLoading(container, st, false);
        flashEnhance(st, t('enhanceModelFailed'));
      }, 38000)
    };
    st.pendingModelEnhance = entry;
    pendingEnhanceByRequestId.set(requestId, container);
    setEnhanceLoading(container, st, true);
    try {
      host(JSON.stringify({
        requestId,
        text: current,
        modelId: state.settings.enhanceModel || 'auto',
        conversationId,
        projectId,
        composerId
      }));
    } catch {
      clearTimeout(entry.timer);
      pendingEnhanceByRequestId.delete(requestId);
      st.pendingModelEnhance = null;
      setEnhanceLoading(container, st, false);
      flashEnhance(st, t('enhanceModelFailed'));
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

  function placeFloatingEnhance(st, container) {
    const btn = st?.btn;
    if (!btn || !container) return;
    const rect = container.getBoundingClientRect();
    const width = btn.offsetWidth || 26;
    const height = btn.offsetHeight || 26;
    // 设置弹窗等遮罩打开时藏起来，避免按钮浮在弹窗上
    const overlayOpen = Boolean(document.querySelector('[data-testid="settings-sidebar"], #' + SETTINGS_PANEL_ID));
    const visible = !overlayOpen && rect.width > 80 && rect.top > height + 8 && rect.top < window.innerHeight;
    btn.dataset.hidden = visible ? 'false' : 'true';
    const undoBtn = st.undoBtn;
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

  function mountEnhanceButton(st, container) {
    const btn = st?.btn;
    const undoBtn = st?.undoBtn;
    if (!btn) return;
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
    placeFloatingEnhance(st, container);
  }

  function scheduleEnhancePlace() {
    const floatingBtns = Array.from(document.querySelectorAll('.agx-enhance-btn[data-mode="floating"]'));
    if (!floatingBtns.length || enhancePlaceRaf) return;
    enhancePlaceRaf = requestAnimationFrame(() => {
      enhancePlaceRaf = null;
      floatingBtns.forEach(btn => {
        const container = findComposerById(btn.dataset.agxFor);
        const st = container ? enhanceStates.get(container) : null;
        if (container && st) placeFloatingEnhance(st, container);
      });
    });
  }

  function syncEnhancer() {
    const cfg = state.settings;
    if (!cfg.masterEnabled || !cfg.enhancePrompt) {
      for (const c of Array.from(trackedEnhanceContainers)) {
        cleanupEnhancerContainer(c);
      }
      document.querySelectorAll('.agx-enhance-btn, .agx-enhance-undo').forEach(el => el.remove());
      return;
    }
    const containers = findComposerContainers();
    if (!containers.length) {
      for (const c of Array.from(trackedEnhanceContainers)) {
        cleanupEnhancerContainer(c);
      }
      document.querySelectorAll('.agx-enhance-btn, .agx-enhance-undo').forEach(el => el.remove());
      return;
    }

    const activeSet = new Set(containers);
    for (const prevContainer of Array.from(trackedEnhanceContainers)) {
      if (!activeSet.has(prevContainer) || !prevContainer.isConnected) {
        cleanupEnhancerContainer(prevContainer);
      }
    }
    const activeIds = new Set(containers.map(ensureComposerId));
    document.querySelectorAll('.agx-enhance-btn, .agx-enhance-undo').forEach(el => {
      const cid = el.dataset?.agxFor;
      if (!cid || !activeIds.has(cid)) el.remove();
    });

    for (const container of containers) {
      const cid = ensureComposerId(container);
      const st = getEnhanceState(container);
      if (!st.btn || !st.btn.isConnected) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'agx-enhance-btn';
        btn.dataset.agxOwned = 'true';
        btn.dataset.agxFor = cid;
        btn.dataset.state = 'idle';
        btn.innerHTML = '<span class="agx-enh-icon" data-kind="sparkle" aria-hidden="true"><svg viewBox="0 0 20 20" width="16" height="16" fill="none" aria-hidden="true"><path d="M9.2 2.2L10.9 7.1L15.8 8.8L10.9 10.5L9.2 15.4L7.5 10.5L2.6 8.8L7.5 7.1L9.2 2.2Z" fill="currentColor"/><path d="M15.4 11.4L16.2 13.7L18.5 14.5L16.2 15.3L15.4 17.6L14.6 15.3L12.3 14.5L14.6 13.7L15.4 11.4Z" fill="#f59e0b"/></svg></span><span class="agx-enh-spinner" aria-hidden="true"></span><span class="agx-enh-tip" role="tooltip"></span>';
        btn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const targetBox = btn.closest('[data-agx-composer-id]') || findComposerById(btn.dataset.agxFor);
          if (targetBox) enhanceComposer(targetBox);
        });
        setEnhanceTip(btn, t('enhanceAction'));
        st.btn = btn;
      } else {
        st.btn.dataset.agxFor = cid;
      }
      if (!st.undoBtn || !st.undoBtn.isConnected) {
        const undoBtn = document.createElement('button');
        undoBtn.type = 'button';
        undoBtn.className = 'agx-enhance-undo';
        undoBtn.dataset.agxOwned = 'true';
        undoBtn.dataset.agxFor = cid;
        undoBtn.dataset.hidden = 'true';
        undoBtn.innerHTML = '<span class="agx-enh-icon" data-kind="undo" aria-hidden="true"><svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 8.5H11.5C14.2 8.5 16 10.3 16 12.7C16 15 14.2 16.5 11.5 16.5H8"/><path d="M7.5 5.5L4.5 8.5L7.5 11.5"/></svg></span><span class="agx-enh-tip" role="tooltip"></span>';
        undoBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const targetBox = undoBtn.closest('[data-agx-composer-id]') || findComposerById(undoBtn.dataset.agxFor);
          if (targetBox) restoreOriginalPrompt(targetBox);
        });
        setEnhanceTip(undoBtn, t('enhanceUndo'));
        st.undoBtn = undoBtn;
      } else {
        st.undoBtn.dataset.agxFor = cid;
      }
      mountEnhanceButton(st, container);
      refreshEnhanceState(container, st);
      if (st.btn.dataset.mode === 'floating') placeFloatingEnhance(st, container);
    }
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

  function renderAllSkillBars(units) {
    document.querySelectorAll('.agx-skill-bar').forEach(bar => renderSkillBar(bar, units));
  }

  function flashAllSkillNotes(text, isError) {
    const bars = Array.from(document.querySelectorAll('.agx-skill-bar'));
    if (!bars.length) return;
    if (skillNoteTimer) clearTimeout(skillNoteTimer);
    bars.forEach(bar => {
      let note = bar.querySelector('.agx-skill-note');
      if (!note) {
        note = document.createElement('span');
        note.className = 'agx-skill-note';
        bar.appendChild(note);
      }
      note.textContent = text;
      note.dataset.error = isError ? 'true' : 'false';
    });
    skillNoteTimer = setTimeout(() => {
      skillNoteTimer = null;
      document.querySelectorAll('.agx-skill-bar .agx-skill-note').forEach(n => n.remove());
    }, isError ? 3600 : 1600);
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
      flashAllSkillNotes(t('skillFailed'), true);
      return;
    }
    // 乐观更新：搬目录是毫秒级操作，原地更新开关状态让滑块平滑过渡
    const prevEnabled = unit.enabled;
    const reqId = 'skill-' + Date.now() + '-' + (++skillRequestSeq);
    unit.enabled = !prevEnabled;
    unit.pending = true;
    unit.pendingReqId = reqId;
    state.skills.error = '';
    renderAllSkillBars(skillUnitsToShow());
    syncSkillSettingsUI();
    setTimeout(() => {
      const cur = state.skills.units.find(u => u.id === id);
      if (!cur || !cur.pending || cur.pendingReqId !== reqId) return;
      cur.pending = false;
      cur.enabled = prevEnabled;
      state.skills.error = t('skillFailed');
      flashAllSkillNotes(t('skillFailed'), true);
      renderAllSkillBars(skillUnitsToShow());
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
      renderAllSkillBars(skillUnitsToShow());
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
    const containers = findComposerContainers();
    const units = skillUnitsToShow();
    if (!containers.length || !units.length) {
      document.querySelectorAll('.agx-skill-bar').forEach(el => el.remove());
      if (containers.length) requestSkills(false);
      return;
    }
    const activeIds = new Set(containers.map(ensureComposerId));
    document.querySelectorAll('.agx-skill-bar').forEach(el => {
      const cid = el.dataset?.agxFor;
      if (!cid || !activeIds.has(cid)) el.remove();
    });

    for (const container of containers) {
      const cid = ensureComposerId(container);
      const host = container.parentElement || container;
      let bar = Array.from(host.children).find(ch => ch.classList?.contains('agx-skill-bar') && ch.dataset.agxFor === cid)
        || document.querySelector('.agx-skill-bar[data-agx-for="' + cid + '"]');
      if (!bar) {
        bar = document.createElement('div');
        bar.className = 'agx-skill-bar';
        bar.dataset.agxOwned = 'true';
        bar.dataset.agxFor = cid;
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
      // 输入框父级如果是横向 flex，开关条要独占一行，否则会被挤成一根细条
      const parentStyle = getComputedStyle(host);
      bar.style.flexBasis = parentStyle.display.includes('flex') && !parentStyle.flexDirection.startsWith('column')
        ? '100%'
        : '';
      if (bar.parentElement !== host || bar.previousElementSibling !== container) {
        host.insertBefore(bar, container.nextElementSibling);
      }
    }
  }

  // --- 会话状态高亮、待处理标记与备注弹窗 ---
  const PENDING_BOOKMARK_SVG = '<svg viewBox="0 0 16 16" width="11" height="11" fill="currentColor" aria-hidden="true"><path d="M4 2h8a1 1 0 0 1 1 1v11l-5-3-5 3V3a1 1 0 0 1 1-1Z"/></svg>';
  const PENDING_BTN_SVG = '<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 3.5h9a1.2 1.2 0 0 1 1.2 1.2v12.1l-5.7-3.5-5.7 3.5V4.7a1.2 1.2 0 0 1 1.2-1.2Z"/></svg>';

  let sessionStatusReduxSub = null;
  let sessionStatusRaf = 0;
  let sidebarScrollTarget = null;
  let sidebarScrollTimer = null;
  let lastObservedActiveCid = '';
  const prevRunStateById = new Map();
  const recentlyCompletedIds = new Set();
  let activePendingPopoverCid = '';
  let pendingPopoverAnchorEl = null;
  let activePendingMenuCid = '';
  let hoveredPendingRow = null;

  function protoTsToMs(ts) {
    if (!ts || typeof ts !== 'object') return 0;
    const sec = Number(ts.seconds || 0);
    const nano = Number(ts.nanos || 0);
    if (!Number.isFinite(sec) || sec <= 0) return 0;
    return sec * 1000 + Math.floor((Number.isFinite(nano) ? nano : 0) / 1e6);
  }

  function getActiveConversationId(st) {
    const fromRedux = st?.conversation?.convoState?.type === 'active'
      ? String(st.conversation.convoState.cascadeId || '')
      : '';
    return fromRedux || getSessionContextIds().conversationId || '';
  }

  function getSummaryUserInputMs(cid) {
    if (!cid) return 0;
    const { store } = findHostStores();
    const summary = store?.getState?.()?.trajectorySummaries?.summaries?.[cid];
    return protoTsToMs(summary?.lastUserInputTime);
  }

  function isMainComposerContainer(container) {
    if (!container || !container.isConnected) return false;
    if (container.closest('[data-testid*="side-question" i], [data-testid*="side_question" i], [data-testid*="side-panel" i]')) {
      return false;
    }
    try {
      const fk = Object.keys(container).find(k => k.startsWith('__reactFiber$'));
      if (fk && container[fk]) {
        let f = container[fk];
        for (let i = 0; i < 24 && f; i += 1) {
          if (f.memoizedProps && typeof f.memoizedProps === 'object' && 'isSideQuestion' in f.memoizedProps) {
            return !f.memoizedProps.isSideQuestion;
          }
          f = f.return;
        }
      }
    } catch {}
    return container === findComposerContainer();
  }

  function classifyRawSummaryState(st, cid, summary) {
    if (!summary || summary.killed) return 'killed';
    if ((summary.waitingSteps?.length || 0) > 0 || (summary.openCardCount || 0) > 0) {
      return 'attention';
    }
    const subIds = st?.trajectorySummaries?.indexes?.byParent?.[cid];
    if (subIds && typeof subIds === 'object') {
      const summaries = st?.trajectorySummaries?.summaries;
      const list = Array.isArray(subIds) ? subIds : Object.keys(subIds);
      for (const subId of list) {
        const sub = summaries?.[subId];
        if (sub && !sub.killed && ((sub.waitingSteps?.length || 0) > 0 || (sub.openCardCount || 0) > 0)) {
          return 'attention';
        }
      }
    }
    if (
      summary.status === 2 ||
      summary.status === 3 ||
      summary.status === 4 ||
      Boolean(summary.hasRunningSubagents) ||
      Boolean(summary.notFullyIdle) ||
      Boolean(summary.hasActiveChildren)
    ) {
      return 'running';
    }
    return 'idle';
  }

  function computeConversationRunState(st, cid, activeCid) {
    const summary = st?.trajectorySummaries?.summaries?.[cid];
    if (!summary || summary.killed) return 'idle';
    const rawState = classifyRawSummaryState(st, cid, summary);
    if (rawState === 'attention' || rawState === 'running') return rawState;
    if (summary.annotations?.archived) return 'idle';
    if (recentlyCompletedIds.has(cid)) return 'done';
    if (cid !== activeCid) {
      if (summary.annotations?.markedAsUnread) return 'done';
      const lastModMs = protoTsToMs(summary.lastModifiedTime);
      const localViewMs = (Number(st?.conversation?.localLastViewedTimes?.[cid]) || 0) * 1000;
      const annoViewMs = protoTsToMs(summary.annotations?.lastUserViewTime);
      const viewedMs = Math.max(localViewMs, annoViewMs);
      if (lastModMs > 0 && lastModMs > viewedMs + 500) return 'done';
    }
    return 'idle';
  }

  function upsertPendingTask(cid, payload, keepExistingBaseline = true) {
    if (!cid) return;
    const now = Date.now();
    const prevTasks = state.settings.pendingTasks && typeof state.settings.pendingTasks === 'object'
      ? state.settings.pendingTasks
      : {};
    const existing = prevTasks[cid];
    const isObj = payload && typeof payload === 'object';
    const rawTag = isObj ? payload.tag : undefined;
    const rawNote = isObj ? payload.note : payload;
    const cleanTag = rawTag === undefined
      ? (typeof existing?.tag === 'string' ? existing.tag : '')
      : (typeof rawTag === 'string' ? rawTag.trim().slice(0, 40) : '');
    const cleanNote = rawNote === undefined
      ? (typeof existing?.note === 'string' ? existing.note : '')
      : (typeof rawNote === 'string' ? rawNote.trim().slice(0, 200) : '');
    const baselineUserInputMs = (keepExistingBaseline && existing && Number.isFinite(existing.baselineUserInputMs))
      ? existing.baselineUserInputMs
      : getSummaryUserInputMs(cid);
    const nextTasks = {
      ...prevTasks,
      [cid]: {
        tag: cleanTag,
        note: cleanNote,
        createdAt: existing?.createdAt || now,
        updatedAt: now,
        baselineUserInputMs
      }
    };
    saveSettings({ ...state.settings, pendingTasks: nextTasks });
  }

  function clearPendingTask(cid) {
    if (!cid) return;
    const prevTasks = state.settings.pendingTasks;
    if (!prevTasks || !prevTasks[cid]) return;
    const nextTasks = { ...prevTasks };
    delete nextTasks[cid];
    saveSettings({ ...state.settings, pendingTasks: nextTasks });
  }

  function hidePendingTooltip() {
    hoveredPendingRow = null;
    const tip = document.getElementById(PENDING_TOOLTIP_ID);
    if (tip) tip.hidden = true;
  }

  function showPendingTooltip(row, cid) {
    if (!row || !cid || !state.settings.masterEnabled || !state.settings.sessionStatusEnhance) {
      hidePendingTooltip();
      return;
    }
    if (activePendingPopoverCid || activePendingMenuCid) {
      hidePendingTooltip();
      return;
    }
    const entry = state.settings.pendingTasks?.[cid];
    if (!entry) {
      hidePendingTooltip();
      return;
    }
    hoveredPendingRow = row;
    let tip = document.getElementById(PENDING_TOOLTIP_ID);
    if (!tip) {
      tip = document.createElement('div');
      tip.id = PENDING_TOOLTIP_ID;
      tip.setAttribute('role', 'tooltip');
      document.body.appendChild(tip);
    }
    const tagLabel = entry.tag || t('pendingBadgeTitle');
    const noteText = entry.note || '';
    tip.innerHTML = noteText
      ? '<span class="agx-pt-tag">' + escapeHtml(tagLabel) + '</span><span class="agx-pt-note">' + escapeHtml(noteText) + '</span>'
      : '<span class="agx-pt-tag">' + escapeHtml(tagLabel) + '</span>';
    tip.hidden = false;
    const rect = row.getBoundingClientRect();
    const tw = tip.offsetWidth || 200;
    const th = tip.offsetHeight || 48;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    let left = rect.right + 8;
    if (left + tw > vw - 8) left = Math.max(8, rect.left - tw - 8);
    const top = Math.max(8, Math.min(vh - th - 8, rect.top + (rect.height - th) / 2));
    tip.style.left = Math.round(left) + 'px';
    tip.style.top = Math.round(top) + 'px';
  }

  let pendingNoteSaveTimer = 0;

  function closePendingPopover(saveDraft = false) {
    if (pendingNoteSaveTimer) {
      clearTimeout(pendingNoteSaveTimer);
      pendingNoteSaveTimer = 0;
    }
    const cid = activePendingPopoverCid;
    const pop = document.getElementById(PENDING_POPOVER_ID);
    if (saveDraft && cid && pop && !pop.hidden && state.settings.pendingTasks?.[cid]) {
      const input = pop.querySelector('.agx-pp-input');
      const curEntry = state.settings.pendingTasks[cid];
      const draftNote = input ? input.value.trim().slice(0, 200) : (curEntry.note || '');
      const draftTag = (pop.dataset.selectedTag || '').trim().slice(0, 40);
      if (draftNote !== (curEntry.note || '') || draftTag !== (curEntry.tag || '')) {
        upsertPendingTask(cid, { tag: draftTag, note: draftNote }, true);
      }
    }
    activePendingPopoverCid = '';
    pendingPopoverAnchorEl = null;
    if (pop) pop.hidden = true;
  }

  function openPendingPopover(cid, anchorEl, point = null) {
    if (!cid || !state.settings.masterEnabled || !state.settings.sessionStatusEnhance) return;
    if (pendingNoteSaveTimer) {
      clearTimeout(pendingNoteSaveTimer);
      pendingNoteSaveTimer = 0;
    }
    closePendingMenu();
    hidePendingTooltip();
    activePendingPopoverCid = cid;
    pendingPopoverAnchorEl = anchorEl || null;
    const entry = state.settings.pendingTasks?.[cid] || { tag: '', note: '' };
    let selectedTag = typeof entry.tag === 'string' ? entry.tag : '';
    const presets = Array.isArray(state.settings.pendingPresetNotes) ? state.settings.pendingPresetNotes : [];

    let pop = document.getElementById(PENDING_POPOVER_ID);
    if (!pop) {
      pop = document.createElement('div');
      pop.id = PENDING_POPOVER_ID;
      pop.setAttribute('role', 'dialog');
      document.body.appendChild(pop);
    }
    pop.dataset.selectedTag = selectedTag;

    const presetsHtml = presets.length
      ? '<div class="agx-pp-presets" role="listbox">' +
        presets.map((txt, idx) =>
          '<button type="button" class="agx-pp-preset" data-pp-preset="' + idx + '" data-active="' + (selectedTag === txt ? 'true' : 'false') + '">' +
            '<span class="agx-pp-preset-text">' + escapeHtml(txt) + '</span>' +
            '<span class="agx-pp-preset-check" aria-hidden="true">✓</span>' +
          '</button>'
        ).join('') +
        '</div><div class="agx-pp-sep"></div>'
      : '';

    pop.innerHTML =
      '<div class="agx-pp-head">' +
        '<span class="agx-pp-title">' + PENDING_BOOKMARK_SVG + '<span>' + escapeHtml(t('pendingPopoverTitle')) + '</span></span>' +
        '<button type="button" class="agx-pp-settings" data-pp-settings>' + escapeHtml(t('pendingSettingsBtn')) + '</button>' +
      '</div>' +
      presetsHtml +
      '<div class="agx-pp-input-wrap">' +
        '<input type="text" class="agx-pp-input" maxlength="200" placeholder="' + escapeHtml(t('pendingInputPlaceholder')) + '" />' +
      '</div>' +
      '<div class="agx-pp-sep"></div>' +
      '<button type="button" class="agx-pp-clear" data-pp-clear>' + escapeHtml(t('pendingClearBtn')) + '</button>';

    const input = pop.querySelector('.agx-pp-input');
    if (input) input.value = entry.note || '';

    pop.hidden = false;
    const popW = pop.offsetWidth || 228;
    const popH = pop.offsetHeight || 190;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    let left = 24;
    let top = 24;
    if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
      left = Math.max(8, Math.min(vw - popW - 8, point.x + 6));
      top = Math.max(8, Math.min(vh - popH - 8, point.y + 6));
    } else if (anchorEl?.getBoundingClientRect) {
      const ar = anchorEl.getBoundingClientRect();
      left = Math.max(8, Math.min(vw - popW - 8, ar.right - popW));
      top = ar.top - popH - 8;
      if (top < 8) top = Math.min(vh - popH - 8, ar.bottom + 8);
    }
    pop.style.left = Math.round(left) + 'px';
    pop.style.top = Math.round(top) + 'px';

    pop.querySelector('[data-pp-settings]')?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      closePendingPopover(true);
      state.settingsTab = 'general';
      openPluginSettings(() => {
        requestAnimationFrame(() => {
          const sec = document.querySelector('[data-agx-section="session-status"]');
          if (sec) {
            try { sec.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch {}
          }
        });
      });
    });
    pop.querySelector('[data-pp-clear]')?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (pendingNoteSaveTimer) {
        clearTimeout(pendingNoteSaveTimer);
        pendingNoteSaveTimer = 0;
      }
      clearPendingTask(cid);
      closePendingPopover(false);
    });
    pop.querySelectorAll('[data-pp-preset]').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const idx = Number(btn.getAttribute('data-pp-preset'));
        const presetTxt = presets[idx];
        if (typeof presetTxt !== 'string') return;
        // 标签类型与备注独立：切换标签不写入下方备注输入框
        selectedTag = selectedTag === presetTxt ? '' : presetTxt;
        pop.dataset.selectedTag = selectedTag;
        pop.querySelectorAll('[data-pp-preset]').forEach((b, i) => {
          b.dataset.active = presets[i] === selectedTag ? 'true' : 'false';
        });
        upsertPendingTask(cid, { tag: selectedTag, note: input ? input.value : '' }, true);
      });
    });
    if (input) {
      input.addEventListener('input', () => {
        if (pendingNoteSaveTimer) clearTimeout(pendingNoteSaveTimer);
        pendingNoteSaveTimer = setTimeout(() => {
          pendingNoteSaveTimer = 0;
          if (activePendingPopoverCid !== cid || !state.settings.pendingTasks?.[cid]) return;
          upsertPendingTask(cid, { tag: selectedTag, note: input.value }, true);
        }, 280);
      });
      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          ev.stopPropagation();
          if (pendingNoteSaveTimer) {
            clearTimeout(pendingNoteSaveTimer);
            pendingNoteSaveTimer = 0;
          }
          upsertPendingTask(cid, { tag: selectedTag, note: input.value }, true);
          closePendingPopover(false);
        } else if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          closePendingPopover(true);
        }
      });
      setTimeout(() => {
        if (!pop.hidden && input.isConnected) {
          input.focus();
          const len = input.value.length;
          try { input.setSelectionRange(len, len); } catch {}
        }
      }, 0);
    }
  }

  function closePendingMenu() {
    activePendingMenuCid = '';
    const menu = document.getElementById(PENDING_MENU_ID);
    if (menu) menu.hidden = true;
  }

  function openPendingMenu(cid, row, x, y) {
    if (!cid || !state.settings.masterEnabled || !state.settings.sessionStatusEnhance) return;
    closeContextMenu();
    closePendingPopover(false);
    hidePendingTooltip();
    activePendingMenuCid = cid;
    const entry = state.settings.pendingTasks?.[cid];
    if (!entry) return;

    let menu = document.getElementById(PENDING_MENU_ID);
    if (!menu) {
      menu = document.createElement('div');
      menu.id = PENDING_MENU_ID;
      menu.setAttribute('role', 'menu');
      document.body.appendChild(menu);
    }
    const previewText = [entry.tag, entry.note].filter(Boolean).join(' · ');
    const notePreview = previewText ? ('<div class="agx-pm-note" title="' + escapeHtml(previewText) + '">' + escapeHtml(previewText) + '</div>') : '';
    menu.innerHTML =
      notePreview +
      '<button type="button" class="agx-pm-item" role="menuitem" data-pm-edit>' + PENDING_BOOKMARK_SVG + '<span>' + escapeHtml(t('pendingMenuEdit')) + '</span></button>' +
      '<button type="button" class="agx-pm-item agx-pm-danger" role="menuitem" data-pm-clear><span>×</span><span>' + escapeHtml(t('pendingMenuClear')) + '</span></button>' +
      '<div class="agx-pm-foot">' + escapeHtml(t('pendingClearAllHint')) + '</div>';

    menu.hidden = false;
    const mw = menu.offsetWidth || 210;
    const mh = menu.offsetHeight || 110;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    menu.style.left = Math.round(Math.max(8, Math.min(vw - mw - 8, x + 2))) + 'px';
    menu.style.top = Math.round(Math.max(8, Math.min(vh - mh - 8, y + 2))) + 'px';

    menu.querySelector('[data-pm-edit]')?.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      closePendingMenu();
      openPendingPopover(cid, row, { x, y });
    });
    menu.querySelector('[data-pm-clear]')?.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      closePendingMenu();
      clearPendingTask(cid);
    });
  }

  function syncPendingButton() {
    const cfg = state.settings;
    if (!cfg.masterEnabled || !cfg.sessionStatusEnhance) {
      document.querySelectorAll('.agx-pending-btn').forEach(el => el.remove());
      closePendingPopover(false);
      return;
    }
    const containers = findComposerContainers();
    const { conversationId } = getSessionContextIds();
    const mainBox = conversationId ? containers.find(isMainComposerContainer) : null;
    if (!mainBox) {
      document.querySelectorAll('.agx-pending-btn').forEach(el => el.remove());
      if (activePendingPopoverCid && !document.querySelector('[data-testid="conversation-row-sidebar"][data-cascade-id="' + activePendingPopoverCid + '"]')) {
        closePendingPopover(false);
      }
      return;
    }

    const actions = findComposerActions(mainBox);
    if (!actions) {
      document.querySelectorAll('.agx-pending-btn').forEach(el => el.remove());
      return;
    }
    const cid = ensureComposerId(mainBox);
    document.querySelectorAll('.agx-pending-btn').forEach(el => {
      if (el.dataset.agxFor !== cid || el.parentElement !== actions) el.remove();
    });

    let btn = actions.querySelector('.agx-pending-btn');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'agx-pending-btn';
      btn.dataset.agxOwned = 'true';
      btn.dataset.agxFor = cid;
      btn.innerHTML = PENDING_BTN_SVG;
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const liveCid = getSessionContextIds().conversationId;
        if (!liveCid) return;
        const exists = Boolean(state.settings.pendingTasks?.[liveCid]);
        if (!exists) {
          // 首次点击自动加入待处理状态并弹出备注选择与输入框
          upsertPendingTask(liveCid, { tag: '', note: '' }, false);
          openPendingPopover(liveCid, btn);
        } else if (activePendingPopoverCid === liveCid && !document.getElementById(PENDING_POPOVER_ID)?.hidden) {
          closePendingPopover(true);
        } else {
          openPendingPopover(liveCid, btn);
        }
      });
    } else {
      btn.dataset.agxFor = cid;
    }

    const anchorAfterEnhance = actions.querySelector('.agx-enhance-btn');
    const desiredNext = anchorAfterEnhance ? anchorAfterEnhance.nextElementSibling : actions.firstElementChild;
    if (btn.parentElement !== actions || (anchorAfterEnhance ? btn.previousElementSibling !== anchorAfterEnhance : actions.firstElementChild !== btn)) {
      if (desiredNext !== btn) actions.insertBefore(btn, desiredNext);
    }

    const isPending = Boolean(cfg.pendingTasks?.[conversationId]);
    btn.dataset.active = isPending ? 'true' : 'false';
    const label = isPending ? t('pendingMarkedBtnTip') : t('pendingMarkBtnTip');
    btn.title = label;
    btn.setAttribute('aria-label', label);
  }

  function syncSessionStatusUI() {
    const cfg = state.settings;
    const rows = document.querySelectorAll('[data-testid="conversation-row-sidebar"][data-cascade-id]');
    if (!cfg.masterEnabled || !cfg.sessionStatusEnhance) {
      rows.forEach(row => {
        if (row.hasAttribute('data-agx-status')) row.removeAttribute('data-agx-status');
        if (row.hasAttribute('data-agx-pending')) row.removeAttribute('data-agx-pending');
        row.querySelector('.agx-row-active-arrow')?.remove();
        row.querySelector('.agx-row-pending-badge')?.remove();
      });
      closePendingMenu();
      hidePendingTooltip();
      return;
    }

    const { store } = findHostStores();
    const st = store?.getState?.() || null;
    const activeCid = getActiveConversationId(st);
    if (activeCid && activeCid !== lastObservedActiveCid) {
      recentlyCompletedIds.delete(activeCid);
      lastObservedActiveCid = activeCid;
    }

    const summaries = st?.trajectorySummaries?.summaries;
    const pendingTasks = (cfg.pendingTasks && typeof cfg.pendingTasks === 'object') ? cfg.pendingTasks : {};
    const clearedOnReply = [];

    if (summaries && typeof summaries === 'object') {
      for (const [cid, summary] of Object.entries(summaries)) {
        const rawState = classifyRawSummaryState(st, cid, summary);
        if (rawState === 'killed') {
          prevRunStateById.delete(cid);
          recentlyCompletedIds.delete(cid);
        } else {
          if (rawState === 'running' || rawState === 'attention') {
            recentlyCompletedIds.delete(cid);
          } else {
            const prev = prevRunStateById.get(cid);
            if (prev === 'running' || prev === 'attention') {
              recentlyCompletedIds.add(cid);
            }
          }
          prevRunStateById.set(cid, rawState);
        }

        if (cfg.pendingAutoClearOnReply && pendingTasks[cid] && summary) {
          const curInputMs = protoTsToMs(summary.lastUserInputTime);
          const baseMs = Number(pendingTasks[cid].baselineUserInputMs) || 0;
          const createdAt = Number(pendingTasks[cid].createdAt) || 0;
          if (curInputMs > 0 && (baseMs > 0 ? curInputMs > baseMs : curInputMs >= createdAt - 10000)) {
            clearedOnReply.push(cid);
          }
        }
      }
    }

    if (clearedOnReply.length) {
      const nextTasks = { ...pendingTasks };
      for (const cid of clearedOnReply) delete nextTasks[cid];
      if (activePendingPopoverCid && clearedOnReply.includes(activePendingPopoverCid)) {
        closePendingPopover(false);
      }
      saveSettings({ ...state.settings, pendingTasks: nextTasks });
      return;
    }

    const scroller = document.querySelector('[data-sidebar-scroll-container="true"]');
    if (scroller && scroller !== sidebarScrollTarget) {
      if (sidebarScrollTarget) {
        sidebarScrollTarget.removeEventListener('scroll', onSidebarScroll);
      }
      sidebarScrollTarget = scroller;
      sidebarScrollTarget.addEventListener('scroll', onSidebarScroll, { passive: true });
    }

    rows.forEach(row => {
      const cid = row.getAttribute('data-cascade-id') || '';
      if (!cid) return;
      const runState = st ? computeConversationRunState(st, cid, activeCid) : 'idle';
      const isPending = Boolean(pendingTasks[cid]);
      if (row.dataset.agxStatus !== runState) row.dataset.agxStatus = runState;
      const pendingStr = isPending ? 'true' : 'false';
      if (row.dataset.agxPending !== pendingStr) row.dataset.agxPending = pendingStr;

      const isSelected = row.getAttribute('data-selected') === 'true' || (Boolean(activeCid) && cid === activeCid);
      let arrow = row.querySelector('.agx-row-active-arrow');
      if (isSelected) {
        if (!arrow) {
          arrow = document.createElement('span');
          arrow.className = 'agx-row-active-arrow';
          arrow.dataset.agxOwned = 'true';
          arrow.innerHTML = '<svg width="8" height="8" viewBox="0 0 10 10" fill="currentColor" aria-hidden="true"><path d="M2.5 1.7a.75.75 0 0 1 1.15-.64l4.9 3.3a.75.75 0 0 1 0 1.28l-4.9 3.3A.75.75 0 0 1 2.5 8.3V1.7z"/></svg>';
        }
        if (arrow.parentElement !== row || row.firstElementChild !== arrow) {
          row.insertBefore(arrow, row.firstChild);
        }
      } else if (arrow) {
        arrow.remove();
      }

      let badge = row.querySelector('.agx-row-pending-badge');
      if (isPending) {
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'agx-row-pending-badge';
          badge.dataset.agxOwned = 'true';
          badge.innerHTML = PENDING_BOOKMARK_SVG;
          const tail = row.lastElementChild;
          if (tail && tail.tagName !== 'A') row.insertBefore(badge, tail);
          else row.appendChild(badge);
        }
      } else if (badge) {
        badge.remove();
        if (hoveredPendingRow === row) hidePendingTooltip();
      }
    });
  }

  function scheduleSessionStatusSync() {
    if (sessionStatusRaf) return;
    sessionStatusRaf = requestAnimationFrame(() => {
      sessionStatusRaf = 0;
      syncSessionStatusUI();
      syncPendingButton();
    });
  }

  function onSidebarScroll() {
    hidePendingTooltip();
    closePendingMenu();
    if (sidebarScrollTimer) clearTimeout(sidebarScrollTimer);
    sidebarScrollTimer = setTimeout(() => {
      sidebarScrollTimer = null;
      scheduleSessionStatusSync();
    }, 60);
  }

  function ensureSessionStatusWatch() {
    if (sessionStatusReduxSub) return;
    const { store } = findHostStores();
    if (!store || typeof store.subscribe !== 'function') return;
    try {
      sessionStatusReduxSub = store.subscribe(() => {
        scheduleSessionStatusSync();
      });
    } catch {}
  }

  const onSidebarRowClick = (e) => {
    const row = e.target?.closest?.('[data-testid="conversation-row-sidebar"][data-cascade-id]');
    if (!row) return;
    const cid = row.getAttribute('data-cascade-id') || '';
    if (cid && recentlyCompletedIds.has(cid)) {
      recentlyCompletedIds.delete(cid);
      scheduleSessionStatusSync();
    }
  };

  const onPendingHoverOver = (e) => {
    if (!state.settings.masterEnabled || !state.settings.sessionStatusEnhance) return;
    const row = e.target?.closest?.('[data-testid="conversation-row-sidebar"][data-agx-pending="true"]');
    if (!row) return;
    if (hoveredPendingRow === row) return;
    const cid = row.getAttribute('data-cascade-id') || '';
    if (cid) showPendingTooltip(row, cid);
  };

  const onPendingHoverOut = (e) => {
    if (!hoveredPendingRow) return;
    const nextRow = e.relatedTarget?.closest?.('[data-testid="conversation-row-sidebar"][data-agx-pending="true"]');
    if (nextRow === hoveredPendingRow) return;
    if (!nextRow) hidePendingTooltip();
  };

  const onPendingContextMenu = (e) => {
    if (e.shiftKey || !state.settings.masterEnabled || !state.settings.sessionStatusEnhance) {
      closePendingMenu();
      return;
    }
    const row = e.target?.closest?.('[data-testid="conversation-row-sidebar"][data-agx-pending="true"]');
    if (!row) {
      closePendingMenu();
      return;
    }
    const cid = row.getAttribute('data-cascade-id') || '';
    if (!cid || !state.settings.pendingTasks?.[cid]) return;
    e.preventDefault();
    e.stopPropagation();
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
    openPendingMenu(cid, row, e.clientX, e.clientY);
  };

  const onDocMouseDownPending = (e) => {
    if (e.button === 2) return;
    if (activePendingMenuCid && !e.target?.closest?.('#' + PENDING_MENU_ID)) {
      closePendingMenu();
    }
    if (activePendingPopoverCid && !e.target?.closest?.('#' + PENDING_POPOVER_ID) && !e.target?.closest?.('.agx-pending-btn')) {
      closePendingPopover(true);
    }
  };

  const onDocKeyPending = (e) => {
    if (e.key === 'Escape') {
      if (activePendingMenuCid) closePendingMenu();
      if (activePendingPopoverCid) closePendingPopover(true);
      hidePendingTooltip();
    }
  };

  window.__antigravityXSkillsResult = (payload) => {
    if (!payload || typeof payload !== 'object') return;
    state.skills.loading = false;
    state.skills.scannedAt = Date.now();
    if (Array.isArray(payload.units)) {
      state.skills.units = payload.units.map(u => ({ ...u, pending: false }));
    }
    state.skills.error = payload.ok === false ? t('skillFailed') : '';
    if (payload.ok === false) flashAllSkillNotes(t('skillFailed'), true);
    syncSkillBar();
    syncSkillSettingsUI(state.skills.pickerOpen);
  };

  const onComposerInput = (e) => {
    const box = e?.target?.closest?.('[data-agx-composer-id]');
    if (box) {
      const st = enhanceStates.get(box);
      if (st?.btn) refreshEnhanceState(box, st);
      return;
    }
    for (const c of trackedEnhanceContainers) {
      const st = enhanceStates.get(c);
      if (st?.btn) refreshEnhanceState(c, st);
    }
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

  // --- 对话右键扩展增强：精准识别文件胶囊/链接，按类型分派至本机 IDE / 浏览器 / 访达 ---
  let ctxToastTimer = null;
  let ctxActionSeq = 0;
  let activeCtxItems = [];
  let activeCtxIndex = -1;

  function displayAppName(app) {
    if (!app) return '';
    if (resolveLang(state.settings.language) === 'zh') {
      if (app.id === 'preview') return '预览';
      if (app.id === 'textedit') return '文本编辑';
      if (app.id === 'terminal') return '终端';
    }
    return app.name || app.id || '';
  }

  function showContextToast(message, isError = false) {
    if (!message) return;
    let toast = document.getElementById(CONTEXT_TOAST_ID);
    if (!toast) {
      toast = document.createElement('div');
      toast.id = CONTEXT_TOAST_ID;
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.dataset.error = isError ? 'true' : 'false';
    toast.dataset.show = 'true';
    if (ctxToastTimer) clearTimeout(ctxToastTimer);
    ctxToastTimer = setTimeout(() => {
      ctxToastTimer = null;
      const el = document.getElementById(CONTEXT_TOAST_ID);
      if (el) el.dataset.show = 'false';
    }, 1700);
  }

  function copyPlainText(value, okMsgKey) {
    const text = String(value || '');
    if (!text) return;
    const fallbackCopy = () => {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0;';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        if (ok && okMsgKey) showContextToast(t(okMsgKey));
      } catch {}
    };
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(text).then(
        () => { if (okMsgKey) showContextToast(t(okMsgKey)); },
        () => fallbackCopy()
      );
      return;
    }
    fallbackCopy();
  }

  window.__antigravityXLocalApps = (payload) => {
    if (!payload) return;
    if (Array.isArray(payload.apps)) {
      state.localApps = {
        platform: String(payload.platform || state.localApps?.platform || ''),
        apps: payload.apps
      };
    }
    if (payload.workspaces && typeof payload.workspaces === 'object') {
      state.workspaces = {
        byConversation: payload.workspaces.byConversation || {},
        byProject: payload.workspaces.byProject || {},
        list: Array.isArray(payload.workspaces.list) ? payload.workspaces.list : []
      };
    }
  };

  window.__antigravityXContextActionResult = (res) => {
    if (!res || res.ok) return;
    if (res.reason === 'not-found') {
      showContextToast(t('ctxNotFound'), true);
    } else if (res.reason !== 'invalid-app') {
      showContextToast(t('ctxOpenFailed'), true);
    }
  };

  function filteredCtxPickerApps() {
    const all = Array.isArray(state.ctxPicker.allApps) ? state.ctxPicker.allApps : [];
    const bs = String.fromCharCode(92);
    const normKey = (p) => {
      let s = String(p || '').trim().split(bs).join('/');
      while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
      return s.toLowerCase();
    };
    const addedSet = new Set((state.settings.customOpenApps || []).map(a => normKey(a.path)));
    const q = String(state.ctxPicker.query || '').trim().toLowerCase();
    return all.filter(app => {
      if (!app || !app.path || addedSet.has(normKey(app.path))) return false;
      if (!q) return true;
      return String(app.name || '').toLowerCase().includes(q) || String(app.path || '').toLowerCase().includes(q);
    });
  }

  function renderCtxPickerListHtml() {
    if (state.ctxPicker.loading) {
      return '<div class="gqs-desc" style="padding:4px 6px">' + escapeHtml(t('skillScanning')) + '</div>';
    }
    const items = filteredCtxPickerApps();
    if (!items.length) {
      return '<div class="gqs-desc" style="padding:4px 6px">' + escapeHtml(t('ctxCustomPickerEmpty')) + '</div>';
    }
    return items.slice(0, 80).map((app, idx) =>
      '<button type="button" class="gqs-ctx-pick" data-ctx-pick-idx="' + idx + '">' +
        '<span class="gqs-ctx-pick-name">' + escapeHtml(app.name) + '</span>' +
        '<span class="gqs-ctx-pick-path" title="' + escapeHtml(app.path) + '">' + escapeHtml(app.path) + '</span>' +
      '</button>'
    ).join('');
  }

  function addCustomOpenApp(entry) {
    const prev = Array.isArray(state.settings.customOpenApps) ? state.settings.customOpenApps : [];
    const next = normalizeCustomOpenAppsClient([...prev, entry]);
    if (next.length === prev.length) {
      state.ctxPicker.error = t('ctxCustomExists');
      showContextToast(t('ctxCustomExists'));
      if (settingsActive && state.settingsTab === 'general') renderSettingsPanel();
      return false;
    }
    state.ctxPicker.error = '';
    saveSettings({ ...state.settings, customOpenApps: next });
    showContextToast(t('ctxCustomAdded'));
    return true;
  }

  function requestAllLocalApps() {
    const host = window.__antigravityXContextAction;
    if (typeof host !== 'function') return;
    state.ctxPicker.loading = true;
    try { host(JSON.stringify({ action: 'scanAllApps' })); } catch { state.ctxPicker.loading = false; }
  }

  function requestPickCustomApp() {
    const host = window.__antigravityXContextAction;
    if (typeof host !== 'function' || state.ctxPicker.picking) return;
    state.ctxPicker.picking = true;
    state.ctxPicker.error = '';
    if (settingsActive && state.settingsTab === 'general') renderSettingsPanel();
    const requestId = 'pick-' + Date.now() + '-' + (++ctxActionSeq);
    try {
      host(JSON.stringify({ action: 'pickCustomApp', requestId }));
    } catch {
      state.ctxPicker.picking = false;
      state.ctxPicker.error = t('ctxCustomPickFailed');
      if (settingsActive && state.settingsTab === 'general') renderSettingsPanel();
    }
  }

  function submitManualCustomApp(onInlineErr) {
    const p = String(state.ctxPicker.manualPath || '').trim();
    if (!p) {
      if (typeof onInlineErr === 'function') onInlineErr(t('ctxCustomPathRequired'));
      return;
    }
    const host = window.__antigravityXContextAction;
    if (typeof host !== 'function') {
      if (typeof onInlineErr === 'function') onInlineErr(t('ctxOpenFailed'));
      return;
    }
    const requestId = 'res-' + Date.now() + '-' + (++ctxActionSeq);
    state.ctxPicker.pendingResolveId = requestId;
    if (typeof onInlineErr === 'function') onInlineErr('');
    try {
      host(JSON.stringify({
        action: 'resolveAppPath',
        requestId,
        path: p,
        name: String(state.ctxPicker.manualName || '').trim(),
        target: state.ctxPicker.manualTarget
      }));
    } catch {
      state.ctxPicker.pendingResolveId = '';
      if (typeof onInlineErr === 'function') onInlineErr(t('ctxOpenFailed'));
    }
  }

  window.__antigravityXAllLocalApps = (payload) => {
    state.ctxPicker.loading = false;
    state.ctxPicker.allApps = Array.isArray(payload?.apps) ? payload.apps : [];
    if (settingsActive && state.settings.masterEnabled && state.settingsTab === 'general' && state.ctxPicker.open) {
      const panel = document.getElementById(SETTINGS_PANEL_ID);
      const listEl = panel?.querySelector('.gqs-ctx-picker-list');
      const searchEl = panel?.querySelector('[data-ctx-search]');
      if (listEl && searchEl && document.activeElement === searchEl) {
        listEl.innerHTML = renderCtxPickerListHtml();
        listEl.querySelectorAll('[data-ctx-pick-idx]').forEach(btn => {
          btn.addEventListener('click', () => {
            const chosen = filteredCtxPickerApps()[Number(btn.getAttribute('data-ctx-pick-idx'))];
            if (chosen) addCustomOpenApp({ name: chosen.name, path: chosen.path, target: chosen.suggestedTarget || 'file' });
          });
        });
      } else {
        renderSettingsPanel();
      }
    }
  };

  window.__antigravityXPickAppResult = (res) => {
    state.ctxPicker.picking = false;
    if (!res || !res.ok) {
      state.ctxPicker.error = t('ctxCustomPickFailed');
      if (settingsActive && state.settingsTab === 'general') renderSettingsPanel();
      return;
    }
    if (!res.cancelled && res.path) {
      addCustomOpenApp({
        name: res.name || '',
        path: res.path,
        target: res.suggestedTarget || 'file'
      });
    } else if (settingsActive && state.settingsTab === 'general') {
      renderSettingsPanel();
    }
  };

  window.__antigravityXResolveAppResult = (res) => {
    if (!res) return;
    if (res.requestId && state.ctxPicker.pendingResolveId && res.requestId !== state.ctxPicker.pendingResolveId) return;
    state.ctxPicker.pendingResolveId = '';
    if (!res.ok) {
      state.ctxPicker.error = t('ctxCustomPathNotFound');
      if (settingsActive && state.settingsTab === 'general') renderSettingsPanel();
      return;
    }
    if (addCustomOpenApp({ name: res.name || '', path: res.path, target: res.target || state.ctxPicker.manualTarget })) {
      state.ctxPicker.manualName = '';
      state.ctxPicker.manualPath = '';
      if (settingsActive && state.settingsTab === 'general') renderSettingsPanel();
    }
  };

  function sendContextAction(params) {
    const host = window.__antigravityXContextAction;
    if (typeof host !== 'function') {
      showContextToast(t('ctxOpenFailed'), true);
      return;
    }
    const requestId = 'ctx-' + Date.now() + '-' + (++ctxActionSeq);
    try {
      host(JSON.stringify({ requestId, ...params }));
    } catch {
      showContextToast(t('ctxOpenFailed'), true);
    }
  }

  function resolveCtxPlatform() {
    const p = state.localApps?.platform || '';
    if (p) return p;
    const nav = String(navigator.platform || navigator.userAgent || '').toLowerCase();
    if (nav.includes('mac')) return 'darwin';
    if (nav.includes('win')) return 'win32';
    return 'linux';
  }

  function truncateMiddle(str, maxLen = 48) {
    const s = String(str || '');
    if (s.length <= maxLen) return s;
    const head = Math.max(8, Math.floor((maxLen - 3) * 0.42));
    const tail = Math.max(10, maxLen - 3 - head);
    return s.slice(0, head) + '...' + s.slice(s.length - tail);
  }

  function computeRelativePath(filePath) {
    const raw = String(filePath || '').trim();
    if (!raw) return '';
    const bs = String.fromCharCode(92);
    const norm = (p) => {
      let s = String(p || '').trim().split(bs).join('/');
      while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
      return s;
    };
    const normFile = norm(raw);
    const ws = state.workspaces || {};
    const { conversationId, projectId } = getSessionContextIds();
    const candidates = [];
    const pushCand = (v) => {
      const nv = norm(v);
      if (nv && !candidates.includes(nv)) candidates.push(nv);
    };
    if (conversationId && ws.byConversation?.[conversationId]) pushCand(ws.byConversation[conversationId]);
    if (projectId && ws.byProject?.[projectId]) pushCand(ws.byProject[projectId]);
    if (Array.isArray(ws.list)) {
      for (const item of ws.list) pushCand(item);
    }
    const isWin = resolveCtxPlatform() === 'win32';
    const cmpFile = isWin ? normFile.toLowerCase() : normFile;
    for (const base of candidates) {
      const cmpBase = isWin ? base.toLowerCase() : base;
      const prefix = cmpBase === '/' ? '/' : cmpBase + '/';
      if (cmpFile.startsWith(prefix)) {
        const rel = normFile.slice(prefix.length);
        if (rel) return rel;
      }
    }
    return '';
  }

  function ctxIconSvg(key) {
    const icons = {
      vscode: '<svg viewBox="0 0 20 20" fill="none"><path d="M14.3 2.3L7.1 8.8L3.7 6.2L2.2 7L5.2 10L2.2 13L3.7 13.8L7.1 11.2L14.3 17.7L17.5 16.2V3.8L14.3 2.3ZM14.2 6.2V13.8L9.6 10L14.2 6.2Z" fill="#007ACC"/></svg>',
      cursor: '<svg viewBox="0 0 20 20" fill="none"><path d="M10 2L17 6V14L10 18L3 14V6L10 2Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M10 2V10L17 6M10 10L3 6M10 10V18" stroke="currentColor" stroke-width="1.4"/></svg>',
      xcode: '<svg viewBox="0 0 20 20" fill="none"><rect x="2.5" y="2.5" width="15" height="15" rx="3.5" fill="rgba(37,99,235,0.14)" stroke="#2563eb" stroke-width="1.3"/><path d="M7.2 13.5L13.2 6.5M6.5 7.2L8.8 9.5M11.2 11.9L13.5 13.5" stroke="#2563eb" stroke-width="1.7" stroke-linecap="round"/></svg>',
      'android-studio': '<svg viewBox="0 0 20 20" fill="none"><path d="M6.2 7.2C6.2 5.1 7.9 3.6 10 3.6C12.1 3.6 13.8 5.1 13.8 7.2V8H6.2V7.2Z" fill="#10b981"/><path d="M6.5 4.2L5.3 2.6M13.5 4.2L14.7 2.6" stroke="#10b981" stroke-width="1.4" stroke-linecap="round"/><path d="M10 8V16.8M6.5 16.8L10 11L13.5 16.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
      deveco: '<svg viewBox="0 0 20 20" fill="none"><circle cx="10" cy="10" r="7" stroke="#0ea5e9" stroke-width="1.7"/><circle cx="10" cy="10" r="2.7" fill="#0ea5e9"/></svg>',
      safari: '<svg viewBox="0 0 20 20" fill="none"><circle cx="10" cy="10" r="7.5" stroke="#0ea5e9" stroke-width="1.6"/><path d="M13.6 6.4L11.2 11.2L6.4 13.6L8.8 8.8L13.6 6.4Z" fill="#0ea5e9"/></svg>',
      edge: '<svg viewBox="0 0 20 20" fill="none"><circle cx="10" cy="10" r="7.2" stroke="#0284c7" stroke-width="1.6"/><path d="M5.5 10.5C6.2 7.6 8.9 6.2 12 7C14 7.5 15.2 9.1 15.2 10.8C13.6 10.2 11.4 10.5 9.8 11.6C8.1 12.8 7.6 14.8 9.2 16.5" stroke="#10b981" stroke-width="1.6" stroke-linecap="round"/></svg>',
      chrome: '<svg viewBox="0 0 20 20" fill="none"><circle cx="10" cy="10" r="7.3" stroke="currentColor" stroke-width="1.5"/><circle cx="10" cy="10" r="2.8" fill="#2563eb"/><path d="M10 7.2H16.8M7.5 11.4L4.2 5.7M12.5 11.4L9.2 17" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
      firefox: '<svg viewBox="0 0 20 20" fill="none"><circle cx="10" cy="10" r="7.3" stroke="#f97316" stroke-width="1.7"/><path d="M10 6C12.3 6 14 7.8 14 10C14 12.2 12.2 14 10 14C7.8 14 6.2 12.2 6.5 10" stroke="#f97316" stroke-width="1.5" stroke-linecap="round"/></svg>',
      browser: '<svg viewBox="0 0 20 20" fill="none"><circle cx="10" cy="10" r="7.3" stroke="currentColor" stroke-width="1.5"/><path d="M3 10H17M10 2.7C12.2 5.2 12.2 14.8 10 17.3M10 2.7C7.8 5.2 7.8 14.8 10 17.3" stroke="currentColor" stroke-width="1.3"/></svg>',
      terminal: '<svg viewBox="0 0 20 20" fill="none"><rect x="2.5" y="3.5" width="15" height="13" rx="2.8" stroke="currentColor" stroke-width="1.5"/><path d="M5.8 8L8.8 10.5L5.8 13M10.2 13H14.2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
      finder: '<svg viewBox="0 0 20 20" fill="none"><rect x="2.5" y="3.5" width="15" height="13" rx="2.8" stroke="#2563eb" stroke-width="1.5"/><path d="M10 3.5V16.5M6.5 8V9.2M13.5 8V9.2M6.8 12.4C8.4 13.7 11.6 13.7 13.2 12.4" stroke="#2563eb" stroke-width="1.4" stroke-linecap="round"/></svg>',
      copy: '<svg viewBox="0 0 20 20" fill="none"><rect x="7" y="7" width="9.5" height="9.5" rx="2" stroke="currentColor" stroke-width="1.5"/><path d="M13 7V5C13 4.17 12.33 3.5 11.5 3.5H5C4.17 3.5 3.5 4.17 3.5 5V11.5C3.5 12.33 4.17 13 5 13H7" stroke="currentColor" stroke-width="1.5"/></svg>',
      dir: '<svg viewBox="0 0 20 20" fill="none"><path d="M2.8 5.5C2.8 4.67 3.47 4 4.3 4H8.2L9.8 5.8H15.7C16.53 5.8 17.2 6.47 17.2 7.3V14.5C17.2 15.33 16.53 16 15.7 16H4.3C3.47 16 2.8 15.33 2.8 14.5V5.5Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>',
      url: '<svg viewBox="0 0 20 20" fill="none"><path d="M8.4 11.6L11.6 8.4M7.2 14.4L5.6 16C4.27 17.33 2.67 15.73 4 14.4L6.4 12M12.8 5.6L14.4 4C15.73 2.67 17.33 4.27 16 5.6L13.6 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
      file: '<svg viewBox="0 0 20 20" fill="none"><path d="M5.2 2.8H11.5L15.2 6.5V16.2C15.2 16.75 14.75 17.2 14.2 17.2H5.2C4.65 17.2 4.2 16.75 4.2 16.2V3.8C4.2 3.25 4.65 2.8 5.2 2.8Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M11.2 2.8V6.8H15.2" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>',
      jetbrains: '<svg viewBox="0 0 20 20" fill="none"><rect x="3" y="3" width="14" height="14" rx="3" stroke="currentColor" stroke-width="1.5"/><path d="M6.2 13.5H11" stroke="#f97316" stroke-width="1.8" stroke-linecap="round"/><path d="M6.2 7.2H9.5M6.2 10.2H12.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
      editor: '<svg viewBox="0 0 20 20" fill="none"><path d="M4.5 15.5L8 14.7L15.4 7.3C16 6.7 16 5.7 15.4 5.1L14.9 4.6C14.3 4 13.3 4 12.7 4.6L5.3 12L4.5 15.5Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>',
      textedit: '<svg viewBox="0 0 20 20" fill="none"><rect x="3.5" y="3" width="13" height="14" rx="2.5" stroke="currentColor" stroke-width="1.5"/><path d="M6.5 7.2H13.5M6.5 10.2H13.5M6.5 13.2H10.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
      markdown: '<svg viewBox="0 0 20 20" fill="none"><rect x="2.8" y="4.5" width="14.4" height="11" rx="2.2" stroke="currentColor" stroke-width="1.5"/><path d="M5.5 12.8V7.2L8 10L10.5 7.2V12.8M13.5 7.2V12.4M11.8 10.7L13.5 12.6L15.2 10.7" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/></svg>',
      preview: '<svg viewBox="0 0 20 20" fill="none"><circle cx="9.2" cy="9.2" r="5.5" stroke="#0ea5e9" stroke-width="1.6"/><path d="M13.2 13.2L16.8 16.8" stroke="#0ea5e9" stroke-width="1.8" stroke-linecap="round"/></svg>',
      office: '<svg viewBox="0 0 20 20" fill="none"><rect x="3.5" y="3" width="13" height="14" rx="2.5" stroke="#ef4444" stroke-width="1.5"/><path d="M6.8 7.5H13.2M6.8 10.3H13.2M6.8 13.1H11.2" stroke="#ef4444" stroke-width="1.4" stroke-linecap="round"/></svg>',
      media: '<svg viewBox="0 0 20 20" fill="none"><circle cx="10" cy="10" r="7.2" stroke="currentColor" stroke-width="1.5"/><path d="M8.3 7.2L13.4 10L8.3 12.8V7.2Z" fill="currentColor"/></svg>',
      custom: '<svg viewBox="0 0 20 20" fill="none"><rect x="3" y="3.5" width="14" height="13" rx="3" stroke="#6366f1" stroke-width="1.5"/><path d="M7 10H13M10 7V13" stroke="#6366f1" stroke-width="1.6" stroke-linecap="round"/></svg>',
      add: '<svg viewBox="0 0 20 20" fill="none"><circle cx="10" cy="10" r="7" stroke="currentColor" stroke-width="1.5"/><path d="M7 10H13M10 7V13" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
      default: '<svg viewBox="0 0 20 20" fill="none"><path d="M7 13L13.5 6.5M8.5 6.2H13.8V11.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/><rect x="3.2" y="3.2" width="13.6" height="13.6" rx="3" stroke="currentColor" stroke-width="1.3" opacity="0.55"/></svg>'
    };
    return icons[key] || icons.file;
  }

  function inferCustomAppIconKey(app) {
    const hay = (String(app?.name || '') + ' ' + String(app?.path || '')).toLowerCase();
    if (hay.includes('visual studio code') || hay.includes('vscode')) return 'vscode';
    if (hay.includes('cursor')) return 'cursor';
    if (hay.includes('xcode')) return 'xcode';
    if (hay.includes('android studio')) return 'android-studio';
    if (hay.includes('deveco')) return 'deveco';
    if (hay.includes('safari')) return 'safari';
    if (hay.includes('edge')) return 'edge';
    if (hay.includes('chrome')) return 'chrome';
    if (hay.includes('firefox')) return 'firefox';
    if (hay.includes('terminal') || hay.includes('iterm') || hay.includes('warp') || hay.includes('ghostty') || hay.includes('kitty') || hay.includes('alacritty')) return 'terminal';
    if (hay.includes('typora') || hay.includes('obsidian') || hay.includes('markdown')) return 'markdown';
    if (hay.includes('preview')) return 'preview';
    if (hay.includes('textedit')) return 'textedit';
    if (hay.includes('wps') || hay.includes('word') || hay.includes('excel') || hay.includes('powerpoint') || hay.includes('pages') || hay.includes('numbers') || hay.includes('keynote')) return 'office';
    if (hay.includes('iina') || hay.includes('vlc') || hay.includes('quicktime')) return 'media';
    return 'custom';
  }

  function isInsideConversationContent(el) {
    if (!el || isPluginDom(el)) return false;
    if (el.closest('[data-testid="agent-input-box"], .agy-composer-footer, [data-testid="settings-sidebar"]')) return false;
    const dlg = el.closest('[role="dialog"]');
    if (dlg && dlg.querySelector('[data-testid="settings-sidebar"], #' + SETTINGS_PANEL_ID)) return false;
    return Boolean(el.closest(
      '[data-markdown-root], [data-testid="agent-response"], [data-testid="planner-response-text"], [data-testid="user-message"], [data-testid="user-message-content"], [data-testid="changed-files-card"]'
    ));
  }

  function parseUrlTarget(rawUrl) {
    try {
      const u = new URL(String(rawUrl || '').trim());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      return {
        kind: 'url',
        url: u.href,
        host: u.host || u.href,
        rawUrl: u.href
      };
    } catch {
      return null;
    }
  }

  function parseFileTarget(rawUri, fallbackTitle) {
    const src = String(rawUri || '').trim();
    if (!src) return null;
    const hashIdx = src.indexOf('#');
    const clean = hashIdx >= 0 ? src.slice(0, hashIdx) : src;
    const frag = hashIdx >= 0 ? src.slice(hashIdx) : '';
    const lineMatch = frag.match(/^#L?([0-9]+)/i);
    let line = lineMatch ? parseInt(lineMatch[1], 10) || 0 : 0;

    let path = clean;
    if (path.toLowerCase().startsWith('file://')) {
      path = path.slice(7);
      if (path.toLowerCase().startsWith('localhost/')) path = path.slice(9);
      try { path = decodeURIComponent(path); } catch {}
      if (path.length >= 3 && path[0] === '/' && path[2] === ':' && /[A-Za-z]/.test(path[1])) {
        path = path.slice(1);
      }
    }
    const bs = String.fromCharCode(92);
    const hasSep = path.includes('/') || path.includes(bs);
    if (!hasSep && fallbackTitle) {
      const ft = String(fallbackTitle).trim().split('#')[0];
      if (ft.includes('/') || ft.includes(bs)) path = ft;
    }
    if (!path || (!path.includes('/') && !path.includes(bs))) return null;
    if (!line) {
      // 兼容 path/to/File.kt:42 或 path/to/File.kt:42:5（前缀 >= 3 避免误切 Windows 盘符 d:）
      const colonLine = path.match(/^(.*[^\\\\/]):([0-9]+):[0-9]+$/) || path.match(/^(.*[^\\\\/]):([0-9]+)$/);
      if (colonLine && colonLine[1].length >= 3) {
        line = parseInt(colonLine[2], 10) || 0;
        path = colonLine[1];
      }
    }

    const hadTrailingSlash = path.length > 1 && (path.endsWith('/') || path.endsWith(bs));
    let normalized = path.split(bs).join('/');
    while (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1);
    const parts = normalized.split('/');
    const name = parts[parts.length - 1] || normalized;
    const dotIdx = name.lastIndexOf('.');
    const ext = dotIdx > 0 && dotIdx < name.length - 1 ? name.slice(dotIdx + 1).toLowerCase() : '';
    return {
      kind: 'file',
      path,
      name,
      line,
      ext,
      isDirHint: hadTrailingSlash,
      rawUri: src
    };
  }

  function resolveContextTarget(node) {
    const el = node?.nodeType === 1 ? node : node?.parentElement;
    if (!el || !isInsideConversationContent(el)) return null;

    const uriEl = el.closest('[data-uri]');
    if (uriEl) {
      const rawUri = (uriEl.getAttribute('data-uri') || '').trim();
      const low = rawUri.toLowerCase();
      if (low.startsWith('http://') || low.startsWith('https://')) {
        return parseUrlTarget(rawUri);
      }
      const isWinAbs = rawUri.length >= 3 && /[A-Za-z]/.test(rawUri[0]) && rawUri[1] === ':' && (rawUri[2] === '/' || rawUri[2] === String.fromCharCode(92));
      if (low.startsWith('file://') || rawUri.startsWith('/') || isWinAbs) {
        return parseFileTarget(rawUri, uriEl.getAttribute('title') || uriEl.textContent);
      }
      return null;
    }

    const linkEl = el.closest('a[href]');
    if (linkEl) {
      const href = (linkEl.getAttribute('href') || '').trim();
      const low = href.toLowerCase();
      if (low.startsWith('http://') || low.startsWith('https://')) {
        return parseUrlTarget(href);
      }
      if (low.startsWith('file://')) {
        return parseFileTarget(href, linkEl.getAttribute('title') || linkEl.textContent);
      }
    }
    return null;
  }

  const CTX_WEB_EXTS = new Set(['html', 'htm', 'xhtml', 'svg']);
  const CTX_IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'tiff', 'tif', 'heic', 'avif']);
  const CTX_WORD_EXTS = new Set(['doc', 'docx', 'rtf', 'pages']);
  const CTX_EXCEL_EXTS = new Set(['xls', 'xlsx', 'numbers']);
  const CTX_PPT_EXTS = new Set(['ppt', 'pptx', 'key']);
  const CTX_MEDIA_EXTS = new Set(['mp4', 'mov', 'mkv', 'avi', 'webm', 'm4v', 'mp3', 'wav', 'flac', 'm4a', 'aac', 'ogg']);
  const CTX_MD_EXTS = new Set(['md', 'mdx', 'markdown']);
  const CTX_APPLE_EXTS = new Set(['swift', 'm', 'mm', 'xib', 'storyboard', 'pbxproj', 'xcworkspacedata', 'metal', 'entitlements', 'plist']);
  const CTX_ANDROID_EXTS = new Set(['kt', 'kts', 'java', 'gradle', 'pro', 'aidl']);
  const CTX_HARMONY_EXTS = new Set(['ets', 'hml', 'json5']);
  const CTX_RUST_EXTS = new Set(['rs']);
  const CTX_GO_EXTS = new Set(['go']);
  const CTX_PY_EXTS = new Set(['py', 'pyw', 'ipynb']);
  const CTX_C_EXTS = new Set(['c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh']);
  const CTX_PHP_EXTS = new Set(['php', 'phtml']);
  const CTX_DOTNET_EXTS = new Set(['cs', 'fs', 'vb', 'csproj', 'sln']);
  const CTX_WEB_CODE_EXTS = new Set(['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'vue', 'svelte', 'astro', 'css', 'scss', 'less', 'sass', 'json', 'jsonc', 'html', 'htm', 'xhtml', 'svg', 'xml']);

  function scoreIdeForExt(app, ext, isDir) {
    let score = 20;
    const tags = Array.isArray(app.tags) ? app.tags : [];
    if (isDir) {
      if (['vscode', 'vscode-insiders', 'cursor', 'windsurf', 'trae', 'zed'].includes(app.id)) score = 90;
      else if (app.id === 'textedit' || tags.includes('markdown')) score = 0;
      else score = 60;
      return score;
    }
    if (CTX_MD_EXTS.has(ext)) {
      if (app.id === 'typora' || app.id === 'obsidian') score = 95;
      else if (tags.includes('general')) score = 80;
      else if (app.id === 'textedit') score = 30;
      else score = 45;
      return score;
    }
    if (app.id === 'typora' || app.id === 'obsidian') return 0;
    if (CTX_APPLE_EXTS.has(ext)) {
      if (app.id === 'xcode') score = 100;
      else if (tags.includes('general')) score = 65;
    } else if (CTX_ANDROID_EXTS.has(ext)) {
      if (app.id === 'android-studio') score = 100;
      else if (app.id === 'idea') score = 92;
      else if (tags.includes('general')) score = 60;
    } else if (CTX_HARMONY_EXTS.has(ext)) {
      if (app.id === 'deveco-studio') score = 100;
      else if (tags.includes('general')) score = 60;
    } else if (CTX_RUST_EXTS.has(ext)) {
      if (app.id === 'rustrover') score = 100;
      else if (app.id === 'zed') score = 92;
      else if (tags.includes('general')) score = 75;
    } else if (CTX_GO_EXTS.has(ext)) {
      if (app.id === 'goland') score = 100;
      else if (tags.includes('general')) score = 80;
    } else if (CTX_PY_EXTS.has(ext)) {
      if (app.id === 'pycharm') score = 100;
      else if (tags.includes('general')) score = 80;
    } else if (CTX_C_EXTS.has(ext)) {
      if (app.id === 'clion') score = 100;
      else if (app.id === 'xcode') score = 88;
      else if (tags.includes('general')) score = 75;
    } else if (CTX_PHP_EXTS.has(ext)) {
      if (app.id === 'phpstorm') score = 100;
      else if (tags.includes('general')) score = 75;
    } else if (CTX_DOTNET_EXTS.has(ext)) {
      if (app.id === 'rider') score = 100;
      else if (tags.includes('general')) score = 70;
    } else if (CTX_WEB_CODE_EXTS.has(ext)) {
      if (['vscode', 'vscode-insiders', 'cursor', 'windsurf', 'trae', 'webstorm', 'zed'].includes(app.id)) score = 90;
      else if (ext === 'xml' && app.id === 'android-studio') score = 82;
      else if (tags.includes('text')) score = 45;
    } else {
      if (tags.includes('general')) score = 82;
      else if (tags.includes('text') && app.id !== 'textedit') score = 60;
    }
    if (app.id === 'textedit') score = 10;
    return score;
  }

  function openCustomOpenWithSettings(targetKind) {
    state.settingsTab = 'general';
    state.ctxPicker.error = '';
    state.ctxPicker.manualTarget = targetKind === 'url' ? 'url' : 'file';
    openPluginSettings();
  }

  function buildContextMenuModel(target, selectionText) {
    const apps = Array.isArray(state.localApps?.apps) ? state.localApps.apps : [];
    const platform = resolveCtxPlatform();
    const ideApps = apps.filter(a => a.category === 'ide');
    const browserApps = apps.filter(a => a.category === 'browser');
    const terminalApps = apps.filter(a => a.category === 'terminal');
    const viewerApps = apps.filter(a => a.category === 'viewer' || a.category === 'office' || a.category === 'media');

    const revealLabel = platform === 'darwin'
      ? t('ctxRevealFinder')
      : (platform === 'win32' ? t('ctxRevealExplorer') : t('ctxRevealLinux'));
    const openDirLabel = platform === 'darwin'
      ? t('ctxOpenDirFinder')
      : (platform === 'win32' ? t('ctxOpenDirExplorer') : t('ctxOpenDirLinux'));

    const sections = [];
    const addOpenWithSection = {
      items: [{
        label: t('ctxAddOpenWith'),
        icon: ctxIconSvg('add'),
        run: () => openCustomOpenWithSettings(target.kind)
      }]
    };
    const customApps = Array.isArray(state.settings.customOpenApps) ? state.settings.customOpenApps : [];
    const matchedCustomApps = customApps.filter(a => a && a.path && (a.target === 'all' || a.target === target.kind));
    if (matchedCustomApps.length) {
      sections.push({
        items: matchedCustomApps.map(app => ({
          label: app.name,
          icon: ctxIconSvg(inferCustomAppIconKey(app)),
          run: () => sendContextAction({
            action: 'openCustomApp',
            customAppId: app.id,
            targetType: target.kind,
            target: target.kind === 'url' ? target.url : target.path,
            line: target.kind === 'file' ? target.line : 0
          })
        }))
      });
    }

    if (target.kind === 'url') {
      const browserItems = [
        {
          label: t('ctxOpenDefaultBrowser'),
          icon: ctxIconSvg('browser'),
          run: () => sendContextAction({ action: 'openDefault', targetType: 'url', target: target.url })
        },
        ...browserApps.map(app => ({
          label: displayAppName(app),
          icon: ctxIconSvg(app.iconKey || 'browser'),
          run: () => sendContextAction({ action: 'openWithApp', appId: app.id, targetType: 'url', target: target.url })
        }))
      ];
      sections.push({ items: browserItems });

      const copyItems = [
        {
          label: t('ctxCopyLink'),
          icon: ctxIconSvg('copy'),
          run: () => copyPlainText(target.url, 'ctxCopiedLink')
        }
      ];
      if (selectionText) {
        copyItems.push({
          label: t('ctxCopySelection'),
          icon: ctxIconSvg('copy'),
          run: () => copyPlainText(selectionText, 'ctxCopiedText')
        });
      }
      sections.push({ items: copyItems });
      sections.push(addOpenWithSection);
      return {
        header: {
          kind: 'url',
          icon: ctxIconSvg('url'),
          title: target.host,
          subtitle: truncateMiddle(target.url, 48),
          badge: 'URL'
        },
        sections
      };
    }

    const ext = target.ext || '';
    const isDir = target.isDirHint === true;
    const isWebFile = !isDir && CTX_WEB_EXTS.has(ext);
    const isImage = !isDir && CTX_IMAGE_EXTS.has(ext);
    const isPdf = !isDir && ext === 'pdf';
    const isWord = !isDir && CTX_WORD_EXTS.has(ext);
    const isExcel = !isDir && CTX_EXCEL_EXTS.has(ext);
    const isPpt = !isDir && CTX_PPT_EXTS.has(ext);
    const isMedia = !isDir && CTX_MEDIA_EXTS.has(ext);

    const buildRankedIdes = () => ideApps
      .map((app, idx) => ({ app, idx, score: scoreIdeForExt(app, ext, isDir) }))
      .filter(entry => entry.score > 0)
      .sort((a, b) => (b.score - a.score) || (a.idx - b.idx))
      .map((entry, pos) => ({
        label: displayAppName(entry.app),
        icon: ctxIconSvg(entry.app.iconKey || 'file'),
        tag: pos === 0 && entry.score >= 85 ? t('ctxBadgeRec') : '',
        run: () => sendContextAction({
          action: 'openWithApp',
          appId: entry.app.id,
          targetType: 'file',
          target: target.path,
          line: target.line
        })
      }));

    if (isDir) {
      const sysItems = [
        {
          label: openDirLabel,
          icon: ctxIconSvg('finder'),
          tag: t('ctxBadgeRec'),
          run: () => sendContextAction({ action: 'revealInFinder', targetType: 'file', target: target.path, openDir: true })
        }
      ];
      if (terminalApps.length > 0) {
        const term = terminalApps[0];
        sysItems.push({
          label: t('ctxOpenTerminalIn').replace('{app}', displayAppName(term)),
          icon: ctxIconSvg('terminal'),
          run: () => sendContextAction({ action: 'openInTerminal', appId: term.id, targetType: 'file', target: target.path })
        });
      } else {
        sysItems.push({
          label: t('ctxOpenTerminal'),
          icon: ctxIconSvg('terminal'),
          run: () => sendContextAction({ action: 'openInTerminal', targetType: 'file', target: target.path })
        });
      }
      sections.push({ items: sysItems });
      const ideItems = buildRankedIdes();
      if (ideItems.length) sections.push({ items: ideItems });
    } else if (isWebFile) {
      if (browserApps.length) {
        sections.push({
          items: browserApps.map(app => ({
            label: displayAppName(app),
            icon: ctxIconSvg(app.iconKey || 'browser'),
            run: () => sendContextAction({ action: 'openWithApp', appId: app.id, targetType: 'file', target: target.path })
          }))
        });
      }
      const ideItems = buildRankedIdes();
      if (ideItems.length) sections.push({ items: ideItems });
      const sysItems = [
        {
          label: revealLabel,
          icon: ctxIconSvg('finder'),
          run: () => sendContextAction({ action: 'revealInFinder', targetType: 'file', target: target.path })
        }
      ];
      if (!browserApps.length) {
        sysItems.push({
          label: t('ctxOpenDefault'),
          icon: ctxIconSvg('default'),
          run: () => sendContextAction({ action: 'openDefault', targetType: 'file', target: target.path })
        });
      }
      sections.push({ items: sysItems });
    } else if (isImage || isPdf || isWord || isExcel || isPpt || isMedia) {
      const matchedViewers = viewerApps.filter(app => {
        const tags = Array.isArray(app.tags) ? app.tags : [];
        if (isImage) return tags.includes('image');
        if (isPdf) return tags.includes('pdf');
        if (isWord) return tags.includes('word');
        if (isExcel) return tags.includes('excel');
        if (isPpt) return tags.includes('ppt');
        if (isMedia) return tags.includes('media');
        return false;
      });
      const viewerItems = matchedViewers.map(app => ({
        label: displayAppName(app),
        icon: ctxIconSvg(app.iconKey || 'file'),
        run: () => sendContextAction({ action: 'openWithApp', appId: app.id, targetType: 'file', target: target.path })
      }));
      viewerItems.push({
        label: t('ctxOpenDefault'),
        icon: ctxIconSvg('default'),
        run: () => sendContextAction({ action: 'openDefault', targetType: 'file', target: target.path })
      });
      sections.push({ items: viewerItems });

      if ((isImage || isPdf) && browserApps.length) {
        sections.push({
          items: browserApps.map(app => ({
            label: displayAppName(app),
            icon: ctxIconSvg(app.iconKey || 'browser'),
            run: () => sendContextAction({ action: 'openWithApp', appId: app.id, targetType: 'file', target: target.path })
          }))
        });
      }
      sections.push({
        items: [{
          label: revealLabel,
          icon: ctxIconSvg('finder'),
          run: () => sendContextAction({ action: 'revealInFinder', targetType: 'file', target: target.path })
        }]
      });
    } else {
      const ideItems = buildRankedIdes();
      if (ideItems.length) {
        sections.push({ items: ideItems });
      }
      const sysItems = [
        {
          label: revealLabel,
          icon: ctxIconSvg('finder'),
          run: () => sendContextAction({ action: 'revealInFinder', targetType: 'file', target: target.path })
        },
        {
          label: terminalApps.length
            ? t('ctxOpenTerminalIn').replace('{app}', displayAppName(terminalApps[0]))
            : t('ctxOpenTerminal'),
          icon: ctxIconSvg('terminal'),
          run: () => sendContextAction({
            action: 'openInTerminal',
            appId: terminalApps[0]?.id || '',
            targetType: 'file',
            target: target.path
          })
        },
        {
          label: t('ctxOpenDefault'),
          icon: ctxIconSvg('default'),
          run: () => sendContextAction({ action: 'openDefault', targetType: 'file', target: target.path })
        }
      ];
      sections.push({ items: sysItems });
    }

    const relPath = computeRelativePath(target.path);
    const copyItems = [
      {
        label: t('ctxCopyPath'),
        icon: ctxIconSvg('copy'),
        run: () => copyPlainText(target.path, 'ctxCopiedPath')
      }
    ];
    if (relPath) {
      copyItems.push({
        label: t('ctxCopyRelPath'),
        icon: ctxIconSvg('copy'),
        run: () => copyPlainText(relPath, 'ctxCopiedRelPath')
      });
    }
    copyItems.push({
      label: t('ctxCopyName'),
      icon: ctxIconSvg('copy'),
      run: () => copyPlainText(target.name, 'ctxCopiedName')
    });
    if (selectionText) {
      copyItems.push({
        label: t('ctxCopySelection'),
        icon: ctxIconSvg('copy'),
        run: () => copyPlainText(selectionText, 'ctxCopiedText')
      });
    }
    sections.push({ items: copyItems });
    sections.push(addOpenWithSection);

    const headKind = isDir ? 'dir' : (isWebFile ? 'web' : 'code');
    const titleText = target.line > 0 ? target.name + ':' + target.line : target.name;
    const badge = isDir ? t('ctxDirLabel') : (ext ? ext.toUpperCase().slice(0, 8) : 'FILE');
    return {
      header: {
        kind: headKind,
        icon: isDir ? ctxIconSvg('dir') : (isWebFile ? ctxIconSvg('browser') : ctxIconSvg('file')),
        title: titleText,
        subtitle: truncateMiddle(target.path, 48),
        badge
      },
      sections
    };
  }

  function closeContextMenu() {
    activeCtxItems = [];
    activeCtxIndex = -1;
    const el = document.getElementById(CONTEXT_MENU_ID);
    if (el) el.remove();
  }

  function setActiveContextIndex(nextIdx) {
    const menu = document.getElementById(CONTEXT_MENU_ID);
    if (!menu || !activeCtxItems.length) return;
    const max = activeCtxItems.length - 1;
    const clamped = nextIdx < 0 ? max : (nextIdx > max ? 0 : nextIdx);
    activeCtxIndex = clamped;
    const buttons = menu.querySelectorAll('.agx-cm-item');
    buttons.forEach((btn, idx) => {
      const active = idx === clamped;
      btn.dataset.active = active ? 'true' : 'false';
      if (active) {
        try { btn.scrollIntoView({ block: 'nearest' }); } catch {}
      }
    });
  }

  function openEnhancedContextMenu(x, y, model) {
    closeContextMenu();
    const menu = document.createElement('div');
    menu.id = CONTEXT_MENU_ID;
    menu.setAttribute('role', 'menu');

    activeCtxItems = [];
    activeCtxIndex = -1;
    let html = '';
    const hdr = model.header;
    html += '<div class="agx-cm-header">';
    html += '<span class="agx-cm-head-ico" data-kind="' + escapeHtml(hdr.kind) + '">' + hdr.icon + '</span>';
    html += '<div class="agx-cm-head-main">';
    html += '<div class="agx-cm-head-top">';
    html += '<span class="agx-cm-title">' + escapeHtml(hdr.title) + '</span>';
    if (hdr.badge) html += '<span class="agx-cm-ext">' + escapeHtml(hdr.badge) + '</span>';
    html += '</div>';
    html += '<div class="agx-cm-sub" title="' + escapeHtml(hdr.subtitle) + '">' + escapeHtml(hdr.subtitle) + '</div>';
    html += '</div></div>';

    let renderedSections = 0;
    model.sections.forEach((sec) => {
      if (!sec.items || !sec.items.length) return;
      if (renderedSections > 0) html += '<div class="agx-cm-sep"></div>';
      renderedSections += 1;
      for (const item of sec.items) {
        const idx = activeCtxItems.length;
        activeCtxItems.push(item);
        html += '<button type="button" class="agx-cm-item" role="menuitem" data-cm-idx="' + idx + '">';
        html += '<span class="agx-cm-ico">' + item.icon + '</span>';
        html += '<span class="agx-cm-label">' + escapeHtml(item.label) + '</span>';
        if (item.tag) html += '<span class="agx-cm-tag">' + escapeHtml(item.tag) + '</span>';
        html += '</button>';
      }
    });

    html += '<div class="agx-cm-sep"></div>';
    html += '<div class="agx-cm-footer">' + escapeHtml(t('ctxShiftHint')) + '</div>';

    menu.innerHTML = html;
    menu.style.left = '-9999px';
    menu.style.top = '-9999px';
    document.body.appendChild(menu);

    menu.querySelectorAll('.agx-cm-item').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const idx = Number(btn.getAttribute('data-cm-idx'));
        const item = activeCtxItems[idx];
        closeContextMenu();
        if (item && typeof item.run === 'function') item.run();
      });
    });

    const rect = menu.getBoundingClientRect();
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const pad = 8;
    let left = x + 2;
    let top = y + 2;
    let ox = 'left';
    let oy = 'top';
    if (left + rect.width > vw - pad) {
      left = Math.max(pad, x - rect.width - 2);
      ox = 'right';
    }
    if (top + rect.height > vh - pad) {
      top = Math.max(pad, y - rect.height - 2);
      oy = 'bottom';
    }
    left = Math.max(pad, Math.min(vw - rect.width - pad, left));
    top = Math.max(pad, Math.min(vh - rect.height - pad, top));
    menu.style.left = Math.round(left) + 'px';
    menu.style.top = Math.round(top) + 'px';
    menu.style.setProperty('--agx-cm-origin', oy + ' ' + ox);

    requestAnimationFrame(() => {
      if (menu.isConnected) menu.dataset.open = 'true';
    });
  }

  const onConversationContextMenu = (e) => {
    if (e.shiftKey || !state.settings.masterEnabled || !state.settings.contextMenuEnhance) {
      closeContextMenu();
      return;
    }
    const target = resolveContextTarget(e.target);
    if (!target) {
      closeContextMenu();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
    let selText = '';
    try { selText = (window.getSelection()?.toString() || '').trim(); } catch {}
    const model = buildContextMenuModel(target, selText);
    openEnhancedContextMenu(e.clientX, e.clientY, model);
  };

  const onDocMouseDownCloseContext = (e) => {
    if (e.button === 2) return;
    const menu = document.getElementById(CONTEXT_MENU_ID);
    if (!menu) return;
    if (!e.target?.closest?.('#' + CONTEXT_MENU_ID)) closeContextMenu();
  };

  const onDocScrollCloseContext = (e) => {
    const menu = document.getElementById(CONTEXT_MENU_ID);
    if (!menu) return;
    if (e.target && (e.target === menu || menu.contains(e.target))) return;
    closeContextMenu();
  };

  const onDocKeyContextMenu = (e) => {
    const menu = document.getElementById(CONTEXT_MENU_ID);
    if (!menu) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeContextMenu();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveContextIndex(activeCtxIndex < 0 ? 0 : activeCtxIndex + 1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveContextIndex(activeCtxIndex < 0 ? activeCtxItems.length - 1 : activeCtxIndex - 1);
    } else if (e.key === 'Enter' && activeCtxIndex >= 0) {
      const item = activeCtxItems[activeCtxIndex];
      if (item) {
        e.preventDefault();
        e.stopPropagation();
        closeContextMenu();
        item.run();
      }
    }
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
    document.documentElement.dataset.agxScheme = resolveScheme();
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
    syncComposerBorder();
    ensureOrchestratorPrefWatch();
    syncModelRail();
    syncEnhancer();
    syncPendingButton();
    syncSkillBar();
    ensureSessionStatusWatch();
    syncSessionStatusUI();
    ensureSettingsEntry();
    maybeSilentSyncContextQuotaIndicator();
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
      m.target?.id === MODEL_POPOVER_ID || m.target?.closest?.('#' + MODEL_POPOVER_ID) ||
      m.target?.id === EFFORT_POPOVER_ID || m.target?.closest?.('#' + EFFORT_POPOVER_ID) ||
      m.target?.id === CONTEXT_MENU_ID || m.target?.closest?.('#' + CONTEXT_MENU_ID) ||
      m.target?.id === CONTEXT_TOAST_ID || m.target?.closest?.('#' + CONTEXT_TOAST_ID) ||
      m.target?.id === PENDING_TOOLTIP_ID || m.target?.closest?.('#' + PENDING_TOOLTIP_ID) ||
      m.target?.id === PENDING_POPOVER_ID || m.target?.closest?.('#' + PENDING_POPOVER_ID) ||
      m.target?.id === PENDING_MENU_ID || m.target?.closest?.('#' + PENDING_MENU_ID) ||
      m.target?.closest?.('[data-agx-owned="true"]') ||
      (() => {
        const touched = Array.from(m.addedNodes || []).concat(Array.from(m.removedNodes || []));
        return touched.length > 0 && touched.every(n => n?.dataset?.agxOwned === 'true');
      })()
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
      document.documentElement.dataset.agxScheme = scheme;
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
  const onDocClickCloseModel = (e) => {
    // 后台静默操作原生菜单时合成派发的 click 不应误关用户刚重新点开的弹窗
    if (!e.isTrusted && (nativeSwitching || document.documentElement.getAttribute('data-agx-silent-menu') === 'true')) return;
    if (modelPopoverOpen && !e.target?.closest?.('#' + MODEL_POPOVER_ID) && !e.target?.closest?.('.agx-mr-model-btn')) {
      closeModelPopover();
    }
    if (effortPopoverOpen && !e.target?.closest?.('#' + EFFORT_POPOVER_ID) && !e.target?.closest?.('.agx-mr-effort-btn')) {
      closeEffortPopover();
    }
  };
  const onDocKeyCloseModel = (e) => {
    if (!e.isTrusted && (nativeSwitching || document.documentElement.getAttribute('data-agx-silent-menu') === 'true')) return;
    if (e.key === 'Escape') {
      if (modelPopoverOpen) closeModelPopover();
      if (effortPopoverOpen) closeEffortPopover();
    }
  };
  document.addEventListener('click', onDocClickCloseModel, true);
  document.addEventListener('keydown', onDocKeyCloseModel, true);
  document.addEventListener('contextmenu', onPendingContextMenu, true);
  document.addEventListener('contextmenu', onConversationContextMenu, true);
  document.addEventListener('mousedown', onDocMouseDownCloseContext, true);
  document.addEventListener('mousedown', onDocMouseDownPending, true);
  document.addEventListener('mouseover', onPendingHoverOver, true);
  document.addEventListener('mouseout', onPendingHoverOut, true);
  document.addEventListener('click', onSidebarRowClick, true);
  document.addEventListener('scroll', onDocScrollCloseContext, true);
  document.addEventListener('keydown', onDocKeyContextMenu, true);
  document.addEventListener('keydown', onDocKeyPending, true);
  window.addEventListener('resize', closeContextMenu);
  window.addEventListener('blur', closeContextMenu);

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
    document.removeEventListener('click', onDocClickCloseModel, true);
    document.removeEventListener('keydown', onDocKeyCloseModel, true);
    document.removeEventListener('contextmenu', onPendingContextMenu, true);
    document.removeEventListener('contextmenu', onConversationContextMenu, true);
    document.removeEventListener('mousedown', onDocMouseDownCloseContext, true);
    document.removeEventListener('mousedown', onDocMouseDownPending, true);
    document.removeEventListener('mouseover', onPendingHoverOver, true);
    document.removeEventListener('mouseout', onPendingHoverOut, true);
    document.removeEventListener('click', onSidebarRowClick, true);
    document.removeEventListener('scroll', onDocScrollCloseContext, true);
    document.removeEventListener('keydown', onDocKeyContextMenu, true);
    document.removeEventListener('keydown', onDocKeyPending, true);
    window.removeEventListener('resize', closeContextMenu);
    window.removeEventListener('blur', closeContextMenu);
    closeContextMenu();
    closePendingPopover(false);
    closePendingMenu();
    hidePendingTooltip();
    if (sessionStatusRaf) cancelAnimationFrame(sessionStatusRaf);
    sessionStatusRaf = 0;
    if (sidebarScrollTimer) clearTimeout(sidebarScrollTimer);
    sidebarScrollTimer = null;
    if (sidebarScrollTarget) {
      sidebarScrollTarget.removeEventListener('scroll', onSidebarScroll);
      sidebarScrollTarget = null;
    }
    try { sessionStatusReduxSub?.(); } catch {}
    sessionStatusReduxSub = null;
    prevRunStateById.clear();
    recentlyCompletedIds.clear();
    document.documentElement.removeAttribute('data-agx-scheme');
    document.querySelectorAll('[data-agx-status], [data-agx-pending]').forEach(el => {
      el.removeAttribute('data-agx-status');
      el.removeAttribute('data-agx-pending');
    });
    if (ctxToastTimer) clearTimeout(ctxToastTimer);
    ctxToastTimer = null;
    document.getElementById(CONTEXT_TOAST_ID)?.remove();
    hoverPointer = null;
    if (enhancePlaceRaf) cancelAnimationFrame(enhancePlaceRaf);
    enhancePlaceRaf = null;
    if (beamRaf) cancelAnimationFrame(beamRaf);
    beamRaf = null;
    for (const c of Array.from(trackedEnhanceContainers)) {
      cleanupEnhancerContainer(c);
    }
    pendingEnhanceByRequestId.clear();
    document.documentElement.removeAttribute('data-agx-silent-menu');
    document.documentElement.removeAttribute('data-agx-silent-settings');
    if (orchSyncTimer) clearTimeout(orchSyncTimer);
    orchSyncTimer = null;
    try { orchPrefSub?.dispose?.(); } catch {}
    orchPrefSub = null;
    hostReduxStore = null;
    hostPrefStore = null;
    lastOrchPrefSig = '';
    cleanupModelRail();
    document.querySelectorAll('[data-agx-owned="true"]').forEach(el => el.remove());
    [COMPOSER_BORDER_ID, BEAM_CANVAS_ID, ENHANCE_BTN_ID, ENHANCE_UNDO_ID, SKILL_BAR_ID,
     MODEL_RAIL_WRAP_ID, MAX_BADGE_ID, RAIL_SHOCKWAVE_ID,
     PENDING_TOOLTIP_ID, PENDING_POPOVER_ID, PENDING_MENU_ID].forEach(id => document.getElementById(id)?.remove());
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
          await this.send('Runtime.addBinding', { name: '__antigravityXContextAction' });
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
        } else if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__antigravityXContextAction') {
          void handleContextActionRequest(this, msg.params?.payload);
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

  async pushLocalApps(payload) {
    if (!this.ready || !payload) return;
    await this.send('Runtime.evaluate', {
      expression: `window.__antigravityXLocalApps?.(${JSON.stringify(payload)})`,
      returnByValue: true
    }).catch(() => {});
  }

  async pushContextActionResult(result) {
    if (!this.ready || !result) return;
    await this.send('Runtime.evaluate', {
      expression: `window.__antigravityXContextActionResult?.(${JSON.stringify(result)})`,
      returnByValue: true
    }).catch(() => {});
  }

  async pushAllLocalApps(payload) {
    if (!this.ready || !payload) return;
    await this.send('Runtime.evaluate', {
      expression: `window.__antigravityXAllLocalApps?.(${JSON.stringify(payload)})`,
      returnByValue: true
    }).catch(() => {});
  }

  async pushPickAppResult(result) {
    if (!this.ready || !result) return;
    await this.send('Runtime.evaluate', {
      expression: `window.__antigravityXPickAppResult?.(${JSON.stringify(result)})`,
      returnByValue: true
    }).catch(() => {});
  }

  async pushResolveAppResult(result) {
    if (!this.ready || !result) return;
    await this.send('Runtime.evaluate', {
      expression: `window.__antigravityXResolveAppResult?.(${JSON.stringify(result)})`,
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
    if (!latestWorkspaces.list.length) {
      await Promise.race([
        fetchWorkspaceMap().catch(() => null),
        new Promise((r) => setTimeout(r, 600))
      ]);
    }
    const localAppsPayload = getPublicLocalAppsPayload();
    if (!lastLocalAppsSig) lastLocalAppsSig = localAppsPayload.apps.map(a => a.id).join(',');
    await this.pushLocalApps(localAppsPayload);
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
function buildComposerLookupExpr(composerId = '') {
  const idJson = JSON.stringify(String(composerId || ''));
  return `(() => {
    const targetId = ${idJson};
    const box = (targetId && document.querySelector('[data-agx-composer-id=' + JSON.stringify(targetId) + ']'))
      || document.querySelector('[data-testid="agent-input-box"]');
    if (!box) return null;
    const editor = box.matches('textarea, [contenteditable="true"], [role="textbox"]')
      ? box
      : box.querySelector('textarea, [contenteditable="true"], [role="textbox"]');
    return editor || null;
  })()`;
}

function buildComposerFocusExpr(composerId = '') {
  return `(() => {
    const editor = ${buildComposerLookupExpr(composerId)};
    if (!editor) return null;
    editor.focus();
    return editor.tagName;
  })()`;
}

function buildComposerReadExpr(composerId = '') {
  return `(() => {
    const editor = ${buildComposerLookupExpr(composerId)};
    if (!editor) return '';
    return editor.tagName === 'TEXTAREA' ? (editor.value || '') : (editor.innerText || '');
  })()`;
}

function normalizeComposerText(value) {
  return String(value || '')
    .replace(/\r/g, '')
    .replace(/[\u00a0 \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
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

async function writeComposerText(session, text, composerId = '', options = {}) {
  const lookupExpr = buildComposerLookupExpr(composerId);
  const preferLexical = options.preferLexical !== false;

  if (preferLexical) {
    // 优先走 Lexical 运行时原子更新：不依赖窗口焦点或键鼠时序，完整清空旧节点并写入多行文本
    const lexRes = (await session.send('Runtime.evaluate', {
      expression: `(() => {
        const editor = ${lookupExpr};
        if (!editor) return { ok: false, reason: 'not-found' };
        if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
          return { ok: false, reason: 'native-input' };
        }
        const lex = editor.__lexicalEditor;
        if (!lex || typeof lex.update !== 'function') {
          return { ok: false, reason: 'no-lexical' };
        }
        let innerErr = '';
        try {
          lex.update(() => {
            const state = lex._pendingEditorState || lex.getEditorState?.();
            const root = state?._nodeMap?.get?.('root');
            if (!root || typeof root.clear !== 'function') {
              innerErr = 'no-root';
              return;
            }
            const writableRoot = root.clear();
            const sel = writableRoot.select(0, 0);
            if (!sel || typeof sel.insertRawText !== 'function') {
              innerErr = 'no-insertRawText';
              return;
            }
            sel.insertRawText(${JSON.stringify(text)});
          }, { discrete: true });
          if (innerErr) return { ok: false, reason: innerErr };
          if (document.hasFocus() && !document.querySelector('[role="dialog"]')) {
            try { editor.focus(); } catch {}
          }
          return { ok: true };
        } catch (err) {
          return { ok: false, reason: err?.message || String(err) };
        }
      })()`,
      returnByValue: true
    }).catch((err) => ({ result: { value: { ok: false, reason: err?.message || String(err) } } })))?.result?.value;

    if (lexRes?.ok) return null;
    if (lexRes?.reason === 'not-found') return 'composer not found';
    if (lexRes?.reason && lexRes.reason !== 'no-lexical' && lexRes.reason !== 'native-input') {
      logLine(`enhance: lexical direct write failed (${lexRes.reason}), fallback to CDP input`);
    }
  }

  const tag = (await session.send('Runtime.evaluate', { expression: buildComposerFocusExpr(composerId), returnByValue: true }).catch(() => null))?.result?.value;
  if (!tag) return 'composer not found';

  if (tag === 'TEXTAREA' || tag === 'INPUT') {
    await session.send('Runtime.evaluate', {
      expression: `(() => {
        const editor = ${lookupExpr};
        if (!editor) return false;
        const proto = editor.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(editor, ${JSON.stringify(text)});
        else editor.value = ${JSON.stringify(text)};
        editor.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`,
      returnByValue: true
    }).catch((err) => logLine(`enhance: native input write failed: ${err?.message || err}`));
    return null;
  }

  // CDP 原生输入兜底通道：先让 Lexical 在原生点击中重建焦点/选区
  const logCdpErr = (step) => (err) => logLine(`enhance: CDP ${step} failed: ${err?.message || err}`);
  const rect = (await session.send('Runtime.evaluate', {
    expression: `(() => { const editor = ${lookupExpr}; if (!editor) return null; const r = editor.getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + Math.min(r.height / 2, 20) }); })()`,
    returnByValue: true
  }).catch(() => null))?.result?.value;
  if (rect) {
    const point = JSON.parse(rect);
    await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1, buttons: 1 }).catch(logCdpErr('mousePressed'));
    await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1, buttons: 0 }).catch(logCdpErr('mouseReleased'));
    await new Promise((resolve) => setTimeout(resolve, 180));
  }

  const modifier = process.platform === 'darwin' ? 4 : 2;
  await session.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: modifier, commands: ['selectAll'] }).catch(logCdpErr('selectAll keyDown'));
  await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: modifier }).catch(logCdpErr('selectAll keyUp'));
  // macOS Electron Lexical 在 SELECT_ALL_COMMAND 后会把 isInsertTextAfterHandledSelectionCommand 置 true 并用 setTimeout(0) 清除；
  // 必须跨过该宏任务再发 Input.insertText，否则 beforeinput 会把整段文本直接 preventDefault 吞掉
  await new Promise((resolve) => setTimeout(resolve, 60));
  await session.send('Input.insertText', { text }).catch(logCdpErr('insertText'));
  await new Promise((resolve) => setTimeout(resolve, 40));
  return null;
}

async function applyComposerText(session, payload, options = {}) {
  const notifyResult = options.notifyComposerResult !== false;
  let text = '';
  let composerId = '';
  try {
    const parsed = JSON.parse(String(payload || ''));
    text = String(parsed.text ?? '');
    composerId = String(parsed.composerId || '').trim();
  } catch {
    text = '';
    composerId = '';
  }
  const reply = async (ok) => {
    if (!notifyResult) return;
    await session.send('Runtime.evaluate', {
      expression: `window.__antigravityXComposerTextResult?.(${ok ? 'true' : 'false'}, ${JSON.stringify(composerId)})`,
      returnByValue: true
    }).catch(() => {});
  };
  if (!text) {
    logLine('enhance: empty text');
    await reply(false);
    return false;
  }
  if (!claimComposerRequest(`${composerId}:${text}`)) {
    logLine('enhance: duplicate request from another sidecar instance, skipped');
    return true;
  }

  const expected = normalizeComposerText(text);
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const error = await writeComposerText(session, text, composerId, { preferLexical: attempt === 1 });
    if (error) {
      logLine(`enhance: ${error}`);
      break;
    }
    const actual = normalizeComposerText((await session.send('Runtime.evaluate', { expression: buildComposerReadExpr(composerId), returnByValue: true }).catch(() => null))?.result?.value || '');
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
  const composerId = String(req?.composerId || '').trim();
  if (!requestId || !text) {
    await session.pushEnhanceResult({ ok: false, requestId, composerId, reason: 'model' });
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
    logLine(`enhance: model=${chosen.id}, proj=${projectCtx.length}c, conv=${convCtx.length}c, box=${composerId || 'default'}`);

    const data = await callLanguageServer('GetModelResponse', {
      prompt: fullPrompt,
      model: chosen.model,
      systemPrompt: ENHANCE_SYSTEM_PROMPT
    }, 35000);
    const enhanced = cleanEnhancedOutput(data?.response);
    if (!enhanced) {
      logLine(`enhance: empty model response from ${chosen.id}`);
      await session.pushEnhanceResult({ ok: false, requestId, composerId, reason: 'model' });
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
      expression: buildComposerReadExpr(composerId),
      returnByValue: true
    }).catch(() => null))?.result?.value;
    if (typeof liveComposer === 'string' && normalizeComposerText(liveComposer) !== normalizeComposerText(text)) {
      logLine(`enhance: composer edited while loading (${requestId}), skip overwrite`);
      await session.pushEnhanceResult({ ok: false, requestId, composerId, reason: 'stale' });
      return;
    }

    const wrote = await applyComposerText(session, JSON.stringify({ text: enhanced, composerId }), { notifyComposerResult: false });
    if (!wrote) {
      await session.pushEnhanceResult({ ok: false, requestId, composerId, reason: 'composer' });
      return;
    }
    await session.pushEnhanceResult({ ok: true, requestId, composerId, original: text, enhanced, modelId: chosen.id });
  } catch (err) {
    logLine(`enhance model failed: ${err?.message || err}`);
    await session.pushEnhanceResult({ ok: false, requestId, composerId, reason: 'model' });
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
  if (patch && typeof patch === 'object') {
    if ('customOpenApps' in patch) {
      patch = { ...patch, customOpenApps: normalizeCustomOpenApps(patch.customOpenApps) };
    }
    if ('pendingPresetNotes' in patch) {
      patch = { ...patch, pendingPresetNotes: normalizePendingPresetNotes(patch.pendingPresetNotes) };
    }
    if ('pendingTasks' in patch) {
      patch = { ...patch, pendingTasks: normalizePendingTasks(patch.pendingTasks) };
    }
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

// --- 右键扩展增强：本机应用扫描、路径/URL 校验与外部打开 ---
const LOCAL_APP_CACHE_MS = 60_000;
let localAppsCache = { at: 0, platform: process.platform, apps: [] };
let lastLocalAppsSig = '';
const discoveredAppsById = new Map();

const MAC_APP_SPECS = [
  // 开发软件与编辑器
  { id: 'vscode', name: 'VS Code', bundles: ['Visual Studio Code.app'], cliRel: ['Contents/Resources/app/bin/code'], cliStyle: 'goto', category: 'ide', iconKey: 'vscode', tags: ['code', 'web', 'general'] },
  { id: 'vscode-insiders', name: 'VS Code Insiders', bundles: ['Visual Studio Code - Insiders.app'], cliRel: ['Contents/Resources/app/bin/code-insiders'], cliStyle: 'goto', category: 'ide', iconKey: 'vscode', tags: ['code', 'web', 'general'] },
  { id: 'vscodium', name: 'VSCodium', bundles: ['VSCodium.app'], cliRel: ['Contents/Resources/app/bin/codium'], cliStyle: 'goto', category: 'ide', iconKey: 'vscode', tags: ['code', 'web', 'general'] },
  { id: 'cursor', name: 'Cursor', bundles: ['Cursor.app'], cliRel: ['Contents/Resources/app/bin/cursor'], cliStyle: 'goto', category: 'ide', iconKey: 'cursor', tags: ['code', 'web', 'general'] },
  { id: 'windsurf', name: 'Windsurf', bundles: ['Windsurf.app'], cliRel: ['Contents/Resources/app/bin/windsurf'], cliStyle: 'goto', category: 'ide', iconKey: 'windsurf', tags: ['code', 'web', 'general'] },
  { id: 'trae', name: 'Trae', bundles: ['Trae.app'], cliRel: ['Contents/Resources/app/bin/trae'], cliStyle: 'goto', category: 'ide', iconKey: 'trae', tags: ['code', 'web', 'general'] },
  { id: 'zed', name: 'Zed', bundles: ['Zed.app'], cliRel: ['Contents/MacOS/cli'], cliStyle: 'colon', category: 'ide', iconKey: 'zed', tags: ['code', 'web', 'rust', 'general'] },
  { id: 'xcode', name: 'Xcode', bundles: ['Xcode.app'], cliAbs: ['/usr/bin/xed'], cliRel: ['Contents/Developer/usr/bin/xed'], cliStyle: 'line', category: 'ide', iconKey: 'xcode', tags: ['apple', 'swift', 'objc', 'c', 'code'] },
  { id: 'android-studio', name: 'Android Studio', bundles: ['Android Studio.app', 'Android Studio Preview.app'], cliRel: ['Contents/MacOS/studio'], cliStyle: 'jetbrains', category: 'ide', iconKey: 'android-studio', tags: ['android', 'kotlin', 'java', 'gradle', 'code'] },
  { id: 'deveco-studio', name: 'DevEco Studio', bundles: ['DevEco-Studio.app', 'DevEco Studio.app'], cliRel: ['Contents/MacOS/devecostudio'], cliStyle: 'jetbrains', category: 'ide', iconKey: 'deveco', tags: ['harmony', 'ets', 'arkts', 'code'] },
  { id: 'webstorm', name: 'WebStorm', bundles: ['WebStorm.app'], cliRel: ['Contents/MacOS/webstorm'], cliStyle: 'jetbrains', category: 'ide', iconKey: 'jetbrains', tags: ['web', 'js', 'ts', 'code'] },
  { id: 'idea', name: 'IntelliJ IDEA', bundles: ['IntelliJ IDEA.app', 'IntelliJ IDEA Ultimate.app', 'IntelliJ IDEA CE.app'], cliRel: ['Contents/MacOS/idea'], cliStyle: 'jetbrains', category: 'ide', iconKey: 'jetbrains', tags: ['java', 'kotlin', 'android', 'code'] },
  { id: 'pycharm', name: 'PyCharm', bundles: ['PyCharm.app', 'PyCharm CE.app'], cliRel: ['Contents/MacOS/pycharm'], cliStyle: 'jetbrains', category: 'ide', iconKey: 'jetbrains', tags: ['python', 'code'] },
  { id: 'goland', name: 'GoLand', bundles: ['GoLand.app'], cliRel: ['Contents/MacOS/goland'], cliStyle: 'jetbrains', category: 'ide', iconKey: 'jetbrains', tags: ['go', 'code'] },
  { id: 'rustrover', name: 'RustRover', bundles: ['RustRover.app'], cliRel: ['Contents/MacOS/rustrover'], cliStyle: 'jetbrains', category: 'ide', iconKey: 'jetbrains', tags: ['rust', 'code'] },
  { id: 'clion', name: 'CLion', bundles: ['CLion.app'], cliRel: ['Contents/MacOS/clion'], cliStyle: 'jetbrains', category: 'ide', iconKey: 'jetbrains', tags: ['c', 'cpp', 'code'] },
  { id: 'phpstorm', name: 'PhpStorm', bundles: ['PhpStorm.app'], cliRel: ['Contents/MacOS/phpstorm'], cliStyle: 'jetbrains', category: 'ide', iconKey: 'jetbrains', tags: ['php', 'web', 'code'] },
  { id: 'rider', name: 'Rider', bundles: ['Rider.app'], cliRel: ['Contents/MacOS/rider'], cliStyle: 'jetbrains', category: 'ide', iconKey: 'jetbrains', tags: ['dotnet', 'csharp', 'code'] },
  { id: 'fleet', name: 'Fleet', bundles: ['Fleet.app'], category: 'ide', iconKey: 'jetbrains', tags: ['code', 'general'] },
  { id: 'sublime', name: 'Sublime Text', bundles: ['Sublime Text.app'], cliRel: ['Contents/SharedSupport/bin/subl'], cliStyle: 'colon', category: 'ide', iconKey: 'sublime', tags: ['code', 'text', 'general'] },
  { id: 'nova', name: 'Nova', bundles: ['Nova.app'], cliRel: ['Contents/SharedSupport/nova'], cliAbs: ['/usr/local/bin/nova'], cliStyle: 'colon', category: 'ide', iconKey: 'editor', tags: ['web', 'code'] },
  { id: 'coteditor', name: 'CotEditor', bundles: ['CotEditor.app'], cliRel: ['Contents/SharedSupport/bin/cot'], cliAbs: ['/usr/local/bin/cot'], cliStyle: 'line', category: 'ide', iconKey: 'editor', tags: ['text', 'code'] },
  { id: 'bbedit', name: 'BBEdit', bundles: ['BBEdit.app'], cliRel: ['Contents/Helpers/bbedit_tool'], cliAbs: ['/usr/local/bin/bbedit'], cliStyle: 'plus', category: 'ide', iconKey: 'editor', tags: ['text', 'code'] },
  { id: 'typora', name: 'Typora', bundles: ['Typora.app'], category: 'ide', iconKey: 'markdown', tags: ['markdown'] },
  { id: 'obsidian', name: 'Obsidian', bundles: ['Obsidian.app'], category: 'ide', iconKey: 'obsidian', tags: ['markdown'] },
  { id: 'textedit', name: 'TextEdit', bundles: ['TextEdit.app'], category: 'ide', iconKey: 'textedit', tags: ['text', 'fallback'] },
  // 浏览器
  { id: 'safari', name: 'Safari', bundles: ['Safari.app'], category: 'browser', iconKey: 'safari', tags: ['browser'] },
  { id: 'chrome', name: 'Google Chrome', bundles: ['Google Chrome.app'], category: 'browser', iconKey: 'chrome', tags: ['browser'] },
  { id: 'edge', name: 'Microsoft Edge', bundles: ['Microsoft Edge.app'], category: 'browser', iconKey: 'edge', tags: ['browser'] },
  { id: 'arc', name: 'Arc', bundles: ['Arc.app'], category: 'browser', iconKey: 'arc', tags: ['browser'] },
  { id: 'firefox', name: 'Firefox', bundles: ['Firefox.app', 'Firefox Developer Edition.app'], category: 'browser', iconKey: 'firefox', tags: ['browser'] },
  { id: 'brave', name: 'Brave', bundles: ['Brave Browser.app'], category: 'browser', iconKey: 'browser', tags: ['browser'] },
  { id: 'dia', name: 'Dia', bundles: ['Dia.app'], category: 'browser', iconKey: 'browser', tags: ['browser'] },
  { id: 'zen', name: 'Zen Browser', bundles: ['Zen Browser.app', 'Zen.app'], category: 'browser', iconKey: 'browser', tags: ['browser'] },
  { id: 'vivaldi', name: 'Vivaldi', bundles: ['Vivaldi.app'], category: 'browser', iconKey: 'browser', tags: ['browser'] },
  { id: 'opera', name: 'Opera', bundles: ['Opera.app'], category: 'browser', iconKey: 'browser', tags: ['browser'] },
  { id: 'orion', name: 'Orion', bundles: ['Orion.app'], category: 'browser', iconKey: 'browser', tags: ['browser'] },
  { id: 'chromium', name: 'Chromium', bundles: ['Chromium.app'], category: 'browser', iconKey: 'chrome', tags: ['browser'] },
  // 终端
  { id: 'ghostty', name: 'Ghostty', bundles: ['Ghostty.app'], category: 'terminal', iconKey: 'terminal', tags: ['terminal'] },
  { id: 'warp', name: 'Warp', bundles: ['Warp.app'], category: 'terminal', iconKey: 'terminal', tags: ['terminal'] },
  { id: 'iterm', name: 'iTerm', bundles: ['iTerm.app'], category: 'terminal', iconKey: 'terminal', tags: ['terminal'] },
  { id: 'wezterm', name: 'WezTerm', bundles: ['WezTerm.app'], category: 'terminal', iconKey: 'terminal', tags: ['terminal'] },
  { id: 'kitty', name: 'kitty', bundles: ['kitty.app'], category: 'terminal', iconKey: 'terminal', tags: ['terminal'] },
  { id: 'alacritty', name: 'Alacritty', bundles: ['Alacritty.app'], category: 'terminal', iconKey: 'terminal', tags: ['terminal'] },
  { id: 'terminal', name: 'Terminal', bundles: ['Terminal.app'], category: 'terminal', iconKey: 'terminal', tags: ['terminal'] },
  // 预览 / 办公 / 媒体
  { id: 'preview', name: 'Preview', bundles: ['Preview.app'], category: 'viewer', iconKey: 'preview', tags: ['image', 'pdf'] },
  { id: 'wps', name: 'WPS Office', bundles: ['wpsoffice.app', 'WPS Office.app'], category: 'office', iconKey: 'office', tags: ['office', 'word', 'excel', 'ppt', 'pdf'] },
  { id: 'ms-word', name: 'Microsoft Word', bundles: ['Microsoft Word.app'], category: 'office', iconKey: 'word', tags: ['word'] },
  { id: 'ms-excel', name: 'Microsoft Excel', bundles: ['Microsoft Excel.app'], category: 'office', iconKey: 'excel', tags: ['excel'] },
  { id: 'ms-ppt', name: 'Microsoft PowerPoint', bundles: ['Microsoft PowerPoint.app'], category: 'office', iconKey: 'ppt', tags: ['ppt'] },
  { id: 'pages', name: 'Pages', bundles: ['Pages.app'], category: 'office', iconKey: 'word', tags: ['word'] },
  { id: 'numbers', name: 'Numbers', bundles: ['Numbers.app'], category: 'office', iconKey: 'excel', tags: ['excel'] },
  { id: 'keynote', name: 'Keynote', bundles: ['Keynote.app'], category: 'office', iconKey: 'ppt', tags: ['ppt'] },
  { id: 'iina', name: 'IINA', bundles: ['IINA.app'], category: 'media', iconKey: 'media', tags: ['media'] },
  { id: 'vlc', name: 'VLC', bundles: ['VLC.app'], category: 'media', iconKey: 'media', tags: ['media'] },
  { id: 'quicktime', name: 'QuickTime Player', bundles: ['QuickTime Player.app'], category: 'media', iconKey: 'media', tags: ['media'] }
];

function collectMacBundlePaths() {
  const home = homedir();
  const roots = [
    '/Applications',
    join(home, 'Applications'),
    '/System/Applications',
    '/System/Cryptexes/App/System/Applications',
    '/System/Applications/Utilities',
    join(home, 'Applications', 'JetBrains Toolbox')
  ];
  const found = new Map();
  const recordBundle = (name, fullPath) => {
    const key = name.toLowerCase();
    // 跳过当前宿主 Antigravity.app 以及尚未安装完成的临时包
    if (key === 'antigravity.app' || found.has(key)) return;
    if (existsSync(fullPath)) found.set(key, fullPath);
  };
  const scanDir = (dir, allowNestedDirs) => {
    if (!dir || !existsSync(dir)) return;
    for (const ent of safeReaddir(dir)) {
      if (!ent.name || ent.name.startsWith('.')) continue;
      const fullPath = join(dir, ent.name);
      if (ent.name.endsWith('.app')) {
        if (ent.isDirectory() || ent.isSymbolicLink()) recordBundle(ent.name, fullPath);
      } else if (allowNestedDirs && ent.isDirectory()) {
        scanDir(fullPath, false);
      }
    }
  };
  for (const root of roots) scanDir(root, true);
  return found;
}

function scanMacBundles() {
  const found = collectMacBundlePaths();

  const apps = [];
  for (const spec of MAC_APP_SPECS) {
    let matchedPath = '';
    for (const bundleName of spec.bundles) {
      const hit = found.get(bundleName.toLowerCase());
      if (hit) {
        matchedPath = hit;
        break;
      }
    }
    if (!matchedPath) continue;
    let cliBin = '';
    const cliCandidates = [
      ...(Array.isArray(spec.cliRel) ? spec.cliRel.map(rel => join(matchedPath, rel)) : []),
      ...(Array.isArray(spec.cliAbs) ? spec.cliAbs : [])
    ];
    for (const cand of cliCandidates) {
      if (existsSync(cand)) {
        cliBin = cand;
        break;
      }
    }
    apps.push({
      id: spec.id,
      name: spec.name,
      category: spec.category,
      iconKey: spec.iconKey,
      tags: spec.tags,
      path: matchedPath,
      cliBin,
      cliStyle: spec.cliStyle || ''
    });
  }
  return apps;
}

function inferSuggestedTargetByPath(appPath) {
  const name = inferCustomAppName(appPath).toLowerCase();
  if (/(safari|chrome|edge|firefox|arc|brave|opera|vivaldi|orion|zen|dia|chromium)/i.test(name)) {
    return 'all';
  }
  return 'file';
}

function scanAllInstalledApps() {
  if (process.platform === 'darwin') {
    const found = collectMacBundlePaths();
    const specByBundle = new Map();
    for (const spec of MAC_APP_SPECS) {
      for (const b of spec.bundles) specByBundle.set(b.toLowerCase(), spec);
    }
    const list = [];
    for (const [lowerBundle, fullPath] of found.entries()) {
      const spec = specByBundle.get(lowerBundle);
      const name = spec?.name || inferCustomAppName(fullPath);
      const suggestedTarget = spec?.category === 'browser' ? 'all' : 'file';
      const iconKey = spec?.iconKey || 'custom';
      list.push({ name, path: fullPath, suggestedTarget, iconKey });
    }
    list.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    return list;
  }
  const base = process.platform === 'win32' ? scanWinApps() : scanLinuxApps();
  const list = base.map(a => ({
    name: a.name,
    path: a.path,
    suggestedTarget: a.category === 'browser' ? 'all' : 'file',
    iconKey: a.iconKey || 'custom'
  }));
  if (process.platform === 'win32') {
    const seen = new Set(list.map(x => x.path.toLowerCase()));
    const dirs = [
      join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Programs'),
      process.env.ProgramFiles || 'C:\\Program Files'
    ];
    for (const root of dirs) {
      for (const ent of safeReaddir(root)) {
        if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
        const sub = join(root, ent.name);
        for (const f of safeReaddir(sub)) {
          if (!f.isFile() || !/\.exe$/i.test(f.name) || /unins|update|crash|helper|setup|install/i.test(f.name)) continue;
          const full = join(sub, f.name);
          if (!seen.has(full.toLowerCase())) {
            seen.add(full.toLowerCase());
            list.push({ name: inferCustomAppName(full), path: full, suggestedTarget: inferSuggestedTargetByPath(full), iconKey: 'custom' });
          }
        }
      }
    }
  }
  list.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  return list;
}

let pickingCustomApp = false;
function pickCustomAppNative() {
  if (pickingCustomApp) return Promise.resolve({ ok: true, cancelled: true });
  pickingCustomApp = true;
  return new Promise((resolve) => {
    const done = (res) => {
      pickingCustomApp = false;
      resolve(res);
    };
    if (process.platform === 'darwin') {
      const script = [
        'set picked to choose file of type {"com.apple.application-bundle", "public.unix-executable"} with prompt "选择要添加的软件 / Choose an application" default location (POSIX file "/Applications")',
        'return POSIX path of picked'
      ].join('\n');
      execFile('osascript', ['-e', script], { timeout: 120_000 }, (err, stdout, stderr) => {
        if (err) {
          const msg = String(stderr || err.message || '');
          if (/user canceled|-128/i.test(msg)) {
            done({ ok: true, cancelled: true });
          } else {
            logLine(`pickCustomApp osascript failed: ${msg}`);
            done({ ok: false, reason: 'pick-failed' });
          }
          return;
        }
        const chosen = String(stdout || '').trim().replace(/\/+$/, '');
        if (!chosen || !existsSync(chosen)) {
          done({ ok: true, cancelled: true });
          return;
        }
        done({
          ok: true,
          path: chosen,
          name: inferCustomAppName(chosen),
          suggestedTarget: inferSuggestedTargetByPath(chosen)
        });
      });
      return;
    }
    if (process.platform === 'win32') {
      const ps = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '$dlg = New-Object System.Windows.Forms.OpenFileDialog',
        '$dlg.Title = "选择要添加的软件 / Choose an application"',
        '$dlg.Filter = "Applications (*.exe;*.bat;*.cmd)|*.exe;*.bat;*.cmd|All files (*.*)|*.*"',
        '$dlg.DereferenceLinks = $true',
        'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.FileName }'
      ].join('; ');
      execFile('powershell', ['-NoProfile', '-STA', '-Command', ps], { timeout: 120_000, windowsHide: true }, (err, stdout) => {
        if (err) {
          done({ ok: false, reason: 'pick-failed' });
          return;
        }
        const chosen = String(stdout || '').trim();
        if (!chosen || !existsSync(chosen)) {
          done({ ok: true, cancelled: true });
          return;
        }
        done({
          ok: true,
          path: chosen,
          name: inferCustomAppName(chosen),
          suggestedTarget: inferSuggestedTargetByPath(chosen)
        });
      });
      return;
    }
    execFile('zenity', ['--file-selection', '--title=Choose Application'], { timeout: 120_000 }, (err, stdout) => {
      if (err) {
        done(err.code === 1 ? { ok: true, cancelled: true } : { ok: false, reason: 'pick-failed' });
        return;
      }
      const chosen = String(stdout || '').trim();
      if (!chosen || !existsSync(chosen)) {
        done({ ok: true, cancelled: true });
        return;
      }
      done({
        ok: true,
        path: chosen,
        name: inferCustomAppName(chosen),
        suggestedTarget: inferSuggestedTargetByPath(chosen)
      });
    });
  });
}

function scanWinApps() {
  const localApp = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const specs = [
    { id: 'vscode', name: 'VS Code', cliStyle: 'goto', category: 'ide', iconKey: 'vscode', tags: ['code', 'web', 'general'], paths: [join(localApp, 'Programs', 'Microsoft VS Code', 'Code.exe'), join(pf, 'Microsoft VS Code', 'Code.exe')] },
    { id: 'vscode-insiders', name: 'VS Code Insiders', cliStyle: 'goto', category: 'ide', iconKey: 'vscode', tags: ['code', 'web', 'general'], paths: [join(localApp, 'Programs', 'Microsoft VS Code Insiders', 'Code - Insiders.exe'), join(pf, 'Microsoft VS Code Insiders', 'Code - Insiders.exe')] },
    { id: 'vscodium', name: 'VSCodium', cliStyle: 'goto', category: 'ide', iconKey: 'vscode', tags: ['code', 'web', 'general'], paths: [join(localApp, 'Programs', 'VSCodium', 'VSCodium.exe'), join(pf, 'VSCodium', 'VSCodium.exe')] },
    { id: 'cursor', name: 'Cursor', cliStyle: 'goto', category: 'ide', iconKey: 'cursor', tags: ['code', 'web', 'general'], paths: [join(localApp, 'Programs', 'cursor', 'Cursor.exe')] },
    { id: 'windsurf', name: 'Windsurf', cliStyle: 'goto', category: 'ide', iconKey: 'windsurf', tags: ['code', 'web', 'general'], paths: [join(localApp, 'Programs', 'Windsurf', 'Windsurf.exe')] },
    { id: 'trae', name: 'Trae', cliStyle: 'goto', category: 'ide', iconKey: 'trae', tags: ['code', 'web', 'general'], paths: [join(localApp, 'Programs', 'Trae', 'Trae.exe')] },
    { id: 'zed', name: 'Zed', cliStyle: 'colon', category: 'ide', iconKey: 'zed', tags: ['code', 'web', 'rust', 'general'], paths: [join(localApp, 'Programs', 'Zed', 'Zed.exe'), join(localApp, 'Zed', 'Zed.exe'), join(pf, 'Zed', 'Zed.exe')] },
    { id: 'android-studio', name: 'Android Studio', cliStyle: 'jetbrains', category: 'ide', iconKey: 'android-studio', tags: ['android', 'kotlin', 'java', 'code'], paths: [join(pf, 'Android', 'Android Studio', 'bin', 'studio64.exe'), join(pf, 'Android', 'Android Studio', 'bin', 'studio.exe')] },
    { id: 'deveco-studio', name: 'DevEco Studio', cliStyle: 'jetbrains', category: 'ide', iconKey: 'deveco', tags: ['harmony', 'ets', 'arkts', 'code'], paths: [join(pf, 'Huawei', 'DevEco Studio', 'bin', 'devecostudio64.exe')] },
    { id: 'sublime', name: 'Sublime Text', cliStyle: 'colon', category: 'ide', iconKey: 'sublime', tags: ['code', 'text', 'general'], paths: [join(pf, 'Sublime Text', 'sublime_text.exe'), join(pf, 'Sublime Text 3', 'sublime_text.exe')] },
    { id: 'notepadpp', name: 'Notepad++', cliStyle: 'npp', category: 'ide', iconKey: 'editor', tags: ['text', 'code', 'fallback'], paths: [join(pf, 'Notepad++', 'notepad++.exe'), join(pf86, 'Notepad++', 'notepad++.exe')] },
    { id: 'edge', name: 'Microsoft Edge', category: 'browser', iconKey: 'edge', tags: ['browser'], paths: [join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe')] },
    { id: 'chrome', name: 'Google Chrome', category: 'browser', iconKey: 'chrome', tags: ['browser'], paths: [join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'), join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'), join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe')] },
    { id: 'firefox', name: 'Firefox', category: 'browser', iconKey: 'firefox', tags: ['browser'], paths: [join(pf, 'Mozilla Firefox', 'firefox.exe'), join(pf86, 'Mozilla Firefox', 'firefox.exe')] },
    { id: 'brave', name: 'Brave', category: 'browser', iconKey: 'browser', tags: ['browser'], paths: [join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'), join(localApp, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')] },
    { id: 'arc', name: 'Arc', category: 'browser', iconKey: 'arc', tags: ['browser'], paths: [join(localApp, 'Microsoft', 'WindowsApps', 'Arc.exe')] },
    { id: 'opera', name: 'Opera', category: 'browser', iconKey: 'browser', tags: ['browser'], paths: [join(localApp, 'Programs', 'Opera', 'opera.exe')] },
    { id: 'wt', name: 'Windows Terminal', category: 'terminal', iconKey: 'terminal', tags: ['terminal'], paths: [join(localApp, 'Microsoft', 'WindowsApps', 'wt.exe')] }
  ];
  const apps = [];
  for (const spec of specs) {
    const hit = spec.paths.find(p => existsSync(p));
    if (hit) apps.push({ id: spec.id, name: spec.name, category: spec.category, iconKey: spec.iconKey, tags: spec.tags, path: hit, cliBin: '', cliStyle: spec.cliStyle || '' });
  }
  return apps;
}

function scanLinuxApps() {
  const dirs = ['/usr/bin', '/usr/local/bin', join(homedir(), '.local', 'bin'), '/snap/bin'];
  const specs = [
    { id: 'vscode', name: 'VS Code', bins: ['code'], cliStyle: 'goto', category: 'ide', iconKey: 'vscode', tags: ['code', 'web', 'general'] },
    { id: 'vscode-insiders', name: 'VS Code Insiders', bins: ['code-insiders'], cliStyle: 'goto', category: 'ide', iconKey: 'vscode', tags: ['code', 'web', 'general'] },
    { id: 'vscodium', name: 'VSCodium', bins: ['codium'], cliStyle: 'goto', category: 'ide', iconKey: 'vscode', tags: ['code', 'web', 'general'] },
    { id: 'cursor', name: 'Cursor', bins: ['cursor'], cliStyle: 'goto', category: 'ide', iconKey: 'cursor', tags: ['code', 'web', 'general'] },
    { id: 'windsurf', name: 'Windsurf', bins: ['windsurf'], cliStyle: 'goto', category: 'ide', iconKey: 'windsurf', tags: ['code', 'web', 'general'] },
    { id: 'trae', name: 'Trae', bins: ['trae'], cliStyle: 'goto', category: 'ide', iconKey: 'trae', tags: ['code', 'web', 'general'] },
    { id: 'zed', name: 'Zed', bins: ['zed', 'zeditor'], cliStyle: 'colon', category: 'ide', iconKey: 'zed', tags: ['code', 'web', 'general'] },
    { id: 'sublime', name: 'Sublime Text', bins: ['subl'], cliStyle: 'colon', category: 'ide', iconKey: 'sublime', tags: ['code', 'text', 'general'] },
    { id: 'android-studio', name: 'Android Studio', bins: ['studio', 'studio.sh', 'android-studio'], cliStyle: 'line', category: 'ide', iconKey: 'android-studio', tags: ['android', 'kotlin', 'java', 'code'] },
    { id: 'idea', name: 'IntelliJ IDEA', bins: ['idea', 'idea.sh', 'intellij-idea-ultimate', 'intellij-idea-community'], cliStyle: 'line', category: 'ide', iconKey: 'jetbrains', tags: ['java', 'kotlin', 'android', 'code'] },
    { id: 'webstorm', name: 'WebStorm', bins: ['webstorm', 'webstorm.sh'], cliStyle: 'line', category: 'ide', iconKey: 'jetbrains', tags: ['web', 'js', 'ts', 'code'] },
    { id: 'pycharm', name: 'PyCharm', bins: ['pycharm', 'pycharm.sh', 'pycharm-community'], cliStyle: 'line', category: 'ide', iconKey: 'jetbrains', tags: ['python', 'code'] },
    { id: 'goland', name: 'GoLand', bins: ['goland', 'goland.sh'], cliStyle: 'line', category: 'ide', iconKey: 'jetbrains', tags: ['go', 'code'] },
    { id: 'clion', name: 'CLion', bins: ['clion', 'clion.sh'], cliStyle: 'line', category: 'ide', iconKey: 'jetbrains', tags: ['c', 'cpp', 'code'] },
    { id: 'rustrover', name: 'RustRover', bins: ['rustrover', 'rustrover.sh'], cliStyle: 'line', category: 'ide', iconKey: 'jetbrains', tags: ['rust', 'code'] },
    { id: 'phpstorm', name: 'PhpStorm', bins: ['phpstorm', 'phpstorm.sh'], cliStyle: 'line', category: 'ide', iconKey: 'jetbrains', tags: ['php', 'web', 'code'] },
    { id: 'rider', name: 'Rider', bins: ['rider', 'rider.sh'], cliStyle: 'line', category: 'ide', iconKey: 'jetbrains', tags: ['dotnet', 'csharp', 'code'] },
    { id: 'kate', name: 'Kate', bins: ['kate'], cliStyle: 'line', category: 'ide', iconKey: 'editor', tags: ['code', 'text', 'general'] },
    { id: 'geany', name: 'Geany', bins: ['geany'], cliStyle: 'line', category: 'ide', iconKey: 'editor', tags: ['code', 'text', 'general'] },
    { id: 'chrome', name: 'Google Chrome', bins: ['google-chrome', 'google-chrome-stable'], category: 'browser', iconKey: 'chrome', tags: ['browser'] },
    { id: 'chromium', name: 'Chromium', bins: ['chromium', 'chromium-browser'], category: 'browser', iconKey: 'chrome', tags: ['browser'] },
    { id: 'firefox', name: 'Firefox', bins: ['firefox'], category: 'browser', iconKey: 'firefox', tags: ['browser'] },
    { id: 'edge', name: 'Microsoft Edge', bins: ['microsoft-edge', 'microsoft-edge-stable'], category: 'browser', iconKey: 'edge', tags: ['browser'] }
  ];
  const apps = [];
  for (const spec of specs) {
    let hit = '';
    for (const bin of spec.bins) {
      for (const dir of dirs) {
        const cand = join(dir, bin);
        if (existsSync(cand)) { hit = cand; break; }
      }
      if (hit) break;
    }
    if (hit) apps.push({ id: spec.id, name: spec.name, category: spec.category, iconKey: spec.iconKey, tags: spec.tags, path: hit, cliBin: '', cliStyle: spec.cliStyle || '' });
  }
  return apps;
}

function discoverLocalApps(force = false) {
  const now = Date.now();
  if (!force && localAppsCache.at && now - localAppsCache.at < LOCAL_APP_CACHE_MS) {
    return localAppsCache;
  }
  let apps = [];
  try {
    if (process.platform === 'darwin') apps = scanMacBundles();
    else if (process.platform === 'win32') apps = scanWinApps();
    else apps = scanLinuxApps();
  } catch (err) {
    logLine(`discoverLocalApps failed: ${err?.message || err}`);
    apps = [];
  }
  discoveredAppsById.clear();
  for (const app of apps) discoveredAppsById.set(app.id, app);
  localAppsCache = { at: now, platform: process.platform, apps };
  return localAppsCache;
}

function getPublicLocalAppsPayload(force = false) {
  const { platform, apps } = discoverLocalApps(force);
  return {
    platform,
    apps: apps.map(({ id, name, category, iconKey, tags }) => ({ id, name, category, iconKey, tags })),
    workspaces: latestWorkspaces
  };
}

function sanitizeHttpUrl(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.href;
  } catch {}
  return '';
}

function sanitizeLocalPath(raw) {
  let str = String(raw || '').trim();
  if (!str || str.includes('\0')) return null;
  if (/^file:\/\//i.test(str)) {
    str = str.split('#')[0];
    str = safeFileUrlToPath(str);
  } else if (str.startsWith('~/')) {
    str = join(homedir(), str.slice(2));
  }
  if (!str || str.includes('\0')) return null;
  if (process.platform === 'win32') {
    // Windows 下 explorer / cmd / rundll32 均要求反斜杠路径；非盘符/UNC 根目录同步去掉尾随反斜杠
    str = normalize(str);
    if (str.length > 3 && !/^\\\\[^\\]+\\[^\\]+\\?$/.test(str)) {
      str = str.replace(/\\+$/, '');
    }
  }
  if (!existsSync(str)) return { missing: true, path: str };
  try {
    const st = statSync(str);
    return { missing: false, path: str, isDir: st.isDirectory(), ext: extname(str).toLowerCase() };
  } catch {
    return { missing: true, path: str };
  }
}

function spawnDetached(bin, args, winHide = true, extraOpts = null) {
  const opts = { detached: true, stdio: 'ignore', ...(extraOpts || {}) };
  if (process.platform === 'win32' && winHide) opts.windowsHide = true;
  const child = spawn(bin, args, opts);
  child.once('error', (err) => logLine(`context spawn error (${bin}): ${err?.message || err}`));
  child.unref?.();
}

function buildEditorArgs(cliStyle, filePath, line) {
  if (!(line > 0)) return [filePath];
  if (cliStyle === 'jetbrains' || cliStyle === 'line') return ['--line', String(line), filePath];
  if (cliStyle === 'goto') return ['-g', `${filePath}:${line}`];
  if (cliStyle === 'colon') return [`${filePath}:${line}`];
  if (cliStyle === 'npp') return [`-n${line}`, filePath];
  if (cliStyle === 'plus') return [`+${line}`, filePath];
  if (cliStyle === 'mate') return ['-l', String(line), filePath];
  if (cliStyle === 'devenv') return ['/Edit', filePath, '/Command', `Edit.GoTo ${line}`];
  return [filePath];
}

function inferEditorCli(appPath) {
  const baseName = inferCustomAppName(appPath).toLowerCase();
  const bundleBase = basename(String(appPath || '').trim().replace(/[\\/]+$/, '')).toLowerCase();
  let cliStyle = '';
  let cliRelList = [];
  let cliAbsList = [];

  if (process.platform === 'darwin' && /\.app$/i.test(appPath)) {
    const matchedSpec = MAC_APP_SPECS.find(s =>
      s.cliStyle && s.bundles.some(b => b.toLowerCase() === bundleBase)
    );
    if (matchedSpec) {
      cliStyle = matchedSpec.cliStyle;
      cliRelList = matchedSpec.cliRel || [];
      cliAbsList = matchedSpec.cliAbs || [];
    }
  }

  if (!cliStyle) {
    if (/^(?:studio(?:64)?|android\s*studio.*|devecostudio(?:64)?|deveco.*|idea(?:64)?|intellij.*|webstorm(?:64)?|pycharm(?:64)?|goland(?:64)?|rustrover(?:64)?|clion(?:64)?|phpstorm(?:64)?|rider(?:64)?)$/.test(baseName)) {
      cliStyle = 'jetbrains';
    } else if (/^(?:xcode|xed|coteditor|cot|kate|geany)$/.test(baseName)) {
      cliStyle = 'line';
    } else if (/^(?:code(?:\s*-\s*insiders)?|visual\s*studio\s*code.*|vscodium|codium|cursor|windsurf|trae|kiro|positron)$/.test(baseName)) {
      cliStyle = 'goto';
    } else if (/^(?:sublime.*|subl|zed|zeditor|nova|lapce|hx|helix)$/.test(baseName)) {
      cliStyle = 'colon';
    } else if (baseName === 'notepad++') {
      cliStyle = 'npp';
    } else if (/^(?:bbedit|vim|gvim|nvim|emacs)$/.test(baseName)) {
      cliStyle = 'plus';
    } else if (/^(?:mate|textmate)$/.test(baseName)) {
      cliStyle = 'mate';
    } else if (baseName === 'devenv') {
      cliStyle = 'devenv';
    }
  }

  let cliBin = '';
  if (cliStyle && process.platform === 'darwin') {
    if (/\.app$/i.test(appPath)) {
      if (!cliRelList.length && !cliAbsList.length) {
        if (cliStyle === 'jetbrains') {
          if (baseName.includes('deveco')) cliRelList = ['Contents/MacOS/devecostudio'];
          else if (baseName.includes('android') || baseName.includes('studio')) cliRelList = ['Contents/MacOS/studio'];
          else if (baseName.includes('webstorm')) cliRelList = ['Contents/MacOS/webstorm'];
          else if (baseName.includes('pycharm')) cliRelList = ['Contents/MacOS/pycharm'];
          else if (baseName.includes('goland')) cliRelList = ['Contents/MacOS/goland'];
          else if (baseName.includes('rustrover')) cliRelList = ['Contents/MacOS/rustrover'];
          else if (baseName.includes('clion')) cliRelList = ['Contents/MacOS/clion'];
          else if (baseName.includes('phpstorm')) cliRelList = ['Contents/MacOS/phpstorm'];
          else if (baseName.includes('rider')) cliRelList = ['Contents/MacOS/rider'];
          else if (baseName.includes('idea') || baseName.includes('intellij')) cliRelList = ['Contents/MacOS/idea'];
        } else if (cliStyle === 'line') {
          if (baseName.includes('xcode')) {
            cliRelList = ['Contents/Developer/usr/bin/xed'];
            cliAbsList = ['/usr/bin/xed'];
          } else if (baseName.includes('coteditor')) {
            cliRelList = ['Contents/SharedSupport/bin/cot'];
            cliAbsList = ['/usr/local/bin/cot'];
          }
        } else if (cliStyle === 'goto') {
          if (baseName.includes('vscodium') || baseName === 'codium') cliRelList = ['Contents/Resources/app/bin/codium'];
          else if (baseName.includes('cursor')) cliRelList = ['Contents/Resources/app/bin/cursor'];
          else if (baseName.includes('windsurf')) cliRelList = ['Contents/Resources/app/bin/windsurf'];
          else if (baseName.includes('trae')) cliRelList = ['Contents/Resources/app/bin/trae'];
          else if (baseName.includes('kiro')) cliRelList = ['Contents/Resources/app/bin/kiro'];
          else if (baseName.includes('positron')) cliRelList = ['Contents/Resources/app/bin/positron'];
          else cliRelList = ['Contents/Resources/app/bin/code', 'Contents/Resources/app/bin/code-insiders'];
        } else if (cliStyle === 'colon') {
          if (baseName.includes('zed')) cliRelList = ['Contents/MacOS/cli'];
          else if (baseName.includes('nova')) {
            cliRelList = ['Contents/SharedSupport/nova'];
            cliAbsList = ['/usr/local/bin/nova'];
          } else cliRelList = ['Contents/SharedSupport/bin/subl'];
        } else if (cliStyle === 'plus' && baseName.includes('bbedit')) {
          cliRelList = ['Contents/Helpers/bbedit_tool'];
          cliAbsList = ['/usr/local/bin/bbedit'];
        } else if (cliStyle === 'mate') {
          cliAbsList = ['/usr/local/bin/mate'];
        }
      }
      for (const cand of [...cliRelList.map(rel => join(appPath, rel)), ...cliAbsList]) {
        if (existsSync(cand)) {
          cliBin = cand;
          break;
        }
      }
    } else if (baseName === 'xcode') {
      if (existsSync('/usr/bin/xed')) cliBin = '/usr/bin/xed';
    }
  }
  return { cliBin, cliStyle };
}

function spawnFileWithEditor(appPath, cliBin, cliStyle, safeTarget, line, isDir) {
  const useLine = !isDir && line > 0 && Boolean(cliStyle);
  const args = useLine ? buildEditorArgs(cliStyle, safeTarget, line) : [safeTarget];
  if (process.platform === 'darwin') {
    if (useLine && cliBin && existsSync(cliBin)) {
      spawnDetached(cliBin, args);
    } else if (/\.app$/i.test(appPath)) {
      spawnDetached('open', ['-a', appPath, safeTarget]);
    } else {
      spawnDetached(appPath, args);
    }
    return;
  }
  const bin = (useLine && cliBin && existsSync(cliBin)) ? cliBin : appPath;
  spawnDetached(bin, args);
}

async function handleContextActionRequest(session, payload) {
  let req = {};
  try {
    req = JSON.parse(String(payload || '')) || {};
  } catch {
    return;
  }
  const requestId = String(req.requestId || '').trim();
  const action = String(req.action || '').trim();
  const appId = String(req.appId || '').trim();
  const targetType = String(req.targetType || '').trim();
  const targetRaw = String(req.target || '').trim();
  const line = Number.isFinite(Number(req.line)) && Number(req.line) > 0 ? Math.floor(Number(req.line)) : 0;
  const openDir = req.openDir === true;

  if (action === 'scanAllApps') {
    let allApps = [];
    try {
      allApps = scanAllInstalledApps();
    } catch (err) {
      logLine(`scanAllApps failed: ${err?.message || err}`);
      await session.pushAllLocalApps({ ok: false, apps: [] });
      return;
    }
    await session.pushAllLocalApps({ ok: true, apps: allApps });
    return;
  }

  if (action === 'pickCustomApp') {
    const res = await pickCustomAppNative();
    await session.pushPickAppResult({ ...res, requestId });
    return;
  }

  if (action === 'resolveAppPath') {
    let p = String(req.path || '').trim();
    if (p.startsWith('~/')) p = join(homedir(), p.slice(2));
    if (p.length > 1) p = p.replace(/[\\/]+$/, '');
    if (!p || p.includes('\0') || !existsSync(p)) {
      await session.pushResolveAppResult({ ok: false, requestId, reason: 'not-found' });
      return;
    }
    const name = String(req.name || '').trim() || inferCustomAppName(p);
    const target = ['file', 'url', 'all'].includes(req.target) ? req.target : inferSuggestedTargetByPath(p);
    await session.pushResolveAppResult({ ok: true, requestId, path: p, name, target });
    return;
  }

  const dedupKey = requestId ? `req:${requestId}` : `${action}:${appId}:${targetRaw}`;
  if (!claimScopedRequest('context-action.json', dedupKey, 1500)) return;

  const fail = (reason) => session.pushContextActionResult({ ok: false, requestId, action, reason });
  const succeed = () => session.pushContextActionResult({ ok: true, requestId, action });

  let safeTarget = '';
  let localInfo = null;
  if (targetType === 'url') {
    safeTarget = sanitizeHttpUrl(targetRaw);
    if (!safeTarget) {
      logLine(`context-action invalid url: ${targetRaw}`);
      await fail('invalid-target');
      return;
    }
  } else if (targetType === 'file') {
    localInfo = sanitizeLocalPath(targetRaw);
    if (!localInfo || localInfo.missing) {
      logLine(`context-action file not found: ${localInfo?.path || targetRaw}`);
      await fail('not-found');
      return;
    }
    safeTarget = localInfo.path;
  } else {
    await fail('invalid-target');
    return;
  }

  try {
    if (action === 'openWithApp') {
      discoverLocalApps(false);
      const app = discoveredAppsById.get(appId);
      if (!app || !existsSync(app.path)) {
        logLine(`context-action app not found: ${appId}`);
        await fail('app-not-found');
        return;
      }
      if (targetType === 'url' && app.category !== 'browser') {
        await fail('invalid-app');
        return;
      }
      if (targetType === 'file') {
        spawnFileWithEditor(app.path, app.cliBin, app.cliStyle, safeTarget, line, localInfo.isDir);
      } else if (process.platform === 'darwin') {
        spawnDetached('open', ['-a', app.path, safeTarget]);
      } else {
        spawnDetached(app.path, [safeTarget]);
      }
      await succeed();
      return;
    }

    if (action === 'openCustomApp') {
      const customId = String(req.customAppId || '').trim();
      const customList = normalizeCustomOpenApps(readHostSettings()?.customOpenApps);
      const customApp = customList.find(a => a.id === customId);
      if (!customApp || !existsSync(customApp.path)) {
        logLine(`context-action custom app not found: ${customId}`);
        await fail('app-not-found');
        return;
      }
      if ((targetType === 'url' && customApp.target === 'file') || (targetType === 'file' && customApp.target === 'url')) {
        await fail('invalid-app');
        return;
      }
      if (targetType === 'file') {
        const inferred = inferEditorCli(customApp.path);
        spawnFileWithEditor(customApp.path, inferred.cliBin, inferred.cliStyle, safeTarget, line, localInfo.isDir);
      } else if (process.platform === 'darwin' && /\.app$/i.test(customApp.path)) {
        spawnDetached('open', ['-a', customApp.path, safeTarget]);
      } else {
        spawnDetached(customApp.path, [safeTarget]);
      }
      await succeed();
      return;
    }

    if (action === 'openDefault') {
      if (process.platform === 'darwin') spawnDetached('open', [safeTarget]);
      else if (process.platform === 'win32') spawnDetached('rundll32', ['url.dll,FileProtocolHandler', safeTarget]);
      else spawnDetached('xdg-open', [safeTarget]);
      await succeed();
      return;
    }

    if (action === 'revealInFinder') {
      if (targetType !== 'file') {
        await fail('invalid-target');
        return;
      }
      if (process.platform === 'darwin') {
        spawnDetached('open', openDir && localInfo.isDir ? [safeTarget] : ['-R', safeTarget]);
      } else if (process.platform === 'win32') {
        const cleanWinPath = safeTarget.replace(/"/g, '');
        const isWinRoot = /^[A-Za-z]:\\$/.test(cleanWinPath);
        const explorerArgs = (openDir && localInfo.isDir) || isWinRoot
          ? [`"${cleanWinPath}"`]
          : [`/select,"${cleanWinPath}"`];
        spawnDetached('explorer.exe', explorerArgs, false, { windowsVerbatimArguments: true });
      } else {
        spawnDetached('xdg-open', [localInfo.isDir ? safeTarget : dirname(safeTarget)]);
      }
      await succeed();
      return;
    }

    if (action === 'openInTerminal') {
      if (targetType !== 'file') {
        await fail('invalid-target');
        return;
      }
      const targetDir = localInfo.isDir ? safeTarget : dirname(safeTarget);
      discoverLocalApps(false);
      const termApp = appId ? discoveredAppsById.get(appId) : null;
      if (process.platform === 'darwin') {
        const appTarget = termApp && termApp.category === 'terminal' && existsSync(termApp.path) ? termApp.path : 'Terminal';
        spawnDetached('open', ['-a', appTarget, targetDir]);
      } else if (process.platform === 'win32') {
        if (termApp && termApp.category === 'terminal' && existsSync(termApp.path)) {
          spawnDetached(termApp.path, ['-d', targetDir]);
        } else {
          spawnDetached('cmd', ['/c', 'start', '', '/D', targetDir, 'cmd']);
        }
      } else {
        spawnDetached('xdg-open', [targetDir]);
      }
      await succeed();
      return;
    }

    await fail('unknown-action');
  } catch (err) {
    logLine(`context-action ${action} failed: ${err?.message || err}`);
    await fail('open-failed');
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
  const prevWsSig = lastWorkspacesSig;
  try {
    const [quota, models] = await Promise.all([
      fetchAllQuotas(),
      fetchAvailableModels().catch(() => latestModels),
      fetchWorkspaceMap().catch(() => null)
    ]);
    latestQuota = quota;
    if (Array.isArray(models) && models.length) latestModels = models;
  } catch (err) {
    latestQuota = { ok: false, error: err?.message || 'Fetch failed', updatedAt: Date.now() };
  } finally {
    refreshing = false;
  }
  const wsChanged = lastWorkspacesSig !== prevWsSig;
  const localAppsPayload = getPublicLocalAppsPayload();
  const nextAppsSig = localAppsPayload.apps.map(a => a.id).join(',');
  const appsChanged = nextAppsSig !== lastLocalAppsSig;
  if (appsChanged) lastLocalAppsSig = nextAppsSig;
  for (const session of sessions.values()) {
    await session.pushQuota(latestQuota);
    if (latestModels.length) await session.pushModels(latestModels);
    if (wsChanged || appsChanged) await session.pushLocalApps(localAppsPayload);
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
