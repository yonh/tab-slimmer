import { describe, expect, it } from 'vitest';
import { parseExtEvent } from './events';

describe('parseExtEvent', () => {
  it('parses JSON string live_state payload', () => {
    const raw = JSON.stringify({
      type: 'live_state',
      connection_session_id: 'c1-abc',
      browser: 'chrome',
      lean_allowed: true,
      paused: false,
      grace_remaining_secs: 45,
      tabs: [{ id: 1, windowId: 1, index: 0, url: 'https://a.com', title: 'A', host: 'a.com', status: 'complete', pinned: false, muted: false, audible: false, discarded: false, active: false, kept: false, lastUseSec: 100, hasLink: true, protection: 'none' }],
    });
    const parsed = parseExtEvent(raw);
    expect(parsed?.type).toBe('live_state');
    if (parsed?.type === 'live_state') {
      expect(parsed.connection_session_id).toBe('c1-abc');
      expect(parsed.grace_remaining_secs).toBe(45);
      expect(parsed.tabs).toHaveLength(1);
    }
  });

  it('parses connection_ended and rejects malformed JSON', () => {
    expect(parseExtEvent(JSON.stringify({ type: 'connection_ended', connection_session_id: 'c1-abc' }))).toEqual({
      type: 'connection_ended',
      connection_session_id: 'c1-abc',
    });
    expect(parseExtEvent('{bad json')).toBeNull();
    expect(parseExtEvent(JSON.stringify({ type: 'unknown' }))).toBeNull();
  });
});
