/**
 * snapshot.test.ts — 票据 02 扩展端快照协议 seam 测试（node:test，无浏览器依赖）
 *
 * 公共 seam：buildSnapshotMessages / serializeSnapshotMessages / newSnapshotId
 * 协议对端契约见 vertical-tabs-client src-tauri/src/snapshot.rs：
 *   begin{snapshot_id, browser, chunks} → chunk{snapshot_id, seq, tabs≤500} → end{snapshot_id}
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildSnapshotMessages,
  newSnapshotId,
  serializeSnapshotMessages,
  SNAPSHOT_MAX_CHUNK_TABS,
  type SnapshotBrowser,
  type SnapshotMessage,
} from './snapshot.ts';

function srcTab(id: number) {
  return {
    id,
    windowId: 1,
    index: id,
    url: `https://example.com/${id}`,
    title: `title-${id}`,
    favIconUrl: `https://example.com/favicon-${id}.ico`,
    groupTitle: id % 2 ? '' : 'grp',
    groupColor: 'blue',
  };
}

function srcTabs(n: number) {
  return Array.from({ length: n }, (_, i) => srcTab(i));
}

function chunksOf(messages: SnapshotMessage[]) {
  return messages.filter((m) => m.type === 'snapshot_chunk');
}

describe('buildSnapshotMessages', () => {
  it('0 个标签：begin(chunks=0) + end，无 chunk', () => {
    const msgs = buildSnapshotMessages({ snapshotId: 's0', browser: 'chrome', tabs: [] });
    assert.equal(msgs.length, 2);
    assert.deepEqual(msgs[0], {
      type: 'snapshot_begin',
      snapshot_id: 's0',
      browser: 'chrome',
      chunks: 0,
    });
    assert.deepEqual(msgs[1], { type: 'snapshot_end', snapshot_id: 's0' });
  });

  it('1 个标签：begin + 单个 chunk + end，tab 字段按协议 camelCase 映射', () => {
    const msgs = buildSnapshotMessages({
      snapshotId: 's1',
      browser: 'chrome',
      tabs: [srcTab(7)],
    });
    assert.equal(msgs.length, 3);
    assert.deepEqual(msgs[0], {
      type: 'snapshot_begin',
      snapshot_id: 's1',
      browser: 'chrome',
      chunks: 1,
    });
    const chunk = msgs[1];
    assert.equal(chunk.type, 'snapshot_chunk');
    if (chunk.type !== 'snapshot_chunk') return;
    assert.equal(chunk.seq, 0);
    assert.deepEqual(chunk.tabs, [
      {
        tabId: 7,
        windowId: 1,
        index: 7,
        url: 'https://example.com/7',
        title: 'title-7',
        favIconUrl: 'https://example.com/favicon-7.ico',
        groupId: -1,
        groupTitle: '',
        groupColor: 'blue',
        pinned: false,
        muted: false,
        audible: false,
        discarded: false,
        kept: false,
        status: 'complete',
        lastAccessAt: 0,
        active: false,
      },
    ]);
    assert.deepEqual(msgs[2], { type: 'snapshot_end', snapshot_id: 's1' });
  });

  it('恰好 500 个标签：单 chunk 装满上限', () => {
    const msgs = buildSnapshotMessages({
      snapshotId: 's500',
      browser: 'chrome',
      tabs: srcTabs(500),
    });
    const chunks = chunksOf(msgs);
    assert.equal(chunks.length, 1);
    assert.equal(msgs[0].type === 'snapshot_begin' ? msgs[0].chunks : -1, 1);
    if (chunks[0].type === 'snapshot_chunk') {
      assert.equal(chunks[0].tabs.length, SNAPSHOT_MAX_CHUNK_TABS);
    }
  });

  it('501 个标签：500 + 1 两块，seq 0/1', () => {
    const msgs = buildSnapshotMessages({
      snapshotId: 's501',
      browser: 'chrome',
      tabs: srcTabs(501),
    });
    const chunks = chunksOf(msgs);
    assert.equal(chunks.length, 2);
    assert.deepEqual(
      chunks.map((c) => (c.type === 'snapshot_chunk' ? c.seq : -1)),
      [0, 1],
    );
    assert.deepEqual(
      chunks.map((c) => (c.type === 'snapshot_chunk' ? c.tabs.length : -1)),
      [500, 1],
    );
  });

  it('1000 个标签：两块各 500', () => {
    const msgs = buildSnapshotMessages({
      snapshotId: 's1000',
      browser: 'chrome',
      tabs: srcTabs(1000),
    });
    const chunks = chunksOf(msgs);
    assert.equal(chunks.length, 2);
    for (const c of chunks) {
      if (c.type === 'snapshot_chunk') assert.equal(c.tabs.length, 500);
    }
  });

  it('跨 chunk 保持 tabs.query 原顺序', () => {
    const n = 1200;
    const msgs = buildSnapshotMessages({
      snapshotId: 'ord',
      browser: 'chrome',
      tabs: srcTabs(n),
    });
    const flat: number[] = [];
    for (const c of chunksOf(msgs)) {
      if (c.type === 'snapshot_chunk') for (const t of c.tabs) flat.push(t.tabId);
    }
    assert.equal(flat.length, n);
    assert.deepEqual(flat, Array.from({ length: n }, (_, i) => i));
  });

  it('browser 类型原样进 begin（chrome/edge/firefox 各构建准确）', () => {
    for (const browser of ['chrome', 'edge', 'firefox'] as SnapshotBrowser[]) {
      const msgs = buildSnapshotMessages({ snapshotId: 'b', browser, tabs: [] });
      assert.equal(msgs[0].type, 'snapshot_begin');
      if (msgs[0].type === 'snapshot_begin') assert.equal(msgs[0].browser, browser);
    }
  });

  it('同一份快照的所有消息共享同一 snapshot_id', () => {
    const msgs = buildSnapshotMessages({
      snapshotId: 'same-id',
      browser: 'firefox',
      tabs: srcTabs(501),
    });
    for (const m of msgs) assert.equal(m.snapshot_id, 'same-id');
  });

  it('id/windowId/index 非整数或 url 非字符串的标签被过滤，不污染整份快照', () => {
    const msgs = buildSnapshotMessages({
      snapshotId: 'flt',
      browser: 'chrome',
      tabs: [
        srcTab(1),
        { ...srcTab(2), id: undefined as unknown as number },
        { ...srcTab(3), url: undefined as unknown as string },
      ],
    });
    const chunk = msgs[1];
    if (chunk.type !== 'snapshot_chunk') throw new Error('expected chunk');
    assert.deepEqual(
      chunk.tabs.map((t) => t.tabId),
      [1],
    );
  });

  it('title/favIconUrl/groupTitle/groupColor 缺失时回退空串', () => {
    const msgs = buildSnapshotMessages({
      snapshotId: 'def',
      browser: 'chrome',
      tabs: [{ id: 1, windowId: 1, index: 0, url: 'https://a.com/' }],
    });
    const chunk = msgs[1];
    if (chunk.type !== 'snapshot_chunk') throw new Error('expected chunk');
    assert.deepEqual(chunk.tabs[0], {
      tabId: 1,
      windowId: 1,
      index: 0,
      url: 'https://a.com/',
      title: '',
      favIconUrl: '',
      groupId: -1,
      groupTitle: '',
      groupColor: '',
      pinned: false,
      muted: false,
      audible: false,
      discarded: false,
      kept: false,
      status: 'complete',
      lastAccessAt: 0,
      active: false,
    });
  });
});

describe('newSnapshotId', () => {
  it('每次调用生成非空且互不相同的 id（重发必须是全新快照）', () => {
    const ids = new Set(Array.from({ length: 64 }, () => newSnapshotId()));
    assert.equal(ids.size, 64);
    for (const id of ids) assert.ok(id.length > 0);
  });
});

describe('serializeSnapshotMessages', () => {
  it('每条消息序列化为独立 JSON 帧，可解析回协议消息', () => {
    const msgs = buildSnapshotMessages({
      snapshotId: 'ser',
      browser: 'edge',
      tabs: srcTabs(501),
    });
    const frames = serializeSnapshotMessages(msgs);
    assert.equal(frames.length, msgs.length);
    assert.deepEqual(frames.map((f) => JSON.parse(f)), msgs);
    assert.equal(JSON.parse(frames[0]).type, 'snapshot_begin');
    assert.equal(JSON.parse(frames[frames.length - 1]).type, 'snapshot_end');
  });
});
