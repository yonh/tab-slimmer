import { describe, expect, it } from 'vitest';
import {
  parseHostList, normalizeHosts, formatHostList, normalizeAllowedBrowsers, normalizeAutoclose,
  normalizeAutoclosePatch, parseAfterSecondsInput, clampAfterSeconds, formatDuration,
} from './normalize';

describe('parseHostList', () => {
  it('splits on newline/comma/space, trims, lowercases, dedupes', () => {
    expect(parseHostList(' Example.COM,\nfoo.com  example.com\nBAR.org ,, ')).toEqual(['example.com', 'foo.com', 'bar.org']);
  });
  it('strips leading dots and trailing slashes', () => {
    expect(parseHostList('.sub.example.com, sub.example.com/, other.com')).toEqual(['sub.example.com', 'other.com']);
  });
  it('empty input → []', () => {
    expect(parseHostList('')).toEqual([]);
    expect(parseHostList(null)).toEqual([]);
  });
});

describe('normalizeHosts / formatHostList', () => {
  it('normalizes array', () => {
    expect(normalizeHosts([' A.com ', 'a.com', '', 'b.com'])).toEqual(['a.com', 'b.com']);
    expect(normalizeHosts(null)).toEqual([]);
  });
  it('formats one per line', () => {
    expect(formatHostList(['a.com', 'b.com'])).toBe('a.com\nb.com');
  });
});

describe('allowed_browsers', () => {
  it('keeps only chrome/edge/firefox deduped', () => {
    expect(normalizeAllowedBrowsers(['Chrome', 'safari', 'EDGE', 'chrome', 42])).toEqual(['chrome', 'edge']);
    expect(normalizeAllowedBrowsers('chrome')).toEqual([]);
  });
});

describe('after_seconds', () => {
  it('clamps to [60,3600]', () => {
    expect(clampAfterSeconds(10)).toBe(60);
    expect(clampAfterSeconds(99999)).toBe(3600);
    expect(clampAfterSeconds('nan')).toBe(300);
    expect(clampAfterSeconds(120)).toBe(120);
  });
  it('validates custom input', () => {
    expect(parseAfterSecondsInput('120')).toEqual({ ok: true, seconds: 120 });
    expect(parseAfterSecondsInput('59').ok).toBe(false);
    expect(parseAfterSecondsInput('3601').ok).toBe(false);
    expect(parseAfterSecondsInput('abc').ok).toBe(false);
  });
  it('formats duration', () => {
    expect(formatDuration(300)).toBe('5 分钟');
    expect(formatDuration(90)).toBe('90 秒');
  });
});

describe('normalizeAutoclose', () => {
  it('fills defaults and normalizes fields', () => {
    expect(normalizeAutoclose({ after_seconds: 30, whitelist: [' A.com '], allowed_browsers: ['edge', 'nope'] })).toEqual({
      enabled: false, after_seconds: 60, paused_until: 0, whitelist: ['a.com'], allowed_browsers: ['edge'],
    });
  });
  it('patch only includes provided keys', () => {
    expect(normalizeAutoclosePatch({ enabled: true, whitelist: ['X.com'] })).toEqual({ enabled: true, whitelist: ['x.com'] });
  });
});
