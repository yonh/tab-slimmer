/** connection.ts — 三态连接判断：已连接 / 曾连接·已断开 / 从未连接 */
import type { ExtStatusInfo } from './types';

export type LinkStatus = 'live' | 'interrupted' | 'never';

const EVER_CONNECTED_KEY = 'tab-slimmer-ever-connected';

export function linkStatusOf(status: 'live' | 'offline', everConnected: boolean): LinkStatus {
  if (status === 'live') return 'live';
  return everConnected ? 'interrupted' : 'never';
}

export const LINK_STATUS_TEXT: Record<LinkStatus, string> = {
  live: '已连接',
  interrupted: '曾连接 · 已断开',
  never: '从未连接',
};

export const LINK_STATUS_TITLE: Record<LinkStatus, string> = {
  live: '已连接浏览器扩展 · 点击查看详情',
  interrupted: '扩展连接已断开 · 点击查看',
  never: '未检测到扩展 · 点击打开安装引导',
};

export function loadEverConnected(): boolean {
  try {
    return localStorage.getItem(EVER_CONNECTED_KEY) === '1';
  } catch {
    return false;
  }
}

export function markEverConnected(): void {
  try {
    localStorage.setItem(EVER_CONNECTED_KEY, '1');
  } catch {
    // 忽略写入失败：标记缺失只会让断连显示为从未连接
  }
}

/** 从 ext_status 与历史标记推导三态 */
export function deriveLinkStatus(info: ExtStatusInfo | null, everConnected: boolean): LinkStatus {
  return linkStatusOf(info?.status === 'live' ? 'live' : 'offline', everConnected);
}
