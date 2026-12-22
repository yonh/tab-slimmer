/**
 * lib/ui.ts — 共享 UI 工具（favicon 兜底 / HTML 转义 / 时长格式化）
 *
 * 由 entrypoints/sidepanel/favicon.ts 与 sidepanel/main.ts 中的重复实现迁入。
 */

export const PLACEHOLDER_ICON =
  'data:image/svg+xml,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="#9aa0b0" opacity="0.4"/></svg>',
  );

export function firefoxFaviconFor(favIconUrl?: string): string {
  // Firefox 暴露的是标签页真实图标 URL：除了 http(s)，常见 data: URL 及
  // 浏览器内部页的其它 scheme。让 <img> 加载浏览器提供的 URL，失败走 error 兜底
  // 比在这里丢弃合法的非 http 图标更稳妥。
  return favIconUrl?.trim() || PLACEHOLDER_ICON;
}

/**
 * Chromium 使用 `/_favicon/`（需要 favicon 权限）加载任意站点图标；
 * Firefox 没有该 API，直接使用 tabs API 提供的 favIconUrl，失败时兜底占位图。
 */
export function faviconFor(url?: string, favIconUrl?: string): string {
  if (import.meta.env.FIREFOX) {
    return firefoxFaviconFor(favIconUrl);
  }
  if (!/^https?:/i.test(url || '')) return PLACEHOLDER_ICON;
  const base = new URL(browser.runtime.getURL('/_favicon/' as any)).href;
  return `${base}?pageUrl=${encodeURIComponent(url!)}&size=16`;
}

export function escapeHtml(s: string | null | undefined): string {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function fmtMs(ms: number): string {
  const m = ms / 60000;
  if (m < 1) return `${Math.round(ms / 1000)} 秒`;
  if (m < 60) return `${Math.round(m)} 分钟`;
  return `${(m / 60).toFixed(1)} 小时`;
}

/** 页面通用：querySelector 简写，缺失时直接抛错 */
export function $<T extends Element>(sel: string): T {
  const el = document.querySelector<T>(sel);
  if (!el) throw new Error(`missing element: ${sel}`);
  return el;
}

/** 页面通用：向 background 发送命令消息 */
export async function send(type: string, payload: Record<string, unknown> = {}): Promise<any> {
  return await browser.runtime.sendMessage({ type, ...payload });
}