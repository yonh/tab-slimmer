import { describe, expect, it } from 'vitest';
import { createInitialState } from './state';
import { renderArchiveList, renderControlbar, renderCloseModeBlock, renderLiveList, renderLiveTabRow, renderLogList, renderSettingsModal, renderTabsBar } from './views';
import type { LiveTab } from './types';

function makeTab(overrides: Partial<LiveTab> = {}): LiveTab {
  return {
    id: 42,
    windowId: 1,
    index: 0,
    url: 'https://example.com/page',
    title: 'Example Page',
    host: 'example.com',
    favIconUrl: undefined,
    status: 'complete',
    pinned: false,
    muted: false,
    audible: false,
    discarded: false,
    active: false,
    kept: false,
    lastUseSec: null,
    hasLink: true,
    protection: 'none',
    ...overrides,
  };
}

const conn = { lean_allowed: true, paused: false, grace_remaining_secs: 0 };

describe('renderLiveTabRow closing states', () => {
  it('renders close button without progress bar by default', () => {
    const html = renderLiveTabRow('s1', conn, makeTab(), createInitialState(true), 1_700_000_000);
    expect(html).toContain('data-act="close-tab"');
    expect(html).not.toContain('tab-delete-track');
    expect(html).not.toContain('data-act="cancel-close-tab"');
  });

  it('renders declarative progress bar and in-place undo button during countdown', () => {
    const state = createInitialState(true);
    state.closingTabs['s1:42'] = { startedAt: 1_000, durationMs: 3_000, phase: 'countdown' };
    const html = renderLiveTabRow('s1', conn, makeTab(), state, 1_700_000_000);
    expect(html).toContain('row-item tab-item closing');
    expect(html).toContain('data-act="cancel-close-tab"');
    expect(html).not.toContain('data-act="close-tab"');
    expect(html).toContain('data-key="del-track:s1:42"');
    expect(html).toContain('data-key="del-bar:s1:42"');
    expect(html).toContain('data-close-key="s1:42"');
    expect(html).toContain('data-phase="countdown"');
    expect(html).toContain('style="animation-duration:3000ms"');
  });

  it('locks actions and marks pending bar while close-tab IPC is in flight', () => {
    const state = createInitialState(true);
    state.closingTabs['s1:42'] = { startedAt: 1_000, durationMs: 3_000, phase: 'closing' };
    const html = renderLiveTabRow('s1', conn, makeTab(), state, 1_700_000_000);
    expect(html).toContain('closing-pending');
    expect(html).toContain('tab-delete-progress pending');
    expect(html).toContain('data-phase="closing"');
    expect(html).toContain('关闭中');
    expect(html).toMatch(/data-act="toggle-keep-tab"[^>]*disabled/);
    expect(html).toMatch(/data-act="cancel-close-tab"[^>]*disabled/);
  });

  it('marks row exiting and disables locate button during collapse exit', () => {
    const state = createInitialState(true);
    state.closingTabs['s1:42'] = { startedAt: 1_000, durationMs: 3_000, phase: 'exiting' };
    const html = renderLiveTabRow('s1', conn, makeTab(), state, 1_700_000_000);
    expect(html).toContain('closing-exit');
    expect(html).toContain('tab-delete-progress done');
    expect(html).toContain('data-phase="exiting"');
    expect(html).toMatch(/data-act="locate"[^>]*disabled/);
  });

  it('escapes session IDs in close tracking keys', () => {
    const state = createInitialState(true);
    const session = 's"1';
    state.closingTabs[session + ':42'] = { startedAt: 1_000, durationMs: 3_000, phase: 'countdown' };
    const html = renderLiveTabRow(session, conn, makeTab(), state, 1_700_000_000);
    expect(html).toContain('data-close-key="s&quot;1:42"');
  });
});

describe('renderLiveTabRow metadata order and badges', () => {
  it('places state badges before host copy button so URL preview never covers them', () => {
    const html = renderLiveTabRow(
      's1',
      conn,
      makeTab({ audible: true, muted: false, discarded: true }),
      createInitialState(true),
      1_700_000_000,
    );
    const audibleIdx = html.indexOf('播放中');
    const freezeIdx = html.indexOf('已休眠');
    const hostIdx = html.indexOf('class="host-copy');
    expect(audibleIdx).toBeGreaterThan(-1);
    expect(freezeIdx).toBeGreaterThan(-1);
    expect(audibleIdx).toBeLessThan(hostIdx);
    expect(freezeIdx).toBeLessThan(hostIdx);
    expect(html).not.toContain('title="悬停查看完整 URL');
  });

  it('shows the archive countdown alongside the discarded badge', () => {
    const state = createInitialState(true);
    state.ac.enabled = true;
    const html = renderLiveTabRow(
      's1',
      { lean_allowed: true, paused: false, grace_remaining_secs: 0 },
      makeTab({ discarded: true, lastUseSec: 1_699_999_950 }),
      state,
      1_700_000_000,
    );
    expect(html).toContain('已休眠');
    expect(html).toContain('badge countdown');
    expect(html).toContain('自动归档');
  });

  it('shows the relevant connection grace on tab rows', () => {
    const state = createInitialState(true);
    state.ac.enabled = true;
    const html = renderLiveTabRow(
      's1',
      { lean_allowed: true, paused: false, grace_remaining_secs: 240 },
      makeTab({ discarded: false }),
      state,
      1_700_000_000,
    );
    expect(html).toContain('自动归档连接保护期剩余 240 秒');
  });
});

