/**
 * sidepanel/main.ts — 侧边栏 UI（无状态渲染器）
 *
 * 数据全部来自 background 广播的状态快照；本文件只负责渲染与交互。
 * WXT 在 Chromium 构建为 chrome.sidePanel，在 Firefox 构建为 sidebar_action。
 */
import '../../lib/theme.css';
import './style.css';
import { $, escapeHtml, faviconFor, fmtMs, PLACEHOLDER_ICON, send } from '../../lib/ui';
import {
  audibleTabs,
  captureableTabs,
  captureResultText,
  defaultCaptureName,
} from '../../lib/capture-request';
import type { AppState, HostStats, TabSnapshot } from '../../lib/types';

const $$ = (sel: string): HTMLElement[] => [...document.querySelectorAll<HTMLElement>(sel)];

const listEl = $<HTMLElement>('#list');
const searchEl = $<HTMLInputElement>('#search');
const summaryEl = $<HTMLElement>('#summary');
const statsPanelEl = $<HTMLElement>('#stats-panel');
const statsBodyEl = $<HTMLElement>('#stats-body');

interface VisibleRow {
  el: HTMLElement;
  kind: 'tab' | 'host' | 'history';
  tabId: number | null;
  host: string | null;
  url: string | null;
}

let state: AppState = {
  tabs: [],
  stats: { byHost: {}, total: { activeMs: 0, visits: 0 } },
  settings: null,
};
let query = '';
let highlight = -1; // 当前键盘高亮行索引（对应 visibleRows）
let visibleRows: VisibleRow[] = [];
const collapsedGroups = new Set<number>();
let historyResults: { url: string; title: string }[] = []; // 搜索时拉取的浏览器历史

// ---------------- 工具 ----------------

/** frecency 热度分：时长对数 + 次数对数 + 7 天半衰新鲜度 */
function scoreOf(s: HostStats): number {
  const w = state.settings?.weights || { time: 0.45, visits: 0.35, recency: 0.2 };
  return (
    w.time * Math.log2(1 + s.activeMs / 60000) +
    w.visits * Math.log2(1 + s.visits) +
    w.recency * Math.exp(-(Date.now() - (s.lastActiveAt || 0)) / (7 * 86400e3))
  );
}

const byScore = (a: HostStats, b: HostStats) => scoreOf(b) - scoreOf(a);
const byIndex = (a: TabSnapshot, b: TabSnapshot) => a.index - b.index;

// ---------------- 渲染 ----------------

function render() {
  visibleRows = [];
  highlight = -1;
  listEl.innerHTML = '';
  if (query) renderSearch();
  else renderSections();
  refreshVisibleRows();
  renderSummary();
  renderStatsPanel();
  if (!query) scrollToActive();
}

/** 各区块标题 */
function sectionHead(icon: string, text: string, count: number): string {
  return `<div class="section-head">${icon} ${escapeHtml(text)} <span class="count">${count}</span></div>`;
}

function renderSections() {
  const stats = state.stats || { byHost: {}, total: {} };
  const hosts = Object.values(stats.byHost);
  const starred = hosts.filter((s) => s.starred).sort(byScore);
  const pinned = state.tabs.filter((t) => t.pinned).sort(byIndex);
  const topN = state.settings?.topN ?? 10;
  const hot = hosts
    .filter((s) => s.visits > 0 || s.activeMs > 0)
    .sort(byScore)
    .slice(0, topN);

  let html = '';

  if (starred.length) {
    html += sectionHead('⭐', '关注', starred.length);
    html += starred.map((s) => hostRow(s)).join('');
  }
  if (pinned.length) {
    html += sectionHead('📌', '固定', pinned.length);
    html += pinned.map((t) => tabRow(t)).join('');
  }
  if (hot.length) {
    html += sectionHead('🔥', '高频访问', hot.length);
    html += hot.map((s) => hostRow(s)).join('');
  }

  // 按窗口分组渲染非固定标签（含 tabGroups 分组树）
  const byWindow = new Map<number, TabSnapshot[]>();
  for (const t of state.tabs) {
    if (t.pinned) continue;
    if (!byWindow.has(t.windowId)) byWindow.set(t.windowId, []);
    byWindow.get(t.windowId)!.push(t);
  }
  const wins = [...byWindow.keys()].sort((a, b) => a - b);
  if (!wins.length && !html) {
    listEl.innerHTML = `<div class="empty-hint">暂无标签页<br/>打开一些页面后再来看看吧</div>`;
    return;
  }
  for (const winId of wins) {
    const tabs = byWindow.get(winId)!.sort(byIndex);
    html += sectionHead('🪟', `窗口 ${winId}`, tabs.length);
    html += windowTabsHtml(tabs);
  }
  listEl.innerHTML = html;
}

