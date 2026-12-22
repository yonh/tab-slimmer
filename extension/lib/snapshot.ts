/**
 * lib/snapshot.ts — 扩展 → 桌面端 begin/chunk/end 快照协议的纯构建器（无浏览器 API 依赖）
 *
 * 公共 seam：buildSnapshotMessages 产出协议消息对象，serializeSnapshotMessages
 * 逐条序列化为可直接 ws.send 的 JSON 文本帧；newSnapshotId 生成快照身份。
 * 对端契约见 vertical-tabs-client src-tauri/src/snapshot.rs：begin 声明
 * snapshot_id/browser/chunks，chunk 按 seq 0..chunks-1 各带 ≤500 个标签，end 收尾；
 * 缺块/乱序/超限会被桌面端整份丢弃并回 snapshot_resend_request。
 */

/** 单个 chunk 最多携带的标签数（spec 上限，与桌面端 MAX_CHUNK_TABS 对齐） */
export const SNAPSHOT_MAX_CHUNK_TABS = 500;

/** 协议允许的浏览器来源值；由构建目标（import.meta.env.BROWSER）映射得到 */
export type SnapshotBrowser = 'chrome' | 'edge' | 'firefox';
/** 具体产品，仅用于桌面端的实时标签展示。 */
export type SnapshotBrowserProduct = SnapshotBrowser | 'chromium' | 'chrome_family';

/** 构建快照所需的最小标签输入；TabSnapshot / 原始 tabs.Tab 均结构兼容 */
export interface SnapshotTabSource {
  id: number;
  windowId: number;
  index: number;
  url: string;
  title?: string;
  favIconUrl?: string;
  groupId?: number;
  groupTitle?: string;
  groupColor?: string;
  // 展示态字段（票据 15：实时标签视图改由快照/事件供给）
  pinned?: boolean;
  muted?: boolean;
  audible?: boolean;
  discarded?: boolean;
  kept?: boolean;
  status?: string;
  lastAccessAt?: number;
  active?: boolean;
}

/** 协议线上标签格式：字段名对齐桌面端 parse_tab 的 camelCase 约定 */
export interface SnapshotTab {
  tabId: number;
  windowId: number;
  index: number;
  url: string;
  title: string;
  favIconUrl: string;
  groupId: number;
  groupTitle: string;
  groupColor: string;
  pinned: boolean;
  muted: boolean;
  audible: boolean;
  discarded: boolean;
  kept: boolean;
  status: string;
  lastAccessAt: number;
  /** 该标签是否其窗口的活动标签：桌面端据此在连接即知激活态，
   *  否则首次切走时前活动标签拿不到停用证据，会被精简模式误关 */
  active: boolean;
}

export type SnapshotMessage =
  | { type: 'snapshot_begin'; snapshot_id: string; browser: SnapshotBrowser; browser_product?: SnapshotBrowserProduct; chunks: number }
  | { type: 'snapshot_chunk'; snapshot_id: string; seq: number; tabs: SnapshotTab[] }
  | { type: 'snapshot_end'; snapshot_id: string };

/** 协议要求整数 id/windowId/index 与字符串 url；缺失即无法表达，整份快照会因
 *  malformed_tab 被桌面端整份拒绝——在构建侧过滤而不是污染全量。 */
function isRepresentable(t: SnapshotTabSource): boolean {
  return (
    Number.isInteger(t.id) &&
    Number.isInteger(t.windowId) &&
    Number.isInteger(t.index) &&
    typeof t.url === 'string'
  );
}

function toSnapshotTab(t: SnapshotTabSource): SnapshotTab {
  return {
    tabId: t.id,
    windowId: t.windowId,
    index: t.index,
    url: t.url,
    title: t.title ?? '',
    favIconUrl: t.favIconUrl ?? '',
    groupId: t.groupId ?? -1,
    groupTitle: t.groupTitle ?? '',
    groupColor: t.groupColor ?? '',
    pinned: !!t.pinned,
    muted: !!t.muted,
    audible: !!t.audible,
    discarded: !!t.discarded,
    kept: !!t.kept,
    status: t.status ?? 'complete',
    // Chromium lastAccessed 是带小数的 double——不取整则 serde_json 按浮点解析，
    // 桌面端 as_i64 静默归零，几乎全部使用证据丢失（精简模式审查 #2）
    lastAccessAt: Math.floor(t.lastAccessAt ?? 0),
    active: !!t.active,
  };
}

/**
 * 按 tabs 原顺序产出完整快照消息序列：begin → chunk(seq 0..n-1) → end。
 * 0 个标签时是合法空快照：begin(chunks=0) + end，无 chunk。
 */
export function buildSnapshotMessages(input: {
  snapshotId: string;
  browser: SnapshotBrowser;
  browserProduct?: SnapshotBrowserProduct;
  tabs: readonly SnapshotTabSource[];
}): SnapshotMessage[] {
  const { snapshotId, browser, browserProduct, tabs } = input;
  if (!snapshotId) throw new Error('snapshotId required');
  const valid = tabs.filter(isRepresentable);
  const chunks = Math.ceil(valid.length / SNAPSHOT_MAX_CHUNK_TABS);
  const messages: SnapshotMessage[] = [
    { type: 'snapshot_begin', snapshot_id: snapshotId, browser, ...(browserProduct ? { browser_product: browserProduct } : {}), chunks },
  ];
  for (let seq = 0; seq < chunks; seq += 1) {
    const slice = valid.slice(seq * SNAPSHOT_MAX_CHUNK_TABS, (seq + 1) * SNAPSHOT_MAX_CHUNK_TABS);
    messages.push({
      type: 'snapshot_chunk',
      snapshot_id: snapshotId,
      seq,
      tabs: slice.map(toSnapshotTab),
    });
  }
  messages.push({ type: 'snapshot_end', snapshot_id: snapshotId });
  return messages;
}

/** 逐条序列化为 JSON 文本帧（顺序即发送顺序） */
export function serializeSnapshotMessages(messages: readonly SnapshotMessage[]): string[] {
  return messages.map((m) => JSON.stringify(m));
}

let snapshotCounter = 0;

/**
 * 每次连接 / 每次重发都必须是全新快照身份；counter + randomUUID 保证单调唯一，
 * 不依赖跨调用去重。
 */
export function newSnapshotId(): string {
  snapshotCounter += 1;
  const rand =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : Math.random().toString(36).slice(2);
  return `snap-${snapshotCounter}-${rand}`;
}
