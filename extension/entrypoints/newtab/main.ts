/**
 * newtab/main.ts — 快捷访问页（覆盖浏览器新标签页）
 *
 * 覆盖 WXT 自动识别 entrypoints/newtab/ → chrome_url_overrides.newtab（多浏览器）。
 * 数据全部来自 background 广播的状态快照（state）与 get-state 拉取；本文件只负责渲染与交互。
 *
 * 对应 ticket：
 *  - 02 骨架：订阅状态广播、窗口 chips 筛选、空状态
 *  - 03 域名分组：跨窗口按 host 合并、组/组内排序、浏览器内部页兜底、折叠/展开
 *  - 04 视图与偏好：方格/列表切换，偏好与折叠状态持久化到独立键 homePrefs
 *  - 05 交互：hover 关闭/固定/静音、右键菜单（冻结/关注/复制链接）、方向键+回车导航
 *  - 06 Firefox 引导横幅
 */
import '../../lib/theme.css';
import './style.css';
import { $, escapeHtml, faviconFor, PLACEHOLDER_ICON, send } from '../../lib/ui';
import type { AppState, TabSnapshot } from '../../lib/types';
import {
  CATEGORY_STORAGE_KEY,
  categoryIcon,
  categoryList,
  categoryOf,
  UNCATEGORIZED,
} from '../../lib/categories';
import type { CategoryStore } from '../../lib/categories';

const contentEl = $<HTMLElement>('#content');
const winChipsEl = $<HTMLElement>('#win-chips');
const viewSegEl = $<HTMLElement>('#view-seg');
const groupingSegEl = $<HTMLElement>('#grouping-seg');
const ctxMenu = $<HTMLElement>('#ctx-menu');
const ffBanner = $<HTMLElement>('#ff-banner');

/** 本页自身（新标签页）的 URL——不出现在标签列表里，避免自指噪音 */
const OWN_NEWTAB_URL = browser.runtime.getURL('/newtab.html');
/** 无 host 页面（chrome://、about: 等）的兜底分组 key */
const INTERNAL_KEY = '__browser_internal__';
const INTERNAL_GLYPH = '🧭';
/** 快捷访问页偏好存储键（独立于 sidepanel 的 settings，互不影响） */
const PREFS_KEY = 'homePrefs';

interface HomePrefs {
  view: 'grid' | 'list';
  grouping: 'domain' | 'functional';
  collapsed: string[];
  ffBannerDismissed?: boolean;
}

const DEFAULT_PREFS: HomePrefs = { view: 'grid', grouping: 'domain', collapsed: [] };

interface TabGroup {
  key: string; // host / 分类名 / INTERNAL_KEY（分组持久化折叠状态的键）
  label: string;
  host: string | null; // null → 浏览器内部页兜底组 / 功能分类组
  tabs: TabSnapshot[];
  lastAccessAt: number;
}

let state: AppState = {
  tabs: [],
  stats: { byHost: {}, total: { activeMs: 0, visits: 0 } },
  settings: null,
};
let prefs: HomePrefs = { ...DEFAULT_PREFS, collapsed: [] };
let catStore: CategoryStore = { overrides: {}, userCategories: [] };
let windowFilter: number | 'all' = 'all';
let highlight = -1; // 当前键盘高亮卡片下标（对应 visibleCards）
let visibleCards: HTMLElement[] = [];
let ctxTab: TabSnapshot | null = null;

// ---------------- 工具 ----------------

// ---------------- 分组模型 ----------------

function isOwnPage(t: TabSnapshot): boolean {
  return t.url === OWN_NEWTAB_URL;
}

/** 分组收尾：聚合组内最近访问时间、组内排序；组间按传入的 rank 排序 */
function finalizeGroups(groups: TabGroup[], rank: (a: TabGroup, b: TabGroup) => number): TabGroup[] {
  for (const g of groups) {
    g.lastAccessAt = Math.max(0, ...g.tabs.map((t) => t.lastAccessAt || 0));
    g.tabs.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      const byAccess = (b.lastAccessAt || 0) - (a.lastAccessAt || 0);
      if (byAccess !== 0) return byAccess;
      return a.index - b.index;
    });
  }
  groups.sort(rank);
  return groups;
}

