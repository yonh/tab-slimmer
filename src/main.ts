/**
 * main.ts — TabSlimmer 入口：启动并行拉取 → 事件订阅 → 交互委托 → 弹窗管理
 * 所有动态文本在 views.ts 中经 escapeHtml；非 Tauri 环境绝不造假数据。
 */
import './theme.css';
import './app.css';
import type {
  AppInfo, AutocloseSettingsPatch, AutostartStatus, ExtEventPayload, ExtStatusInfo, LiveStatePayload,
} from './types';
import { createInitialState, saveControlbarCollapsed, saveLiveBrowserLayout, saveTabCloseMode, type AppState, type ClosingTabState, type TabCloseMode, type TabName } from './state';
import { Store } from './store';
import { api, errText, isTauri } from './tapi';
import { parseExtEvent, subscribeAll } from './events';
import { deriveLinkStatus, loadEverConnected, markEverConnected, LINK_STATUS_TEXT } from './connection';
import { normalizeAutoclose, normalizeHosts, parseHostList, formatHostList } from './normalize';
import { ARCHIVE_PAGE_SIZE, LOG_PAGE_SIZE, buildArchiveQuery, findOnlineTab, groupLiveTabs, filterLiveGroups, freezableLiveTabs } from './filters';
import { isHttpUrl } from './escape';
import { BROWSERS, EXT_RELEASE_URL, resolveBuildDir, type BrowserEntry } from './browser-registry';
import { renderIcon } from './icons';
import * as V from './views';
import morphdom from 'morphdom';
import type { Update } from '@tauri-apps/plugin-updater';

const tauri = isTauri();
const store = new Store(createInitialState(tauri));

// ---------------- DOM 骨架 ----------------
const app = document.getElementById('app')!;
const hostUrlPreview = document.createElement('div');
hostUrlPreview.className = 'host-url-preview hidden';
hostUrlPreview.setAttribute('aria-hidden', 'true');
document.body.appendChild(hostUrlPreview);
const undoTray = document.createElement('section');
undoTray.className = 'undo-tray hidden';
undoTray.setAttribute('aria-label', '最近关闭的标签');
const undoTrayHeading = document.createElement('div');
undoTrayHeading.className = 'undo-tray-heading';
undoTrayHeading.textContent = '已关闭标签 · 倒计时内可撤销';
undoTray.append(undoTrayHeading);
document.body.appendChild(undoTray);
let modal: 'settings' | 'guide' | null = null;
let guideInstalled = new Set<string>();
let guideDetectError = '';
let guideDetectDone = false;
let guideActiveBrowser: string | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let pendingUpdate: Update | null = null;
let updateCheckInFlight = false;
let hostUrlPreviewTimer: ReturnType<typeof setTimeout> | null = null;
let hostUrlPreviewTarget: HTMLElement | null = null;
const UNDO_CLOSE_MS = 8_000;
interface PendingTabUndo {
  session: string;
  windowId: number;
  index: number;
  url: string;
  pinned: boolean;
  kept: boolean;
  expiresAt: number;
  restoring: boolean;
  element: HTMLElement;
  countdown: HTMLElement;
  button: HTMLButtonElement;
}
const pendingTabUndos = new Map<string, PendingTabUndo>();
const CLOSE_COUNTDOWN_MS = 3_000;
const CLOSE_EXIT_MS = 180;
interface ActiveTabClose {
  session: string;
  tabId: number;
  mode: TabCloseMode;
  timer: ReturnType<typeof setTimeout> | null;
  phase: ClosingTabState['phase'];
}
const closingJobs = new Map<string, ActiveTabClose>();
let undoTimer: ReturnType<typeof setInterval> | null = null;
let nextUndoId = 0;

function refreshUndoTray(): void {
  const now = Date.now();
  for (const [id, pending] of pendingTabUndos) {
    if (!pending.restoring && pending.expiresAt <= now) {
      pendingTabUndos.delete(id);
      pending.element.remove();
      continue;
    }
    pending.countdown.textContent = pending.restoring
      ? '正在恢复…'
      : Math.ceil((pending.expiresAt - now) / 1000) + ' 秒后失效';
  }
  undoTray.classList.toggle('hidden', pendingTabUndos.size === 0);
  if (pendingTabUndos.size === 0 && undoTimer !== null) {
    clearInterval(undoTimer);
    undoTimer = null;
  }
}

function addPendingTabUndo(session: string, tab: LiveStatePayload['tabs'][number]): void {
  const id = String(++nextUndoId);
  const item = document.createElement('div');
  item.className = 'undo-tray-item';
  const details = document.createElement('div');
  details.className = 'undo-tray-details';
  const title = document.createElement('div');
  title.className = 'undo-tray-title ellipsis';
  title.textContent = tab.title || tab.url || '(无标题)';
  title.title = tab.url;
  const countdown = document.createElement('div');
  countdown.className = 'undo-tray-countdown';
  details.append(title, countdown);
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn small undo-tray-button';
  button.dataset.act = 'undo-close-tab';
  button.dataset.undoId = id;
  button.textContent = '撤销';
  button.setAttribute('aria-label', '恢复标签：' + (tab.title || tab.url || '无标题'));
  item.append(details, button);
  undoTray.append(item);
  pendingTabUndos.set(id, {
    session, windowId: tab.windowId, index: tab.index, url: tab.url,
    pinned: tab.pinned, kept: tab.kept,
    expiresAt: Date.now() + UNDO_CLOSE_MS, restoring: false, element: item, countdown, button,
  });
  if (undoTimer === null) undoTimer = setInterval(refreshUndoTray, 200);
  refreshUndoTray();
}

function setClosingTabState(key: string, next: ClosingTabState | null): void {
  const prev = store.get().closingTabs;
  if (next === null) {
    if (!(key in prev)) return;
    const copy = { ...prev };
    delete copy[key];
    store.update({ closingTabs: copy });
  } else {
    store.update({ closingTabs: { ...prev, [key]: next } });
  }
}

function clearClosingJob(key: string): void {
  const job = closingJobs.get(key);
  if (job?.timer !== null && job?.timer !== undefined) clearTimeout(job.timer);
  closingJobs.delete(key);
  setClosingTabState(key, null);
}

function cancelAllClosingJobs(sessionFilter?: string): void {
  const removedKeys: string[] = [];
  for (const [key, job] of closingJobs) {
    if (sessionFilter && job.session !== sessionFilter) continue;
    if (job.timer !== null) clearTimeout(job.timer);
    closingJobs.delete(key);
    removedKeys.push(key);
  }
  if (removedKeys.length === 0) return;
  if (!sessionFilter) {
    store.update({ closingTabs: {} });
    return;
  }
  const copy = { ...store.get().closingTabs };
  for (const key of removedKeys) delete copy[key];
  store.update({ closingTabs: copy });
}

function reconcileClosingTabs(): void {
  const connections = store.get().connections;
  const removedKeys: string[] = [];
  for (const [key, job] of closingJobs) {
    if (job.phase === 'closing') continue;
    const exists = connections[job.session]?.tabs.some((item) => item.id === job.tabId) ?? false;
    if (!exists) {
      if (job.timer !== null) clearTimeout(job.timer);
      closingJobs.delete(key);
      removedKeys.push(key);
    }
  }
  if (removedKeys.length === 0) return;
  const copy = { ...store.get().closingTabs };
  for (const key of removedKeys) delete copy[key];
  store.update({ closingTabs: copy });
}

