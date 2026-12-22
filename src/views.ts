/** views.ts — 各区域的 HTML 渲染（纯字符串拼接，所有动态文本经 escapeHtml） */
import type { AppState } from './state';
import type { ArchiveLink, AutocloseLogEntry, LiveTab } from './types';
import { BROWSER_LABEL, BROWSER_KINDS, LIVE_BROWSER_PRODUCTS, LIVE_BROWSER_PRODUCT_LABEL } from './types';
import { escapeHtml, isHttpUrl } from './escape';
import { fmtTimeShort, relativeTime } from './format';
import { rowActionFor, groupLiveTabs, filterLiveGroups, TIME_RANGES, preferredOpenTarget } from './filters';
import { protectionBadge, countdownState, summarizeOnline } from './protection';
import { LINK_STATUS_TEXT, LINK_STATUS_TITLE } from './connection';
import { formatDuration, AUTOCLOSE_PRESETS, parseAfterSecondsInput } from './normalize';
import { renderIcon } from './icons';

export function esc(s: unknown): string { return escapeHtml(s == null ? '' : String(s)); }

export function browserLabel(id: string): string {
  if (id in LIVE_BROWSER_PRODUCT_LABEL) return LIVE_BROWSER_PRODUCT_LABEL[id as keyof typeof LIVE_BROWSER_PRODUCT_LABEL];
  return id in BROWSER_LABEL ? BROWSER_LABEL[id as keyof typeof BROWSER_LABEL] : (id || '未知浏览器');
}
export function browserLetter(id: string): string {
  if (id === 'chrome') return 'C';
  if (id === 'edge') return 'E';
  if (id === 'firefox') return 'F';
  return (id || '?').slice(0, 1).toUpperCase();
}
export function browserCss(id: string): string {
  return ['chrome', 'chromium', 'edge', 'firefox'].includes(id) ? 'b-' + (id === 'chromium' ? 'chrome' : id) : 'b-unknown';
}

// ---------------- 顶部栏 ----------------
export function renderTopbar(s: AppState): string {
  const disabled = !s.tauri;
  const updateButton = s.update.phase === 'available'
    ? '<button type="button" class="btn-primary small" data-act="install-update" title="安装已签名更新并重启">' + renderIcon('refresh', 12) + '更新 v' + esc(s.update.version || '') + '</button>'
    : '<button type="button" class="icon-btn" data-act="check-update" title="' + (s.update.phase === 'checking' ? '正在检查更新' : s.update.phase === 'installing' ? '正在安装更新' : '检查更新') + '" aria-label="检查更新"' + (disabled || s.update.phase === 'checking' || s.update.phase === 'installing' ? ' disabled' : '') + '>' + renderIcon('refresh', 15) + '</button>';
  return '<header class="topbar">' +
    '<div class="brand"><span class="brand-mark">' + renderIcon('brand', 16) + '</span>' +
    '<span class="brand-name">TabSlimmer</span></div>' +
    '<button type="button" class="conn-dot ' + s.linkStatus + '" data-act="open-guide" title="' + esc(LINK_STATUS_TITLE[s.linkStatus]) + '" aria-label="连接状态：' + esc(LINK_STATUS_TEXT[s.linkStatus]) + '"></button>' +
    '<span class="conn-pill ' + s.linkStatus + '">' + esc(LINK_STATUS_TEXT[s.linkStatus]) + '</span>' +
    '<span class="grow"></span>' +
    updateButton +
    '<button type="button" class="icon-btn ' + (s.alwaysOnTop ? 'active' : '') + '" data-act="toggle-top" title="' + (s.alwaysOnTop ? '取消窗口置顶' : '窗口置顶') + '" aria-pressed="' + s.alwaysOnTop + '"' + (disabled ? ' disabled' : '') + '>' + renderIcon(s.alwaysOnTop ? 'pin' : 'pinOff', 15) + '</button>' +
    '<button type="button" class="icon-btn" data-act="open-settings" title="设置" aria-label="设置"' + (disabled ? ' disabled' : '') + '>' + renderIcon('settings', 15) + '</button>' +
    '</header>';
}

