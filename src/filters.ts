/** filters.ts — 时间范围 / 浏览器 / 仅自动关闭筛选参数构造，以及在线链接匹配分流 */
import { isHttpUrl } from './escape';
import type { ArchiveLink, BrowserKind, LiveBrowserProduct, LiveStatePayload, LiveTab } from './types';

export type TimeRangeId = 'all' | '1h' | 'today' | '7d' | '30d';

export const TIME_RANGES: { id: TimeRangeId; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: '1h', label: '最近 1 小时' },
  { id: 'today', label: '今天' },
  { id: '7d', label: '7 天' },
  { id: '30d', label: '30 天' },
];

function startOfTodaySec(nowSec: number): number {
  const d = new Date(nowSec * 1000);
  d.setHours(0, 0, 0, 0);
  return Math.floor(d.getTime() / 1000);
}

export function rangeFromSec(range: TimeRangeId, nowSec: number): number | null {
  switch (range) {
    case '1h':
      return nowSec - 3600;
    case 'today':
      return startOfTodaySec(nowSec);
    case '7d':
      return nowSec - 7 * 86400;
    case '30d':
      return nowSec - 30 * 86400;
    default:
      return null;
  }
}

export interface ArchiveFilterState {
  query: string;
  range: TimeRangeId;
  browser: BrowserKind | '';
  autoclosedOnly: boolean;
  limit?: number;
  offset?: number;
}

export const ARCHIVE_PAGE_SIZE = 100;
export const LOG_PAGE_SIZE = 100;

export interface ArchiveQueryArgs {
  from: number | null;
  to: number | null;
  query: string | null;
  host: null;
  browser: string | null;
  autoclosedOnly: boolean;
  limit: number | null;
  offset: number;
}

/** 构造 archive_links 调用参数（驼峰 JS 参数，后端自动映射 snake_case） */
export function buildArchiveQuery(filter: ArchiveFilterState, nowSec: number): ArchiveQueryArgs {
  const q = filter.query.trim();
  return {
    from: rangeFromSec(filter.range, nowSec),
    to: null,
    query: q.length > 0 ? q : null,
    host: null,
    browser: filter.browser === '' ? null : filter.browser,
    autoclosedOnly: filter.autoclosedOnly,
    limit: filter.limit ?? ARCHIVE_PAGE_SIZE,
    offset: filter.offset ?? 0,
  };
}

export interface OnlineMatch {
  connectionSessionId: string;
  tabId: number;
  browser: string;
}

export function findOnlineTab(
  link: Pick<ArchiveLink, 'url' | 'host' | 'title'>,
  connections: Record<string, LiveStatePayload>,
): { match: OnlineMatch | null; tab: LiveTab | null; payload: LiveStatePayload | null } {
  const url = link.url;
  for (const [sessionId, payload] of Object.entries(connections)) {
    for (const tab of payload.tabs) {
      if (tab.url === url) {
        return {
          match: { connectionSessionId: sessionId, tabId: tab.id, browser: payload.browser },
          tab,
          payload,
        };
      }
    }
  }
  return { match: null, tab: null, payload: null };
}

export type RowAction =
  | { kind: 'locate'; label: string; connectionSessionId: string; tabId: number; browser: string }
  | { kind: 'reopen'; label: string; url: string; target: string | null };

/** 行主操作分流：在线 → 定位（activate-tab）；已关闭 → 重开（open_urls 优先原浏览器） */
export function rowActionFor(
  link: Pick<ArchiveLink, 'url' | 'host' | 'title'>,
  connections: Record<string, LiveStatePayload>,
): RowAction {
  const hit = findOnlineTab(link, connections);
  if (hit.match) {
    return {
      kind: 'locate',
      label: '定位',
      connectionSessionId: hit.match.connectionSessionId,
      tabId: hit.match.tabId,
      browser: hit.match.browser,
    };
  }
  return { kind: 'reopen', label: '重开', url: link.url, target: null };
}

/** 归档行优先原浏览器作为 open_urls target；未知/null 交给系统默认 */
export function preferredOpenTarget(browsers: readonly string[] | null | undefined): string | null {
  if (!browsers || browsers.length === 0) return null;
  const first = browsers[0];
  return first === 'chrome' || first === 'edge' || first === 'firefox' ? first : null;
}

/** 自动关闭日志行重开目标：原浏览器字符串若合法则用其，否则系统默认 */
export function reopenTargetForBrowser(browser: string | null | undefined): string | null {
  return browser === 'chrome' || browser === 'edge' || browser === 'firefox' ? browser : null;
}

/** 在线标签按浏览器/窗口分组 */
export function groupLiveTabs(connections: Record<string, LiveStatePayload>): { browser: LiveBrowserProduct; sessionId: string; windows: { windowId: number; tabs: LiveTab[] }[]; payload: LiveStatePayload }[] {
  const out = [];
  for (const [sessionId, payload] of Object.entries(connections)) {
    const byWin = new Map<number, LiveTab[]>();
    for (const tab of [...payload.tabs].sort((a, b) => a.windowId - b.windowId || a.index - b.index)) {
      const arr = byWin.get(tab.windowId) ?? [];
      arr.push(tab);
      byWin.set(tab.windowId, arr);
    }
    out.push({
      browser: payload.browser_product ?? (payload.browser === 'edge' || payload.browser === 'firefox' ? payload.browser : 'chrome_family'),
      sessionId,
      payload,
      windows: [...byWin.entries()].sort((a, b) => a[0] - b[0]).map(([windowId, tabs]) => ({ windowId, tabs })),
    });
  }
  return out;
}

/** 当前标签按浏览器和标题/网址/域名筛选，并移除没有匹配项的窗口与连接。 */
export function filterLiveGroups(
  groups: ReturnType<typeof groupLiveTabs>,
  browser: LiveBrowserProduct | '',
  query = '',
  windowExclusions: Readonly<Record<string, number[]>> = {},
): ReturnType<typeof groupLiveTabs> {
  const q = query.trim().toLowerCase();
  const filtered: ReturnType<typeof groupLiveTabs> = [];
  for (const group of groups) {
    if (browser && group.browser !== browser) continue;
    const excludedWindows = new Set(windowExclusions[group.sessionId] ?? []);
    const windows = group.windows.filter((window) => !excludedWindows.has(window.windowId)).map((window) => ({
      ...window,
      tabs: q
        ? window.tabs.filter((tab) => `${tab.title} ${tab.url} ${tab.host}`.toLowerCase().includes(q))
        : window.tabs,
    })).filter((window) => window.tabs.length > 0);
    if (windows.length > 0 || (!q && Object.hasOwn(windowExclusions, group.sessionId))) filtered.push({ ...group, windows });
  }
  return filtered;
}

/**
 * 判断在线标签是否适合一键休眠（释放内存）。
 * 与自动归档开关/浏览器授权无关；手动一键休眠包含播放中的后台标签（若需保留请先点锁定保持）。
 * 仅跳过当前活动、已休眠、固定、已保持和非网页标签。
 */
export function isTabFreezable(tab: LiveTab): boolean {
  if (tab.active || tab.discarded || tab.pinned || tab.kept) return false;
  return isHttpUrl(tab.url);
}

/** 收集一组窗口中可休眠的在线标签（保持窗口/标签展示顺序）。 */
export function freezableLiveTabs(windows: readonly { tabs: readonly LiveTab[] }[]): LiveTab[] {
  const out: LiveTab[] = [];
  for (const w of windows) {
    for (const tab of w.tabs) {
      if (isTabFreezable(tab)) out.push(tab);
    }
  }
  return out;
}
