/** state.ts — 前端运行时状态容器与初始值 */
import type {
  AppInfo, ArchiveLink, ArchiveStats, AutocloseSettings, AutocloseSummary, AutostartStatus,
  BrowserKind, LiveBrowserProduct, LiveStatePayload,
} from './types';
import type { LinkStatus } from './connection';
import type { ArchiveFilterState } from './filters';

export type TabName = 'archive' | 'log' | 'live';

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
  archiveLoading: boolean;
  archiveError: string;

  summary: AutocloseSummary | null;
  summaryError: string;

  filter: ArchiveFilterState;
  liveBrowserFilter: LiveBrowserProduct | '';
  liveWindowExclusions: Record<string, number[]>;
  liveQuery: string;
  logQuery: string;
  collapsedLiveBrowsers: string[];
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
    ac: { enabled: false, after_seconds: 300, paused_until: 0, whitelist: [], allowed_browsers: [] },
    acLoadState: 'loading',
    acError: '',
    acSaving: false,
    excludedHosts: [],
    excludedError: '',
    archiveStats: null,
    archiveLinks: [],
    archiveLoading: false,
    archiveError: '',
    summary: null,
    summaryError: '',
    filter: { query: '', range: 'all', browser: '' as BrowserKind | '', autoclosedOnly: false },
    liveBrowserFilter: '',
    liveWindowExclusions: {},
    liveQuery: '',
    logQuery: '',
    collapsedLiveBrowsers: [],
    tab: 'live',
    alwaysOnTop: false,
  };
}