// ---------------- 控制条 ----------------
export interface ControlbarActions { onToggleEnabled: () => void }

export function isEnabledSwitchDisabled(s: AppState): boolean {
  return !s.tauri || s.acLoadState === 'error' || s.acSaving || (!s.ac.enabled && s.ac.allowed_browsers.length === 0);
}

export function enabledSwitchTitle(s: AppState): string {
  if (!s.tauri) return '请在桌面端中运行';
  if (s.acLoadState === 'error') return '设置读取失败，请先重试';
  if (!s.ac.enabled && s.ac.allowed_browsers.length === 0) return '请先勾选至少一个授权浏览器，才能开启精简模式';
  return s.ac.enabled ? '点击关闭精简模式' : '点击开启精简模式';
}

export function renderControlbar(s: AppState): string {
  const disabled = !s.tauri;
  const acDisabled = disabled || s.acLoadState === 'error' || s.acSaving;
  const paused = s.ac.paused_until * 1000 > Date.now();
  const swDisabled = isEnabledSwitchDisabled(s);

  let html = '<section class="controlbar' + (disabled ? ' disabled' : '') + '" aria-label="精简模式控制条">';
  html += '<label class="switch' + (swDisabled ? ' disabled' : '') + '" title="' + esc(enabledSwitchTitle(s)) + '">' +
    '<input type="checkbox" role="switch" data-act="toggle-enabled"' + (s.ac.enabled ? ' checked' : '') + (swDisabled ? ' disabled' : '') + ' />' +
    '<span class="track"></span><span>精简模式</span></label>';

  // 闲置预设
  const isPreset = AUTOCLOSE_PRESETS.includes(s.ac.after_seconds);
  html += '<div class="controlgroup" role="group" aria-label="闲置阈值"><span class="label">闲置</span><div class="seg">';
  for (const secs of AUTOCLOSE_PRESETS) {
    const active = s.ac.after_seconds === secs;
    html += '<button type="button" class="' + (active ? 'active' : '') + '" data-act="preset" data-secs="' + secs + '"' + (acDisabled ? ' disabled' : '') + '>' + esc(formatDuration(secs)).replace(' ', '') + '</button>';
  }
  html += '</div>';
  // 自定义秒数：始终可编辑，输入合法则回显；非预设值时直接展示当前自定义值
  html += '<span class="custom-secs"><input type="number" min="60" max="3600" step="1" data-input="custom-secs" aria-label="自定义闲置秒数" placeholder="60–3600" value="' + (isPreset ? '' : esc(s.ac.after_seconds)) + '"' + (acDisabled ? ' disabled' : '') + ' /><span class="unit">秒</span></span>';
  if (!isPreset && s.ac.after_seconds > 0) {
    html += '<span class="badge accent" title="当前自定义阈值">' + esc(formatDuration(s.ac.after_seconds)) + '</span>';
  }
  html += '</div>';

  // 浏览器授权
  html += '<div class="controlgroup" role="group" aria-label="授权浏览器"><span class="label">授权</span>';
  for (const b of BROWSER_KINDS) {
    const checked = s.ac.allowed_browsers.includes(b);
    html += '<label class="checkbox' + (checked ? ' checked' : '') + '"><input type="checkbox" data-act="toggle-browser" data-browser="' + b + '" value="' + b + '"' + (checked ? ' checked' : '') + (acDisabled ? ' disabled' : '') + ' /> ' + esc(BROWSER_LABEL[b]) + '</label>';
  }
  html += '</div>';

  // 暂停（暂停中仍允许重新设置 30 分钟 / 1 小时或点恢复）
  html += '<div class="controlgroup" role="group" aria-label="暂停"><span class="label">暂停</span>' +
    '<button type="button" class="pause-btn" data-act="pause" data-min="30"' + (acDisabled ? ' disabled' : '') + '>30 分钟</button>' +
    '<button type="button" class="pause-btn" data-act="pause" data-min="60"' + (acDisabled ? ' disabled' : '') + '>1 小时</button>' +
    '<button type="button" class="pause-btn" data-act="resume"' + (acDisabled || !paused ? ' disabled' : '') + '>恢复</button>' +
    '</div>';

  html += renderStatsLine(s, paused);

  if (s.acLoadState === 'error') {
    html += '<span class="error-inline">' + renderIcon('error', 12) + '精简设置读取失败：' + esc(s.acError) + '</span>' +
      '<button type="button" class="btn small" data-act="retry-autoclose"' + (disabled ? ' disabled' : '') + '>' + renderIcon('refresh', 12) + '重试</button>';
  }
  html += '</section>';
  return html;
}

