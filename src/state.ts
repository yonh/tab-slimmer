/** state.ts — 前端运行时状态容器与初始值 */
import type {
  AppInfo, ArchiveLink, ArchiveStats, AutocloseSettings, AutocloseSummary, AutostartStatus,
  BrowserKind, LiveBrowserProduct, LiveStatePayload,
} from './types';
import type { LinkStatus } from './connection';
import type { ArchiveFilterState } from './filters';
import { DEFAULT_AUTOCLOSE } from './normalize';

export type TabName = 'archive' | 'log' | 'live';
export type TabCloseMode = 'animated' | 'instant';
export type LiveBrowserLayout = 'horizontal' | 'vertical';

const TAB_CLOSE_MODE_KEY = 'tab-slimmer-close-mode';
const CONTROLBAR_COLLAPSED_KEY = 'tab-slimmer-controlbar-collapsed';
const LIVE_BROWSER_LAYOUT_KEY = 'tab-slimmer-live-browser-layout';

export function loadLiveBrowserLayout(): LiveBrowserLayout {
  try {
    return localStorage.getItem(LIVE_BROWSER_LAYOUT_KEY) === 'vertical' ? 'vertical' : 'horizontal';
  } catch {
    return 'horizontal';
  }
}

export function saveLiveBrowserLayout(layout: LiveBrowserLayout): void {
  try {
    localStorage.setItem(LIVE_BROWSER_LAYOUT_KEY, layout);
  } catch {
    // 忽略写入失败：刷新后回退默认横向布局
  }
}

export function loadControlbarCollapsed(): boolean {
  try {
    return localStorage.getItem(CONTROLBAR_COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

export function saveControlbarCollapsed(collapsed: boolean): void {
  try {
    localStorage.setItem(CONTROLBAR_COLLAPSED_KEY, collapsed ? '1' : '0');
  } catch {
    // 忽略写入失败：刷新后回退默认展开状态
  }
}

export function loadTabCloseMode(): TabCloseMode {
  try {
    return localStorage.getItem(TAB_CLOSE_MODE_KEY) === 'instant' ? 'instant' : 'animated';
  } catch {
    return 'animated';
  }
}

export function saveTabCloseMode(mode: TabCloseMode): void {
  try {
    localStorage.setItem(TAB_CLOSE_MODE_KEY, mode);
  } catch {
    // 忽略写入失败：刷新后回退默认动画倒计时模式
  }
}

export interface ClosingTabState {
  startedAt: number;
  durationMs: number;
  phase: 'countdown' | 'closing' | 'exiting';
}

export interface AppState {
  tauri: boolean;
  update: { phase: 'idle' | 'checking' | 'available' | 'installing'; version: string | null };
  linkStatus: LinkStatus;
  extBrowsers: string[];
  connections: Record<string, LiveStatePayload>;

  appInfo: AppInfo | null;
  appInfoError: string | null;

  autostart: { phase: 'loading' | 'ready' | 'error'; status: AutostartStatus | null; reason: string };

  ac: AutocloseSettings;
  acLoadState: 'loading' | 'ready' | 'error';
  acError: string;
  acSaving: boolean;

  excludedHosts: string[];
  excludedError: string;

  archiveStats: ArchiveStats | null;
  archiveLinks: ArchiveLink[];
  archiveMatchedCount: number | null;
  archiveLoading: boolean;
  archiveLoadingMore: boolean;
  archiveError: string;

  summary: AutocloseSummary | null;
  logLoading: boolean;
  logLoadingMore: boolean;
  summaryError: string;

  filter: ArchiveFilterState;
  liveBrowserFilter: LiveBrowserProduct | '';
  liveBrowserLayout: LiveBrowserLayout;
  liveWindowExclusions: Record<string, number[]>;
  liveQuery: string;
  logQuery: string;
  collapsedLiveBrowsers: string[];
  controlbarCollapsed: boolean;
  freezingProgress: Record<string, { done: number; total: number }>;
  closingTabs: Record<string, ClosingTabState>;
  tabCloseMode: TabCloseMode;
  tab: TabName;
  alwaysOnTop: boolean;
}

export function createInitialState(tauri: boolean): AppState {
  return {
    tauri,
    update: { phase: 'idle', version: null },
    linkStatus: 'never',
    extBrowsers: [],
    connections: {},
    appInfo: null,
    appInfoError: null,
    autostart: { phase: 'loading', status: null, reason: '' },
    ac: { ...DEFAULT_AUTOCLOSE },
    acLoadState: 'loading',
    acError: '',
    acSaving: false,
    excludedHosts: [],
    excludedError: '',
    archiveStats: null,
    archiveLinks: [],
    archiveMatchedCount: null,
    archiveLoading: false,
    archiveLoadingMore: false,
    archiveError: '',
    summary: null,
    logLoading: false,
    logLoadingMore: false,
    summaryError: '',
    filter: { query: '', range: 'all', browser: '' as BrowserKind | '', autoclosedOnly: false },
    liveBrowserFilter: '',
    liveBrowserLayout: loadLiveBrowserLayout(),
    liveWindowExclusions: {},
    liveQuery: '',
    logQuery: '',
    collapsedLiveBrowsers: [],
    controlbarCollapsed: loadControlbarCollapsed(),
    freezingProgress: {},
    closingTabs: {},
    tabCloseMode: loadTabCloseMode(),
    tab: 'live',
    alwaysOnTop: false,
  };
}
