/** views.ts — 各区域的 HTML 渲染（纯字符串拼接，所有动态文本经 escapeHtml） */
import type { AppState } from './state';
import type { ArchiveLink, AutocloseLogEntry, LiveStatePayload, LiveTab } from './types';
import { BROWSER_LABEL, BROWSER_KINDS, LIVE_BROWSER_PRODUCTS, LIVE_BROWSER_PRODUCT_LABEL } from './types';
import { escapeHtml, isHttpUrl } from './escape';
import { fmtTimeShort, relativeTime } from './format';
import { rowActionFor, groupLiveTabs, filterLiveGroups, freezableLiveTabs, TIME_RANGES, preferredOpenTarget } from './filters';
import { protectionBadge, countdownState, summarizeOnline } from './protection';
import { LINK_STATUS_TEXT, LINK_STATUS_TITLE } from './connection';
import { formatDuration, AUTOCLOSE_PRESETS } from './normalize';
import { renderIcon } from './icons';
import chromeLogo from '@browser-logos/chrome/chrome.svg';
import chromiumLogo from '@browser-logos/chromium/chromium.svg';
import edgeLogo from '@browser-logos/edge/edge.svg';
import firefoxLogo from '@browser-logos/firefox/firefox.svg';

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

export function renderBrowserMark(id: string): string {
  const logo = id === 'chrome' ? chromeLogo
    : id === 'chromium' ? chromiumLogo
    : id === 'edge' ? edgeLogo
    : id === 'firefox' ? firefoxLogo
    : null;
  if (!logo) return renderIcon('browser', 14);
  return '<img class="browser-mark" src="' + logo + '" alt="" aria-hidden="true" />';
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
export function renderControlbar(s: AppState): string {
  const disabled = !s.tauri;
  const acDisabled = disabled || s.acLoadState !== 'ready' || s.acSaving;
  const paused = s.ac.paused_until * 1000 > Date.now();
  const unauthorized = s.ac.allowed_browsers.length === 0;
  const collapsed = s.controlbarCollapsed;
  const mode = (label: string, action: 'archive' | 'sleep', checked: boolean, current: number) => {
    const help = unauthorized && !checked ? '请先授权至少一个浏览器'
      : action === 'sleep' ? '卸载后台页面以释放内存，保留标签；点击标签可恢复'
      : '网页已存档后关闭标签，可从浏览存档重新打开';
    const switchDisabled = acDisabled || (!checked && unauthorized);
    return '<div class="controlgroup automation-mode" role="group" aria-label="' + label + '">' +
      '<label class="switch' + (switchDisabled ? ' disabled' : '') + '" title="' + esc(help) + '">' +
      '<input type="checkbox" role="switch" data-act="toggle-' + action + '"' + (checked ? ' checked' : '') +
      (switchDisabled ? ' disabled' : '') + ' /><span class="track"></span><span>' + label + '</span></label>' +
      '<label class="automation-threshold"><span class="label">闲置</span><select data-act="idle-threshold" data-mode="' + action +
      '" aria-label="' + label + '闲置时长"' + (acDisabled ? ' disabled' : '') + '>' +
      [...new Set([...AUTOCLOSE_PRESETS, 1800, 3600, current])].sort((a, b) => a - b).map((secs) =>
        '<option value="' + secs + '"' + (current === secs ? ' selected' : '') + '>' + esc(formatDuration(secs).replace(' ', '')) + '</option>'
      ).join('') + '</select></label></div>';
  };
  const pausedBadge = paused
    ? '<span class="paused-badge">已暂停 · 剩余 ' + esc(formatRemaining(Math.max(0, Math.ceil((s.ac.paused_until * 1000 - Date.now()) / 1000)))) + '</span>'
    : '';
  const toggleLabel = collapsed ? '展开授权与暂停' : '收起授权与暂停';

  let html = '<section class="controlbar' + (disabled ? ' disabled' : '') + (collapsed ? ' collapsed' : '') + '" aria-label="标签自动化控制条">';
  html += '<div class="automation-modes">' +
    mode('自动休眠', 'sleep', s.ac.sleep_enabled, s.ac.sleep_after_seconds) +
    mode('自动归档', 'archive', s.ac.enabled, s.ac.after_seconds) +
    (collapsed ? pausedBadge : '') +
    '<button type="button" class="controlbar-toggle" data-act="toggle-controlbar" aria-expanded="' + (!collapsed) +
    '" aria-label="' + toggleLabel + '" title="' + toggleLabel + '">' +
    '<span>' + (collapsed ? '展开' : '收起') + '</span>' +
    renderIcon(collapsed ? 'chevronRight' : 'chevronDown', 13) +
    '</button></div>';

  if (!collapsed) {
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

    if (s.ac.enabled && s.ac.sleep_enabled && s.ac.sleep_after_seconds >= s.ac.after_seconds) {
      html += '<span class="automation-hint">归档先到期时会直接归档；缩短休眠时间可先休眠。</span>';
    }

    html += pausedBadge;
  }

  if (s.acLoadState === 'error') {
    html += '<span class="error-inline">' + renderIcon('error', 12) + '标签自动化设置读取失败：' + esc(s.acError) + '</span>' +
      '<button type="button" class="btn small" data-act="retry-autoclose"' + (disabled ? ' disabled' : '') + '>' + renderIcon('refresh', 12) + '重试</button>';
  }
  html += '</section>';
  return html;
}

export function formatRemaining(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? m + ' 分 ' + s + ' 秒' : s + ' 秒';
}

// ---------------- Tabs 导航 ----------------
export function renderTabsBar(s: AppState): string {
  const online = summarizeOnline(s.connections).tabs;
  const archiveTotal = s.archiveStats?.total_links ?? s.archiveLinks.length;
  const logTotal = s.summary?.total_count ?? s.summary?.recent.length ?? 0;
  const items: { id: AppState['tab']; label: string; icon: string; count: string }[] = [
    { id: 'live', label: '当前标签', icon: 'tabs', count: String(online) },
    { id: 'archive', label: '浏览存档', icon: 'archive', count: archiveTotal > 0 ? String(archiveTotal) : '' },
    { id: 'log', label: '自动关闭日志', icon: 'history', count: logTotal > 0 ? String(logTotal) : '' },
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
    const shown = s.archiveLinks.length;
    const total = s.archiveMatchedCount ?? s.archiveStats?.total_links ?? shown;
    const hasMore = shown < total;
    html += '<div class="list-footer"><span>已显示 ' + shown + ' / 共 ' + total + ' 条</span>' +
      (hasMore
        ? '<button type="button" class="btn small" data-act="load-more-archive"' + (s.archiveLoadingMore ? ' disabled' : '') + '>' +
          (s.archiveLoadingMore ? '加载中…' : '加载更多') + '</button>'
        : '') +
      '</div>';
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
  let html = '<div class="toolbar">' +
    '<label class="search-box">' + renderIcon('search', 13) +
    '<input type="search" data-input="log-query" placeholder="搜索标题、域名或网址" aria-label="搜索自动关闭日志" value="' + esc(s.logQuery) + '" /></label>' +
    '<span class="grow"></span><button type="button" class="btn-ghost small" data-act="reload-summary" title="刷新日志">' + renderIcon('refresh', 12) + '刷新</button></div>';
  html += '<div class="list" data-list="log">';
  const query = s.logQuery.trim();
  const entries = s.summary?.recent ?? [];
  if (s.summaryError) {
    html += '<div class="empty"><strong>' + renderIcon('error', 15) + '日志加载失败</strong>' + esc(s.summaryError) +
      '<div class="row-actions" style="justify-content:center;margin-top:8px"><button type="button" class="btn small" data-act="reload-summary">' + renderIcon('refresh', 12) + '重试</button></div></div>';
  } else if (s.logLoading && entries.length === 0) {
    html += '<div class="empty">正在加载日志…</div>';
  } else if (entries.length === 0 && !query) {
    html += '<div class="empty"><strong>还没有自动关闭记录</strong>开启自动归档并授权浏览器后，被自动关闭的标签会记录在这里。</div>';
  } else if (entries.length === 0) {
    html += '<div class="empty"><strong>没有匹配的关闭记录</strong>试试其他标题、域名或网址。</div>';
  } else {
    for (const entry of entries) html += renderLogRow(entry, nowSec);
    const shown = entries.length;
    const total = s.summary?.matched_count ?? s.summary?.total_count ?? shown;
    const hasMore = shown < total;
    html += '<div class="list-footer"><span>已显示 ' + shown + ' / 共 ' + total + ' 条</span>' +
      (hasMore
        ? '<button type="button" class="btn small" data-act="load-more-log"' + (s.logLoadingMore ? ' disabled' : '') + '>' +
          (s.logLoadingMore ? '加载中…' : '加载更多') + '</button>'
        : '') +
      '</div>';
  }
  html += '</div>';
  return html;
}

export function renderLogRow(e: AutocloseLogEntry, nowSec: number): string {
  const allowed = isHttpUrl(e.url);
  const target = preferredOpenTarget([e.browser]);
  const title = e.title || e.url || '(无标题)';
  return '<div class="row-item">' +
    '<span class="row-icon ' + browserCss(e.browser) + '" title="' + esc(browserLabel(e.browser)) + '">' + renderBrowserMark(e.browser) + '</span>' +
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
      '请在浏览器中加载 TabSlimmer 扩展并打开标签页，这里会实时展示每个标签的保护状态与自动归档倒计时。' +
      '<div class="row-actions" style="justify-content:center;margin-top:8px"><button type="button" class="btn small" data-act="open-guide">' + renderIcon('info', 12) + '查看安装引导</button></div></div></div>';
  }
  const groups = filterLiveGroups(allGroups, s.liveBrowserFilter, s.liveQuery, s.liveWindowExclusions);
  const groupsBySession = new Map(allGroups.map((group) => [group.sessionId, group]));
  const counts = new Map<string, number>();
  for (const group of allGroups) counts.set(group.browser, (counts.get(group.browser) ?? 0) + group.payload.tabs.length);
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
  const visibleCount = groups.reduce((sum, group) => sum + group.windows.reduce((n, window) => n + window.tabs.length, 0), 0);
  const nowSec = Math.floor(Date.now() / 1000);
  const noWindowSelected = groups.some((group) => group.windows.length === 0 && Object.hasOwn(s.liveWindowExclusions, group.sessionId));
  const vertical = s.liveBrowserLayout === 'vertical';
  const products = [...LIVE_BROWSER_PRODUCTS];
  if ((counts.get('chrome_family') ?? 0) > 0) products.push('chrome_family');
  const browserTabButton = (browser: string, label: string, count: number, iconHtml: string) => {
    const active = s.liveBrowserFilter === browser;
    const fullLabel = label + ' (' + count + ')';
    return '<button type="button" role="tab" class="live-browser-tab' + (active ? ' active' : '') +
      '" aria-selected="' + active + '" aria-label="' + esc(fullLabel) + '" title="' + esc(fullLabel) +
      '" data-act="filter-live-browser" data-browser="' + esc(browser) + '">' +
      iconHtml +
      (vertical
        ? '<span class="live-rail-count">' + count + '</span>'
        : esc(fullLabel)) +
      '</button>';
  };
  const navHtml = '<nav class="seg live-browser-tabs' + (vertical ? ' vertical' : '') +
    '" role="tablist"' + (vertical ? ' aria-orientation="vertical"' : '') + ' aria-label="按浏览器筛选当前标签">' +
    browserTabButton('', '全部', total, renderIcon('browser', vertical ? 15 : 12)) +
    products.map((browser) => browserTabButton(browser, LIVE_BROWSER_PRODUCT_LABEL[browser], counts.get(browser) ?? 0, renderBrowserMark(browser))).join('') +
    '</nav>';
  const searchHtml = '<label class="search-box live-search">' + renderIcon('search', 13) +
    '<input type="search" data-input="live-query" placeholder="搜索当前标签" aria-label="搜索当前标签" value="' + esc(s.liveQuery) + '" /></label>';
  const toggleTitle = vertical ? '切换为横向浏览器栏' : '切换为竖向浏览器栏';
  const layoutToggleHtml = '<button type="button" class="live-layout-toggle' + (vertical ? ' active' : '') +
    '" data-act="toggle-live-browser-layout" aria-label="' + toggleTitle + '" aria-pressed="' + vertical +
    '" title="' + toggleTitle + '">' + renderIcon(vertical ? 'panelTop' : 'panelLeft', 14) + '</button>';
  let html = vertical
    ? '<div class="live-toolbar vertical">' + searchHtml + layoutToggleHtml + '</div><div class="live-body">' + navHtml
    : '<div class="live-toolbar">' + navHtml + searchHtml + layoutToggleHtml + '</div>';
  const selectedBrowser = s.liveBrowserFilter ? LIVE_BROWSER_PRODUCT_LABEL[s.liveBrowserFilter] : '全部浏览器';
  html += '<div class="list" data-list="live" role="tabpanel" aria-label="' + esc(selectedBrowser) + '当前标签">';
  if (visibleCount === 0) {
    html += s.liveQuery.trim()
      ? '<div class="empty"><strong>没有匹配的标签</strong>试试其他标题、域名或网址。</div>'
      : noWindowSelected
      ? '<div class="empty"><strong>没有选中的窗口</strong>点击上方窗口贴片以显示标签。</div>'
      : s.liveBrowserFilter
      ? '<div class="empty"><strong>该浏览器当前没有在线标签</strong>请选择其他浏览器，或切回“全部”。</div>'
      : '<div class="empty"><strong>当前没有在线标签</strong>浏览器连接仍在线，打开的标签会显示在这里。</div>';
  }
  if (s.acLoadState === 'error') {
    html += '<div class="empty"><strong>' + renderIcon('error', 15) + '自动归档设置读取失败</strong>无法计算倒计时：' + esc(s.acError) + '</div>';
  }
  for (const g of groups) {
    const groupTabCount = g.windows.reduce((sum, window) => sum + window.tabs.length, 0);
    const sourceGroup = groupsBySession.get(g.sessionId)!;
    const excludedWindows = new Set(s.liveWindowExclusions[g.sessionId] ?? []);
    const collapsed = s.collapsedLiveBrowsers.includes(g.sessionId);
    const freezeProg = s.freezingProgress[g.sessionId];
    const freezing = freezeProg !== undefined;
    const freezable = freezableLiveTabs(g.windows);
    const hasDiscarded = g.windows.some((window) => window.tabs.some((tab) => tab.discarded));
    const freezeTitle = freezing
      ? '正在逐个休眠后台网页标签（避免浏览器卡顿）…'
      : freezable.length > 0
      ? '休眠 ' + freezable.length + ' 个后台网页标签以释放内存（含播放中；跳过当前、已休眠、固定、已保持和非网页标签）'
      : hasDiscarded
      ? '可休眠的后台网页标签已全部休眠'
      : '没有可休眠的后台网页标签';
    const freezeLabel = freezing ? '休眠中 ' + freezeProg.done + '/' + freezeProg.total : freezable.length > 0 ? '一键休眠 ' + freezable.length : hasDiscarded ? '已全部休眠' : '一键休眠';
    const browserName = browserLabel(g.browser);
    html += '<div class="group-head browser-head" data-key="browser:' + esc(g.sessionId) + '">' +
      '<button type="button" class="browser-group-toggle" data-act="toggle-live-browser" data-session="' + esc(g.sessionId) + '" aria-expanded="' + !collapsed + '" aria-label="' + (collapsed ? '展开' : '折叠') + esc(browserName) + '标签" title="' + (collapsed ? '展开' : '折叠') + esc(browserName) + '标签">' +
      renderIcon(collapsed ? 'chevronRight' : 'chevronDown', 13) + renderBrowserMark(g.browser) + esc(browserName) +
      ' <span class="win">· ' + g.windows.length + ' 个窗口 · ' + groupTabCount + ' 个标签</span></button>' +
      '<nav class="browser-window-tabs" role="tablist" aria-label="筛选' + esc(browserName) + '窗口">' +
      sourceGroup.windows.map((window) => {
        const active = !excludedWindows.has(window.windowId);
        return '<button type="button" role="tab" class="' + (active ? 'active' : '') + '" aria-selected="' + active + '" data-act="filter-live-window" data-session="' + esc(g.sessionId) + '" data-window-id="' + window.windowId + '" title="窗口 ' + window.windowId + '，' + window.tabs.length + ' 个标签">窗口 ' + window.windowId + '</button>';
      }).join('') +
      '</nav>' +
      '<div class="browser-head-actions">' +
      '<button type="button" class="btn small freeze-browser-btn" data-act="freeze-live-browser" data-session="' + esc(g.sessionId) + '" aria-label="一键休眠' + esc(browserName) + '后台标签" title="' + esc(freezeTitle) + '"' + (!s.tauri || freezing || freezable.length === 0 ? ' disabled' : '') + '>' +
      renderIcon('moon', 12) + '<span>' + esc(freezeLabel) + '</span></button></div></div>';
    if (!collapsed) {
      for (const w of g.windows) {
        const windowKey = g.sessionId + ':' + w.windowId;
        html += '<div class="window-tabs" data-key="window-tabs:' + esc(windowKey) + '">';
        for (const tab of w.tabs) html += renderLiveTabRow(g.sessionId, g.payload, tab, s, nowSec);
        html += '</div>';
      }
    }
  }
  html += vertical ? '</div></div>' : '</div>';
  return html;
}

export function renderLiveTabRow(
  sessionId: string,
  conn: Pick<LiveStatePayload, 'lean_allowed' | 'paused' | 'grace_remaining_secs' | 'sleep_allowed' | 'sleep_grace_remaining_secs' | 'graceSampleAtSec'>,
  tab: LiveTab,
  s: AppState,
  nowSec: number,
): string {
  const b = protectionBadge(tab.protection);
  const title = tab.title || tab.url || '(无标题)';
  let statusBadge = '';
  if (tab.kept) {
    statusBadge = '<span class="badge accent" title="此标签已锁定保持，不会自动关闭">' + renderIcon('lock', 11) + ' 已保持</span>';
  } else if (tab.active) {
    statusBadge = '';
  } else if (tab.protection === 'none') {
    const sinceSample = Math.max(0, nowSec - (conn.graceSampleAtSec ?? nowSec));
    const st = countdownState(tab, {
      lean_allowed: conn.lean_allowed,
      paused: conn.paused || s.ac.paused_until > nowSec,
      sleep_enabled: s.ac.sleep_enabled,
      sleep_allowed: conn.sleep_allowed,
      sleep_grace_remaining_secs: conn.sleep_grace_remaining_secs === undefined
        ? undefined : Math.max(0, conn.sleep_grace_remaining_secs - sinceSample),
      grace_remaining_secs: Math.max(0, conn.grace_remaining_secs - sinceSample),
      enabled: s.ac.enabled,
    }, s.ac.after_seconds, nowSec, s.ac.sleep_after_seconds);
    if (st.kind === 'countdown' || st.kind === 'grace') {
      statusBadge = '<span class="badge countdown" title="' + esc(st.text) + '">' + renderIcon('clock', 11) + ' ' + esc(st.text) + '</span>';
    } else if (st.text) {
      statusBadge = '<span class="badge" title="自动化当前状态">' + esc(st.text) + '</span>';
    }
  } else {
    statusBadge = '<span class="badge ' + b.tone + '" title="' + esc(b.title) + '">' + esc(b.label) + '</span>';
  }
  const tabKey = sessionId + ':' + tab.id;
  const closing = s.closingTabs[tabKey];
  const closingPhase = closing?.phase ?? null;
  let html = '<div class="row-item tab-item' +
    (tab.active ? ' current' : '') +
    (tab.discarded ? ' discarded' : '') +
    (closing ? ' closing' : '') +
    (closingPhase === 'closing' ? ' closing-pending' : '') +
    (closingPhase === 'exiting' ? ' closing-exit' : '') +
    '" data-key="tab:' + esc(tabKey) + '">';
  html += '<button type="button" class="btn small square-action keep-btn' + (tab.kept ? ' kept' : '') + '" data-act="toggle-keep-tab" data-session="' + esc(sessionId) + '" data-tab-id="' + esc(tab.id) + '" aria-label="' + (tab.kept ? '取消保持此标签' : '保持此标签') + '" aria-pressed="' + tab.kept + '" title="' + (tab.kept ? '已保持，点击取消' : '保持此标签，不自动关闭') + '"' + (closingPhase === 'closing' || closingPhase === 'exiting' ? ' disabled' : '') + '>' + renderIcon(tab.kept ? 'lock' : 'lockOpen', 13) + '</button>';
  html += '<div class="row-main"><div class="row-title ellipsis" title="' + esc(title) + '">' +
    (tab.pinned ? '<span class="pinned-mark" title="固定标签">' + renderIcon('pin', 11) + '</span>' : '') +
    (tab.active ? '<span class="badge ok" style="margin-right:4px">当前</span>' : '') +
    esc(title) + '</div>';
  const hostLabel = tab.host || '—';
  const fullUrl = tab.url || tab.host || '—';
  html += '<div class="row-sub">' + statusBadge;
  if (tab.audible && !tab.muted) html += '<span class="badge audible">' + renderIcon('audible', 11) + ' 播放中</span>';
  if (tab.discarded) html += '<span class="badge freeze" title="此标签已休眠以释放内存，点击切换时自动重载">' + renderIcon('moon', 11) + ' 已休眠</span>';
  html += '<button type="button" class="host-copy ellipsis" data-act="copy-tab-url" data-url="' + esc(tab.url) + '" data-preview="' + esc(fullUrl) + '" aria-label="点击复制完整链接">' +
    renderIcon('globe', 11) + ' ' + esc(hostLabel) + '</button>';
  html += '</div></div>';
  const closeActionHtml = !closing
    ? '<button type="button" class="btn small square-action close-tab-btn" data-act="close-tab" data-session="' + esc(sessionId) + '" data-tab-id="' + esc(tab.id) + '" aria-label="关闭此标签页" title="关闭此标签页">' + renderIcon('close', 13) + '</button>'
    : closingPhase === 'countdown'
      ? '<button type="button" class="btn small close-cancel-btn" data-act="cancel-close-tab" data-session="' + esc(sessionId) + '" data-tab-id="' + esc(tab.id) + '" aria-label="取消关闭此标签" title="取消关闭此标签">撤销</button>'
      : '<button type="button" class="btn small close-cancel-btn" data-act="cancel-close-tab" data-session="' + esc(sessionId) + '" data-tab-id="' + esc(tab.id) + '" aria-label="正在关闭此标签" disabled>关闭中</button>';
  html += '<div class="row-action tab-actions">' +
    closeActionHtml +
    '<button type="button" class="btn small" data-act="locate" data-session="' + esc(sessionId) + '" data-tab-id="' + esc(tab.id) + '" title="切换到此标签并聚焦浏览器窗口"' + (closingPhase === 'exiting' ? ' disabled' : '') + '>' + renderIcon('locate', 12) + '切换</button></div>';
  if (closing) {
    const progressClass = closingPhase === 'closing'
      ? 'tab-delete-progress pending'
      : closingPhase === 'exiting'
        ? 'tab-delete-progress done'
        : 'tab-delete-progress';
    const durationStyle = closingPhase === 'countdown'
      ? ' style="animation-duration:' + closing.durationMs + 'ms"'
      : '';
    html += '<span class="tab-delete-track" data-key="del-track:' + esc(tabKey) + '" aria-hidden="true">' +
      '<span class="' + progressClass + '" data-key="del-bar:' + esc(tabKey) + '" data-close-key="' + esc(tabKey) + '" data-phase="' + esc(closing.phase) + '"' + durationStyle + '></span>' +
      '</span>';
  }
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
  html += '<div class="field"><label for="set-whitelist">站点白名单 <span class="hint">（不自动休眠或归档；换行或逗号分隔）</span></label>' +
    '<textarea id="set-whitelist" data-textarea="whitelist" placeholder="example.com, docs.example.com">' + esc(s.ac.whitelist.join('\n')) + '</textarea>' +
    '<div class="row"><button type="button" class="btn-primary small" data-act="save-whitelist"' + (s.acLoadState !== 'ready' || s.acSaving ? ' disabled' : '') + '>' + renderIcon('check', 12) + '保存白名单</button>' +
    '<span data-msg="whitelist"></span></div></div>';

  // 排除站点
  html += '<div class="field"><label for="set-excluded">隐私排除站点 <span class="hint">（不入库、不显示、永不自动关闭）</span></label>' +
    '<textarea id="set-excluded" data-textarea="excluded" placeholder="bank.example.com">' + esc(s.excludedHosts.join('\n')) + '</textarea>' +
    '<div class="row"><button type="button" class="btn-primary small" data-act="save-excluded">' + renderIcon('check', 12) + '保存排除列表</button>' +
    '<span data-msg="excluded"></span></div></div>';

  // 关闭标签方式
  html += '<div class="field"><label>关闭标签方式</label>' +
    '<div data-block="close-mode">' + renderCloseModeBlock(s) + '</div></div>';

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
  html += '<div class="modal-foot"><button type="button" class="btn-ghost" data-act="quit-app">退出并停止采集</button><button type="button" class="btn" data-act="close-modal">关闭</button></div>';
  html += '</div></div>';
  void info;
  return html;
}

export function renderCloseModeBlock(s: AppState): string {
  const animated = s.tabCloseMode === 'animated';
  const hintText = animated
    ? '3 秒进度条，行内可撤销，不弹右下角提醒'
    : '立即关闭，右下角 8 秒内可撤销恢复';
  return '<div class="row">' +
    '<div class="seg" role="group" aria-label="关闭标签方式">' +
    '<button type="button" data-act="set-close-mode" data-mode="animated" class="' + (animated ? 'active' : '') + '" aria-pressed="' + animated + '">动画倒计时</button>' +
    '<button type="button" data-act="set-close-mode" data-mode="instant" class="' + (!animated ? 'active' : '') + '" aria-pressed="' + !animated + '">直接关闭</button>' +
    '</div>' +
    '<span class="hint">' + esc(hintText) + '</span>' +
    '</div>';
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
  html += '<div class="row-actions" style="margin-top:6px"><button type="button" class="btn small" data-act="reveal-data-dir">' + renderIcon('folder', 12) + '打开数据目录</button>' +
    '<button type="button" class="btn-ghost small" data-act="retry-info">' + renderIcon('refresh', 12) + '刷新</button></div>';
  return html;
}

// ---------------- 引导弹窗 ----------------
export function renderGuideStatusText(status: AppState['linkStatus'], connections: number): string {
  if (status === 'live') return '已连接 · 正在与 ' + connections + ' 个浏览器连接同步';
  if (status === 'interrupted') return '曾连接 · 当前已断开';
  return '从未连接 · 尚未检测到扩展';
}
