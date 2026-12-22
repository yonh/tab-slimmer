/** escape.ts — 动态文本 HTML 转义（所有 innerHTML 拼接必须经过此函数） */

export function escapeHtml(s: string | null | undefined): string {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** 仅允许 http/https 链接（open_urls 唯一合法输入） */
export function isHttpUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  return /^https?:\/\//i.test(url.trim());
}

/** 提取 host（用于展示兜底，非外链请求） */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}