function findTabRow(session: string, tabId: number): HTMLElement | null {
  const targetKey = 'tab:' + session + ':' + tabId;
  const rows = app.querySelectorAll<HTMLElement>('.tab-item[data-key]');
  for (const row of rows) {
    if (row.getAttribute('data-key') === targetKey) return row;
  }
  return null;
}

function syncDeleteProgressEl(bar: HTMLElement): void {
  if (bar.getAttribute('data-phase') !== 'countdown') return;
  const key = bar.getAttribute('data-close-key');
  if (!key) return;
  const closing = store.get().closingTabs[key];
  if (!closing || closing.phase !== 'countdown') return;
  const elapsed = Math.min(closing.durationMs, Math.max(0, Date.now() - closing.startedAt));
  bar.style.animationDuration = closing.durationMs + 'ms';
  bar.style.animationDelay = '-' + elapsed + 'ms';
}

function syncDeleteProgressInSubtree(node: Element): void {
  if (node instanceof HTMLElement && node.classList.contains('tab-delete-progress')) {
    syncDeleteProgressEl(node);
  }
  for (const bar of node.querySelectorAll<HTMLElement>('.tab-delete-progress')) {
    syncDeleteProgressEl(bar);
  }
}

function finalizeCloseTab(key: string, job: ActiveTabClose): void {
  if (closingJobs.get(key) !== job) return;
  if (job.timer !== null) clearTimeout(job.timer);
  closingJobs.delete(key);
  const connections = store.get().connections;
  const current = connections[job.session];
  const nextClosing = { ...store.get().closingTabs };
  delete nextClosing[key];
  store.update({
    closingTabs: nextClosing,
    ...(current
      ? {
          connections: {
            ...connections,
            [job.session]: {
              ...current,
              tabs: current.tabs.filter((item) => item.id !== job.tabId),
            },
          },
        }
      : {}),
  });
  scheduleRender();
}

async function sendCloseTab(key: string, job: ActiveTabClose, startedAt: number): Promise<void> {
  const tab = store.get().connections[job.session]?.tabs.find((item) => item.id === job.tabId);
  if (!tab) {
    clearClosingJob(key);
    scheduleRender();
    return;
  }
  job.phase = 'closing';
  setClosingTabState(key, { startedAt, durationMs: CLOSE_COUNTDOWN_MS, phase: 'closing' });
  render();
  try {
    const result = await api.extCommand({ type: 'close-tab', tabId: job.tabId }, job.session);
    const error = commandError(result, '浏览器未能关闭标签');
    if (error) throw new Error(error);
    if (closingJobs.get(key) !== job) return;
    if (job.mode === 'instant') {
      addPendingTabUndo(job.session, tab);
      toast('标签已关闭，可在倒计时结束前撤销');
    } else {
      toast('已关闭标签页');
    }
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const row = findTabRow(job.session, job.tabId);
    const height = row ? row.getBoundingClientRect().height : 0;
    if (reducedMotion || !row || height <= 0) {
      finalizeCloseTab(key, job);
      return;
    }
    job.phase = 'exiting';
    setClosingTabState(key, { startedAt, durationMs: CLOSE_COUNTDOWN_MS, phase: 'exiting' });
    render();
    const exitingRow = findTabRow(job.session, job.tabId);
    if (!exitingRow) {
      finalizeCloseTab(key, job);
      return;
    }
    exitingRow.style.height = height + 'px';
    void exitingRow.offsetHeight;
    exitingRow.classList.add('closing-exit-active');
    exitingRow.style.height = '0px';
    job.timer = setTimeout(() => { finalizeCloseTab(key, job); }, CLOSE_EXIT_MS);
  } catch (e) {
    if (closingJobs.get(key) !== job) return;
    clearClosingJob(key);
    scheduleRender();
    toast('关闭标签失败：' + errText(e), true);
  }
}

async function commitCloseTab(key: string): Promise<void> {
  const job = closingJobs.get(key);
  if (!job || job.phase !== 'countdown') return;
  job.timer = null;
  const startedAt = store.get().closingTabs[key]?.startedAt ?? Date.now();
  await sendCloseTab(key, job, startedAt);
}

function hideHostUrlPreview(): void {
  if (hostUrlPreviewTimer) clearTimeout(hostUrlPreviewTimer);
  hostUrlPreviewTimer = null;
  hostUrlPreviewTarget?.classList.remove('previewing');
  hostUrlPreviewTarget = null;
  hostUrlPreview.classList.add('hidden');
}

function showHostUrlPreview(target: HTMLElement): void {
  if (!target.dataset.preview || hostUrlPreviewTarget === target) return;
  if (hostUrlPreviewTimer) clearTimeout(hostUrlPreviewTimer);
  hostUrlPreviewTarget?.classList.remove('previewing');
  hostUrlPreviewTarget = target;
  hostUrlPreviewTimer = setTimeout(() => {
    if (hostUrlPreviewTarget !== target) return;
    hostUrlPreview.textContent = target.dataset.preview || '';
    const anchor = target.getBoundingClientRect();
    const row = target.closest('.row-main')?.getBoundingClientRect();
    const availableWidth = Math.max(anchor.width, Math.min(row ? row.right - anchor.left : anchor.width, window.innerWidth - anchor.left - 8));
    hostUrlPreview.style.left = anchor.left + 'px';
    hostUrlPreview.style.top = anchor.top + 'px';
    hostUrlPreview.style.width = availableWidth + 'px';
    target.classList.add('previewing');
    hostUrlPreview.classList.remove('hidden');
    hostUrlPreviewTimer = null;
  }, 100);
}

function skeleton(): void {
  app.innerHTML =
    '<div data-region="topbar"></div>' +
    '<div data-region="controlbar"></div>' +
    '<div data-region="tabs"></div>' +
    '<div class="content" data-region="content"></div>';
}

function toast(msg: string, isErr = false): void {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.className = 'toast' + (isErr ? ' err' : '');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
}

function commandError(result: string, fallback: string): string {
  try {
    const response = JSON.parse(result) as { ok?: unknown; error?: unknown };
    if (response.ok === false) {
      const reason = typeof response.error === 'string' ? response.error : '';
      return reason === 'unknown message type' ? '浏览器扩展版本较旧，请重新加载扩展' : reason || fallback;
    }
  } catch { /* ignore non-JSON responses */ }
  return '';
}

// 节流 requestAnimationFrame 渲染（高频 live_state 事件下维持流畅）
let rafId: number | null = null;
function scheduleRender(): void {
  if (rafId !== null) return;
  rafId = requestAnimationFrame(() => { rafId = null; render(); });
}

/**
 * 将新 HTML 的差异合并到现有 DOM，保留滚动容器、行节点和当前输入焦点。
 * data-key 用于内容重排时复用同一行，避免列表整体销毁重建。
 */
