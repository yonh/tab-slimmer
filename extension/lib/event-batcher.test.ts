/**
 * event-batcher.test.ts — 票据 03 扩展端事件批次 seam 测试（node:test，无浏览器依赖）
 *
 * 公共 seam：EventBatcher（deps 注入 send/setTimeout/clearTimeout/now/tzOffsetMin）
 * 协议对端契约见 vertical-tabs-client src-tauri/src/events.rs：
 *   event_batch{session_id,batch_id,first_sequence,last_sequence,count,events[seq,at,...]}
 *   桌面端整批事务投影后才回 batch_ack。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EventBatcher,
  EVENT_BATCH_MAX_EVENTS,
  batchAckAction,
  type EventBatchMessage,
} from './event-batcher.ts';

function makeTimers() {
  const timers: { fn: () => void; ms: number; id: number }[] = [];
  let nextId = 1;
  return {
    timers,
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextId++;
      timers.push({ fn, ms, id });
      return id;
    },
    clearTimeout: (h: unknown) => {
      const i = timers.findIndex((t) => t.id === h);
      if (i >= 0) timers.splice(i, 1);
    },
    /** 触发所有已排程定时器（等价于时间走过 100ms） */
    runAll() {
      const pending = timers.splice(0);
      for (const t of pending) t.fn();
    },
  };
}

function makeBatcher(overrides: Record<string, unknown> = {}) {
  const sent: EventBatchMessage[] = [];
  const timers = makeTimers();
  const batcher = new EventBatcher({
    browser: 'chrome',
    sessionId: 'sess-1',
    send: (f: string) => sent.push(JSON.parse(f)),
    now: () => 1_726_000_000_000,
    tzOffsetMin: () => -480,
    ...timers,
    ...overrides,
  });
  return { batcher, sent, timers };
}

const up = (tabId: number) => ({
  type: 'tab_upsert' as const,
  tabId,
  windowId: 1,
  index: 0,
  url: `https://a.com/${tabId}`,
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
});

describe('EventBatcher — 批次聚合', () => {
  it('达到 500 条立即 flush，不等 100ms', () => {
    const { batcher, sent, timers } = makeBatcher();
    for (let i = 0; i < EVENT_BATCH_MAX_EVENTS; i += 1) batcher.push(up(i));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].count, EVENT_BATCH_MAX_EVENTS);
    assert.equal(timers.timers.length, 0, '满批后不再留 100ms 定时器');
  });

  it('不足 500 条：100ms 定时器到点 flush', () => {
    const { batcher, sent, timers } = makeBatcher();
    batcher.push(up(1));
    batcher.push(up(2));
    assert.equal(sent.length, 0);
    assert.equal(timers.timers.length, 1);
    assert.equal(timers.timers[0].ms, 100);
    timers.runAll();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].count, 2);
  });

  it('多条事件只排一个 100ms 定时器', () => {
    const { batcher, timers } = makeBatcher();
    for (let i = 0; i < 10; i += 1) batcher.push(up(i));
    assert.equal(timers.timers.length, 1);
  });

  it('显式 flush：空缓冲返回 null 不发送', () => {
    const { batcher, sent } = makeBatcher();
    assert.equal(batcher.flush(), null);
    assert.equal(sent.length, 0);
  });

  it('批次携带 browser/session/batch_id/首尾 sequence/count/tz', () => {
    const { batcher, sent } = makeBatcher();
    batcher.push(up(1));
    batcher.push({ type: 'active_changed', windowId: 1, tabId: 1 });
    batcher.push({ type: 'window_focus_changed', windowId: 1, focused: true });
    batcher.push({ type: 'idle_changed', state: 'idle', idleForSeconds: 60 });
    batcher.push({ type: 'tab_closed', tabId: 1, windowId: 1 });
    const b = batcher.flush()!;
    assert.equal(b.type, 'event_batch');
    assert.equal(b.browser, 'chrome');
    assert.equal(b.session_id, 'sess-1');
    assert.ok(b.batch_id.length > 0);
    assert.equal(b.first_sequence, 1);
    assert.equal(b.last_sequence, 5);
    assert.equal(b.count, 5);
    assert.equal(b.tz_offset_min, -480);
    // 协议字段 idleForSeconds 原样上线路（桌面端据此还原真实空闲起点）
    assert.equal((b.events[3] as { idleForSeconds?: number }).idleForSeconds, 60);
    assert.deepEqual(
      b.events.map((e) => e.seq),
      [1, 2, 3, 4, 5],
    );
    assert.deepEqual(sent.map((m) => m.batch_id), [b.batch_id]);
  });

  it('sequence 跨批连续：第二批 first = 第一批 last + 1', () => {
    const { batcher, sent } = makeBatcher();
    batcher.push(up(1));
    batcher.flush();
    batcher.push(up(2));
    batcher.push(up(3));
    batcher.flush();
    assert.equal(sent[0].first_sequence, 1);
    assert.equal(sent[0].last_sequence, 1);
    assert.equal(sent[1].first_sequence, 2);
    assert.equal(sent[1].last_sequence, 3);
  });
});

