import { describe, expect, it } from 'vitest';
import { escapeHtml, isHttpUrl, hostOf } from './escape';

describe('escapeHtml', () => {
  it('escapes all five HTML special chars', () => {
    expect(escapeHtml('<script>alert("x&y")</script>')).toBe('&lt;script&gt;alert(&quot;x&amp;y&quot;)&lt;/script&gt;');
    expect(escapeHtml("it's")).toBe('it&#39;s');
  });
  it('handles null/undefined/numbers', () => {
    expect(escapeHtml(null)).toBe('');
    expect(escapeHtml(undefined)).toBe('');
    expect(escapeHtml(12 as unknown as string)).toBe('12');
  });
});

describe('isHttpUrl', () => {
  it('accepts http/https only', () => {
    expect(isHttpUrl('https://example.com/a?b=1')).toBe(true);
    expect(isHttpUrl('  http://example.com')).toBe(true);
    expect(isHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isHttpUrl('file:///etc/passwd')).toBe(false);
    expect(isHttpUrl('chrome://extensions')).toBe(false);
    expect(isHttpUrl('')).toBe(false);
    expect(isHttpUrl(null)).toBe(false);
  });
});

describe('hostOf', () => {
  it('extracts host or empty', () => {
    expect(hostOf('https://docs.example.com/x')).toBe('docs.example.com');
    expect(hostOf('not a url')).toBe('');
  });
});