function patchHtml(el: HTMLElement, html: string): void {
  if (el.innerHTML === html) return;

  const next = el.cloneNode(false) as HTMLElement;
  next.innerHTML = html;

  const active = document.activeElement;
  const activeText = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement
    ? active
    : null;
  const activeValue = activeText && el.contains(activeText) ? activeText.value : null;
  let selection: { start: number; end: number; direction: 'forward' | 'backward' | 'none' | null } | null = null;
  if (activeText && activeValue !== null) {
    try {
      const start = activeText.selectionStart;
      const end = activeText.selectionEnd;
      if (start !== null && end !== null) selection = { start, end, direction: activeText.selectionDirection };
    } catch { /* number inputs do not expose selection ranges */ }
  }

  morphdom(el, next, {
    getNodeKey: (node) => node instanceof Element ? node.id || node.getAttribute('data-key') || undefined : undefined,
    onBeforeElUpdated: (fromEl, toEl) => {
      if (fromEl.classList.contains('closing-exit') && toEl.classList.contains('closing-exit')) return false;
      if (
        fromEl.classList.contains('tab-delete-progress') &&
        toEl.classList.contains('tab-delete-progress') &&
        fromEl.getAttribute('data-phase') === toEl.getAttribute('data-phase')
      ) {
        return false;
      }
      return true;
    },
    onNodeAdded: (node) => {
      if (node instanceof Element) syncDeleteProgressInSubtree(node);
      return node;
    },
  });

  if (activeText && activeValue !== null && activeText.isConnected && el.contains(activeText)) {
    if (document.activeElement !== activeText) activeText.focus({ preventScroll: true });
    if (activeText.value !== activeValue) activeText.value = activeValue;
    if (selection) {
      try { activeText.setSelectionRange(selection.start, selection.end, selection.direction ?? undefined); }
      catch { /* number inputs do not expose selection ranges */ }
    }
  }
}

function render(): void {
  const s = store.get();
  setRegion('topbar', V.renderTopbar(s));
  setRegion('controlbar', V.renderControlbar(s));
  setRegion('tabs', V.renderTabsBar(s));

  const content = app.querySelector<HTMLElement>('[data-region="content"]')!;
  let html: string;
  if (!s.tauri) {
    html = V.renderNonTauri();
  } else if (s.tab === 'archive') {
    html = V.renderArchiveToolbar(s) + V.renderArchiveList(s);
  } else if (s.tab === 'log') {
    html = V.renderLogList(s);
  } else {
    html = V.renderLiveList(s);
  }
  patchHtml(content, html);
  if (hostUrlPreviewTarget && !hostUrlPreview.classList.contains('hidden')) {
    if (hostUrlPreviewTarget.isConnected) hostUrlPreviewTarget.classList.add('previewing');
    else hideHostUrlPreview();
  }

  renderModal();
}

function setRegion(name: string, html: string): void {
  const el = app.querySelector<HTMLElement>('[data-region="' + name + '"]');
  if (el) patchHtml(el, html);
}

function renderModal(): void {
  const s = store.get();
  let host = document.getElementById('modal-root');
  if (!modal || !s.tauri) {
    if (host) patchHtml(host, '');
    return;
  }
  if (!host) {
    host = document.createElement('div');
    host.id = 'modal-root';
    document.body.appendChild(host);
  }
  if (modal === 'settings') {
    const existing = document.getElementById('modal-root')?.querySelector('[data-modal="settings"]');
    if (existing) {
      const closeModeBlock = existing.querySelector<HTMLElement>('[data-block="close-mode"]');
      if (closeModeBlock) patchHtml(closeModeBlock, V.renderCloseModeBlock(s));
      const infoBlock = existing.querySelector<HTMLElement>('[data-block="info"]');
      if (infoBlock) {
        const nextInfo = V.renderInfoBlock(s);
        patchHtml(infoBlock, nextInfo);
      }
      renderModalMessages();
      return;
    }
  }
  patchHtml(host, modal === 'settings' ? V.renderSettingsModal(s) : renderGuideModal(s));
  if (modal === 'settings') renderModalMessages();
}

function forceRenderModal(): void {
  if (!modal) {
    renderModal();
    return;
  }
  const s = store.get();
  let host = document.getElementById('modal-root');
  if (!host) {
    host = document.createElement('div');
    host.id = 'modal-root';
    document.body.appendChild(host);
  }
  patchHtml(host, modal === 'settings' ? V.renderSettingsModal(s) : renderGuideModal(s));
  if (modal === 'settings') renderModalMessages();
}

function renderModalMessages(): void {
  const msgs = currentMessages;
  const host = document.getElementById('modal-root');
  if (!host) return;
  for (const [key, m] of Object.entries(msgs)) {
    const el = host.querySelector<HTMLElement>('[data-msg="' + key + '"]');
    if (el) {
      el.textContent = m.text;
      el.className = m.ok ? 'inline-ok' : 'inline-error';
    }
  }
}

const currentMessages: Record<string, { text: string; ok: boolean }> = {};

function setModalMessage(key: string, text: string, ok: boolean): void {
  currentMessages[key] = { text, ok };
  renderModalMessages();
}

// ---------------- 引导弹窗 ----------------
function renderGuideModal(s: AppState): string {
  const status = s.linkStatus;
  let html = '<div class="modal-backdrop" data-modal="guide" role="presentation"><div class="modal wide" role="dialog" aria-modal="true" aria-label="安装引导">';
  html += '<div class="modal-head"><h2>' + renderIcon('info', 14) + ' 扩展安装引导</h2><span class="grow"></span>' +
    '<button type="button" class="icon-btn" data-act="close-modal" aria-label="关闭">' + renderIcon('close', 14) + '</button></div>';
  html += '<div class="modal-body">';
  html += '<div class="guide-status"><span class="conn-dot ' + status + '"></span><span>' + V.esc(V.renderGuideStatusText(status, s.connections ? Object.keys(s.connections).length : 0)) + '</span></div>';
  html += '<div class="hint">在浏览器中加载 vertical-tabs-wxt 扩展即可连接。检测本机已安装的浏览器，点击对应卡片打开扩展管理页。</div>';
  if (guideDetectError) {
    html += '<div class="inline-error">' + renderIcon('error', 12) + ' 浏览器检测失败：' + V.esc(guideDetectError) +
      ' <button type="button" class="btn-ghost small" data-act="retry-detect">' + renderIcon('refresh', 12) + '重试</button></div>';
  } else if (!guideDetectDone) {
    html += '<div class="hint">正在检测本机浏览器…</div>';
  }
  html += '<div class="section-title">' + renderIcon('layers', 12) + '可用浏览器</div>';
  for (const entry of BROWSERS) html += renderGuideCard(entry, s);
  html += '</div>';
  html += '<div class="modal-foot"><button type="button" class="btn" data-act="close-modal">关闭</button></div>';
  html += '</div></div>';
  return html;
}

function detectedBrowserApp(entry: BrowserEntry): string | undefined {
  return entry.appNames.find((name) => guideInstalled.has(name.toLowerCase()));
}