describe('EventBatcher — 每连接独立', () => {
  it('不同实例的缓冲与 sequence 互不混入', () => {
    const a = makeBatcher({ sessionId: 'sess-A' });
    const b = makeBatcher({ sessionId: 'sess-B', browser: 'edge' });
    a.batcher.push(up(1));
    b.batcher.push(up(1));
    b.batcher.push(up(2));
    a.batcher.flush();
    b.batcher.flush();
    assert.equal(a.sent[0].session_id, 'sess-A');
    assert.equal(b.sent[0].session_id, 'sess-B');
    assert.equal(b.sent[0].browser, 'edge');
    assert.equal(a.sent[0].count, 1);
    assert.equal(b.sent[0].count, 2);
    assert.equal(b.sent[0].first_sequence, 1, '每实例 sequence 从 1 起算');
  });
});

describe('EventBatcher — ACK 与断线', () => {
  it('batch_ack 前批次在内存保留，ack 后释放', () => {
    const { batcher } = makeBatcher();
    batcher.push(up(1));
    const b = batcher.flush()!;
    assert.equal(batcher.pendingCount, 1);
    assert.equal(batcher.ack(b.batch_id).found, true);
    assert.equal(batcher.pendingCount, 0);
    assert.equal(batcher.ack('nope').found, false);
  });

  it('断线 discard：缓冲与未确认批次全部放弃，且清掉定时器', () => {
    const { batcher, sent, timers } = makeBatcher();
    batcher.push(up(1));
    batcher.flush();
    batcher.push(up(2));
    assert.equal(batcher.pendingCount, 1);
    batcher.discard();
    assert.equal(batcher.pendingCount, 0);
    assert.equal(batcher.bufferedCount, 0);
    assert.equal(timers.timers.length, 0);
    timers.runAll();
    assert.equal(sent.length, 1, 'discard 后定时器不再补发');
  });
});

describe('batchAckAction — NACK 关闭连接策略', () => {
  it('ok:true → release 对应 batch_id', () => {
    assert.deepEqual(
      batchAckAction({ type: 'batch_ack', session_id: 's', batch_id: 'b1', ok: true }),
      { action: 'release', batchId: 'b1' },
    );
  });

  it('ok:false → close（不释放不续传，连接由重连重建会话）', () => {
    const a = batchAckAction({
      type: 'batch_ack',
      session_id: 's',
      batch_id: 'b1',
      ok: false,
      error: 'sequence_gap',
    });
    assert.equal(a.action, 'close');
    assert.equal(a.batchId, 'b1');
    assert.equal(a.error, 'sequence_gap');
  });

  it('ok 缺失/非 batch_ack → 忽略或按 NACK 关闭', () => {
    assert.equal(batchAckAction({ type: 'other' }).action, 'ignore');
    assert.equal(
      batchAckAction({ type: 'batch_ack', batch_id: 'b1' }).action,
      'close',
      '无 ok:true 一律按拒绝处理',
    );
  });
});