export function renderStatsLine(s: AppState, paused: boolean): string {
  const online = summarizeOnline(s.connections).tabs;
  const total = s.archiveStats ? s.archiveStats.total_links : 0;
  const today = s.archiveStats ? s.archiveStats.today_autoclosed : 0;
  let html = '<span class="stats-line" role="status" data-stats>';
  if (paused) {
    const left = Math.max(0, Math.ceil((s.ac.paused_until * 1000 - Date.now()) / 1000));
    html += '<span class="paused-badge">已暂停 · 剩余 ' + esc(formatRemaining(left)) + '</span> · ';
  }
  html += '在线 <b>' + esc(online) + '</b> 个标签 · 存档 <b>' + esc(total) + '</b> 条 · 今日已关 <b>' + esc(today) + '</b>';
  return html + '</span>';
}

export function formatRemaining(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? m + ' 分 ' + s + ' 秒' : s + ' 秒';
}

// ---------------- Tabs 导航 ----------------
export function renderTabsBar(s: AppState): string {
  const online = summarizeOnline(s.connections).tabs;
  const today = s.archiveStats ? s.archiveStats.today_autoclosed : 0;
  const items: { id: AppState['tab']; label: string; icon: string; count: string }[] = [
    { id: 'archive', label: '浏览存档', icon: 'archive', count: s.archiveLinks.length ? String(s.archiveLinks.length) : '' },
    { id: 'log', label: '自动关闭日志', icon: 'history', count: String(today) },
    { id: 'live', label: '当前标签', icon: 'tabs', count: String(online) },
  ];
  let html = '<nav class="tabs" role="tablist" aria-label="视图">';
  for (const it of items) {
    html += '<button type="button" class="tab-btn' + (s.tab === it.id ? ' active' : '') + '" role="tab" aria-selected="' + (s.tab === it.id) + '" data-act="tab" data-tab="' + it.id + '">' + renderIcon(it.icon, 13) + esc(it.label) +
      (it.count ? '<span class="count">' + esc(it.count) + '</span>' : '') + '</button>';
  }
  return html + '</nav>';
}

// ---------------- 浏览存档 ----------------
export function renderArchiveToolbar(s: AppState): string {
  const f = s.filter;
  const disabled = !s.tauri;
  let html = '<div class="toolbar">';
  html += '<label class="search-box">' + renderIcon('search', 13) +
    '<input type="search" data-input="filter-query" placeholder="搜索标题、域名或网址" aria-label="搜索存档" value="' + esc(f.query) + '"' + (disabled ? ' disabled' : '') + ' /></label>';
  html += '<select class="sel" data-act="filter-range" aria-label="时间范围"' + (disabled ? ' disabled' : '') + '>';
  for (const r of TIME_RANGES) {
    html += '<option value="' + r.id + '"' + (f.range === r.id ? ' selected' : '') + '>' + esc(r.label) + '</option>';
  }
  html += '</select>';
  html += '<select class="sel" data-act="filter-browser" aria-label="浏览器筛选"' + (disabled ? ' disabled' : '') + '><option value="">全部浏览器</option>';
  for (const b of BROWSER_KINDS) {
    html += '<option value="' + b + '"' + (f.browser === b ? ' selected' : '') + '>' + esc(BROWSER_LABEL[b]) + '</option>';
  }
  html += '</select>';
  html += '<label class="checkbox' + (f.autoclosedOnly ? ' checked' : '') + '"><input type="checkbox" data-act="filter-autoclosed"' + (f.autoclosedOnly ? ' checked' : '') + (disabled ? ' disabled' : '') + ' /> 仅自动关闭</label>';
  html += '</div>';
  return html;
}

