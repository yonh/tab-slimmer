/**
 * lib/capture-request.ts — 票据 07：侧边栏「一键收纳当前窗口」的纯逻辑 seam
 * （spec「One-Click Capture」，无浏览器 API 依赖）
 *
 * 线协议（与 vertical-tabs-client src-tauri/src/capture.rs 对齐）：
 *   扩展 → 桌面端 capture_request{ request_id, name, items[] }
 *   桌面端 → 扩展 capture_result{ request_id, ok, batch_id?, items?, skipped?,
 *                                 closed?, still_open?, unknown?, replayed?, error? }
 * 桌面端先落库（单事务、request_id 幂等），提交成功后才经同一连接关闭原标签；
 * 部分关闭失败不回滚批次，逐条结果（closed/still_open/unknown）持久可查。
 */

/** 可参与收纳判定的最小标签形状（TabSnapshot / 原始 tabs.Tab 均兼容） */
export interface CapturableTab {
  id: number;
  windowId: number;
  url: string;
  title?: string;
  favIconUrl?: string;
  groupTitle?: string;
  groupColor?: string;
  pinned?: boolean;
  audible?: boolean;
  muted?: boolean;
}

/** capture_request.items 的线格式（camelCase，对齐桌面端 parse_capture_request） */
export interface CaptureRequestItem {
  tabId: number;
  windowId: number;
  url: string;
  title: string;
  favIconUrl: string;
  groupTitle: string;
  groupColor: string;
}

export interface CaptureRequestMessage {
  type: 'capture_request';
  request_id: string;
  name: string;
  items: CaptureRequestItem[];
}

/** 桌面端回执（capture_result）。 */
export interface CaptureResultPayload {
  ok: boolean;
  items?: number;
  skipped?: number;
  closed?: number;
  still_open?: number;
  unknown?: number;
  replayed?: boolean;
  error?: string;
}

/** 仅 http/https 页面可收纳：内部页、空白页、扩展页（含本扩展 newtab）一律排除。 */
function capturableUrl(url: string | undefined | null): boolean {
  return /^https?:\/\//i.test(url || '');
}

/** 可收纳集合：排除置顶与不可收纳地址；顺序保持传入顺序（即标签索引序）。 */
export function captureableTabs<T extends CapturableTab>(tabs: readonly T[]): T[] {
  return tabs.filter((t) => !t.pinned && capturableUrl(t.url));
}

/** 收纳前需确认的标签：正在播放音频且未静音。 */
export function audibleTabs<T extends CapturableTab>(tabs: readonly T[]): T[] {
  return tabs.filter((t) => !!t.audible && !t.muted);
}

/** 默认批次名：「M月D日 HH:mm · 浏览器 · N 个标签」（spec「Batch contents」）。 */
export function defaultCaptureName(count: number, browserLabel: string, now = new Date()): string {
  const p = (x: number) => String(x).padStart(2, '0');
  return `${now.getMonth() + 1}月${now.getDate()}日 ${p(now.getHours())}:${p(now.getMinutes())} · ${browserLabel} · ${count} 个标签`;
}

/** 组装 capture_request 帧；调用方保证 tabs 已过 captureableTabs/确认流程。 */
export function buildCaptureRequest(
  tabs: readonly CapturableTab[],
  opts: { requestId: string; name: string },
): CaptureRequestMessage {
  return {
    type: 'capture_request',
    request_id: opts.requestId,
    name: opts.name,
    items: tabs.map((t) => ({
      tabId: t.id,
      windowId: t.windowId,
      url: t.url,
      title: t.title ?? '',
      favIconUrl: t.favIconUrl ?? '',
      groupTitle: t.groupTitle ?? '',
      groupColor: t.groupColor ?? '',
    })),
  };
}

/** 回执 → 结果文案（如实呈现未关闭/结果未知；收纳失败由调用方另行提示）。 */
export function captureResultText(res: CaptureResultPayload): string {
  const parts = [`已收纳 ${res.items ?? 0} 项`];
  if (res.skipped) parts.push(`跳过 ${res.skipped}`);
  parts.push(`关闭 ${res.closed ?? 0}`);
  if (res.still_open) parts.push(`${res.still_open} 未关闭`);
  if (res.unknown) parts.push(`${res.unknown} 结果未知`);
  return parts.join(' · ');
}
