/**
 * lib/event-batcher.ts — 扩展 → 桌面端 event_batch 协议的纯构建器（无浏览器 API 依赖）
 *
 * 公共 seam：EventBatcher 每条伴侣桥连接一个实例，把标签活动事件按
 * 「最多 500 条 / 最多等待 100ms」聚合成批次并发送；未确认批次只保留在内存，
 * 断线即放弃（不写 storage、不跨重启重试）。
 *
 * 对端契约见 vertical-tabs-client src-tauri/src/events.rs：
 *   扩展 → 桌面端 event_batch{ browser, session_id, batch_id,
 *                              first_sequence, last_sequence, count, tz_offset_min, events[] }
 *   桌面端 → 扩展 batch_ack{ session_id, batch_id, ok, error? }
 *   session_id 来自桌面端连接时下发的 connection_ready{ version:1, session_id }。
 *
 * 事件五类（spec「Message families」）：
 *   tab_upsert{tabId,windowId,index,url,title,favIconUrl,groupTitle,groupColor}
 *   active_changed{windowId,tabId}
 *   tab_closed{tabId,windowId}
 *   window_focus_changed{windowId,focused}
 *   idle_changed{state:'active'|'idle'|'locked', idleForSeconds}
 *     —— idleForSeconds = 事件到达时浏览器已空闲的秒数（检测档常量 60）；
 *        桌面端用 at-idleForSeconds 作真实空闲起点，不把检测档再算一遍。
 */

import type { SnapshotBrowser, SnapshotTab } from './snapshot';

export const EVENT_BATCH_MAX_EVENTS = 500;
export const EVENT_BATCH_MAX_WAIT_MS = 100;

/** 五类增量事件（seq/at 由 batcher 统一附加，调用方不带） */
export type TabEvent =
  | ({ type: 'tab_upsert' } & Omit<SnapshotTab, 'active'> & { active?: boolean })
  | { type: 'active_changed'; windowId: number; tabId: number }
  | { type: 'tab_closed'; tabId: number; windowId: number }
  | { type: 'window_focus_changed'; windowId: number; focused: boolean }
  | { type: 'idle_changed'; state: 'active' | 'idle' | 'locked'; idleForSeconds: number };

/** 线上事件格式：协议字段 seq/at 在前，事件本体展开 */
export type WireEvent = TabEvent & { seq: number; at: number };

export interface EventBatchMessage {
  type: 'event_batch';
  browser: SnapshotBrowser;
  session_id: string;
  batch_id: string;
  first_sequence: number;
  last_sequence: number;
  count: number;
  tz_offset_min: number;
  events: WireEvent[];
}

export interface EventBatcherDeps {
  browser: SnapshotBrowser;
  /** 桌面端 connection_ready 下发的连接会话 ID */
  sessionId: string;
  /** 发送一帧已序列化 JSON 文本（通常 ws.send） */
  send: (frame: string) => void;
  /** 注入时钟/定时器供测试；默认真实实现 */
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (h: unknown) => void;
  /** 发生时刻的本地时区偏移（分钟，= new Date().getTimezoneOffset()） */
  tzOffsetMin?: () => number;
  maxEvents?: number;
  maxWaitMs?: number;
}

/**
 * batch_ack 处置策略（纯函数，供测试）：
 *   ok:true  → release：释放对应内存批次
 *   ok:false → close：桌面端已拒绝该批（格式/会话/序列/落库失败），
 *              本连接序列已不可信——关闭 WS，由重连 + 全新快照 + 新 session 恢复，
 *              避免在已污染的序列上死锁或静默丢事件。
 *   其他     → ignore
 */
export function batchAckAction(
  msg: unknown,
): { action: 'release' | 'close' | 'ignore'; batchId?: string; error?: string } {
  const m = msg as { type?: unknown; ok?: unknown; batch_id?: unknown; error?: unknown };
  if (m?.type !== 'batch_ack') return { action: 'ignore' };
  const batchId = typeof m.batch_id === 'string' ? m.batch_id : undefined;
  if (m.ok === true) return { action: 'release', batchId };
  return {
    action: 'close',
    batchId,
    error: typeof m.error === 'string' ? m.error : 'rejected',
  };
}