export function renderArchiveList(s: AppState): string {
  if (!s.tauri) return renderNonTauri(hint('浏览存档'));
  let html = '';
  if (s.archiveError) {
    html += '<div class="empty"><strong>' + renderIcon('error', 15) + '存档加载失败</strong>' + esc(s.archiveError) +
      '<div class="row-actions" style="justify-content:center;margin-top:8px"><button type="button" class="btn small" data-act="reload-archive">' + renderIcon('refresh', 12) + '重试</button></div></div>';
  } else if (s.archiveLoading && s.archiveLinks.length === 0) {
    html += '<div class="empty">正在加载存档…</div>';
  } else if (s.archiveLinks.length === 0) {
    html += '<div class="empty"><strong>暂无匹配的浏览记录</strong>' +
      (s.archiveStats && s.archiveStats.total_links > 0 ? '当前筛选条件下没有记录，试试放宽时间范围或清空搜索。' : '在浏览器中打开网页后，记录会自动出现在这里。') + '</div>';
  } else {
    const nowSec = Math.floor(Date.now() / 1000);
    for (const link of s.archiveLinks) html += renderArchiveRow(link, s, nowSec);
  }
  return '<div class="list" data-list="archive">' + html + '</div>';
}

export function renderArchiveRow(link: ArchiveLink, s: AppState, nowSec: number): string {
  const action = rowActionFor(link, s.connections);
  const browsers = link.browsers && link.browsers.length ? link.browsers.map(browserLabel).join(' / ') : '未知来源';
  const primaryBrowser = (link.browsers && link.browsers[0]) || '';
  const host = link.host || '';
  const title = link.title || link.url || '(无标题)';
  let html = '<div class="row-item" data-link-id="' + esc(link.id) + '">';
  html += '<span class="row-icon ' + browserCss(primaryBrowser) + '" title="' + esc(browsers) + '">' + esc(browserLetter(primaryBrowser)) + '</span>';
  html += '<div class="row-main"><div class="row-title ellipsis" title="' + esc(title) + '">' + esc(title) + '</div>';
  html += '<div class="row-sub"><span class="ellipsis" style="max-width:40%" title="' + esc(host) + '">' + (renderIcon('globe', 11)) + ' ' + esc(host || '—') + '</span>' +
    '<span class="dot">' + esc(browsers) + '</span>' +
    '<span class="dot" title="最近访问时间">' + esc(relativeTime(link.last_seen_at, nowSec)) + ' · ' + esc(fmtTimeShort(link.last_seen_at)) + '</span>';
  if (link.autoclose_count > 0) {
    html += '<span class="badge warn" title="已被自动关闭的次数">已自动关闭 ' + esc(link.autoclose_count) + ' 次</span>';
  }
  html += '</div></div>';
  const r = renderRowAction(action, link);
  html += '<div class="row-action">' + r + '</div></div>';
  return html;
}

export function renderRowAction(action: ReturnType<typeof rowActionFor>, link: Pick<ArchiveLink, 'url' | 'browsers'>): string {
  if (action.kind === 'locate') {
    return '<button type="button" class="btn-primary small" data-act="locate" data-session="' + esc(action.connectionSessionId) + '" data-tab-id="' + esc(action.tabId) + '" title="定位到在线标签（不重开副本）">' + renderIcon('locate', 12) + '定位</button>';
  }
  const allowed = isHttpUrl(link.url);
  const target = preferredOpenTarget(link.browsers);
  const titleSuffix = target ? '（优先 ' + browserLabel(target) + '）' : '（系统默认浏览器）';
  return '<button type="button" class="btn small" data-act="reopen" data-url="' + esc(link.url) + '" data-target="' + esc(target || '') + '"' + (allowed ? '' : ' disabled') + ' title="' + (allowed ? esc('在浏览器中重开' + titleSuffix) : '仅支持 http/https 链接重开') + '">' + renderIcon('reopen', 12) + '重开</button>';
}

