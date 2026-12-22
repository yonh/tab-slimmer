import { describe, expect, it } from 'vitest';
import { protectionBadge, PROTECTION_LABEL, countdownState, summarizeOnline } from './protection';
import type { TabProtection } from './types';

const ALL: TabProtection[] = ['active','window_freshest','pinned','audible','non_http','no_record','excluded','whitelisted','unknown_use','none'];

describe('protectionBadge', () => {
  it('labels all protections', () => {
    for (const p of ALL) {
      const b = protectionBadge(p);
      expect(b.label).toBe(PROTECTION_LABEL[p]);
      expect(b.protected).toBe(p !== 'none');
    }
  });
  it('unknown value falls back to 证据未知 and stays protected', () => {
    const b = protectionBadge('bogus' as TabProtection);
    expect(b.label).toBe('证据未知');
    expect(b.protected).toBe(true);
  });
});

describe('countdownState', () => {
  const conn = { lean_allowed: true, paused: false, grace_remaining_secs: 0, enabled: true };
  it('protected tab shows only badge', () => {
    const st = countdownState({ protection: 'pinned', lastUseSec: 100 }, conn, 300, 1000);
    expect(st.kind).toBe('protected');
  });
  it('disabled mode', () => {
    expect(countdownState({ protection: 'none', lastUseSec: 100 }, { ...conn, enabled: false }, 300, 1000).kind).toBe('closed_mode');
  });
  it('not allowed browser', () => {
    expect(countdownState({ protection: 'none', lastUseSec: 100 }, { ...conn, lean_allowed: false }, 300, 1000).kind).toBe('not_allowed');
  });
  it('paused', () => {
    expect(countdownState({ protection: 'none', lastUseSec: 100 }, { ...conn, paused: true }, 300, 1000).kind).toBe('paused');
  });
  it('grace period', () => {
    const st = countdownState({ protection: 'none', lastUseSec: 100 }, { ...conn, grace_remaining_secs: 45 }, 300, 1000);
    expect(st.kind).toBe('grace');
    expect(st.text).toContain('45');
  });
  it('countdown remaining seconds', () => {
    const st = countdownState({ protection: 'none', lastUseSec: 700 }, conn, 300, 800);
    expect(st.kind).toBe('countdown');
    expect(st.kind === 'countdown' ? st.countdown : -1).toBe(200);
    expect(st.text).toBe('约 3 分 20 秒后自动归档');
  });
  it('countdown under a minute', () => {
    const st = countdownState({ protection: 'none', lastUseSec: 750 }, conn, 300, 1000);
    expect(st.kind === 'countdown' ? st.countdown : -1).toBe(50);
    expect(st.text).toBe('约 50 秒后自动归档');
  });
  it('elapsed beyond threshold → ready', () => {
    const st = countdownState({ protection: 'none', lastUseSec: 500 }, conn, 300, 1000);
    expect(st.kind).toBe('countdown');
    expect(st.kind === 'countdown' && st.countdown).toBe(0);
    expect(st.text).toContain('已达到闲置时限');
  });
  it('seconds-only text', () => {
    const st = countdownState({ protection: 'none', lastUseSec: 720 }, conn, 300, 1000);
    expect(st.kind === 'countdown' ? st.countdown : -1).toBe(20);
    expect(st.text).toBe('约 20 秒后自动归档');
  });
  it('unknown lastUse falls back to protected', () => {
    const st = countdownState({ protection: 'none', lastUseSec: null }, conn, 300, 1000);
    expect(st.kind).toBe('protected');
  });
});

describe('summarizeOnline', () => {
  it('counts connections and tabs per browser', () => {
    const base = { type: 'live_state' as const, lean_allowed: true, paused: false, grace_remaining_secs: 0, tabs: [] as never[] };
    const out = summarizeOnline({
      a: { ...base, connection_session_id: 'a', browser: 'chrome', tabs: [{ id: 1 } as never] },
      b: { ...base, connection_session_id: 'b', browser: 'chrome', tabs: [{ id: 2 } as never, { id: 3 } as never] },
    });
    expect(out.connections).toBe(2);
    expect(out.tabs).toBe(3);
    expect(out.byBrowser.chrome).toBe(3);
  });
});
