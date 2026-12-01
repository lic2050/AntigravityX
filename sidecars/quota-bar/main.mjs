import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const POLL_QUOTA_MS = 20_000;
const POLL_TARGETS_MS = 5_000;
const WIDGET_VERSION = '1.4.0';
const REPO_RAW_BASE = 'https://raw.githubusercontent.com/lic2050/AntigravityX/main/';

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

// sidecar 的 cwd 即安装目录 sidecars/quota-bar；先全部下载校验再逐个原子替换，避免半成品
async function installUpdate(latest) {
  const [mainSrc, sidecarCfg, pluginCfg] = await Promise.all([
    fetchRaw('sidecars/quota-bar/main.mjs'),
    fetchRaw('sidecars/quota-bar/sidecar.json'),
    fetchRaw('plugin.json')
  ]);
  if (JSON.parse(pluginCfg).version !== latest) throw new Error('Manifest version mismatch');
  if (!mainSrc.includes('INJECTED_CLIENT_SCRIPT')) throw new Error('Unexpected main.mjs');
  const sidecarDir = process.cwd();
  if (!existsSync(join(sidecarDir, 'main.mjs'))) throw new Error('Sidecar directory not found');
  const writes = [
    [join(sidecarDir, 'main.mjs'), mainSrc],
    [join(sidecarDir, 'sidecar.json'), sidecarCfg],
    [join(sidecarDir, '..', '..', 'plugin.json'), pluginCfg]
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

async function fetchAllQuotas() {
  const address = process.env.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387';
  const token = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
  const url = `http://${address}/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { 'x-codeium-csrf-token': token } : {})
    },
    body: '{}',
    signal: AbortSignal.timeout(8000)
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const data = await res.json();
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
      updateLater: '稍后'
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
      updateLater: 'Later'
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
    autoCheckUpdate: true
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
        const parsed = JSON.parse(raw);
        return {
          masterEnabled: parsed.masterEnabled !== false,
          language: ['auto', 'zh', 'en'].includes(parsed.language) ? parsed.language : 'auto',
          showQuota: parsed.showQuota !== false,
          quotaMode: parsed.quotaMode === 'gemini' ? 'gemini' : 'all',
          hoverShowThirdParty: parsed.hoverShowThirdParty !== false,
          beamEnabled: parsed.beamEnabled !== false,
          beamSpeed: typeof parsed.beamSpeed === 'number' && Number.isFinite(parsed.beamSpeed)
            ? Math.max(0.3, Math.min(2.5, Math.round(parsed.beamSpeed * 10) / 10))
            : 1.0,
          beamPalette: PALETTES.some(p => p.id === parsed.beamPalette) ? parsed.beamPalette : 'stellar',
          autoCheckUpdate: parsed.autoCheckUpdate !== false
        };
      }
    } catch {}
    return { ...DEFAULT_SETTINGS };
  }

  function saveSettings(next) {
    state.settings = { ...next };
    try { localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(state.settings)); } catch {}
    ensureMounted();
    if (settingsActive) renderSettingsPanel();
  }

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
      width: 16px; height: 16px; padding: 0; border: none; border-radius: 4px;
      background: transparent; color: inherit; cursor: pointer; opacity: 0.75; font-size: 11px;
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
    settings: loadSettings(),
    lastRenderKey: '',
    update: null,
    updateStatus: null
  };
  window.__antigravityXState = state;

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
        try { localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(state.settings)); } catch {}
        const label = input.parentElement?.querySelector('.gqs-range-val');
        if (label) label.textContent = val.toFixed(1) + 'x';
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
      m.target?.id === SETTINGS_PANEL_ID || m.target?.closest?.('#' + SETTINGS_PANEL_ID)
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

  window.__antigravityXCleanup = () => {
    observer.disconnect();
    window.removeEventListener('resize', scheduleMount);
    if (beamRaf) cancelAnimationFrame(beamRaf);
    beamRaf = null;
    document.getElementById(BEAM_CANVAS_ID)?.remove();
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
          await this.send('Runtime.evaluate', { expression: INJECTED_CLIENT_SCRIPT, returnByValue: true });
          this.ready = true;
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
        } else if (msg.method === 'Runtime.executionContextsCleared') {
          setTimeout(() => {
            if (!this.closed) {
              this.send('Runtime.evaluate', { expression: INJECTED_CLIENT_SCRIPT, returnByValue: true }).catch(() => {});
            }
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

  close() {
    this.closed = true;
    try { this.ws?.close(); } catch {}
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
let refreshing = false;

async function refreshAndBroadcast() {
  if (refreshing) return;
  refreshing = true;
  try {
    latestQuota = await fetchAllQuotas();
  } catch (err) {
    latestQuota = { ok: false, error: err?.message || 'Fetch failed', updatedAt: Date.now() };
  } finally {
    refreshing = false;
  }
  for (const session of sessions.values()) {
    await session.pushQuota(latestQuota);
  }
}

async function syncTargets() {
  const port = readDebugPort();
  if (!port) return;
  let targets;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return;
    targets = await res.json();
  } catch {
    return;
  }

  const validTargets = (Array.isArray(targets) ? targets : []).filter(t =>
    t?.type === 'page' &&
    t?.webSocketDebuggerUrl &&
    /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(t.url || '')
  );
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
        if (latestQuota) return session.pushQuota(latestQuota);
      })
      .catch(() => {
        session.close();
        sessions.delete(t.id);
      });
  }
}

async function main() {
  await refreshAndBroadcast();
  await syncTargets();
  setInterval(() => { void syncTargets(); }, POLL_TARGETS_MS);
  setInterval(() => { void refreshAndBroadcast(); }, POLL_QUOTA_MS);
}

process.on('SIGTERM', () => {
  for (const s of sessions.values()) s.close();
  process.exit(0);
});

void main();