// ---------------- 自动关闭日志 ----------------
export function renderLogList(s: AppState): string {
  if (!s.tauri) return renderNonTauri(hint('自动关闭日志'));
  const nowSec = Math.floor(Date.now() / 1000);
  let html = '<div class="summary-bar"><span>今日自动关闭 <b>' + esc(s.summary ? s.summary.today_count : (s.archiveStats ? s.archiveStats.today_autoclosed : 0)) + '</b> 个</span>' +
    '<span class="grow"></span><button type="button" class="btn-ghost small" data-act="reload-summary" title="刷新日志">' + renderIcon('refresh', 12) + '刷新</button></div>';
  html += '<div class="list" data-list="log">';
  if (s.summaryError) {
    html += '<div class="empty"><strong>' + renderIcon('error', 15) + '日志加载失败</strong>' + esc(s.summaryError) +
      '<div class="row-actions" style="justify-content:center;margin-top:8px"><button type="button" class="btn small" data-act="reload-summary">' + renderIcon('refresh', 12) + '重试</button></div></div>';
  } else if (!s.summary || s.summary.recent.length === 0) {
    html += '<div class="empty"><strong>还没有自动关闭记录</strong>开启精简模式并授权浏览器后，被安全精简的标签会记录在这里。</div>';
  } else {
    for (const entry of s.summary.recent) html += renderLogRow(entry, nowSec);
  }
  html += '</div>';
  return html;
}

export function renderLogRow(e: AutocloseLogEntry, nowSec: number): string {
  const allowed = isHttpUrl(e.url);
  const target = preferredOpenTarget([e.browser]);
  const title = e.title || e.url || '(无标题)';
  return '<div class="row-item">' +
    '<span class="row-icon ' + browserCss(e.browser) + '" title="' + esc(browserLabel(e.browser)) + '">' + esc(browserLetter(e.browser)) + '</span>' +
    '<div class="row-main"><div class="row-title ellipsis" title="' + esc(title) + '">' + esc(title) + '</div>' +
    '<div class="row-sub"><span class="ellipsis" style="max-width:45%" title="' + esc(e.host) + '">' + renderIcon('globe', 11) + ' ' + esc(e.host || '—') + '</span>' +
    '<span class="dot">' + esc(browserLabel(e.browser)) + '</span>' +
    '<span class="dot" title="关闭时间">' + esc(fmtTimeShort(e.closed_at)) + ' · ' + esc(relativeTime(e.closed_at, nowSec)) + '</span></div></div>' +
    '<div class="row-action"><button type="button" class="btn small" data-act="reopen" data-url="' + esc(e.url) + '" data-target="' + esc(target || '') + '"' + (allowed ? '' : ' disabled') + ' title="' + (allowed ? '重新打开该链接' : '仅支持 http/https 链接重开') + '">' + renderIcon('reopen', 12) + '重开</button></div>' +
    '</div>';
}