function renderGuideCard(entry: BrowserEntry, s: AppState): string {
  const installedApp = detectedBrowserApp(entry);
  const installed = installedApp !== undefined;
  const buildDir = resolveBuildDir(entry);
  const active = guideActiveBrowser === entry.id;
  const live = s.extBrowsers.includes(entry.id) && s.linkStatus === 'live';
  let html = '<div class="guide-card' + (installed ? ' detected' : '') + '">';
  html += '<div class="head"><span class="row-icon ' + V.browserCss(entry.id) + '">' + V.esc(V.browserLetter(entry.id)) + '</span>' +
    '<span class="name">' + V.esc(entry.name) + '</span>' +
    (live ? '<span class="badge ok">已连接</span>' : installed ? '<span class="badge accent">已检测到本机安装</span>' : '<span class="badge">未检测到</span>') +
    '<span class="grow"></span>' +
    '<button type="button" class="btn small" data-act="guide-open" data-browser="' + V.esc(entry.id) + '"' + (installed ? '' : ' disabled') + ' title="' + (installed ? '打开扩展管理页并定位构建目录' : '未检测到该浏览器') + '">' + renderIcon('external', 12) + '打开扩展页</button>' +
    '</div>';
  html += '<div class="path" title="扩展安装来源">' + V.esc(buildDir || '从 GitHub Release 下载对应浏览器 ZIP 并解压') + '</div>';
  html += '<div class="card-actions">' + (buildDir
    ? '<button type="button" class="btn-ghost small" data-act="guide-copy" data-browser="' + V.esc(entry.id) + '">' + renderIcon('copy', 12) + '复制路径</button>' +
      '<button type="button" class="btn-ghost small" data-act="guide-reveal" data-browser="' + V.esc(entry.id) + '">' + renderIcon('folder', 12) + '打开构建目录</button>'
    : '<button type="button" class="btn-ghost small" data-act="guide-release">' + renderIcon('external', 12) + '下载扩展 ZIP</button>') + '</div>';
  if (active) {
    html += '<ol class="steps">' + entry.steps.map((st) => '<li>' + V.esc(st) + '</li>').join('') + '</ol>';
    if (entry.note) html += '<div class="note">注意：' + V.esc(entry.note) + '</div>';
  }
  return html + '</div>';
}

async function runDetect(): Promise<void> {
  if (!store.get().tauri) return;
  guideDetectError = '';
  guideDetectDone = false;
  forceRenderModal();
  try {
    const found = await api.detectBrowsers([...new Set(BROWSERS.flatMap((b) => b.appNames))]);
    guideInstalled = new Set(normalizeHosts(found));
    guideDetectDone = true;
  } catch (e) {
    guideDetectError = errText(e);
    guideDetectDone = true;
  }
  forceRenderModal();
}

// ---------------- 数据拉取 ----------------
let archiveSeq = 0;
let summarySeq = 0;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let logRefreshTimer: ReturnType<typeof setTimeout> | null = null;

async function refreshArchive(append = false): Promise<void> {
  const s = store.get();
  if (!s.tauri) return;
  if (append && (s.archiveLoading || s.archiveLoadingMore)) return;
  const seq = ++archiveSeq;
  if (append) {
    store.update({ archiveLoadingMore: true });
  } else {
    store.update({ archiveLoading: true });
  }
  scheduleRender();
  try {
    const args = buildArchiveQuery(
      { ...store.get().filter, limit: ARCHIVE_PAGE_SIZE, offset: append ? store.get().archiveLinks.length : 0 },
      Math.floor(Date.now() / 1000),
    );
    const countArgs = {
      from: args.from,
      to: args.to,
      query: args.query,
      host: args.host,
      browser: args.browser,
      autoclosedOnly: args.autoclosedOnly,
    };
    const [links, matchedCount] = append
      ? [await api.archiveLinks(args), store.get().archiveMatchedCount]
      : await Promise.all([api.archiveLinks(args), api.archiveLinksCount(countArgs)]);
    if (seq !== archiveSeq) return; // 乱序保护：只接受最新请求
    if (append) {
      const existing = store.get().archiveLinks;
      const seen = new Set(existing.map((item) => item.id));
      const merged = existing.concat(links.filter((item) => !seen.has(item.id)));
      store.update({
        archiveLinks: merged,
        archiveMatchedCount: matchedCount !== null ? Math.max(matchedCount, merged.length) : null,
        archiveError: '',
        archiveLoadingMore: false,
      });
    } else {
      store.update({
        archiveLinks: links,
        archiveMatchedCount: matchedCount,
        archiveError: '',
        archiveLoading: false,
        archiveLoadingMore: false,
      });
    }
  } catch (e) {
    if (seq !== archiveSeq) return;
    if (append) {
      store.update({ archiveLoadingMore: false });
      toast('加载更多存档失败：' + errText(e), true);
    } else {
      store.update({ archiveError: errText(e), archiveLinks: [], archiveMatchedCount: null, archiveLoading: false, archiveLoadingMore: false });
    }
  }
  scheduleRender();
}

function scheduleArchiveRefresh(delay = 350): void {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => { refreshTimer = null; void refreshArchive(false); }, delay);
}

function scheduleLogRefresh(delay = 300): void {
  if (logRefreshTimer) clearTimeout(logRefreshTimer);
  logRefreshTimer = setTimeout(() => { logRefreshTimer = null; void refreshSummary(false); }, delay);
}

async function refreshStats(): Promise<void> {
  try {
    const stats = await api.archiveStats();
    store.update({ archiveStats: stats });
    scheduleRender();
  } catch { /* 统计失败不阻塞主流程 */ }
}

async function refreshSummary(append = false): Promise<void> {
  const s = store.get();
  if (!s.tauri) return;
  if (append && (s.logLoading || s.logLoadingMore || !s.summary)) return;
  const seq = ++summarySeq;
  if (append) store.update({ logLoadingMore: true });
  else store.update({ logLoading: true });
  scheduleRender();
  try {
    const query = store.get().logQuery.trim() || null;
    const offset = append ? (store.get().summary?.recent.length ?? 0) : 0;
    const summary = await api.autocloseRecentLog(LOG_PAGE_SIZE, offset, query);
    if (seq !== summarySeq) return;
    if (append) {
      const prev = store.get().summary;
      const existing = prev?.recent ?? [];
      const seen = new Set(existing.map((item) => item.id));
      const merged = existing.concat(summary.recent.filter((item) => !seen.has(item.id)));
      store.update({
        summary: {
          ...summary,
          matched_count: Math.max(summary.matched_count, merged.length),
          recent: merged,
        },
        summaryError: '',
        logLoadingMore: false,
      });
    } else {
      store.update({ summary, summaryError: '', logLoading: false, logLoadingMore: false });
    }
  } catch (e) {
    if (seq !== summarySeq) return;
    if (append) {
      store.update({ logLoadingMore: false });
      toast('加载更多日志失败：' + errText(e), true);
    } else {
      store.update({ summaryError: errText(e), logLoading: false, logLoadingMore: false });
    }
  }
  scheduleRender();
}

async function refreshExcluded(): Promise<void> {
  try {
    const hosts = await api.excludedHostsGet();
    store.update({ excludedHosts: normalizeHosts(hosts), excludedError: '' });
  } catch (e) {
    store.update({ excludedError: errText(e) });
  }
  scheduleRender();
}

let acSeq = 0;

async function loadAutoclose(): Promise<void> {
  if (!store.get().tauri) return;
  const seq = ++acSeq;
  store.update({ acLoadState: 'loading', acError: '' });
  scheduleRender();
  try {
    const raw = await api.autocloseGet();
    if (seq !== acSeq) return;
    store.update({ ac: normalizeAutoclose(raw), acLoadState: 'ready', acError: '' });
  } catch (e) {
    if (seq !== acSeq) return;
    // 绝不伪装成默认关闭：如实置为错误态并展示重试
    store.update({ acLoadState: 'error', acError: errText(e) });
  }
  scheduleRender();
}