/** 全部标签 → 域名分组（同名 host 跨窗口合并）；组排序：最近访问降序，并列按名字母序 */
function buildDomainGroups(tabs: TabSnapshot[]): TabGroup[] {
  const byKey = new Map<string, TabGroup>();
  const ensure = (key: string, label: string, host: string | null): TabGroup => {
    let g = byKey.get(key);
    if (!g) {
      g = { key, label, host, tabs: [], lastAccessAt: 0 };
      byKey.set(key, g);
    }
    return g;
  };
  for (const t of tabs) {
    if (isOwnPage(t)) continue;
    ensure(t.host || INTERNAL_KEY, t.host || '浏览器内部页', t.host || null).tabs.push(t);
  }
  return finalizeGroups(
    [...byKey.values()],
    (a, b) => b.lastAccessAt - a.lastAccessAt || a.label.localeCompare(b.label),
  );
}

/** 全部标签 → 功能分类分组（host 归属分类；未收录/未手动归类的进「未分类」）；「未分类」恒排最后 */
function buildCategoryGroups(tabs: TabSnapshot[]): TabGroup[] {
  const byKey = new Map<string, TabGroup>();
  const ensure = (key: string): TabGroup => {
    let g = byKey.get(key);
    if (!g) {
      g = { key, label: key, host: null, tabs: [], lastAccessAt: 0 };
      byKey.set(key, g);
    }
    return g;
  };
  for (const t of tabs) {
    if (isOwnPage(t)) continue;
    const cat = categoryOf(t.host, catStore);
    ensure(cat).tabs.push(t);
  }
  return finalizeGroups([...byKey.values()], (a, b) => {
    if (a.label === UNCATEGORIZED) return 1;
    if (b.label === UNCATEGORIZED) return -1;
    return b.lastAccessAt - a.lastAccessAt;
  });
}

function buildGroups(tabs: TabSnapshot[]): TabGroup[] {
  return prefs.grouping === 'functional' ? buildCategoryGroups(tabs) : buildDomainGroups(tabs);
}

// ---------------- 渲染 ----------------

function render() {
  const winIds = [...new Set(state.tabs.map((t) => t.windowId))].sort((a, b) => a - b);
  if (windowFilter !== 'all' && !winIds.includes(windowFilter)) windowFilter = 'all';
  renderChips(winIds);
  const filtered =
    windowFilter === 'all' ? state.tabs : state.tabs.filter((t) => t.windowId === windowFilter);
  const groups = buildGroups(filtered);
  renderContent(groups);
  resetHighlight();
}

function renderChips(winIds: number[]) {
  const chips = [
    `<button class="chip ${windowFilter === 'all' ? 'active' : ''}" data-win="all">全部</button>`,
  ];
  for (const id of winIds) {
    chips.push(
      `<button class="chip ${windowFilter === id ? 'active' : ''}" data-win="${id}">窗口 ${id}</button>`,
    );
  }
  winChipsEl.innerHTML = chips.join('');
}

function renderContent(groups: TabGroup[]) {
  if (!groups.length) {
    contentEl.innerHTML = `<div class="empty-hint">暂无标签<br/>打开一些页面，它们会自动出现在这里</div>`;
    return;
  }
  contentEl.className = prefs.view === 'list' ? 'view-list' : 'view-grid';
  contentEl.innerHTML = groups.map(groupHtml).join('');
}

function groupHtml(g: TabGroup): string {
  const collapsed = prefs.collapsed.includes(g.key);
  const sample = g.tabs[0];
  if (!sample) return '';
  let icon: string;
  if (prefs.grouping === 'functional') {
    icon = `<span class="gicon">${categoryIcon(g.label)}</span>`;
  } else if (g.host) {
    icon = `<img class="favicon" src="${escapeHtml(faviconFor(sample.url, sample.favIconUrl))}" alt="" />`;
  } else {
    icon = `<span class="gicon">${INTERNAL_GLYPH}</span>`;
  }
  const body = collapsed
    ? ''
    : `<div class="cards">${g.tabs.map((t) => tabCard(t)).join('')}</div>`;
  return `<section class="group" data-key="${escapeHtml(g.key)}">
    <header class="group-head" data-key="${escapeHtml(g.key)}">
      <span class="caret">${collapsed ? '▶' : '▼'}</span>
      ${icon}
      <span class="glabel">${escapeHtml(g.label)}</span>
      <span class="count">${g.tabs.length} 个标签</span>
    </header>
    ${body}
  </section>`;
}