// ---------------- 当前标签 ----------------
export function renderLiveList(s: AppState): string {
  if (!s.tauri) return renderNonTauri(hint('当前标签'));
  const allGroups = groupLiveTabs(s.connections);
  if (allGroups.length === 0) {
    return '<div class="list" data-list="live"><div class="empty"><strong>当前没有在线浏览器连接</strong>' +
      '请在浏览器中加载 TabSlimmer 扩展并打开标签页，这里会实时展示每个标签的保护状态与可精简倒计时。' +
      '<div class="row-actions" style="justify-content:center;margin-top:8px"><button type="button" class="btn small" data-act="open-guide">' + renderIcon('info', 12) + '查看安装引导</button></div></div></div>';
  }
  const groups = filterLiveGroups(allGroups, s.liveBrowserFilter);
  const counts = new Map<string, number>();
  for (const group of allGroups) counts.set(group.browser, (counts.get(group.browser) ?? 0) + group.payload.tabs.length);
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
  const visibleCount = s.liveBrowserFilter ? (counts.get(s.liveBrowserFilter) ?? 0) : total;
  const nowSec = Math.floor(Date.now() / 1000);
  let html = '<div class="live-toolbar"><nav class="seg live-browser-tabs" role="tablist" aria-label="按浏览器筛选当前标签">' +
    '<button type="button" role="tab" class="live-browser-tab' + (s.liveBrowserFilter === '' ? ' active' : '') + '" aria-selected="' + (s.liveBrowserFilter === '') + '" data-act="filter-live-browser" data-browser="">' + renderIcon('browser', 12) + '全部 (' + total + ')</button>';
  const products = [...LIVE_BROWSER_PRODUCTS];
  if ((counts.get('chrome_family') ?? 0) > 0) products.push('chrome_family');
  for (const browser of products) {
    const active = s.liveBrowserFilter === browser;
    html += '<button type="button" role="tab" class="live-browser-tab' + (active ? ' active' : '') + '" aria-selected="' + active + '" data-act="filter-live-browser" data-browser="' + browser + '">' +
      renderIcon('browser', 12) + esc(LIVE_BROWSER_PRODUCT_LABEL[browser]) + ' (' + (counts.get(browser) ?? 0) + ')</button>';
  }
  html += '</nav><span class="live-count">' + visibleCount + ' 个标签</span></div>';
  const selectedBrowser = s.liveBrowserFilter ? LIVE_BROWSER_PRODUCT_LABEL[s.liveBrowserFilter] : '全部浏览器';
  html += '<div class="list" data-list="live" role="tabpanel" aria-label="' + esc(selectedBrowser) + '当前标签">';
  if (visibleCount === 0) {
    html += s.liveBrowserFilter
      ? '<div class="empty"><strong>该浏览器当前没有在线标签</strong>请选择其他浏览器，或切回“全部”。</div>'
      : '<div class="empty"><strong>当前没有在线标签</strong>浏览器连接仍在线，打开的标签会显示在这里。</div>';
  }
  if (s.acLoadState === 'error') {
    html += '<div class="empty"><strong>' + renderIcon('error', 15) + '精简设置读取失败</strong>无法计算倒计时：' + esc(s.acError) + '</div>';
  }
  for (const g of groups) {
    html += '<div class="group-head" data-key="browser:' + esc(g.sessionId) + '">' + renderIcon('browser', 12) + esc(browserLabel(g.browser)) +
      ' <span class="win">· ' + g.windows.length + ' 个窗口 · ' + g.payload.tabs.length + ' 个标签</span></div>';
    for (const w of g.windows) {
      html += '<div class="group-head" data-key="window:' + esc(g.sessionId) + ':' + esc(w.windowId) + '" style="top:0"><span class="win">窗口 ' + esc(w.windowId) + '</span></div>';
      for (const tab of w.tabs) html += renderLiveTabRow(g.sessionId, g.payload, tab, s, nowSec);
    }
  }
  html += '</div>';
  return html;
}

