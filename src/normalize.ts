/** normalize.ts — 文本归一化：站点白名单 / 隐私排除站点 / 浏览器列表 */
import { BROWSER_KINDS, type BrowserKind, type AutocloseSettings, type AutocloseSettingsPatch } from './types';

/** 站点文本解析（换行或逗号分隔）→ trim / 小写 / 去空 / 去重 */
export function parseHostList(input: string | null | undefined): string[] {
  if (!input) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of String(input).split(/[\n,，;；\s]+/)) {
    const token = raw.trim().toLowerCase().replace(/^\.+/, '').replace(/\/+$/, '');
    if (!token || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

/** 归一化主机列表（trim/小写/去空/去重），用于后端返回值与保存参数 */
export function normalizeHosts(list: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const h = raw.trim().toLowerCase();
    if (!h || seen.has(h)) continue;
    seen.add(h);
    out.push(h);
  }
  return out;
}

/** 主机渲染成多行文本（回显到 textarea） */
export function formatHostList(list: readonly string[] | null | undefined): string {
  return normalizeHosts(list).join('\n');
}

export function normalizeAllowedBrowsers(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const out: BrowserKind[] = [];
  for (const entry of list) {
    if (typeof entry !== 'string') continue;
    const b = entry.trim().toLowerCase() as BrowserKind;
    if (BROWSER_KINDS.includes(b) && !out.includes(b)) out.push(b);
  }
  return out;
}

export const DEFAULT_AUTOCLOSE: AutocloseSettings = {
  enabled: false,
  after_seconds: 300,
  paused_until: 0,
  whitelist: [],
  allowed_browsers: [],
};

export const AUTOCLOSE_PRESETS = [60, 300, 600];
export const AFTER_SECONDS_MIN = 60;
export const AFTER_SECONDS_MAX = 3600;

export function clampAfterSeconds(value: unknown): number {
  const n = Number(value);
  const secs = Number.isFinite(n) ? Math.floor(n) : DEFAULT_AUTOCLOSE.after_seconds;
  return Math.min(AFTER_SECONDS_MAX, Math.max(AFTER_SECONDS_MIN, secs));
}

/** 校验自定义秒数输入：非法/越界返回 null（调用方据此报错） */
export function parseAfterSecondsInput(input: string): { ok: true; seconds: number } | { ok: false; error: string } {
  const t = String(input).trim();
  if (!/^\d+$/.test(t)) return { ok: false, error: '请输入整数秒数' };
  const n = Number(t);
  if (!Number.isFinite(n) || n < AFTER_SECONDS_MIN || n > AFTER_SECONDS_MAX) {
    return { ok: false, error: `请输入 ${AFTER_SECONDS_MIN}–${AFTER_SECONDS_MAX} 秒之间的整数` };
  }
  return { ok: true, seconds: n };
}

export function normalizeAutoclose(input: Partial<AutocloseSettings> & { allowed_browsers?: unknown }): AutocloseSettings {
  return {
    enabled: input.enabled === true,
    after_seconds: clampAfterSeconds(input.after_seconds),
    paused_until: Number.isFinite(Number(input.paused_until)) ? Math.max(0, Math.floor(Number(input.paused_until))) : 0,
    whitelist: normalizeHosts(input.whitelist),
    allowed_browsers: normalizeAllowedBrowsers(input.allowed_browsers),
  };
}

export function normalizeAutoclosePatch(patch: AutocloseSettingsPatch): AutocloseSettingsPatch {
  const out: AutocloseSettingsPatch = {};
  if (patch.enabled !== undefined) out.enabled = patch.enabled;
  if (patch.after_seconds !== undefined) out.after_seconds = clampAfterSeconds(patch.after_seconds);
  if (patch.paused_until !== undefined) {
    out.paused_until = Number.isFinite(Number(patch.paused_until)) ? Math.max(0, Math.floor(Number(patch.paused_until))) : 0;
  }
  if (patch.whitelist !== undefined) out.whitelist = normalizeHosts(patch.whitelist);
  if (patch.allowed_browsers !== undefined) out.allowed_browsers = normalizeAllowedBrowsers(patch.allowed_browsers);
  return out;
}

export function formatDuration(seconds: number): string {
  if (seconds >= 60 && seconds % 60 === 0) return `${seconds / 60} 分钟`;
  return `${seconds} 秒`;
}
