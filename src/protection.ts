/** protection.ts — 保护徽标文案与自动归档倒计时计算 */
import type { TabProtection, LiveStatePayload } from './types';

export const PROTECTION_LABEL: Record<TabProtection, string> = {
  active: '活动',
  window_freshest: '窗口最新',
  pinned: '固定',
  audible: '有声',
  non_http: '非网页',
  no_record: '无留痕',
  excluded: '排除',
  whitelisted: '白名单',
  unknown_use: '证据未知',
  none: '可自动归档',
};

export interface ProtectionBadge {
  label: string;
  /** 是否被保护（true = 豁免，不会自动关闭） */
  protected: boolean;
  tone: 'active' | 'fresh' | 'pinned' | 'audible' | 'muted' | 'excluded' | 'none';
  title: string;
}

export const PROTECTION_META: Record<TabProtection, { tone: ProtectionBadge['tone']; title: string }> = {
  active: { tone: 'active', title: '当前活动标签：正在使用，永不自动关闭' },
  window_freshest: { tone: 'fresh', title: '窗口内最近使用：防整窗关闭，永不自动关闭' },
  pinned: { tone: 'pinned', title: '固定标签：永不自动关闭' },
  audible: { tone: 'audible', title: '正在播放声音（未静音）：永不自动关闭' },
  non_http: { tone: 'muted', title: '非 http/https 页面：不归档也不自动关闭' },
  no_record: { tone: 'muted', title: '无耐久留痕：不自动关闭' },
  excluded: { tone: 'excluded', title: '隐私排除站点：不入库、不自动关闭' },
  whitelisted: { tone: 'muted', title: '站点白名单：永不自动关闭' },
  unknown_use: { tone: 'muted', title: '使用证据未知：保守起见不自动关闭' },
  none: { tone: 'none', title: '无保护，达到闲置时限后会自动归档并关闭' },
};

export function protectionBadge(p: TabProtection | null | undefined): ProtectionBadge {
  const key: TabProtection = p && p in PROTECTION_LABEL ? p : 'unknown_use';
  return {
    label: PROTECTION_LABEL[key],
    protected: key !== 'none',
    tone: PROTECTION_META[key].tone,
    title: PROTECTION_META[key].title,
  };
}

export type CountdownState =
  | { kind: 'none'; text: string; countdown: number | null }
  | { kind: 'protected'; text: string }
  | { kind: 'closed_mode'; text: string }
  | { kind: 'not_allowed'; text: string }
  | { kind: 'paused'; text: string }
  | { kind: 'grace'; text: string; countdown: number | null }
  | { kind: 'countdown'; text: string; countdown: number };

/** Pick the next actually eligible action, accounting for each connection grace independently. */
export function countdownState(
  tab: { protection: TabProtection; lastUseSec: number | null; discarded?: boolean },
  conn: {
    lean_allowed: boolean; paused: boolean; grace_remaining_secs: number; enabled: boolean;
    sleep_enabled?: boolean; sleep_allowed?: boolean; sleep_grace_remaining_secs?: number;
  },
  afterSeconds: number,
  nowSec: number,
  sleepAfterSeconds = afterSeconds,
): CountdownState {
  if (tab.protection !== 'none') return { kind: 'protected', text: PROTECTION_LABEL[tab.protection] ?? PROTECTION_LABEL.unknown_use };
  if (!conn.enabled && !conn.sleep_enabled) return { kind: 'closed_mode', text: '自动休眠与自动归档均已关闭' };
  const elapsed = Math.max(0, nowSec - (tab.lastUseSec ?? nowSec));
  const actions: { label: string; after: number; allowed: boolean; grace: number }[] = [];
  if (conn.enabled) actions.push({ label: '自动归档', after: afterSeconds, allowed: conn.lean_allowed, grace: conn.grace_remaining_secs });
  if (conn.sleep_enabled && !tab.discarded) {
    if (conn.sleep_allowed === undefined || conn.sleep_grace_remaining_secs === undefined)
      return { kind: 'none', text: '自动休眠状态未同步', countdown: null };
    actions.push({ label: '自动休眠', after: sleepAfterSeconds, allowed: conn.sleep_allowed, grace: conn.sleep_grace_remaining_secs });
  }
  if (!actions.length) return { kind: 'none', text: '', countdown: null };
  const eligible = actions.filter(action => action.allowed);
  if (!eligible.length) return { kind: 'not_allowed', text: '当前浏览器未授权或连接未就绪' };
  // The action threshold and connection grace are distinct gates. Archive wins ties.
  const due = (action: typeof actions[number]) => Math.max(0, action.after - elapsed, action.grace);
  const action = eligible.reduce((first, next) => due(next) < due(first) ? next : first);
  if (conn.paused) return { kind: 'paused', text: action.label + '已暂停' };
  const grace = Math.max(0, Math.floor(action.grace || 0));
  if (grace > 0) return { kind: 'grace', text: action.label + '连接保护期剩余 ' + grace + ' 秒', countdown: grace };
  if (tab.lastUseSec === null || !Number.isFinite(tab.lastUseSec)) {
    return { kind: 'protected', text: PROTECTION_LABEL.unknown_use };
  }
  const remaining = Math.max(0, Math.floor(due(action)));
  if (remaining <= 0) return { kind: 'countdown', text: '已达到闲置时限，等待' + action.label, countdown: 0 };
  const mins = Math.floor(remaining / 60);
  const secs = remaining % 60;
  const text = (mins > 0 ? '约 ' + mins + ' 分 ' + secs.toString().padStart(2, '0') + ' 秒后' : '约 ' + secs + ' 秒后') + action.label;
  return { kind: 'countdown', text, countdown: remaining };
}

export interface OnlineSummary {
  connections: number;
  tabs: number;
  byBrowser: Record<string, number>;
}

/** 汇总在线标签数量（按连接去重） */
export function summarizeOnline(connections: Record<string, LiveStatePayload>): OnlineSummary {
  const byBrowser: Record<string, number> = {};
  let tabs = 0;
  for (const conn of Object.values(connections)) {
    tabs += conn.tabs.length;
    byBrowser[conn.browser] = (byBrowser[conn.browser] ?? 0) + conn.tabs.length;
  }
  return { connections: Object.keys(connections).length, tabs, byBrowser };
}