export function renderLiveTabRow(
  sessionId: string,
  conn: { lean_allowed: boolean; paused: boolean; grace_remaining_secs: number },
  tab: LiveTab,
  s: AppState,
  nowSec: number,
): string {
  const b = protectionBadge(tab.protection);
  const title = tab.title || tab.url || '(无标题)';
  let statusBadge = '';
  if (tab.protection === 'none') {
    const st = countdownState(tab, {
      lean_allowed: conn.lean_allowed,
      paused: conn.paused || s.ac.paused_until * 1000 > Date.now() || s.ac.enabled === false,
      grace_remaining_secs: conn.grace_remaining_secs,
      enabled: s.ac.enabled,
    }, s.ac.after_seconds, nowSec);
    statusBadge = st.kind === 'countdown'
      ? '<span class="badge countdown" title="' + esc(st.text) + '">' + renderIcon('clock', 11) + ' ' + esc(st.text) + '</span>'
      : '<span class="badge" title="如实说明为什么现在不会精简">' + esc(st.text) + '</span>';
  } else {
    statusBadge = '<span class="badge ' + b.tone + '" title="' + esc(b.title) + '">' + esc(b.label) + '</span>';
  }
  let html = '<div class="row-item tab-item' + (tab.active ? ' current' : '') + '" data-key="tab:' + esc(sessionId) + ':' + esc(tab.id) + '">';
  html += '<div class="row-main"><div class="row-title ellipsis" title="' + esc(title) + '">' +
    (tab.pinned ? '<span class="pinned-mark" title="固定标签">' + renderIcon('pin', 11) + '</span>' : '') +
    (tab.active ? '<span class="badge ok" style="margin-right:4px">当前</span>' : '') +
    esc(title) + '</div>';
  html += '<div class="row-sub">' + statusBadge +
    '<span class="ellipsis" style="max-width:36%" title="' + esc(tab.host) + '">' + renderIcon('globe', 11) + ' ' + esc(tab.host || '—') + '</span>';
  if (tab.audible && !tab.muted) html += '<span class="badge audible">' + renderIcon('audible', 11) + ' 播放中</span>';
  if (tab.discarded) html += '<span class="badge">已休眠</span>';
  html += '</div></div>';
  html += '<div class="row-action"><button type="button" class="btn small" data-act="locate" data-session="' + esc(sessionId) + '" data-tab-id="' + esc(tab.id) + '" title="切换到此标签并聚焦浏览器窗口">' + renderIcon('locate', 12) + '切换</button></div>';
  return html + '</div>';
}

// ---------------- 非 Tauri 提示 ----------------
export function renderNonTauri(content: string = ''): string {
  return '<div class="non-tauri"><div class="box"><strong>' + renderIcon('info', 15) + '请在 TabSlimmer 桌面端中运行</strong>' +
    '当前是纯浏览器开发预览，不连接本地数据库与浏览器扩展，因此不展示任何模拟数据。' +
    (content ? '<div style="margin-top:6px">' + esc(content) + '</div>' : '') + '</div></div>';
}
export function hint(section: string): string { return section + ' · 仅 Tauri 桌面端可用'; }

// ---------------- 设置弹窗 ----------------
export function renderSettingsModal(s: AppState): string {
  const info = s.appInfo;
  const auto = s.autostart;
  let html = '<div class="modal-backdrop" data-modal="settings" role="presentation"><div class="modal" role="dialog" aria-modal="true" aria-label="设置">';
  html += '<div class="modal-head"><h2>' + renderIcon('settings', 14) + ' 设置</h2><span class="grow"></span>' +
    '<button type="button" class="icon-btn" data-act="close-modal" aria-label="关闭设置">' + renderIcon('close', 14) + '</button></div>';
  html += '<div class="modal-body">';

  // 白名单
  html += '<div class="field"><label for="set-whitelist">站点白名单 <span class="hint">（永不自动关闭；换行或逗号分隔）</span></label>' +
    '<textarea id="set-whitelist" data-textarea="whitelist" placeholder="example.com, docs.example.com">' + esc(s.ac.whitelist.join('\n')) + '</textarea>' +
    '<div class="row"><button type="button" class="btn-primary small" data-act="save-whitelist"' + (s.acLoadState === 'error' || s.acSaving ? ' disabled' : '') + '>' + renderIcon('check', 12) + '保存白名单</button>' +
    '<span data-msg="whitelist"></span></div></div>';

  // 排除站点
  html += '<div class="field"><label for="set-excluded">隐私排除站点 <span class="hint">（不入库、不显示、永不自动关闭）</span></label>' +
    '<textarea id="set-excluded" data-textarea="excluded" placeholder="bank.example.com">' + esc(s.excludedHosts.join('\n')) + '</textarea>' +
    '<div class="row"><button type="button" class="btn-primary small" data-act="save-excluded">' + renderIcon('check', 12) + '保存排除列表</button>' +
    '<span data-msg="excluded"></span></div></div>';

  // 自启动
  html += '<div class="field"><label>开机自启动</label><div class="row">';
  if (auto.phase === 'loading') {
    html += '<span class="badge">正在查询…</span>';
  } else if (auto.phase === 'error') {
    html += '<label class="switch disabled" title="' + esc(auto.reason) + '"><input type="checkbox" disabled /><span class="track"></span><span>无法设置</span></label>' +
      '<span class="inline-error">' + esc(auto.reason || '查询失败') + '</span>' +
      '<button type="button" class="btn-ghost small" data-act="retry-autostart">' + renderIcon('refresh', 12) + '重试</button>';
  } else if (auto.status && !auto.status.supported) {
    html += '<label class="switch disabled" title="' + esc(auto.status.reason) + '"><input type="checkbox" disabled /><span class="track"></span><span>此平台不支持</span></label>' +
      '<span class="hint">' + esc(auto.status.reason || '当前平台不支持开机自启动') + '</span>';
  } else if (auto.status) {
    html += '<label class="switch"><input type="checkbox" role="switch" data-act="toggle-autostart"' + (auto.status.enabled ? ' checked' : '') + ' /><span class="track"></span><span>' + (auto.status.enabled ? '已开启' : '未开启') + '</span></label>';
  }
  html += '</div></div>';

  // 数据目录与健康状态
  html += '<div class="section-title">' + renderIcon('database', 12) + '数据与连接</div>';
  html += '<div data-block="info">' + renderInfoBlock(s) + '</div>';

  html += '</div>'; // modal-body
  html += '<div class="modal-foot"><button type="button" class="btn" data-act="close-modal">关闭</button></div>';
  html += '</div></div>';
  void info;
  return html;
}