/** 一个窗口内的分组树：tabGroups 分组 + 未分组标签 */
function windowTabsHtml(tabs: TabSnapshot[]): string {
  const groups = new Map<number, TabSnapshot[]>();
  const loose: TabSnapshot[] = [];
  for (const t of tabs) {
    if (t.groupId !== -1) {
      if (!groups.has(t.groupId)) groups.set(t.groupId, []);
      groups.get(t.groupId)!.push(t);
    } else {
      loose.push(t);
    }
  }
  let html = '';
  for (const [gid, gtabs] of groups) {
    const sample = gtabs[0];
    if (!sample) continue;
    const collapsed = collapsedGroups.has(gid);
    html += `<div class="group-title" data-gid="${gid}">
      <span class="caret">${collapsed ? '▶' : '▼'}</span>
      <span class="dot" style="background: var(--tabgroup-${escapeHtml(sample.groupColor || 'grey')}, #7a7f92)"></span>
      <span>${escapeHtml(sample.groupTitle || '未命名分组')}</span>
      <span class="count">${gtabs.length}</span>
    </div>`;
    if (!collapsed) html += gtabs.sort(byIndex).map((t) => tabRow(t)).join('');
  }
  html += loose.sort(byIndex).map((t) => tabRow(t)).join('');
  return html;
}

function tabRow(t: TabSnapshot): string {
  const badges: string[] = [];
  if (t.audible) badges.push('🔊');
  if (t.discarded) badges.push('🌙');
  if (t.muted) badges.push('🔇');
  const discardButton = import.meta.env.FIREFOX
    ? ''
    : `<button data-act="discard" title="${t.active ? '活动标签无法休眠' : '休眠以释放内存'}" ${t.discarded || t.active ? 'disabled' : ''}>🌙</button>`;
  return `
  <div class="row ${t.active ? 'active' : ''}" data-kind="tab" data-id="${t.id}" data-host="${escapeHtml(t.host)}" title="${escapeHtml(t.url)}">
    <img class="favicon" src="${escapeHtml(faviconFor(t.url, t.favIconUrl))}" alt="" />
    <span class="title">${escapeHtml(t.title)}</span>
    <span class="host">${escapeHtml(t.host)}</span>
    <span class="badges">${badges.join(' ')}</span>
    <span class="actions">
      ${t.host ? `<button data-act="star" title="关注/取消关注">☆</button>` : ''}
      <button data-act="pin" title="固定/取消固定">${t.pinned ? '📌' : '📍'}</button>
      ${discardButton}
      <button data-act="close" class="danger" title="关闭">✕</button>
    </span>
  </div>`;
}