function tabCard(t: TabSnapshot): string {
  const badges: string[] = [];
  if (t.audible) badges.push('🔊');
  if (t.discarded) badges.push('❄');
  if (t.muted) badges.push('🔇');
  const cls = [
    t.active ? 'active' : '',
    t.discarded ? 'discarded' : '',
    t.host ? '' : 'internal',
  ]
    .filter(Boolean)
    .join(' ');
  return `
  <div class="card ${cls}" data-id="${t.id}" data-host="${escapeHtml(t.host)}" data-url="${escapeHtml(t.url)}" title="${escapeHtml(t.url)}">
    <img class="favicon" src="${escapeHtml(faviconFor(t.url, t.favIconUrl))}" alt="" />
    <div class="card-main">
      <div class="card-title">${escapeHtml(t.title)}</div>
      <div class="card-sub">${escapeHtml(t.host || '浏览器内部页')}</div>
    </div>
    <span class="badges">${badges.join(' ')}</span>
    <span class="actions">
      <button data-act="pin" title="${t.pinned ? '取消固定' : '固定'}">${t.pinned ? '📌' : '📍'}</button>
      <button data-act="mute" title="${t.muted ? '取消静音' : '静音'}">${t.muted ? '🔇' : '🔊'}</button>
      <button data-act="close" class="danger" title="关闭">✕</button>
    </span>
  </div>`;
}

function resetHighlight() {
  highlight = -1;
  visibleCards = [...contentEl.querySelectorAll<HTMLElement>('.card')];
}

// ---------------- 偏好持久化（homePrefs） ----------------

async function loadPrefs() {
  try {
    const stored = await browser.storage.local.get(PREFS_KEY);
    const p = stored[PREFS_KEY] as Partial<HomePrefs> | undefined;
    if (p && (p.view === 'grid' || p.view === 'list')) {
      prefs = {
        view: p.view,
        grouping: p.grouping === 'functional' ? 'functional' : 'domain',
        collapsed: Array.isArray(p.collapsed) ? p.collapsed : [],
        ffBannerDismissed: !!p.ffBannerDismissed,
      };
    }
  } catch {
    // 读取失败用默认偏好即可
  }
}

function savePrefs() {
  void browser.storage.local.set({ [PREFS_KEY]: prefs }).catch(() => {});
}

// ---------------- 功能分类归属（tabCategories） ----------------

async function loadCategories() {
  try {
    const stored = await browser.storage.local.get(CATEGORY_STORAGE_KEY);
    const c = stored[CATEGORY_STORAGE_KEY] as Partial<CategoryStore> | undefined;
    if (c) {
      catStore = {
        overrides:
          c.overrides && typeof c.overrides === 'object'
            ? (c.overrides as Record<string, string>)
            : {},
        userCategories: Array.isArray(c.userCategories)
          ? c.userCategories.filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
          : [],
      };
    }
  } catch {
    // 读取失败用空映射即可
  }
}

function saveCategories() {
  void browser.storage.local.set({ [CATEGORY_STORAGE_KEY]: catStore }).catch(() => {});
}

/** 把 host 归入分类（传「未分类」= 取消归属） */
function assignCategory(host: string, cat: string) {
  if (cat === UNCATEGORIZED) delete catStore.overrides[host];
  else catStore.overrides[host] = cat;
  saveCategories();
  hideCtxMenu();
  render();
}

/** 新建分类并立刻把 host 归入 */
function addCategory(host: string, name: string) {
  if (!catStore.userCategories.includes(name)) catStore.userCategories.push(name);
  catStore.overrides[host] = name;
  saveCategories();
  hideCtxMenu();
  render();
}

// ---------------- 交互 ----------------

function activateCard(card: HTMLElement) {
  void send('activate-tab', { tabId: Number(card.dataset.id) }).catch(() => {});
}

function handleAction(act: string, card: HTMLElement) {
  const tabId = Number(card.dataset.id);
  switch (act) {
    case 'pin':
      void send('toggle-pin', { tabId }).catch(() => {});
      break;
    case 'mute':
      void send('toggle-mute', { tabId }).catch(() => {});
      break;
    case 'close':
      void send('close-tab', { tabId }).catch(() => {});
      break;
  }
}

function toggleCollapse(key: string) {
  const i = prefs.collapsed.indexOf(key);
  if (i >= 0) prefs.collapsed.splice(i, 1);
  else prefs.collapsed.push(key);
  savePrefs();
  render();
}

// favicon 加载失败兜底为占位图标（error 事件不冒泡，需捕获阶段监听）
contentEl.addEventListener(
  'error',
  (e) => {
    const img = e.target as HTMLElement | null;
    if (img && img.classList.contains('favicon')) {
      img.setAttribute('src', PLACEHOLDER_ICON);
    }
  },
  true,
);