describe('renderCloseModeBlock', () => {
  it('highlights animated mode and mentions no bottom reminder', () => {
    const state = createInitialState(true);
    state.tabCloseMode = 'animated';
    const html = renderCloseModeBlock(state);
    expect(html).toMatch(/data-mode="animated"[^>]*class="active"/);
    expect(html).toContain('不弹右下角提醒');
  });

  it('highlights instant mode and mentions bottom undo reminder', () => {
    const state = createInitialState(true);
    state.tabCloseMode = 'instant';
    const html = renderCloseModeBlock(state);
    expect(html).toMatch(/data-mode="instant"[^>]*class="active"/);
    expect(html).toContain('右下角 8 秒内可撤销恢复');
  });
});

describe('pagination totals and tab badges', () => {
  it('shows real totals on archive and log tab badges instead of capped page lengths', () => {
    const state = createInitialState(true);
    state.archiveStats = { total_links: 347, total_visits: 500, today_autoclosed: 337, active_sessions: 1 };
    state.archiveLinks = [{ id: 1, url: 'https://a.com', host: 'a.com', title: 'A', first_seen_at: 1, last_seen_at: 2, browsers: ['chrome'], autoclose_count: 1, last_autoclosed_at: 2 }];
    state.summary = { today_count: 337, total_count: 337, matched_count: 337, recent: [] };
    const html = renderTabsBar(state);
    expect(html).toContain('浏览存档<span class="count">347</span>');
    expect(html).toContain('自动关闭日志<span class="count">337</span>');
  });

  it('renders load more footer for archive and log lists when more rows exist', () => {
    const state = createInitialState(true);
    state.archiveMatchedCount = 347;
    state.archiveLinks = [{ id: 1, url: 'https://a.com', host: 'a.com', title: 'A', first_seen_at: 1, last_seen_at: 2, browsers: ['chrome'], autoclose_count: 1, last_autoclosed_at: 2 }];
    const archiveHtml = renderArchiveList(state);
    expect(archiveHtml).toContain('已显示 1 / 共 347 条');
    expect(archiveHtml).toContain('data-act="load-more-archive"');

    state.summary = {
      today_count: 337,
      total_count: 337,
      matched_count: 337,
      recent: [{ id: 9, link_id: 1, url: 'https://a.com', title: 'A', host: 'a.com', browser: 'firefox', closed_at: 100 }],
    };
    const logHtml = renderLogList(state);
    expect(logHtml).toContain('已显示 1 / 共 337 条');
    expect(logHtml).toContain('data-act="load-more-log"');
  });
});

describe('top automation modes', () => {
  const ready = () => ({ ...createInitialState(true), acLoadState: 'ready' as const });
  it('offers independent accessible switches without a redundant all-off button', () => {
    const s = ready();
    s.ac = { ...s.ac, enabled: true, sleep_enabled: true, after_seconds: 300, sleep_after_seconds: 60, allowed_browsers: ['firefox'] };
    const html = renderControlbar(s);
    expect(html).not.toContain('data-act="automation-off"');
    expect(html).toContain('data-act="toggle-sleep" checked');
    expect(html).toContain('data-act="toggle-archive" checked');
    expect(html).toContain('aria-label="自动休眠闲置时长"');
    expect(html).toContain('aria-label="自动归档闲置时长"');
    expect(html).not.toContain('归档先到期时');
    expect(renderControlbar({ ...s, ac: { ...s.ac, sleep_after_seconds: 300 } })).toContain('归档先到期时');
  });

  it('does not offer enabling either mode without browser consent', () => {
    const html = renderControlbar(ready());
    expect(html).toContain('data-act="toggle-sleep" disabled');
    expect(html).toContain('data-act="toggle-archive" disabled');
  });

  it('collapses browser consent and pause row while keeping both switches and status alerts', () => {
    const s = ready();
    s.ac = {
      ...s.ac,
      enabled: true,
      sleep_enabled: true,
      allowed_browsers: ['firefox'],
      paused_until: Math.floor(Date.now() / 1000) + 600,
    };
    const expanded = renderControlbar(s);
    expect(expanded).toContain('aria-expanded="true"');
    expect(expanded).toContain('aria-label="授权浏览器"');
    expect(expanded).toContain('aria-label="暂停"');

    const collapsed = renderControlbar({ ...s, controlbarCollapsed: true });
    expect(collapsed).toContain('class="controlbar collapsed"');
    expect(collapsed).toContain('aria-expanded="false"');
    expect(collapsed).toContain('data-act="toggle-sleep" checked');
    expect(collapsed).toContain('data-act="toggle-archive" checked');
    expect(collapsed).toContain('已暂停 · 剩余');
    expect(collapsed).not.toContain('aria-label="授权浏览器"');
    expect(collapsed).not.toContain('aria-label="暂停"');

    const errored = renderControlbar({ ...s, controlbarCollapsed: true, acLoadState: 'error', acError: 'boom' });
    expect(errored).toContain('标签自动化设置读取失败：boom');
  });
});