async function saveAutoclose(patch: AutocloseSettingsPatch): Promise<boolean> {
  const s = store.get();
  if (!s.tauri || s.acLoadState !== 'ready' || s.acSaving) return false;
  const seq = ++acSeq;
  store.update({ acSaving: true });
  scheduleRender();
  try {
    const saved = await api.autocloseSet(patch);
    if (seq === acSeq) {
      store.update({ ac: normalizeAutoclose(saved), acSaving: false, acLoadState: 'ready', acError: '' });
      void loadLiveSnapshot();
    }
    scheduleRender();
    return true;
  } catch (e) {
    if (seq === acSeq) store.update({ acSaving: false });
    scheduleRender();
    toast('保存标签自动化设置失败：' + errText(e), true);
    return false;
  }
}

async function loadAppInfo(): Promise<void> {
  try {
    const info: AppInfo = await api.appInfo();
    store.update({ appInfo: info, appInfoError: null });
  } catch (e) {
    store.update({ appInfo: null, appInfoError: errText(e) });
  }
  scheduleRender();
}

async function loadAutostart(): Promise<void> {
  store.update({ autostart: { phase: 'loading', status: null, reason: '' } });
  scheduleRender();
  try {
    const status: AutostartStatus = await api.autostartStatus();
    store.update({ autostart: { phase: 'ready', status, reason: status.reason || '' } });
  } catch (e) {
    store.update({ autostart: { phase: 'error', status: null, reason: errText(e) } });
  }
  scheduleRender();
}

function mergeSnapshot(list: LiveStatePayload[]): void {
  const connections: Record<string, LiveStatePayload> = {};
  const graceSampleAtSec = Math.floor(Date.now() / 1000);
  for (const p of list) {
    if (p && typeof p.connection_session_id === 'string') connections[p.connection_session_id] = { ...p, graceSampleAtSec };
  }
  store.update({ connections });
  reconcileClosingTabs();
}

async function loadLiveSnapshot(): Promise<void> {
  try {
    const list = await api.liveTabsSnapshot();
    mergeSnapshot(list ?? []);
    scheduleRender();
  } catch { /* 快照失败等待后续事件 */ }
}

async function applyExtStatus(info: ExtStatusInfo): Promise<void> {
  const prev = store.get().linkStatus;
  const ever = loadEverConnected();
  const next = deriveLinkStatus(info, ever);
  if (next === 'live') markEverConnected();
  store.update({
    linkStatus: next,
    extBrowsers: next === 'live' ? (info.browsers ?? []) : [],
    ...(next === 'live' ? {} : { connections: {} }),
  });
  if (next !== prev) {
    if (next !== 'live') cancelAllClosingJobs();
    if (next === 'live') void loadLiveSnapshot();
    scheduleRender();
  }
}

async function bootstrap(): Promise<void> {
  skeleton();
  render();
  if (!tauri) return; // 非 Tauri：如实展示桌面端提示，控制条禁用

  const ever = loadEverConnected();
  store.update({ linkStatus: ever ? 'interrupted' : 'never' });

  // 并行拉取：用 Promise.allSettled 保证任一失败不影响其它（并发/乱序安全）
  const [info, status, ac, excluded, snapshot] = await Promise.allSettled([
    api.appInfo(),
    api.extStatus(),
    api.autocloseGet(),
    api.excludedHostsGet(),
    api.liveTabsSnapshot(),
  ]);

  if (info.status === 'fulfilled') store.update({ appInfo: info.value, appInfoError: null });
  else store.update({ appInfo: null, appInfoError: errText(info.reason) });

  if (ac.status === 'fulfilled') store.update({ ac: normalizeAutoclose(ac.value), acLoadState: 'ready', acError: '' });
  else store.update({ acLoadState: 'error', acError: errText(ac.reason) });

  if (excluded.status === 'fulfilled') store.update({ excludedHosts: normalizeHosts(excluded.value), excludedError: '' });
  else store.update({ excludedError: errText(excluded.reason) });

  if (status.status === 'fulfilled') await applyExtStatus(status.value);
  if (snapshot.status === 'fulfilled') mergeSnapshot(snapshot.value ?? []);

  render();
  void loadAutostart();
  void refreshStats();
  void refreshArchive();
  void refreshSummary();
  void checkForUpdate(false);

  // 事件订阅（先订阅再补拉一次，避免早期事件丢失）
  let unlisten: (() => void) | null = null;
  try {
    unlisten = await subscribeAll({
      'ext-status': (st) => {
        if (st === 'offline') {
          cancelAllClosingJobs();
          store.update({
            linkStatus: loadEverConnected() ? 'interrupted' : 'never',
            extBrowsers: [],
            connections: {},
          });
          scheduleRender();
        } else {
          markEverConnected();
          store.update({ linkStatus: 'live' });
          void api.extStatus().then(applyExtStatus).catch(() => {});
          void loadLiveSnapshot();
          scheduleRender();
        }
      },
      'ext-event': (payload) => onExtEvent(payload),
      'autoclose-closed': () => {
        scheduleArchiveRefresh(200);
        void refreshStats();
        void refreshSummary();
      },
      'library-changed': (scope) => {
        if (scope === 'excluded') {
          void refreshExcluded();
          scheduleArchiveRefresh(150);
          void refreshStats();
          void refreshSummary();
          void loadLiveSnapshot();
          return;
        }
        if (scope === 'snapshot' || scope === 'events' || scope === 'autoclose' || scope === 'settings') {
          scheduleArchiveRefresh(250);
          void refreshStats();
          void refreshSummary();
        }
      },
      'autoclose-settings-changed': (settings) => {
        acSeq += 1;
        const normalized = normalizeAutoclose(settings);
        store.update({ ac: normalized, acSaving: false, acLoadState: 'ready', acError: '' });
        void loadLiveSnapshot();
        scheduleRender();
      },
      'tray-notice': (message) => toast(String(message || '请先在控制条勾选授权浏览器'), true),
    });
  } catch (e) {
    console.error('subscribe failed', e);
  }

  // 兜底：订阅完成后补拉一次状态与快照，覆盖订阅建立前的事件
  try {
    const st = await api.extStatus();
    await applyExtStatus(st);
    await loadLiveSnapshot();
  } catch { /* ignore */ }

  // 每秒刷新一次动态文本（倒计时 / 暂停剩余 / 相对时间）
  const tick = window.setInterval(() => {
    if (store.get().tauri && (store.get().tab !== 'archive' || store.get().ac.paused_until > 0)) scheduleRender();
  }, 1000);

  // 组件卸载清理
  window.addEventListener('beforeunload', () => {
    try { unlisten?.(); } catch { /* ignore */ }
    clearInterval(tick);
    cancelAllClosingJobs();
    if (rafId !== null) cancelAnimationFrame(rafId);
    if (refreshTimer) clearTimeout(refreshTimer);
    if (logRefreshTimer) clearTimeout(logRefreshTimer);
  });
  (import.meta as ImportMeta & { hot?: { dispose: (cb: () => void) => void } }).hot?.dispose(() => {
    try { unlisten?.(); } catch { /* ignore */ }
    clearInterval(tick);
    cancelAllClosingJobs();
  });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') scheduleArchiveRefresh(0); });
}

