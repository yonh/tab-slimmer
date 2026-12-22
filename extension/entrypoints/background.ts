/**
 * background.ts — 浏览器后台（Chrome MV3 Service Worker / Firefox 事件页面）
 *
 * 职责：
 *  1. 监听 tabs / windows / tabGroups 全套事件，镜像浏览器标签状态并持久化；
 *  2. 用“活跃分段计时”统计每个站点（host）的激活次数与前台活跃时长；
 *  3. 合成热度分（frecency）数据，供侧边栏“高频访问”区排序；
 *  4. 处理侧边栏/选项页发来的命令消息，并向 UI 广播状态快照。
 *
 * 设计要点：
 *  - 所有关键状态落 browser.storage.local，每次醒来先 ensureReady() 水合；
 *    计时用 30s 心跳（checkpoint）冲刷，避免后台被回收丢失计时。
 *  - 统计按 host 聚合而不是按 tabId：tabId 会被浏览器复用，host 才是稳定的统计实体。
 *  - 一份源码多浏览器编译：Chrome 使用 sidePanel/`_favicon`/tabGroups，
 *    Firefox 使用 WXT 自动映射出的 sidebar_action，并对不支持的 API 做能力检测。
 */
import type { HostStats, Settings, StatsDoc, TabSnapshot } from '../lib/types';
import {
  buildSnapshotMessages,
  newSnapshotId,
  serializeSnapshotMessages,
  type SnapshotBrowser,
  type SnapshotBrowserProduct,
} from '../lib/snapshot';
import { EventBatcher, batchAckAction, type TabEvent } from '../lib/event-batcher';
import {
  buildCaptureRequest,
  captureableTabs,
  defaultCaptureName,
  type CaptureResultPayload,
} from '../lib/capture-request';

