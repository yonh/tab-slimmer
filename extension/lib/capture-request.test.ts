/**
 * capture-request.test.ts — 票据 07：侧边栏一键收纳的纯逻辑测试
 * （node --test + --experimental-strip-types，无浏览器 API）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  audibleTabs,
  buildCaptureRequest,
  captureableTabs,
  captureResultText,
  defaultCaptureName,
  type CapturableTab,
} from './capture-request.ts';

function tab(partial: Partial<CapturableTab>): CapturableTab {
  return {
    id: 1,
    windowId: 10,
    url: 'https://a.com/',
    title: 'A',
    favIconUrl: '',
    groupTitle: '',
    groupColor: '',
    pinned: false,
    audible: false,
    muted: false,
    ...partial,
  };
}

test('captureableTabs 排除置顶、内部页与空白页', () => {
  const tabs = [
    tab({ id: 1, url: 'https://a.com/' }),
    tab({ id: 2, url: 'https://b.com/', pinned: true }),
    tab({ id: 3, url: 'chrome://extensions/' }),
    tab({ id: 4, url: 'about:blank' }),
    tab({ id: 5, url: 'chrome://newtab/' }),
    tab({ id: 6, url: 'chrome-extension://abc/newtab.html' }),
    tab({ id: 7, url: 'edge://settings/' }),
    tab({ id: 8, url: 'https://c.com/page', audible: true }),
  ];
  const out = captureableTabs(tabs);
  assert.deepEqual(
    out.map((t) => t.id),
    [1, 8],
  );
});

test('audibleTabs 只挑未静音的播放中标签（收纳前需确认）', () => {
  const tabs = [
    tab({ id: 1, audible: true }),
    tab({ id: 2, audible: true, muted: true }),
    tab({ id: 3, audible: false }),
  ];
  assert.deepEqual(
    audibleTabs(tabs).map((t) => t.id),
    [1],
  );
});

test('buildCaptureRequest 产出协议线格式（capture_request）', () => {
  const req = buildCaptureRequest(
    [tab({ id: 3, windowId: 7, url: 'https://a.com/x', title: 'T', groupTitle: 'G' })],
    { requestId: 'req-9', name: '批次名' },
  );
  assert.equal(req.type, 'capture_request');
  assert.equal(req.request_id, 'req-9');
  assert.equal(req.name, '批次名');
  assert.deepEqual(req.items, [
    {
      tabId: 3,
      windowId: 7,
      url: 'https://a.com/x',
      title: 'T',
      favIconUrl: '',
      groupTitle: 'G',
      groupColor: '',
    },
  ]);
});

test('defaultCaptureName 形如「M月D日 HH:mm · 浏览器 · N 个标签」', () => {
  const name = defaultCaptureName(86, 'Chrome', new Date(2026, 8, 16, 9, 5));
  assert.equal(name, '9月16日 09:05 · Chrome · 86 个标签');
});

test('captureResultText 如实报告各结果计数', () => {
  assert.equal(
    captureResultText({ ok: true, items: 5, skipped: 1, closed: 3, still_open: 1, unknown: 0 }),
    '已收纳 5 项 · 跳过 1 · 关闭 3 · 1 未关闭',
  );
  assert.equal(
    captureResultText({ ok: true, items: 2, skipped: 0, closed: 0, still_open: 0, unknown: 2 }),
    '已收纳 2 项 · 关闭 0 · 2 结果未知',
  );
});