contentEl.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  const btn = target.closest<HTMLElement>('[data-act]');
  const card = target.closest<HTMLElement>('.card');
  const head = target.closest<HTMLElement>('.group-head');
  if (btn && card) {
    e.stopPropagation();
    void handleAction(btn.dataset.act!, card);
    return;
  }
  if (head) {
    toggleCollapse(head.dataset.key!);
    return;
  }
  if (card) activateCard(card);
});

// ---------------- 右键菜单 ----------------

function hideCtxMenu() {
  ctxMenu.classList.add('hidden');
  ctxTab = null;
}

function showCtxMenu(card: HTMLElement, x: number, y: number) {
  const tab = state.tabs.find((t) => t.id === Number(card.dataset.id));
  if (!tab) return;
  const starred = tab.host ? !!state.stats.byHost[tab.host]?.starred : false;
  // 冻结：Firefox 无 tabs.discard；已冻结的标签“解冻”= 点击卡片激活，故不重复提供该项
  const freezeItem =
    !import.meta.env.FIREFOX && !tab.discarded
      ? `<button class="ctx-item" data-ctx="discard" ${tab.active ? 'disabled' : ''}>冻结（释放内存）</button>`
      : '';
  ctxMenu.innerHTML = `
    ${freezeItem}
    ${tab.host ? `<button class="ctx-item" data-ctx="star">${starred ? '取消关注' : `关注 ${escapeHtml(tab.host)}`}</button>` : ''}
    ${tab.host ? '<button class="ctx-item" data-ctx="categorize">分类到…</button>' : ''}
    <button class="ctx-item" data-ctx="copy">复制链接</button>
  `;
  ctxTab = tab;
  ctxMenu.classList.remove('hidden');
  ctxMenu.style.left = '0px';
  ctxMenu.style.top = '0px';
  const rect = ctxMenu.getBoundingClientRect();
  ctxMenu.style.left = `${Math.max(4, Math.min(x, innerWidth - rect.width - 4))}px`;
  ctxMenu.style.top = `${Math.max(4, Math.min(y, innerHeight - rect.height - 4))}px`;
}

/** 把右键菜单原地切换为「分类到…」选择器（分类列表 + 新建分类） */
function showCategoryPicker(tab: TabSnapshot) {
  const cur = categoryOf(tab.host!, catStore);
  ctxMenu.innerHTML = `
    <div class="ctx-head">${escapeHtml(tab.host!)} 归类到…</div>
    ${categoryList(catStore)
      .map(
        (c) =>
          `<button class="ctx-item ${c === cur ? 'current' : ''}" data-cat="${escapeHtml(c)}">${
            c === cur ? '✓ ' : ''
          }${escapeHtml(c)}</button>`,
      )
      .join('')}
    <div class="ctx-new">
      <input id="new-cat" type="text" placeholder="新建分类…" maxlength="12" />
      <button class="ctx-item" data-new-cat>添加</button>
    </div>
  `;
  ctxMenu.classList.remove('hidden');
  const input = $<HTMLInputElement>('#new-cat');
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') addCategory(tab.host!, input.value.trim());
  });
  setTimeout(() => input.focus(), 0);
}

// 卡片右键打开菜单（其余区域保留浏览器默认菜单）
contentEl.addEventListener('contextmenu', (e) => {
  const card = (e.target as HTMLElement).closest<HTMLElement>('.card');
  if (!card) return;
  e.preventDefault();
  showCtxMenu(card, e.clientX, e.clientY);
});

ctxMenu.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  const catBtn = target.closest<HTMLElement>('[data-cat]');
  const newBtn = target.closest<HTMLElement>('[data-new-cat]');
  const item = target.closest<HTMLElement>('[data-ctx]');
  if (!ctxTab) return;
  const tab = ctxTab;
  if (catBtn && tab.host) {
    assignCategory(tab.host, catBtn.dataset.cat!);
    return;
  }
  if (newBtn && tab.host) {
    const input = $<HTMLInputElement>('#new-cat');
    const name = input.value.trim();
    if (name) addCategory(tab.host, name);
    return;
  }
  if (!item) return;
  switch (item.dataset.ctx) {
    case 'discard':
      hideCtxMenu();
      void send('discard-tab', { tabId: tab.id }).catch(() => {});
      break;
    case 'star':
      hideCtxMenu();
      if (tab.host) void send('toggle-star', { host: tab.host }).catch(() => {});
      break;
    case 'categorize':
      if (tab.host) showCategoryPicker(tab); // 原地切换为选择器，ctxTab 保持，选择器点击继续走本监听
      break;
    case 'copy':
      hideCtxMenu();
      void copyUrl(tab.url).catch(() => {});
      break;
  }
});