export default defineBackground({
  // Firefox MV2 事件页空闲即挂起会回收桌面桥 WS；桥接需要常驻后台页
  persistent: { firefox: true },
  main() {
    const DB = { TABS: 'tabs', STATS: 'stats', SETTINGS: 'settings', KEPT_TAB_IDS: 'keptTabIds' } as const;

  const DEFAULT_SETTINGS: Settings = {
    topN: 10,
    weights: { time: 0.45, visits: 0.35, recency: 0.2 },
    trackActiveTime: true,
    excludedHosts: [] as string[],
    historySeeded: false,
    sidePanelPosition: 'right' as 'left' | 'right',
  };

  // ---------------- 内存模型 ----------------
  let tabsByWindow = new Map<number, TabSnapshot[]>(); // windowId -> tab[]（按 index 排序）
  let tabIndex = new Map<number, TabSnapshot>(); // tabId -> tab
  // storage.session keeps tab-scoped locks through MV3 worker suspension without
  // retaining stale browser tab IDs across a full browser restart.
  let keptTabIds = new Set<number>();
  let keptTabsPersistQueue: Promise<void> = Promise.resolve();
  let keptStateReady = false;
  let stats: StatsDoc = { byHost: {}, total: { activeMs: 0, visits: 0 } };
  let settings: Settings = {
    ...DEFAULT_SETTINGS,
    weights: { ...DEFAULT_SETTINGS.weights },
    excludedHosts: [...DEFAULT_SETTINGS.excludedHosts],
  };
  let segment: { tabId: number; host: string; startedAt: number } | null = null;
  let blurred = false; // 浏览器是否失焦（避免“重新聚焦”被误计为一次切换）
  let pendingVisitTabId: number | null = null; // 激活时 URL 尚未就绪，等 onUpdated 补计一次访问
  let sidePanelSide: 'left' | 'right' | null = null; // 浏览器侧边栏实际位置（Chrome 140+ 可读）
  let broadcastTimer: ReturnType<typeof setTimeout> | null = null;
  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  let syncQueue: Promise<void> = Promise.resolve();
  let syncInFlight: Promise<void> | null = null;
  let syncDirty = false;
  // Track recently closed/replaced tab IDs so late onUpdated upserts cannot
  // resurrect a ghost tab after tabs.discard / onReplaced fires in Chromium.
  const recentlyClosedTabIds = new Map<number, number>();
  const CLOSED_TAB_TTL_MS = 15_000;
  const CLOSED_TAB_CAP = 512;

  const now = () => Date.now();

  function markTabClosed(tabId: number): void {
    tabIndex.delete(tabId);
    const ts = now();
    if (recentlyClosedTabIds.size >= CLOSED_TAB_CAP) {
      for (const [id, closedAt] of recentlyClosedTabIds) {
        if (ts - closedAt > CLOSED_TAB_TTL_MS) recentlyClosedTabIds.delete(id);
      }
      if (recentlyClosedTabIds.size >= CLOSED_TAB_CAP) recentlyClosedTabIds.clear();
    }
    recentlyClosedTabIds.set(tabId, ts);
  }

  function isRecentlyClosed(tabId: number): boolean {
    const closedAt = recentlyClosedTabIds.get(tabId);
    if (closedAt === undefined) return false;
    if (now() - closedAt <= CLOSED_TAB_TTL_MS) return true;
    recentlyClosedTabIds.delete(tabId);
    return false;
  }

  // ---------------- 工具函数 ----------------

  /** 事件监听包装：任何浏览器 API 缺失或回调抛错都不应打断后台。 */
  function addListener(target: unknown, handler: (...args: any[]) => void | Promise<void>) {
    const emitter = target as { addListener?: (cb: (...args: any[]) => void) => void };
    if (!emitter?.addListener) return;
    try {
      emitter.addListener((...args: any[]) => {
        void Promise.resolve(handler(...args)).catch((error) => {
          console.error('[vertical-tabs] event handler failed', error);
        });
      });
    } catch (error) {
      console.warn('[vertical-tabs] failed to register event listener', error);
    }
  }

  /** 仅 http/https 页面参与统计；返回 URL 对象或 null */
  function parseUrl(url: string | undefined | null): URL | null {
    if (!url) return null;
    try {
      const u = new URL(url);
      return u.protocol === 'http:' || u.protocol === 'https:' ? u : null;
    } catch {
      return null;
    }
  }

  function buildTab(t: any): TabSnapshot {
    const u = parseUrl(t?.url);
    return {
      id: t.id,
      windowId: t.windowId,
      index: t.index,
      pinned: !!t.pinned,
      active: !!t.active,
      discarded: !!t.discarded,
      kept: Number.isInteger(t.id) && keptTabIds.has(t.id),
      url: t.url || '',
      title: t.title || t.url || '(无标题)',
      favIconUrl: t.favIconUrl || '',
      host: u ? u.hostname : '',
      status: t.status || '',
      audible: !!t.audible,
      muted: !!(t.mutedInfo && t.mutedInfo.muted),
      groupId: typeof t.groupId === 'number' ? t.groupId : -1,
      groupTitle: '',
      groupColor: 'grey',
      lastAccessAt: Math.floor(t.lastAccessed || 0),
    };
  }

  function normalizeStats(raw: any): StatsDoc {
    const byHost: Record<string, HostStats> = {};
    const source = raw?.byHost && typeof raw.byHost === 'object' ? raw.byHost : {};
    for (const [host, value] of Object.entries(source)) {
      const entry = value as Partial<HostStats>;
      byHost[host] = {
        host,
        visits: Number(entry.visits) || 0,
        activeMs: Number(entry.activeMs) || 0,
        lastActiveAt: Number(entry.lastActiveAt) || 0,
        title: String(entry.title || ''),
        lastUrl: String(entry.lastUrl || ''),
        favIconUrl: String(entry.favIconUrl || ''),
        starred: !!entry.starred,
      };
    }
    return {
      byHost,
      total: {
        activeMs: Number(raw?.total?.activeMs) || 0,
        visits: Number(raw?.total?.visits) || 0,
      },
    };
  }

  /** 返回 host 对应的统计条目，不存在则创建 */
  function ensureHostEntry(host: string, tab: TabSnapshot | null): HostStats {
    if (!stats.byHost[host]) {
      stats.byHost[host] = {
        host,
        visits: 0,
        activeMs: 0,
        lastActiveAt: 0,
        title: '',
        lastUrl: '',
        favIconUrl: '',
        starred: false,
      };
    }
    const s = stats.byHost[host];
    if (tab) {
      if (tab.title) s.title = tab.title;
      if (tab.url) s.lastUrl = tab.url;
      if (tab.favIconUrl) s.favIconUrl = tab.favIconUrl;
    }
    return s;
  }

  /** 该标签是否应被统计（trackable） */
  function trackableHost(tab: Pick<TabSnapshot, 'url'> | null | undefined): string | null {
    if (!settings.trackActiveTime) return null;
    const u = parseUrl(tab?.url);
    if (!u) return null;
    if (settings.excludedHosts.includes(u.hostname)) return null;
    return u.hostname;
  }

  // ---------------- 状态水合与同步 ----------------

  let readyPromise: Promise<void> | null = null;
  /** 水合只做一次（并发事件共享同一个 promise）；失败时允许下次重试。 */
  function ensureReady(): Promise<void> {
    if (!readyPromise) {
      readyPromise = (async () => {
        const stored = await browser.storage.local.get([DB.STATS, DB.SETTINGS]);
        const sessionStorage = (browser.storage as any).session;
        if (sessionStorage?.get && sessionStorage?.set) {
          const keptStored = await sessionStorage.get(DB.KEPT_TAB_IDS);
          const ids = Array.isArray(keptStored?.[DB.KEPT_TAB_IDS]) ? keptStored[DB.KEPT_TAB_IDS] : [];
          const openIds = new Set((await browser.tabs.query({})).map((tab) => tab.id).filter(Number.isInteger));
          keptTabIds = new Set(ids.filter((id: unknown): id is number => Number.isInteger(id) && openIds.has(id as number)));
          if (keptTabIds.size !== ids.length) await sessionStorage.set({ [DB.KEPT_TAB_IDS]: [...keptTabIds] });
        }
        keptStateReady = true;
        stats = normalizeStats(stored[DB.STATS]);
        const s = (stored[DB.SETTINGS] || {}) as Partial<Settings>;
        settings = {
          ...DEFAULT_SETTINGS,
          ...s,
          weights: { ...DEFAULT_SETTINGS.weights, ...(s.weights || {}) },
          excludedHosts: Array.isArray(s.excludedHosts) ? s.excludedHosts : [],
        };
        if (tabIndex.size === 0) await syncTabs();
      })().catch((error) => {
        console.error('[vertical-tabs] hydrate failed', error);
        readyPromise = null;
      });
    }
    return readyPromise;
  }

  function persistKeptTabIds(): Promise<void> {
    const sessionStorage = (browser.storage as any).session;
    if (!sessionStorage?.set) return Promise.reject(new Error('tab lock session storage unavailable'));
    const ids = [...keptTabIds];
    keptTabsPersistQueue = keptTabsPersistQueue.catch(() => undefined).then(() => sessionStorage.set({ [DB.KEPT_TAB_IDS]: ids }));
    return keptTabsPersistQueue;
  }

  /** 全量查询浏览器标签并补 tab group 元数据，按 tabs.query 原顺序返回 */
  async function queryEnrichedTabs(): Promise<TabSnapshot[]> {
    const tabs = await browser.tabs.query({});

    // Firefox 127+ 才逐步支持 tabGroups；缺失时按未分组标签渲染即可。
    let groups: Array<{ id: number; title?: string; color?: string }> = [];
    const tabGroupsApi = (browser as any).tabGroups;
    if (tabGroupsApi && typeof tabGroupsApi.query === 'function') {
      try {
        groups = await tabGroupsApi.query({});
      } catch (error) {
        console.warn('[vertical-tabs] tabGroups.query unavailable', error);
      }
    }
    const groupMap = new Map(groups.map((g) => [g.id, g]));

    const result: TabSnapshot[] = [];
    for (const t of tabs) {
      const tab = buildTab(t);
      if (tab.groupId !== -1 && groupMap.has(tab.groupId)) {
        const g = groupMap.get(tab.groupId)!;
        tab.groupTitle = g.title || '';
        tab.groupColor = g.color || 'grey';
      }
      result.push(tab);
    }
    return result;
  }

  /** 重建内存模型并持久化 */
  async function syncTabs(): Promise<void> {
    const tabs = await queryEnrichedTabs();
    const newIndex = new Map<number, TabSnapshot>();
    const newByWindow = new Map<number, TabSnapshot[]>();
    for (const tab of tabs) {
      newIndex.set(tab.id, tab);
      if (!newByWindow.has(tab.windowId)) newByWindow.set(tab.windowId, []);
      newByWindow.get(tab.windowId)!.push(tab);
    }
    for (const arr of newByWindow.values()) arr.sort((a, b) => a.index - b.index);

    const prevIndex = tabIndex;
    tabIndex = newIndex;
    tabsByWindow = newByWindow;
    // Reconcile silently vanished tabs (e.g. Edge/Chromium tabs.discard or
    // Sleeping Tabs replacing a tabId without firing onReplaced/onRemoved).
    for (const [oldId, oldTab] of prevIndex) {
      if (!newIndex.has(oldId) && !isRecentlyClosed(oldId)) {
        markTabClosed(oldId);
        if (keptTabIds.delete(oldId)) {
          void persistKeptTabIds().catch((error) => console.error('[vertical-tabs] failed to clear tab lock', error));
        }
        pushDesktopEvent({ type: 'tab_closed', tabId: oldId, windowId: oldTab.windowId });
      }
    }
    await browser.storage.local.set({ [DB.TABS]: [...tabIndex.values()] });
  }

  /** 事件驱动的同步入口：合并并发请求（single-flight + dirty flag）+ 防抖广播 */
  function scheduleSync(): Promise<void> {
    scheduleBroadcast();
    if (syncInFlight) {
      syncDirty = true;
      return syncInFlight;
    }
    syncInFlight = (async () => {
      do {
        syncDirty = false;
        try {
          await syncTabs();
        } catch (error) {
          console.error('[vertical-tabs] syncTabs failed', error);
        }
      } while (syncDirty);
    })().finally(() => {
      syncInFlight = null;
    });
    syncQueue = syncInFlight;
    return syncInFlight;
  }

  // ---------------- 活跃分段计时 ----------------

  /** 防抖持久化（分段结算等高频路径用，避免 storage 短时间重复写） */
  function persistDebounced() {
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      void persistStats().catch((error) => console.error('[vertical-tabs] persist stats failed', error));
    }, 300);
  }

  /** 结束当前分段，把时长累加到对应 host */
  function endSegment(at = now()) {
    if (!segment) return;
    const dur = Math.max(0, at - segment.startedAt);
    const s = stats.byHost[segment.host];
    if (s) {
      s.activeMs += dur;
      s.lastActiveAt = at;
      stats.total.activeMs += dur;
    }
    segment = null;
    persistDebounced();
  }

  /**
   * 开启新分段；countVisit=true 时计一次“激活”（用户切换过去）。
   * force=true 表示调用方已确认该标签就是当前活动标签（onActivated/onFocusChanged
   * 事件本身就是证据），无需再检查可能过期的 active 快照字段。
   */
  function startSegment(tab: TabSnapshot, at = now(), countVisit = false, force = false) {
    const host = trackableHost(tab);
    if (!host || tab.discarded) return;
    if (!force && !tab.active) return;
    // 同一标签的重复事件（切换窗口时 onActivated 与 onFocusChanged 都会触发）不重复计数
    if (segment && segment.tabId === tab.id) {
      segment.startedAt = at;
      return;
    }
    segment = { tabId: tab.id, host, startedAt: at };
    const s = ensureHostEntry(host, tab);
    if (countVisit) {
      s.visits += 1;
      stats.total.visits += 1;
    }
    void persistStats().catch((error) => console.error('[vertical-tabs] persist stats failed', error));
  }

  /** 心跳冲刷：结算当前分段后立即重开，防止后台被回收丢失计时 */
  async function checkpoint() {
    const at = now();
    endSegment(at);
    const tab = await focusedActiveTab();
    if (tab) startSegment(tab, at, false);
    await persistStats();
  }

  async function focusedActiveTab(): Promise<TabSnapshot | null> {
    try {
      const win = await browser.windows.getLastFocused();
      const tabs = await browser.tabs.query({ windowId: win.id, active: true });
      return tabs[0] ? buildTab(tabs[0]) : null;
    } catch {
      return null;
    }
  }

  /** 持久化统计（按 lastActiveAt 截断，防止无限膨胀） */
  async function persistStats() {
    const entries = Object.values(stats.byHost).sort(
      (a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0),
    );
    const trimmed: Record<string, HostStats> = {};
    for (const e of entries.slice(0, 300)) trimmed[e.host] = e;
    stats.byHost = trimmed;
    await browser.storage.local.set({ [DB.STATS]: stats });
  }

  // ---------------- 事件监听 ----------------

  addListener(browser.tabs.onActivated, async (info: { tabId: number; windowId: number }) => {
    await ensureReady();
    pushDesktopEvent({
      type: 'active_changed',
      windowId: info.windowId,
      tabId: info.tabId,
    });
    const at = now();
    endSegment(at);
    // 等待同步完成再取标签：新建标签时 onActivated 可能先于同步完成到达
    await scheduleSync();
    let tab: TabSnapshot | null = tabIndex.get(info.tabId) ?? null;
    if (!tab) {
      try {
        tab = buildTab(await browser.tabs.get(info.tabId));
      } catch {
        tab = null;
      }
    }
    if (!tab) return;
    if (!tab.host) {
      // 新建标签激活时 URL 可能尚未就绪：记下本次激活，等 onUpdated(url) 补计访问
      pendingVisitTabId = info.tabId;
      return;
    }
    pendingVisitTabId = null;
    // 激活事件本身已证明该标签是活动标签（快照的 active 字段可能滞后）
    startSegment(tab, at, true, true);
  });

  addListener(browser.windows.onFocusChanged, async (windowId: number) => {
    await ensureReady();
    const focused = windowId !== browser.windows.WINDOW_ID_NONE && windowId !== -1;
    pushDesktopEvent({
      type: 'window_focus_changed',
      windowId: focused ? windowId : -1,
      focused,
    });
    if (windowId === browser.windows.WINDOW_ID_NONE || windowId === -1) {
      blurred = true; // 浏览器整体失焦：只结算分段，不新开
      endSegment();
      return;
    }
    const at = now();
    const prevTabId = segment ? segment.tabId : null;
    await scheduleSync();
    // 实时查询该窗口的活动标签（tabsByWindow 快照的 active 字段可能滞后）
    let active: TabSnapshot | null = null;
    try {
      const [t] = await browser.tabs.query({ windowId, active: true });
      if (t) active = buildTab(t);
    } catch {
      active = null;
    }
    endSegment(at);
    if (active) {
      // 真正的窗口切换才计一次“激活”；失焦后回到原标签不算
      const isRealSwitch = !blurred && prevTabId !== active.id;
      if (!active.host) {
        pendingVisitTabId = active.id; // URL 未就绪，等 onUpdated 补计
      } else if (isRealSwitch) {
        pendingVisitTabId = null;
        startSegment(active, at, true, true);
      } else {
        // 不计数，但要把分段延续到这个活动标签上（pending 留给 onUpdated 处理）
        startSegment(active, at, false, true);
      }
    }
    blurred = false;
  });

  addListener(
    browser.tabs.onUpdated,
    async (tabId: number, changeInfo: { url?: string; discarded?: boolean }, tab: any) => {
      await ensureReady();
      if (isRecentlyClosed(tabId)) return;
      // URL 变化 / 被休眠：旧的活跃分段失效，重新按新状态开分段
      if (changeInfo.url || changeInfo.discarded) {
        const at = now();
        if (segment && segment.tabId === tabId) endSegment(at);
        const fresh = buildTab(tab);
        // 此前激活时 URL 未就绪 → 现在补计那次访问
        const countVisit = pendingVisitTabId === tabId && !!fresh.host;
        if (countVisit) pendingVisitTabId = null;
        if ((fresh.active || countVisit) && !fresh.discarded) {
          startSegment(fresh, at, countVisit, countVisit);
        }
      }
      await scheduleSync();
      // 影响链接身份/外观的变化上报为 tab_upsert（桌面端据此切分出现记录与访问）
      const UPSERT_KEYS = ['url', 'title', 'favIconUrl', 'pinned', 'status', 'discarded', 'audible', 'mutedInfo'];
      if (Object.keys(changeInfo).some((k) => UPSERT_KEYS.includes(k))) {
        pushTabUpsert(tabId);
      }
    },
  );

  addListener(browser.tabs.onRemoved, async (tabId: number, info: { windowId: number }) => {
    await ensureReady();
    markTabClosed(tabId);
    if (keptTabIds.delete(tabId)) {
      try { await persistKeptTabIds(); }
      catch (error) { console.error('[vertical-tabs] failed to clear tab lock', error); }
    }
    if (segment && segment.tabId === tabId) endSegment();
    pushDesktopEvent({ type: 'tab_closed', tabId, windowId: info.windowId });
    await scheduleSync();
  });

  addListener((browser.tabs as any).onCreated, (t: { id?: number }) => {
    if (typeof t?.id === 'number') recentlyClosedTabIds.delete(t.id);
    const p = scheduleSync();
    void p.then(() => pushTabUpsert(t.id));
    return p;
  });
  for (const eventName of ['onMoved', 'onAttached', 'onDetached']) {
    addListener((browser.tabs as any)[eventName], (tabId: number) => {
      const p = scheduleSync();
      void p.then(() => pushTabUpsert(tabId));
      return p;
    });
  }
  async function handleTabReplaced(
    addedTabId: number | undefined,
    removedTabId: number | undefined,
    fallbackWindowId = -1,
  ): Promise<void> {
    // 被替换的旧 tabId 就此消失：不发 tab_closed 会成为桌面端投影里的幽灵标签。
    // 用 isRecentlyClosed 去重，确保 onReplaced / discard-tab / syncTabs 只发一次。
    if (typeof removedTabId === 'number' && !isRecentlyClosed(removedTabId)) {
      const gone = tabIndex.get(removedTabId);
      markTabClosed(removedTabId);
      if (typeof addedTabId === 'number' && keptTabIds.delete(removedTabId)) {
        keptTabIds.add(addedTabId);
        try { await persistKeptTabIds(); }
        catch (error) { console.error('[vertical-tabs] failed to move tab lock', error); }
      }
      pushDesktopEvent({ type: 'tab_closed', tabId: removedTabId, windowId: gone?.windowId ?? fallbackWindowId });
    }
    if (typeof addedTabId === 'number') recentlyClosedTabIds.delete(addedTabId);
    const p = scheduleSync();
    void p.then(() => {
      pushTabUpsert(addedTabId);
      if (typeof addedTabId !== 'number') return;
      // replacing 的是活动标签时浏览器不再发 onActivated，须补发激活态，
      // 否则桌面端该窗口激活键空缺（复审 M1）。pushTabUpsert 内部把 upsert 挂在
      // 当前 syncQueue 上，这里紧随其后挂同一队列：then 回调按注册序执行，
      // upsert 必然先到桌面端
      void syncQueue.then(async () => {
        // 浏览器真相而非 tabIndex：异步等待期间用户可能已切走，
        // tabIndex 重建时序不保证反映最新激活（codex 中 #3）
        const t = await browser.tabs.get(addedTabId).catch(() => null);
        if (t?.active && typeof t.id === 'number' && typeof t.windowId === 'number') {
          pushDesktopEvent({ type: 'active_changed', windowId: t.windowId, tabId: t.id });
        }
      });
    });
    return p;
  }

  addListener((browser.tabs as any).onReplaced, async (addedTabId: number, removedTabId: number) => {
    await ensureReady();
    return handleTabReplaced(addedTabId, removedTabId, -1);
  });

  const tabGroupsEvents = (browser as any).tabGroups;
  for (const eventName of ['onCreated', 'onUpdated', 'onMoved', 'onRemoved']) {
    addListener(tabGroupsEvents?.[eventName], () => scheduleSync());
  }

  addListener(browser.windows.onRemoved, (windowId: number) => {
    if (segment && tabIndex.get(segment.tabId)?.windowId === windowId) endSegment();
    return scheduleSync();
  });

  addListener(browser.windows.onCreated, () => scheduleSync());

  // 系统空闲状态直传桌面端（阈值/是否停计由桌面端采集策略决定，扩展不判断）。
  // detection interval 取浏览器下限 60s 档；Firefox/Chromium 均支持 idle API。
  const IDLE_DETECTION_SECONDS = 60;
  const idleApi = (browser as any).idle;
  if (idleApi?.setDetectionInterval && idleApi?.onStateChanged) {
    try {
      idleApi.setDetectionInterval(IDLE_DETECTION_SECONDS);
      addListener(idleApi.onStateChanged, (state: string) => {
        const s = state === 'idle' || state === 'locked' ? state : 'active';
        // 事件到达时已空闲 detection interval：桌面端用 at-idleForSeconds
        // 作真实空闲起点；active 事件恒为 0。
        pushDesktopEvent({
          type: 'idle_changed',
          state: s,
          idleForSeconds: s === 'active' ? 0 : IDLE_DETECTION_SECONDS,
        });
      });
    } catch (error) {
      console.warn('[vertical-tabs] idle API unavailable', error);
    }
  }

  // 后台被回收/扩展退出前尽力 flush 当前批次（MV3 无保证，尽力而为即可）
  addListener((browser.runtime as any).onSuspend, () => {
    desktopBatcher?.flush();
  });

  // 30 秒心跳：结算并重开活跃分段（checkpoint 式计时）
  void Promise.resolve(browser.alarms.create('heartbeat', { periodInMinutes: 0.5 })).catch(() => {});
  addListener(browser.alarms.onAlarm, async (alarm: { name: string }) => {
    if (alarm.name === 'heartbeat') {
      await ensureReady();
      await checkpoint();
    }
  });

  // ---------------- 浏览器 UI 承载差异 ----------------

  async function configureChromeSidePanel() {
    const sidePanel = (browser as any).sidePanel;
    if (!sidePanel || typeof sidePanel.setPanelBehavior !== 'function') return;
    try {
      // Chrome/Edge 114+：点击工具栏图标直接打开侧边栏
      await sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    } catch (error) {
      console.warn('[vertical-tabs] sidePanel.setPanelBehavior failed', error);
    }
  }

  /**
   * 校验/应用侧边栏左右位置。
   *
   * 说明：Chrome 的 sidePanel API 目前**没有**程序化移动面板的接口
   * （setLayout 并不存在于官方文档），面板左右位置由用户的浏览器
   * 「外观 → 侧边栏」设置控制、只能读取 getLayout()（Chrome 140+）。
   * 因此这里只做两件事：
   *  1) 若个别浏览器/未来版本暴露了 setLayout，则顺带尝试应用；
   *  2) 通过 getLayout() 读取实际面板位置返回给 UI，用于检测
   *     「设置显示位置」是否与真实位置一致，并在不一致时引导用户。
   *
   * @returns 实际面板位置；无法读取/火狐返回 null
   */
  async function applySidePanelLayout(): Promise<'left' | 'right' | null> {
    const sidePanel = (browser as any).sidePanel;
    if (!sidePanel) return null;
    // 最佳努力：未来/个别浏览器如有 setLayout 则应用，没有则跳过
    if (typeof sidePanel.setLayout === 'function') {
      try {
        await sidePanel.setLayout({
          side: settings.sidePanelPosition === 'left' ? 'left' : 'right',
        });
      } catch (error) {
        console.warn('[vertical-tabs] sidePanel.setLayout failed', error);
      }
    }
    // 读取真实位置供 UI 校验（Chrome 140+）
    if (typeof sidePanel.getLayout === 'function') {
      try {
        const layout = await sidePanel.getLayout();
        if (layout && (layout.side === 'left' || layout.side === 'right')) {
          return layout.side;
        }
      } catch (error) {
        console.warn('[vertical-tabs] sidePanel.getLayout failed', error);
      }
    }
    return null;
  }

  function configureFirefoxAction() {
    const sidebarAction = (browser as any).sidebarAction;
    if (!sidebarAction || typeof sidebarAction.toggle !== 'function') return;
    // Firefox MV2 使用 browser_action；MV3 才暴露 action 别名。
    const actionApi = (browser as any).browserAction ?? (browser as any).action;
    addListener(actionApi?.onClicked, async () => {
      try {
        await sidebarAction.toggle();
      } catch (error) {
        console.warn('[vertical-tabs] sidebarAction.toggle failed', error);
      }
    });
  }

  configureFirefoxAction();

  // ---------------- 启动 ----------------

  async function boot() {
    await ensureReady();
    await syncTabs();
    const tab = await focusedActiveTab();
    if (tab) startSegment(tab, now(), false);
    sidePanelSide = await applySidePanelLayout();
    scheduleBroadcast();
  }

  addListener(browser.runtime.onInstalled, async () => {
    await configureChromeSidePanel();
    await boot();
    if (!settings.historySeeded) await seedFromHistory();
  });

  addListener(browser.runtime.onStartup, () => boot());

  /** 首次安装时用浏览历史给 visits 预填一次（后续完全靠自身事件统计） */
  async function seedFromHistory() {
    try {
      const items = await browser.history.search({
        text: '',
        maxResults: 200,
        startTime: now() - 90 * 24 * 3600e3,
      });
      for (const item of items) {
        const u = parseUrl(item.url);
        if (!u || !item.visitCount) continue;
        const s = ensureHostEntry(u.hostname, null);
        s.visits += item.visitCount;
        s.lastActiveAt = Math.max(s.lastActiveAt || 0, item.lastVisitTime || 0);
        s.title = s.title || item.title || '';
        s.lastUrl = s.lastUrl || item.url || '';
      }
      settings.historySeeded = true;
      await browser.storage.local.set({ [DB.SETTINGS]: settings });
      await persistStats();
    } catch (error) {
      console.warn('[vertical-tabs] history 预填失败（可能未授予权限）', error);
    }
  }

  // ---------------- 状态广播 ----------------

  function scheduleBroadcast() {
    if (broadcastTimer) return;
    broadcastTimer = setTimeout(() => {
      broadcastTimer = null;
      broadcastNow();
    }, 80);
  }

  function broadcastNow() {
    const payload = { type: 'state', tabs: [...tabIndex.values()], stats, settings, sidePanelSide };
    // 没有侧边栏监听时会 reject，静默即可。
    // 票据 15：桌面端不再消费 state 推送——实时标签经快照/事件投影后由
    // 桌面端回推 live_state；这里只保留扩展内部（侧边栏）广播。
    void Promise.resolve(browser.runtime.sendMessage(payload)).catch(() => {});
  }

  // ---------------- 桌面伴侣桥（vertical-tabs-client）----------------
  // 最小实现：扩展作为 WS client 主动连 Tauri 桌面端的本地 server，
  // 每次广播把同一份 state 快照推给桌面端；桌面端发来的 command
  // 直接复用 handleMessage 处理，结果原路返回。

  const DESKTOP_WS_URL = 'ws://127.0.0.1:9360';
  // 浏览器来源由构建目标决定：build:chrome / build:edge / build:firefox
  const DESKTOP_BROWSER: SnapshotBrowser =
    import.meta.env.BROWSER === 'edge'
      ? 'edge'
      : import.meta.env.BROWSER === 'firefox'
        ? 'firefox'
        : 'chrome';
  const DESKTOP_BROWSER_PRODUCT: SnapshotBrowserProduct = (() => {
    if (DESKTOP_BROWSER === 'edge' || DESKTOP_BROWSER === 'firefox') return DESKTOP_BROWSER;
    const uaData = (globalThis.navigator as Navigator & {
      userAgentData?: { brands?: readonly { brand: string }[] };
    }).userAgentData;
    const brands = uaData?.brands?.map(({ brand }) => brand) ?? [];
    if (brands.includes('Google Chrome')) return 'chrome';
    if (brands.includes('Chromium')) return 'chromium';
    return 'chrome_family';
  })();
  let desktopWs: WebSocket | null = null;
  let desktopRetryMs = 1000;
  // 每条连接独立的快照发送闸：同一连接内快照串行发送、绝不交错；
  // 发送期间到达的重发请求记 queued，当前快照发完后立即补发一份全新快照。
  type SnapshotCtl = { sending: boolean; queued: boolean };
  let desktopSnapshotCtl: SnapshotCtl | null = null;
  // 每连接独立事件批次器：桌面端 connection_ready 下发 session_id 后创建；
  // 此前到达的事件进 preReady 暂存（仅连接建立窗口内），断线即全部放弃。
  let desktopBatcher: EventBatcher | null = null;
  let preReadyEvents: TabEvent[] = [];
  const PRE_READY_CAP = 2000;
  // 票据 07：未决收纳请求（request_id → 等待者）；capture_result 回执按 request_id 匹配。
  // 断线即全部失败——收纳不跨连接重试，等待方拿到明确错误。
  const pendingCaptures = new Map<
    string,
    { resolve: (r: { ok: boolean; result?: CaptureResultPayload; error?: string }) => void; timer: ReturnType<typeof setTimeout> }
  >();

  /** 向桌面端事件批次追加一条增量事件；未连接/未就绪时暂存或直接丢弃。 */
  function pushDesktopEvent(ev: TabEvent) {
    if (desktopBatcher) {
      desktopBatcher.push(ev);
    } else if (desktopWs && desktopWs.readyState === WebSocket.OPEN) {
      // connection_ready 已在路上：暂存（有界），ready 到达后灌入 batcher
      if (preReadyEvents.length < PRE_READY_CAP) preReadyEvents.push(ev);
    }
  }

  /** 同步完成后把该标签的当前镜像作为 tab_upsert 上报（与侧边栏同一份数据）。 */
  function pushTabUpsert(tabId: number | undefined) {
    if (typeof tabId !== 'number' || isRecentlyClosed(tabId)) return;
    void syncQueue.then(() => {
      if (isRecentlyClosed(tabId)) return;
      const t = tabIndex.get(tabId);
      if (t) {
        pushDesktopEvent({
          type: 'tab_upsert',
          tabId: t.id,
          windowId: t.windowId,
          index: t.index,
          url: t.url,
          title: t.title,
          favIconUrl: t.favIconUrl,
          groupId: t.groupId,
          groupTitle: t.groupTitle,
          groupColor: t.groupColor,
          pinned: t.pinned,
          muted: t.muted,
          audible: t.audible,
          discarded: t.discarded,
          status: t.status,
          lastAccessAt: t.lastAccessAt,
          active: t.active,
          kept: t.kept,
        });
      }
    });
  }

  function desktopConnect() {
    if (desktopWs) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(DESKTOP_WS_URL);
    } catch (e) {
      console.warn('[desktop-bridge] WebSocket 创建失败', e);
      scheduleDesktopReconnect();
      return;
    }
    desktopWs = ws;
    ws.onopen = () => {
      desktopRetryMs = 1000;
      const ctl: SnapshotCtl = { sending: false, queued: false };
      desktopSnapshotCtl = ctl;
      // 每次连接/重连都先推送当前完整标签快照（spec「Full snapshots」）。
      // 票据 15：不再叠加旧的 state 推送——协议只保留快照/事件/ack/连接态。
      requestDesktopSnapshot(ws, ctl);
    };
    ws.onmessage = (event) => {
      void handleDesktopMessage(String(event.data ?? ''), ws);
    };
    ws.onclose = (ev) => {
      console.warn('[desktop-bridge] 连接关闭', ev.code, ev.reason || '');
      onClosed();
    };
    ws.onerror = () => {
      console.warn('[desktop-bridge] 连接错误（检查桌面端是否运行 / host 权限）');
      onClosed();
    };
    function onClosed() {
      if (desktopWs === ws) {
        desktopWs = null;
        desktopSnapshotCtl = null;
        autocloseGeneration += 1;
        // 断线即放弃：未确认批次不持久化、不跨连接重试（spec「Back-pressure」）
        desktopBatcher?.discard();
        desktopBatcher = null;
        preReadyEvents = [];
        // 未决收纳请求一律以明确错误收尾，不悬挂侧边栏等待
        for (const [rid, p] of pendingCaptures) {
          clearTimeout(p.timer);
          p.resolve({ ok: false, error: '桌面端连接已断开' });
          pendingCaptures.delete(rid);
        }
      }
      scheduleDesktopReconnect();
    }
  }

  /** 请求向桌面端发送一份全新快照；同一连接内发送串行化，重复请求合并为一次补发。 */
  function requestDesktopSnapshot(ws: WebSocket, ctl: SnapshotCtl | null = desktopSnapshotCtl) {
    if (!ctl || ctl !== desktopSnapshotCtl || ws !== desktopWs) return;
    if (ctl.sending) {
      ctl.queued = true;
      return;
    }
    ctl.sending = true;
    void (async () => {
      try {
        do {
          ctl.queued = false;
          await sendDesktopSnapshot(ws);
        } while (ctl.queued && ctl === desktopSnapshotCtl && ws.readyState === WebSocket.OPEN);
      } catch (error) {
        console.error('[vertical-tabs] desktop snapshot failed', error);
      } finally {
        ctl.sending = false;
      }
    })();
  }

  /** 重新查询当前全部标签，发送一整份快照（begin → chunk×N → end）。 */
  async function sendDesktopSnapshot(ws: WebSocket) {
    await ensureReady();
    const tabs = await queryEnrichedTabs();
    if (ws !== desktopWs || ws.readyState !== WebSocket.OPEN) return;
    const frames = serializeSnapshotMessages(
      buildSnapshotMessages({ snapshotId: newSnapshotId(), browser: DESKTOP_BROWSER, browserProduct: DESKTOP_BROWSER_PRODUCT, tabs }),
    );
    for (const frame of frames) {
      if (ws !== desktopWs || ws.readyState !== WebSocket.OPEN) return;
      ws.send(frame);
    }
  }

  function scheduleDesktopReconnect() {
    const delay = desktopRetryMs;
    desktopRetryMs = Math.min(desktopRetryMs * 2, 30_000);
    setTimeout(desktopConnect, delay);
  }

  function desktopSend(payload: unknown) {
    if (desktopWs && desktopWs.readyState === WebSocket.OPEN) {
      try {
        desktopWs.send(JSON.stringify(payload));
      } catch {
        // 发送失败留给 onclose 触发重连
      }
    }
  }

  async function handleDesktopMessage(raw: string, ws: WebSocket) {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    // 桌面端整份丢弃了上一个快照（缺块/乱序/应用失败）：
    // 重新查询当前标签，以全新 snapshot_id 完整重发
    if (msg?.type === 'snapshot_resend_request') {
      requestDesktopSnapshot(ws);
      return;
    }
    // 桌面端下发的连接会话：event_batch 必须携带此 session_id，桌面端严格匹配当前连接
    if (msg?.type === 'connection_ready') {
      if (msg.version !== 1 || typeof msg.session_id !== 'string' || !msg.session_id) {
        console.warn('[vertical-tabs] unsupported connection_ready', msg);
        return;
      }
      if (ws !== desktopWs) return;
      const batcher = new EventBatcher({
        browser: DESKTOP_BROWSER,
        sessionId: msg.session_id,
        send: (frame) => {
          if (ws === desktopWs && ws.readyState === WebSocket.OPEN) ws.send(frame);
        },
      });
      desktopBatcher = batcher;
      const queued = preReadyEvents;
      preReadyEvents = [];
      for (const ev of queued) batcher.push(ev);
      return;
    }
    // 批次确认：ok 释放内存副本；NACK 时本连接序列已不可信，
    // 直接关闭 WS——重连走全新快照 + 新 session，不在污染序列上继续
    if (msg?.type === 'batch_ack') {
      // 迟到的 ack 属于已死连接（CLOSING/已替换）：不得触碰现役状态（agy round5）
      if (ws !== desktopWs) return;
      const act = batchAckAction(msg);
      if (act.action === 'release') {
        if (act.batchId) desktopBatcher?.ack(act.batchId);
      } else if (act.action === 'close') {
        console.warn('[vertical-tabs] event_batch rejected, closing connection', act.batchId, act.error);
        // 立即递增代次——不等 onclose 异步触发：NACK 到关闭事件发生间的
        // 排队自动关闭任务必须先作废（agy round4 #6）
        autocloseGeneration += 1;
        desktopBatcher?.discard();
        desktopBatcher = null;
        preReadyEvents = [];
        try {
          ws.close();
        } catch {
          // 关闭失败时 onclose/重连逻辑兜底
        }
      }
      return;
    }
    // 收纳结果回执：按 request_id 还给等待中的侧边栏调用
    if (msg?.type === 'capture_result') {
      const rid = String(msg.request_id ?? '');
      const p = pendingCaptures.get(rid);
      if (p) {
        pendingCaptures.delete(rid);
        clearTimeout(p.timer);
        p.resolve(
          msg.ok
            ? { ok: true, result: msg as CaptureResultPayload }
            : { ok: false, error: String(msg.error || 'capture failed') },
        );
      }
      return;
    }
    if (msg?.type !== 'command') return;
    // CLOSING/已死连接的在途命令帧不得执行：NACK 后 ws.close() 到 onclose 之间
    // 浏览器仍可能交付在途帧（agy round5 #3b）
    if (ws !== desktopWs || ws.readyState !== WebSocket.OPEN) return;
    // handleMessage 内部异常（拖拽中的 tabs.remove、竞态已关等）如实转为
    // 失败回执，绝不产生未捕获 Promise 拒绝
    let res: any;
    try {
      res = await handleMessage(msg.command ?? {});
    } catch (e) {
      res = { ok: false, error: String(e) };
    }
    try {
      ws.send(JSON.stringify({ type: 'command-result', id: msg.id, ...res }));
    } catch {
      // 连接已断，结果丢弃
    }
  }

  // ---------------- 命令消息 ----------------

  // manifest.commands 快捷键：收纳当前窗口（与侧边栏按钮同一条 capture_request 通道）
  (browser.commands as any)?.onCommand?.addListener((name: string) => {
    if (name === 'capture-window') {
      void handleMessage({ type: 'shortcut-capture-window' });
    }
  });

  // Chrome 使用 sendResponse + return true；Firefox 原生 runtime.onMessage
  // 必须直接返回 Promise，否则异步响应会被丢弃。
  (browser.runtime.onMessage as any).addListener(
    (message: any, _sender: unknown, sendResponse?: (response: unknown) => void): any => {
      const responsePromise = handleMessage(message);
      if (import.meta.env.FIREFOX) {
        return responsePromise.catch((error) => ({ ok: false, error: String(error) }));
      }
      responsePromise.then((response) => sendResponse?.(response)).catch((error) => {
        sendResponse?.({ ok: false, error: String(error) });
      });
      return true; // Chrome 异步响应
    },
  );

  // 精简模式自动关闭的串行复核队列（一次只复核并关闭一个标签）
  let autocloseQueue: Promise<void> = Promise.resolve();
  // 连接代次：断线即增——排队中的自动关闭任务在执行前发现代次不同即作废，
  // 连接语义死后不得再关任何标签（codex 中 #1）
  let autocloseGeneration = 0;

  async function handleMessage(msg: any): Promise<any> {
    // 代次必须在任何 await 之前同步捕获：水合挂起期间断线/NACK 递增代次后，
    // 恢复执行时捕获到的会是新代次，守卫全数失效（agy round5 #3a）
    const msgGen = autocloseGeneration;
    await ensureReady();
    switch (msg && msg.type) {
      case 'get-state':
        return { ok: true, tabs: [...tabIndex.values()], stats, settings, sidePanelSide };

      case 'activate-tab': {
        const tab = tabIndex.get(Number(msg.tabId));
        if (!tab) return { ok: false, error: 'tab not found' };
        await browser.tabs.update(tab.id, { active: true });
        await browser.windows.update(tab.windowId, { focused: true });
        return { ok: true };
      }

      case 'close-tab': {
        // 手动/收纳路径：调用方（桌面端用户动作）负责，直接执行。
        // 自动关闭走独立命令 autoclose-close-tab——混版本部署时旧扩展不认识
        // 即不执行，宁可不关不可绕过复核（codex #1）
        await browser.tabs.remove(Number(msg.tabId));
        return { ok: true };
      }

      case 'restore-tab': {
        const url = typeof msg.url === 'string' ? msg.url.trim() : '';
        if (!url || url.length > 16_384) return { ok: false, error: 'invalid restore URL' };
        let protocol = '';
        try { protocol = new URL(url).protocol; } catch { return { ok: false, error: 'invalid restore URL' }; }
        const allowedProtocols = new Set([
          'http:', 'https:', 'file:', 'about:', 'chrome:', 'chrome-search:', 'chrome-extension:',
          'edge:', 'edge-extension:', 'moz-extension:', 'view-source:', 'devtools:',
        ]);
        if (!allowedProtocols.has(protocol)) return { ok: false, error: 'unsupported restore URL scheme' };

        const createProperties: { url: string; active: boolean; windowId?: number; index?: number; pinned?: boolean } = {
          url,
          active: true,
          ...(msg.pinned === true ? { pinned: true } : {}),
        };
        const windowId = Number(msg.windowId);
        if (Number.isInteger(windowId) && windowId >= 0) {
          try {
            const tabs = await browser.tabs.query({ windowId });
            createProperties.windowId = windowId;
            const index = Number(msg.index);
            if (Number.isInteger(index) && index >= 0) createProperties.index = Math.min(index, tabs.length);
          } catch { /* 原窗口已关闭时在当前窗口恢复 */ }
        }
        let tab: { id?: number };
        try {
          tab = await browser.tabs.create(createProperties);
        } catch (error) {
          if (createProperties.windowId === undefined) return { ok: false, error: String(error) };
          delete createProperties.windowId;
          delete createProperties.index;
          try {
            tab = await browser.tabs.create(createProperties);
          } catch (fallbackError) {
            return { ok: false, error: String(fallbackError) };
          }
        }
        if (msg.kept === true) {
          const restoredTabId = tab.id;
          if (!keptStateReady || typeof restoredTabId !== 'number' || !Number.isInteger(restoredTabId)) {
            if (typeof restoredTabId === 'number') await browser.tabs.remove(restoredTabId).catch(() => undefined);
            return { ok: false, error: 'tab lock state unavailable' };
          }
          keptTabIds.add(restoredTabId);
          try {
            await persistKeptTabIds();
          } catch (error) {
            keptTabIds.delete(restoredTabId);
            await browser.tabs.remove(restoredTabId).catch(() => undefined);
            return { ok: false, error: String(error) };
          }
          await scheduleSync();
          pushTabUpsert(restoredTabId);
        }
        return { ok: true, tabId: tab.id };
      }

      case 'set-tab-kept': {
        const tabId = Number(msg.tabId);
        if (!Number.isInteger(tabId) || typeof msg.kept !== 'boolean') return { ok: false, error: 'invalid keep request' };
        if (!keptStateReady) return { ok: false, error: 'tab lock state unavailable' };
        const tab = await browser.tabs.get(tabId).catch(() => null);
        if (!tab) return { ok: false, error: 'tab not found' };
        const sessionStorage = (browser.storage as any).session;
        if (!sessionStorage?.set) return { ok: false, error: 'tab lock storage unavailable' };
        const wasKept = keptTabIds.has(tabId);
        if (msg.kept) keptTabIds.add(tabId); else keptTabIds.delete(tabId);
        try {
          await persistKeptTabIds();
        } catch (error) {
          if (wasKept) keptTabIds.add(tabId); else keptTabIds.delete(tabId);
          return { ok: false, error: String(error) };
        }
        await scheduleSync();
        pushTabUpsert(tabId);
        return { ok: true, kept: msg.kept };
      }

      case 'autoclose-close-tab': {
        const tabId = Number(msg.tabId);
        // 自动关闭命令的最后一道防线：执行瞬间以浏览器真相复核，宁可放过不可错关。
        // 复核+关闭经串行队列执行——并发 close 会在 tabs.query 等待期间相互穿过
        // 「窗口最后一签/活动标签」检查（TOCTOU），串行后每次复核都是最新真相。
        const graceMs = Math.max(0, Number(msg.freshGraceSeconds) || 0) * 1000;
        const expectUrl = typeof msg.expectUrl === 'string' ? msg.expectUrl : '';
        // 命令入口同步捕获的代次（ensureReady 之前）：连接语义死后任务必作废
        const gen = msgGen;
        const connAlive = () =>
          gen === autocloseGeneration &&
          !!desktopWs &&
          desktopWs.readyState === WebSocket.OPEN;
        const run = autocloseQueue.then(async () => {
          // 代次+连接活性守卫：断线后排队任务全部作废——连接语义已死，
          // 新会话的重发快照会重新裁决（codex 中 #1 / agy round5 #3）
          if (!connAlive()) return { ok: false, error: 'connection generation stale' };
          if (!keptStateReady) return { ok: false, error: 'tab lock state unavailable' };
          const t = await browser.tabs.get(tabId).catch(() => null);
          if (!t) return { ok: false, error: 'tab not found' };
          if (keptTabIds.has(tabId)) return { ok: false, error: 'kept tab protected' };
          if (t.active) return { ok: false, error: 'active tab protected' };
          if (t.pinned) return { ok: false, error: 'pinned tab protected' };
          if (t.audible && !(t as any).mutedInfo?.muted) return { ok: false, error: 'audible tab protected' };
          // windowId 缺失/非法时 tabs.query 会退化为全窗口查询或抛错——直接拒关
          if (typeof t.windowId !== 'number' || t.windowId < 0) return { ok: false, error: 'invalid windowId' };
          // URL 绑定 fail-closed：expectUrl 缺失（协议异常）即拒关；
          // 桌面端按投影 URL A 裁决，执行瞬间标签已导航到 B（事件仍在途）
          // 时 B 可能从未留痕——拒关，upsert 落库后下周期重新裁决（codex #2）
          if (!expectUrl) return { ok: false, error: 'expectUrl missing' };
          if (t.url !== expectUrl) return { ok: false, error: 'url drifted' };
          // 预提交导航漏检（agy round4 #2）：loading 中 t.url 仍是旧地址，
          // expectUrl 会匹配——但关闭会杀掉正在装载且从未留痕的目标页；
          // lastAccessed 不因后台导航更新，宽限期挡不住这条路径
          if ((t as any).pendingUrl) return { ok: false, error: 'navigation pending' };
          if (t.status === 'loading') return { ok: false, error: 'tab loading' };
          // 事件在途窗口期内的快速切换兜底：lastAccessed 刚刚更新过即拒关
          // （桌面端事件批 100ms + socket 调度延迟内用户摸过的标签不容错杀）
          if (graceMs > 0) {
            if (!t.lastAccessed) return { ok: false, error: 'lastAccessed unknown' };
            if (Date.now() - t.lastAccessed < graceMs) return { ok: false, error: 'recently accessed' };
          }
          const siblings = await browser.tabs.query({ windowId: t.windowId });
          if (siblings.length <= 1) return { ok: false, error: 'last tab in window protected' };
          if (!connAlive()) return { ok: false, error: 'connection generation stale' };
          if (!keptStateReady) return { ok: false, error: 'tab lock state unavailable' };
          if (keptTabIds.has(tabId)) return { ok: false, error: 'kept tab protected' };
          await browser.tabs.remove(tabId);
          return { ok: true };
        });
        // 队列吞掉内部异常：任一签的失败不得阻塞后续复核
        autocloseQueue = run.then(
          () => undefined,
          () => undefined,
        );
        return run;
      }

      case 'toggle-pin': {
        const tab = tabIndex.get(Number(msg.tabId));
        if (!tab) return { ok: false, error: 'tab not found' };
        await browser.tabs.update(tab.id, { pinned: !tab.pinned });
        return { ok: true };
      }

      case 'toggle-mute': {
        const tab = tabIndex.get(Number(msg.tabId));
        if (!tab) return { ok: false, error: 'tab not found' };
        await browser.tabs.update(tab.id, { muted: !tab.muted });
        return { ok: true };
      }

      case 'discard-tab': {
        const discard = (browser.tabs as any).discard;
        if (typeof discard !== 'function') return { ok: false, error: 'discard not supported' };
        const targetId = Number(msg.tabId);
        const prev = tabIndex.get(targetId);
        const result = await discard(targetId);
        const newId = typeof result?.id === 'number' ? result.id : targetId;
        if (newId !== targetId) {
          await handleTabReplaced(newId, targetId, prev?.windowId ?? result?.windowId ?? -1);
        } else {
          void scheduleSync();
        }
        return { ok: true, tabId: newId, replaced: newId !== targetId };
      }

      case 'toggle-star': {
        const host = String(msg.host || '');
        if (!host) return { ok: false, error: 'host required' };
        const s = ensureHostEntry(host, null);
        s.starred = !s.starred;
        await persistStats();
        broadcastNow();
        return { ok: true };
      }

      // 高频区/关注区点击：该 host 已有存活标签 → 切换；否则新开（用最近一次 URL）
      case 'activate-or-open': {
        const host = String(msg.host || '');
        if (!host) return { ok: false, error: 'host required' };
        const candidates = [...tabIndex.values()].filter((t) => t.host === host && !t.discarded);
        const t = candidates[0];
        if (t) {
          await browser.tabs.update(t.id, { active: true });
          await browser.windows.update(t.windowId, { focused: true });
        } else {
          const s = stats.byHost[host];
          await browser.tabs.create({ url: (s && s.lastUrl) || `https://${host}` });
        }
        return { ok: true };
      }

      case 'update-settings': {
        const s = (msg.settings || {}) as Partial<Settings>;
        settings = {
          ...DEFAULT_SETTINGS,
          ...s,
          weights: { ...DEFAULT_SETTINGS.weights, ...(s.weights || {}) },
          excludedHosts: Array.isArray(s.excludedHosts) ? s.excludedHosts : [],
        };
        await browser.storage.local.set({ [DB.SETTINGS]: settings });
        sidePanelSide = await applySidePanelLayout();
        scheduleBroadcast();
        return { ok: true, sidePanelSide };
      }

      case 'clear-stats': {
        // 保留“关注”标记，但清零统计数字
        const starred: Record<string, HostStats> = {};
        for (const [host, s] of Object.entries(stats.byHost)) {
          if (s.starred) starred[host] = { ...s, visits: 0, activeMs: 0, lastActiveAt: 0 };
        }
        stats = { byHost: starred, total: { activeMs: 0, visits: 0 } };
        await persistStats();
        broadcastNow();
        return { ok: true };
      }

      // 票据 07：侧边栏「一键收纳当前窗口」—— 本 Profile 的指定窗口内可收纳标签
      // 经伴侣桥落库后由桌面端发回关闭命令；先 flush 事件批次再发收纳请求。
      case 'capture-window': {
        const requestId = String(msg.requestId || '');
        if (!requestId) return { ok: false, error: 'requestId required' };
        if (!desktopWs || desktopWs.readyState !== WebSocket.OPEN) {
          return { ok: false, error: '桌面端未连接，无法收纳到资料库' };
        }
        const winId = Number(msg.windowId);
        // 权威集合 = background 内存镜像中该窗口的可收纳标签（sidepanel 只传窗口身份，
        // 排除置顶/内部页/空白页在这里再裁决一次，不依赖侧栏的过滤时机）
        const tabs = captureableTabs(tabsByWindow.get(winId) ?? []);
        if (!tabs.length) return { ok: false, error: '当前窗口没有可收纳的标签' };
        const name =
          String(msg.name || '').trim() ||
          defaultCaptureName(
            tabs.length,
            DESKTOP_BROWSER === 'edge' ? 'Edge' : DESKTOP_BROWSER === 'firefox' ? 'Firefox' : 'Chrome',
          );
        // spec：执行收纳前立即 flush 当前批次（关闭事件与在途事件不竞争）
        desktopBatcher?.flush();
        const frame = buildCaptureRequest(tabs, { requestId, name });
        return await new Promise((resolve) => {
          const timer = setTimeout(() => {
            if (pendingCaptures.delete(requestId)) {
              resolve({ ok: false, error: '桌面端收纳响应超时' });
            }
          }, 30_000);
          pendingCaptures.set(requestId, { resolve, timer });
          desktopSend(frame);
          if (!desktopWs || desktopWs.readyState !== WebSocket.OPEN) {
            clearTimeout(timer);
            if (pendingCaptures.delete(requestId)) {
              resolve({ ok: false, error: '桌面端连接已断开' });
            }
          }
        });
      }

      // 快捷键命令（manifest.commands）：一键收纳当前窗口，走与侧边栏同一条
      // capture_request 通道（flush → 请求 → 等待桌面回执 → 按回执关闭）。
      case 'shortcut-capture-window': {
        if (!desktopWs || desktopWs.readyState !== WebSocket.OPEN) {
          return { ok: false, error: '桌面端未连接，无法收纳到资料库' };
        }
        const win = await browser.windows.getCurrent();
        return handleMessage({
          type: 'capture-window',
          windowId: win.id,
          requestId: `kbd-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        });
      }

      case 'open-options': {
        if (import.meta.env.FIREFOX) {
          await browser.tabs.create({ url: browser.runtime.getURL('/options.html') });
        } else {
          browser.runtime.openOptionsPage();
        }
        return { ok: true };
      }

      // 打开浏览器「外观」设置页，供用户手动切换侧边栏左右位置
      case 'open-sidepanel-settings': {
        if (import.meta.env.FIREFOX) return { ok: false, error: 'Firefox 不支持' };
        try {
          await browser.tabs.create({ url: 'chrome://settings/appearance' });
          return { ok: true };
        } catch (error) {
          return { ok: false, error: String(error) };
        }
      }

      default:
        return { ok: false, error: 'unknown message type' };
    }
    }

  desktopConnect();
  },
});
