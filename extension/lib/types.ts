/**
 * lib/types.ts — 共享领域类型（background / sidepanel / options / newtab 共用）
 *
 * 迁移自 entrypoints/background.ts 与 entrypoints/sidepanel/main.ts 中各自重复的定义。
 */

export interface Weights {
  time: number;
  visits: number;
  recency: number;
}

export interface Settings {
  topN: number;
  weights: Weights;
  trackActiveTime: boolean;
  excludedHosts: string[];
  historySeeded: boolean;
  sidePanelPosition: 'left' | 'right';
}

/** 单个标签页的快照（background 镜像浏览器状态后广播） */
export interface TabSnapshot {
  id: number;
  windowId: number;
  index: number;
  pinned: boolean;
  active: boolean;
  discarded: boolean;
  kept: boolean;
  url: string;
  title: string;
  favIconUrl: string;
  host: string;
  status: string;
  audible: boolean;
  muted: boolean;
  groupId: number;
  groupTitle: string;
  groupColor: string;
  lastAccessAt: number;
}

/** 按 host 聚合的访问统计（host 是稳定统计实体，tabId 会被浏览器复用） */
export interface HostStats {
  host: string;
  visits: number;
  activeMs: number;
  lastActiveAt: number;
  title: string;
  lastUrl: string;
  favIconUrl: string;
  starred: boolean;
}

export interface StatsDoc {
  byHost: Record<string, HostStats>;
  total: { activeMs: number; visits: number };
}

/** background 向所有扩展页面广播 / get-state 应答的状态快照 */
export interface AppState {
  tabs: TabSnapshot[];
  stats: StatsDoc;
  settings: Settings | null;
  sidePanelSide?: 'left' | 'right' | null;
}
