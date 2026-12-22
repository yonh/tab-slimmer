import { describe, expect, it } from 'vitest';
import { buildArchiveQuery, rangeFromSec, findOnlineTab, rowActionFor, preferredOpenTarget, reopenTargetForBrowser, groupLiveTabs, filterLiveGroups } from './filters';
import type { LiveStatePayload, ArchiveLink } from './types';

const NOW = 1_700_000_000;

function live(session: string, browser: string, tabs: Partial<{ id: number; windowId: number; index: number; url: string; host: string; title: string; protection: string }>[]): LiveStatePayload {
  return {
    type: 'live_state', connection_session_id: session, browser, lean_allowed: true, paused: false, grace_remaining_secs: 0,
    tabs: tabs.map((t) => ({ id: t.id ?? 1, windowId: t.windowId ?? 1, index: t.index ?? 0, url: t.url ?? '', title: t.title ?? '', host: t.host ?? '', favIconUrl: undefined, status: 'complete', pinned: false, muted: false, audible: false, discarded: false, active: false, kept: false, lastUseSec: null, hasLink: true, protection: (t.protection ?? 'none') as never })),
  };
}

describe('rangeFromSec', () => {
  it('1h/7d/30d relative, today local midnight, all null', () => {
    expect(rangeFromSec('1h', NOW)).toBe(NOW - 3600);
    expect(rangeFromSec('7d', NOW)).toBe(NOW - 7 * 86400);
    expect(rangeFromSec('30d', NOW)).toBe(NOW - 30 * 86400);
    expect(rangeFromSec('all', NOW)).toBeNull();
    const today = rangeFromSec('today', NOW)!;
    expect(new Date(today * 1000).getHours()).toBe(0);
    expect(new Date(today * 1000).getMinutes()).toBe(0);
  });
});

describe('buildArchiveQuery', () => {
  it('maps filter into archive_links args', () => {
    const args = buildArchiveQuery({ query: '  github  ', range: '7d', browser: 'edge', autoclosedOnly: true }, NOW);
    expect(args).toEqual({ from: NOW - 7 * 86400, to: null, query: 'github', host: null, browser: 'edge', autoclosedOnly: true, limit: 200 });
  });
  it('blank query → null, all browsers → null', () => {
    const args = buildArchiveQuery({ query: '   ', range: 'all', browser: '', autoclosedOnly: false }, NOW);
    expect(args.query).toBeNull();
    expect(args.browser).toBeNull();
    expect(args.from).toBeNull();
  });
});

describe('online match & action split', () => {
  const connections = {
    s1: live('s1', 'chrome', [
      { id: 10, windowId: 1, index: 0, url: 'https://a.com/page', host: 'a.com', title: 'A' },
      { id: 11, windowId: 1, index: 1, url: 'https://b.com/x', host: 'b.com', title: 'B title' },
    ]),
    s2: live('s2', 'firefox', [{ id: 20, windowId: 5, index: 0, url: 'https://c.com/c', host: 'c.com', title: 'C' }]),
  };
  it('exact url match → locate action with connectionSessionId', () => {
    const link = { url: 'https://a.com/page', host: 'a.com', title: 'whatever' };
    const hit = findOnlineTab(link, connections);
    expect(hit.match).toEqual({ connectionSessionId: 's1', tabId: 10, browser: 'chrome' });
    const action = rowActionFor(link, connections);
    expect(action).toMatchObject({ kind: 'locate', label: '定位', connectionSessionId: 's1', tabId: 10 });
  });
  it('same host+title with different url does NOT falsely match', () => {
    const link = { url: 'https://b.com/other', host: 'b.com', title: 'B title' };
    expect(findOnlineTab(link, connections).match).toBeNull();
    expect(rowActionFor(link, connections)).toMatchObject({ kind: 'reopen', label: '重开', url: 'https://b.com/other' });
  });
  it('no match → reopen action', () => {
    const link = { url: 'https://closed.com/z', host: 'closed.com', title: 'Z' };
    const action = rowActionFor(link, connections);
    expect(action).toEqual({ kind: 'reopen', label: '重开', url: 'https://closed.com/z', target: null });
  });
  it('reopen prefers original browser', () => {
    expect(preferredOpenTarget(['firefox', 'chrome'])).toBe('firefox');
    expect(preferredOpenTarget(['safari'])).toBeNull();
    expect(preferredOpenTarget([])).toBeNull();
    expect(reopenTargetForBrowser('edge')).toBe('edge');
    expect(reopenTargetForBrowser('unknown')).toBeNull();
  });
});

describe('groupLiveTabs', () => {
  it('groups by session and window sorted by index', () => {
    const g = groupLiveTabs({
      s1: live('s1', 'chrome', [{ id: 2, windowId: 1, index: 1 }, { id: 1, windowId: 1, index: 0 }, { id: 3, windowId: 2, index: 0 }]),
    });
    expect(g).toHaveLength(1);
    expect(g[0].windows.map((w) => w.windowId)).toEqual([1, 2]);
    expect(g[0].windows[0].tabs.map((t) => t.id)).toEqual([1, 2]);
  });

  it('filters current tab groups by browser while preserving all sessions for All', () => {
    const groups = groupLiveTabs({
      chrome: live('chrome', 'chrome', [{ id: 1 }]),
      firefox: live('firefox', 'firefox', [{ id: 2 }, { id: 3 }]),
      edge: live('edge', 'edge', [{ id: 4 }]),
    });
    expect(filterLiveGroups(groups, 'firefox').map((group) => group.sessionId)).toEqual(['firefox']);
    expect(filterLiveGroups(groups, '')).toHaveLength(3);
  });
});

void (null as unknown as ArchiveLink);