async function checkForUpdate(announce: boolean): Promise<void> {
  if (!tauri || updateCheckInFlight) return;
  updateCheckInFlight = true;
  store.update({ update: { phase: 'checking', version: null } });
  scheduleRender();
  try {
    const { check } = await import('@tauri-apps/plugin-updater');
    pendingUpdate = await check();
    if (pendingUpdate) {
      store.update({ update: { phase: 'available', version: pendingUpdate.version } });
      if (announce) toast('发现 TabSlimmer v' + pendingUpdate.version + '，点击顶部更新按钮安装');
    } else {
      store.update({ update: { phase: 'idle', version: null } });
      if (announce) toast('TabSlimmer 已是最新版本');
    }
  } catch (e) {
    pendingUpdate = null;
    store.update({ update: { phase: 'idle', version: null } });
    if (announce) {
      const message = errText(e);
      const platformMissing = message.includes('None of the fallback platforms')
        && message.includes('were found in the response');
      toast(
        platformMissing
          ? '当前平台没有可用更新包，暂无法确认是否有新版本。'
          : '检查更新失败：' + message,
        !platformMissing,
      );
    }
  } finally {
    updateCheckInFlight = false;
    scheduleRender();
  }
}

async function installAvailableUpdate(): Promise<void> {
  if (!tauri || store.get().update.phase === 'installing') return;
  try {
    if (!pendingUpdate) await checkForUpdate(true);
    if (!pendingUpdate) return;
    const update = pendingUpdate;
    store.update({ update: { phase: 'installing', version: update.version } });
    scheduleRender();
    await update.downloadAndInstall();
    const { relaunch } = await import('@tauri-apps/plugin-process');
    await relaunch();
  } catch (e) {
    store.update({ update: { phase: 'available', version: pendingUpdate?.version ?? store.get().update.version } });
    toast('安装更新失败：' + errText(e), true);
    scheduleRender();
  }
}

function onExtEvent(raw: unknown): void {
  const payload: ExtEventPayload | null = parseExtEvent(raw);
  if (!payload) return;
  if (payload.type === 'connection_ended') {
    cancelAllClosingJobs(payload.connection_session_id);
    const next = { ...store.get().connections };
    delete next[payload.connection_session_id];
    store.update({ connections: next });
    scheduleRender();
    return;
  }
  const prev = payload.connection_session_id;
  const connections = { ...store.get().connections };
  connections[prev] = { ...payload, graceSampleAtSec: Math.floor(Date.now() / 1000) };
  store.update({ connections });
  reconcileClosingTabs();
  scheduleRender();
}

// ---------------- 交互委托 ----------------
app.addEventListener('pointerover', (e) => {
  if (!(e.target instanceof Element)) return;
  const target = e.target.closest<HTMLElement>('.host-copy[data-preview]');
  if (target) showHostUrlPreview(target);
});
app.addEventListener('pointerout', (e) => {
  if (!(e.target instanceof Element)) return;
  const target = e.target.closest<HTMLElement>('.host-copy[data-preview]');
  if (!target || (e.relatedTarget instanceof Node && target.contains(e.relatedTarget))) return;
  if (hostUrlPreviewTarget === target) hideHostUrlPreview();
});
app.addEventListener('focusin', (e) => {
  if (!(e.target instanceof Element)) return;
  const target = e.target.closest<HTMLElement>('.host-copy[data-preview]');
  if (target) showHostUrlPreview(target);
});
app.addEventListener('focusout', (e) => {
  if (!(e.target instanceof Element)) return;
  const target = e.target.closest<HTMLElement>('.host-copy[data-preview]');
  if (!target || (e.relatedTarget instanceof Node && target.contains(e.relatedTarget))) return;
  if (hostUrlPreviewTarget === target) hideHostUrlPreview();
});
app.addEventListener('scroll', hideHostUrlPreview, true);
window.addEventListener('resize', hideHostUrlPreview);

app.addEventListener('click', (e) => {
  const target = (e.target as HTMLElement).closest('[data-act]') as HTMLElement | null;
  if (!target) {
    // 点击背景关闭弹窗
    const modalEl = (e.target as HTMLElement).closest('[data-modal]');
    if (modalEl && (e.target as HTMLElement).classList.contains('modal-backdrop')) { modal = null; currentMessagesClear(); render(); }
    return;
  }
  const act = target.dataset.act!;
  void handleAction(act, target);
});

document.addEventListener('click', (e) => {
  const target = (e.target as HTMLElement).closest('[data-act]') as HTMLElement | null;
  if (!target || app.contains(target)) return; // modal-root 上的按钮（设置/引导弹窗）
  void handleAction(target.dataset.act!, target);
});

function currentMessagesClear(): void { for (const k of Object.keys(currentMessages)) delete currentMessages[k]; }

