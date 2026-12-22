/** events.ts — 事件名与载荷类型（Tauri 事件订阅） */
import type { AutocloseClosedEvent, AutocloseSettings, ExtEventPayload, LiveTab } from './types';
import type { LiveBrowserProduct } from './types';

function parseBrowserProduct(value: unknown, source: unknown): LiveBrowserProduct {
  if (value === 'chrome' || value === 'chromium' || value === 'chrome_family' || value === 'edge' || value === 'firefox') return value;
  if (source === 'edge' || source === 'firefox') return source;
  // 旧版扩展只报告 Chromium API 来源，无法可靠区分 Chrome 与 Chromium。
  return 'chrome_family';
}

export const EVENT_NAMES = [
  'ext-status',
  'ext-event',
  'autoclose-closed',
  'library-changed',
  'autoclose-settings-changed',
  'tray-notice',
] as const;

export type EventName = (typeof EVENT_NAMES)[number];

export interface EventHandlers {
  'ext-status': (status: 'live' | 'offline') => void;
  'ext-event': (payload: ExtEventPayload) => void;
  'autoclose-closed': (payload: AutocloseClosedEvent) => void;
  'library-changed': (scope: string) => void;
  'autoclose-settings-changed': (settings: AutocloseSettings) => void;
  'tray-notice': (message: string) => void;
}

export type ExtractEvent = Record<string, unknown>;

/** 宽松解析 ext-event：兼容 JSON 字符串或已解析对象；无效负载返回 null */
export function parseExtEvent(raw: unknown): ExtEventPayload | null {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { return null; }
  }
  if (!obj || typeof obj !== 'object') return null;
  const o = obj as Record<string, unknown>;
  if (o.type === 'live_state' && typeof o.connection_session_id === 'string' && Array.isArray(o.tabs)) {
    const tabs: LiveTab[] = (o.tabs as LiveTab[])
      .filter((t) => t && typeof t.id === 'number')
      .map((t) => ({ ...t, kept: t.kept === true }));
    return {
      type: 'live_state',
      connection_session_id: o.connection_session_id,
      browser: typeof o.browser === 'string' ? o.browser : '',
      browser_product: parseBrowserProduct(o.browser_product, o.browser),
      lean_allowed: o.lean_allowed === true,
      paused: o.paused === true,
      grace_remaining_secs: Number.isFinite(Number(o.grace_remaining_secs)) ? Number(o.grace_remaining_secs) : 0,
      tabs,
    };
  }
  if (o.type === 'connection_ended' && typeof o.connection_session_id === 'string') {
    return { type: 'connection_ended', connection_session_id: o.connection_session_id };
  }
  return null;
}

/** 订阅全部事件，返回清理函数（组件卸载 / HMR 时调用） */
export async function subscribeAll(handlers: EventHandlers): Promise<() => void> {
  const { listen } = await import('@tauri-apps/api/event');
  const unlisteners: Array<() => void> = [];
  const names = EVENT_NAMES;
  for (const name of names) {
    const cb = handlers[name] as unknown as (payload: unknown) => void;
    const un = await listen<unknown>(name, (evt) => {
      try {
        if (name === 'ext-event') {
          const parsed = parseExtEvent(evt.payload);
          if (!parsed) return;
          cb(parsed);
          return;
        }
        cb(evt.payload);
      } catch (err) { console.error('[event]', name, err); }
    });
    unlisteners.push(un);
  }
  return () => { for (const un of unlisteners) { try { un(); } catch { /* ignore */ } } };
}
