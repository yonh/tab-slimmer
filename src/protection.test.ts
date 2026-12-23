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

describe('independent automation countdowns', () => {
  const tab = { protection: 'none' as const, lastUseSec: 950 };
  const conn = { enabled: true, lean_allowed: true, grace_remaining_secs: 0,
    sleep_enabled: true, sleep_allowed: true, sleep_grace_remaining_secs: 0, paused: false };
  const state = (patch: Partial<typeof conn> = {}, archive = 300, sleep = 60, discarded = false) =>
    countdownState({ ...tab, discarded }, { ...conn, ...patch }, archive, 1000, sleep);
  it('shows the sole enabled action and handles pause, authorization and grace for sleep', () => {
    expect(state({ enabled: false }).text).toBe('约 10 秒后自动休眠');
    expect(state({ sleep_enabled: false }).text).toContain('自动归档');
    expect(state({ enabled: false, paused: true }).text).toBe('自动休眠已暂停');
    expect(state({ enabled: false, sleep_allowed: false }).kind).toBe('not_allowed');
    expect(state({ enabled: false, sleep_grace_remaining_secs: 50 })).toMatchObject({ kind: 'grace', countdown: 50 });
  });
  it('selects the first effective action and prefers archive at equal deadline', () => {
    expect(state().text).toBe('约 10 秒后自动休眠');
    expect(state({}, 60, 300).text).toBe('约 10 秒后自动归档');
    expect(state({}, 60, 60).text).toBe('约 10 秒后自动归档');
    expect(state({}, 35, 45).text).toContain('等待自动归档');
    expect(state({ sleep_grace_remaining_secs: 270 }).text).toContain('自动归档');
  });
  it('still forecasts archive for a discarded tab but never repeats sleep', () => {
    expect(state({}, 300, 60, true).text).toContain('自动归档');
    expect(state({ enabled: false }, 300, 60, true).text).toBe('');
    expect(state({ enabled: false, sleep_enabled: false }, 300, 60, true).text).toBe('自动休眠与自动归档均已关闭');
  });
  it('uses the remaining archive connection grace after sleep has become eligible', () => {
    const connected70 = { ...conn, grace_remaining_secs: 230 };
    const idle250 = { protection: 'none' as const, lastUseSec: 750 };
    expect(countdownState(idle250, connected70, 300, 1000, 60).text).toContain('等待自动休眠');
    expect(countdownState({ ...idle250, discarded: true }, connected70, 300, 1000, 60))
      .toMatchObject({ kind: 'grace', countdown: 230 });
    expect(countdownState({ ...idle250, lastUseSec: 600, discarded: true }, { ...conn, grace_remaining_secs: 210 }, 300, 1000, 60))
      .toMatchObject({ kind: 'grace', countdown: 210 });
  });
  it('does not infer sleep eligibility from legacy archive payloads', () => {
    expect(state({ sleep_allowed: undefined, sleep_grace_remaining_secs: undefined }).text).toBe('自动休眠状态未同步');
  });
});