async function handleAction(act: string, el: HTMLElement): Promise<void> {
  const s = store.get();
  switch (act) {
    case 'open-guide':
      modal = 'guide';
      guideActiveBrowser = null;
      forceRenderModal();
      void runDetect();
      return;
    case 'open-settings':
      modal = 'settings';
      currentMessagesClear();
      forceRenderModal();
      void loadAppInfo();
      if (s.autostart.phase === 'loading') void loadAutostart();
      return;
    case 'check-update':
      void checkForUpdate(true);
      return;
    case 'install-update':
      void installAvailableUpdate();
      return;
    case 'quit-app':
      try { await api.quit(); } catch (e) { toast('退出失败：' + errText(e), true); }
      return;
    case 'close-modal':
      modal = null;
      currentMessagesClear();
      renderModal();
      return;
    case 'tab':
      store.update({ tab: el.dataset.tab as TabName });
      scheduleRender();
      return;
    case 'filter-live-browser':
      store.update({ liveBrowserFilter: (el.dataset.browser || '') as AppState['liveBrowserFilter'] });
      scheduleRender();
      return;
    case 'toggle-live-browser-layout': {
      const next = s.liveBrowserLayout === 'vertical' ? 'horizontal' : 'vertical';
      saveLiveBrowserLayout(next);
      store.update({ liveBrowserLayout: next });
      scheduleRender();
      return;
    }
    case 'filter-live-window': {
      const session = el.dataset.session || '';
      if (!session) return;
      const windowId = Number(el.dataset.windowId);
      const payload = s.connections[session];
      const availableWindows = new Set(payload?.tabs.map((tab) => tab.windowId) ?? []);
      if (!payload || !Number.isInteger(windowId) || !availableWindows.has(windowId)) return;
      const liveWindowExclusions = { ...s.liveWindowExclusions };
      const excluded = new Set((liveWindowExclusions[session] ?? []).filter((id) => availableWindows.has(id)));
      if (excluded.has(windowId)) excluded.delete(windowId); else excluded.add(windowId);
      if (excluded.size === 0) delete liveWindowExclusions[session];
      else liveWindowExclusions[session] = [...excluded];
      store.update({ liveWindowExclusions });
      scheduleRender();
      return;
    }
    case 'toggle-live-browser': {
      const session = el.dataset.session || '';
      if (!session) return;
      const collapsed = new Set(s.collapsedLiveBrowsers);
      if (collapsed.has(session)) collapsed.delete(session); else collapsed.add(session);
      store.update({ collapsedLiveBrowsers: [...collapsed] });
      scheduleRender();
      return;
    }
    case 'freeze-live-browser': {
      const session = el.dataset.session || '';
      if (!session || !s.tauri || session in s.freezingProgress) return;
      const currentGroups = filterLiveGroups(groupLiveTabs(s.connections), s.liveBrowserFilter, s.liveQuery, s.liveWindowExclusions);
      const group = currentGroups.find((item) => item.sessionId === session);
      const targets = group ? freezableLiveTabs(group.windows).map((tab) => tab.id) : [];
      if (targets.length === 0) {
        toast('没有可休眠的后台网页标签');
        return;
      }
      store.update({
        freezingProgress: { ...store.get().freezingProgress, [session]: { done: 0, total: targets.length } },
      });
      scheduleRender();
      let succeeded = 0;
      let failed = 0;
      let firstError = '';
      try {
        for (let i = 0; i < targets.length; i += 1) {
          const tabId = targets[i];
          const liveTab = store.get().connections[session]?.tabs.find((item) => item.id === tabId);
          if (liveTab && liveTab.discarded) {
            succeeded += 1;
          } else if (liveTab) {
            try {
              const result = await api.extCommand({ type: 'discard-tab', tabId }, session);
              const error = commandError(result, '浏览器未能休眠此标签');
              if (error) {
                failed += 1;
                if (!firstError) firstError = error;
              } else {
                succeeded += 1;
              }
            } catch (e) {
              failed += 1;
              if (!firstError) firstError = errText(e);
            }
          }
          store.update({
            freezingProgress: { ...store.get().freezingProgress, [session]: { done: i + 1, total: targets.length } },
          });
          scheduleRender();
          // 串行节流：给浏览器释放渲染进程和处理替换事件留出喘息时间，避免瞬间卡死
          if (i + 1 < targets.length) {
            await new Promise((resolve) => setTimeout(resolve, 150));
          }
        }
      } finally {
        const nextProgress = { ...store.get().freezingProgress };
        delete nextProgress[session];
        store.update({ freezingProgress: nextProgress });
        scheduleRender();
      }
      if (failed === 0) {
        toast('已休眠 ' + succeeded + ' 个后台标签，已释放内存');
      } else if (succeeded > 0) {
        toast('已休眠 ' + succeeded + ' 个标签，' + failed + ' 个未能休眠（' + firstError + '）', true);
      } else {
        toast('休眠失败：' + (firstError || '浏览器未执行休眠'), true);
      }
      return;
    }
    case 'toggle-keep-tab': {
      const session = el.dataset.session || '';
      const tabId = Number(el.dataset.tabId);
      const payload = s.connections[session];
      const tab = payload?.tabs.find((item) => item.id === tabId);
      if (!payload || !tab || !Number.isInteger(tabId)) {
        toast('标签状态已变化，请刷新后重试', true);
        return;
      }
      const kept = !tab.kept;
      if (kept && closingJobs.get(session + ':' + tabId)?.phase === 'countdown') {
        clearClosingJob(session + ':' + tabId);
        scheduleRender();
      }
      try {
        const result = await api.extCommand({ type: 'set-tab-kept', tabId, kept }, session);
        const error = commandError(result, '浏览器未能更新保持状态');
        if (error) throw new Error(error);
        const current = store.get().connections[session];
        if (current) {
          const connections = store.get().connections;
          store.update({ connections: { ...connections, [session]: { ...current, tabs: current.tabs.map((item) => item.id === tabId ? { ...item, kept } : item) } } });
        }
        toast(kept ? '已锁定保持此标签' : '已取消保持');
      } catch (e) { toast('保持状态更新失败：' + errText(e), true); }
      scheduleRender();
      return;
    }
    case 'close-tab': {
      const session = el.dataset.session || '';
      const tabId = Number(el.dataset.tabId);
      const payload = s.connections[session];
      const tab = payload?.tabs.find((item) => item.id === tabId);
      const key = session + ':' + tabId;
      if (!tab || !Number.isInteger(tabId)) {
        toast('标签状态已变化，请刷新后重试', true);
        return;
      }
      if (closingJobs.has(key)) return;
      const startedAt = Date.now();
      const mode = s.tabCloseMode;
      const job: ActiveTabClose = { session, tabId, mode, timer: null, phase: mode === 'instant' ? 'closing' : 'countdown' };
      closingJobs.set(key, job);
      if (mode === 'instant') {
        void sendCloseTab(key, job, startedAt);
        return;
      }
      setClosingTabState(key, { startedAt, durationMs: CLOSE_COUNTDOWN_MS, phase: 'countdown' });
      render();
      job.timer = setTimeout(() => { void commitCloseTab(key); }, CLOSE_COUNTDOWN_MS);
      return;
    }
    case 'cancel-close-tab': {
      const session = el.dataset.session || '';
      const tabId = Number(el.dataset.tabId);
      const key = session + ':' + tabId;
      const job = closingJobs.get(key);
      if (!job || job.phase !== 'countdown') return;
      clearClosingJob(key);
      render();
      return;
    }
    case 'undo-close-tab': {
      const id = el.dataset.undoId || '';
      const pending = pendingTabUndos.get(id);
      if (!pending || pending.restoring) return;
      if (pending.expiresAt <= Date.now()) {
        refreshUndoTray();
        return;
      }
      pending.restoring = true;
      pending.button.disabled = true;
      refreshUndoTray();
      try {
        const result = await api.extCommand({
          type: 'restore-tab', url: pending.url, windowId: pending.windowId, index: pending.index,
          pinned: pending.pinned, kept: pending.kept,
        }, pending.session);
        const error = commandError(result, '浏览器未能恢复标签');
        if (error) throw new Error(error);
        pendingTabUndos.delete(id);
        pending.element.remove();
        refreshUndoTray();
        toast('已恢复标签页');
      } catch (e) {
        pending.restoring = false;
        if (pending.expiresAt <= Date.now()) {
          pendingTabUndos.delete(id);
          pending.element.remove();
          refreshUndoTray();
        } else {
          pending.button.disabled = false;
          refreshUndoTray();
        }
        toast('恢复标签失败：' + errText(e), true);
      }
      return;
    }
    case 'copy-tab-url': {
      const url = el.dataset.url || '';
      hideHostUrlPreview();
      if (!url) {
        toast('没有可复制的网址', true);
        return;
      }
      try {
        if (!navigator.clipboard?.writeText) throw new Error('剪贴板不可用');
        await navigator.clipboard.writeText(url);
        toast('已复制完整 URL');
      } catch {
        toast('复制 URL 失败，请检查剪贴板权限', true);
      }
      return;
    }
    case 'toggle-top': {
      if (!s.tauri) return;
      const on = !s.alwaysOnTop;
      try { await api.setAlwaysOnTop(on); store.update({ alwaysOnTop: on }); }
      catch (e) { toast('置顶切换失败：' + errText(e), true); }
      scheduleRender();
      return;
    }
    case 'toggle-controlbar': {
      const next = !s.controlbarCollapsed;
      saveControlbarCollapsed(next);
      store.update({ controlbarCollapsed: next });
      scheduleRender();
      return;
    }
    case 'pause': {
      const min = Number(el.dataset.min) || 30;
      const until = Math.floor(Date.now() / 1000) + min * 60;
      void saveAutoclose({ paused_until: until });
      return;
    }
    case 'resume':
      void saveAutoclose({ paused_until: 0 });
      return;
    case 'retry-autoclose':
      void loadAutoclose();
      return;
    case 'reload-archive':
      void refreshArchive(false);
      return;
    case 'load-more-archive':
      void refreshArchive(true);
      return;
    case 'reload-summary':
      void refreshSummary(false);
      return;
    case 'load-more-log':
      void refreshSummary(true);
      return;
    case 'retry-info':
      void loadAppInfo();
      return;
    case 'retry-autostart':
      void loadAutostart();
      return;
    case 'retry-detect':
      void runDetect();
      return;
    case 'reveal-data-dir':
      try { await api.revealDataDir(); toast('已打开数据目录'); }
      catch (e) { toast('打开数据目录失败：' + errText(e), true); }
      return;
    case 'locate': {
      const session = el.dataset.session || null;
      const tabId = Number(el.dataset.tabId);
      try {
        const res = await api.extCommand({ type: 'activate-tab', tabId }, session);
        if (typeof res === 'string' && res.includes('"ok":false')) toast('定位失败：标签可能已关闭', true);
      } catch (e) { toast('定位失败：' + errText(e), true); }
      return;
    }
    case 'reopen': {
      const url = el.dataset.url || '';
      if (!isHttpUrl(url)) { toast('仅支持重开 http/https 链接', true); return; }
      const target = el.dataset.target || null;
      try {
        await api.openUrls([url], target);
        toast('已在浏览器中重开');
      } catch (e) { toast('重开失败：' + errText(e), true); }
      return;
    }
    case 'save-whitelist': {
      const ta = document.querySelector<HTMLTextAreaElement>('[data-textarea="whitelist"]');
      if (!ta) return;
      const list = parseHostList(ta.value);
      const ok = await saveAutoclose({ whitelist: list });
      if (ok) ta.value = formatHostList(list);
      setModalMessage('whitelist', ok ? '已保存 ' + list.length + ' 个白名单站点' : '保存失败', ok);
      return;
    }
    case 'save-excluded': {
      const ta = document.querySelector<HTMLTextAreaElement>('[data-textarea="excluded"]');
      if (!ta) return;
      const list = parseHostList(ta.value);
      try {
        const saved = await api.excludedHostsSet(list);
        const norm = normalizeHosts(saved);
        store.update({ excludedHosts: norm, excludedError: '' });
        ta.value = formatHostList(norm);
        setModalMessage('excluded', '已保存 ' + norm.length + ' 个排除站点', true);
        scheduleArchiveRefresh(100);
        void refreshStats();
        void refreshSummary();
        void loadLiveSnapshot();
      } catch (e) {
        setModalMessage('excluded', '保存失败：' + errText(e), false);
      }
      return;
    }
    case 'set-close-mode': {
      const mode: TabCloseMode = el.dataset.mode === 'instant' ? 'instant' : 'animated';
      saveTabCloseMode(mode);
      store.update({ tabCloseMode: mode });
      const closeModeBlock = document.getElementById('modal-root')?.querySelector<HTMLElement>('[data-block="close-mode"]');
      if (closeModeBlock) patchHtml(closeModeBlock, V.renderCloseModeBlock(store.get()));
      else renderModal();
      return;
    }
    case 'toggle-autostart': {
      const input = el as HTMLInputElement;
      const want = input.checked;
      input.disabled = true;
      try {
        await api.setLaunchAtLogin(want);
        await loadAutostart();
        forceRenderModal();
      } catch (e) {
        input.checked = !want;
        input.disabled = false;
        toast('设置开机自启动失败：' + errText(e), true);
      }
      return;
    }
    case 'guide-open': {
      const entry = BROWSERS.find((b) => b.id === el.dataset.browser);
      if (!entry) return;
      const appName = detectedBrowserApp(entry);
      if (!appName) return;
      guideActiveBrowser = entry.id;
      try {
        await api.openExtPage(appName, entry.extPageUrl);
      } catch (e) {
        toast('无法唤起 ' + entry.name + '：' + errText(e) + '，请手动打开 ' + entry.extPageUrl, true);
      }
      forceRenderModal();
      return;
    }
    case 'guide-copy': {
      const entry = BROWSERS.find((b) => b.id === el.dataset.browser);
      if (!entry) return;
      const dir = resolveBuildDir(entry);
      if (!dir) return;
      try {
        if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(dir);
        else throw new Error('剪贴板不可用');
        toast('已复制构建目录：' + dir);
      } catch {
        toast('复制失败，请手动复制：' + dir, true);
      }
      return;
    }
    case 'guide-reveal': {
      const entry = BROWSERS.find((b) => b.id === el.dataset.browser);
      if (!entry) return;
      const dir = resolveBuildDir(entry);
      if (!dir) return;
      try {
        await api.revealBuildDirectory(dir);
      } catch (e) {
        toast('无法打开构建目录：' + errText(e), true);
      }
      return;
    }
    case 'guide-release':
      try { await api.openUrls([EXT_RELEASE_URL]); }
      catch (e) { toast('无法打开扩展 Release：' + errText(e), true); }
      return;
    default:
      return;
  }
}