describe('sleep and archive presentation', () => {
  function row(enabled: boolean, sleep: boolean, after = 300, sleepAfter = 60, discarded = false) {
    const s = createInitialState(true);
    s.ac = { ...s.ac, enabled, sleep_enabled: sleep, after_seconds: after, sleep_after_seconds: sleepAfter };
    return renderLiveTabRow('s1', { ...conn, sleep_allowed: true, sleep_grace_remaining_secs: 0 },
      makeTab({ lastUseSec: 950, discarded }), s, 1000);
  }

  it('renders the correct action when one or both settings are on', () => {
    expect(row(false, true)).toContain('约 10 秒后自动休眠');
    expect(row(true, false)).toContain('秒后自动归档');
    expect(row(true, true)).toContain('约 10 秒后自动休眠');
    expect(row(true, true, 60, 300)).toContain('约 10 秒后自动归档');
    expect(row(true, true, 60, 60)).toContain('约 10 秒后自动归档');
    expect(row(false, false)).toContain('自动休眠与自动归档均已关闭');
  });

  it('renders archive and the existing sleep badge for a discarded tab', () => {
    const html = row(true, true, 300, 60, true);
    expect(html).toContain('已休眠');
    expect(html).toContain('秒后自动归档');
    expect(html).not.toContain('后自动休眠');
  });

  it('advances relative grace between received snapshots', () => {
    const s = createInitialState(true);
    s.ac = { ...s.ac, enabled: false, sleep_enabled: true, sleep_after_seconds: 60 };
    const live = { ...conn, sleep_allowed: true, sleep_grace_remaining_secs: 15, graceSampleAtSec: 990 };
    const tab = makeTab({ lastUseSec: 900 });
    expect(renderLiveTabRow('s1', live, tab, s, 1000)).toContain('自动休眠连接保护期剩余 5 秒');
    expect(renderLiveTabRow('s1', live, tab, s, 1005)).toContain('等待自动休眠');
  });

  it('disables whitelist save until settings are ready', () => {
    const s = createInitialState(true);
    s.acLoadState = 'loading';
    expect(renderSettingsModal(s)).toMatch(/data-act="save-whitelist" disabled/);
    s.acLoadState = 'ready';
    expect(renderSettingsModal(s)).toMatch(/data-act="save-whitelist">/);
  });
});

describe('live browser selector layout toggle', () => {
  function liveState(layout: 'horizontal' | 'vertical') {
    const s = createInitialState(true);
    s.liveBrowserLayout = layout;
    s.connections = {
      s1: {
        type: 'live_state',
        connection_session_id: 's1',
        browser: 'firefox',
        lean_allowed: false,
        paused: false,
        grace_remaining_secs: 0,
        tabs: [makeTab()],
      },
    };
    return s;
  }

  it('keeps browser tabs inline in horizontal mode with a right-side toggle button', () => {
    const html = renderLiveList(liveState('horizontal'));
    expect(html).toContain('data-act="toggle-live-browser-layout"');
    expect(html).toContain('aria-label="切换为竖向浏览器栏"');
    expect(html).toContain('Firefox (1)');
    expect(html).not.toContain('class="live-body"');
    expect(html).not.toContain('aria-orientation="vertical"');
  });

  it('moves browser tabs into a vertical left rail with accessible labels and counts', () => {
    const html = renderLiveList(liveState('vertical'));
    expect(html).toContain('aria-label="切换为横向浏览器栏"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('class="live-body"');
    expect(html).toContain('aria-orientation="vertical"');
    expect(html).toContain('aria-label="Firefox (1)"');
    expect(html).toContain('<span class="live-rail-count">1</span>');
  });
});
