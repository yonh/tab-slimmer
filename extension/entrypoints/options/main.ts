/**
 * options/main.ts — 设置页：热度权重 / TopN / 排除站点 / 数据导出
 */
import type { Settings, Weights } from '../../lib/types';

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id) as T | null;
  if (!el) throw new Error(`missing element: ${id}`);
  return el;
};

const DEFAULTS: Settings = {
  topN: 10,
  weights: { time: 0.45, visits: 0.35, recency: 0.2 },
  trackActiveTime: true,
  excludedHosts: [],
  historySeeded: false,
  sidePanelPosition: 'right',
};

let settings: Settings = {
  ...DEFAULTS,
  weights: { ...DEFAULTS.weights },
  excludedHosts: [...DEFAULTS.excludedHosts],
};

/** 浏览器侧边栏的实际位置（background 通过 sidePanel.getLayout() 读取，Chrome 140+） */
let actualSide: 'left' | 'right' | null = null;

async function load() {
  try {
    const res = await browser.runtime.sendMessage({ type: 'get-state' });
    if (res && res.ok && res.settings) {
      settings = {
        ...DEFAULTS,
        ...res.settings,
        weights: { ...DEFAULTS.weights, ...(res.settings.weights || {}) },
        excludedHosts: Array.isArray(res.settings.excludedHosts)
          ? res.settings.excludedHosts
          : [],
      };
    }
    if (res && res.ok) actualSide = res.sidePanelSide ?? null;
  } catch {
    // background 未就绪时使用默认值，用户仍可编辑并稍后保存
  }
  fillForm();
  renderSideStatus();
}

function fillForm() {
  $<HTMLInputElement>('topN').value = String(settings.topN);
  $<HTMLInputElement>('trackActiveTime').checked = !!settings.trackActiveTime;
  const w = settings.weights;
  const total = Math.max(w.time + w.visits + w.recency, 1e-6);
  $<HTMLInputElement>('w-time').value = String(Math.round((w.time / total) * 100));
  $<HTMLInputElement>('w-visits').value = String(Math.round((w.visits / total) * 100));
  $<HTMLInputElement>('w-recency').value = String(Math.round((w.recency / total) * 100));
  $<HTMLTextAreaElement>('excluded').value = (settings.excludedHosts || []).join('\n');
  $<HTMLSelectElement>('sidePanelPosition').value = settings.sidePanelPosition || 'right';
  updateSum();
}

function updateSum() {
  const sum =
    Number($<HTMLInputElement>('w-time').value) +
    Number($<HTMLInputElement>('w-visits').value) +
    Number($<HTMLInputElement>('w-recency').value);
  $<HTMLElement>('sum').textContent = `合计 ${sum}%`;
}

['w-time', 'w-visits', 'w-recency'].forEach((id) => {
  $<HTMLInputElement>(id).addEventListener('input', updateSum);
});

/** 校验「设置显示位置」与浏览器实际位置是否一致，并给出引导 */
function renderSideStatus() {
  const el = $<HTMLElement>('side-status');
  const pref = $<HTMLSelectElement>('sidePanelPosition').value as 'left' | 'right';
  const sideName = (s: 'left' | 'right') => (s === 'right' ? '右侧' : '左侧');
  if (actualSide === null) {
    if (import.meta.env.FIREFOX) {
      el.textContent =
        'Firefox 未提供程序化移动侧边栏的 API，扩展无法直接改动位置。请打开侧边栏后点击顶部的设置/齿轮图标，在「侧边栏设置」中把「位置」改为「结束（End）」，即可将侧边栏放到右侧。';
    } else {
      el.textContent =
        '当前浏览器不支持读取面板位置（需 Chrome 140+）。侧边栏左右位置由浏览器「外观 → 侧边栏」控制，扩展无法直接移动。';
    }
    el.className = 'side-status';
    return;
  }
  if (actualSide === pref) {
    el.textContent = `✓ 面板当前实际位于${sideName(actualSide)}，与设置一致。`;
    el.className = 'side-status ok';
    return;
  }
  el.innerHTML =
    `⚠ 面板当前实际位于${sideName(actualSide)}，与设置（${sideName(pref)}）不一致。` +
    `Chrome 不允许扩展直接移动侧边栏，请在浏览器「外观 → 侧边栏」中选择「${sideName(pref)}」：` +
    `<button id="btn-open-side-settings">打开浏览器设置</button>`;
  el.className = 'side-status warn';
  el.querySelector<HTMLElement>('#btn-open-side-settings')?.addEventListener('click', () => {
    void (async () => {
      try {
        const res = await browser.runtime.sendMessage({ type: 'open-sidepanel-settings' });
        if (!res || !res.ok) throw new Error(res?.error || '');
      } catch {
        alert(
          '无法自动打开浏览器设置。请手动打开 chrome://settings/appearance，在「外观 → 侧边栏」中选择所需位置。',
        );
      }
    })();
  });
}

$<HTMLSelectElement>('sidePanelPosition').addEventListener('change', renderSideStatus);

function collect(): Settings {
  const s = Number($<HTMLInputElement>('w-time').value) || 0;
  const v = Number($<HTMLInputElement>('w-visits').value) || 0;
  const r = Number($<HTMLInputElement>('w-recency').value) || 0;
  const total = Math.max(s + v + r, 1e-6);
  return {
    topN: Math.min(30, Math.max(3, Number($<HTMLInputElement>('topN').value) || 10)),
    weights: { time: s / total, visits: v / total, recency: r / total },
    trackActiveTime: $<HTMLInputElement>('trackActiveTime').checked,
    excludedHosts: $<HTMLTextAreaElement>('excluded').value
      .split('\n')
      .map((h) => h.trim())
      .filter(Boolean),
    historySeeded: settings.historySeeded,
    sidePanelPosition:
      ($<HTMLSelectElement>('sidePanelPosition').value as 'left' | 'right') || 'right',
  };
}

$<HTMLElement>('btn-save').addEventListener('click', () => {
  void (async () => {
    const next = collect();
    const res = await browser.runtime.sendMessage({ type: 'update-settings', settings: next });
    settings = next;
    if (res && res.ok && res.sidePanelSide) actualSide = res.sidePanelSide;
    renderSideStatus();
    const el = $<HTMLElement>('saved');
    el.classList.add('show');
    setTimeout(() => el.classList.remove('show'), 1500);
  })().catch(() => {});
});

$<HTMLElement>('btn-export').addEventListener('click', () => {
  void (async () => {
    const stored = await browser.storage.local.get(null);
    const blob = new Blob([JSON.stringify(stored, null, 2)], {
      type: 'application/json',
    });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `vertical-tabs-stats-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  })().catch(() => {});
});

$<HTMLElement>('btn-clear').addEventListener('click', () => {
  void (async () => {
    if (!confirm('确定清空所有统计数据吗？（关注列表会保留）')) return;
    await browser.runtime.sendMessage({ type: 'clear-stats' });
    alert('已清空。');
  })().catch(() => {});
});

$<HTMLElement>('btn-reset').addEventListener('click', () => {
  settings = {
    ...DEFAULTS,
    weights: { ...DEFAULTS.weights },
    excludedHosts: [...DEFAULTS.excludedHosts],
  };
  fillForm();
  renderSideStatus();
});

void load();
