/** types.ts — 与 CONTRACT.md 第 5 节一一对应的前端类型（字段名保持 snake_case 不变） */

export type BrowserKind = 'chrome' | 'edge' | 'firefox';
export const BROWSER_KINDS: BrowserKind[] = ['chrome', 'edge', 'firefox'];
export const BROWSER_LABEL: Record<BrowserKind, string> = {
  chrome: 'Chrome / Chromium',
  edge: 'Edge',
  firefox: 'Firefox',
};

/** 当前在线连接的具体产品；归档与精简授权仍按 BrowserKind 的兼容来源存储。 */
export type LiveBrowserProduct = 'chrome' | 'chromium' | 'chrome_family' | 'edge' | 'firefox';
export const LIVE_BROWSER_PRODUCTS: LiveBrowserProduct[] = ['chrome', 'chromium', 'edge', 'firefox'];
export const LIVE_BROWSER_PRODUCT_LABEL: Record<LiveBrowserProduct, string> = {
  chrome: 'Chrome',
  chromium: 'Chromium',
  chrome_family: 'Chrome 系（未识别）',
  edge: 'Edge',
  firefox: 'Firefox',
};

export interface AppInfo {
  data_dir: string;
  db_path: string;
  schema_version: string;
  ws_addr: string;
  db_state: 'ok' | 'error';
  db_error: string;
}

export interface AutocloseSettings {
  enabled: boolean;
  after_seconds: number;
  sleep_enabled: boolean;
  sleep_after_seconds: number;
  paused_until: number;
  whitelist: string[];
  allowed_browsers: string[];
}
export type AutocloseSettingsPatch = Partial<AutocloseSettings>;

export interface AutocloseLogEntry {
  id: number;
  link_id: number;
  url: string;
  title: string;
  host: string;
  browser: string;
  closed_at: number;
}

export interface AutocloseSummary {
  today_count: number;
  total_count: number;
  matched_count: number;
  recent: AutocloseLogEntry[];
}

export interface ArchiveLink {
  id: number;
  url: string;
  host: string;
  title: string;
  first_seen_at: number;
  last_seen_at: number;
  browsers: string[];
  autoclose_count: number;
  last_autoclosed_at: number | null;
}

export interface ArchiveStats {
  total_links: number;
  total_visits: number;
  today_autoclosed: number;
  active_sessions: number;
}

export interface ExtStatusInfo {
  status: 'live' | 'offline';
  connections: number;
  browsers: string[];
  ws_addr: string;
}

export type TabProtection =
  | 'active'
  | 'window_freshest'
  | 'pinned'
  | 'audible'
  | 'non_http'
  | 'no_record'
  | 'excluded'
  | 'whitelisted'
  | 'unknown_use'
  | 'none';

export interface LiveTab {
  id: number;
  windowId: number;
  index: number;
  url: string;
  title: string;
  favIconUrl?: string;
  host: string;
  status: string;
  pinned: boolean;
  muted: boolean;
  audible: boolean;
  discarded: boolean;
  active: boolean;
  kept: boolean;
  lastAccessAt?: number;
  lastUseSec: number | null;
  hasLink: boolean;
  protection: TabProtection;
}

export interface LiveStatePayload {
  type: 'live_state';
  connection_session_id: string;
  browser: string;
  browser_product?: LiveBrowserProduct;
  lean_allowed: boolean;
  paused: boolean;
  grace_remaining_secs: number;
  sleep_allowed?: boolean;
  sleep_grace_remaining_secs?: number;
  /** Desktop receipt time of this relative grace snapshot, not an extension wire field. */
  graceSampleAtSec?: number;
  tabs: LiveTab[];
}

export interface ConnectionEndedPayload {
  type: 'connection_ended';
  connection_session_id: string;
}

export type ExtEventPayload = LiveStatePayload | ConnectionEndedPayload;

export interface AutocloseClosedEvent {
  link_id: number;
  url: string;
  title: string;
  host: string;
  browser: string;
  closed_at: number;
}

export interface AutostartStatus {
  supported: boolean;
  enabled: boolean;
  reason: string;
}

export type LibraryChangedScope = 'snapshot' | 'events' | 'autoclose' | 'settings' | 'excluded';