/**
 * 每连接一个实例。sequence 在实例生命周期内连续递增（跨批不断档），
 * 桌面端据此校验每连接序列无缺口、无重复。
 */
export class EventBatcher {
  private readonly deps: Required<
    Pick<EventBatcherDeps, 'browser' | 'sessionId' | 'send'>
  > &
    EventBatcherDeps;
  private buffer: WireEvent[] = [];
  /** 已发送未确认批次：内存保留至 batch_ack(ok) 或断线丢弃 */
  private pending = new Map<string, EventBatchMessage>();
  private nextSeq = 1;
  private batchCounter = 0;
  private timer: unknown = null;
  private readonly setTimeoutFn: (fn: () => void, ms: number) => unknown;
  private readonly clearTimeoutFn: (h: unknown) => void;

  constructor(deps: EventBatcherDeps) {
    if (!deps.sessionId) throw new Error('sessionId required');
    this.deps = deps;
    this.setTimeoutFn =
      deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeoutFn =
      deps.clearTimeout ?? ((h) => clearTimeout(h as Parameters<typeof clearTimeout>[0]));
  }
  private get maxEvents() {
    return this.deps.maxEvents ?? EVENT_BATCH_MAX_EVENTS;
  }
  private get maxWaitMs() {
    return this.deps.maxWaitMs ?? EVENT_BATCH_MAX_WAIT_MS;
  }
  private get now() {
    return this.deps.now ?? Date.now;
  }

  /** 追加一条事件：到达上限立即 flush，否则确保 100ms 内有 flush 定时器。 */
  push(event: TabEvent): void {
    this.buffer.push({
      ...event,
      seq: this.nextSeq,
      at: Math.floor(this.now() / 1000),
    } as WireEvent);
    this.nextSeq += 1;
    if (this.buffer.length >= this.maxEvents) {
      this.flush();
    } else if (this.timer === null) {
      this.timer = this.setTimeoutFn(() => {
        this.timer = null;
        this.flush();
      }, this.maxWaitMs);
    }
  }

  /**
   * 立即成批发送缓冲事件（退出/断开前/收纳前显式调用）。
   * 返回发送的批次；缓冲区为空返回 null。
   */
  flush(): EventBatchMessage | null {
    if (this.timer !== null) {
      this.clearTimeoutFn(this.timer);
      this.timer = null;
    }
    if (this.buffer.length === 0) return null;
    const events = this.buffer;
    this.buffer = [];
    this.batchCounter += 1;
    const first = events[0]!;
    const last = events[events.length - 1]!;
    const batch: EventBatchMessage = {
      type: 'event_batch',
      browser: this.deps.browser,
      session_id: this.deps.sessionId,
      batch_id: `b${this.batchCounter}-${this.deps.sessionId}`,
      first_sequence: first.seq,
      last_sequence: last.seq,
      count: events.length,
      tz_offset_min: this.deps.tzOffsetMin?.() ?? new Date().getTimezoneOffset(),
      events,
    };
    this.pending.set(batch.batch_id, batch);
    this.deps.send(JSON.stringify(batch));
    return batch;
  }

  /** 桌面端 batch_ack{ok:true}：释放对应内存副本。NACK 不走这里——由
   *  batchAckAction 判定为 close，连接关闭后整体 discard。 */
  ack(batchId: string): { ok: boolean; found: boolean } {
    const found = this.pending.delete(batchId);
    return { ok: true, found };
  }

  /** 连接断开：放弃缓冲与全部未确认批次（spec：无离线队列、断线即放弃）。 */
  discard(): void {
    if (this.timer !== null) {
      this.clearTimeoutFn(this.timer);
      this.timer = null;
    }
    this.buffer = [];
    this.pending.clear();
  }

  /** 已缓冲未发送的事件数 */
  get bufferedCount(): number {
    return this.buffer.length;
  }

  /** 已发送未确认的批次数（仅内存，供测试/诊断） */
  get pendingCount(): number {
    return this.pending.size;
  }
}
