import { describe, expect, it } from 'vitest';
import { relativeTime, fmtTimeShort } from './format';

describe('format', () => {
  it('relativeTime buckets', () => {
    const now = 1_700_000_000;
    expect(relativeTime(now - 10, now)).toBe('刚刚');
    expect(relativeTime(now - 120, now)).toBe('2 分钟前');
    expect(relativeTime(now - 7200, now)).toBe('2 小时前');
    expect(relativeTime(now - 3 * 86400, now)).toBe('3 天前');
    expect(relativeTime(0, now)).toBe('—');
  });
  it('fmtTimeShort handles invalid', () => {
    expect(fmtTimeShort(0)).toBe('—');
    expect(fmtTimeShort(now())).toMatch(/\d{2}:\d{2}$|^\d{4}-\d{2}-\d{2}$/);
  });
});
function now(): number { return 1_700_000_000; }
