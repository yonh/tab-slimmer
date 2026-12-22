/** browser-registry.ts — 安装引导面板的浏览器注册表（参考 vertical-tabs-client 思路，无 Tabler/Material） */

export interface BrowserEntry {
  id: 'chrome' | 'edge' | 'firefox';
  name: string;
  appNames: string[];
  extPageUrl: string;
  buildTarget: string;
  steps: string[];
  temporary: boolean;
  note?: string;
}

export const EXT_RELEASE_URL = 'https://github.com/yonh/vertical-tabs-wxt/releases/latest';

export const BROWSERS: BrowserEntry[] = [
  {
    id: 'chrome',
    name: 'Chrome / Chromium',
    // Both browsers load the same Chromium MV3 build and use the same protocol identity.
    // Prefer Chromium when opening its extension page, then fall back to Google Chrome.
    appNames: ['Chromium', 'Google Chrome'],
    extPageUrl: 'chrome://extensions',
    buildTarget: 'chrome-mv3',
    steps: ['开启页面右上角「开发者模式」', '点击「加载已解压的扩展程序」', '选择下方构建目录'],
    temporary: false,
  },
  {
    id: 'edge',
    name: 'Edge',
    appNames: ['Microsoft Edge'],
    extPageUrl: 'edge://extensions',
    buildTarget: 'edge-mv3',
    steps: ['开启页面左下角「开发人员模式」', '点击「加载解压缩的扩展」', '选择下方构建目录'],
    temporary: false,
  },
  {
    id: 'firefox',
    name: 'Firefox',
    appNames: ['Firefox'],
    extPageUrl: 'about:debugging#/runtime/this-firefox',
    buildTarget: 'firefox-mv2',
    steps: ['在「此 Firefox」页点击「临时载入附加组件…」', '选择构建目录中的 manifest.json', '扩展即刻生效，可回到本面板确认连接'],
    temporary: true,
    note: '重启浏览器后失效',
  },
];

declare const __VT_EXT_REPO__: string | undefined;

export const EXT_REPO_ROOT: string =
  typeof __VT_EXT_REPO__ === 'string'
    ? __VT_EXT_REPO__
    : '';

export function resolveBuildDir(entry: BrowserEntry): string | null {
  return EXT_REPO_ROOT ? `${EXT_REPO_ROOT}/.output/${entry.buildTarget}` : null;
}

export function entryOf(id: string): BrowserEntry | undefined {
  return BROWSERS.find((b) => b.id === id);
}
