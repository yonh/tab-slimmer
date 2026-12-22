import { describe, expect, it } from 'vitest';
import { linkStatusOf, deriveLinkStatus, LINK_STATUS_TEXT } from './connection';

describe('linkStatusOf', () => {
  it('live → live', () => {
    expect(linkStatusOf('live', false)).toBe('live');
    expect(linkStatusOf('live', true)).toBe('live');
  });
  it('offline + everConnected → interrupted', () => {
    expect(linkStatusOf('offline', true)).toBe('interrupted');
  });
  it('offline + never → never', () => {
    expect(linkStatusOf('offline', false)).toBe('never');
  });
  it('deriveLinkStatus uses ext_status', () => {
    expect(deriveLinkStatus({ status: 'live', connections: 1, browsers: ['chrome'], ws_addr: '' }, false)).toBe('live');
    expect(deriveLinkStatus({ status: 'offline', connections: 0, browsers: [], ws_addr: '' }, true)).toBe('interrupted');
    expect(deriveLinkStatus(null, false)).toBe('never');
  });
  it('texts are defined for all three states', () => {
    expect(LINK_STATUS_TEXT.live).toBeTruthy();
    expect(LINK_STATUS_TEXT.interrupted).toBeTruthy();
    expect(LINK_STATUS_TEXT.never).toBeTruthy();
  });
});
