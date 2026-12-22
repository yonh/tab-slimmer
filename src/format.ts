/** format.ts — 时间与文本格式化（纯本地，无外部请求） */

export function fmtTimeShort(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '—';
  const d = new Date(sec * 1000);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const hm = `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`;
  if (sameDay) return hm;
  const sameYear = d.getFullYear() === now.getFullYear();
  const md = `${(d.getMonth() + 1).toString().padStart(2, '0')}-${d.getDate().toString().padStart(2, '0')}`;
  return sameYear ? `${md} ${hm}` : `${d.getFullYear()}-${md}`;
}

export function relativeTime(sec: number, nowSec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '—';
  const diff = Math.max(0, Math.floor(nowSec - sec));
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  if (diff < 30 * 86400) return `${Math.floor(diff / 86400)} 天前`;
  return fmtTimeShort(sec);
}
