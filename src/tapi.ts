/** tapi.ts — 薄封装 @tauri-apps/api（仅在 Tauri 环境调用；浏览器预览如实降级） */
import type {
  AppInfo, ArchiveLink, ArchiveStats, AutocloseSettings, AutocloseSettingsPatch, AutocloseSummary,
  AutostartStatus, ExtStatusInfo, LiveStatePayload,
} from './types';

declare global {
  interface Window { __TAURI_INTERNALS__?: unknown }
}

export function isTauri(): boolean {
  return typeof window !== 'undefined' && !!window.__TAURI_INTERNALS__;
}

export class NotTauriError extends Error {
  constructor() {
    super('请在 TabSlimmer 桌面端中运行');
    this.name = 'NotTauriError';
  }
}

export interface ArchiveQueryInvokeArgs {
  from: number | null;
  to: number | null;
  query: string | null;
  host: string | null;
  browser: string | null;
  autoclosedOnly: boolean;
  limit: number | null;
  offset?: number | null;
}

export type ArchiveCountInvokeArgs = Omit<ArchiveQueryInvokeArgs, 'limit' | 'offset'>;

async function invokeCore<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri()) throw new NotTauriError();
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(cmd, args);
}

export const api = {
  setAlwaysOnTop: (on: boolean) => invokeCore<void>('set_always_on_top', { on }),
  appInfo: () => invokeCore<AppInfo>('app_info'),
  autocloseGet: () => invokeCore<AutocloseSettings>('autoclose_get'),
  autocloseSet: (settings: AutocloseSettingsPatch) => invokeCore<AutocloseSettings>('autoclose_set', { settings }),
  autocloseRecentLog: (limit = 100, offset = 0, query: string | null = null) =>
    invokeCore<AutocloseSummary>('autoclose_recent_log', { limit, offset, query }),
  excludedHostsGet: () => invokeCore<string[]>('excluded_hosts_get'),
  excludedHostsSet: (hosts: string[]) => invokeCore<string[]>('excluded_hosts_set', { hosts }),
  archiveLinks: (args: ArchiveQueryInvokeArgs) => invokeCore<ArchiveLink[]>('archive_links', { ...args }),
  archiveLinksCount: (args: ArchiveCountInvokeArgs) => invokeCore<number>('archive_links_count', { ...args }),
  archiveStats: () => invokeCore<ArchiveStats>('archive_stats'),
  openUrls: (urls: string[], target?: string | null) => invokeCore<{ opened: number }>('open_urls', { urls, target: target ?? null }),
  extStatus: () => invokeCore<ExtStatusInfo>('ext_status'),
  extCommand: (command: Record<string, unknown>, connectionSessionId?: string | null) =>
    invokeCore<string>('ext_command', { command, connectionSessionId: connectionSessionId ?? null }),
  liveTabsSnapshot: () => invokeCore<LiveStatePayload[]>('live_tabs_snapshot'),
  autostartStatus: () => invokeCore<AutostartStatus>('autostart_status'),
  setLaunchAtLogin: (enabled: boolean) => invokeCore<void>('set_launch_at_login', { enabled }),
  detectBrowsers: (apps: string[]) => invokeCore<string[]>('detect_browsers', { apps }),
  openExtPage: (app: string, url: string) => invokeCore<void>('open_ext_page', { app, url }),
  revealBuildDirectory: (path: string) => invokeCore<void>('reveal_build_directory', { path }),
  quit: () => invokeCore<void>('quit_app'),
  revealDataDir: () => invokeCore<void>('reveal_data_dir'),
};

export function errText(e: unknown): string {
  if (e instanceof Error) return e.message || String(e);
  if (typeof e === 'string') return e;
  try { return JSON.stringify(e); } catch { return String(e); }
}