async function copyUrl(url: string) {
  try {
    await navigator.clipboard.writeText(url);
  } catch {
    // 兜底：textarea + execCommand（扩展页一般为安全上下文，正常走不到）
    const ta = document.createElement('textarea');
    ta.value = url;
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
    } catch {
      // 忽略复制失败
    }
    ta.remove();
  }
}

winChipsEl.addEventListener('click', (e) => {
  const chip = (e.target as HTMLElement).closest<HTMLElement>('[data-win]');
  if (!chip) return;
  windowFilter = chip.dataset.win === 'all' ? 'all' : Number(chip.dataset.win);
  render();
});

viewSegEl.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-view]');
  if (!btn) return;
  prefs.view = (btn.dataset.view as 'grid' | 'list') || 'grid';
  savePrefs();
  syncViewSeg();
  render();
});

groupingSegEl.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-grouping]');
  if (!btn) return;
  prefs.grouping = btn.dataset.grouping === 'functional' ? 'functional' : 'domain';
  savePrefs();
  syncGroupingSeg();
  render();
});

function syncViewSeg() {
  for (const btn of viewSegEl.querySelectorAll<HTMLElement>('button[data-view]')) {
    btn.classList.toggle('active', btn.dataset.view === prefs.view);
  }
}

function syncGroupingSeg() {
  for (const btn of groupingSegEl.querySelectorAll<HTMLElement>('button[data-grouping]')) {
    btn.classList.toggle('active', btn.dataset.grouping === prefs.grouping);
  }
}

// 点击页面其它位置 / 滚屏时收起右键菜单
// 注意：菜单内容可能在被点击的同一轮 click 传播中整体替换（如「分类到…」选择器），
// 此时 e.target 已被 detach，contains 判断失效——故用 pointerdown 时刻记录命中菜单
// （pointerdown 总是先于 click，且发生在内容替换之前）。
let menuPointerDown = false;
document.addEventListener('pointerdown', (e) => {
  menuPointerDown = ctxMenu.contains(e.target as Node);
});
document.addEventListener('click', (e) => {
  if (!ctxMenu.classList.contains('hidden') && !menuPointerDown) hideCtxMenu();
  menuPointerDown = false;
});
document.addEventListener('scroll', () => {
  if (!ctxMenu.classList.contains('hidden')) hideCtxMenu();
});

// ---------------- 键盘导航（无搜索框；方向键 + 回车） ----------------

function moveHighlight(delta: number) {
  if (!visibleCards.length) return;
  if (highlight < 0) {
    highlight = delta > 0 ? 0 : visibleCards.length - 1;
  } else {
    highlight = (highlight + delta + visibleCards.length) % visibleCards.length;
  }
  visibleCards.forEach((c, i) => c.classList.toggle('highlighted', i === highlight));
  const el = visibleCards[highlight];
  if (el) el.scrollIntoView({ block: 'nearest' });
}

document.addEventListener('keydown', (e) => {
  if (!ctxMenu.classList.contains('hidden') && e.key === 'Escape') {
    hideCtxMenu();
    return;
  }
  // 焦点在菜单内（如「新建分类」输入框）时不劫持方向键/回车，避免吞掉输入操作
  if (ctxMenu.contains(document.activeElement)) return;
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
    const el = visibleCards[highlight];
    if (el) activateCard(el);
  }
});

// ---------------- Firefox 引导横幅（T6） ----------------

function renderFfBanner() {
  if (!import.meta.env.FIREFOX) return;
  if (prefs.ffBannerDismissed) return;
  ffBanner.classList.remove('hidden');
}

$<HTMLElement>('#btn-ff-settings').addEventListener('click', () => {
  void browser.tabs.create({ url: 'about:preferences#home' }).catch(() => {});
});

$<HTMLElement>('#btn-ff-dismiss').addEventListener('click', () => {
  prefs.ffBannerDismissed = true;
  savePrefs();
  ffBanner.classList.add('hidden');
});

// ---------------- 启动 ----------------

browser.runtime.onMessage.addListener((msg: any) => {
  if (msg && msg.type === 'state') {
    state = msg as AppState;
    render();
  }
});

void (async function init() {
  await loadPrefs();
  await loadCategories();
  syncViewSeg();
  syncGroupingSeg();
  try {
    const res = await send('get-state');
    if (res && res.ok) state = res as AppState;
  } catch {
    // background 尚未就绪；其后的 state 广播仍会完成首次渲染
  }
  renderFfBanner();
  render();
})();