export function renderInfoBlock(s: AppState): string {
  if (s.appInfoError) {
    return '<div class="kv"><span class="k">状态</span><span class="v inline-error">应用信息读取失败：' + esc(s.appInfoError) + '</span></div>' +
      '<button type="button" class="btn small" data-act="retry-info">' + renderIcon('refresh', 12) + '重试</button>';
  }
  if (!s.appInfo) return '<div class="kv"><span class="k">状态</span><span class="v">正在读取…</span></div>';
  const a = s.appInfo;
  const dbOk = a.db_state === 'ok';
  let html = '';
  html += '<div class="kv"><span class="k">数据库</span><span class="v">' + (dbOk
    ? '<span class="badge ok">' + renderIcon('ok', 11) + ' 健康</span> <span>v' + esc(a.schema_version) + '</span>'
    : '<span class="badge danger">' + renderIcon('error', 11) + ' 异常</span> <span class="inline-error">' + esc(a.db_error || '未知错误') + '</span>') + '</span></div>';
  html += '<div class="kv"><span class="k">WS 监听</span><span class="v">' + esc(a.ws_addr || '—') + '</span></div>';
  html += '<div class="kv"><span class="k">数据目录</span><span class="v">' + esc(a.data_dir || '—') + '</span></div>';
  html += '<div class="kv"><span class="k">数据库文件</span><span class="v">' + esc(a.db_path || '—') + '</span></div>';
  html += '<div class="row-actions" style="margin-top:6px"><button type="button" class="btn small" data-act="reveal-data-dir">' + renderIcon('folder', 12) + '在 Finder 打开数据目录</button>' +
    '<button type="button" class="btn-ghost small" data-act="retry-info">' + renderIcon('refresh', 12) + '刷新</button></div>';
  return html;
}

// ---------------- 引导弹窗 ----------------
export function renderGuideStatusText(status: AppState['linkStatus'], connections: number): string {
  if (status === 'live') return '已连接 · 正在与 ' + connections + ' 个浏览器连接同步';
  if (status === 'interrupted') return '曾连接 · 当前已断开';
  return '从未连接 · 尚未检测到扩展';
}

export function parseCustomSecsError(input: string): string {
  const res = parseAfterSecondsInput(input);
  return res.ok ? '' : res.error;
}