app.addEventListener('change', (e) => {
  const el = e.target as HTMLInputElement | HTMLSelectElement;
  if (el.dataset.act === 'toggle-archive' || el.dataset.act === 'toggle-sleep') {
    const checked = (el as HTMLInputElement).checked;
    const s = store.get();
    if (!checked || s.ac.allowed_browsers.length > 0) {
      void saveAutoclose(el.dataset.act === 'toggle-sleep' ? { sleep_enabled: checked } : { enabled: checked });
    } else {
      (el as HTMLInputElement).checked = false;
    }
  } else if (el.dataset.act === 'idle-threshold') {
    const value = Number(el.value);
    if (Number.isFinite(value)) {
      void saveAutoclose(el.dataset.mode === 'sleep' ? { sleep_after_seconds: value } : { after_seconds: value });
    }
  } else if (el.dataset.act === 'toggle-browser') {
    const input = el as HTMLInputElement;
    const b = input.dataset.browser!;
    const cur = new Set(store.get().ac.allowed_browsers);
    if (input.checked) cur.add(b); else cur.delete(b);
    void (async () => {
      const saved = await saveAutoclose({ allowed_browsers: [...cur] });
      // 关闭态且用户取消最后一个授权时允许清除；开启态下取消最后一个授权被拒绝
      if (!saved) render();
    })();
  } else if (el.dataset.act === 'filter-range') {
    store.update({ filter: { ...store.get().filter, range: (el as HTMLSelectElement).value as AppState['filter']['range'] } });
    void refreshArchive();
  } else if (el.dataset.act === 'filter-browser') {
    store.update({ filter: { ...store.get().filter, browser: (el as HTMLSelectElement).value as AppState['filter']['browser'] } });
    void refreshArchive();
  } else if (el.dataset.act === 'filter-autoclosed') {
    store.update({ filter: { ...store.get().filter, autoclosedOnly: (el as HTMLInputElement).checked } });
    void refreshArchive();
  }
});

app.addEventListener('input', (e) => {
  const el = e.target as HTMLInputElement;
  if (el.dataset.input === 'live-query') {
    store.update({ liveQuery: el.value });
    scheduleRender();
    return;
  }
  if (el.dataset.input === 'log-query') {
    store.update({ logQuery: el.value });
    scheduleLogRefresh(300);
    return;
  }
  if (el.dataset.input === 'filter-query') {
    store.update({ filter: { ...store.get().filter, query: el.value } });
    scheduleArchiveRefresh(300);
    return;
  }
});
// 导出供调试（不暴露任何 mock）
void formatHostList;
void findOnlineTab;
void normalizeAutoclose;
void LINK_STATUS_TEXT;

void bootstrap();