function hostRow(s: HostStats): string {
  const star = s.starred ? '★' : '☆';
  return `
  <div class="row" data-kind="host" data-host="${escapeHtml(s.host)}" title="${escapeHtml(s.lastUrl || s.host)}">
    <img class="favicon" src="${escapeHtml(faviconFor(s.lastUrl || `https://${s.host}`, s.favIconUrl))}" alt="" />
    <span class="title">${escapeHtml(s.title || s.host)}</span>
    <span class="host">${escapeHtml(s.host)}</span>
    <span class="meta">${s.visits}次 · ${fmtMs(s.activeMs)}</span>
    <span class="actions">
      <button data-act="star" class="${s.starred ? 'starred' : ''}" title="关注/取消关注">${star}</button>
    </span>
  </div>`;
}

/** 从 URL 取 hostname（历史记录行展示用） */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/** 新标签打开历史 URL */
function openHistory(url: string) {
  void browser.tabs.create({ url }).catch(() => {});
}

/** 搜索浏览器历史（扩展已声明 history 权限）；失败时清空 */
async function fetchHistory(q: string) {
  if (!q) {
    historyResults = [];
    return;
  }
  try {
    const items = await browser.history.search({ text: q, maxResults: 20, startTime: 0 });
    historyResults = (items as any[])
      .filter((it) => it.url && /^https?:/i.test(it.url))
      .map((it) => ({ url: it.url as string, title: (it.title as string) || it.url }));
  } catch {
    historyResults = [];
  }
}

function historyRow(h: { url: string; title: string }): string {
  return `
  <div class="row" data-kind="history" data-url="${escapeHtml(h.url)}" title="${escapeHtml(h.url)}">
    <img class="favicon" src="${escapeHtml(faviconFor(h.url))}" alt="" />
    <span class="title">${escapeHtml(h.title)}</span>
    <span class="host">${escapeHtml(hostOf(h.url))}</span>
    <span class="meta">历史</span>
    <span class="actions">
      <button data-act="open-history" title="新标签打开">↗</button>
    </span>
  </div>`;
}

function renderSearch() {
  const matched = state.tabs
    .filter((t) => (t.title + ' ' + t.url + ' ' + t.host).toLowerCase().includes(query))
    .sort(byIndex);

  if (!matched.length && !historyResults.length) {
    listEl.innerHTML = `<div class="empty-hint">没有匹配 "${escapeHtml(query)}" 的标签或历史</div>`;
    return;
  }

  let html = sectionHead('🔍', '搜索结果', matched.length) + matched.map((t) => tabRow(t)).join('');

  if (historyResults.length) {
    html += sectionHead('🕘', '历史记录', historyResults.length);
    html += historyResults.map((h) => historyRow(h)).join('');
  } else if (query) {
    html += `<div class="empty-hint">正在搜索历史记录…</div>`;
  }

  listEl.innerHTML = html;
}

function renderSummary() {
  const stats = state.stats || { total: {} };
  summaryEl.textContent = `${state.tabs.length} 个标签 · 累计活跃 ${fmtMs(stats.total.activeMs || 0)}`;
}

function renderStatsPanel() {
  if (statsPanelEl.classList.contains('hidden')) return;
  const entries = Object.values(state.stats.byHost).sort(byScore).slice(0, 10);
  const max = Math.max(...entries.map((s) => scoreOf(s)), 1e-6);
  if (!entries.length) {
    statsBodyEl.innerHTML = `<div class="empty-hint">暂无统计数据，用一会儿浏览器再来看看</div>`;
    return;
  }
  statsBodyEl.innerHTML = entries
    .map(
      (s) => `
    <div class="stat-item">
      <div class="stat-row">
        <span class="stat-title">${escapeHtml(s.title || s.host)}</span>
        <span class="stat-num">${s.visits}次 · ${fmtMs(s.activeMs)}</span>
      </div>
      <div class="stat-bar"><i style="width:${((scoreOf(s) / max) * 100).toFixed(1)}%"></i></div>
    </div>`,
    )
    .join('');
}

function scrollToActive() {
  const el = listEl.querySelector<HTMLElement>('.row.active');
  if (el) el.scrollIntoView({ block: 'nearest' });
}

// ---------------- 交互 ----------------

function refreshVisibleRows() {
  visibleRows = $$('#list .row').map((el) => ({
    el,
    kind: (el.dataset.kind as 'tab' | 'host' | 'history') || 'tab',
    tabId: el.dataset.id ? Number(el.dataset.id) : null,
    host: el.dataset.host || null,
    url: el.dataset.url || null,
  }));
}

function moveHighlight(delta: number) {
  if (!visibleRows.length) return;
  if (highlight < 0) {
    highlight = delta > 0 ? 0 : visibleRows.length - 1;
  } else {
    highlight = (highlight + delta + visibleRows.length) % visibleRows.length;
  }
  visibleRows.forEach((r, i) => r.el.classList.toggle('highlighted', i === highlight));
  const el = visibleRows[highlight]?.el;
  if (el) el.scrollIntoView({ block: 'nearest' });
}

function activateRow(row?: VisibleRow) {
  if (!row) return;
  if (row.kind === 'tab') void send('activate-tab', { tabId: row.tabId }).catch(() => {});
  else if (row.kind === 'history') openHistory(row.url || '');
  else void send('activate-or-open', { host: row.host }).catch(() => {});
}

function handleAction(act: string | undefined, data: DOMStringMap) {
  const host = data.host || null;
  const tabId = data.id ? Number(data.id) : null;
  switch (act) {
    case 'star':
      if (host) void send('toggle-star', { host }).catch(() => {});
      break;
    case 'pin':
      if (tabId !== null) void send('toggle-pin', { tabId }).catch(() => {});
      break;
    case 'discard':
      if (tabId !== null) void send('discard-tab', { tabId }).catch(() => {});
      break;
    case 'close':
      if (tabId !== null) void send('close-tab', { tabId }).catch(() => {});
      break;
    case 'open-history':
      if (data.url) openHistory(data.url);
      break;
  }
}

// favicon 加载失败时兜底为占位图标（error 事件不冒泡，需捕获阶段监听；
// 内联 onerror 会被扩展页 CSP 拦截，故用 JS 监听）
listEl.addEventListener(
  'error',
  (e) => {
    const img = e.target as HTMLElement | null;
    if (img && img.classList.contains('favicon')) {
      img.setAttribute('src', PLACEHOLDER_ICON);
    }
  },
  true,
);

listEl.addEventListener('click', (e) => {
  const target = e.target as HTMLElement | null;
  if (!target) return;
  const btn = target.closest<HTMLElement>('[data-act]');
  const rowEl = target.closest<HTMLElement>('.row');
  const groupEl = target.closest<HTMLElement>('.group-title');
  if (btn && rowEl) {
    e.stopPropagation();
    handleAction(btn.dataset.act, rowEl.dataset);
    return;
  }
  if (groupEl) {
    const gid = Number(groupEl.dataset.gid);
    if (collapsedGroups.has(gid)) collapsedGroups.delete(gid);
    else collapsedGroups.add(gid);
    render();
    return;
  }
  if (rowEl) {
    const row = visibleRows.find((r) => r.el === rowEl);
    if (row) activateRow(row);
  }
});

searchEl.addEventListener('input', () => {
  query = searchEl.value.trim().toLowerCase();
  historyResults = [];
  render();
  if (query) {
    void fetchHistory(query).then(() => {
      // 仅当输入仍为同一查询时才用结果重绘，避免快速输入时的竞态
      if (searchEl.value.trim().toLowerCase() === query) render();
    });
  }
});

document.addEventListener('keydown', (e) => {
  // Ctrl/Cmd+K：聚焦搜索
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    searchEl.focus();
    searchEl.select();
    return;
  }
  // 关闭当前高亮标签：Ctrl/Cmd+W
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'w') {
    e.preventDefault();
    const row = visibleRows[highlight];
    if (row && row.kind === 'tab') void send('close-tab', { tabId: row.tabId }).catch(() => {});
    return;
  }
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    moveHighlight(1);
    return;
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    moveHighlight(-1);
    return;
  }
  if (e.key === 'Enter') {
    e.preventDefault();
    activateRow(visibleRows[highlight]);
    return;
  }
  if (e.key === 'Escape') {
    searchEl.value = '';
    query = '';
    render();
    return;
  }
});

// 票据 07：一键收纳当前窗口 —— 本 Profile 当前窗口的可收纳标签经伴侣桥
// 存入桌面资料库，落库确认后才关闭原标签；结果（含部分失败）如实呈现。
const captureLineEl = $<HTMLElement>('#capture-line');
let captureLineTimer: ReturnType<typeof setTimeout> | null = null;
let capturing = false;

/** 构建目标 → 批次名里的浏览器范围文案（与桌面端来源标签一致）。 */
function browserLabel(): string {
  const b = import.meta.env.BROWSER;
  return b === 'edge' ? 'Edge' : b === 'firefox' ? 'Firefox' : 'Chrome';
}

function showCaptureLine(text: string, sticky = false) {
  captureLineEl.textContent = text;
  captureLineEl.classList.remove('hidden');
  if (captureLineTimer) clearTimeout(captureLineTimer);
  captureLineTimer = null;
  if (!sticky) {
    captureLineTimer = setTimeout(() => captureLineEl.classList.add('hidden'), 6000);
  }
}

async function runWindowCapture() {
  if (capturing) return;
  // 侧边栏的 currentWindow 即面板所在窗口（本 Profile 的当前窗口）
  const win = await browser.windows.getCurrent().catch(() => null);
  if (!win || typeof win.id !== 'number') {
    showCaptureLine('无法确定当前窗口');
    return;
  }
  const tabs = captureableTabs(state.tabs.filter((t) => t.windowId === win.id));
  if (!tabs.length) {
    showCaptureLine('当前窗口没有可收纳的标签（置顶与内部页不参与）');
    return;
  }
  // 播放音频的标签必须先确认（spec「Selection behavior」）
  const audible = audibleTabs(tabs);
  if (
    audible.length &&
    !confirm(`当前窗口有 ${audible.length} 个正在播放音频的标签，仍要收纳并关闭吗？`)
  ) {
    return;
  }
  capturing = true;
  showCaptureLine(`正在收纳 ${tabs.length} 个标签…`, true);
  try {
    const res = await send('capture-window', {
      windowId: win.id,
      requestId: crypto.randomUUID(),
      name: defaultCaptureName(tabs.length, browserLabel(), new Date()),
    });
    if (res?.ok) {
      showCaptureLine(captureResultText(res.result ?? res));
    } else {
      showCaptureLine(`收纳失败：${res?.error || '桌面端无响应'}`);
    }
  } catch (e) {
    showCaptureLine(`收纳失败：${String(e)}`);
  } finally {
    capturing = false;
  }
}

$<HTMLElement>('#btn-capture').addEventListener('click', () => void runWindowCapture());

$<HTMLElement>('#btn-home').addEventListener('click', () => {
  // 在新标签页打开快捷访问页（不顶掉当前正在看的页面）
  void browser.tabs.create({ url: browser.runtime.getURL('/newtab.html') }).catch(() => {});
});

$<HTMLElement>('#btn-options').addEventListener('click', () => {
  void send('open-options').catch(() => {});
});

$<HTMLElement>('#btn-stats').addEventListener('click', () => {
  statsPanelEl.classList.toggle('hidden');
  renderStatsPanel();
});

$<HTMLElement>('#btn-stats-close').addEventListener('click', () => {
  statsPanelEl.classList.add('hidden');
});

$<HTMLElement>('#btn-clear').addEventListener('click', () => {
  void (async () => {
    if (!confirm('确定清空所有高频统计数据吗？（关注列表会保留）')) return;
    try {
      await send('clear-stats');
    } catch {
      // 下一次 state 广播会刷新界面，失败不打断交互
    }
  })();
});

// ---------------- 启动 ----------------

browser.runtime.onMessage.addListener((msg: any) => {
  if (msg && msg.type === 'state') {
    state = msg as AppState;
    render();
  }
});

void (async function init() {
  try {
    const res = await send('get-state');
    if (res && res.ok) state = res as AppState;
  } catch {
    // background 可能尚未就绪；其后的 state 广播仍会完成首次渲染
  }
  render();
  searchEl.focus();
})();
