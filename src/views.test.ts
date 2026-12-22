import { describe, expect, it } from 'vitest';
import { createInitialState } from './state';
import { renderArchiveList, renderControlbar, renderCloseModeBlock, renderLiveTabRow, renderLogList, renderTabsBar } from './views';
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

  it('hides status badge for discarded tabs when not kept', () => {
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
    expect(html).not.toContain('badge countdown');
    expect(html).not.toContain('自动归档');
  });

  it('hides connection grace remaining time badge from tab rows', () => {
    const state = createInitialState(true);
    state.ac.enabled = true;
    const html = renderLiveTabRow(
      's1',
      { lean_allowed: true, paused: false, grace_remaining_secs: 240 },
      makeTab({ discarded: false }),
      state,
      1_700_000_000,
    );
    expect(html).not.toContain('连接保护期剩余');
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
  it('offers independent accessible switches and one off control', () => {
    const s = ready();
    s.ac = { ...s.ac, enabled: true, sleep_enabled: true, after_seconds: 300, sleep_after_seconds: 60, allowed_browsers: ['firefox'] };
    const html = renderControlbar(s);
    expect(html).toContain('aria-label="关闭全部自动化"');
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
});
